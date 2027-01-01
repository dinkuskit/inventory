import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { channel } from "node:diagnostics_channel";
import { signer } from "../helpers/inventory-approval.mjs";
import { fresh, skuKey, withinCapacity } from "../../src/standalone/tracker.ts";
import { readFileSync } from "node:fs";
import { checkStockDrafts, click, code, load, receipt, site, submit, validate } from "../helpers/tracker.mjs";

async function sandbox(t, installed = false) {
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
	assert.deepEqual(manifest.routes.filter(r => r.name === "admin"), [{ name: "admin", permission: "plugins:manage" }]);
	assert.equal(manifest.routes.length, 6);
	assert.ok(manifest.routes.every(r => !r.public));
	assert.deepEqual(manifest.capabilities, []);
	assert.deepEqual(manifest.allowedHosts, []);
	assert.ok(Buffer.byteLength(backend) < 122880);
	assert.doesNotMatch(backend + JSON.stringify(manifest), /dinkuskit\.com|network:request|connectionSession|@cloudflare\/kumo|react/i);
	let runner, networkCalls = 0;
	const registry = { registry: "https://registry.invalid", storage: { entrypoint: "local-bundle", config: {} } };
	// EmDash caches even in-memory databases by adapter entrypoint across runtime shutdowns.
	const database = sqlite({ url: ":memory:" });
	database.entrypoint += installed ? "#upgrade" : "#clean";
	const runtime = await EmDashRuntime.create({ config: { database, ...(installed ? registry : {}) }, plugins: [], createDialect,
		createStorage: () => ({ async download(key) {
			const prefix = `registry/${manifest.id}/${manifest.version}/`;
			if (key !== prefix + "manifest.json" && key !== prefix + "backend.js") throw Error("No such bundle file");
			return { body: new Response(await artifact(key.slice(prefix.length))).body };
		} }), sandboxEnabled: true, siteInfo: { name: "Test store", url: site, locale: "en" },
		sandboxedPluginEntries: installed ? [] : [{ ...manifest, options: {}, code: backend, adminPages: manifest.admin.pages, settingsSchema: manifest.admin.settingsSchema }],
		createSandboxRunner: opts => (runner = new WorkerdSandboxRunner({ ...opts,
			httpFetch: async () => { networkCalls++; throw Error("Unexpected network request"); },
		})) });
	t.after(async () => { await runtime.shutdown(); await runner.terminateAll(); await runtime.db.destroy(); });
	assert.ok(runner.isAvailable());
	async function dispatch(input, role = 50, path = "admin") {
		return dispatchPluginApiRequest({ runtime, pluginId: manifest.id, path,
			user: { id: "admin", email: "fixture@example.invalid", name: "Fixture", role, createdAt: new Date().toISOString() },
			request: new Request(`${site}/_emdash/api/plugins/${manifest.id}/${path}`, { method: "POST",
				headers: { "Content-Type": "application/json", "X-EmDash-Request": "1" }, body: JSON.stringify(input) }) });
	}
	const bridge = channel("http.server.request.start");
	const calls = [], operations = [], kvKeys = [];
	function count({ request }) {
		const url = request.url;
		if (/\/(storage|kv|settings)\//.test(url)) calls.push(url);
		operations.push(url);
		if (url.includes("/kv/")) {
			let body = "";
			request.on("data", chunk => { body += chunk; });
			request.on("end", () => kvKeys.push(JSON.parse(body).key));
		}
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
	return { runtime, manifest, dispatch, send, calls, operations, kvKeys, networkCalls: () => networkCalls };
}

test("installed v0.1.1 → standalone Registry: encrypted session and hosted intents stay untouched in workerd", async t => {
	const { runtime, manifest, send, operations, kvKeys, networkCalls } = await sandbox(t, true);
	const { OptionsRepository, createSettingsAccess, createKVAccess } = await import("emdash/internal/plugins/host");
	const db = runtime.db;
	const id = "dinkus-inventory";
	assert.equal(manifest.id, id);
	assert.ok(manifest.admin.pages.some(p => p.path === load.page));
	await db.insertInto("_plugin_state").values({ plugin_id: id, version: "0.1.1", status: "active", source: "registry",
		registry_slug: id, registry_publisher_did: "did:plc:ekk4pjmkh3k3ql2kfoex3qt4" }).execute();
	// Use v0.1.1's secret declaration and write through EmDash itself, not a plaintext SQL fixture.
	const options = new OptionsRepository(db);
	const settings = createSettingsAccess(options, id, {
		connectionSession: { type: "secret", label: "Inventory session (managed automatically)" },
	}, [{ kid: "1234abcd", key: crypto.getRandomValues(new Uint8Array(32)) }]);
	const session = JSON.stringify({ phase: "token", protocolVersion: 2, token: "synthetic-legacy-session",
		siteId: "legacy-store", expiresAt: Date.now() + 3600000 });
	await settings.set("connectionSession", session);
	const kv = createKVAccess(options, id, settings);
	const command = () => ({ initiatingAdminId: "admin", commandId: crypto.randomUUID() });
	const intents = {
		"state:connection-intent": { type: "create", requestId: crypto.randomUUID(), locationName: "Legacy depot" },
		"state:stock-adjustment-intent": { ...command(), status: "committed", receipt: { receiptId: crypto.randomUUID(), committedAt: new Date().toISOString() } },
		"state:opening-balance-intent": { ...command(), status: "rejected", code: "history_exists" },
		"state:sku-registration-intent": { ...command(), status: "pending", sku: "LEGACY", displayNameIfNew: "Legacy item", unit: "kg" },
		"state:location-move-intent": { ...command(), status: "rejected", code: "insufficient_stock" },
	};
	for (const [key, value] of Object.entries(intents)) await kv.set(key, value);
	const names = ["settings:connectionSession", ...Object.keys(intents)].map(key => `plugin:${id}:${key}`);
	const snapshot = () => db.selectFrom("options").selectAll().where("name", "in", names).orderBy("name").execute();
	const before = await snapshot();
	assert.equal(before.length, 6);
	assert.equal(JSON.parse(before.find(row => row.name === names[0]).value).$emdash, "plugin-setting");
	assert.doesNotMatch(JSON.stringify(before), /synthetic-legacy-session/);
	assert.equal(await settings.get("connectionSession"), session);

	// Load the extracted candidate via the installed Registry path, not a configured plugin entry.
	// The changeset bumps the version at release; this proves data compatibility, not update discovery.
	await db.updateTable("_plugin_state").set({ version: manifest.version }).where("plugin_id", "=", id).execute();
	await options.set("emdash:plugins:generation", 1);
	await runtime.syncRegistryPlugins();
	const first = await send(load);
	assert.ok(!first.blocks.some(b => b.type === "banner"));
	let p = await send(click(first, "start"));
	p = await send(submit(await send(click(p, "new")), "create", { code: "TEA", name: "Tea", unit: "kg" }));
	p = await send(submit(await send(click(p, "locations")), "location", { name: "Shelf" }, 1));
	const corrected = await checkStockDrafts(send, await send(click(p, "item")));
	p = await send(click(await send(corrected), "confirm"));
	assert.match(JSON.stringify(p), /Shelf: 1.25 kg/);
	const adjust = submit(await send(click(p, "item")), "preview", { location: "2", kind: "adjust", quantity: "-0.25", note: "Damaged" });
	p = await send(click(await send(adjust), "confirm"));
	const backup = code(await send(click(await send(click(p, "backup")), "export")));
	assert.equal(backup.kind, "backup");
	assert.deepEqual(backup.skus.map(s => s.code), ["TEA"]);
	assert.deepEqual(backup.facts.map(f => [f.kind, f.after]), [["receive", "1.25"], ["adjust", "1"]]);
	assert.doesNotMatch(JSON.stringify(backup), /connectionSession|legacy|intent/i);
	assert.deepEqual(await snapshot(), before, "including ciphertext and revisions");
	assert.equal(networkCalls(), 0);
	for (const op of operations) assert.match(op, /^\/(storage|kv)\//, "no settings or HTTP bridge access");
	assert.equal(kvKeys.length, operations.filter(op => op.startsWith("/kv/")).length);
	assert.ok(kvKeys.includes("state:inventory-fence"));
	assert.ok(kvKeys.some(key => key.startsWith("state:preview:")));
	for (const key of kvKeys) assert.match(key, /^state:(inventory-fence$|preview:)/, "no legacy keys, aliases or list calls");
});

test("Registry backend runs offline under the pinned EmDash dispatcher, SQLite storage and workerd", async t => {
	const { runtime, manifest, dispatch, send, calls, networkCalls } = await sandbox(t);
	const tools = await runtime.getPluginMcpTools(manifest.id);
	const names = ["inventory_stock_list", "inventory_sku_show", "inventory_low_stock", "inventory_propose_adjustment", "inventory_apply_adjustment"];
	assert.deepEqual(tools.map(tool => tool.mcpName), names.map(name => `dinkus-inventory__${name}`));
	const [list, show, low, propose, apply] = names;
	for (const tool of tools) {
		assert.equal(tool.route, tool.name);
		assert.equal(tool.destructive, tool.name === apply);
		assert.equal(tool.permission, tool.name === apply ? "plugins:manage" : "plugins:read");
		assert.equal(tool.inputSchema.safeParse({ token: "unexpected" }).success, false);
	}
	assert.equal((await dispatch({}, 40, apply)).status, 403);
	assert.equal((await dispatch({}, 30, list)).status, 403);
	async function invoke(name, args, budget) {
		const input = tools.find(tool => tool.name === name).inputSchema.parse(args);
		calls.length = 0;
		const response = await dispatch(input, name === apply ? 50 : 40, name);
		const result = await response.json();
		assert.equal(response.status, 200, JSON.stringify(result));
		assert.equal(calls.length, budget, calls.join(", "));
		assert.ok(calls.length <= 24);
		assert.equal(networkCalls(), 0);
		return result.data;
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
	assert.equal((await invoke(list, {}, 4)).nextOffset, 20);
	assert.equal((await invoke(show, { skuId: 4000 }, 4)).items.length, 3);
	assert.deepEqual((await invoke(low, {}, 4)).items, []);
	const { publicKey, sign } = await signer();
	const { OptionsRepository, createSettingsAccess } = await import("emdash/internal/plugins/host");
	const settings = createSettingsAccess(new OptionsRepository(runtime.db), manifest.id, manifest.admin.settingsSchema);
	const correction = { skuId: 4000, locationId: 3, delta: "-100", note: "Count" };
	const refused = await dispatch({ ...correction, delta: "-101" }, 40, propose);
	assert.equal(refused.status, 400);
	assert.match((await refused.json()).error.message, /Stock cannot go below zero/);
	const { proposal } = await invoke(propose, correction, 4);
	const input = await sign(proposal);
	assert.equal((await invoke(apply, input, 1)).error, "Not authorized");
	await settings.set("mcpApprovalPublicKey", publicKey);
	const committed = await invoke(apply, input, 8);
	assert.equal(committed.receipt.after, "0.125");
	assert.deepEqual(await invoke(apply, input, 5), committed);
	assert.equal((await invoke(low, {}, 4)).items[0].skuId, 4000);
	// A valid near-full snapshot fits, but publishing its pending fact would
	// consume the handoff reserve. The signed command must stop before CAS.
	// Widen selected decimal strings by ten bytes each, leaving < 10 bytes.
	const room = 256 * 1024 - 2048 - Buffer.byteLength(JSON.stringify(full));
	full.onHand[0].fill("1000000000000.125", 0, Math.floor(room / 10));
	withinCapacity(full);
	await runtime.db.updateTable("_plugin_storage").set({ data: JSON.stringify(full) })
		.where("plugin_id", "=", manifest.id).where("collection", "=", "roots").execute();
	const signed = await sign((await invoke(propose, correction, 4)).proposal);
	calls.length = 0;
	const capacity = await dispatch(signed, 50, apply);
	assert.equal(capacity.status, 400);
	const { error } = await capacity.json();
	assert.match(error.message, /Standalone capacity reached/);
	assert.doesNotMatch(error.message, /unknown|retry/i);
	assert.equal(calls.length, 5);
	assert.ok(!calls.some(url => url.includes("compareAndSet")));
	assert.equal(networkCalls(), 0);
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
