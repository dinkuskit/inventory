import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { change, click, code, fixture, load, move, sku, submit } from "../helpers/tracker.mjs";
import { exportPart, restorePart } from "../../src/standalone/backup.ts";

function resign({ checksum, ...data }) { return { ...data, checksum: createHash("sha256").update(JSON.stringify(data)).digest("hex") }; }
test("standalone backup validates schema, checksum, fact replay and store; restore is conditional", async () => {
	const f = fixture(), t = await f.setup();
	await move(t, change("count", "0.3"));
	const b = t.binding();
	const data = await exportPart(t, b);
	assert.doesNotMatch(JSON.stringify(data), /token|session|credential|secret|preview|settings/i);
	assert.equal(resign(data).checksum, data.checksum);
	for (const invalid of [{ ...data, checksum: "corrupt" }, { ...data, password: "unexpected" },
		resign({ ...data, storeId: "https://other.invalid" }), resign({ ...data, onHand: [["7"]] }),
		resign({ ...data, kind: "handoff" }), resign({ ...data, skus: [{ ...sku(), unit: "invalid" }] }),
		resign({ ...data, facts: [{ ...data.facts[0], epoch: 2 }] }), resign({ ...data, locations: [] })]) {
		await assert.rejects(restorePart(f.ctx, t, b, invalid));
		assert.deepEqual(t.binding(), b);
	}
	await restorePart(f.ctx, t, b, data);
	assert.equal(t.root.epoch, 2);
	assert.deepEqual(t.root.onHand, [["0.3"]]);
	await assert.rejects(restorePart(f.ctx, t, t.binding(), data), /stale/);
	await move(t, change("adjust", "-0.2"));
	assert.deepEqual(t.root.onHand, [["0.1"]]);
	assert.deepEqual((await t.history(1, 2)).map(f => f.epoch), [1, 2]);
});

test("multi-part restore into empty installation: parts remain invisible until final CAS, ≤24 calls each", async () => {
	const f = fixture(), t = await f.setup();
	for (let i = 2; i <= 15; i++) await t.saveSku(t.binding(), sku(i));
	for (let i = 1; i <= 25; i++) await move(t, { ...change("receive", "0.3"), sku: i % 2 ? 1 : 14 });
	const parts = [];
	let p = await f.invoke(click(await f.invoke(click(await f.invoke(load), "backup")), "export"));
	while (true) {
		const data = code(p);
		parts.push(data);
		if (data.part === data.parts) break;
		p = await f.invoke(click(p, "export"));
	}
	assert.equal(parts.length, 4);
	const dest = fixture();
	let form = await dest.invoke(load);
	for (const data of parts) {
		assert.equal((await dest.open()).root, undefined);
		form = await dest.invoke(submit(form, "restore", { json: JSON.stringify(data) }));
	}
	const recovered = await dest.open();
	assert.deepEqual(recovered.root.onHand, t.root.onHand);
	assert.deepEqual(await recovered.catalog(), await t.catalog());
	assert.deepEqual(await recovered.history(1, 25), await t.history(1, 25));
});

test("delayed command and restore chunk for dataset A cannot cross a reset to B with epoch 1 and SKU 1", async () => {
	const a = fixture(), old = await a.setup();
	for (let i = 2; i <= 13; i++) await old.saveSku(old.binding(), sku(i));
	const b = old.binding();
	const intent = await old.preview(b, change(), "admin");
	const first = await exportPart(old, b);
	const second = await exportPart(old, b, 2, first.bundleId);
	assert.equal(await restorePart(a.ctx, old, b, first), 2);
	const dest = fixture();
	dest.ctx.storage.imports = a.ctx.storage.imports;
	const fresh = await dest.setup();
	assert.equal(fresh.root.epoch, old.root.epoch);
	assert.notEqual(fresh.root.datasetId, old.root.datasetId);
	const reusedRevision = { ...b, revision: fresh.binding().revision };
	await assert.rejects(fresh.confirm(reusedRevision, intent.key, "admin"), /stale/);
	await assert.rejects(restorePart(dest.ctx, fresh, fresh.binding(), second), /stale/);
	await assert.rejects(fresh.saveSku(reusedRevision, { ...sku(), name: "old" }), /stale/);
	assert.equal(fresh.root.factCount, 0);
	assert.deepEqual(await fresh.catalog(), [sku()]);
});
