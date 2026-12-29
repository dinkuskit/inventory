import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import * as fc from "fast-check";

import {
	CHECKOUT_HOLD_CAPABILITIES_SCHEMA,
	CHECKOUT_HOLD_NOT_HELD_RECEIPT_SCHEMA,
	CHECKOUT_HOLD_PROTOCOL_VERSION,
	CHECKOUT_HOLD_RECEIPT_SCHEMA,
	CHECKOUT_HOLD_REF_VERSION,
	InvalidCheckoutHoldRequestError,
	createConsumeCheckoutHold,
	createPackAllStock,
	createPinCheckoutHold,
	createReadSkuLocationBalance,
	createReleaseCheckoutBasket,
	createReleaseCheckoutHold,
	createReserveCheckoutBasket,
	createSetOpeningBalance,
	formatDeterministicCheckoutHoldRef,
	markLinkedCheckoutHoldsConsumedForTickets,
	negotiateCheckoutHoldCapabilities,
	parseDeterministicCheckoutHoldRef,
} from "../../src/index.ts";
import { createLocalSqliteTestStore } from "../../src/storage/local-sqlite-test-store.ts";
import { createFixtureLocation } from "../helpers/location-fixture.mjs";
import { createFixtureManagedSku } from "../helpers/managed-sku-fixture.mjs";

const principal = Object.freeze({
	kind: "human",
	id: "principal_hold_operator",
	displayName: "Hold Operator",
	surface: "test",
});

const binding = Object.freeze({
	providerRef: "dinkuskit.inventory",
	poolId: "pool_test",
	defaultFulfillmentLocationId: "location_north",
});

async function databasePath(t, label) {
	const directory = await mkdtemp(
		join(tmpdir(), `dinkuskit-inventory-holds-${label}-`),
	);
	t.after(() => rm(directory, { recursive: true, force: true }));
	return join(directory, "inventory.sqlite");
}

function holdDeps(store) {
	let receipts = 0;
	let tick = 0;
	return {
		store,
		poolId: "pool_test",
		now: () => new Date(Date.UTC(2026, 11, 29, 12, 0, ++tick)),
		createReceiptId: () => `rcpt_hold_${String(++receipts).padStart(4, "0")}`,
	};
}

test("negotiateCheckoutHoldCapabilities advertises versions and fails closed on skew", () => {
	assert.deepEqual(negotiateCheckoutHoldCapabilities(), {
		ok: true,
		schema: CHECKOUT_HOLD_CAPABILITIES_SCHEMA,
		protocolVersion: CHECKOUT_HOLD_PROTOCOL_VERSION,
		holdRefVersion: CHECKOUT_HOLD_REF_VERSION,
		holdRefFormat: "dkh1:<kind>:<generation>:<uri_encoded_order_id>",
		notHeldReceiptSchema: CHECKOUT_HOLD_NOT_HELD_RECEIPT_SCHEMA,
		holdReceiptSchema: CHECKOUT_HOLD_RECEIPT_SCHEMA,
		capabilities: {
			deterministicHoldRefs: true,
			durableNotHeldFencing: true,
			generationFencing: true,
			atomicConsumptionSerialization: true,
			supersessionGate: "prohibit_unresolved_release",
		},
	});
	assert.throws(
		() => negotiateCheckoutHoldCapabilities({ protocolVersion: 2 }),
		(err) =>
			err instanceof InvalidCheckoutHoldRequestError &&
			err.code === "PROTOCOL_VERSION_MISMATCH",
	);
	assert.throws(
		() => negotiateCheckoutHoldCapabilities({ holdRefVersion: 2 }),
		(err) =>
			err instanceof InvalidCheckoutHoldRequestError &&
			err.code === "PROTOCOL_VERSION_MISMATCH",
	);
	assert.throws(
		() =>
			negotiateCheckoutHoldCapabilities({
				notHeldReceiptSchema: "dinkuskit.inventory.legacy/v0",
			}),
		(err) =>
			err instanceof InvalidCheckoutHoldRequestError &&
			err.code === "PROTOCOL_VERSION_MISMATCH",
	);
	assert.throws(
		() => negotiateCheckoutHoldCapabilities({ unknown: true }),
		InvalidCheckoutHoldRequestError,
	);
});

