import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fixture } from "../../service/spec/helpers/local-store-fixture.mjs";
import { createLocalSqliteTestStore } from "../../service/src/storage/local-sqlite-test-store.ts";
import plugin from "../../.tmp/registry-bundle/extracted/backend.js";

// Supply the two Astro virtual modules, not replacements for auth or dispatch.
const hooks = registerHooks({
	resolve(id, context, next) {
		if (id === "virtual:emdash/config") return { url: "data:text/javascript,export default {}", shortCircuit: true };
		if (id === "virtual:emdash/build") return { url: "data:text/javascript,export const buildTime=0,devServer=false", shortCircuit: true };
		return next(id, context);
	},
});
const { EmDashRuntime, dispatchPluginApiRequest } = await import("emdash/internal/plugin-test-runtime");
hooks.deregister();
const manifest = JSON.parse(await readFile(".tmp/registry-bundle/extracted/manifest.json"));
const getPluginRouteMeta = (id, path) => manifest.routes.find(r => r.name === path && id === manifest.id);
const tools = await EmDashRuntime.prototype.getPluginMcpTools.call({
	configuredPlugins: [], sandboxedPluginEntries: [manifest], getPluginRouteMeta,
});
const editor = { id: "editor", role: 40 };
const admin = { id: "admin", role: 50 };
const denied = { ok: false, error: "Not authorized" };
const list = "inventory_stock_list", show = "inventory_sku_show", low = "inventory_low_stock";
const propose = "inventory_propose_adjustment", apply = "inventory_apply_adjustment";
const keyPair = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
const publicKey = Buffer.from(await crypto.subtle.exportKey("raw", keyPair.publicKey)).toString("base64");

// Independent signer: do not import plugin serialization code for this oracle.
async function sign(p, issuedAt = Date.now() - 1000, expiresAt = issuedAt + 60_000) {
	const message = JSON.stringify(["dinkus-inventory/v1", apply, admin.id, issuedAt, expiresAt,
		p.commandId, p.siteId, p.poolId, p.skuId, p.locationId, p.unit, p.version, p.delta,
		p.onHandBefore, p.onHandAfter, p.availableBefore, p.availableAfter, p.note]);
	const bytes = await crypto.subtle.sign("Ed25519", keyPair.privateKey, new TextEncoder().encode(message));
	return { proposal: p, approval: { issuedAt, expiresAt, signature: Buffer.from(bytes).toString("base64") } };
}

