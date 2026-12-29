import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, it } from "vitest";

import { createReadReceiptHistory } from "../../src/application/read-inventory.ts";
import { initializeCloudflareInventorySchema } from "../../src/cloudflare/schema.ts";
import { createInventoryAdmin } from "../../src/features/local-store/index.ts";
import { createCloudflareSqliteInventoryStore } from "../../src/storage/cloudflare-sqlite-inventory-store.ts";
import { buildListReceiptsSql } from "../../src/storage/receipt-history-schema.ts";
import { SKU_ADMIN_HISTORY_SQL } from "../../src/storage/sqlite-sku-admin.ts";
import { fixture } from "../helpers/local-store-fixture.mjs";
import {
	RESERVATION_RECEIPT_TYPES,
	createReservationReceiptHistory,
} from "../helpers/stock-reservation-history-fixture.mjs";

describe("stock reservation Cloudflare receipt history", () => {
	it("returns every persisted reservation receipt type", async ({ expect }) => {
		const poolId = "pool_cloudflare_reservation_receipt_history";
		const stub = env.INVENTORY_POOLS.getByName(poolId);
		await runInDurableObject(stub, async (_instance, state) => {
			const store = createCloudflareSqliteInventoryStore({
				storage: state.storage,
				poolId,
			});
			const expected = await createReservationReceiptHistory(store, { poolId });

			const history = await store.listReceipts({ poolId, limit: 100 });
			const reservationReceipts = history.filter((receipt) =>
				RESERVATION_RECEIPT_TYPES.includes(receipt.type),
			);

			expect(reservationReceipts).toEqual(expected);
			expect(
				[...new Set(reservationReceipts.map((receipt) => receipt.type))].sort(),
			).toEqual([...RESERVATION_RECEIPT_TYPES].sort());
		});
	});

	it("uses receipt history and revert indexes in Durable Object SQLite and upgrades pre-index databases idempotently", async ({
		expect,
	}) => {
		const poolId = "pool_cloudflare_receipt_index_upgrade";
		const stub = env.INVENTORY_POOLS.getByName(poolId);
		await runInDurableObject(stub, async (_instance, state) => {
			const store = createCloudflareSqliteInventoryStore({
				storage: state.storage,
				poolId,
			});
			const { context, execution, location, register, move } = fixture(store, poolId);
			const locationId = await location("Fulfillment");
			const returnsId = await location("Returns");
			const { inventorySkuId: skuId } = (
				await fixture(store, poolId).api.registerManagedSku(
					register("SKU-INDEX-01", "each"),
					execution,
				)
			).inventorySku;
			await move(skuId, locationId, "each", "5");

			const admin = createInventoryAdmin({
				store,
				...context,
				...execution,
				locationId,
				returnsId,
				catalog: [{ sku: "SKU-INDEX-01", displayName: "Indexed Mug" }],
			});
			const adjusted = await admin.adjust({
				commandId: crypto.randomUUID(),
				skuId,
				expectedVersion: (await admin.getState()).rows[0].version,
				delta: "2",
				note: "Restock",
			});
			await admin.setDisplay({
				commandId: crypto.randomUUID(),
				skuId,
				expectedVersion: (await admin.getState()).rows[0].version,
				display: { mode: "always", lowStockThreshold: 3 },
			});

			const readHistory = createReadReceiptHistory({ store });
			const baselinePage1 = await readHistory({ poolId, scope: { kind: "all_locations" }, limit: 1 });
			const baselinePage2 = await readHistory({
				poolId,
				scope: { kind: "all_locations" },
				limit: 10,
				before: baselinePage1.next,
			});
			const baselineLocation = await readHistory({
				poolId,
				scope: { kind: "location", locationId },
				limit: 10,
			});
			const baselineAdminReceipts = await admin.getReceipts(skuId);
			const rowCountBefore = Number(
				state.storage.sql.exec("SELECT count(*) AS n FROM inventory_receipts").one().n,
			);

			// Simulate a pre-upgrade v9 Durable Object created without the receipt indexes.
			state.storage.sql.exec("DROP INDEX inventory_receipts_stock_history_idx").toArray();
			state.storage.sql.exec("DROP INDEX inventory_receipts_pool_committed_idx").toArray();
			expect(
				state.storage.sql
					.exec("SELECT name FROM sqlite_schema WHERE type = 'index' AND tbl_name = 'inventory_receipts' AND name LIKE 'inventory_receipts_%'")
					.toArray(),
			).toEqual([]);

			initializeCloudflareInventorySchema(state.storage);
			initializeCloudflareInventorySchema(state.storage);

			expect(
				state.storage.sql
					.exec("SELECT name FROM sqlite_schema WHERE type = 'index' AND tbl_name = 'inventory_receipts' AND name LIKE 'inventory_receipts_%' ORDER BY name")
					.toArray()
					.map((row) => String(row.name)),
			).toEqual([
				"inventory_receipts_pool_committed_idx",
				"inventory_receipts_stock_history_idx",
			]);
			expect(
				Number(state.storage.sql.exec("SELECT count(*) AS n FROM inventory_receipts").one().n),
			).toBe(rowCountBefore);

			const before = baselinePage1.next;
			const queries = [
				[buildListReceiptsSql({ poolId, limit: 50 }), "inventory_receipts_stock_history_idx", false],
				[buildListReceiptsSql({ poolId, before, limit: 50 }), "inventory_receipts_stock_history_idx", true],
				[buildListReceiptsSql({ poolId, locationId, limit: 50 }), "inventory_receipts_stock_history_idx", false],
				[buildListReceiptsSql({ poolId, locationId, before, limit: 50 }), "inventory_receipts_stock_history_idx", true],
				[{ sql: SKU_ADMIN_HISTORY_SQL, bindings: [poolId, skuId, skuId] }, "inventory_receipts_pool_committed_idx", false],
			];
			for (const [query, indexName, hasCursor] of queries) {
				const details = state.storage.sql
					.exec(`EXPLAIN QUERY PLAN ${query.sql}`, ...query.bindings)
					.toArray()
					.map((row) => String(row.detail));
				expect(details.some((d) => /\bSCAN\s+inventory_receipts\b/u.test(d))).toBe(false);
				expect(details.some((d) => d.includes("USE TEMP B-TREE"))).toBe(false);
				expect(details.some((d) => d.includes(`USING INDEX ${indexName}`))).toBe(true);
				if (hasCursor) {
					expect(details.some((d) => d.includes("(<expr>=? AND <expr><?)"))).toBe(true);
				}
			}

			expect(await readHistory({ poolId, scope: { kind: "all_locations" }, limit: 1 })).toEqual(baselinePage1);
			expect(
				await readHistory({ poolId, scope: { kind: "all_locations" }, limit: 10, before: baselinePage1.next }),
			).toEqual(baselinePage2);
			expect(
				await readHistory({ poolId, scope: { kind: "location", locationId }, limit: 10 }),
			).toEqual(baselineLocation);
			expect(await admin.getReceipts(skuId)).toEqual(baselineAdminReceipts);

			// Verify same-timestamp before cursor tie-breaking in Durable Object SQLite.
			await admin.revert({
				commandId: crypto.randomUUID(),
				skuId,
				expectedVersion: (await admin.getState()).rows[0].version,
				receiptId: adjusted.receiptId,
			});
			expect((await admin.getState()).rows[0].onHand).toBe("5");

			const tieTs = "2099-01-01T00:00:00.000Z";
			for (const [receiptId, commandId] of [
				["rcpt_tie_a", "cmd_tie_a"],
				["rcpt_tie_b", "cmd_tie_b"],
			]) {
				state.storage.sql
					.exec(
						"INSERT INTO inventory_receipts (receipt_id, command_id, receipt_json) VALUES (?, ?, ?)",
						receiptId,
						commandId,
						JSON.stringify({
							receiptId,
							commandId,
							type: "stock.adjust",
							committedAt: tieTs,
							context: { poolId },
							references: [],
							effects: [{ locationId, skuId }],
						}),
					)
					.toArray();
			}
			const tiePage1 = await readHistory({ poolId, scope: { kind: "location", locationId }, limit: 1 });
			expect(tiePage1.receipts.map((r) => r.receiptId)).toEqual(["rcpt_tie_b"]);
			expect(tiePage1.next).toEqual({ committedAt: tieTs, receiptId: "rcpt_tie_b" });
			const tiePage2 = await readHistory({
				poolId,
				scope: { kind: "location", locationId },
				limit: 1,
				before: tiePage1.next,
			});
			expect(tiePage2.receipts.map((r) => r.receiptId)).toEqual(["rcpt_tie_a"]);
		});
	});
});
