import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";

import {
	createExecuteStockTransferCommand,
	createPackSomeStock,
	createReadSkuLocationBalance,
	createReleaseStock,
	createReserveStock,
	createSetOpeningBalance,
	createUnpackStock,
} from "../../src/index.ts";
import { createLocalSqliteTestStore } from "../../src/storage/local-sqlite-test-store.ts";
import { createFixtureLocation } from "../helpers/location-fixture.mjs";
import { createFixtureManagedSku } from "../helpers/managed-sku-fixture.mjs";

const principal = Object.freeze({
	kind: "human",
	id: "principal_test_operator",
	displayName: "Test Operator",
	surface: "test",
});

async function databasePath(t, label) {
	const directory = await mkdtemp(
		join(tmpdir(), `dinkuskit-inventory-reserve-${label}-`),
	);
	t.after(() => rm(directory, { recursive: true, force: true }));
	return join(directory, "inventory.sqlite");
}

async function seedHats(store) {
	await createFixtureLocation(store);
	await createFixtureManagedSku(store, { skuId: "sku_hat" });
	const opening = await createSetOpeningBalance({
		store,
		now: () => new Date("2026-08-29T10:00:00.000Z"),
		createReceiptId: () => "rcpt_opening_hat",
	})(
		{
			schema: "dinkuskit.inventory.command/v1",
			commandId: "cmd_opening_hat",
			type: "stock.opening_balance",
			context: {
				siteId: "site_test",
				poolId: "pool_test",
				locationId: "location_north",
			},
			payload: { skuId: "sku_hat", quantity: { value: "10", unit: "each" } },
			reason: { code: "opening_balance", note: "Set Initial Stock" },
			references: [],
			expectedVersions: [
				{ skuId: "sku_hat", locationId: "location_north", version: "0" },
			],
		},
		{ principal },
	);
	assert.equal(opening.outcome, "committed");
}

function reserveCommand(overrides = {}) {
	return {
		schema: "dinkuskit.inventory.command/v1",
		commandId: "cmd_reserve_hat",
		type: "stock.reserve",
		context: {
			siteId: "site_test",
			poolId: "pool_test",
			locationId: "location_north",
		},
		payload: {
			skuId: "sku_hat",
			quantity: { value: "3", unit: "each" },
			orderLine: { kind: "commerce.order_line", id: "OL-1842" },
		},
		references: [],
		...overrides,
	};
}

test("reserve holds available stock and release returns it", async (t) => {
	const store = createLocalSqliteTestStore({
		filePath: await databasePath(t, "happy"),
	});
	await seedHats(store);
	const reserve = createReserveStock({
		store,
		now: () => new Date("2026-09-25T12:00:00.000Z"),
		createReservationId: () => "rsv_hat_001",
		createReceiptId: () => "rcpt_reserve_hat",
	});
	const result = await reserve(reserveCommand(), { principal });
	assert.equal(result.outcome, "reserved");
	assert.equal(result.reservation.reservationId, "rsv_hat_001");
	assert.equal(result.reservation.status, "not_shipped");
	const read = createReadSkuLocationBalance({ store });
	assert.deepEqual(
		(await read({
			poolId: "pool_test",
			locationId: "location_north",
			skuId: "sku_hat",
		})).balance,
		{
			poolId: "pool_test",
			locationId: "location_north",
			skuId: "sku_hat",
			onHand: { value: "10", unit: "each" },
			reserved: { value: "3", unit: "each" },
			outgoingTransferCommitted: { value: "0", unit: "each" },
			available: { value: "7", unit: "each" },
			expected: { value: "0", unit: "each" },
			inTransit: { value: "0", unit: "each" },
			version: "2",
			hasStockHistory: true,
		},
	);
	assert.equal(
		(await reserve(reserveCommand(), { principal })).outcome,
		"reserved",
	);

	const release = createReleaseStock({
		store,
		now: () => new Date("2026-09-25T12:05:00.000Z"),
		createReceiptId: () => "rcpt_release_hat",
	});
	const released = await release(
		{
			schema: "dinkuskit.inventory.command/v1",
			commandId: "cmd_release_hat",
			type: "stock.release",
			context: { siteId: "site_test", poolId: "pool_test" },
			payload: { reservationId: "rsv_hat_001" },
			references: [],
		},
		{ principal },
	);
	assert.equal(released.outcome, "released");
	assert.equal(released.reservation.status, "canceled");
	assert.equal(
		(await read({
			poolId: "pool_test",
			locationId: "location_north",
			skuId: "sku_hat",
		})).balance.available.value,
		"10",
	);
	assert.equal(
		(await read({
			poolId: "pool_test",
			locationId: "location_north",
			skuId: "sku_hat",
		})).balance.reserved.value,
		"0",
	);
});