test("deterministic hold references round-trip special characters and reject mismatches", () => {
	const ref = formatDeterministicCheckoutHoldRef({
		orderId: "order:1/a?b#c",
		generation: 4,
		kind: "stock",
	});
	assert.equal(ref, "dkh1:stock:4:order%3A1%2Fa%3Fb%23c");
	assert.deepEqual(parseDeterministicCheckoutHoldRef(ref), {
		orderId: "order:1/a?b#c",
		generation: 4,
		holdKind: "stock",
	});
	assert.equal(parseDeterministicCheckoutHoldRef("dkh1:coupon:1:order_1"), null);
	assert.equal(parseDeterministicCheckoutHoldRef("dkh1:inventory:1:order_1"), null);
	assert.equal(
		formatDeterministicCheckoutHoldRef({
			orderId: "order_1",
			generation: 1,
			kind: "inventory",
		}),
		"dkh1:stock:1:order_1",
	);
	assert.equal(parseDeterministicCheckoutHoldRef("dkh1:stock:-1:order_1"), null);
	assert.equal(parseDeterministicCheckoutHoldRef("dkh1:stock:01:order_1"), null);
	assert.equal(parseDeterministicCheckoutHoldRef("dkh1:stock:1:order:1"), null);
});

test("pin rejects non-canonical dkh1:inventory holdRef while kind 'inventory' normalizes to canonical stock hold", async (t) => {
	const store = createLocalSqliteTestStore({
		filePath: await databasePath(t, "canonical-hold-ref"),
	});
	t.after(() => store.close());
	const deps = holdDeps(store);
	const pin = createPinCheckoutHold(deps);
	const release = createReleaseCheckoutHold(deps);
	const exec = { siteId: "site_alpha", principal };

	await assert.rejects(
		() =>
			pin(
				{
					orderId: "order_1",
					generation: 1,
					kind: "inventory",
					holdRef: "dkh1:inventory:1:order_1",
					operationKey: "pin_noncanonical",
				},
				exec,
			),
		(err) =>
			err instanceof InvalidCheckoutHoldRequestError &&
			err.code === "INVALID_HOLD_REQUEST",
	);

	const pinned = await pin(
		{
			orderId: "order_1",
			generation: 1,
			kind: "inventory",
			operationKey: "pin_canonical_kind",
		},
		exec,
	);
	assert.equal(pinned.ok, true);
	assert.equal(pinned.holdKind, "stock");
	assert.equal(pinned.holdRef, "dkh1:stock:1:order_1");

	const released = await release(
		{
			orderId: "order_1",
			generation: 1,
			kind: "inventory",
			operationKey: "rel_canonical_kind",
		},
		exec,
	);
	assert.equal(released.ok, true);
	assert.equal(released.holdKind, "stock");
	assert.equal(released.holdRef, "dkh1:stock:1:order_1");
});

