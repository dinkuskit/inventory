import assert from "node:assert/strict";
import test from "node:test";
import plugin from "../../src/plugin.ts";
import { exportPart, restorePart } from "../../src/standalone/backup.ts";
import { validateFrozenHandoff } from "../../service/src/features/local-store/index.ts";
import { change, fixture, move, receipt, site, sku } from "../helpers/tracker.mjs";
import { signer } from "../helpers/inventory-approval.mjs";

const editor = { id: "editor", role: 40 }, admin = { id: "admin", role: 50 };
const denied = { ok: false, error: "Not authorized" };
const list = "inventory_stock_list", show = "inventory_sku_show", low = "inventory_low_stock";
const propose = "inventory_propose_adjustment", apply = "inventory_apply_adjustment";
const draft = { skuId: 1, locationId: 1, delta: "-2.125", note: "Cycle count" };
const { sign, publicKey } = await signer();

async function setup() {
	const f = fixture();
	const t = await f.setup();
	await move(t, change("count", "10.25"));
	const keys = new Map([["mcpApprovalPublicKey", publicKey]]);
	const ctx = Object.create(f.ctx, { settings: { value: {
		async get(key) { f.calls.push(`settings/${key}`); return keys.get(key); },
	} } });
	const invoke = (name, input = {}, user = editor) => plugin.routes[name].handler({ input, user }, ctx);
	const proposeChange = async () => (await invoke(propose, draft)).proposal;
	const send = input => invoke(apply, input, admin);
	const snapshot = () => structuredClone([f.ctx.kv, ...Object.values(f.storage)].map(c => [...c.rows]));
	f.calls.length = 0;
	return { ...f, t, keys, invoke, send, proposeChange, snapshot };
}

test("MCP: strict host roles and inputs; no settings, network or storage on unauthorized calls", async () => {
	const { calls, invoke } = await setup();
	for (const name of [list, show, low, propose, apply]) {
		for (const user of [null, { id: "", role: 50 }, { id: "x", role: 30 }, { id: "x", role: "50" }]) {
			assert.deepEqual(await invoke(name, { user: admin }, user), denied);
		}
	}
	assert.deepEqual(await invoke(apply, {}, editor), denied);
	for (const [name, input] of [[list, { poolId: "other" }], [show, {}], [low, { threshold: "1e3" }], [propose, { ...draft, actor: "a" }]]) {
		await assert.rejects(invoke(name, input), /Check the tool fields/);
	}
	assert.deepEqual(calls, []);
});

test("READ projects only physical stock; logical zero and confirmed zero are distinct, archived rows stay hidden", async () => {
	const { t, invoke, snapshot, calls } = await setup();
	await t.location(t.binding(), 2, "Shop");
	await t.location(t.binding(), 3, "Shelf");
	await move(t, { ...change("count", "0"), location: 2 });
	await t.saveSku(t.binding(), sku(2));
	await t.saveSku(t.binding(), { ...sku(2), archived: true });
	const before = snapshot();
	calls.length = 0;
	const rows = (await invoke(show, { skuId: 1 }, admin)).items;
	assert.deepEqual(rows, ["Main", "Shop", "Shelf"].map((location, i) => ({
		skuId: 1, sku: "SKU-1", displayName: "Item 1", unit: "kg", locationId: i + 1, location,
		onHand: i ? "0" : "10.25", recorded: i !== 2,
	})));
	assert.deepEqual((await invoke(list)).items, rows);
	assert.deepEqual((await invoke(low)).items, rows.slice(1));
	assert.deepEqual((await invoke(list, { locationId: 2 })).items, [rows[1]]);
	await assert.rejects(invoke(show, { skuId: 2 }), /active SKU/);
	await assert.rejects(invoke(list, { locationId: 4 }), /Choose a location/);
	assert.deepEqual(snapshot(), before);
	assert.ok(calls.every(c => /\/get/.test(c)));
});

test("READ filters exact quantities before paging, including default threshold one", async () => {
	const { t, invoke, calls } = await setup();
	for (let id = 2; id <= 23; id++) await t.saveSku(t.binding(), sku(id));
	await move(t, { ...change("count", "1"), sku: 2 });
	await move(t, { ...change("count", "1.000000001"), sku: 3 });
	calls.length = 0;
	const first = await invoke(low);
	assert.equal(calls.length, 4);
	assert.equal(first.nextOffset, 20);
	assert.equal(first.items[0].skuId, 2);
	assert.equal(first.items[1].skuId, 4);
	const last = await invoke(low, { offset: first.nextOffset });
	assert.equal(last.nextOffset, null);
	assert.deepEqual(last.items.map(i => i.skuId), [23]);
	assert.equal((await invoke(low, { threshold: "1.000000001" })).items[1].skuId, 3);
});