test("reserve fails closed when available is short", async (t) => {
	const store = createLocalSqliteTestStore({
		filePath: await databasePath(t, "short"),
	});
	await seedHats(store);
	const reserve = createReserveStock({
		store,
		now: () => new Date("2026-09-25T12:00:00.000Z"),
		createReservationId: () => "rsv_too_much",
		createReceiptId: () => "rcpt_too_much",
	});
	const result = await reserve(
		reserveCommand({
			commandId: "cmd_reserve_too_much",
			payload: {
				skuId: "sku_hat",
				quantity: { value: "11", unit: "each" },
				orderLine: { kind: "commerce.order_line", id: "OL-9" },
			},
		}),
		{ principal },
	);
	assert.equal(result.outcome, "rejected");
	assert.equal(result.code, "insufficient_available");
});

test("the same order line returns the original hold or conflicts", async (t) => {
	const store = createLocalSqliteTestStore({
		filePath: await databasePath(t, "unique"),
	});
	await seedHats(store);
	const reserve = createReserveStock({
		store,
		now: () => new Date("2026-09-25T12:00:00.000Z"),
		createReservationId: () => "rsv_hat_001",
		createReceiptId: () => "rcpt_reserve_hat",
	});
	const first = await reserve(reserveCommand(), { principal });
	assert.equal(first.outcome, "reserved");
	const existing = await reserve(
		reserveCommand({ commandId: "cmd_reserve_hat_retry" }),
		{ principal },
	);
	assert.equal(existing.outcome, "existing");
	assert.equal(existing.reservation.reservationId, "rsv_hat_001");
	const conflict = await reserve(
		reserveCommand({
			commandId: "cmd_reserve_hat_conflict",
			payload: {
				skuId: "sku_hat",
				quantity: { value: "4", unit: "each" },
				orderLine: { kind: "commerce.order_line", id: "OL-1842" },
			},
		}),
		{ principal },
	);
	assert.equal(conflict.outcome, "rejected");
	assert.equal(conflict.code, "order_line_conflict");
});

test("a released order line deduplicates against its durable history", async (t) => {
	const store = createLocalSqliteTestStore({
		filePath: await databasePath(t, "again"),
	});
	await seedHats(store);
	let nextId = "rsv_hat_001";
	const reserve = createReserveStock({
		store,
		now: () => new Date("2026-09-25T12:00:00.000Z"),
		createReservationId: () => nextId,
		createReceiptId: () => `rcpt_${nextId}`,
	});
	assert.equal((await reserve(reserveCommand(), { principal })).outcome, "reserved");
	const release = createReleaseStock({
		store,
		now: () => new Date("2026-09-25T12:05:00.000Z"),
		createReceiptId: () => "rcpt_release_hat",
	});
	assert.equal(
		(
			await release(
				{
					schema: "dinkuskit.inventory.command/v1",
					commandId: "cmd_release_hat",
					type: "stock.release",
					context: { siteId: "site_test", poolId: "pool_test" },
					payload: { reservationId: "rsv_hat_001" },
					references: [],
				},
				{ principal },
			)
		).outcome,
		"released",
	);
	nextId = "rsv_hat_002";
	const again = await reserve(
		reserveCommand({ commandId: "cmd_reserve_hat_again" }),
		{ principal },
	);
	assert.equal(again.outcome, "existing");
	assert.equal(again.reservation.reservationId, "rsv_hat_001");
});

test("distinct order lines with a separator keep separate holds", async (t) => {
	const store = createLocalSqliteTestStore({
		filePath: await databasePath(t, "separator"),
	});
	await seedHats(store);
	let nextId = "rsv_sep_1";
	const reserve = createReserveStock({
		store,
		now: () => new Date("2026-09-25T12:00:00.000Z"),
		createReservationId: () => nextId,
		createReceiptId: () => `rcpt_${nextId}`,
	});
	const first = await reserve(
		reserveCommand({
			commandId: "cmd_sep_1",
			payload: {
				skuId: "sku_hat",
				quantity: { value: "3", unit: "each" },
				orderLine: { kind: "a\u001fb", id: "c" },
			},
		}),
		{ principal },
	);
	assert.equal(first.outcome, "reserved");
	nextId = "rsv_sep_2";
	const second = await reserve(
		reserveCommand({
			commandId: "cmd_sep_2",
			payload: {
				skuId: "sku_hat",
				quantity: { value: "3", unit: "each" },
				orderLine: { kind: "a", id: "b\u001fc" },
			},
		}),
		{ principal },
	);
	assert.equal(second.outcome, "reserved");
	assert.equal(second.reservation.reservationId, "rsv_sep_2");
});

