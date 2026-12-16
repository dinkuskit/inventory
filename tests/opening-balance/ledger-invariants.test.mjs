import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import {
	createPreviewOpeningBalance,
	createSetOpeningBalance,
} from "../../src/index.ts";
import { createLocalSqliteTestStore } from "../../src/storage/local-sqlite-test-store.ts";
import { createFixtureLocation } from "../helpers/location-fixture.mjs";
import { createFixtureManagedSku } from "../helpers/managed-sku-fixture.mjs";

const principal = Object.freeze({
	kind: "human",
	id: "emdash_user_opening_invariants",
	displayName: "Opening Invariant Operator",
	surface: "emdash",
});

async function databasePath(t, label) {
	const directory = await mkdtemp(join(tmpdir(), `inventory-opening-inv-${label}-`));
	t.after(() => rm(directory, { recursive: true, force: true }));
	return join(directory, "inventory.sqlite");
}

test("opening balance preview and direct commit fail closed when pre-opening row violates conservation", async (t) => {
	const filePath = await databasePath(t, "pre-opening-corrupt");
	const store = createLocalSqliteTestStore({ filePath });
	t.after(() => store.close());
	await createFixtureLocation(store, {
		locationId: "location_north",
		name: "North",
	});
	await createFixtureManagedSku(store, { skuId: "sku_hat" });

	const database = new DatabaseSync(filePath);
	database
		.prepare(
			`INSERT INTO inventory_balances (
				pool_id, location_id, sku_id, on_hand_value, reserved_value,
				outgoing_transfer_committed_value, available_value,
				expected_value, in_transit_value, unit, version, has_stock_history
			) VALUES ('pool_test', 'location_north', 'sku_hat', '0', '0', '0', '4', '-2', '0', 'each', 1, 0)`,
		)
		.run();
	database.close();

	const preview = createPreviewOpeningBalance({
		store,
		now: () => new Date("2026-08-29T10:00:00.000Z"),
		createConfirmation: () => "confirm_corrupt_pre_opening",
	});
	await assert.rejects(
		preview(
			{
				schema: "dinkuskit.inventory.opening-balance-preview-input/v1",
				type: "stock.opening_balance",
				context: {
					siteId: "site_test",
					poolId: "pool_test",
					locationId: "location_north",
				},
				payload: { skuId: "sku_hat", quantity: { value: "5", unit: "each" } },
				reason: { code: "physical_count", note: "Set Initial Stock" },
				references: [],
			},
			{ principal },
		),
		/Balance conservation invariant violated/,
	);

	const setOpening = createSetOpeningBalance({
		store,
		now: () => new Date("2026-08-29T10:01:00.000Z"),
		createReceiptId: () => "rcpt_corrupt_pre_opening",
	});
	await assert.rejects(
		setOpening(
			{
				schema: "dinkuskit.inventory.command/v1",
				commandId: "cmd_corrupt_pre_opening",
				type: "stock.opening_balance",
				context: {
					siteId: "site_test",
					poolId: "pool_test",
					locationId: "location_north",
				},
				payload: { skuId: "sku_hat", quantity: { value: "5", unit: "each" } },
				reason: { code: "physical_count", note: "Set Initial Stock" },
				references: [],
				expectedVersions: [
					{ skuId: "sku_hat", locationId: "location_north", version: "1" },
				],
			},
			{ principal },
		),
		/Balance conservation invariant violated/,
	);
	assert.equal(await store.readCommand("cmd_corrupt_pre_opening"), null);
});