async function setup(t) {
	const dir = await mkdtemp(join(tmpdir(), "inventory-mcp-"));
	const store = createLocalSqliteTestStore({ filePath: join(dir, "ledger.sqlite") });
	t.after(async () => { store.close(); await rm(dir, { recursive: true }); });
	const f = fixture(store);
	const { api, poolId, execution, context } = f;
	const locationId = await f.location("Warehouse");
	const add = async name => (await api.registerManagedSku(f.register(name, "kg"), execution)).inventorySku.inventorySkuId;
	const skuId = await add("TEA");
	await f.move(skuId, locationId, "kg", "10.25");
	const draft = { skuId, locationId, delta: "-2.125", note: "Cycle count" };
	const calls = [], sends = [], kv = new Map();
	const settings = new Map([
		["connectionSession", JSON.stringify({ phase: "token", protocolVersion: 2, token: "session-marker", siteId: context.siteId, expiresAt: Date.now() + 600_000 })],
		["mcpApprovalPublicKey", publicKey],
	]);
	const options = {};
	const balance = () => api.readSkuLocationBalance({ poolId, skuId, locationId });
	const ctx = {
		settings: {
			async get(key) { calls.push(key); return settings.get(key); },
			async getVersioned(key) { calls.push(key); return { value: settings.get(key), revision: "1" }; },
		},
		kv: {
			async get(key) { calls.push("kv:get"); return kv.get(key) ?? null; },
			async compareAndSet(key, revision, value) {
				calls.push("kv:cas");
				if (revision !== null || kv.has(key)) return { applied: false };
				kv.set(key, structuredClone(value));
				return { applied: true };
			},
		},
		http: { async fetch(url, init) {
			const { pathname, searchParams } = new URL(url);
			calls.push(`${init.method} ${pathname}`);
			if (init.headers.Authorization !== "Bearer session-marker" || init.headers["X-Inventory-Site"] !== context.siteId) throw new Error();
			const body = init.body && JSON.parse(init.body);
			switch (pathname) {
				case "/v1/status": return Response.json({ status: "ready", operation: {
					operationId: "op", poolId, locationId, locationName: "Warehouse", status: "ready", failureCode: null,
				} });
				case "/v1/skus": return Response.json({ skus: (await api.listManagedSkus({ poolId })).map(
					({ inventorySkuId, sku, displayName, unit }) => ({ inventorySkuId, sku, displayName, unit })) });
				case "/v1/locations": return Response.json(await api.listLocations({ poolId, status: "active" }));
				case "/v1/stock": {
					const read = await api.readSkuLocationBalance({ poolId, skuId: searchParams.get("sku_id"), locationId: searchParams.get("location_id") });
					if (read.balance) read.balance.private = "private-marker";
					options.alter?.(read);
					return Response.json({ ok: true, balance: read, principal: "private-marker" });
				}
				case "/v1/stock/adjust/preview": return Response.json(await api.previewStockAdjustment(
					f.movement(body.skuId, body.locationId, body.delta.unit, body.delta.value, body.reason.note), execution));
				case "/v1/stock/adjust/confirm": {
					sends.push(body);
					await options.beforeConfirm?.();
					const result = await api.confirmStockAdjustment(body.confirmation, body.command, execution);
					if (options.drop) throw new Error("private-marker");
					return Response.json(result, { status: result.outcome === "committed" ? 200 : 409 });
				}
				default: throw new Error("Unexpected route");
			}
		} },
	};
	const invoke = (name, input = {}, user = editor) => plugin.routes[name].handler({ input, user }, ctx);
	const dispatch = (path, input, user) => dispatchPluginApiRequest({
		pluginId: manifest.id, path, user,
		request: new Request("https://example.invalid/", { method: "POST", headers: { "X-EmDash-Request": "1" }, body: JSON.stringify(input) }),
		runtime: { getPluginRouteMeta, async handlePluginApiRoute(id, method, route, request, caller) {
			return { success: true, data: await invoke(route, await request.json(), caller) };
		} },
	});
	return { f, add, balance, draft, calls, sends, kv, settings, options, invoke, dispatch };
}

test("EmDash discovers exactly five private JSON POST tools and dispatches the built backend with host RBAC", async t => {
	assert.deepEqual(tools.map(t => t.name), [list, show, low, propose, apply]);
	for (const tool of tools) {
		assert.equal(tool.mcpName, `dinkus-inventory__${tool.name}`);
		assert.equal(tool.permission, tool.name === apply ? "plugins:manage" : "plugins:read");
		assert.equal(tool.destructive, tool.name === apply);
		assert.equal(tool.route, tool.name);
		const meta = getPluginRouteMeta(manifest.id, tool.route);
		assert.deepEqual(meta.methods, ["POST"]);
		assert.ok(!meta.public && meta.response !== "raw");
		assert.equal(tool.inputSchema.safeParse({ token: "unexpected" }).success, false);
	}
	const { dispatch, calls } = await setup(t);
	for (const user of [editor, { id: "author", role: 30 }]) assert.equal((await dispatch(apply, {}, user)).status, 403);
	assert.equal((await dispatch(list, {}, { id: "author", role: 30 })).status, 403);
	assert.equal(calls.length, 0);
	const response = await dispatch(list, {}, editor);
	assert.equal(response.status, 200);
	assert.equal((await response.json()).data.items[0].sku, "TEA");
});

test("all routes require a bound Editor or Administrator, never body authority", async t => {
	const { invoke, calls } = await setup(t);
	for (const { name } of tools) {
		for (const user of [null, { id: "", role: 50 }, { id: "user", role: 30 }, { id: "user", role: "50" }]) {
			assert.deepEqual(await invoke(name, { user: admin }, user), denied);
		}
	}
	assert.deepEqual(await invoke(apply, {}, editor), denied);
	assert.equal((await invoke(list, { poolId: "other" })).ok, false);
	assert.equal(calls.length, 0);
	assert.equal((await invoke(low, { threshold: "1e3" })).ok, false);
	assert.deepEqual(calls, ["connectionSession"]);
});

