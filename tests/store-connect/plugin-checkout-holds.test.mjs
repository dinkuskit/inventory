import assert from "node:assert/strict";
import test from "node:test";
import plugin from "../../src/plugin.ts";
import {
	CHECKOUT_HOLD_CAPABILITIES_SCHEMA,
	CHECKOUT_HOLD_NOT_HELD_RECEIPT_SCHEMA,
	CHECKOUT_HOLD_PROTOCOL_VERSION,
	CHECKOUT_HOLD_RECEIPT_SCHEMA,
	CHECKOUT_HOLD_REF_FORMAT,
	CHECKOUT_HOLD_REF_VERSION,
	formatDeterministicCheckoutHoldRef,
} from "../../service/src/features/checkout-inventory/index.ts";

function createMockSettings(initialSession) {
	const items = new Map();
	if (initialSession) {
		items.set("connectionSession", { value: JSON.stringify(initialSession), revision: "rev_1" });
	}
	return {
		async get(key) {
			return items.get(key)?.value ?? null;
		},
		async getVersioned(key) {
			return items.get(key) ?? null;
		},
		async compareAndSet() {
			return { applied: false };
		},
		async compareAndDelete() {
			return { applied: false };
		},
	};
}

function createCtx({ fetchHandler, session } = {}) {
	return {
		site: { url: "https://shop.example.com" },
		url: (path) => `https://shop.example.com${path}`,
		http: {
			fetch: async (url, init) => fetchHandler(new Request(url, init)),
		},
		kv: {
			async get() { return null; },
			async getVersioned() { return null; },
			async compareAndSet() { return { applied: false }; },
			async compareAndDelete() { return { applied: false }; },
		},
		settings: createMockSettings(
			session === undefined
				? {
					protocolVersion: 2,
					phase: "token",
					token: "token_valid",
					siteId: "site_store_1",
					expiresAt: Date.now() + 600_000,
				}
				: session,
		),
	};
}

test("holds routes are private POST store-only doors that reject signed-in callers", async () => {
	for (const routeName of ["holds/capabilities", "holds/pin", "holds/release", "holds/consume"]) {
		const route = plugin.routes[routeName];
		assert.equal(route.public, false);
		assert.deepEqual(route.methods, ["POST"]);
		await assert.rejects(
			() => route.handler({ input: {}, user: { id: "admin_1" } }, createCtx({ fetchHandler: () => { throw new Error("unexpected fetch"); } })),
			/^PluginRouteError: STORE_ONLY:/,
		);
	}
});

test("holds routes reject malformed inputs and version skew with zero network calls", async () => {
	let calls = 0;
	const ctx = createCtx({
		fetchHandler: () => {
			calls += 1;
			return Response.json({});
		},
	});
	await assert.rejects(
		() => plugin.routes["holds/capabilities"].handler({ input: { protocolVersion: 99 } }, ctx),
		/^PluginRouteError: PROTOCOL_VERSION_MISMATCH:/,
	);
	await assert.rejects(
		() => plugin.routes["holds/pin"].handler({ input: { orderId: "o1", operationKey: "k1", holdRef: "opaque_no_gen" } }, ctx),
		/^PluginRouteError: BAD_REQUEST:/,
	);
	await assert.rejects(
		() => plugin.routes["holds/release"].handler({ input: { orderId: "o1", generation: -1, operationKey: "k1" } }, ctx),
		/^PluginRouteError: BAD_REQUEST:/,
	);
	await assert.rejects(
		() => plugin.routes["holds/pin"].handler({ input: { orderId: "o1", generation: 1, kind: "coupon", operationKey: "k1" } }, ctx),
		/^PluginRouteError: BAD_REQUEST:/,
	);
	assert.equal(calls, 0);
});

test("holds routes fail closed when Inventory is not connected", async () => {
	const ctx = createCtx({
		session: null,
		fetchHandler: () => { throw new Error("unexpected fetch"); },
	});
	await assert.rejects(
		() => plugin.routes["holds/capabilities"].handler({ input: {} }, ctx),
		/^PluginRouteError: INVENTORY_NOT_CONNECTED:/,
	);
	await assert.rejects(
		() => plugin.routes["holds/pin"].handler({ input: { orderId: "o1", generation: 1, operationKey: "k1" } }, ctx),
		/^PluginRouteError: INVENTORY_NOT_CONNECTED:/,
	);
});

