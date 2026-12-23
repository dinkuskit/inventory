import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";

import {
	createCheckoutInventoryPort,
	createReleaseCheckoutBasket,
	createReserveCheckoutBasket,
	createReserveStock,
	createSetOpeningBalance,
} from "../../src/index.ts";
import { createLocalSqliteTestStore } from "../../src/storage/local-sqlite-test-store.ts";
import { createFixtureLocation } from "../helpers/location-fixture.mjs";
import { createFixtureManagedSku } from "../helpers/managed-sku-fixture.mjs";

const principal = Object.freeze({
	kind: "human",
	id: "principal_checkout_operator",
	displayName: "Checkout Operator",
	surface: "test",
});
const binding = Object.freeze({
	providerRef: "dinkuskit.inventory",
	poolId: "pool_test",
	defaultFulfillmentLocationId: "location_north",
});
const execution = Object.freeze({ principal, siteId: "site_test" });
const now = () => new Date("2026-12-14T12:00:00.000Z");

async function seededFile(t, label) {
	const directory = await mkdtemp(
		join(tmpdir(), `dinkuskit-inventory-checkout-race-${label}-`),
	);
	t.after(() => rm(directory, { recursive: true, force: true }));
	const filePath = join(directory, "inventory.sqlite");
	const store = createLocalSqliteTestStore({ filePath });
	await createFixtureLocation(store);
	await createFixtureManagedSku(store, { skuId: "sku_hat" });
	const opening = await createSetOpeningBalance({
		store,
		now,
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
			payload: { skuId: "sku_hat", quantity: { value: "5", unit: "each" } },
			reason: { code: "opening_balance", note: "Set Initial Stock" },
			references: [],
			expectedVersions: [
				{ skuId: "sku_hat", locationId: "location_north", version: "0" },
			],
		},
		{ principal },
	);
	assert.equal(opening.outcome, "committed");
	await store.close();
	return filePath;
}

function connection(t, filePath) {
	const store = createLocalSqliteTestStore({ filePath });
	t.after(() => store.close());
	return store;
}

function dependencies(store, suffix) {
	return {
		store,
		binding,
		now,
		createReservationId: () => `rsv_${suffix}`,
		createReceiptId: () => `rcpt_${suffix}`,
	};
}

function basket(operationId, quantity) {
	return {
		operationId,
		binding: { ...binding },
		requirements: [{ skuId: "sku_hat", quantity, allowBackorders: false }],
	};
}

function hatRow(filePath) {
	const database = new DatabaseSync(filePath);
	const row = database
		.prepare(
			`SELECT on_hand_value, reserved_value, available_value
			 FROM inventory_balances WHERE sku_id = 'sku_hat'`,
		)
		.get();
	const holds = database
		.prepare(
			"SELECT reservation_id, status FROM inventory_reservations ORDER BY reservation_id",
		)
		.all()
		.map((hold) => ({ ...hold }));
	database.close();
	return {
		onHand: row.on_hand_value,
		reserved: row.reserved_value,
		available: row.available_value,
		holds,
	};
}

function corruptHatBalance(filePath, assignments) {
	const database = new DatabaseSync(filePath);
	database
		.prepare(`UPDATE inventory_balances SET ${assignments} WHERE sku_id = 'sku_hat'`)
		.run();
	database.close();
}

test("a checkout basket racing a named order hold cannot double-allocate stock", async (t) => {
	const filePath = await seededFile(t, "mixed");
	const left = connection(t, filePath);
	const right = connection(t, filePath);

	const [checkout, order] = await Promise.all([
		createReserveCheckoutBasket(dependencies(left, "checkout"))(
			basket("op_mixed", 4),
			execution,
		),
		createReserveStock(dependencies(right, "order"))(
			{
				schema: "dinkuskit.inventory.command/v1",
				commandId: "cmd_reserve_order",
				type: "stock.reserve",
				context: {
					siteId: "site_test",
					poolId: "pool_test",
					locationId: "location_north",
				},
				payload: {
					skuId: "sku_hat",
					quantity: { value: "4", unit: "each" },
					orderLine: { kind: "commerce.order_line", id: "OL-mixed" },
				},
				references: [],
			},
			{ principal },
		),
	]);

	assert.deepEqual([checkout.outcome, order.outcome].sort(), [
		"rejected",
		"reserved",
	]);
	const row = hatRow(filePath);
	assert.deepEqual([row.onHand, row.reserved, row.available], ["5", "4", "1"]);
	assert.equal(row.holds.length, 1);
});

test("a basket fails closed when stored available overstates the row", async (t) => {
	const filePath = await seededFile(t, "overstated");
	const store = connection(t, filePath);
	const first = await createReserveCheckoutBasket(dependencies(store, "first"))(
		basket("op_first", 4),
		execution,
	);
	assert.equal(first.outcome, "reserved");
	// Only 1 is truly free; the derived column claims all 5 still are.
	corruptHatBalance(filePath, "available_value = '5'");

	await assert.rejects(
		createReserveCheckoutBasket(dependencies(store, "second"))(
			basket("op_second", 3),
			execution,
		),
		/Balance conservation invariant violated/,
	);
	const port = createCheckoutInventoryPort({
		...dependencies(store, "port"),
		...execution,
	});
	assert.equal(await port.reserve(basket("op_third", 3)), "unknown");

	const row = hatRow(filePath);
	assert.equal(row.reserved, "4");
	assert.deepEqual(row.holds, [
		{ reservation_id: "rsv_first", status: "not_shipped" },
	]);
});

test("a release never drives reserved stock below zero", async (t) => {
	const filePath = await seededFile(t, "short-reserved");
	const store = connection(t, filePath);
	const held = await createReserveCheckoutBasket(dependencies(store, "held"))(
		basket("op_held", 4),
		execution,
	);
	assert.equal(held.outcome, "reserved");
	// A self-consistent row that no longer carries the hold's reserved stock.
	corruptHatBalance(filePath, "reserved_value = '1', available_value = '4'");

	await assert.rejects(
		createReleaseCheckoutBasket(dependencies(store, "release"))(
			basket("op_held", 4),
			execution,
		),
		/Balance conservation invariant violated/,
	);
	const port = createCheckoutInventoryPort({
		...dependencies(store, "port"),
		...execution,
	});
	assert.equal(await port.release(basket("op_held", 4)), "unknown");

	const row = hatRow(filePath);
	assert.deepEqual([row.onHand, row.reserved, row.available], ["5", "1", "4"]);
	assert.deepEqual(row.holds, [
		{ reservation_id: "rsv_held", status: "not_shipped" },
	]);
});
