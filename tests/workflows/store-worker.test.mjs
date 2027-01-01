import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { exportPart } from "../../src/standalone/backup.ts";
import { change, fixture, load, move, site, sku } from "../helpers/tracker.mjs";

const binding = { storeId: site, poolId: "test-pool", siteId: "test-site", locationId: "location_1", returnsId: "location_2" };
const actor = { kind: "system", id: "test-checkout", surface: "store" };
const request = (operationId, ids) => ({ operationId,
	binding: { poolId: binding.poolId, providerRef: "dinkuskit.inventory", defaultFulfillmentLocationId: binding.locationId },
	requirements: ids.map(id => ({ skuId: `sku_${id}`, quantity: 1, allowBackorders: false })),
});

// Exercise the packaged RPC surface, including cross-isolate serialization.
// The fault injection and SQL inspection methods exist only in this test subclass.
const compiled = await build({ bundle: true, write: false, format: "esm", external: ["cloudflare:workers"],
	stdin: { resolveDir: process.cwd(), contents: `
		import { InventoryPool } from "@dinkuskit/inventory/store-worker";
		export class TestPool extends InventoryPool {
			async inspect(statement) { return this.ctx.storage.sql.exec(statement).toArray(); }
		}
		export default { async fetch(request, env) {
			const [method, ...args] = await request.json();
			const pool = env.POOLS.getByName(env.INVENTORY_STORE.poolId);
			try {
				if (method === "admin") return await pool.admin(args[0], new Request("https://store.invalid/v1/state"), args[1], []);
				if (method === "adminPost") return await pool.admin(args[0], new Request("https://store.invalid" + args[2],
					{ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(args[3]) }), args[1], []);
				return Response.json(await pool[method](...args));
			} catch (error) { return new Response(error.message, {status: 409}); }
		} };
	` } });
function worker(t) {
	const mf = new Miniflare(convertV4MiniflareOptions({ name: "store-worker-test", modules: true,
		script: compiled.outputFiles[0].text, compatibilityDate: "2026-08-06", bindings: { INVENTORY_STORE: binding },
		durableObjects: { POOLS: { className: "TestPool", useSQLite: true } },
	}));
	t.after(() => mf.dispose());
	return async (...args) => {
		const res = await mf.dispatchFetch("https://store.invalid/", { method: "POST", body: JSON.stringify(args) });
		if (!res.ok) throw new Error(await res.text());
		return res.json();
	};
}

async function frozen(count = 16) {
	const f = fixture();
	const tracker = await f.start();
	await tracker.location(tracker.binding(), 2, "Returns");
	await tracker.location(tracker.binding(), 3, "South");
	for (let id = 1; id <= count; id++) {
		await tracker.saveSku(tracker.binding(), { ...sku(id), unit: "each" });
		await move(tracker, { ...change("count", "1"), sku: id });
	}
	await tracker.saveSku(tracker.binding(), sku(count + 1));
	await move(tracker, { ...change("receive", "9007199254740993.123456789"), sku: count + 1, location: 3 });
	await move(tracker, { ...change("adjust", "-0.000000001"), sku: count + 1, location: 3 });
	await tracker.freeze(tracker.binding());
	const parts = [await exportPart(tracker, tracker.binding())];
	while (parts.length < parts[0].parts) parts.push(await exportPart(tracker, tracker.binding(), parts.length + 1));
	return { tracker, f, parts };
}
function edited(parts, edit) {
	const copy = structuredClone(parts);
	edit(copy);
	return copy.map(({ checksum, ...data }) => ({ ...data, checksum: createHash("sha256").update(JSON.stringify(data)).digest("hex") }));
}

