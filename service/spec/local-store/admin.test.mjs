import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAdminHandler, createInventoryAdmin } from "../../src/index.ts";
import { createHttpAdminClient, DEFAULT_DISPLAY, InventoryError } from "../../src/admin-contract/index.ts";
import { createLocalSqliteTestStore } from "../../src/storage/local-sqlite-test-store.ts";
import { fixture } from "../helpers/local-store-fixture.mjs";

const product = { sku: "SKU-MUG-01", displayName: "Ceramic Pour-Over", category: "Kitchen" };
const track = (unit = "each", opening = "5") => ({ sku: product.sku, commandId: crypto.randomUUID(), unit, opening, display: DEFAULT_DISPLAY });
const cas = row => ({ commandId: crypto.randomUUID(), expectedVersion: row.version, skuId: row.skuId });
async function setup(t) {
	const filePath = join(await mkdtemp(join(tmpdir(), "inventory-admin-")), "stock.sqlite");
	const store = createLocalSqliteTestStore({ filePath });
	const { context, execution, location, port, binding } = fixture(store);
	const locationId = await location("Fulfillment");
	const returnsId = await location("Returns");
	const options = { store, ...context, ...execution, locationId, returnsId, catalog: [product] };
	const admin = createInventoryAdmin(options);
	const handler = createAdminHandler(async () => admin);
	const client = createHttpAdminClient((path, init) => handler(new Request(`https://inventory.example${path}`, init)));
	const row = async () => (await client.getState()).rows[0];
	const db = new DatabaseSync(filePath);
	t.after(async () => { db.close(); await store.close(); });
	return { client, store, row, options, db, port: port(locationId), binding: binding(locationId) };
}

test("v1 SQLite: exact opposite linked receipt, CAS, immutable history, duplicate and concurrent revert", async t => {
	const { client, row, store, db } = await setup(t);
	assert.equal((await row()).skuId, null);
	const input = track("kg", "1.2");
	const opening = await client.track(input);
	assert.deepEqual(await client.track(input), opening);
	await assert.rejects(client.track({ ...input, opening: "2" }), { code: "VALIDATION" });
	const initial = await row();
	const change = await client.adjust({ ...cas(initial), delta: "0.00000000000000001" });
	const original = await store.readReceipt(change.receiptId);
	const stale = { ...cas(initial), receiptId: change.receiptId };
	await assert.rejects(client.revert(stale), error => error.code === "VERSION_CONFLICT" && error.currentRow.onHand === "1.20000000000000001");
	const revert = { ...cas(await row()), receiptId: change.receiptId };
	const race = await Promise.allSettled([client.revert(revert), client.revert({ ...revert, commandId: crypto.randomUUID() })]);
	assert.equal(race.filter(r => r.status === "fulfilled").length, 1);
	assert.equal(race.find(r => r.status === "rejected").reason.code, "ALREADY_REVERTED");
	const ack = race.find(r => r.status === "fulfilled").value;
	assert.deepEqual(await client.revert({ ...revert, commandId: ack.commandId }), ack);
	const correction = await store.readReceipt(ack.receiptId);
	assert.equal(correction.type, "stock.adjust");
	assert.equal(correction.effects[0].onHandDelta.value, "-0.00000000000000001");
	assert.deepEqual(correction.references, [{ kind: "corrects_receipt", id: change.receiptId }]);
	assert.deepEqual(await store.readReceipt(change.receiptId), original);
	assert.equal((await row()).onHand, "1.2");
	const receipts = await client.getReceipts(initial.skuId);
	assert.equal(receipts.length, 3);
	assert.equal(receipts.find(r => r.receiptId === change.receiptId).reverted, true);
	await assert.rejects(client.revert(stale), { code: "VERSION_CONFLICT" });
	await assert.rejects(client.revert({ ...cas(await row()), receiptId: ack.receiptId }), { code: "VALIDATION" });
	assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
});

