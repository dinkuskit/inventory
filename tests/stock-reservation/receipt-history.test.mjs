import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { createLocalSqliteTestStore } from "../../src/storage/local-sqlite-test-store.ts";
import {
	RESERVATION_RECEIPT_TYPES,
	createReservationReceiptHistory,
} from "../helpers/stock-reservation-history-fixture.mjs";

test("local SQLite receipt history returns every reservation receipt type", async (t) => {
	const directory = await mkdtemp(
		join(tmpdir(), "dinkuskit-reservation-receipt-history-"),
	);
	t.after(() => rm(directory, { recursive: true, force: true }));
	const store = createLocalSqliteTestStore({
		filePath: join(directory, "inventory.sqlite"),
	});
	t.after(() => store.close());
	const poolId = "pool_local_reservation_receipt_history";
	const expected = await createReservationReceiptHistory(store, { poolId });

	const history = await store.listReceipts({ poolId, limit: 100 });
	const reservationReceipts = history.filter((receipt) =>
		RESERVATION_RECEIPT_TYPES.includes(receipt.type),
	);

	assert.deepEqual(reservationReceipts, expected);
	assert.deepEqual(
		[...new Set(reservationReceipts.map((receipt) => receipt.type))].sort(),
		[...RESERVATION_RECEIPT_TYPES].sort(),
	);
});