test("multipart freeze → DO → delegation, idempotent activation and a 100-way last-unit race", async t => {
	const rpc = worker(t);
	const { tracker, f, parts } = await frozen();
	assert.ok(parts.length > 2);
	const [receipt, retry] = await Promise.all([rpc("importHandoff", parts), rpc("importHandoff", parts)]);
	assert.deepEqual(retry, receipt);
	assert.equal(receipt.workbench, "/_emdash/admin/inventory");
	assert.equal(receipt.generation, 1);
	await tracker.delegate(tracker.binding(), receipt);
	assert.equal((await f.open()).root.authorityMode, "delegated");
	await assert.rejects(move(tracker), /fenced/);
	const page = JSON.stringify(await f.invoke(load));
	assert.match(page, /Read-only/);
	assert.doesNotMatch(page, /SKU-1|9007199254740993/);
	assert.equal((await rpc("checkoutHoldCapabilities", receipt)).protocolVersion, 1);
	const admin = await rpc("admin", receipt, actor);
	assert.equal(admin.rows.length, 17);
	const south = await rpc("readBalance", receipt, "location_3", "sku_17");
	assert.deepEqual(south.balance.onHand, { value: "9007199254740993.123456788", unit: "kg" });
	const results = await Promise.all(Array.from({ length: 100 }, (_, i) =>
		rpc("reserveCheckoutBasket", receipt, request(`race-${i}`, [1]), actor)));
	assert.equal(results.filter(r => r.outcome === "reserved").length, 1);
	assert.equal(results.filter(r => r.outcome === "rejected" && r.code === "insufficient_available").length, 99);
	assert.deepEqual(await rpc("importHandoff", parts), receipt);
	const other = crypto.randomUUID();
	await assert.rejects(rpc("importHandoff", edited(parts, p => p.forEach(x => x.bundleId = other))), /ALREADY_ACTIVE_GENERATION/);
	await assert.rejects(rpc("importHandoff", edited(parts, p => p[0].skus[0].name = "Different")), /HANDOFF_CONTENT_CONFLICT/);
	const { balance } = await rpc("readBalance", receipt, "location_1", "sku_1");
	assert.deepEqual([balance.onHand.value, balance.reserved.value, balance.available.value], ["1", "1", "0"]);
});

test("invalid or incomplete handoffs, aborted activation and inactive/stale authorities fail closed", async t => {
	const rpc = worker(t);
	const { parts } = await frozen();
	const invalid = [[], parts.slice(1), [...parts].reverse(), [...parts, parts[0]],
		[{ ...parts[0], checksum: "bad" }, ...parts.slice(1)],
		...[p => p.forEach(x => x.kind = "backup"), p => p.forEach(x => x.storeId = "https://other.invalid"),
			p => p.forEach(x => x.locations.push("Fourth")), p => p[1].snapshot = "other",
			p => p.forEach(x => x.factCount++), p => p.forEach(x => x.skuCount--),
			p => p[0].skus[1].code = "sku-1", p => p[0].onHand[0][0] = "2",
			p => p.at(-1).facts[0].before = "2", p => p.at(-1).facts[0].seq++,
			p => p.at(-1).facts[0].commandId = "wrong", p => p.at(-1).facts.pop(),
		].map(edit => edited(parts, edit))];
	for (const bundle of invalid) await assert.rejects(rpc("importHandoff", bundle));
	const inspect = sql => rpc("inspect", sql);
	await inspect(`CREATE TRIGGER stop_activation BEFORE UPDATE ON store_authority BEGIN SELECT RAISE(ABORT,'stop activation'); END`);
	await assert.rejects(rpc("importHandoff", parts), /stop activation/);
	await inspect("DROP TRIGGER stop_activation");
	for (const table of ["inventory_locations", "inventory_balances", "inventory_skus", "store_handoff_parts"]) {
		assert.deepEqual(await inspect(`SELECT * FROM ${table}`), []);
	}
	async function fenced(scope) {
		await assert.rejects(rpc("checkoutHoldCapabilities", scope), /INACTIVE_OR_STALE_GENERATION/);
		await assert.rejects(rpc("reserveCheckoutBasket", scope, request("never", [1]), actor), /INACTIVE_OR_STALE_GENERATION/);
		for (const op of ["pinCheckoutHold", "releaseCheckoutHold", "consumeCheckoutHold"]) {
			await assert.rejects(rpc(op, scope, { operationKey: "blocked", orderId: "order", generation: 1 }, actor), /INACTIVE_OR_STALE_GENERATION/);
		}
	}
	await fenced({});
	const receipt = await rpc("importHandoff", parts);
	await fenced({ ...receipt, generation: 2 });
	await fenced({ ...receipt, epoch: 1 });
	await fenced({ ...receipt, datasetId: crypto.randomUUID() });
	await inspect("UPDATE store_authority SET mode = 'inactive'");
	await fenced(receipt);
	await assert.rejects(rpc("importHandoff", parts), /NONEMPTY_INVENTORY/);
	assert.deepEqual(await inspect("SELECT * FROM inventory_command_results"), []);
	assert.deepEqual(await inspect("SELECT * FROM inventory_checkout_hold_slots"), []);
});