test("v1 SQLite: display and returns persist, untrack frees code but not identity or receipts", async t => {
	const { client, row, store, options, db } = await setup(t);
	await assert.rejects(client.track(track("each", "1.1")), { code: "VALIDATION" });
	await assert.rejects(client.track(track("auto")), { code: "VALIDATION" });
	const first = await client.track(track());
	const { skuId } = await row();
	const display = { mode: "never", lowStockThreshold: 10.25 };
	await client.setDisplay({ ...cas(await row()), display });
	assert.deepEqual((await createInventoryAdmin(options).getState()).rows[0].display, display);
	const offSale = await client.quarantine({ ...cas(await row()), quantity: "2" });
	assert.equal((await row()).available, "5");
	assert.equal((await row()).quarantine, "2");
	await client.revert({ ...cas(await row()), receiptId: offSale.receiptId });
	assert.equal((await row()).quarantine, "0");
	assert.equal((await row()).available, "5");
	const archive = cas(await row());
	const saved = await client.untrack(archive);
	assert.equal((await row()).skuId, null);
	assert.equal(await store.readManagedSku({ poolId: options.poolId, skuId }), null);
	assert.equal(await store.readBalance({ poolId: options.poolId, skuId, locationId: options.locationId }), null);
	assert.deepEqual(await store.runTransaction(options.poolId, tx => tx.listLocationBalanceBlockers(options.locationId)), []);
	assert.deepEqual(await store.listManagedSkus(options), []);
	await client.track(track("g", "3.25"));
	assert.deepEqual(await client.untrack(archive), saved);
	const next = await row();
	assert.notEqual(next.skuId, skuId);
	assert.equal(next.unit, "g");
	assert.deepEqual(next.display, DEFAULT_DISPLAY);
	assert.equal((await client.getReceipts(next.skuId)).length, 1);
	assert.ok((await client.getReceipts(skuId)).some(r => r.receiptId === first.receiptId));
	await assert.rejects(client.revert({ ...cas(next), receiptId: first.receiptId }), { code: "NOT_FOUND" });
	await assert.rejects(client.adjust({ ...cas(next), skuId, delta: "1" }), { code: "NOT_FOUND" });
	assert.equal(db.prepare("SELECT count(*) AS n FROM inventory_skus").get().n, 2);
	assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
	assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
});

test("holds fence count, revert and archive, including active tickets with inconsistent balance projection", async t => {
	const { client, row, port, binding, db } = await setup(t);
	await client.track(track("each", "1"));
	const receipt = await client.receive({ ...cas(await row()), quantity: "4" });
	const previous = await row();
	const { skuId } = previous;
	const held = await port.reserve({ operationId: "hold", binding, requirements: [{ skuId, quantity: 3, allowBackorders: false }] });
	assert.equal(held.outcome, "reserved");
	await assert.rejects(client.untrack(cas(previous)), { code: "RESERVED_NONZERO" });
	await assert.rejects(client.revert({ ...cas(previous), receiptId: receipt.receiptId }), error => {
		assert.equal(error.code, "VERSION_CONFLICT");
		assert.partialDeepStrictEqual(error.currentRow, { onHand: "5", reserved: "3", available: "2" });
		return true;
	});
	await assert.rejects(client.revert({ ...cas(await row()), receiptId: receipt.receiptId }), { code: "VALIDATION" });
	for (const delta of ["-3", "-6", "0.1"]) await assert.rejects(client.adjust({ ...cas(await row()), delta }), { code: "VALIDATION" });
	assert.equal((await row()).onHand, "5");
	db.exec("UPDATE inventory_balances SET reserved_value = '0', available_value = on_hand_value");
	await assert.rejects(client.untrack(cas(await row())), { code: "RESERVED_NONZERO" });
});

test("unpack rejects an untracked ticket identity even after the same code is tracked again", async t => {
	const { client, row, port, binding, store, options } = await setup(t);
	const { command } = fixture(store);
	await client.track(track("each", "2"));
	const { skuId } = await row();
	const { ticketIds: [reservationId] } = await port.reserve({
		operationId: "order", binding, requirements: [{ skuId, quantity: 2, allowBackorders: false }],
	});
	const packed = await port.pack(command("stock.pack", { reservationId }));
	assert.equal(packed.outcome, "packed");
	await client.untrack(cas(await row()));
	await client.track(track("each", "3"));
	const replacement = await row();
	assert.notEqual(replacement.skuId, skuId);

	const unpack = command("stock.unpack", { reservationId });
	const rejected = await port.unpack(unpack);
	assert.partialDeepStrictEqual(rejected, { outcome: "rejected", code: "sku_not_registered" });
	assert.deepEqual(await port.unpack(unpack), rejected);
	assert.deepEqual(await store.runTransaction(options.poolId, tx => tx.getReservation(reservationId)), packed.reservation);
	assert.deepEqual(await row(), replacement);
});

test("archive refuses stock at a location outside the displayed counts and stale stock versions", async t => {
	const { client, options, row, store } = await setup(t);
	await client.track(track());
	const stale = cas(await row());
	await client.receive({ ...cas(await row()), quantity: "1" });
	await assert.rejects(client.untrack(stale), { code: "VERSION_CONFLICT" });
	const { location, move } = fixture(store, options.poolId, options.siteId);
	const other = await location("Overflow");
	await move(stale.skuId, other, "each", "2");
	await assert.rejects(client.untrack(cas(await row())), { code: "VALIDATION" });
	assert.equal((await row()).skuId, stale.skuId);
});

