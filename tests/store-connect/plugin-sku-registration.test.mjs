import assert from "node:assert/strict";
import test from "node:test";
import { change, click, fixture, load, move, sku, submit, waitAt } from "../helpers/tracker.mjs";
import { exportPart } from "../../src/standalone/backup.ts";

test("paused SKU writer has staged immutable metadata but cannot publish it after freeze", async () => {
	const f = fixture();
	const writer = await f.setup();
	await move(writer);
	const resume = await waitAt(f, name => name === "roots", () => writer.saveSku(writer.binding(), { ...sku(), name: "late" }));
	assert.equal(f.storage.skus.rows.size, 2);
	const admin = await f.open();
	await admin.freeze(admin.binding());
	const snapshot = await exportPart(admin, admin.binding());
	await resume();
	const reloaded = await f.open();
	assert.deepEqual(await exportPart(reloaded, reloaded.binding()), snapshot);
	assert.deepEqual(snapshot.skus, [sku()]);
	assert.deepEqual(snapshot.onHand, [["3.01"]]);
	assert.equal(snapshot.facts.length, 1);
});

test("create, rename, archive and filter in Block Kit; immutable unit and unique SKU even after archive", async () => {
	const f = fixture();
	const start = await f.invoke(click(await f.invoke(load), "start"));
	const add = await f.invoke(click(start, "new"));
	const initial = await f.invoke(submit(add, "create", { code: "SKU-1", name: "First", unit: "kg" }));
	const item = await f.invoke(click(initial, "item"));
	const renamed = await f.invoke(submit(item, "rename", { code: "TEA", name: "Green Tea" }));
	const filtered = await f.invoke(submit(renamed, "filter", { search: "green", low: "0.01" }));
	assert.match(JSON.stringify(filtered), /Green Tea/);
	const admin = await f.open();
	await assert.rejects(admin.saveSku(admin.binding(), { ...sku(), unit: "g" }));
	const archived = await f.invoke(click(await f.invoke(click(renamed, "item")), "archive"));
	assert.doesNotMatch(JSON.stringify(archived), /Green Tea/);
	assert.match(JSON.stringify(await f.invoke(click(archived, "list", 2))), /Green Tea/);
	const t = await f.open();
	await assert.rejects(t.saveSku(t.binding(), { ...sku(2), code: "tea" }), /duplicate_sku/);
	await assert.rejects(move(t, change()));
	assert.equal(f.storage.skus.rows.size, 3);
});

test("nonempty SKU cannot be hidden", async () => {
	const t = await fixture().setup();
	await move(t);
	await assert.rejects(t.saveSku(t.binding(), { ...sku(), archived: true }), /stock_remaining/);
});
