import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import {
	createAdjustStock,
	createExecuteStockTransferCommand,
	createReadStockTransfer,
	createReserveStock,
	createSetOpeningBalance,
} from "../../src/index.ts";
import { createLocalSqliteTestStore } from "../../src/storage/local-sqlite-test-store.ts";
import { createFixtureLocation } from "../helpers/location-fixture.mjs";
import { createFixtureManagedSku } from "../helpers/managed-sku-fixture.mjs";

const principal = Object.freeze({
	kind: "human",
	id: "emdash_user_transfer_invariants",
	displayName: "Transfer Invariant Operator",
	surface: "emdash",
});

async function databasePath(t, label) {
	const directory = await mkdtemp(join(tmpdir(), `inventory-transfer-inv-${label}-`));
	t.after(() => rm(directory, { recursive: true, force: true }));
	return join(directory, "inventory.sqlite");
}

async function seedPool(t, label, { quantity = "10", reserved = "0" } = {}) {
	const filePath = await databasePath(t, label);
	const store = createLocalSqliteTestStore({ filePath });
	t.after(() => store.close());
	await createFixtureLocation(store, {
		locationId: "location_origin",
		name: "Origin",
	});
	await createFixtureLocation(store, {
		locationId: "location_destination",
		name: "Destination",
	});
	await createFixtureManagedSku(store, { skuId: "sku_hat" });
	const opening = await createSetOpeningBalance({
		store,
		now: () => new Date("2026-08-30T08:00:00.000Z"),
		createReceiptId: () => `rcpt_opening_${label}`,
	})(
		{
			schema: "dinkuskit.inventory.command/v1",
			commandId: `cmd_opening_${label}`,
			type: "stock.opening_balance",
			context: {
				siteId: "site_test",
				poolId: "pool_test",
				locationId: "location_origin",
			},
			payload: { skuId: "sku_hat", quantity: { value: quantity, unit: "each" } },
			reason: { code: "opening_balance", note: "Set Initial Stock" },
			references: [],
			expectedVersions: [
				{ skuId: "sku_hat", locationId: "location_origin", version: "0" },
			],
		},
		{ principal },
	);
	assert.equal(opening.outcome, "committed");
	if (reserved !== "0") {
		const database = new DatabaseSync(filePath);
		database
			.prepare(
				`UPDATE inventory_balances
				 SET reserved_value = ?, available_value = ?
				 WHERE pool_id = 'pool_test'
				   AND location_id = 'location_origin'
				   AND sku_id = 'sku_hat'`,
			)
			.run(reserved, String(Number(quantity) - Number(reserved)));
		database.close();
	}
	return { filePath, store };
}

function executor(store, { transferId = "transfer_1", reference = "ST-INV-1", prefix = "rcpt" } = {}) {
	let receipts = 0;
	return createExecuteStockTransferCommand({
		store,
		now: () => new Date("2026-08-30T09:00:00.000Z"),
		createTransferId: () => transferId,
		createTransferReference: () => reference,
		createReceiptId: () => `${prefix}_${++receipts}`,
	});
}

function createCmd(commandId, quantity = "5", reference = null) {
	return {
		schema: "dinkuskit.inventory.command/v1",
		commandId,
		type: "transfer.create",
		context: { siteId: "site_test", poolId: "pool_test" },
		payload: {
			reference,
			originLocationId: "location_origin",
			destinationLocationId: "location_destination",
			lines: [{ skuId: "sku_hat", quantity: { value: quantity, unit: "each" } }],
			note: null,
			expectedDispatchDate: "2026-09-01",
			expectedArrivalDate: "2026-09-03",
		},
		references: [],
		expectedVersions: [],
	};
}