test("holds/capabilities negotiates versioned preflight and rejects legacy empty acks or version skew", async () => {
	const validCaps = {
		ok: true,
		schema: CHECKOUT_HOLD_CAPABILITIES_SCHEMA,
		protocolVersion: CHECKOUT_HOLD_PROTOCOL_VERSION,
		holdRefVersion: CHECKOUT_HOLD_REF_VERSION,
		holdRefFormat: CHECKOUT_HOLD_REF_FORMAT,
		notHeldReceiptSchema: CHECKOUT_HOLD_NOT_HELD_RECEIPT_SCHEMA,
		holdReceiptSchema: CHECKOUT_HOLD_RECEIPT_SCHEMA,
		capabilities: {
			deterministicHoldRefs: true,
			durableNotHeldFencing: true,
			generationFencing: true,
			atomicConsumptionSerialization: true,
			supersessionGate: "prohibit_unresolved_release",
		},
	};
	const res = await plugin.routes["holds/capabilities"].handler(
		{ input: {} },
		createCtx({
			fetchHandler: async (req) => {
				assert.equal(new URL(req.url).pathname, "/v1/checkout/holds/capabilities");
				assert.equal(req.headers.get("x-inventory-site"), "site_store_1");
				return Response.json(validCaps);
			},
		}),
	);
	assert.deepEqual(res, validCaps);

	// Legacy empty ack is rejected fail-closed
	await assert.rejects(
		() => plugin.routes["holds/capabilities"].handler(
			{ input: {} },
			createCtx({ fetchHandler: async () => Response.json({}) }),
		),
		/^PluginRouteError: PROVIDER_UNAVAILABLE:/,
	);

	// Service version, schema, holdRefFormat, and capability skews are rejected
	const badCapPayloads = [
		{ ...validCaps, holdRefVersion: 2 },
		{ ...validCaps, schema: "dinkuskit.inventory.checkout-hold-capabilities/v0" },
		{ ...validCaps, holdRefFormat: "dkh0:<order>" },
		{
			...validCaps,
			capabilities: { ...validCaps.capabilities, deterministicHoldRefs: false },
		},
		{
			...validCaps,
			capabilities: { ...validCaps.capabilities, durableNotHeldFencing: false },
		},
		{
			...validCaps,
			capabilities: { ...validCaps.capabilities, generationFencing: false },
		},
		{
			...validCaps,
			capabilities: { ...validCaps.capabilities, atomicConsumptionSerialization: false },
		},
		{
			...validCaps,
			capabilities: { ...validCaps.capabilities, supersessionGate: "allow" },
		},
	];
	for (const badPayload of badCapPayloads) {
		await assert.rejects(
			() => plugin.routes["holds/capabilities"].handler(
				{ input: {} },
				createCtx({
					fetchHandler: async () => Response.json(badPayload),
				}),
			),
			/^PluginRouteError: PROTOCOL_VERSION_MISMATCH:/,
		);
	}
});

test("holds/pin, holds/release, and holds/consume validate typed receipts and propagate fencing errors", async () => {
	const holdRef = formatDeterministicCheckoutHoldRef({ orderId: "order:1", generation: 2, kind: "stock" });
	const pinPayload = {
		ok: true,
		outcome: "pinned",
		orderId: "order:1",
		generation: 2,
		holdKind: "stock",
		holdRef,
		alreadyPinned: false,
		receipt: {
			schema: CHECKOUT_HOLD_RECEIPT_SCHEMA,
			receiptId: "rcpt_pin_2",
			outcome: "pinned",
			orderId: "order:1",
			generation: 2,
			holdKind: "stock",
			holdRef,
			operationKey: "pin_op_2",
			attemptId: "att_2",
			linkedOperationId: null,
			siteId: "site_store_1",
			poolId: "pool_1",
			committedAt: "2026-12-29T12:00:00.000Z",
			ownershipVersion: 1,
		},
	};
	const pinRes = await plugin.routes["holds/pin"].handler(
		{ input: { orderId: "order:1", generation: 2, kind: "stock", holdRef, operationKey: "pin_op_2", attemptId: "att_2" } },
		createCtx({ fetchHandler: async () => Response.json(pinPayload) }),
	);
	assert.deepEqual(pinRes, pinPayload);

	// Legacy empty ack on pin is rejected
	await assert.rejects(
		() => plugin.routes["holds/pin"].handler(
			{ input: { orderId: "order:1", generation: 2, kind: "stock", holdRef, operationKey: "pin_op_2" } },
			createCtx({ fetchHandler: async () => Response.json({ ok: true }) }),
		),
		/^PluginRouteError: PROVIDER_UNAVAILABLE:/,
	);

	// Durable not-held receipt on release
	const notHeldPayload = {
		ok: true,
		outcome: "not-held",
		orderId: "order:1",
		generation: 2,
		holdKind: "stock",
		holdRef,
		alreadyReleased: false,
		notHeld: true,
		receipt: {
			schema: CHECKOUT_HOLD_NOT_HELD_RECEIPT_SCHEMA,
			receiptId: "rcpt_nh_2",
			outcome: "not-held",
			fencedPin: true,
			orderId: "order:1",
			generation: 2,
			holdKind: "stock",
			holdRef,
			operationKey: "rel_op_2",
			attemptId: null,
			siteId: "site_store_1",
			poolId: "pool_1",
			committedAt: "2026-12-29T12:01:00.000Z",
			ownershipVersion: 1,
		},
	};
	const relRes = await plugin.routes["holds/release"].handler(
		{ input: { orderId: "order:1", generation: 2, kind: "stock", holdRef, operationKey: "rel_op_2" } },
		createCtx({ fetchHandler: async () => Response.json(notHeldPayload) }),
	);
	assert.deepEqual(relRes, notHeldPayload);

	// Domain fencing codes propagate cleanly with code prefix
	for (const code of [
		"STALE_GENERATION",
		"ALREADY_CONSUMED",
		"HOLD_FENCED_NOT_HELD",
		"UNRESOLVED_RELEASE_OBLIGATION",
	]) {
		await assert.rejects(
			() => plugin.routes["holds/release"].handler(
				{ input: { orderId: "order:1", generation: 2, kind: "stock", holdRef, operationKey: "rel_op_2" } },
				createCtx({
					fetchHandler: async () => Response.json({ ok: false, outcome: "rejected", code, message: `Rejected ${code}` }, { status: 409 }),
				}),
			),
			new RegExp(`^PluginRouteError: ${code}:`),
		);
	}
});