test("holds/release for unpinned (orderId, generation, kind) persists durable not-held tombstone and permanently fences late pin", async (t) => {
	const filePath = await databasePath(t, "not-held-fence");
	const store = createLocalSqliteTestStore({ filePath });
	const deps = holdDeps(store);
	const pin = createPinCheckoutHold(deps);
	const release = createReleaseCheckoutHold(deps);
	const exec = { siteId: "site_alpha", principal };

	const holdRef = formatDeterministicCheckoutHoldRef({
		orderId: "order:not_held",
		generation: 1,
		kind: "stock",
	});
	const firstRelease = await release(
		{
			orderId: "order:not_held",
			generation: 1,
			kind: "stock",
			holdRef,
			operationKey: "rel_never_pinned_1",
			attemptId: "att_1",
		},
		exec,
	);
	assert.equal(firstRelease.ok, true);
	assert.equal(firstRelease.outcome, "not-held");
	assert.equal(firstRelease.alreadyReleased, false);
	assert.equal(firstRelease.notHeld, true);
	assert.equal(firstRelease.receipt.schema, CHECKOUT_HOLD_NOT_HELD_RECEIPT_SCHEMA);
	assert.equal(firstRelease.receipt.fencedPin, true);

	// Exact retry returns the exact original durable receipt.
	const retryRelease = await release(
		{
			orderId: "order:not_held",
			generation: 1,
			kind: "stock",
			holdRef,
			operationKey: "rel_never_pinned_1",
			attemptId: "att_1",
		},
		exec,
	);
	assert.deepEqual(retryRelease, {
		...firstRelease,
		alreadyReleased: true,
	});

	// Late pin for exact (orderId, 1, stock) is permanently fenced.
	const latePin = await pin(
		{
			orderId: "order:not_held",
			generation: 1,
			kind: "stock",
			holdRef,
			operationKey: "pin_late_1",
			attemptId: "att_1",
		},
		exec,
	);
	assert.equal(latePin.ok, false);
	assert.equal(latePin.code, "HOLD_FENCED_NOT_HELD");
	assert.deepEqual(latePin.receipt, firstRelease.receipt);

	// Strictly newer generation 2 MAY pin after generation 1 was resolved not-held.
	const gen2Pin = await pin(
		{
			orderId: "order:not_held",
			generation: 2,
			kind: "stock",
			operationKey: "pin_gen_2",
			attemptId: "att_2",
		},
		exec,
	);
	assert.equal(gen2Pin.ok, true);
	assert.equal(gen2Pin.generation, 2);

	// Reopen SQLite and verify generation 1 remains fenced not-held even after generation 2 pinned.
	await store.close();
	const reopened = createLocalSqliteTestStore({ filePath });
	t.after(() => reopened.close());
	const reopenedPin = createPinCheckoutHold(holdDeps(reopened));
	const lateAfterGen2 = await reopenedPin(
		{
			orderId: "order:not_held",
			generation: 1,
			kind: "stock",
			holdRef,
			operationKey: "pin_late_after_gen2",
			attemptId: "att_1",
		},
		exec,
	);
	assert.equal(lateAfterGen2.ok, false);
	assert.equal(lateAfterGen2.code, "HOLD_FENCED_NOT_HELD");
	assert.deepEqual(lateAfterGen2.receipt, firstRelease.receipt);
});

