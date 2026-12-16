import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import {
	createAdjustStock,
	createSetOpeningBalance,
} from "../../src/index.ts";
import { createLocalSqliteTestStore } from "../../src/storage/local-sqlite-test-store.ts";
import { createFixtureLocation } from "../helpers/location-fixture.mjs";
import { createFixtureManagedSku } from "../helpers/managed-sku-fixture.mjs";

const principal = Object.freeze({
	kind: "human",
	id: "emdash_user_adjust_invariants",
	displayName: "Adjustment Invariant Operator",
	surface: "emdash",
});

async function databasePath(t, label) {
	const directory = await mkdtemp(join(tmpdir(), `inventory-adjust-inv-${label}-`));
	t.after(() => rm(directory, { recursive: true, force: true }));
	return join(directory, "inventory.sqlite");
}

async function seedAdjustPool(t, label) {
	const filePath = await databasePath(t, label);
	const store = createLocalSqliteTestStore({ filePath });
	t.after(() => store.close());
	await createFixtureLocation(store, {
		locationId: "location_north",
		name: "North",
	});
	await createFixtureManagedSku(store, { skuId: "sku_hat" });
	const opening = await createSetOpeningBalance({
		store,
		now: () => new Date("2026-08-29T09:00:00.000Z"),
		createReceiptId: () => `rcpt_opening_${label}`,
	})(
		{
			schema: "dinkuskit.inventory.command/v1",
			commandId: `cmd_opening_${label}`,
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
	return { filePath, store };
}

function adjustCommand(commandId, delta = "-2", version = "1") {
	return {
		schema: "dinkuskit.inventory.command/v1",
		commandId,
		type: "stock.adjust",
		context: {
			siteId: "site_test",
			poolId: "pool_test",
			locationId: "location_north",
		},
		payload: { skuId: "sku_hat", delta: { value: delta, unit: "each" } },
		reason: { note: "Cycle count correction" },
		references: [],
		expectedVersions: [
			{ skuId: "sku_hat", locationId: "location_north", version },
		],
	};
}

test("stock adjustment fails closed on inconsistent available or negative commitment columns", async (t) => {
	const { filePath, store } = await seedAdjustPool(t, "corrupt-adjust");
	const adjust = createAdjustStock({
		store,
		now: () => new Date("2026-08-29T10:00:00.000Z"),
		createReceiptId: () => "rcpt_adjust_should_not_commit",
	});

	const database = new DatabaseSync(filePath);
	database
		.prepare(
			`UPDATE inventory_balances
			 SET available_value = '99'
			 WHERE pool_id = 'pool_test' AND location_id = 'location_north' AND sku_id = 'sku_hat'`,
		)
		.run();
	database.close();

	await assert.rejects(
		adjust(adjustCommand("cmd_adjust_corrupt_available"), { principal }),
		/Balance conservation invariant violated/,
	);
	assert.equal(await store.readCommand("cmd_adjust_corrupt_available"), null);

	const dbTwo = new DatabaseSync(filePath);
	dbTwo
		.prepare(
			`UPDATE inventory_balances
			 SET available_value = '10', in_transit_value = '-1'
			 WHERE pool_id = 'pool_test' AND location_id = 'location_north' AND sku_id = 'sku_hat'`,
		)
		.run();
	dbTwo.close();

	await assert.rejects(
		adjust(adjustCommand("cmd_adjust_negative_intransit"), { principal }),
		/Balance conservation invariant violated/,
	);
	assert.equal(await store.readCommand("cmd_adjust_negative_intransit"), null);
});
