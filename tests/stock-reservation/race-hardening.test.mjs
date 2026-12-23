import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";

import {
	createAdjustStock,
	createPackStock,
	createReadSkuLocationBalance,
	createReleaseStock,
	createReserveStock,
	createSetOpeningBalance,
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
const context = Object.freeze({
	siteId: "site_test",
	poolId: "pool_test",
	locationId: "location_north",
});
const now = () => new Date("2026-12-14T12:00:00.000Z");

async function seededFile(t, label) {
	const directory = await mkdtemp(
		join(tmpdir(), `dinkuskit-inventory-race-${label}-`),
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
			context,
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
	await store.close();
	return filePath;
}

/** A separate SQLite connection, as a second concurrent writer would hold. */
function connection(t, filePath) {
	const store = createLocalSqliteTestStore({ filePath });
	t.after(() => store.close());
	return store;
}

function reserveCommand(suffix, quantity, overrides = {}) {
	return {
		schema: "dinkuskit.inventory.command/v1",
		commandId: `cmd_reserve_${suffix}`,
		type: "stock.reserve",
		context,
		payload: {
			skuId: "sku_hat",
			quantity: { value: quantity, unit: "each" },
			orderLine: { kind: "commerce.order_line", id: `OL-${suffix}` },
		},
		references: [],
		...overrides,
	};
}

function reserver(store, suffix) {
	return createReserveStock({
		store,
		now,
		createReservationId: () => `rsv_${suffix}`,
		createReceiptId: () => `rcpt_reserve_${suffix}`,
	});
}

function holdCommand(type, suffix, reservationId) {
	return {
		schema: "dinkuskit.inventory.command/v1",
		commandId: `cmd_${suffix}`,
		type,
		context: { siteId: "site_test", poolId: "pool_test" },
		payload: { reservationId },
		references: [],
	};
}

async function hatBalance(store) {
	const read = await createReadSkuLocationBalance({ store })({
		poolId: "pool_test",
		locationId: "location_north",
		skuId: "sku_hat",
	});
	return read.balance;
}

function corruptHatBalance(filePath, assignments) {
	const database = new DatabaseSync(filePath);
	database
		.prepare(
			`UPDATE inventory_balances SET ${assignments}
			 WHERE pool_id = 'pool_test' AND location_id = 'location_north'
			   AND sku_id = 'sku_hat'`,
		)
		.run();
	database.close();
}

function reservationRows(filePath) {
	const database = new DatabaseSync(filePath);
	const rows = database
		.prepare(
			"SELECT reservation_id, status FROM inventory_reservations ORDER BY reservation_id",
		)
		.all();
	database.close();
	return rows.map((row) => ({ ...row }));
}

test("two writers racing for the same scarce stock cannot both hold it", async (t) => {
	const filePath = await seededFile(t, "scarce");
	const left = connection(t, filePath);
	const right = connection(t, filePath);

	const results = await Promise.all([
		reserver(left, "left")(reserveCommand("left", "6"), { principal }),
		reserver(right, "right")(reserveCommand("right", "6"), { principal }),
	]);

	assert.deepEqual(results.map((result) => result.outcome).sort(), [
		"rejected",
		"reserved",
	]);
	assert.equal(
		results.find((result) => result.outcome === "rejected").code,
		"insufficient_available",
	);
	const balance = await hatBalance(left);
	assert.equal(balance.onHand.value, "10");
	assert.equal(balance.reserved.value, "6");
	assert.equal(balance.available.value, "4");
	assert.equal(reservationRows(filePath).length, 1);
});

test("one command ID sent twice concurrently holds stock once", async (t) => {
	const filePath = await seededFile(t, "duplicate");
	const left = connection(t, filePath);
	const right = connection(t, filePath);
	const command = reserveCommand("same", "4");

	const [first, second] = await Promise.all([
		reserver(left, "same_left")(command, { principal }),
		reserver(right, "same_right")(command, { principal }),
	]);

	assert.equal(first.outcome, "reserved");
	assert.deepEqual(second, first);
	assert.equal((await hatBalance(left)).reserved.value, "4");
	assert.equal(reservationRows(filePath).length, 1);
});

test("release racing pack settles one hold exactly once", async (t) => {
	const filePath = await seededFile(t, "settle");
	const left = connection(t, filePath);
	const right = connection(t, filePath);
	const held = await reserver(left, "settle")(reserveCommand("settle", "3"), {
		principal,
	});
	assert.equal(held.outcome, "reserved");

	const [released, packed] = await Promise.all([
		createReleaseStock({
			store: left,
			now,
			createReceiptId: () => "rcpt_release_settle",
		})(holdCommand("stock.release", "release_settle", "rsv_settle"), {
			principal,
		}),
		createPackStock({
			store: right,
			now,
			createReceiptId: () => "rcpt_pack_settle",
		})(holdCommand("stock.pack", "pack_settle", "rsv_settle"), { principal }),
	]);

	const balance = await hatBalance(left);
	assert.equal(balance.reserved.value, "0");
	if (released.outcome === "released") {
		assert.equal(packed.outcome, "rejected");
		assert.equal(packed.code, "reservation_not_active");
		assert.equal(balance.onHand.value, "10");
		assert.equal(balance.available.value, "10");
	} else {
		assert.equal(packed.outcome, "packed");
		assert.equal(released.outcome, "rejected");
		assert.equal(released.code, "reservation_not_active");
		assert.equal(balance.onHand.value, "7");
		assert.equal(balance.available.value, "7");
	}
});

test("a hold racing a stock reduction never leaves stock oversold unseen", async (t) => {
	const filePath = await seededFile(t, "adjust");
	const left = connection(t, filePath);
	const right = connection(t, filePath);

	const [reserved, adjusted] = await Promise.all([
		reserver(left, "adjust")(reserveCommand("adjust", "5"), { principal }),
		createAdjustStock({
			store: right,
			now,
			createReceiptId: () => "rcpt_adjust_race",
		})(
			{
				schema: "dinkuskit.inventory.command/v1",
				commandId: "cmd_adjust_race",
				type: "stock.adjust",
				context,
				payload: { skuId: "sku_hat", delta: { value: "-8", unit: "each" } },
				reason: { note: "Water damage" },
				references: [],
				expectedVersions: [
					{ skuId: "sku_hat", locationId: "location_north", version: "1" },
				],
			},
			{ principal },
		),
	]);

	const balance = await hatBalance(left);
	if (reserved.outcome === "reserved") {
		// The reduction was planned against stock that has since been held, so
		// it must be previewed again rather than silently overselling the hold.
		assert.equal(adjusted.outcome, "rejected");
		assert.equal(adjusted.code, "stale_version");
		assert.deepEqual(
			[balance.onHand.value, balance.reserved.value, balance.available.value],
			["10", "5", "5"],
		);
	} else {
		assert.equal(adjusted.outcome, "committed");
		assert.equal(reserved.outcome, "rejected");
		assert.equal(reserved.code, "insufficient_available");
		assert.deepEqual(
			[balance.onHand.value, balance.reserved.value, balance.available.value],
			["2", "0", "2"],
		);
	}
});

test("a hold fails closed when stored available overstates the row", async (t) => {
	const filePath = await seededFile(t, "overstated");
	const store = connection(t, filePath);
	const held = await reserver(store, "first")(reserveCommand("first", "8"), {
		principal,
	});
	assert.equal(held.outcome, "reserved");
	// Only 2 are truly free; the derived column claims all 10 still are.
	corruptHatBalance(filePath, "available_value = '10'");

	await assert.rejects(
		reserver(store, "second")(reserveCommand("second", "5"), { principal }),
		/Balance conservation invariant violated/,
	);

	assert.deepEqual(reservationRows(filePath), [
		{ reservation_id: "rsv_first", status: "not_shipped" },
	]);
	assert.equal(await store.readCommand("cmd_reserve_second"), null);
	assert.equal((await store.readBalance({
		poolId: "pool_test",
		locationId: "location_north",
		skuId: "sku_hat",
	})).reserved.value, "8");
});

test("an understated row is not turned into a durable out-of-stock rejection", async (t) => {
	const filePath = await seededFile(t, "understated");
	const store = connection(t, filePath);
	corruptHatBalance(filePath, "available_value = '1'");

	await assert.rejects(
		reserver(store, "low")(reserveCommand("low", "5"), { principal }),
		/Balance conservation invariant violated/,
	);
	assert.equal(await store.readCommand("cmd_reserve_low"), null);

	// Once the row is repaired the same command identity still resolves.
	corruptHatBalance(filePath, "available_value = '10'");
	const retried = await reserver(store, "low")(reserveCommand("low", "5"), {
		principal,
	});
	assert.equal(retried.outcome, "reserved");
});

test("pack and release refuse to settle against an inconsistent row", async (t) => {
	const filePath = await seededFile(t, "settle-corrupt");
	const store = connection(t, filePath);
	const held = await reserver(store, "hold")(reserveCommand("hold", "3"), {
		principal,
	});
	assert.equal(held.outcome, "reserved");
	corruptHatBalance(filePath, "available_value = '9'");

	await assert.rejects(
		createPackStock({ store, now, createReceiptId: () => "rcpt_pack_bad" })(
			holdCommand("stock.pack", "pack_bad", "rsv_hold"),
			{ principal },
		),
		/Balance conservation invariant violated/,
	);
	await assert.rejects(
		createReleaseStock({ store, now, createReceiptId: () => "rcpt_release_bad" })(
			holdCommand("stock.release", "release_bad", "rsv_hold"),
			{ principal },
		),
		/Balance conservation invariant violated/,
	);
	assert.deepEqual(reservationRows(filePath), [
		{ reservation_id: "rsv_hold", status: "not_shipped" },
	]);
	assert.equal(await store.readCommand("cmd_pack_bad"), null);
	assert.equal(await store.readCommand("cmd_release_bad"), null);
});