test("generation fencing, Blocker #2 supersession prohibition, ALREADY_CONSUMED, and STALE_GENERATION", async (t) => {
	const store = createLocalSqliteTestStore({
		filePath: await databasePath(t, "fencing"),
	});
	t.after(() => store.close());
	const deps = holdDeps(store);
	const pin = createPinCheckoutHold(deps);
	const release = createReleaseCheckoutHold(deps);
	const consume = createConsumeCheckoutHold(deps);
	const exec = { siteId: "site_alpha", principal };

	// Pin generation 1
	const pin1 = await pin(
		{
			orderId: "order_fence",
			generation: 1,
			kind: "stock",
			operationKey: "pin_op_1",
			attemptId: "att_1",
		},
		exec,
	);
	assert.equal(pin1.ok, true);
	assert.equal(pin1.alreadyPinned, false);

	// Exact retry returns original receipt idempotently
	const pin1Replay = await pin(
		{
			orderId: "order_fence",
			generation: 1,
			kind: "stock",
			operationKey: "pin_op_1",
			attemptId: "att_1",
		},
		exec,
	);
	assert.deepEqual(pin1Replay, { ...pin1, alreadyPinned: true });

	// Different operationKey on same pinned generation conflicts
	const pin1Conflict = await pin(
		{
			orderId: "order_fence",
			generation: 1,
			kind: "stock",
			operationKey: "pin_op_other",
			attemptId: "att_1",
		},
		exec,
	);
	assert.equal(pin1Conflict.ok, false);
	assert.equal(pin1Conflict.code, "HOLD_CONFLICT");

	// OpenAI Round-4 Blocker #2: Superseding pin(G=2) is PROHIBITED while G=1 is still pinned (unresolved release obligation).
	const blockedSupersede = await pin(
		{
			orderId: "order_fence",
			generation: 2,
			kind: "stock",
			operationKey: "pin_op_2",
			attemptId: "att_2",
		},
		exec,
	);
	assert.equal(blockedSupersede.ok, false);
	assert.equal(blockedSupersede.code, "UNRESOLVED_RELEASE_OBLIGATION");
	assert.equal(blockedSupersede.currentGeneration, 1);

	// Release(G=2) while G=1 is pinned writes a not-held tombstone for G=2 without disturbing G=1.
	const rel2NotHeld = await release(
		{
			orderId: "order_fence",
			generation: 2,
			kind: "stock",
			operationKey: "rel_op_2",
			attemptId: "att_2",
		},
		exec,
	);
	assert.equal(rel2NotHeld.ok, true);
	assert.equal(rel2NotHeld.outcome, "not-held");

	// G=1 can now cleanly release (no STALE_GENERATION reconciliation loop!).
	const rel1 = await release(
		{
			orderId: "order_fence",
			generation: 1,
			kind: "stock",
			operationKey: "rel_op_1",
			attemptId: "att_1",
		},
		exec,
	);
	assert.equal(rel1.ok, true);
	assert.equal(rel1.outcome, "released");
	assert.equal(rel1.alreadyReleased, false);

	// Exact retry of release(G=1) returns original durable receipt
	assert.deepEqual(
		await release(
			{
				orderId: "order_fence",
				generation: 1,
				kind: "stock",
				operationKey: "rel_op_1",
				attemptId: "att_1",
			},
			exec,
		),
		{ ...rel1, alreadyReleased: true },
	);

	// Late consume after release fails with HOLD_ALREADY_RELEASED (D10 exception trigger)
	const lateConsume = await consume(
		{
			orderId: "order_fence",
			generation: 1,
			kind: "stock",
			operationKey: "con_op_1",
			attemptId: "att_1",
		},
		exec,
	);
	assert.equal(lateConsume.ok, false);
	assert.equal(lateConsume.code, "HOLD_ALREADY_RELEASED");

	// Now that G=1 is released, G=3 may supersede ownership cleanly!
	const pin3 = await pin(
		{
			orderId: "order_fence",
			generation: 3,
			kind: "stock",
			operationKey: "pin_op_3",
			attemptId: "att_3",
		},
		exec,
	);
	assert.equal(pin3.ok, true);
	assert.equal(pin3.generation, 3);

	// Stale generation 1 release now rejects with STALE_GENERATION
	const staleRel1 = await release(
		{
			orderId: "order_fence",
			generation: 1,
			kind: "stock",
			operationKey: "rel_op_1",
			attemptId: "att_1",
		},
		exec,
	);
	assert.equal(staleRel1.ok, false);
	assert.equal(staleRel1.code, "STALE_GENERATION");

	// Consume generation 3
	const con3 = await consume(
		{
			orderId: "order_fence",
			generation: 3,
			kind: "stock",
			operationKey: "con_op_3",
			attemptId: "att_3",
		},
		exec,
	);
	assert.equal(con3.ok, true);
	assert.equal(con3.alreadyConsumed, false);
	assert.deepEqual(
		await consume(
			{
				orderId: "order_fence",
				generation: 3,
				kind: "stock",
				operationKey: "con_op_3",
				attemptId: "att_3",
			},
			exec,
		),
		{ ...con3, alreadyConsumed: true },
	);

	// Release of consumed hold rejects with ALREADY_CONSUMED
	const relConsumed = await release(
		{
			orderId: "order_fence",
			generation: 3,
			kind: "stock",
			operationKey: "rel_op_3",
			attemptId: "att_3",
		},
		exec,
	);
	assert.equal(relConsumed.ok, false);
	assert.equal(relConsumed.code, "ALREADY_CONSUMED");

	// Superseding a consumed hold with G=4 also rejects with ALREADY_CONSUMED
	const pin4 = await pin(
		{
			orderId: "order_fence",
			generation: 4,
			kind: "stock",
			operationKey: "pin_op_4",
			attemptId: "att_4",
		},
		exec,
	);
	assert.equal(pin4.ok, false);
	assert.equal(pin4.code, "ALREADY_CONSUMED");

	// Site isolation: another site using the same orderId in the same pool has an independent record
	const otherSitePin = await pin(
		{
			orderId: "order_fence",
			generation: 1,
			kind: "stock",
			operationKey: "pin_other_site",
			attemptId: "att_1",
		},
		{ siteId: "site_beta", principal },
	);
	assert.equal(otherSitePin.ok, true);
});