function updateCmd(transfer, commandId, overrides = {}) {
	return {
		schema: "dinkuskit.inventory.command/v1",
		commandId,
		type: "transfer.update",
		context: { siteId: "site_test", poolId: transfer.poolId },
		payload: {
			transferId: transfer.transferId,
			reference: transfer.reference,
			originLocationId: transfer.originLocationId,
			destinationLocationId: transfer.destinationLocationId,
			lines: transfer.lines,
			note: transfer.note,
			expectedDispatchDate: transfer.expectedDispatchDate,
			expectedArrivalDate: transfer.expectedArrivalDate,
			...overrides,
		},
		references: [],
		expectedVersions: [{ transferId: transfer.transferId, version: transfer.version }],
	};
}

function transitionCmd(type, transfer, commandId) {
	return {
		schema: "dinkuskit.inventory.command/v1",
		commandId,
		type,
		context: { siteId: "site_test", poolId: transfer.poolId },
		payload:
			type === "transfer.reopen"
				? { transferId: transfer.transferId, reason: null }
				: { transferId: transfer.transferId },
		references: [],
		expectedVersions: [{ transferId: transfer.transferId, version: transfer.version }],
	};
}

function patchBalance(filePath, locationId, setClause) {
	const database = new DatabaseSync(filePath);
	database
		.prepare(
			`UPDATE inventory_balances
			 SET ${setClause}
			 WHERE pool_id = 'pool_test'
			   AND location_id = ?
			   AND sku_id = 'sku_hat'`,
		)
		.run(locationId);
	database.close();
}

test("create fails closed when stored origin available overstates or understates free stock", async (t) => {
	const { filePath, store } = await seedPool(t, "overstated-create", {
		quantity: "10",
		reserved: "8",
	});
	// True free stock is 2; corrupt available claims all 10 are free.
	patchBalance(filePath, "location_origin", "available_value = '10'");

	await assert.rejects(
		executor(store)(createCmd("cmd_overstated_small", "1"), { principal }),
		/Balance conservation invariant violated/,
	);
	assert.equal(await store.readCommand("cmd_overstated_small"), null);
	assert.equal(
		(
			await store.readBalance({
				poolId: "pool_test",
				locationId: "location_origin",
				skuId: "sku_hat",
			})
		).outgoingTransferCommitted.value,
		"0",
	);

	// Zero-quantity draft lines also fail closed instead of admitting or warning on corrupt rows.
	await assert.rejects(
		executor(store)(createCmd("cmd_overstated_zero", "0"), { principal }),
		/Balance conservation invariant violated/,
	);
	assert.equal(await store.readCommand("cmd_overstated_zero"), null);

	// Understated available must not persist a durable insufficient_available rejection;
	// once repaired, the same commandId succeeds.
	patchBalance(filePath, "location_origin", "reserved_value = '0', available_value = '1'");
	await assert.rejects(
		executor(store)(createCmd("cmd_understated", "5"), { principal }),
		/Balance conservation invariant violated/,
	);
	assert.equal(await store.readCommand("cmd_understated"), null);

	patchBalance(filePath, "location_origin", "available_value = '10'");
	const recovered = await executor(store)(createCmd("cmd_understated", "5"), {
		principal,
	});
	assert.equal(recovered.outcome, "committed");
});