test("a single-part handoff preserves archived identity, recorded zero and uncounted stock", async t => {
	const rpc = worker(t);
	const tracker = await fixture().setup();
	await move(tracker, change("count", "0"));
	await tracker.saveSku(tracker.binding(), { ...sku(), archived: true });
	await tracker.saveSku(tracker.binding(), sku(2));
	await tracker.freeze(tracker.binding());
	const part = await exportPart(tracker, tracker.binding());
	assert.equal(part.parts, 1);
	const receipt = await rpc("importHandoff", [part]);
	assert.deepEqual(await rpc("inspect", "SELECT sku_id, on_hand_value, has_stock_history FROM inventory_balances"),
		[{ sku_id: "sku_1", on_hand_value: "0", has_stock_history: 1 }]);
	assert.deepEqual(await rpc("inspect", "SELECT sku, archived_sku FROM inventory_skus ORDER BY inventory_sku_id"),
		[{ sku: null, archived_sku: "SKU-1" }, { sku: "SKU-2", archived_sku: null }]);
	assert.equal((await rpc("reserveCheckoutBasket", receipt, request("archived", [1]), actor)).code, "sku_not_registered");
});

test("a fenced pin can compensate its unlinked basket, but cannot release consumed stock", async t => {
	const rpc = worker(t);
	const { parts } = await frozen(1);
	const receipt = await rpc("importHandoff", parts);
	const send = (method, input) => rpc(method, receipt, input, actor);
	const first = request("first", [1]);
	const key = { orderId: "order", generation: 1, operationKey: "cancel" };
	assert.equal((await send("reserveCheckoutBasket", first)).outcome, "reserved");
	assert.equal((await send("releaseCheckoutHold", key)).outcome, "not-held");
	assert.equal((await send("pinCheckoutHold", { ...key, linkedOperationId: "first" })).code, "HOLD_FENCED_NOT_HELD");
	const released = await send("releaseCheckoutBasket", first);
	assert.equal(released.outcome, "released");
	assert.deepEqual(await send("releaseCheckoutBasket", first), released);
	const next = request("next", [1]);
	assert.equal((await send("reserveCheckoutBasket", next)).outcome, "reserved");
	assert.equal((await send("pinCheckoutHold", { ...key, generation: 2, operationKey: "pin", linkedOperationId: "next" })).outcome, "pinned");
	assert.equal((await send("consumeCheckoutHold", { ...key, generation: 2, operationKey: "consume" })).outcome, "consumed");
	await assert.rejects(send("releaseCheckoutBasket", next), /USE_GENERATION_FENCED_RELEASE/);
});

