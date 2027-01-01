import assert from "node:assert/strict";
import test from "node:test";
import { fixture, move, receipt, waitAt } from "../helpers/tracker.mjs";
import { exportPart, restorePart } from "../../src/standalone/backup.ts";

for (const missing of ["kv", "fences"]) test(`one durable marker rejects rollback even after losing root and ${missing}`, async () => {
	const f = fixture(), t = await f.setup();
	const backup = await exportPart(t, t.binding());
	const before = structuredClone(f.storage.roots.rows.get("current"));
	await t.freeze(t.binding());
	const ack = receipt(t.root);
	f.storage.roots.rows.clear();
	(missing === "kv" ? f.ctx.kv : f.storage.fences).rows.clear();
	const recovered = await f.open();
	await assert.rejects(restorePart(f.ctx, recovered, null, backup), /fenced/);
	await assert.rejects(recovered.delegate(null, { ...ack, bundleId: crypto.randomUUID() }), /fenced/);
	f.storage.roots.rows.set("current", before);
	await assert.rejects(f.open(), /fenced/);
	f.storage.roots.rows.clear();
	await recovered.delegate(null, ack);
	assert.equal((await f.open()).root.authorityMode, "delegated");
});

for (const after of ["roots", "fences"]) test(`freeze interrupted after ${after} repairs both mirrors before release`, async () => {
	const f = fixture(), t = await f.setup();
	f.hooks.after = name => { if (name === after) throw Error("interrupted"); };
	await assert.rejects(t.freeze(t.binding()), /interrupted/);
	delete f.hooks.after;
	const recovered = await f.open();
	assert.equal(recovered.root.authorityMode, "frozen");
	assert.deepEqual(await f.storage.fences.get("current"), await f.ctx.kv.get("state:inventory-fence"));
	assert.equal((await f.storage.fences.get("current")).bundleId, recovered.root.bundleId);
	await assert.rejects(move(recovered), /fenced/);
});

test("paused restore cannot overwrite a winning freeze", async () => {
	const f = fixture(), t = await f.setup();
	await move(t);
	const backup = await exportPart(t, t.binding());
	const resume = await waitAt(f, name => name === "roots", () => restorePart(f.ctx, t, t.binding(), backup));
	const admin = await f.open();
	await admin.freeze(admin.binding());
	await resume();
	const current = await f.open();
	assert.equal(current.root.authorityMode, "frozen");
	assert.deepEqual((await exportPart(current, current.binding())).facts, backup.facts);
});