test("v1 requires host authorization and a distinct return location; a failed opening leaves no identity", async t => {
	const { client, options, row, db } = await setup(t);
	assert.throws(() => createInventoryAdmin({ ...options, returnsId: options.locationId }));
	const denied = createAdminHandler(async () => { throw new InventoryError("FORBIDDEN", "Admin only"); });
	assert.equal((await denied(new Request("https://inventory.example/v1/state"))).status, 403);
	db.exec("CREATE TRIGGER fail_receipt BEFORE INSERT ON inventory_receipts BEGIN SELECT RAISE(ABORT, 'fixture'); END");
	await assert.rejects(client.track(track()), { code: "UNAVAILABLE" });
	assert.equal((await row()).skuId, null);
	assert.equal(db.prepare("SELECT count(*) AS n FROM inventory_balances").get().n, 0);
});

test("v1 SQLite HTTP: locations CRUD hides returns, protects primary, and blocks archiving non-empty location", async t => {
	const { client, options, row, store } = await setup(t);
	const initial = await client.listLocations();
	assert.equal(initial.length, 1);
	assert.equal(initial[0].locationId, options.locationId);
	assert.equal(initial[0].primary, true);
	assert.equal(initial.some(loc => loc.locationId === options.returnsId), false);

	// Returns location cannot be mutated through the admin API
	await assert.rejects(client.renameLocation({ commandId: crypto.randomUUID(), locationId: options.returnsId, name: "Hacked" }), { code: "NOT_FOUND" });
	await assert.rejects(client.archiveLocation({ commandId: crypto.randomUUID(), locationId: options.returnsId }), { code: "NOT_FOUND" });
	// Primary fulfillment location cannot be archived
	await assert.rejects(client.archiveLocation({ commandId: crypto.randomUUID(), locationId: options.locationId }), { code: "VALIDATION" });

	// Create, rename, archive, and restore a secondary location
	const created = await client.createLocation({ commandId: crypto.randomUUID(), name: "East Warehouse" });
	assert.ok(created.locationId);
	await client.renameLocation({ commandId: crypto.randomUUID(), locationId: created.locationId, name: "East Hub" });
	assert.equal((await client.listLocations()).find(l => l.locationId === created.locationId).name, "East Hub");

	// Non-empty secondary location cannot be archived
	await client.track(track("each", "10"));
	const { skuId } = await row();
	const { move } = fixture(store, options.poolId, options.siteId);
	await move(skuId, created.locationId, "each", "2");
	await assert.rejects(client.archiveLocation({ commandId: crypto.randomUUID(), locationId: created.locationId }), { code: "VALIDATION" });

	// Empty secondary location archives and restores cleanly
	const emptyLoc = await client.createLocation({ commandId: crypto.randomUUID(), name: "Overflow" });
	await client.archiveLocation({ commandId: crypto.randomUUID(), locationId: emptyLoc.locationId });
	assert.equal((await client.listLocations()).find(l => l.locationId === emptyLoc.locationId).status, "archived");
	await client.restoreLocation({ commandId: crypto.randomUUID(), locationId: emptyLoc.locationId });
	assert.equal((await client.listLocations()).find(l => l.locationId === emptyLoc.locationId).status, "active");
});