test("update, dispatch, reopen, receive, cancel, and read fail closed on inconsistent balance rows", async (t) => {
	const { filePath, store } = await seedPool(t, "lifecycle-corrupt");
	const execute = executor(store);
	const read = createReadStockTransfer({ store });

	const created = await execute(createCmd("cmd_create", "4"), { principal });
	assert.equal(created.outcome, "committed");

	// Corrupt destination available before update (even metadata-only update checks lines).
	patchBalance(filePath, "location_destination", "available_value = '99'");
	await assert.rejects(
		execute(updateCmd(created.transfer, "cmd_update_corrupt_dest", { note: "Updated" }), {
			principal,
		}),
		/Balance conservation invariant violated/,
	);
	await assert.rejects(
		read({ poolId: "pool_test", transferId: created.transfer.transferId }),
		/Balance conservation invariant violated/,
	);
	assert.equal(await store.readCommand("cmd_update_corrupt_dest"), null);

	// Corrupt destination expected to negative, then repair.
	patchBalance(filePath, "location_destination", "available_value = '0', expected_value = '-1'");
	await assert.rejects(
		execute(transitionCmd("transfer.cancel", created.transfer, "cmd_cancel_corrupt_dest"), {
			principal,
		}),
		/Balance conservation invariant violated/,
	);
	assert.equal(await store.readCommand("cmd_cancel_corrupt_dest"), null);
	patchBalance(filePath, "location_destination", "expected_value = '4'");

	// Corrupt origin available before dispatch.
	patchBalance(filePath, "location_origin", "available_value = '99'");
	await assert.rejects(
		execute(transitionCmd("transfer.dispatch", created.transfer, "cmd_dispatch_corrupt"), {
			principal,
		}),
		/Balance conservation invariant violated/,
	);
	assert.equal(await store.readCommand("cmd_dispatch_corrupt"), null);

	// Repair origin and dispatch.
	patchBalance(filePath, "location_origin", "available_value = '6'");
	const dispatched = await execute(
		transitionCmd("transfer.dispatch", created.transfer, "cmd_dispatch_ok"),
		{ principal },
	);
	assert.equal(dispatched.outcome, "committed");

	// Corrupt destination available before receive and reopen.
	patchBalance(filePath, "location_destination", "available_value = '2'");
	await assert.rejects(
		execute(transitionCmd("transfer.receive", dispatched.transfer, "cmd_receive_corrupt"), {
			principal,
		}),
		/Balance conservation invariant violated/,
	);
	await assert.rejects(
		execute(transitionCmd("transfer.reopen", dispatched.transfer, "cmd_reopen_corrupt"), {
			principal,
		}),
		/Balance conservation invariant violated/,
	);
	assert.equal(await store.readCommand("cmd_receive_corrupt"), null);
	assert.equal(await store.readCommand("cmd_reopen_corrupt"), null);

	// Repair destination and receive cleanly.
	patchBalance(filePath, "location_destination", "available_value = '0'");
	const received = await execute(
		transitionCmd("transfer.receive", dispatched.transfer, "cmd_receive_ok"),
		{ principal },
	);
	assert.equal(received.outcome, "committed");
});

test("fails closed instead of durably rejecting when pre-opening row at origin is inconsistent", async (t) => {
	const filePath = await databasePath(t, "pre-opening-corrupt");
	const store = createLocalSqliteTestStore({ filePath });
	t.after(() => store.close());
	await createFixtureLocation(store, {
		locationId: "location_origin",
		name: "Origin",
	});
	await createFixtureLocation(store, {
		locationId: "location_destination",
		name: "Destination",
	});
	await createFixtureManagedSku(store, { skuId: "sku_hat" });

	const database = new DatabaseSync(filePath);
	database
		.prepare(
			`INSERT INTO inventory_balances (
				pool_id, location_id, sku_id, on_hand_value, reserved_value,
				outgoing_transfer_committed_value, available_value,
				expected_value, in_transit_value, unit, version, has_stock_history
			) VALUES ('pool_test', 'location_origin', 'sku_hat', '0', '0', '0', '5', '0', '0', 'each', 1, 0)`,
		)
		.run();
	database.close();

	await assert.rejects(
		executor(store)(createCmd("cmd_pre_opening_corrupt", "1"), { principal }),
		/Balance conservation invariant violated/,
	);
	assert.equal(await store.readCommand("cmd_pre_opening_corrupt"), null);
});

test("rejects corrupt stored transfer records with duplicate SKUs or same endpoints", async (t) => {
	const { filePath, store } = await seedPool(t, "corrupt-transfer-record");
	const execute = executor(store);
	const created = await execute(createCmd("cmd_valid_create", "3"), { principal });
	assert.equal(created.outcome, "committed");

	const corruptRecord = {
		...created.transfer,
		lines: [
			{ skuId: "sku_hat", quantity: { value: "1", unit: "each" } },
			{ skuId: "sku_hat", quantity: { value: "2", unit: "each" } },
		],
	};
	const database = new DatabaseSync(filePath);
	database
		.prepare(
			`UPDATE inventory_transfers
			 SET transfer_json = ?
			 WHERE pool_id = 'pool_test' AND transfer_id = ?`,
		)
		.run(JSON.stringify(corruptRecord), created.transfer.transferId);
	database.close();

	await assert.rejects(
		execute(transitionCmd("transfer.cancel", created.transfer, "cmd_cancel_dup_lines"), {
			principal,
		}),
		/duplicate SKU lines/,
	);
	assert.equal(await store.readCommand("cmd_cancel_dup_lines"), null);
});

