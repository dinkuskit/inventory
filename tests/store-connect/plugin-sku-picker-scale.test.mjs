import assert from "node:assert/strict";
import test from "node:test";
import { fixture, sku, click, load, submit } from "../helpers/tracker.mjs";
import { fresh, skuKey, withinCapacity } from "../../src/standalone/tracker.ts";

test("4,000 indexed SKUs × 3 locations: one catalog bridge read, bounded pages and exact low stock", async () => {
	const f = fixture();
	const t = await f.open();
	const root = fresh(t.storeId);
	root.locations = ["A", "B", "C"];
	root.onHand = root.locations.map(() => Array(4000).fill("123.456"));
	root.onHand[2][3999] = "0.001";
	for (let i = 1; i <= 4000; i++) {
		const ref = `1.${String(i).padStart(20, "0")}`;
		root.skuRefs.push(ref);
		await f.storage.skus.compareAndSet(skuKey(root, i, ref), null, { ...sku(i), name: "茶".repeat(100) });
	}
	await t.install(null, root);
	assert.ok(Buffer.byteLength(JSON.stringify(root)) < 256 * 1024);
	const p = await f.invoke(load);
	assert.equal(f.calls.filter(c => c === "skus/getMany").length, 1);
	assert.match(JSON.stringify(p), /4000 SKUs/);
	assert.match(JSON.stringify(await f.invoke(click(p, "list", 3))), /Page 2/);
	const low = await f.invoke(submit(p, "filter", { low: "0.001", search: "sku" }));
	assert.match(JSON.stringify(low), /SKU-4000/);
	assert.doesNotMatch(JSON.stringify(low), /SKU-3999/);
	await assert.rejects(t.saveSku(t.binding(), sku(4001)), /capacity/);
});

test("UTF-8 operational guard raises typed capacity before invoking roots CAS", async () => {
	const f = fixture();
	const t = await f.open();
	const r = fresh(t.storeId);
	r.skuRefs = Array(4000).fill("1.12345678901234567890");
	r.locations = ["A", "B", "C"];
	r.onHand = r.locations.map(() => Array(4000).fill("999999999999999999.123456789"));
	await assert.rejects(t.install(null, r), { code: "capacity" });
	assert.ok(!f.calls.includes("roots/compareAndSet"));
	const wide = fresh(t.storeId);
	wide.locations = ["茶".repeat(90000)];
	assert.throws(() => withinCapacity(wide), { code: "capacity" });
});
