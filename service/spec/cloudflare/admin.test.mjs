import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { expect, it } from "vitest";
import { createInventoryAdmin } from "../../src/features/local-store/index.ts";
import { createCloudflareSqliteInventoryStore } from "../../src/storage/cloudflare-sqlite-inventory-store.ts";
import { initializeCloudflareInventorySchema } from "../../src/cloudflare/schema.ts";
import { fixture } from "../helpers/local-store-fixture.mjs";

it("upgrades the pre-admin registry and keeps immutable corrections across archive, re-registration and reinitialization", async () => {
	const poolId = "pool_admin";
	await runInDurableObject(env.INVENTORY_POOLS.getByName(poolId), async (_instance, { storage }) => {
		const store = createCloudflareSqliteInventoryStore({ storage, poolId });
		const { context, execution, location, move, api, register } = fixture(store, poolId);
		const locationId = await location("Fulfillment");
		const returnsId = await location("Returns");
		const sku = "SKU-MUG-01";
		const { inventorySkuId: skuId } = (await api.registerManagedSku(register(sku, "each"), execution)).inventorySku;
		const opening = await move(skuId, locationId, "each", "8");
		const sql = statement => storage.sql.exec(statement).toArray();
		const [table] = sql("SELECT sql FROM sqlite_schema WHERE name='inventory_skus'");
		sql("ALTER TABLE inventory_skus RENAME TO fixture_skus");
		sql(table.sql.replace("sku TEXT,", "sku TEXT NOT NULL,").replace(/archived_sku TEXT,[\s\S]*?PRIMARY KEY/u, "PRIMARY KEY"));
		sql(`INSERT INTO inventory_skus SELECT pool_id, inventory_sku_id, sku, display_name, unit, version,
			registered_at, registered_by_json FROM fixture_skus`);
		sql("DROP TABLE fixture_skus");
		initializeCloudflareInventorySchema(storage);
		const client = createInventoryAdmin({ store, ...context, ...execution, locationId, returnsId, catalog: [{ sku, displayName: sku }] });
		const read = async () => (await client.getState()).rows[0];
		const cas = async () => ({ skuId, commandId: crypto.randomUUID(), expectedVersion: (await read()).version });
		const stale = await cas();
		const display = { mode: "always", lowStockThreshold: 7 };
		await client.setDisplay({ ...await cas(), display });
		await expect(client.revert({ ...stale, receiptId: opening.receiptId })).rejects.toMatchObject({ code: "VERSION_CONFLICT" });
		await client.revert({ ...await cas(), receiptId: opening.receiptId });
		expect(await read()).toMatchObject({ onHand: "0", display });
		await expect(client.revert({ ...await cas(), receiptId: opening.receiptId })).rejects.toMatchObject({ code: "ALREADY_REVERTED" });
		await client.untrack(await cas());
		await client.track({ commandId: crypto.randomUUID(), sku, unit: "kg", opening: "1.5", display });
		initializeCloudflareInventorySchema(storage);
		expect(await read()).toMatchObject({ onHand: "1.5", unit: "kg", display });
		expect((await read()).skuId).not.toBe(skuId);
		expect((await client.getReceipts(skuId)).find(r => r.receiptId === opening.receiptId).reverted).toBe(true);
		expect(await store.readReceipt(opening.receiptId)).toEqual(opening);
		expect(sql("PRAGMA foreign_key_check")).toEqual([]);
	});
});
