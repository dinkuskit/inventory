import assert from "node:assert/strict";
import test from "node:test";
import { fixture, change, move, click, load } from "../helpers/tracker.mjs";

test("standalone names at most three locations and changes only the selected balance; no in-transit moves", async () => {
	const f = fixture();
	const t = await f.setup();
	await t.location(t.binding(), 1, "Shop");
	await t.location(t.binding(), 2, "Warehouse");
	await t.location(t.binding(), 3, "Shelf");
	await assert.rejects(t.location(t.binding(), 4, "Too many"), /invalid_location/);
	await assert.rejects(t.location(t.binding(), 2, "shop"), /invalid_location/);
	await move(t, { ...change("receive", "1.001"), location: 2 });
	assert.deepEqual(t.root.onHand, [[], ["1.001"], []]);
	const p = await f.invoke(load);
	assert.match(JSON.stringify(p), /Shop: 0 kg · Warehouse: 1.001 kg · Shelf: 0 kg/);
	const locations = await f.invoke(click(p, "locations"));
	assert.equal(locations.blocks.filter(b => b.type === "form").length, 3);
	assert.doesNotMatch(JSON.stringify(locations), /Add location|transfer|location move/i);
});