test("outgoing transfer commitments reduce reservable stock", async (t) => {
	const store = createLocalSqliteTestStore({
		filePath: await databasePath(t, "transfer"),
	});
	await seedHats(store);
	await createFixtureLocation(store, {
		locationId: "location_south",
		name: "South",
	});
	const transfer = await createExecuteStockTransferCommand({
		store,
		now: () => new Date("2026-09-25T11:00:00.000Z"),
		createTransferId: () => "trn_hats",
		createTransferReference: () => "ST-1",
		createReceiptId: () => "rcpt_transfer_hats",
	})(
		{
			schema: "dinkuskit.inventory.command/v1",
			commandId: "cmd_create_transfer",
			type: "transfer.create",
			context: { siteId: "site_test", poolId: "pool_test" },
			payload: {
				reference: null,
				originLocationId: "location_north",
				destinationLocationId: "location_south",
				expectedDispatchDate: "2026-09-26",
				expectedArrivalDate: "2026-09-27",
				note: null,
				lines: [{ skuId: "sku_hat", quantity: { value: "8", unit: "each" } }],
			},
			references: [],
			expectedVersions: [],
		},
		{ principal },
	);
	assert.equal(transfer.outcome, "committed");
	const reserve = createReserveStock({
		store,
		now: () => new Date("2026-09-25T12:00:00.000Z"),
		createReservationId: () => "rsv_after_transfer",
		createReceiptId: () => "rcpt_after_transfer",
	});
	const result = await reserve(
		reserveCommand({
			commandId: "cmd_reserve_after_transfer",
			payload: {
				skuId: "sku_hat",
				quantity: { value: "3", unit: "each" },
				orderLine: { kind: "commerce.order_line", id: "OL-1" },
			},
		}),
		{ principal },
	);
	assert.equal(result.outcome, "rejected");
	assert.equal(result.code, "insufficient_available");
});

test("release rejects a partially packed reservation until its packed stock is unpacked", async (t) => {
	const store = createLocalSqliteTestStore({
		filePath: await databasePath(t, "partial-release"),
	});
	await seedHats(store);
	let receipt = 0;
	const nextReceipt = () => `rcpt_partial_${++receipt}`;
	const reserve = createReserveStock({
		store,
		now: () => new Date("2026-09-25T12:00:00.000Z"),
		createReservationId: () => "rsv_partial_001",
		createReceiptId: nextReceipt,
	});
	assert.equal(
		(await reserve(
			reserveCommand({ commandId: "cmd_reserve_partial" }),
			{ principal },
		)).outcome,
		"reserved",
	);
	const packedSome = await createPackSomeStock({
		store,
		now: () => new Date("2026-09-25T12:05:00.000Z"),
		createReceiptId: nextReceipt,
	})(
		{
			schema: "dinkuskit.inventory.command/v1",
			commandId: "cmd_pack_some_partial",
			type: "stock.pack_some",
			context: { siteId: "site_test", poolId: "pool_test" },
			payload: {
				reservationId: "rsv_partial_001",
				quantity: { value: "1", unit: "each" },
			},
			references: [],
		},
		{ principal },
	);
	assert.equal(packedSome.outcome, "packed_some");
	assert.equal(packedSome.reservation.status, "partially_packed");

	const release = createReleaseStock({
		store,
		now: () => new Date("2026-09-25T12:06:00.000Z"),
		createReceiptId: nextReceipt,
	});
	const releaseCommandFor = (commandId) => ({
		schema: "dinkuskit.inventory.command/v1",
		commandId,
		type: "stock.release",
		context: { siteId: "site_test", poolId: "pool_test" },
		payload: { reservationId: "rsv_partial_001" },
		references: [],
	});
	const refused = await release(
		releaseCommandFor("cmd_release_partial_refused"),
		{ principal },
	);
	assert.equal(refused.outcome, "rejected");
	assert.equal(refused.code, "reservation_already_packed");

	const read = createReadSkuLocationBalance({ store });
	const balanceOf = async () =>
		(await read({
			poolId: "pool_test",
			locationId: "location_north",
			skuId: "sku_hat",
		})).balance;
	const stranded = await balanceOf();
	// The one packed hat stays out of on-hand and the two unpacked hats stay
	// reserved: release stranded neither bucket.
	assert.equal(stranded.onHand.value, "9");
	assert.equal(stranded.reserved.value, "2");
	assert.equal(stranded.available.value, "7");

	const unpacked = await createUnpackStock({
		store,
		now: () => new Date("2026-09-25T12:07:00.000Z"),
		createReceiptId: nextReceipt,
	})(
		{
			schema: "dinkuskit.inventory.command/v1",
			commandId: "cmd_unpack_partial",
			type: "stock.unpack",
			context: { siteId: "site_test", poolId: "pool_test" },
			payload: { reservationId: "rsv_partial_001" },
			references: [],
		},
		{ principal },
	);
	assert.equal(unpacked.outcome, "unpacked");
	const released = await release(
		releaseCommandFor("cmd_release_partial_after_unpack"),
		{ principal },
	);
	assert.equal(released.outcome, "released");
	const restored = await balanceOf();
	assert.equal(restored.onHand.value, "10");
	assert.equal(restored.reserved.value, "0");
	assert.equal(restored.available.value, "10");
});