test("READ allowlists exact per-location availability; uncounted is separate, not zero or low", async t => {
	const { draft: { skuId, locationId }, f, calls, invoke, kv } = await setup(t);
	const second = await f.location("Shop");
	await f.port(locationId).reserve({ binding: f.binding(locationId), operationId: "hold", requirements: [
		{ skuId, quantity: "6.249999999999999999", unit: "kg", allowBackorders: false },
	] });
	const result = await invoke(show, { skuId }, admin);
	assert.deepEqual(result.uncounted.map(row => row.locationId), [second]);
	assert.equal(result.uncounted[0].balance, null);
	assert.deepEqual(result.items, [{ skuId, sku: "TEA", displayName: "TEA", locationId, location: "Warehouse", unit: "kg", balance: {
		version: "2", hasStockHistory: true, onHand: "10.25", reserved: "6.249999999999999999", outgoingTransferCommitted: "0",
		available: "4.000000000000000001", expected: "0", inTransit: "0",
	} }]);
	assert.equal((await invoke(low, { threshold: "4" })).items.length, 0);
	assert.deepEqual((await invoke(low, { threshold: "4.000000000000000001" })).items, result.items);
	assert.deepEqual((await invoke(list, { locationId })).uncounted, []);
	assert.ok(calls.every(call => call.startsWith("GET ") || call === "connectionSession"));
	assert.equal(kv.size, 0);
});

test("READ rejects mismatched identities, quantities and units rather than guessing", async t => {
	const { options, invoke } = await setup(t);
	for (const alter of [r => r.key.poolId = "other", r => r.balance.locationId = "other", r => r.balance.available.unit = "each", r => r.balance.available.value = "NaN"]) {
		options.alter = alter;
		assert.deepEqual(await invoke(low), { ok: false, error: "Inventory unavailable." });
	}
});

test("bridge ceiling applies before low-stock filtering and pagination across the SKU-location product", async t => {
	const { calls, add, invoke, f, draft } = await setup(t);
	for (let i = 0; i < 21; i++) await add(`Item ${i}`);
	for (const name of [list, low]) {
		calls.length = 0;
		const first = await invoke(name);
		assert.equal(first.nextOffset, 20);
		assert.equal(calls.length, 24);
		assert.ok(calls.length < 30);
		const next = await invoke(name, { offset: first.nextOffset });
		assert.equal(next.nextOffset, null);
		assert.equal(new Set([...first.uncounted, ...next.uncounted].map(row => row.skuId)).size, 21);
		if (name === low) assert.equal(first.items.length + next.items.length, 0);
	}
	for (let i = 0; i < 21; i++) await f.location(`Store ${i}`);
	calls.length = 0;
	assert.equal((await invoke(show, { skuId: draft.skuId })).nextOffset, 20);
	assert.equal(calls.length, 24);
});

test("SUGGEST uses GET only, preserves exact before/after and oversell, refuses opening or invalid counts", async t => {
	const { calls, invoke, draft, add, kv, balance } = await setup(t);
	const before = await balance();
	const result = await invoke(propose, { ...draft, delta: "-11.125" });
	assert.equal(result.approved, false);
	assert.equal(result.negativeAvailable, true);
	assert.equal(result.proposal.onHandBefore, "10.25");
	assert.equal(result.proposal.onHandAfter, "-0.875");
	assert.equal(result.proposal.availableAfter, "-0.875");
	assert.equal(result.proposal.version, "1");
	assert.doesNotMatch(JSON.stringify(result), /marker|confirmation/);
	for (const delta of [0, "-0.0", "1e2", "", "0"]) assert.equal((await invoke(propose, { ...draft, delta })).ok, false);
	assert.equal((await invoke(propose, { ...draft, skuId: await add("UNCOUNTED") })).ok, false);
	assert.ok(calls.every(call => call.startsWith("GET ") || call === "connectionSession"));
	assert.equal(kv.size, 0);
	assert.deepEqual(await balance(), before);
});