test("overlapping 8/16-line baskets, durable generation fences and atomic pack plus consumption", async t => {
	const rpc = worker(t);
	const { parts } = await frozen();
	const receipt = await rpc("importHandoff", parts);
	const send = (op, input) => rpc(op, receipt, input, actor);
	const all = Array.from({ length: 16 }, (_, i) => i + 1);
	const [a, b] = await Promise.all([request("eight", all.slice(8)), request("sixteen", all)]
		.map(body => send("reserveCheckoutBasket", body)));
	const [winner, loser] = a.outcome === "reserved" ? [a, b] : [b, a];
	assert.equal(winner.outcome, "reserved");
	assert.equal(loser.code, "insufficient_available");
	const ids = winner.reservations.map(r => r.reservationId);
	assert.equal(ids.length, winner.receipt.operationId === "eight" ? 8 : 16);
	const reserved = async () => (await rpc("inspect", "SELECT count(*) AS n FROM inventory_balances WHERE reserved_value = '1'"))[0].n;
	assert.equal(await reserved(), ids.length);
	const first = { orderId: "order", generation: 1, operationKey: "cancel" };
	const tombstone = await send("releaseCheckoutHold", first);
	assert.equal(tombstone.outcome, "not-held");
	assert.deepEqual((await send("releaseCheckoutHold", first)).receipt, tombstone.receipt);
	const pin = { orderId: "order", generation: 2, operationKey: "pin", linkedOperationId: winner.receipt.operationId };
	assert.equal((await send("pinCheckoutHold", pin)).outcome, "pinned");
	const original = request(winner.receipt.operationId, ids.length === 8 ? all.slice(8) : all);
	await assert.rejects(send("releaseCheckoutBasket", original), /USE_GENERATION_FENCED_RELEASE/);
	assert.equal((await send("pinCheckoutHold", first)).code, "HOLD_FENCED_NOT_HELD");
	assert.equal((await send("releaseCheckoutHold", first)).code, "STALE_GENERATION");
	assert.equal((await send("pinCheckoutHold", { ...first, generation: 3 })).code, "UNRESOLVED_RELEASE_OBLIGATION");
	const pack = { schema: "dinkuskit.inventory.command/v1", commandId: "pack", type: "stock.pack_all",
		context: { poolId: binding.poolId, siteId: binding.siteId }, payload: { reservationIds: ids }, references: [] };
	await rpc("inspect", `CREATE TRIGGER stop_consume BEFORE UPDATE ON inventory_checkout_hold_slots BEGIN SELECT RAISE(ABORT,'stop consume'); END`);
	await assert.rejects(send("executeCheckoutTicketPack", pack), /stop consume/);
	assert.equal(await reserved(), ids.length);
	await rpc("inspect", "DROP TRIGGER stop_consume");
	const packed = await send("executeCheckoutTicketPack", pack);
	assert.equal(packed.outcome, "packed_all");
	assert.deepEqual(await send("executeCheckoutTicketPack", pack), packed);
	assert.equal(await reserved(), 0);
	assert.equal((await send("releaseCheckoutHold", { ...first, generation: 2 })).code, "ALREADY_CONSUMED");
	assert.equal((await send("consumeCheckoutHold", { ...first, generation: 2, operationKey: "pack" })).alreadyConsumed, true);
});

test("handoff normalizes imported location keys via NFKC and rejects colliding locations before activation", async t => {
	const collidingRpc = worker(t);
	const collidingTracker = await fixture().setup();
	await collidingTracker.location(collidingTracker.binding(), 1, "Ｗarehouse");
	await collidingTracker.location(collidingTracker.binding(), 2, "Warehouse");
	await collidingTracker.freeze(collidingTracker.binding());
	const collidingPart = await exportPart(collidingTracker, collidingTracker.binding());
	await assert.rejects(collidingRpc("importHandoff", [collidingPart]), /INVALID_HANDOFF/);
	assert.deepEqual(await collidingRpc("inspect", "SELECT mode FROM store_authority WHERE id = 1"), [{ mode: "inactive" }]);
	for (const table of ["inventory_locations", "inventory_balances", "inventory_skus", "store_handoff_parts"]) {
		assert.deepEqual(await collidingRpc("inspect", `SELECT * FROM ${table}`), []);
	}

	const rpc = worker(t);
	const tracker = await fixture().setup();
	await tracker.location(tracker.binding(), 1, "Ｗarehouse");
	await tracker.location(tracker.binding(), 2, "Returns");
	await move(tracker, change("count", "5"));
	await tracker.freeze(tracker.binding());
	const part = await exportPart(tracker, tracker.binding());
	const receipt = await rpc("importHandoff", [part]);
	assert.deepEqual(
		await rpc("inspect", "SELECT location_id, name, name_key FROM inventory_locations ORDER BY location_id"),
		[
			{ location_id: "location_1", name: "Warehouse", name_key: "warehouse" },
			{ location_id: "location_2", name: "Returns", name_key: "returns" },
		],
	);
	assert.deepEqual(
		await rpc("inspect", "SELECT payload FROM store_handoff_parts WHERE part = 1"),
		[{ payload: JSON.stringify(part) }],
	);
	assert.equal((await rpc("readBalance", receipt, "location_1", "sku_1")).balance.onHand.value, "5");
	await assert.rejects(
		rpc("adminPost", receipt, actor, "/v1/locations/create", { commandId: "loc-dup-1", name: "Warehouse" }),
		/already uses this name|location_name_conflict/i,
	);
	assert.deepEqual(
		await rpc("inspect", "SELECT location_id, name_key FROM inventory_locations ORDER BY location_id"),
		[
			{ location_id: "location_1", name_key: "warehouse" },
			{ location_id: "location_2", name_key: "returns" },
		],
	);
});
