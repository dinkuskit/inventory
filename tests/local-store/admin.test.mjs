import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAdminHandler, createInventoryAdmin } from "@dinkuskit/inventory";
import { createHttpAdminClient, DEFAULT_DISPLAY, InventoryError } from "@dinkuskit/inventory/admin-contract";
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