test("SUGGEST reuses exact tracker constraints without creating or replacing the administrator preview", async () => {
	const { t, invoke, snapshot, calls } = await setup();
	await t.preview(t.binding(), change(), admin.id);
	const before = snapshot();
	calls.length = 0;
	const result = await invoke(propose, draft);
	assert.equal(result.approved, false);
	assert.equal(result.proposal.onHandBefore, "10.25");
	assert.equal(result.proposal.onHandAfter, "8.125");
	assert.equal(result.proposal.revision, t.binding().revision);
	assert.equal(result.proposal.recorded, true);
	assert.equal(calls.length, 4);
	for (const delta of [0, "1e2", "", "1.0000000001"]) {
		await assert.rejects(invoke(propose, { ...draft, delta }), /decimal delta/);
	}
	for (const note of ["", "multi\nline"]) {
		await assert.rejects(invoke(propose, { ...draft, note }), /single-line reason/);
	}
	assert.ok(calls.every(c => /\/get/.test(c)));
	assert.deepEqual(snapshot(), before);
});

test("SUGGEST gives the Editor a specific correction without changing stock", async () => {
	const { invoke, snapshot } = await setup();
	const before = snapshot();
	assert.equal((await invoke(show, { skuId: 1 })).items[0].onHand, "10.25");
	await assert.rejects(invoke(propose, { ...draft, delta: "-11" }, editor), /Reduce the adjustment. Stock cannot go below zero/);
	for (const delta of ["0", "-0.0"]) await assert.rejects(invoke(propose, { ...draft, delta }), /cannot be zero/);
	await assert.rejects(invoke(propose, { ...draft, delta: "999999999999999999" }), /18 whole digits/);
	await assert.rejects(invoke(propose, { ...draft, locationId: 2 }), /Choose a location/);
	await assert.rejects(invoke(propose, { ...draft, skuId: 2 }), /active SKU/);
	assert.deepEqual(snapshot(), before);
});

test("ADMIN: preflight failures cannot be mistaken for a lost publication acknowledgement", async () => {
	const { storage, calls, proposeChange, send } = await setup();
	const input = await sign(await proposeChange());
	const row = storage.skus.rows.values().next().value;
	row.value.unit = "g";
	await assert.rejects(send(input), /Check the SKU unit/);
	row.value.archived = true;
	await assert.rejects(send(input), /active SKU/);
	storage.skus.rows.clear();
	await assert.rejects(send(input), /check the standalone catalog/);
	storage.skus.getMany = async () => { throw new Error("private-marker"); };
	const result = await send(input);
	assert.match(result.error, /Inventory unavailable/);
	assert.doesNotMatch(result.error, /private-marker|unknown|retry/i);
	assert.ok(!calls.some(c => c.endsWith("compareAndSet")));
});

test("ADMIN verifies signature, actor, lifetime and every field before disclosing expiry or touching the tracker", async () => {
	const { invoke, send, proposeChange, calls, keys } = await setup();
	const proposal = await proposeChange();
	const expired = await sign(proposal, Date.now() - 120_000);
	const valid = await sign(proposal);
	calls.length = 0;
	assert.deepEqual(await invoke(apply, expired), denied);
	assert.deepEqual(await invoke(apply, expired, { ...admin, id: "other" }), denied);
	assert.equal((await send(expired)).error, "Approval expired; review and reapprove.");
	assert.deepEqual(await send({ proposal, approval: { ...expired.approval, signature: valid.approval.signature } }), denied);
	assert.deepEqual(await send(await sign(proposal, Date.now() + 60_000)), denied);
	assert.deepEqual(await send(await sign(proposal, Date.now(), Date.now() + 600_000)), denied);
	for (const [key, value] of Object.entries(proposal)) {
		const changed = typeof value === "boolean" ? !value : value + (typeof value === "string" ? "1" : 1);
		assert.deepEqual(await send({ ...valid, proposal: { ...proposal, [key]: changed } }), denied);
	}
	keys.delete("mcpApprovalPublicKey");
	assert.deepEqual(await send(valid), denied);
	assert.deepEqual(await send(expired), denied);
	keys.set("mcpApprovalPublicKey", "not a key");
	assert.deepEqual(await send(valid), denied);
	assert.ok(calls.every(call => call === "settings/mcpApprovalPublicKey"));
});

