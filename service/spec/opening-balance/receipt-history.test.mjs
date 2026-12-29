import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import * as inventory from "../../src/index.ts";
import { createInventoryAdmin } from "../../src/features/local-store/index.ts";
import { createLocalSqliteTestStore } from "../../src/storage/local-sqlite-test-store.ts";
import { buildListReceiptsSql } from "../../src/storage/receipt-history-schema.ts";
import { SKU_ADMIN_HISTORY_SQL } from "../../src/storage/sqlite-sku-admin.ts";
import { createFixtureLocation } from "../helpers/location-fixture.mjs";
import { createFixtureManagedSku } from "../helpers/managed-sku-fixture.mjs";

const principal = Object.freeze({
	kind: "human",
	id: "emdash_user_history",
	displayName: "History Operator",
	surface: "emdash",
});

async function databasePath(t) {
	const directory = await mkdtemp(
		join(tmpdir(), "dinkuskit-inventory-history-"),
	);
	t.after(() => rm(directory, { recursive: true, force: true }));
	return join(directory, "inventory.sqlite");
}

async function commit(
	store,
	{
		commandId,
		receiptId,
		committedAt,
		poolId = "pool_test",
		locationId,
		skuId,
		reason = "Set Initial Stock",
	},
) {
	const setOpeningBalance = inventory.createSetOpeningBalance({
		store,
		now: () => new Date(committedAt),
		createReceiptId: () => receiptId,
	});
	return setOpeningBalance(
		{
			schema: "dinkuskit.inventory.command/v1",
			commandId,
			type: "stock.opening_balance",
			context: { siteId: "site_test", poolId, locationId },
			payload: {
				skuId,
				quantity: { value: "1", unit: "each" },
			},
			reason: { code: "physical_count", note: reason },
			references: [],
			expectedVersions: [{ skuId, locationId, version: "0" }],
		},
		{ principal },
	);
}

