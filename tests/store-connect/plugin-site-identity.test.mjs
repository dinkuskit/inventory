import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { channel } from "node:diagnostics_channel";
import { fresh, skuKey } from "../../src/standalone/tracker.ts";
import { readFileSync } from "node:fs";
import { click, code, load, receipt, site, submit, validate } from "../helpers/tracker.mjs";

test("Registry backend runs offline under the pinned EmDash dispatcher, SQLite storage and workerd", async t => {
	// Supply Astro's virtual environment, not a mock plugin API or storage bridge.
	const hooks = registerHooks({
		resolve(specifier, context, next) {
			if (specifier === "virtual:emdash/config") return { url: "data:text/javascript,export default {}", shortCircuit: true };
			if (specifier === "virtual:emdash/build") return { url: "data:text/javascript,export const buildTime=0, devServer=false", shortCircuit: true };
			return next(specifier, context);
		},
		load(url, context, next) {
			if (url.startsWith("file:") && url.includes("/node_modules/emdash/dist/") && url.endsWith(".mjs")) {
				const source = readFileSync(new URL(url), "utf8").replaceAll("import.meta.env", "({DEV:false,PROD:true,SSR:true,BASE_URL:'/'})");
				return { format: "module", source, shortCircuit: true };
			}
			return next(url, context);
		},
	});
	t.after(() => hooks.deregister());
	const { EmDashRuntime, dispatchPluginApiRequest } = await import("emdash/internal/plugin-test-runtime");
	const { sqlite } = await import("emdash/db");
	const { createDialect } = await import("emdash/db/sqlite");
	const { WorkerdSandboxRunner } = await import("@emdash-cms/sandbox-workerd");
	const artifact = path => readFile(new URL(`../../.tmp/registry-bundle/extracted/${path}`, import.meta.url), "utf8");
	const manifest = JSON.parse(await artifact("manifest.json"));
	const backend = await artifact("backend.js");
	assert.deepEqual(manifest.routes, [{ name: "admin", permission: "plugins:manage" }]);
	assert.deepEqual(manifest.capabilities, []);
	assert.deepEqual(manifest.allowedHosts, []);
	assert.ok(Buffer.byteLength(backend) < 122880);
	assert.doesNotMatch(backend + JSON.stringify(manifest), /dinkuskit\.com|network:request|connectionSession|@cloudflare\/kumo|react/i);
	let runner;
	const runtime = await EmDashRuntime.create({ config: { database: sqlite({ url: ":memory:" }) }, plugins: [], createDialect,
		createStorage: null, sandboxEnabled: true, siteInfo: { name: "Test store", url: site, locale: "en" },
		sandboxedPluginEntries: [{ ...manifest, options: {}, code: backend, adminPages: manifest.admin.pages }],
		createSandboxRunner: opts => (runner = new WorkerdSandboxRunner(opts)) });
	t.after(async () => { await runtime.shutdown(); await runner.terminateAll(); await runtime.db.destroy(); });
	assert.ok(runner.isAvailable());
	async function dispatch(input, role = 50) {
		return dispatchPluginApiRequest({ runtime, pluginId: manifest.id, path: "admin",
			user: { id: "admin", email: "fixture@example.invalid", name: "Fixture", role, createdAt: new Date().toISOString() },
			request: new Request(`${site}/_emdash/api/plugins/${manifest.id}/admin`, { method: "POST",
				headers: { "Content-Type": "application/json", "X-EmDash-Request": "1" }, body: JSON.stringify(input) }) });
	}
	const bridge = channel("http.server.request.start");
	const calls = [];
	function count({ request }) {
		if (/\/(storage|kv)\//.test(request.url)) calls.push(request.url);
	}
	bridge.subscribe(count);
	t.after(() => bridge.unsubscribe(count));
	async function send(input) {
		calls.length = 0;
		const response = await dispatch(input);
		const body = await response.json();
		assert.equal(response.status, 200, JSON.stringify(body));
		assert.ok(calls.length >= 3 && calls.length <= 24, `Bridge calls: ${calls.length}`);
		return validate(body.data ?? body);
	}
	assert.equal((await dispatch(load, 10)).status, 403);
	// Seed a synthetic full catalog in the disposable host, then read through
	// the unchanged backend, including the actual getMany bridge and SQL batches.
	const full = fresh(site);
	full.locations = ["Shelf", "Shop", "Depot"];
	full.onHand = full.locations.map(() => Array(4000).fill("100.125"));
	const rows = Array.from({ length: 4000 }, (_, i) => {
		const ref = `1.${String(i).padStart(20, "0")}`;
		full.skuRefs.push(ref);
		return { plugin_id: manifest.id, collection: "skus", id: skuKey(full, i + 1, ref),
			data: JSON.stringify({ id: i + 1, name: `Item ${i}`, code: `SKU-${i}`, unit: "kg", archived: false }) };
	});
	rows.push({ plugin_id: manifest.id, collection: "roots", id: "current", data: JSON.stringify(full) });
	for (let i = 0; i < rows.length; i += 200) await runtime.db.insertInto("_plugin_storage").values(rows.slice(i, i + 200)).execute();
	const scale = await send(load);
	assert.match(JSON.stringify(scale), /4000 SKUs/);
	assert.equal(calls.filter(url => url.endsWith("storage/getMany")).length, 1);
	await runtime.db.deleteFrom("_plugin_storage").where("plugin_id", "=", manifest.id).execute();
	let p = await send(click(await send(load), "start"));
	p = await send(submit(await send(click(p, "new")), "create", { name: "Tea", code: "TEA", unit: "kg" }));
	p = await send(submit(await send(click(p, "locations")), "location", { name: "Shelf" }, 1));
	for (const [kind, quantity, expected] of [["count", "1.2", "1.2"], ["receive", "0.1", "1.3"], ["adjust", "-0.5", "0.8"]]) {
		const detail = await send(click(p, "item"));
		const preview = await send(submit(detail, "preview", { location: "2", kind, quantity, note: "Physical count" }));
		const confirm = click(preview, "confirm");
		p = await send(confirm);
		assert.ok(JSON.stringify(p).includes(`Shelf: ${expected} kg`), JSON.stringify(p));
		assert.deepEqual(await send(confirm), p, "retry reads the committed fact without repeating the effect");
	}
	assert.match(JSON.stringify(await send(click(p, "log"))), /3 entries/);
	assert.match(JSON.stringify(await send(submit(p, "filter", { search: "tea", low: "1" }))), /Low stock ≤ 1/);
	const backup = await send(click(p, "backup"));
	const data = code(await send(click(backup, "export")));
	assert.equal(data.storeId, site);
	assert.equal(data.facts.length, 3);
	// Reproduce an interrupted drain in the real host: the immutable fact
	// already exists, but its pending descriptor has not yet been cleared.
	const rootRow = await runtime.db.selectFrom("_plugin_storage").select("data").where("collection", "=", "roots").executeTakeFirstOrThrow();
	const pending = { ...JSON.parse(rootRow.data), pendingMovement: data.facts.at(-1) };
	await runtime.db.updateTable("_plugin_storage").set({ data: JSON.stringify(pending) }).where("collection", "=", "roots").execute();
	p = await send(load);
	assert.match(JSON.stringify(p), /Shelf: 0.8 kg/);
	assert.equal(calls.filter(url => url.endsWith("storage/compareAndSet")).length, 2);
	const current = await send(click(p, "backup"));
	const recovered = code(await send(click(current, "export")));
	assert.deepEqual(recovered.facts, data.facts);
	assert.match(JSON.stringify(await send(submit(current, "restore", { json: JSON.stringify(data) }))), /stale/);
	p = await send(submit(current, "restore", { json: JSON.stringify(recovered) }));
	assert.match(JSON.stringify(p), /Shelf: 0.8 kg/);
	const old = click(p, "item");
	const bundle = code(await send(click(await send(click(p, "backup")), "freeze")));
	assert.equal(bundle.epoch, 3);
	assert.equal(bundle.kind, "handoff");
	assert.deepEqual(bundle.facts, data.facts);
	const frozen = await send(load);
	assert.match(JSON.stringify(await send(submit(current, "restore", { json: JSON.stringify(recovered) }))), /stale|fenced/);
	const ack = receipt(bundle);
	const unsafe = { ...ack, workbench: "https://elsewhere.invalid/admin" };
	assert.match(JSON.stringify(await send(submit(frozen, "delegate", { json: JSON.stringify(unsafe) }))), /invalid_input/);
	p = await send(submit(frozen, "delegate", { json: JSON.stringify(ack) }));
	assert.match(JSON.stringify(p), /Read-only/);
	assert.equal(p.blocks.at(-1).elements[0].target.url, site + ack.workbench);
	assert.doesNotMatch(JSON.stringify(await send(old)), /Shelf|TEA|0\.8 kg/);
});