// Historical IDs sort before the live hold: lookup must prefer lifecycle, not ID.
test("order-line lookup prefers live holds over historical reservations", async (t) => {
 const filePath = await databasePath(t, "live-precedence");
 const store = createLocalSqliteTestStore({ filePath });
 t.after(() => store.close());
 const db = new DatabaseSync(filePath);
 t.after(() => db.close());
 for (const status of ["not_shipped", "partially_packed"]) {
  const key = `order-line-${status}`;
  for (const [id, state] of [["a_history", "canceled"], ["b_history", "packed"], ["c_history", "delivered"], ["z_live", status]]) {
   db.prepare(`INSERT INTO inventory_reservations (pool_id, reservation_id, order_line_key, status, version, reservation_json) VALUES (?, ?, ?, ?, 1, ?)`).run("pool_test", `${key}-${id}`, key, state, JSON.stringify({ reservationId: `${key}-${id}`, status: state }));
  }
  const found = await store.runTransaction("pool_test", tx => tx.getReservationByOrderLineKey(key));
  assert.equal(found.reservationId, `${key}-z_live`);
  db.prepare("DELETE FROM inventory_reservations WHERE reservation_id = ?").run(`${key}-z_live`);
  const historical = await store.runTransaction("pool_test", tx => tx.getReservationByOrderLineKey(key));
  assert.equal(historical.reservationId, `${key}-b_history`);
 }
});

// Predecessor databases allowed a replacement after canceling the original hold.
test("reopened predecessor history resolves the later fulfilled replacement", async (t) => {
 for (const status of ["packed", "delivered"]) {
  const filePath = await databasePath(t, `replacement-${status}`);
  let store = createLocalSqliteTestStore({ filePath });
  await seedHats(store);
  store.close();
  const db = new DatabaseSync(filePath);
  const orderLine = { kind: "commerce.order_line", id: "OL-1842" };
  for (const [id, lifecycle, quantity, createdAt] of [
   ["a_old", "canceled", "3", "2026-09-25T12:00:00.000Z"],
   ["z_new", status, "5", "2026-09-25T13:00:00.000Z"],
  ]) {
   const record = { schema: "dinkuskit.inventory.reservation/v1", reservationId: id,
    poolId: "pool_test", locationId: "location_north", skuId: "sku_hat", orderLine,
    quantity: { value: "0", unit: "each" }, originalQuantity: { value: quantity, unit: "each" },
    status: lifecycle, version: "2", createdAt, createdBy: principal };
   db.prepare(`INSERT INTO inventory_reservations (pool_id, reservation_id, order_line_key, status, version, reservation_json) VALUES (?, ?, ?, ?, 2, ?)`).run("pool_test", id, JSON.stringify([orderLine.kind, orderLine.id]), lifecycle, JSON.stringify(record));
  }
  db.close();
  store = createLocalSqliteTestStore({ filePath });
  const result = await createReserveStock({ store, now: () => new Date("2026-09-25T14:00:00.000Z"), createReservationId: () => "unexpected", createReceiptId: () => "rcpt_retry" })(reserveCommand({
   commandId: `cmd_retry_${status}`, payload: { skuId: "sku_hat", orderLine, quantity: { value: "5", unit: "each" } },
  }), { principal });
  assert.equal(result.outcome, "existing");
  assert.equal(result.reservation.reservationId, "z_new");
  store.close();
 }
});
