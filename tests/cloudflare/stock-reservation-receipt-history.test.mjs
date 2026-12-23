import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, it } from "vitest";

import { createCloudflareSqliteInventoryStore } from "../../src/storage/cloudflare-sqlite-inventory-store.ts";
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
});