test("reads one location or all locations from the same durable receipt ledger", async (t) => {
	const filePath = await databasePath(t);
	let store = createLocalSqliteTestStore({ filePath });
	await createFixtureLocation(store, { locationId: "location_north" });
	await createFixtureLocation(store, { locationId: "location_south" });
	await createFixtureLocation(store, {
		poolId: "pool_other",
		locationId: "location_north",
	});
	for (const skuId of ["sku_hat_black", "sku_hat_green", "sku_hat_blue"]) {
		await createFixtureManagedSku(store, { skuId });
	}
	await createFixtureManagedSku(store, {
		poolId: "pool_other",
		skuId: "sku_hat_other",
	});
	await commit(store, {
		commandId: "cmd_north_old",
		receiptId: "rcpt_north_old",
		committedAt: "2026-08-28T12:00:00.000Z",
		locationId: "location_north",
		skuId: "sku_hat_black",
	});
	await commit(store, {
		commandId: "cmd_south",
		receiptId: "rcpt_south",
		committedAt: "2026-08-28T12:01:00.000Z",
		locationId: "location_south",
		skuId: "sku_hat_black",
	});
	await commit(store, {
		commandId: "cmd_north_new",
		receiptId: "rcpt_north_new",
		committedAt: "2026-08-28T12:02:00.000Z",
		locationId: "location_north",
		skuId: "sku_hat_green",
		reason: "Set Initial Stock - green hats",
	});
	await commit(store, {
		commandId: "cmd_north_tie",
		receiptId: "rcpt_north_tie",
		committedAt: "2026-08-28T12:02:00.000Z",
		locationId: "location_north",
		skuId: "sku_hat_blue",
	});
	await commit(store, {
		commandId: "cmd_other_pool",
		receiptId: "rcpt_other_pool",
		committedAt: "2026-08-28T12:03:00.000Z",
		poolId: "pool_other",
		locationId: "location_north",
		skuId: "sku_hat_other",
	});
	await store.close();

	store = createLocalSqliteTestStore({ filePath });
	t.after(() => store.close());
	const readHistory = inventory.createReadReceiptHistory({ store });
	const north = await readHistory({
		poolId: " pool_test ",
		scope: { kind: "location", locationId: " location_north " },
		limit: 10,
	});

	assert.deepEqual(north.scope, {
		kind: "location",
		locationId: "location_north",
	});
	assert.deepEqual(
		north.receipts.map((receipt) => receipt.receiptId),
		["rcpt_north_tie", "rcpt_north_new", "rcpt_north_old"],
	);
	assert.equal(north.next, null);
	assert.deepEqual(
		north.receipts.map((receipt) => receipt.effects[0].locationId),
		["location_north", "location_north", "location_north"],
	);
	assert.equal(
		north.receipts[1].reason.note,
		"Set Initial Stock - green hats",
	);

	const firstPage = await readHistory({
		poolId: "pool_test",
		scope: { kind: "all_locations" },
		limit: 2,
	});
	assert.equal(
		firstPage.schema,
		"dinkuskit.inventory.receipt-history-read-result/v1",
	);
	assert.deepEqual(firstPage.scope, { kind: "all_locations" });
	assert.deepEqual(
		firstPage.receipts.map((receipt) => receipt.receiptId),
		["rcpt_north_tie", "rcpt_north_new"],
	);
	assert.deepEqual(firstPage.next, {
		committedAt: "2026-08-28T12:02:00.000Z",
		receiptId: "rcpt_north_new",
	});

	const secondPage = await readHistory({
		poolId: "pool_test",
		scope: { kind: "all_locations" },
		limit: 2,
		before: firstPage.next,
	});
	assert.deepEqual(
		secondPage.receipts.map((receipt) => receipt.receiptId),
		["rcpt_south", "rcpt_north_old"],
	);
	assert.equal(secondPage.next, null);
	assert.equal(
		secondPage.receipts.some(
			(receipt) => receipt.receiptId === "rcpt_other_pool",
		),
		false,
	);

	// Step through two receipts sharing the exact same committedAt timestamp.
	const tiePage1 = await readHistory({
		poolId: "pool_test",
		scope: { kind: "location", locationId: "location_north" },
		limit: 1,
	});
	assert.deepEqual(
		tiePage1.receipts.map((receipt) => receipt.receiptId),
		["rcpt_north_tie"],
	);
	assert.deepEqual(tiePage1.next, {
		committedAt: "2026-08-28T12:02:00.000Z",
		receiptId: "rcpt_north_tie",
	});
	const tiePage2 = await readHistory({
		poolId: "pool_test",
		scope: { kind: "location", locationId: "location_north" },
		limit: 1,
		before: tiePage1.next,
	});
	assert.deepEqual(
		tiePage2.receipts.map((receipt) => receipt.receiptId),
		["rcpt_north_new"],
	);
	assert.deepEqual(tiePage2.next, {
		committedAt: "2026-08-28T12:02:00.000Z",
		receiptId: "rcpt_north_new",
	});
});

test("rejects missing, ambiguous, and unbounded history scope", async (t) => {
	const filePath = await databasePath(t);
	const store = createLocalSqliteTestStore({ filePath });
	t.after(() => store.close());
	const readHistory = inventory.createReadReceiptHistory({ store });

	for (const input of [
		{ poolId: "pool_test", scope: { kind: "location" } },
		{
			poolId: "pool_test",
			scope: { kind: "all_locations", locationId: "location_north" },
		},
		{ poolId: "pool_test", scope: { kind: "all" } },
		{ poolId: "pool_test", scope: { kind: "all_locations" }, limit: 0 },
		{ poolId: "pool_test", scope: { kind: "all_locations" }, limit: 101 },
		{
			poolId: "pool_test",
			scope: { kind: "all_locations" },
			before: { committedAt: "not-a-time", receiptId: "rcpt_test" },
		},
		{
			poolId: "pool_test",
			scope: { kind: "all_locations" },
			before: { committedAt: "2026-08-28T12:00:00.000Z" },
		},
	]) {
		await assert.rejects(
			() => readHistory(input),
			{ name: "InvalidInventoryReadQueryError" },
		);
	}
});