test("linkedOperationId releases reservations atomically and blocks release after pack", async (t) => {
	const store = createLocalSqliteTestStore({
		filePath: await databasePath(t, "linked-stock"),
	});
	t.after(() => store.close());
	await createFixtureLocation(store);
	await createFixtureManagedSku(store, { skuId: "sku_hat" });
	await createSetOpeningBalance({
		store,
		now: () => new Date("2026-12-29T10:00:00.000Z"),
		createReceiptId: () => "rcpt_open_hat",
	})(
		{
			schema: "dinkuskit.inventory.command/v1",
			commandId: "cmd_open_hat",
			type: "stock.opening_balance",
			context: {
				siteId: "site_alpha",
				poolId: "pool_test",
				locationId: "location_north",
			},
			payload: { skuId: "sku_hat", quantity: { value: "5", unit: "each" } },
			reason: { code: "opening_balance", note: "Initial count" },
			references: [],
			expectedVersions: [
				{ skuId: "sku_hat", locationId: "location_north", version: "0" },
			],
		},
		{ principal },
	);

	let ticketSeq = 0;
	let rcptSeq = 0;
	const reserve = createReserveCheckoutBasket({
		store,
		binding,
		now: () => new Date("2026-12-29T11:00:00.000Z"),
		createReservationId: () => `rsv_link_${++ticketSeq}`,
		createReceiptId: () => `rcpt_res_${++rcptSeq}`,
	});
	const deps = holdDeps(store);
	const pin = createPinCheckoutHold(deps);
	const release = createReleaseCheckoutHold(deps);
	const read = createReadSkuLocationBalance({ store });
	const exec = { siteId: "site_alpha", principal };

	// Reserve & pin gen 1, then release via holds/release -> restores stock!
	const res1 = await reserve(
		{
			operationId: "op_link_1",
			binding,
			requirements: [{ skuId: "sku_hat", quantity: 3, allowBackorders: false }],
		},
		{ principal, siteId: "site_alpha" },
	);
	assert.equal(res1.outcome, "reserved");
	assert.equal(
		(await read({ poolId: "pool_test", locationId: "location_north", skuId: "sku_hat" }))
			.balance.available.value,
		"2",
	);

	const pin1 = await pin(
		{
			orderId: "order_linked",
			generation: 1,
			kind: "stock",
			operationKey: "pin_link_1",
			linkedOperationId: "op_link_1",
		},
		exec,
	);
	assert.equal(pin1.ok, true);

	const rel1 = await release(
		{
			orderId: "order_linked",
			generation: 1,
			kind: "stock",
			operationKey: "rel_link_1",
		},
		exec,
	);
	assert.equal(rel1.ok, true);
	assert.deepEqual(rel1.receipt.releasedReservationIds, ["rsv_link_1"]);
	assert.equal(
		(await read({ poolId: "pool_test", locationId: "location_north", skuId: "sku_hat" }))
			.balance.available.value,
		"5",
	);

	// Reserve & pin gen 2, then pack -> marks linked hold consumed -> release rejects ALREADY_CONSUMED!
	const res2 = await reserve(
		{
			operationId: "op_link_2",
			binding,
			requirements: [{ skuId: "sku_hat", quantity: 2, allowBackorders: false }],
		},
		{ principal, siteId: "site_alpha" },
	);
	assert.equal(res2.outcome, "reserved");
	const pin2 = await pin(
		{
			orderId: "order_linked",
			generation: 2,
			kind: "stock",
			operationKey: "pin_link_2",
			linkedOperationId: "op_link_2",
		},
		exec,
	);
	assert.equal(pin2.ok, true);

	const packed = await createPackAllStock({
		store,
		now: () => new Date("2026-12-29T11:30:00.000Z"),
		createReceiptId: () => "rcpt_pack_link_2",
	})(
		{
			schema: "dinkuskit.inventory.command/v1",
			commandId: "cmd_pack_link_2",
			type: "stock.pack_all",
			context: { siteId: "site_alpha", poolId: "pool_test" },
			payload: { reservationIds: [res2.reservations[0].reservationId] },
			references: [],
		},
		{ principal },
	);
	assert.equal(packed.outcome, "packed_all");
	await store.runTransaction("pool_test", (tx) => {
		markLinkedCheckoutHoldsConsumedForTickets(
			tx,
			"site_alpha",
			"pool_test",
			[res2.reservations[0].reservationId],
			"cmd_pack_link_2",
			{ now: () => new Date("2026-12-29T11:30:01.000Z"), createReceiptId: () => "rcpt_consumed_2" },
		);
	});

	const relAfterPack = await release(
		{
			orderId: "order_linked",
			generation: 2,
			kind: "stock",
			operationKey: "rel_link_2",
		},
		exec,
	);
	assert.equal(relAfterPack.ok, false);
	assert.equal(relAfterPack.code, "ALREADY_CONSUMED");
});

