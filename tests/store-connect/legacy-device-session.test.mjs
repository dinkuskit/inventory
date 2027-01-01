import test from "node:test";
import assert from "node:assert/strict";
import { fixture, load, click, move, receipt, submit } from "../helpers/tracker.mjs";

test("first run is explicit, ignores obsolete settings and never implicitly creates a dataset", async () => {
	const f = fixture();
	const p = await f.invoke(load);
	assert.match(JSON.stringify(p), /Start standalone inventory/);
	assert.match(JSON.stringify(p), /Host delegation receipt/);
	assert.match(JSON.stringify(p), /Validate and restore/);
	assert.equal(f.storage.roots.rows.size, 0);
	assert.deepEqual(f.calls, ["roots/getVersioned", "fences/get", "kv/get"]);
	await f.invoke(click(p, "start"));
	const r = (await f.open()).root;
	assert.deepEqual(r.locations, ["Main"]);
	const reinstalled = fixture();
	await reinstalled.invoke(click(await reinstalled.invoke(load), "start"));
	assert.notEqual((await reinstalled.open()).root.datasetId, r.datasetId);
});

test("Host receipt only reduces authority and never provides an external navigation origin", async () => {
	const f = fixture(), t = await f.setup();
	await move(t);
	await t.freeze(t.binding());
	const ack = receipt(t.root);
	for (const workbench of ["https://attacker.invalid", "//evil.invalid", "/_emdash/admin/../redirect", "/_emdash/admin/%2e%2e",
		"/_emdash/admin/\\evil", "/_emdash/admin/live?next=https://evil.invalid", "/_emdash/admin/live#fragment", "/_emdash/admin//evil"]) {
		await assert.rejects(t.delegate(t.binding(), { ...ack, workbench }));
	}
	for (const key of ["storeId", "datasetId", "bundleId", "epoch"]) {
		await assert.rejects(t.delegate(t.binding(), { ...ack, [key]: key === "epoch" ? 42 : crypto.randomUUID() }));
	}
	await t.delegate(t.binding(), ack);
	await assert.rejects(t.delegate(t.binding(), ack));
	await assert.rejects(move(t), /fenced/);
	const p = await f.invoke(load);
	assert.match(JSON.stringify(p), /Active generation 5/);
	assert.ok(JSON.stringify(p).includes(ack.delegatedAt));
	assert.doesNotMatch(JSON.stringify(p), /SKU-1|3\.01|Main/);
	assert.ok(!f.calls.includes("skus/getMany"));
	const wiped = fixture();
	const q = await wiped.invoke(submit(await wiped.invoke(load), "delegate", { json: JSON.stringify(ack) }));
	assert.match(JSON.stringify(q), /Read-only/);
	assert.equal((await wiped.open()).root.authorityMode, "delegated");
});