function explainDetails(db, sql, bindings) {
	return db
		.prepare(`EXPLAIN QUERY PLAN ${sql}`)
		.all(...bindings)
		.map((row) => String(row.detail));
}

function assertIndexedReceiptPlans(db, { poolId, locationId, skuId, before }) {
	const queries = [
		["all_locations", buildListReceiptsSql({ poolId, limit: 50 }), "inventory_receipts_stock_history_idx"],
		["all_locations_before", buildListReceiptsSql({ poolId, before, limit: 50 }), "inventory_receipts_stock_history_idx"],
		["location", buildListReceiptsSql({ poolId, locationId, limit: 50 }), "inventory_receipts_stock_history_idx"],
		["location_before", buildListReceiptsSql({ poolId, locationId, before, limit: 50 }), "inventory_receipts_stock_history_idx"],
		["sku_admin_history", { sql: SKU_ADMIN_HISTORY_SQL, bindings: [poolId, skuId, skuId] }, "inventory_receipts_pool_committed_idx"],
	];
	for (const [label, query, indexName] of queries) {
		const details = explainDetails(db, query.sql, query.bindings);
		assert.equal(
			details.some((d) => /\bSCAN\s+inventory_receipts\b/u.test(d)),
			false,
			`${label} unexpectedly scanned inventory_receipts: ${JSON.stringify(details)}`,
		);
		assert.equal(
			details.some((d) => d.includes("USE TEMP B-TREE")),
			false,
			`${label} unexpectedly used temp B-tree: ${JSON.stringify(details)}`,
		);
		assert.equal(
			details.some((d) => d.includes(`USING INDEX ${indexName}`)),
			true,
			`${label} did not use ${indexName}: ${JSON.stringify(details)}`,
		);
		if (label.endsWith("_before")) {
			assert.equal(
				details.some((d) => d.includes("(<expr>=? AND <expr><?)")),
				true,
				`${label} did not seek committedAt cursor range: ${JSON.stringify(details)}`,
			);
		}
	}
}

