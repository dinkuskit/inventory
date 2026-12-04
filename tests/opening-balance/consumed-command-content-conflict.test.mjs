import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
	createConfirmOpeningBalance,
	createPreviewOpeningBalance,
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

test("a consumed opening-balance command ID conflicts when contents change", async (t) => {
	const directory = await mkdtemp(join(tmpdir(), "dinkuskit-inventory-consumed-command-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const store = createLocalSqliteTestStore({
		filePath: join(directory, "inventory.sqlite"),
	});
	t.after(() => store.close());
	await createFixtureLocation(store);
	await createFixtureManagedSku(store, {
		poolId: "pool_test",
		skuId: "sku_keychain",
	});
	const now = () => new Date("2026-08-28T12:00:00.000Z");
	const preview = createPreviewOpeningBalance({
		store,
		now,
		createConfirmation: () => "confirm_opening_consumed",
	});
	const confirm = createConfirmOpeningBalance({
		store,
		now,
		createReceiptId: () => "rcpt_opening_consumed",
	});
	const input = {
		schema: "dinkuskit.inventory.opening-balance-preview-input/v1",
		type: "stock.opening_balance",
		context: {
			siteId: "site_test",
			poolId: "pool_test",
			locationId: "location_north",
		},
		payload: { skuId: "sku_keychain", quantity: { value: "5", unit: "each" } },
		reason: { code: "physical_count", note: "Reviewed opening count" },
		references: [],
	};
	const proposed = await preview(input, { principal });
	const command = {
		schema: "dinkuskit.inventory.command/v1",
		commandId: "cmd_opening_consumed",
		type: input.type,
		context: input.context,
		payload: input.payload,
		reason: input.reason,
		references: input.references,
		expectedVersions: [
			{ skuId: "sku_keychain", locationId: "location_north", version: "0" },
		],
	};
	const committed = await confirm(proposed.confirmation.value, command, { principal });

	const conflict = await confirm(
		proposed.confirmation.value,
		{
			...command,
			payload: { skuId: "sku_keychain", quantity: { value: "6", unit: "each" } },
		},
		{ principal },
	);

	assert.deepEqual(conflict, {
		schema: "dinkuskit.inventory.command-result/v1",
		outcome: "rejected",
		commandId: "cmd_opening_consumed",
		code: "command_id_conflict",
		message: "The command ID is already bound to different contents.",
	});
	const replay = await confirm(proposed.confirmation.value, command, { principal });
	assert.deepEqual(replay, committed);
	assert.equal(
		(await store.readBalance({
			poolId: "pool_test",
			locationId: "location_north",
			skuId: "sku_keychain",
		})).onHand.value,
		"5",
	);
});
