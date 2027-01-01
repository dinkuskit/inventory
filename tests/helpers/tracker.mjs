import assert from "node:assert/strict";
import { validateBlockResponse } from "@emdash-cms/blocks/server";
import plugin from "../../src/plugin.ts";
import { fresh, openTracker } from "../../src/standalone/tracker.ts";

export const site = "https://store.example.org";
export const sku = (id = 1) => ({ id, name: `Item ${id}`, code: `SKU-${id}`, unit: "kg", archived: false });
export const change = (kind = "count", quantity = "3.01") => ({ sku: 1, location: 1, kind, quantity, note: "stockroom count" });
export const receipt = ({ storeId, datasetId, epoch, bundleId }) => ({ storeId, datasetId, epoch, bundleId,
	generation: 5, delegatedAt: new Date().toISOString(), workbench: "/_emdash/admin/inventory/live" });
export function fixture() {
	let revision = 0;
	const hooks = {};
	const calls = [];
	function collection(name) {
		const rows = new Map();
		const record = op => { calls.push(`${name}/${op}`); };
		return {
			rows,
			async getVersioned(id) { record("getVersioned"); return structuredClone(rows.get(id) ?? null); },
			async get(id) { record("get"); return structuredClone(rows.get(id)?.value ?? null); },
			async getMany(ids) { record("getMany"); return new Map(ids.filter(k => rows.has(k)).map(k => [k, structuredClone(rows.get(k).value)])); },
			async compareAndSet(id, expected, value) {
				record("compareAndSet");
				if (["facts", "skus", "fences"].includes(name)) assert.equal(expected, null);
				await hooks.before?.(name, value);
				if ((rows.get(id)?.revision ?? null) !== expected) return { applied: false };
				const rev = String(++revision);
				rows.set(id, { value: structuredClone(value), revision: rev });
				await hooks.after?.(name, value);
				return { applied: true, revision: rev };
			},
		};
	}
	const storage = Object.fromEntries(["roots", "skus", "facts", "fences", "imports"].map(k => [k, collection(k)]));
	const ctx = { storage, site: { url: site }, kv: collection("kv"), get settings() { assert.fail("read obsolete settings"); } };
	const open = () => openTracker(ctx);
	async function start() { const t = await open(); await t.install(null, fresh(site)); return t; }
	async function setup() { const t = await start(); await t.saveSku(t.binding(), sku()); return t; }
	async function invoke(input, id = "admin") {
		calls.length = 0;
		const result = await plugin.routes.admin.handler({ input, user: { id } }, ctx);
		assert.ok(calls.length <= 24, calls.join(", "));
		return validate(result);
	}
	return { ctx, storage, open, start, setup, invoke, hooks, calls };
}
export async function move(t, input = change()) {
	const b = t.binding();
	const p = await t.preview(b, input, "admin");
	await t.confirm(b, p.key, "admin");
}
export function validate(result) {
	const v = validateBlockResponse(result, { pluginPagePaths: ["/inventory"] });
	assert.equal(v.valid, true, JSON.stringify(v.errors));
	return result;
}
export const load = { type: "page_load", page: "/inventory" };
export function click(page, action_id, index = 0) {
	const b = page.blocks.flatMap(b => b.elements ?? []).filter(b => b.action_id === action_id)[index];
	assert.ok(b, `Missing ${action_id} on ${JSON.stringify(page).slice(0, 700)}`);
	return { type: "block_action", action_id, value: b.value };
}
export function submit(page, action_id, values, index = 0) {
	const form = page.blocks.filter(b => b.submit?.action_id === action_id)[index];
	assert.ok(form, `Missing ${action_id} on ${JSON.stringify(page).slice(0, 700)}`);
	return { type: "form_submit", action_id, block_id: form.block_id, values };
}
export const code = page => JSON.parse(page.blocks.find(b => b.type === "code").code);
export async function waitAt(f, condition, run) {
	const paused = Promise.withResolvers(), resume = Promise.withResolvers();
	f.hooks.before = async (name, value) => {
		if (condition(name, value)) { delete f.hooks.before; paused.resolve(); await resume.promise; }
	};
	const outcome = run();
	await Promise.race([paused.promise, outcome.then(() => assert.fail("did not pause"))]);
	return async () => { resume.resolve(); await assert.rejects(outcome, /stale/); };
}