test("receipt history and revert queries use SQLite indexes without table scans and upgrade pre-index databases cleanly", async (t) => {
	const filePath = await databasePath(t);
	let store = createLocalSqliteTestStore({ filePath });
	await createFixtureLocation(store, { locationId: "location_north" });
	await createFixtureLocation(store, { locationId: "location_returns", name: "Returns" });
	await createFixtureLocation(store, { poolId: "pool_other", locationId: "location_other" });
	await createFixtureManagedSku(store, { skuId: "sku_hat_black", sku: "HAT-BLACK" });
	await createFixtureManagedSku(store, { poolId: "pool_other", skuId: "sku_other", sku: "OTHER" });

	await commit(store, {
		commandId: "cmd_1",
		receiptId: "rcpt_1",
		committedAt: "2026-08-28T12:00:00.000Z",
		locationId: "location_north",
		skuId: "sku_hat_black",
	});
	await commit(store, {
		commandId: "cmd_other",
		receiptId: "rcpt_other",
		committedAt: "2026-08-28T12:01:00.000Z",
		poolId: "pool_other",
		locationId: "location_other",
		skuId: "sku_other",
	});

	const admin = createInventoryAdmin({
		store,
		siteId: "site_test",
		poolId: "pool_test",
		locationId: "location_north",
		returnsId: "location_returns",
		principal,
		catalog: [{ sku: "HAT-BLACK", displayName: "Black Hat" }],
	});
	const rowBefore = (await admin.getState()).rows[0];
	const adjusted = await admin.adjust({
		commandId: "cmd_adj_1",
		skuId: rowBefore.skuId,
		expectedVersion: rowBefore.version,
		delta: "3",
		note: "Restock",
	});
	await admin.setDisplay({
		commandId: "cmd_disp_1",
		skuId: rowBefore.skuId,
		expectedVersion: (await admin.getState()).rows[0].version,
		display: { mode: "always", lowStockThreshold: 2 },
	});

	const readHistory = inventory.createReadReceiptHistory({ store });
	const baselineAll = await readHistory({ poolId: "pool_test", scope: { kind: "all_locations" }, limit: 1 });
	const baselinePage2 = await readHistory({
		poolId: "pool_test",
		scope: { kind: "all_locations" },
		limit: 10,
		before: baselineAll.next,
	});
	const baselineLoc = await readHistory({
		poolId: "pool_test",
		scope: { kind: "location", locationId: "location_north" },
		limit: 10,
	});
	const baselineAdminReceipts = await admin.getReceipts(rowBefore.skuId);
	await store.close();

	// Simulate a pre-upgrade SQLite file with populated inventory_receipts rows and no receipt history indexes.
	let rawDb = new DatabaseSync(filePath);
	const rowCountBefore = rawDb.prepare("SELECT count(*) AS n FROM inventory_receipts").get().n;
	rawDb.exec(`
		DROP INDEX inventory_receipts_stock_history_idx;
		DROP INDEX inventory_receipts_pool_committed_idx;
	`);
	assert.deepEqual(
		rawDb
			.prepare("SELECT name FROM sqlite_schema WHERE type = 'index' AND tbl_name = 'inventory_receipts' AND name LIKE 'inventory_receipts_%'")
			.all(),
		[],
	);
	rawDb.close();

	// Open once to upgrade, close, and open again to verify idempotency.
	store = createLocalSqliteTestStore({ filePath });
	await store.close();
	store = createLocalSqliteTestStore({ filePath });
	t.after(() => store.close());

	rawDb = new DatabaseSync(filePath);
	t.after(() => rawDb.close());
	assert.equal(rawDb.prepare("SELECT count(*) AS n FROM inventory_receipts").get().n, rowCountBefore);
	assert.equal(rawDb.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
	const indexNames = rawDb
		.prepare("SELECT name FROM sqlite_schema WHERE type = 'index' AND tbl_name = 'inventory_receipts' AND name LIKE 'inventory_receipts_%' ORDER BY name")
		.all()
		.map((r) => r.name);
	assert.deepEqual(indexNames, [
		"inventory_receipts_pool_committed_idx",
		"inventory_receipts_stock_history_idx",
	]);

	const planInput = {
		poolId: "pool_test",
		locationId: "location_north",
		skuId: rowBefore.skuId,
		before: { committedAt: "2026-08-28T12:02:00.000Z", receiptId: "rcpt_cursor" },
	};
	assertIndexedReceiptPlans(rawDb, planInput);
	rawDb.exec("ANALYZE");
	assertIndexedReceiptPlans(rawDb, planInput);

	const readAfter = inventory.createReadReceiptHistory({ store });
	assert.deepEqual(await readAfter({ poolId: "pool_test", scope: { kind: "all_locations" }, limit: 1 }), baselineAll);
	assert.deepEqual(
		await readAfter({ poolId: "pool_test", scope: { kind: "all_locations" }, limit: 10, before: baselineAll.next }),
		baselinePage2,
	);
	assert.deepEqual(
		await readAfter({ poolId: "pool_test", scope: { kind: "location", locationId: "location_north" }, limit: 10 }),
		baselineLoc,
	);

	const adminAfter = createInventoryAdmin({
		store,
		siteId: "site_test",
		poolId: "pool_test",
		locationId: "location_north",
		returnsId: "location_returns",
		principal,
		catalog: [{ sku: "HAT-BLACK", displayName: "Black Hat" }],
	});
	assert.deepEqual(await adminAfter.getReceipts(rowBefore.skuId), baselineAdminReceipts);

	await adminAfter.revert({
		commandId: "cmd_revert_1",
		skuId: rowBefore.skuId,
		expectedVersion: (await adminAfter.getState()).rows[0].version,
		receiptId: adjusted.receiptId,
	});
	assert.equal((await adminAfter.getState()).rows[0].onHand, "1");
});
