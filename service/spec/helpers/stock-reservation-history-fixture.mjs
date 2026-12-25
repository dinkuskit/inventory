import {
	createDeliverStock,
	createPackAllStock,
	createPackSomeStock,
	createPackStock,
	createReleaseStock,
	createReserveStock,
	createSetOpeningBalance,
	createUndoDeliverStock,
	createUnpackStock,
} from "../../src/index.ts";
import { createFixtureLocation } from "./location-fixture.mjs";
import { createFixtureManagedSku } from "./managed-sku-fixture.mjs";

export const RESERVATION_RECEIPT_TYPES = Object.freeze([
	"stock.reserve",
	"stock.release",
	"stock.pack",
	"stock.pack_all",
	"stock.pack_some",
	"stock.unpack",
	"stock.deliver",
	"stock.undo_deliver",
]);

const principal = Object.freeze({
	kind: "human",
	id: "principal_reservation_history",
	displayName: "Reservation History Operator",
	surface: "test",
});

function receiptFrom(result, expectedOutcome) {
	if (result.outcome !== expectedOutcome) {
		throw new Error(
			`Expected ${expectedOutcome}, received ${result.outcome}.`,
		);
	}
	return result.receipt;
}

export async function createReservationReceiptHistory(
	store,
	{
		poolId = "pool_reservation_receipt_history",
		locationId = "location_north",
		skuId = "sku_history_hat",
	} = {},
) {
	await createFixtureLocation(store, { poolId, locationId });
	await createFixtureManagedSku(store, { poolId, skuId });
	const opening = await createSetOpeningBalance({
		store,
		now: () => new Date("2026-09-25T10:00:00.000Z"),
		createReceiptId: () => "rcpt_history_opening",
	})(
		{
			schema: "dinkuskit.inventory.command/v1",
			commandId: "cmd_history_opening",
			type: "stock.opening_balance",
			context: { siteId: "site_test", poolId, locationId },
			payload: { skuId, quantity: { value: "30", unit: "each" } },
			reason: { code: "opening_balance", note: "Set Initial Stock" },
			references: [],
			expectedVersions: [{ skuId, locationId, version: "0" }],
		},
		{ principal },
	);
	if (opening.outcome !== "committed") {
		throw new Error(`Opening balance failed: ${opening.outcome}.`);
	}

	const receipts = [];
	const reserve = async (suffix, quantity, committedAt) => {
		const result = await createReserveStock({
			store,
			now: () => new Date(committedAt),
			createReservationId: () => `rsv_history_${suffix}`,
			createReceiptId: () => `rcpt_history_reserve_${suffix}`,
		})(
			{
				schema: "dinkuskit.inventory.command/v1",
				commandId: `cmd_history_reserve_${suffix}`,
				type: "stock.reserve",
				context: { siteId: "site_test", poolId, locationId },
				payload: {
					skuId,
					quantity: { value: quantity, unit: "each" },
					orderLine: {
						kind: "commerce.order_line",
						id: `OL-HISTORY-${suffix}`,
					},
				},
				references: [],
			},
			{ principal },
		);
		receipts.push(receiptFrom(result, "reserved"));
	};

	await reserve("release", "1", "2026-09-25T12:00:00.000Z");
	const released = await createReleaseStock({
		store,
		now: () => new Date("2026-09-25T12:01:00.000Z"),
		createReceiptId: () => "rcpt_history_release",
	})(
		{
			schema: "dinkuskit.inventory.command/v1",
			commandId: "cmd_history_release",
			type: "stock.release",
			context: { siteId: "site_test", poolId },
			payload: { reservationId: "rsv_history_release" },
			references: [],
		},
		{ principal },
	);
	receipts.push(receiptFrom(released, "released"));

	await reserve("pack", "2", "2026-09-25T12:02:00.000Z");
	const packed = await createPackStock({
		store,
		now: () => new Date("2026-09-25T12:03:00.000Z"),
		createReceiptId: () => "rcpt_history_pack",
	})(
		{
			schema: "dinkuskit.inventory.command/v1",
			commandId: "cmd_history_pack",
			type: "stock.pack",
			context: { siteId: "site_test", poolId },
			payload: { reservationId: "rsv_history_pack" },
			references: [],
		},
		{ principal },
	);
	receipts.push(receiptFrom(packed, "packed"));

	const delivered = await createDeliverStock({
		store,
		now: () => new Date("2026-09-25T12:04:00.000Z"),
		createReceiptId: () => "rcpt_history_deliver",
	})(
		{
			schema: "dinkuskit.inventory.command/v1",
			commandId: "cmd_history_deliver",
			type: "stock.deliver",
			context: { siteId: "site_test", poolId },
			payload: { reservationIds: ["rsv_history_pack"] },
			references: [],
		},
		{ principal },
	);
	receipts.push(receiptFrom(delivered, "delivered"));

	const undelivered = await createUndoDeliverStock({
		store,
		now: () => new Date("2026-09-25T12:05:00.000Z"),
		createReceiptId: () => "rcpt_history_undo_deliver",
	})(
		{
			schema: "dinkuskit.inventory.command/v1",
			commandId: "cmd_history_undo_deliver",
			type: "stock.undo_deliver",
			context: { siteId: "site_test", poolId },
			payload: { reservationId: "rsv_history_pack" },
			references: [],
		},
		{ principal },
	);
	receipts.push(receiptFrom(undelivered, "undelivered"));

	await reserve("some", "3", "2026-09-25T12:06:00.000Z");
	const packedSome = await createPackSomeStock({
		store,
		now: () => new Date("2026-09-25T12:07:00.000Z"),
		createReceiptId: () => "rcpt_history_pack_some",
	})(
		{
			schema: "dinkuskit.inventory.command/v1",
			commandId: "cmd_history_pack_some",
			type: "stock.pack_some",
			context: { siteId: "site_test", poolId },
			payload: {
				reservationId: "rsv_history_some",
				quantity: { value: "1", unit: "each" },
			},
			references: [],
		},
		{ principal },
	);
	receipts.push(receiptFrom(packedSome, "packed_some"));

	const unpacked = await createUnpackStock({
		store,
		now: () => new Date("2026-09-25T12:08:00.000Z"),
		createReceiptId: () => "rcpt_history_unpack",
	})(
		{
			schema: "dinkuskit.inventory.command/v1",
			commandId: "cmd_history_unpack",
			type: "stock.unpack",
			context: { siteId: "site_test", poolId },
			payload: { reservationId: "rsv_history_some" },
			references: [],
		},
		{ principal },
	);
	receipts.push(receiptFrom(unpacked, "unpacked"));

	await reserve("all_a", "4", "2026-09-25T12:09:00.000Z");
	await reserve("all_b", "5", "2026-09-25T12:09:30.000Z");
	const packedAll = await createPackAllStock({
		store,
		now: () => new Date("2026-09-25T12:10:00.000Z"),
		createReceiptId: () => "rcpt_history_pack_all",
	})(
		{
			schema: "dinkuskit.inventory.command/v1",
			commandId: "cmd_history_pack_all",
			type: "stock.pack_all",
			context: { siteId: "site_test", poolId },
			payload: {
				reservationIds: ["rsv_history_all_a", "rsv_history_all_b"],
			},
			references: [],
		},
		{ principal },
	);
	receipts.push(receiptFrom(packedAll, "packed_all"));

	return [...receipts].reverse();
}