test("linkedOperationId enforces 1:1 ownership and consume rejects HOLD_ALREADY_RELEASED after direct basket release", async (t) => {
	const filePath = await databasePath(t, "linked-ownership-and-released");
	const store = createLocalSqliteTestStore({ filePath });
	t.after(() => store.close());
	await createFixtureLocation(store);
	await createFixtureManagedSku(store, { skuId: "sku_hat" });
	await createSetOpeningBalance({
		store,
		now: () => new Date("2026-12-29T10:00:00.000Z"),
		createReceiptId: () => "rcpt_open_hat_owned",
	})(
		{
			schema: "dinkuskit.inventory.command/v1",
			commandId: "cmd_open_hat_owned",
			type: "stock.opening_balance",
			context: {
				siteId: "site_alpha",
				poolId: "pool_test",
				locationId: "location_north",
			},
			payload: { skuId: "sku_hat", quantity: { value: "5", unit: "each" } },
			reason: { code: "opening_balance", note: "Initial count" },
			references: [],
			expectedVersions: [
				{ skuId: "sku_hat", locationId: "location_north", version: "0" },
			],
		},
		{ principal },
	);

	let ticketSeq = 0;
	let rcptSeq = 0;
	const reserve = createReserveCheckoutBasket({
		store,
		binding,
		now: () => new Date("2026-12-29T11:00:00.000Z"),
		createReservationId: () => `rsv_own_${++ticketSeq}`,
		createReceiptId: () => `rcpt_own_res_${++rcptSeq}`,
	});
	const releaseBasket = createReleaseCheckoutBasket({
		store,
		binding,
		now: () => new Date("2026-12-29T11:05:00.000Z"),
		createReservationId: () => `rsv_own_unused_${++ticketSeq}`,
		createReceiptId: () => `rcpt_own_rel_${++rcptSeq}`,
	});
	const deps = holdDeps(store);
	const pin = createPinCheckoutHold(deps);
	const consume = createConsumeCheckoutHold(deps);
	const exec = { siteId: "site_alpha", principal };

	const res = await reserve(
		{
			operationId: "op_owned_1",
			binding,
			requirements: [{ skuId: "sku_hat", quantity: 1, allowBackorders: false }],
		},
		{ principal, siteId: "site_alpha" },
	);
	assert.equal(res.outcome, "reserved");

	const firstPin = await pin(
		{
			orderId: "order_owner_1",
			generation: 1,
			kind: "stock",
			operationKey: "pin_owner_1",
			linkedOperationId: "op_owned_1",
		},
		exec,
	);
	assert.equal(firstPin.ok, true);

	// Second order cannot alias the same linkedOperationId
	const aliasPin = await pin(
		{
			orderId: "order_owner_2",
			generation: 1,
			kind: "stock",
			operationKey: "pin_owner_2",
			linkedOperationId: "op_owned_1",
		},
		exec,
	);
	assert.equal(aliasPin.ok, false);
	assert.equal(aliasPin.code, "HOLD_CONFLICT");

	// Database UNIQUE partial index also blocks duplicate linked_operation_id at SQL level
	const rawDb = new DatabaseSync(filePath);
	t.after(() => rawDb.close());
	assert.throws(() => {
		rawDb
			.prepare(
				`INSERT INTO inventory_checkout_holds (
					pool_id, site_id, order_id, hold_kind,
					current_generation, hold_ref, attempt_id, operation_key,
					linked_operation_id, status, release_obligated, version, updated_at
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				"pool_test",
				"site_alpha",
				"order_sql_alias",
				"stock",
				1,
				"dkh1:stock:1:order_sql_alias",
				null,
				"sql_alias",
				"op_owned_1",
				"pinned",
				1,
				1,
				"2026-12-29T11:02:00.000Z",
			);
	}, /UNIQUE constraint failed/i);

	// Direct basket release marks the linked reservations canceled, so consume rejects HOLD_ALREADY_RELEASED
	const basketRel = await releaseBasket(
		{
			operationId: "op_owned_1",
			binding,
			requirements: [{ skuId: "sku_hat", quantity: 1, allowBackorders: false }],
		},
		{ principal, siteId: "site_alpha" },
	);
	assert.equal(basketRel.outcome, "released");

	const conAfterDirectRelease = await consume(
		{
			orderId: "order_owner_1",
			generation: 1,
			kind: "stock",
			operationKey: "con_after_direct_rel",
		},
		exec,
	);
	assert.equal(conAfterDirectRelease.ok, false);
	assert.equal(conAfterDirectRelease.code, "HOLD_ALREADY_RELEASED");
});

test("fast-check model-check verifies generation monotonicity, Blocker #2, not-held tombstones, and consumption invariants", async (t) => {
	const store = createLocalSqliteTestStore({
		filePath: await databasePath(t, "fc-model"),
	});
	t.after(() => store.close());
	const deps = holdDeps(store);
	const pin = createPinCheckoutHold(deps);
	const release = createReleaseCheckoutHold(deps);
	const consume = createConsumeCheckoutHold(deps);
	const exec = { siteId: "site_model", principal };

	let runIdx = 0;
	await fc.assert(
		fc.asyncProperty(
			fc.array(
				fc.record({
					op: fc.constantFrom("pin", "release", "consume"),
					gen: fc.integer({ min: 1, max: 5 }),
					sameKey: fc.boolean(),
				}),
				{ minLength: 1, maxLength: 25 },
			),
			async (steps) => {
				const orderId = `order_fc_${++runIdx}`;
				let currentGen = null;
				let ownerStatus = null; // "pinned" | "released" | "not_held" | "consumed"
				const slots = new Map(); // gen -> { status, pinKey, relKey, conKey, receipt }
				let keyCounter = 0;

				for (const step of steps) {
					const existing = slots.get(step.gen);
					const opKey = step.sameKey
						? existing?.[`${step.op === "pin" ? "pinKey" : step.op === "release" ? "relKey" : "conKey"}`] ??
							`k_${++keyCounter}`
						: `k_${++keyCounter}`;
					const payload = {
						orderId,
						generation: step.gen,
						kind: "stock",
						operationKey: opKey,
					};

					if (step.op === "pin") {
						const res = await pin(payload, exec);
						if (existing?.status === "not_held") {
							assert.equal(res.ok, false);
							assert.equal(res.code, "HOLD_FENCED_NOT_HELD");
						} else if (existing?.status === "released") {
							assert.equal(res.ok, false);
							assert.equal(res.code, "HOLD_FENCED_RELEASED");
						} else if (existing?.status === "pinned") {
							if (opKey === existing.pinKey) {
								assert.equal(res.ok, true);
								assert.equal(res.alreadyPinned, true);
								assert.deepEqual(res.receipt, existing.pinReceipt);
							} else {
								assert.equal(res.ok, false);
								assert.equal(res.code, "HOLD_CONFLICT");
							}
						} else if (existing?.status === "consumed") {
							if (opKey === existing.pinKey) {
								assert.equal(res.ok, true);
								assert.equal(res.alreadyPinned, true);
							} else {
								assert.equal(res.ok, false);
								assert.equal(res.code, "ALREADY_CONSUMED");
							}
						} else if (currentGen !== null && step.gen < currentGen) {
							assert.equal(res.ok, false);
							assert.equal(res.code, "STALE_GENERATION");
						} else if (currentGen !== null && step.gen > currentGen && ownerStatus === "consumed") {
							assert.equal(res.ok, false);
							assert.equal(res.code, "ALREADY_CONSUMED");
						} else if (currentGen !== null && step.gen > currentGen && ownerStatus === "pinned") {
							assert.equal(res.ok, false);
							assert.equal(res.code, "UNRESOLVED_RELEASE_OBLIGATION");
						} else {
							assert.equal(res.ok, true);
							assert.equal(res.alreadyPinned, false);
							currentGen = step.gen;
							ownerStatus = "pinned";
							slots.set(step.gen, {
								status: "pinned",
								pinKey: opKey,
								pinReceipt: res.receipt,
							});
						}
					} else if (step.op === "release") {
						const res = await release(payload, exec);
						if (currentGen !== null && step.gen < currentGen) {
							assert.equal(res.ok, false);
							assert.equal(res.code, "STALE_GENERATION");
						} else if (existing?.status === "consumed") {
							assert.equal(res.ok, false);
							assert.equal(res.code, "ALREADY_CONSUMED");
						} else if (existing?.status === "released" || existing?.status === "not_held") {
							assert.equal(res.ok, true);
							assert.equal(res.alreadyReleased, true);
							assert.deepEqual(res.receipt, existing.termReceipt);
						} else if (existing?.status === "pinned") {
							assert.equal(res.ok, true);
							assert.equal(res.outcome, "released");
							ownerStatus = "released";
							slots.set(step.gen, {
								...existing,
								status: "released",
								relKey: opKey,
								termReceipt: res.receipt,
							});
						} else if (ownerStatus === "consumed") {
							assert.equal(res.ok, false);
							assert.equal(res.code, "ALREADY_CONSUMED");
						} else {
							assert.equal(res.ok, true);
							assert.equal(res.outcome, "not-held");
							if (ownerStatus !== "pinned") {
								currentGen = step.gen;
								ownerStatus = "not_held";
							}
							slots.set(step.gen, {
								status: "not_held",
								relKey: opKey,
								termReceipt: res.receipt,
							});
						}
					} else {
						const res = await consume(payload, exec);
						if (currentGen !== null && step.gen < currentGen) {
							assert.equal(res.ok, false);
							assert.equal(res.code, "STALE_GENERATION");
						} else if (!existing) {
							assert.equal(res.ok, false);
							assert.equal(res.code, "HOLD_NOT_FOUND");
						} else if (existing.status === "released" || existing.status === "not_held") {
							assert.equal(res.ok, false);
							assert.equal(res.code, "HOLD_ALREADY_RELEASED");
						} else if (existing.status === "consumed") {
							if (opKey === existing.conKey) {
								assert.equal(res.ok, true);
								assert.equal(res.alreadyConsumed, true);
								assert.deepEqual(res.receipt, existing.termReceipt);
							} else {
								assert.equal(res.ok, false);
								assert.equal(res.code, "HOLD_CONFLICT");
							}
						} else {
							assert.equal(res.ok, true);
							assert.equal(res.alreadyConsumed, false);
							ownerStatus = "consumed";
							slots.set(step.gen, {
								...existing,
								status: "consumed",
								conKey: opKey,
								termReceipt: res.receipt,
							});
						}
					}
				}
			},
		),
		{ numRuns: 40 },
	);
});
