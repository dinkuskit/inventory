import assert from "node:assert/strict";
import test from "node:test";
import { change, checkStockDrafts, click, fixture, load, move, sku, submit, waitAt } from "../helpers/tracker.mjs";
import { exportPart } from "../../src/standalone/backup.ts";

test("paused balance writer loses to freeze at root CAS; export has no uncommitted effect", async () => {
	const f = fixture();
	const writer = await f.setup();
	await move(writer);
	const resume = await waitAt(f, (name, r) => name === "roots" && r.pendingMovement,
		() => move(writer, change("adjust", "-0.01")));
	const admin = await f.open();
	await admin.freeze(admin.binding());
	const frozen = await exportPart(admin, admin.binding());
	await resume();
	const current = await f.open();
	assert.deepEqual(await exportPart(current, current.binding()), frozen);
	assert.equal(frozen.facts.length, 1);
	assert.deepEqual(frozen.onHand, [["3.01"]]);
	assert.equal(current.root.epoch, 2);
	await assert.rejects(move(current), /fenced/);
});

for (const point of ["roots", "facts"]) test(`crash after ${point} CAS drains exactly once before another mutation`, async () => {
	const f = fixture();
	const t = await f.setup();
	const before = t.binding();
	const { key } = await t.preview(before, change("receive", "0.1"), "a");
	f.hooks.after = (name, value) => {
		if (name === point && (point !== "roots" || value.pendingMovement)) throw Error("crash");
	};
	await assert.rejects(t.confirm(before, key, "a"), /crash/);
	assert.ok(f.storage.roots.rows.get("current").value.pendingMovement);
	delete f.hooks.after;
	const recovered = await f.open();
	assert.equal(recovered.root.pendingMovement, null);
	assert.equal(recovered.root.onHand[0][0], "0.1");
	assert.equal(f.storage.facts.rows.size, 1);
	const replay = await recovered.confirm(before, key, "a");
	assert.equal(replay.commandId, key);
	await assert.rejects(recovered.confirm(before, key, "b"), /stale/);
	assert.equal(recovered.root.factCount, 1);
	await move(recovered, change("receive", "0.2"));
	assert.equal(recovered.root.onHand[0][0], "0.3");
	assert.equal(f.storage.facts.rows.size, 2);
	assert.deepEqual((await recovered.history(1, 2)).map(f => f.after), ["0.1", "0.3"]);
});

test("preview is exact, actor-bound and expires without touching balances", async t => {
	t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
	const admin = await fixture().setup();
	await move(admin, change("count", "9007199254740993.000000001"));
	const b = admin.binding();
	const p = await admin.preview(b, change("adjust", "-0.000000001"), "alice");
	assert.equal(p.change.after, "9007199254740993");
	await assert.rejects(admin.confirm(b, p.key, "bob"), /invalid_preview/);
	t.mock.timers.tick(300001);
	await assert.rejects(admin.confirm(b, p.key, "alice"), /invalid_preview/);
	assert.equal(admin.root.factCount, 1);
	for (const input of [change("adjust", "0"), change("receive", "-2"), change("count", "-1"),
		change("adjust", "1e2"), change("count", "0.0000000001"), { ...change(), note: "" }]) {
		await assert.rejects(admin.preview(b, input, "a"));
	}
});

test("refused previews retain the selected SKU and editable fields; only the corrected receipt commits", async () => {
	const f = fixture(), t = await f.setup();
	await t.saveSku(t.binding(), sku(2));
	await t.location(t.binding(), 2, "Shelf");
	const detail = await f.invoke(click(await f.invoke(load), "item", 1));
	const corrected = await checkStockDrafts(f.invoke, detail);
	assert.equal(f.ctx.kv.rows.size, 0, "no preview intent on refusal");
	const result = await f.invoke(click(await f.invoke(corrected), "confirm"));
	assert.match(JSON.stringify(result), /SKU-2 · Item 2 — Main: 0 kg · Shelf: 1.25 kg/);
	assert.equal((await f.open()).root.factCount, 1);
});

test("preview guidance covers missing inputs, invalid selections, precision and balance limits", async () => {
	const f = fixture(), t = await f.setup();
	await move(t, change("count", "999999999999999999"));
	const detail = await f.invoke(click(await f.invoke(load), "item"));
	const draft = { location: "1", kind: "receive", quantity: "1", note: "delivery" };
	for (const [edits, message] of [
		[{ note: undefined }, /reason/], [{ note: "x".repeat(101) }, /100 characters/],
		[{ quantity: undefined }, /decimal quantity/], [{ quantity: "1e2" }, /decimal quantity/],
		[{ quantity: "1.0000000001" }, /decimal quantity/], [{ quantity: "0" }, /greater than zero/],
		[{ kind: "count", quantity: "-1" }, /zero or more/], [{}, /18 whole digits/],
		[{ location: "1e0" }, /location/], [{ kind: "move" }, /operation/],
	]) {
		const input = submit(detail, "preview", { ...draft, ...edits });
		const result = await f.invoke(JSON.parse(JSON.stringify(input)));
		assert.match(result.blocks.find(b => b.type === "banner").description, message);
		assert.equal(submit(result, "preview", {}).block_id, input.block_id);
	}
	const badSku = submit(detail, "preview", draft);
	badSku.block_id = JSON.stringify({ ...JSON.parse(badSku.block_id), id: 2 });
	assert.match(JSON.stringify(await f.invoke(badSku)), /select an active SKU/);
});

test("a lost commit acknowledgement still directs the clerk to the log, not a new draft", async () => {
	const f = fixture();
	await f.setup();
	const detail = await f.invoke(click(await f.invoke(load), "item"));
	const preview = await f.invoke(submit(detail, "preview", { location: "1", kind: "receive", quantity: "1", note: "delivery" }));
	f.hooks.after = (name, value) => { if (name === "roots" && value.pendingMovement) throw Error("lost acknowledgement"); };
	const result = await f.invoke(click(preview, "confirm"));
	assert.match(JSON.stringify(result), /unknown_outcome.*movement log/);
	assert.ok(!result.blocks.some(b => b.type === "form"));
	assert.equal((await f.open()).root.factCount, 1);
});

test("log reads only the requested page, newest first", async () => {
	const f = fixture();
	const admin = await f.setup();
	for (let i = 0; i < 22; i++) await move(admin, change("receive", "0.5"));
	const first = await f.invoke(click(await f.invoke(load), "log"));
	assert.match(first.blocks[3].text, /^#22 /);
	assert.equal(first.blocks.filter(b => b.text?.startsWith("#")).length, 20);
	const second = await f.invoke(click(first, "log"));
	assert.match(second.blocks[3].text, /^#2 /);
	assert.match(second.blocks[4].text, /^#1 /);
});