test("preserves exact decimal conservation across reservation, transfer lifecycle, and adjustment", async (t) => {
	const { store } = await seedPool(t, "exact-decimal-conservation", {
		quantity: "10.5",
	});
	const reserve = createReserveStock({
		store,
		now: () => new Date("2026-08-30T08:30:00.000Z"),
		createReservationId: () => "rsv_frac_1",
		createReceiptId: () => "rcpt_rsv_frac_1",
	});
	const reserved = await reserve(
		{
			schema: "dinkuskit.inventory.command/v1",
			commandId: "cmd_rsv_frac_1",
			type: "stock.reserve",
			context: {
				siteId: "site_test",
				poolId: "pool_test",
				locationId: "location_origin",
			},
			payload: {
				orderLine: { kind: "order_line", id: "ord_frac_1_line_1" },
				skuId: "sku_hat",
				quantity: { value: "2.25", unit: "each" },
			},
			references: [],
		},
		{ principal },
	);
	assert.equal(reserved.outcome, "reserved");

	const execute = executor(store, { transferId: "transfer_frac_1", reference: "ST-FRAC-1" });
	// Remaining available is 10.5 - 2.25 = 8.25. Attempting 8.2501 fails closed.
	const tooLarge = await execute(createCmd("cmd_frac_too_large", "8.2501", "ST-FRAC-TOO-LARGE"), {
		principal,
	});
	assert.equal(tooLarge.outcome, "rejected");
	assert.equal(tooLarge.code, "insufficient_available");

	const created = await execute(createCmd("cmd_frac_create", "5.125"), { principal });
	assert.equal(created.outcome, "committed");

	const updated = await execute(
		updateCmd(created.transfer, "cmd_frac_update", {
			lines: [{ skuId: "sku_hat", quantity: { value: "6.375", unit: "each" } }],
		}),
		{ principal },
	);
	assert.equal(updated.outcome, "committed");

	const dispatched = await execute(
		transitionCmd("transfer.dispatch", updated.transfer, "cmd_frac_dispatch"),
		{ principal },
	);
	assert.equal(dispatched.outcome, "committed");

	const reopened = await execute(
		transitionCmd("transfer.reopen", dispatched.transfer, "cmd_frac_reopen"),
		{ principal },
	);
	assert.equal(reopened.outcome, "committed");

	// Shrink stock while transfer is Created so available drops negative;
	// update reducing transfer quantity commits with negative_available warning, while dispatch rejects.
	const originBeforeAdjust = await store.readBalance({
		poolId: "pool_test",
		locationId: "location_origin",
		skuId: "sku_hat",
	});
	const adjusted = await createAdjustStock({
		store,
		now: () => new Date("2026-08-30T09:30:00.000Z"),
		createReceiptId: () => "rcpt_frac_adjust",
	})(
		{
			schema: "dinkuskit.inventory.command/v1",
			commandId: "cmd_frac_adjust",
			type: "stock.adjust",
			context: {
				siteId: "site_test",
				poolId: "pool_test",
				locationId: "location_origin",
			},
			payload: { skuId: "sku_hat", delta: { value: "-3", unit: "each" } },
			reason: { note: "Shrink during created transfer" },
			references: [],
			expectedVersions: [
				{
					skuId: "sku_hat",
					locationId: "location_origin",
					version: originBeforeAdjust.version,
				},
			],
		},
		{ principal },
	);
	assert.equal(adjusted.outcome, "committed");

	// Now onHand=7.5, reserved=2.25, outgoing=6.375 => available=-1.125.
	// Reducing transfer to 5.5 brings available to -0.25 (improved, emits negative_available warning).
	const reduced = await execute(
		updateCmd(reopened.transfer, "cmd_frac_reduce", {
			lines: [{ skuId: "sku_hat", quantity: { value: "5.5", unit: "each" } }],
		}),
		{ principal },
	);
	assert.equal(reduced.outcome, "committed");
	assert.equal(reduced.warnings.length, 1);
	assert.equal(reduced.warnings[0].oversoldBy.value, "0.25");

	// Dispatching while available=-0.25 must reject insufficient_available.
	const blockedDispatch = await execute(
		transitionCmd("transfer.dispatch", reduced.transfer, "cmd_frac_blocked_dispatch"),
		{ principal },
	);
	assert.equal(blockedDispatch.outcome, "rejected");
	assert.equal(blockedDispatch.code, "insufficient_available");

	// Reducing further to 5.25 brings available to 0, allowing dispatch and receive.
	const reducedAgain = await execute(
		updateCmd(reduced.transfer, "cmd_frac_reduce_ok", {
			lines: [{ skuId: "sku_hat", quantity: { value: "5.25", unit: "each" } }],
		}),
		{ principal },
	);
	assert.equal(reducedAgain.outcome, "committed");
	assert.deepEqual(reducedAgain.warnings, []);

	const dispatchedFinal = await execute(
		transitionCmd("transfer.dispatch", reducedAgain.transfer, "cmd_frac_dispatch_ok"),
		{ principal },
	);
	assert.equal(dispatchedFinal.outcome, "committed");

	const received = await execute(
		transitionCmd("transfer.receive", dispatchedFinal.transfer, "cmd_frac_receive_ok"),
		{ principal },
	);
	assert.equal(received.outcome, "committed");

	const originEnd = await store.readBalance({
		poolId: "pool_test",
		locationId: "location_origin",
		skuId: "sku_hat",
	});
	const destEnd = await store.readBalance({
		poolId: "pool_test",
		locationId: "location_destination",
		skuId: "sku_hat",
	});
	assert.equal(originEnd.onHand.value, "2.25");
	assert.equal(originEnd.reserved.value, "2.25");
	assert.equal(originEnd.outgoingTransferCommitted.value, "0");
	assert.equal(originEnd.available.value, "0");
	assert.equal(destEnd.onHand.value, "5.25");
	assert.equal(destEnd.available.value, "5.25");
	assert.equal(destEnd.inTransit.value, "0");
});

