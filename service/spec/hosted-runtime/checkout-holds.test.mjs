import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createSetOpeningBalance } from "../../src/application/set-opening-balance.ts";
import { createHostedInventoryHandler } from "../../src/cloudflare/hosted-worker.ts";
import {
	CHECKOUT_HOLD_CAPABILITIES_SCHEMA,
	CHECKOUT_HOLD_NOT_HELD_RECEIPT_SCHEMA,
	CHECKOUT_HOLD_PROTOCOL_VERSION,
	CHECKOUT_HOLD_RECEIPT_SCHEMA,
	CHECKOUT_HOLD_REF_VERSION,
	createCheckoutInventoryPort,
	formatDeterministicCheckoutHoldRef,
} from "../../src/features/checkout-inventory/index.ts";
import { createCloudflareSqliteInventoryStore } from "../../src/storage/cloudflare-sqlite-inventory-store.ts";
import { createFixtureManagedSku } from "../helpers/managed-sku-fixture.mjs";

function holdRequest(path, body) {
	return new Request(`https://inventory.invalid${path}`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(body),
	});
}

describe("hosted checkout holds, generation fencing, and protocol preflight on real Durable Objects", () => {
	it("rejects unauthenticated and unconnected requests before touching pool storage", async () => {
		const unauth = createHostedInventoryHandler(env, async () => {
			throw new Error("unauthorized");
		});
		const unauthRes = await unauth(holdRequest("/v1/checkout/holds/capabilities", {}));
		expect(unauthRes.status).toBe(401);

		const unready = createHostedInventoryHandler(env, async () => ({
			accountId: "acct_holds_unready",
			siteId: "site_holds_unready",
		}));
		const unreadyRes = await unready(holdRequest("/v1/checkout/holds/pin", {
			orderId: "order_unready",
			generation: 1,
			operationKey: "pin_1",
		}));
		expect(unreadyRes.status).toBe(409);
		expect((await unreadyRes.json()).error).toBe("inventory_not_ready");
	});

	it("enforces versioned capabilities, durable not-held tombstones, generation fencing, Blocker #2, and consumption in Pool DO", async () => {
		const principal = { accountId: "acct_holds_live", siteId: "site_holds_live" };
		const handler = createHostedInventoryHandler(env, async () => principal);
		const connected = await env.INVENTORY_ACCOUNTS.getByName(principal.accountId).connectAccount(principal, {
			type: "create",
			requestId: "req_holds_live",
			locationName: "Main",
		});
		expect(connected.status).toBe("ready");

		// 1. Capabilities preflight
		const capsRes = await handler(holdRequest("/v1/checkout/holds/capabilities", {}));
		expect(capsRes.status).toBe(200);
		expect(await capsRes.json()).toEqual({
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

		const skewed = await handler(holdRequest("/v1/checkout/holds/capabilities", { protocolVersion: 99 }));
		expect(skewed.status).toBe(409);
		expect((await skewed.json()).code).toBe("PROTOCOL_VERSION_MISMATCH");

		// 2. Durable not-held fence on never-pinned generation 1
		const ref1 = formatDeterministicCheckoutHoldRef({
			orderId: "order_cf_1",
			generation: 1,
			kind: "stock",
		});
		const rel1 = await handler(holdRequest("/v1/checkout/holds/release", {
			orderId: "order_cf_1",
			generation: 1,
			kind: "stock",
			holdRef: ref1,
			operationKey: "rel_cf_1",
			attemptId: "att_cf_1",
		}));
		expect(rel1.status).toBe(200);
		const rel1Body = await rel1.json();
		expect(rel1Body).toMatchObject({
			ok: true,
			outcome: "not-held",
			notHeld: true,
			alreadyReleased: false,
			holdRef: ref1,
		});
		expect(rel1Body.receipt.schema).toBe(CHECKOUT_HOLD_NOT_HELD_RECEIPT_SCHEMA);

		// Retry returns exact original receipt
		const rel1Retry = await (await handler(holdRequest("/v1/checkout/holds/release", {
			orderId: "order_cf_1",
			generation: 1,
			kind: "stock",
			holdRef: ref1,
			operationKey: "rel_cf_1",
			attemptId: "att_cf_1",
		}))).json();
		expect(rel1Retry).toEqual({ ...rel1Body, alreadyReleased: true });

		// Late pin for gen 1 is permanently fenced
		const latePin1 = await handler(holdRequest("/v1/checkout/holds/pin", {
			orderId: "order_cf_1",
			generation: 1,
			kind: "stock",
			holdRef: ref1,
			operationKey: "pin_late_cf_1",
			attemptId: "att_cf_1",
		}));
		expect(latePin1.status).toBe(409);
		expect((await latePin1.json()).code).toBe("HOLD_FENCED_NOT_HELD");

		// 3. Pin gen 2, test Blocker #2 supersession prohibition for gen 3, then release gen 2, pin gen 3, consume gen 3
		const pin2 = await handler(holdRequest("/v1/checkout/holds/pin", {
			orderId: "order_cf_1",
			generation: 2,
			kind: "stock",
			operationKey: "pin_cf_2",
			attemptId: "att_cf_2",
		}));
		expect(pin2.status).toBe(200);
		const pin2Body = await pin2.json();
		expect(pin2Body.outcome).toBe("pinned");

		const blocked3 = await handler(holdRequest("/v1/checkout/holds/pin", {
			orderId: "order_cf_1",
			generation: 3,
			kind: "stock",
			operationKey: "pin_cf_3",
			attemptId: "att_cf_3",
		}));
		expect(blocked3.status).toBe(409);
		expect((await blocked3.json()).code).toBe("UNRESOLVED_RELEASE_OBLIGATION");

		const rel2 = await handler(holdRequest("/v1/checkout/holds/release", {
			orderId: "order_cf_1",
			generation: 2,
			kind: "stock",
			operationKey: "rel_cf_2",
			attemptId: "att_cf_2",
		}));
		expect(rel2.status).toBe(200);
		expect((await rel2.json()).outcome).toBe("released");

		const pin3 = await handler(holdRequest("/v1/checkout/holds/pin", {
			orderId: "order_cf_1",
			generation: 3,
			kind: "stock",
			operationKey: "pin_cf_3",
			attemptId: "att_cf_3",
		}));
		expect(pin3.status).toBe(200);

		const staleRel2 = await handler(holdRequest("/v1/checkout/holds/release", {
			orderId: "order_cf_1",
			generation: 2,
			kind: "stock",
			operationKey: "rel_cf_2",
			attemptId: "att_cf_2",
		}));
		expect(staleRel2.status).toBe(409);
		expect((await staleRel2.json()).code).toBe("STALE_GENERATION");

		const con3 = await handler(holdRequest("/v1/checkout/holds/consume", {
			orderId: "order_cf_1",
			generation: 3,
			kind: "stock",
			operationKey: "con_cf_3",
			attemptId: "att_cf_3",
		}));
		expect(con3.status).toBe(200);
		expect((await con3.json()).outcome).toBe("consumed");

		const relConsumed3 = await handler(holdRequest("/v1/checkout/holds/release", {
			orderId: "order_cf_1",
			generation: 3,
			kind: "stock",
			operationKey: "rel_cf_3",
			attemptId: "att_cf_3",
		}));
		expect(relConsumed3.status).toBe(409);
		expect((await relConsumed3.json()).code).toBe("ALREADY_CONSUMED");
	});

	it("marks linked holds consumed when /v1/stock/pack packs the reserved ticket and serializes concurrent DO calls", async () => {
		const principal = { accountId: "acct_holds_pack", siteId: "site_holds_pack" };
		const handler = createHostedInventoryHandler(env, async () => principal);
		const connected = await env.INVENTORY_ACCOUNTS.getByName(principal.accountId).connectAccount(principal, {
			type: "create",
			requestId: "req_holds_pack",
			locationName: "Main",
		});
		expect(connected.status).toBe("ready");
		const poolId = connected.operation.poolId;
		const pool = env.INVENTORY_POOLS.getByName(poolId);
		const binding = {
			providerRef: "dinkuskit.inventory",
			poolId,
			defaultFulfillmentLocationId: connected.operation.locationId,
		};
		const actor = {
			kind: "human",
			id: principal.accountId,
			displayName: "Site Administrator",
			surface: "emdash",
		};
		const reserved = await runInDurableObject(pool, async (_instance, state) => {
			const store = createCloudflareSqliteInventoryStore({ storage: state.storage, poolId });
			await createFixtureManagedSku(store, { poolId, skuId: "sku_hat" });
			await createSetOpeningBalance({
				store,
				now: () => new Date("2026-12-29T10:00:00.000Z"),
				createReceiptId: () => "rcpt_open_cf_pack",
			})(
				{
					schema: "dinkuskit.inventory.command/v1",
					commandId: "cmd_open_cf_pack",
					type: "stock.opening_balance",
					context: { siteId: principal.siteId, poolId, locationId: connected.operation.locationId },
					payload: { skuId: "sku_hat", quantity: { value: "5", unit: "each" } },
					reason: { code: "opening_balance", note: "Seed" },
					references: [],
					expectedVersions: [{ skuId: "sku_hat", locationId: connected.operation.locationId, version: "0" }],
				},
				{ principal: actor },
			);
			const port = createCheckoutInventoryPort({
				store,
				binding,
				now: () => new Date("2026-12-29T10:05:00.000Z"),
				createReservationId: () => "ticket_cf_hold_pack",
				createReceiptId: () => "rcpt_res_cf_pack",
				principal: actor,
				siteId: principal.siteId,
			});
			return port.reserve({
				operationId: "op_cf_hold_pack",
				binding,
				requirements: [{ skuId: "sku_hat", quantity: 2, allowBackorders: false }],
			});
		});
		expect(reserved).toEqual({ outcome: "reserved", ticketIds: ["ticket_cf_hold_pack"] });

		const pinRes = await handler(holdRequest("/v1/checkout/holds/pin", {
			orderId: "order_cf_pack",
			generation: 1,
			kind: "stock",
			operationKey: "pin_cf_pack",
			linkedOperationId: "op_cf_hold_pack",
		}));
		expect(pinRes.status).toBe(200);

		const aliasConflict = await handler(holdRequest("/v1/checkout/holds/pin", {
			orderId: "order_cf_pack_alias",
			generation: 1,
			kind: "stock",
			operationKey: "pin_cf_pack_alias",
			linkedOperationId: "op_cf_hold_pack",
		}));
		expect(aliasConflict.status).toBe(409);
		expect((await aliasConflict.json()).code).toBe("HOLD_CONFLICT");

		const packRes = await handler(holdRequest("/v1/stock/pack", {
			commandId: "pack_cf_hold",
			type: "stock.pack",
			reservationId: "ticket_cf_hold_pack",
		}));
		expect(packRes.status).toBe(200);

		const releaseAfterPack = await handler(holdRequest("/v1/checkout/holds/release", {
			orderId: "order_cf_pack",
			generation: 1,
			kind: "stock",
			operationKey: "rel_cf_pack_after",
		}));
		expect(releaseAfterPack.status).toBe(409);
		expect((await releaseAfterPack.json()).code).toBe("ALREADY_CONSUMED");

		const supersedeAfterPack = await handler(holdRequest("/v1/checkout/holds/pin", {
			orderId: "order_cf_pack",
			generation: 2,
			kind: "stock",
			operationKey: "pin_cf_pack_gen2",
		}));
		expect(supersedeAfterPack.status).toBe(409);
		expect((await supersedeAfterPack.json()).code).toBe("ALREADY_CONSUMED");

		// Concurrent pin vs release on the same unpinned generation resolves atomically in DO
		const [racePin, raceRelease] = await Promise.all([
			handler(holdRequest("/v1/checkout/holds/pin", {
				orderId: "order_cf_race",
				generation: 1,
				kind: "stock",
				operationKey: "pin_cf_race",
			})),
			handler(holdRequest("/v1/checkout/holds/release", {
				orderId: "order_cf_race",
				generation: 1,
				kind: "stock",
				operationKey: "rel_cf_race",
			})),
		]);
		expect(raceRelease.status).toBe(200);
		const raceReleaseBody = await raceRelease.json();
		if (racePin.status === 200) {
			expect(raceReleaseBody.outcome).toBe("released");
		} else {
			expect(racePin.status).toBe(409);
			expect((await racePin.json()).code).toBe("HOLD_FENCED_NOT_HELD");
			expect(raceReleaseBody.outcome).toBe("not-held");
		}
	});
});