test("ADMIN concurrent applies and retries resolve to one immutable actor-bound fact, accepted in a Store Worker handoff", async () => {
	const { proposeChange, send, open, invoke } = await setup();
	const proposal = await proposeChange();
	const signed = await sign(proposal);
	const [a, b] = await Promise.all([send(signed), send(signed)]);
	assert.ok(a.ok && b.ok);
	assert.deepEqual(a, b);
	assert.deepEqual(Object.keys(a.receipt).sort(), ["after", "before", "committedAt", "seq"]);
	assert.equal(a.receipt.after, "8.125");
	await assert.rejects(send(await sign({ ...proposal, note: "Different" })), /command_id_conflict/);
	await assert.rejects(invoke(apply, await sign(proposal, undefined, undefined, "other"), { ...admin, id: "other" }), /stale_version/);
	const t = await open();
	await move(t, change("receive", "1"));
	assert.deepEqual(await send(await sign(proposal)), a);
	assert.equal(t.root.factCount, 3);
	const [f] = await t.history(2, 1);
	assert.equal(f.commandId, a.commandId);
	assert.equal(f.actor, admin.id);
	assert.equal(f.kind, "adjust");
	await t.freeze(t.binding());
	const bundle = await exportPart(t, t.binding());
	assert.deepEqual(bundle.facts[1], f);
	await validateFrozenHandoff([bundle], site);
});

for (const point of ["roots", "facts"]) test(`ADMIN: retry seals once after lost ${point} CAS acknowledgement; reads and suggestions never repair`, async () => {
	const { proposeChange, hooks, calls, send, snapshot, invoke, open } = await setup();
	const input = await sign(await proposeChange());
	hooks.after = name => { if (name === point) { delete hooks.after; throw new Error("private-marker"); } };
	assert.equal((await send(input)).error, "Outcome unknown; retry the same proposal and commandId.");
	const pending = snapshot();
	calls.length = 0;
	assert.equal((await invoke(list)).items[0].onHand, "8.125");
	await assert.rejects(invoke(propose, draft), /finish recording the pending movement/);
	assert.deepEqual(snapshot(), pending);
	assert.ok(calls.every(call => /\/get/.test(call)));
	calls.length = 0;
	const result = await send(input);
	assert.equal(result.receipt.seq, 2);
	assert.ok(calls.length <= 8);
	assert.deepEqual(await send(input), result);
	const recovered = await open();
	assert.equal(recovered.root.pendingMovement, null);
	assert.equal(recovered.root.factCount, 2);
});

test("ADMIN: a conflicting movement record requires reconciliation, not another adjustment", async () => {
	const { proposeChange, storage, send, hooks } = await setup();
	const input = await sign(await proposeChange());
	hooks.after = name => { if (name === "facts") { delete hooks.after; throw new Error("lost acknowledgement"); } };
	assert.equal((await send(input)).error, "Outcome unknown; retry the same proposal and commandId.");
	const record = [...storage.facts.rows.values()].find(row => row.value.commandId === input.proposal.commandId);
	record.value.actor = "other";
	await assert.rejects(send(input), /reconcile the movement log/);
});

test("ADMIN: concurrent UI change or freeze wins root CAS, with no rebase", async () => {
	for (const freeze of [false, true]) {
		const { t, proposeChange, hooks, send, open } = await setup();
		const input = await sign(await proposeChange());
		hooks.before = async name => {
			if (name !== "roots") return;
			delete hooks.before;
			if (freeze) await t.freeze(t.binding());
			else await move(t, change("receive", "1"));
		};
		await assert.rejects(send(input), /stale_version/);
		const current = await open();
		assert.equal(current.root.onHand[0][0], freeze ? "10.25" : "11.25");
		assert.equal(current.root.factCount, freeze ? 1 : 2);
	}
});

test("ADMIN: a restored epoch or catalog-only edit invalidates approval even with unchanged counts", async () => {
	const { t, ctx, proposeChange, send } = await setup();
	const signed = await sign(await proposeChange());
	await t.location(t.binding(), 1, "Warehouse");
	await assert.rejects(send(signed), /stale_version/);
	const next = await sign(await proposeChange());
	await restorePart(ctx, t, t.binding(), await exportPart(t, t.binding()));
	await assert.rejects(send(next), /stale_version/);
});

test("all tools are status-only after freeze and delegation, even with missing mirrors or a surviving fence alone", async () => {
	const { t, ctx, storage, snapshot, calls, invoke, proposeChange } = await setup();
	const signed = await sign(await proposeChange());
	async function statusOnly(status) {
		const before = snapshot();
		calls.length = 0;
		for (const [name, input] of [[list, {}], [low, {}], [show, { skuId: 1 }], [propose, draft], [apply, signed]]) {
			assert.deepEqual(await invoke(name, input, admin), { ok: false, status });
		}
		assert.deepEqual(snapshot(), before);
		assert.ok(calls.every(call => !/compareAndSet|getMany/.test(call)));
	}
	await t.freeze(t.binding());
	ctx.kv.rows.delete("state:inventory-fence");
	await statusOnly("frozen");
	await t.delegate(t.binding(), receipt(t.root));
	await statusOnly("delegated");
	storage.roots.rows.clear();
	await statusOnly("fenced");
	storage.fences.rows.clear();
	await statusOnly("not_started");
});