test("ADMIN verifies signature, actor, lifetime and every proposal field before disclosing expiry or contacting Inventory", async t => {
	const { calls, invoke, draft, settings } = await setup(t);
	const { proposal } = await invoke(propose, draft);
	const expired = await sign(proposal, Date.now() - 120_000);
	const valid = await sign(proposal);
	calls.length = 0;
	assert.deepEqual(await invoke(apply, expired, editor), denied);
	assert.deepEqual(await invoke(apply, expired, { ...admin, id: "other" }), denied);
	assert.equal((await invoke(apply, expired, admin)).error, "Approval expired; review and reapprove.");
	assert.deepEqual(await invoke(apply, { proposal, approval: { ...expired.approval, signature: valid.approval.signature } }, admin), denied);
	assert.deepEqual(await invoke(apply, await sign(proposal, Date.now() + 60_000), admin), denied);
	assert.deepEqual(await invoke(apply, await sign(proposal, Date.now(), Date.now() + 600_000), admin), denied);
	for (const field of Object.keys(proposal)) {
		assert.deepEqual(await invoke(apply, { ...valid, proposal: { ...proposal, [field]: proposal[field] + "1" } }, admin), denied);
	}
	settings.delete("mcpApprovalPublicKey");
	assert.deepEqual(await invoke(apply, valid, admin), denied);
	assert.deepEqual(await invoke(apply, expired, admin), denied);
	assert.ok(calls.every(call => call === "mcpApprovalPublicKey"));
});

test("ADMIN retries the same confirmation after a lost acknowledgement, with one durable receipt", async t => {
	const { calls, invoke, draft, sends, options, balance, kv } = await setup(t);
	const { proposal } = await invoke(propose, draft);
	const signed = await sign(proposal);
	assert.ok(tools.find(tool => tool.name === apply).inputSchema.safeParse(signed).success);
	options.drop = true;
	calls.length = 0;
	assert.match((await invoke(apply, signed, admin)).error, /same proposal and commandId/);
	assert.ok(calls.length < 30);
	options.drop = false;
	const result = await invoke(apply, await sign(proposal), admin);
	assert.ok(result.ok);
	assert.equal(result.commandId, proposal.commandId);
	assert.deepEqual(Object.keys(result.receipt).sort(), ["committedAt", "receiptId"]);
	assert.deepEqual(await invoke(apply, signed, admin), result);
	assert.equal(sends.length, 3);
	assert.deepEqual(sends[0], sends[1]);
	assert.deepEqual(sends[0], sends[2]);
	assert.equal(sends[0].command.expectedVersions[0].version, proposal.version);
	assert.doesNotMatch(JSON.stringify([...kv.values()]), /onHand|available|session-marker|Cycle count/);
	const changed = await sign({ ...proposal, delta: "12" });
	assert.equal((await invoke(apply, changed, admin)).code, "command_id_conflict");
	assert.equal((await balance()).balance.onHand.value, "8.125");
	assert.equal((await balance()).balance.version, "2");
});

test("ADMIN never rebases stale proposals, including a real ledger CAS race between preview and confirm", async t => {
	const { invoke, draft, f, options, sends, balance } = await setup(t);
	const move = () => f.move(draft.skuId, draft.locationId, "kg", "1", "Another count");
	const stale = await sign((await invoke(propose, draft)).proposal);
	await move();
	assert.equal((await invoke(apply, stale, admin)).code, "stale_version");
	assert.equal(sends.length, 0);
	const race = await sign((await invoke(propose, draft)).proposal);
	options.beforeConfirm = move;
	const rejected = await invoke(apply, race, admin);
	assert.equal(rejected.code, "stale_version");
	options.beforeConfirm = null;
	assert.deepEqual(await invoke(apply, race, admin), rejected);
	assert.deepEqual(sends[0], sends[1]);
	assert.equal((await balance()).balance.onHand.value, "12.25");
});

test("concurrent applies converge on the winning frozen confirmation and ledger receipt", async t => {
	const { draft, invoke, sends, balance } = await setup(t);
	const signed = await sign((await invoke(propose, draft)).proposal);
	const [a, b] = await Promise.all([invoke(apply, signed, admin), invoke(apply, signed, admin)]);
	assert.ok(a.ok && b.ok);
	assert.deepEqual(a, b);
	assert.deepEqual(sends[0], sends[1]);
	assert.equal((await balance()).balance.version, "2");
});