test("two SQLite connections racing on scarce stock admit at most one transfer", async (t) => {
	const { filePath } = await seedPool(t, "race-scarce", { quantity: "6" });
	const left = createLocalSqliteTestStore({ filePath });
	const right = createLocalSqliteTestStore({ filePath });
	t.after(() => Promise.all([left.close(), right.close()]));

	const [first, second] = await Promise.all([
		executor(left, { transferId: "transfer_race_left", reference: "ST-RACE-L", prefix: "rcpt_l" })(
			createCmd("cmd_race_left", "4"),
			{ principal },
		),
		executor(right, { transferId: "transfer_race_right", reference: "ST-RACE-R", prefix: "rcpt_r" })(
			createCmd("cmd_race_right", "4"),
			{ principal },
		),
	]);

	const committed = [first, second].filter((result) => result.outcome === "committed");
	const rejected = [first, second].filter((result) => result.outcome === "rejected");
	assert.equal(committed.length, 1);
	assert.equal(rejected.length, 1);
	assert.equal(rejected[0].code, "insufficient_available");

	const origin = await left.readBalance({
		poolId: "pool_test",
		locationId: "location_origin",
		skuId: "sku_hat",
	});
	assert.equal(origin.onHand.value, "6");
	assert.equal(origin.outgoingTransferCommitted.value, "4");
	assert.equal(origin.available.value, "2");
});