test("v1 SQLite HTTP: multi-location stock transfer create, dispatch, receive, cancel, CAS, and idempotency", async t => {
	const { client, options, row, store, db } = await setup(t);
	await client.track(track("each", "10"));
	const { skuId } = await row();
	const second = await client.createLocation({ commandId: crypto.randomUUID(), name: "West Depot" });

	// Rejects returns location and identical origin/destination
	await assert.rejects(client.createTransfer({
		commandId: crypto.randomUUID(),
		originLocationId: options.locationId,
		destinationLocationId: options.returnsId,
		lines: [{ skuId, quantity: "2" }],
		expectedDispatchDate: "2026-06-01",
		expectedArrivalDate: "2026-06-03",
	}), { code: "VALIDATION" });
	await assert.rejects(client.createTransfer({
		commandId: crypto.randomUUID(),
		originLocationId: options.locationId,
		destinationLocationId: options.locationId,
		lines: [{ skuId, quantity: "2" }],
		expectedDispatchDate: "2026-06-01",
		expectedArrivalDate: "2026-06-03",
	}), { code: "VALIDATION" });

	// Create transfer (idempotent on same commandId)
	const createCmd = {
		commandId: crypto.randomUUID(),
		originLocationId: options.locationId,
		destinationLocationId: second.locationId,
		lines: [{ skuId, quantity: "4" }],
		expectedDispatchDate: "2026-06-01",
		expectedArrivalDate: "2026-06-03",
		note: "Restock West Depot",
	};
	const created = await client.createTransfer(createCmd);
	assert.deepEqual(await client.createTransfer(createCmd), created);

	const listed1 = await client.listTransfers({ view: "open" });
	assert.equal(listed1.rows.length, 1);
	assert.equal(listed1.nextCursor, null);
	assert.equal(listed1.rows[0].status, "created");
	assert.equal(listed1.rows[0].lines[0].sku, product.sku);
	assert.equal((await row()).available, "6");

	// Stale version rejected with VERSION_CONFLICT
	await assert.rejects(client.dispatchTransfer({
		commandId: crypto.randomUUID(),
		transferId: created.transferId,
		expectedVersion: "99",
	}), { code: "VERSION_CONFLICT" });

	// Dispatch -> Receive moves stock from Fulfillment (10 -> 6) to West Depot (0 -> 4)
	await client.dispatchTransfer({ commandId: crypto.randomUUID(), transferId: created.transferId, expectedVersion: listed1.rows[0].version });
	// Re-dispatching with stale version/state maps transfer_not_created to VERSION_CONFLICT for UI reconciliation
	await assert.rejects(client.dispatchTransfer({
		commandId: crypto.randomUUID(),
		transferId: created.transferId,
		expectedVersion: listed1.rows[0].version,
	}), { code: "VERSION_CONFLICT" });
	const listed2 = await client.listTransfers({ view: "open" });
	assert.equal(listed2.rows[0].status, "in_transit");
	await client.receiveTransfer({ commandId: crypto.randomUUID(), transferId: created.transferId, expectedVersion: listed2.rows[0].version });
	const listed3 = await client.listTransfers({ view: "done" });
	assert.equal(listed3.rows[0].status, "received");
	assert.equal((await row()).onHand, "6");
	const destBalance = await store.readBalance({ poolId: options.poolId, skuId, locationId: second.locationId });
	assert.equal(destBalance.onHand.value, "4");

	// Cancel transfer releases committed stock back to available
	const secondCmd = {
		commandId: crypto.randomUUID(),
		originLocationId: options.locationId,
		destinationLocationId: second.locationId,
		lines: [{ skuId, quantity: "2" }],
		expectedDispatchDate: "2026-06-04",
		expectedArrivalDate: "2026-06-05",
	};
	const secondTransfer = await client.createTransfer(secondCmd);
	assert.equal((await row()).available, "4");
	const openTransfer = (await client.listTransfers({ view: "open" })).rows.find(tr => tr.transferId === secondTransfer.transferId);
	await client.cancelTransfer({ commandId: crypto.randomUUID(), transferId: secondTransfer.transferId, expectedVersion: openTransfer.version });
	assert.equal((await row()).available, "6");

	// Keyset pagination traverses all completed transfers beyond a single page
	const page1 = await client.listTransfers({ view: "done", limit: 1 });
	assert.equal(page1.rows.length, 1);
	assert.ok(page1.nextCursor);
	const page2 = await client.listTransfers({ view: "done", limit: 1, cursor: page1.nextCursor });
	assert.equal(page2.rows.length, 1);
	assert.equal(page2.nextCursor, null);
	assert.notEqual(page1.rows[0].transferId, page2.rows[0].transferId);
	const allDone = [...page1.rows, ...page2.rows];
	assert.equal(allDone.find(tr => tr.transferId === secondTransfer.transferId).status, "canceled");

	// Replay createTransfer after SKU is untracked returns exact original receipt (and rejects modified contents)
	await client.adjust({ ...cas(await row()), delta: "-6" });
	// Clear secondary location stock via a transfer back to primary so untrack is allowed
	const returnTransfer = await client.createTransfer({
		commandId: crypto.randomUUID(),
		originLocationId: second.locationId,
		destinationLocationId: options.locationId,
		lines: [{ skuId, quantity: "4" }],
		expectedDispatchDate: "2026-06-06",
		expectedArrivalDate: "2026-06-06",
	});
	const retOpen = (await client.listTransfers({ view: "open" })).rows.find(tr => tr.transferId === returnTransfer.transferId);
	await client.dispatchTransfer({ commandId: crypto.randomUUID(), transferId: returnTransfer.transferId, expectedVersion: retOpen.version });
	const retTransit = (await client.listTransfers({ view: "open" })).rows.find(tr => tr.transferId === returnTransfer.transferId);
	await client.receiveTransfer({ commandId: crypto.randomUUID(), transferId: returnTransfer.transferId, expectedVersion: retTransit.version });
	await client.untrack(cas(await row()));
	assert.deepEqual(await client.createTransfer(secondCmd), secondTransfer);
	await assert.rejects(client.createTransfer({ ...secondCmd, lines: [{ skuId, quantity: "3" }] }), { code: "VALIDATION" });
	// Historical transfer list retains archived SKU code
	const doneAfterUntrack = await client.listTransfers({ view: "done" });
	assert.equal(doneAfterUntrack.rows.find(tr => tr.transferId === secondTransfer.transferId).lines[0].sku, product.sku);
	assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
});
