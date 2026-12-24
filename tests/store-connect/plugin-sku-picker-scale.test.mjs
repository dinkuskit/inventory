import assert from "node:assert/strict";
import test from "node:test";
import { BLOCK_RESPONSE_LIMITS, validateBlockResponse } from "@emdash-cms/blocks/server";
import plugin from "../../plugins/emdash-inventory/src/plugin.ts";

const ADMIN = "admin_test_1";
const PAGE_LOAD = { type: "page_load", page: "/inventory" };
const MOVE_KEY = "state:location-move-intent";
const POLICY = { pluginPagePaths: ["/inventory"] };

function mockStore(initial = {}) {
	let revision = 0;
	const items = new Map(Object.entries(initial).map(([key, value]) => [key, { value, revision: `r${++revision}` }]));
	return {
		get: async key => items.get(key)?.value ?? null,
		getVersioned: async key => items.get(key) ?? null,
		compareAndSet: async (key, expected, value) => {
			if ((items.get(key)?.revision ?? null) !== expected) return { applied: false };
			items.set(key, { value, revision: `r${++revision}` });
			return { applied: true, revision: `r${revision}` };
		},
		compareAndDelete: async (key, expected) => {
			if (items.get(key)?.revision !== expected) return { applied: false };
			items.delete(key);
			return { applied: true };
		},
	};
}

const pad = index => String(index).padStart(4, "0");
const makeSkus = count => Array.from({ length: count }, (_, index) => ({
	inventorySkuId: `sku_${pad(index)}`, sku: `CODE-${pad(index)}`, displayName: `Item ${pad(index)}`, unit: "each",
}));
const makeLocations = count => Array.from({ length: count }, (_, index) => ({ locationId: `loc_${index}`, name: `Location ${index}` }));
const each = value => ({ value, unit: "each" });

function harness({ skus, locations = makeLocations(2), history = true, kv = {} }) {
	const posts = [];
	const ctx = {
		site: { url: "https://shop.example.com" },
		url: path => `https://shop.example.com${path}`,
		kv: mockStore(kv),
		settings: mockStore({ connectionSession: JSON.stringify({
			protocolVersion: 2, phase: "token", token: "synthetic", siteId: "site_1", expiresAt: Date.now() + 300_000,
		}) }),
		http: { fetch: async (input, init) => {
			const url = new URL(input);
			if (init?.method === "POST") {
				posts.push({ path: url.pathname, body: JSON.parse(init.body) });
				return Response.json({ error: "invalid_command" }, { status: 400 });
			}
			const skuId = url.searchParams.get("sku_id");
			const locationId = url.searchParams.get("location_id");
			if (url.pathname === "/v1/status") return Response.json({ status: "ready", operation: {
				operationId: "op_1", poolId: "pool_1", locationName: "Location 0", locationId: "loc_0", status: "ready", failureCode: null,
			} });
			if (url.pathname === "/v1/locations") return Response.json({ locations });
			if (url.pathname === "/v1/skus") return Response.json({ skus });
			if (url.pathname === "/v1/stock") return Response.json(history ? { ok: true, balance: { outcome: "found", balance: {
				hasStockHistory: true, onHand: each("10"), reserved: each("0"), outgoingTransferCommitted: each("0"),
				available: each("10"), expected: each("0"), inTransit: each("0"), version: "1",
			} } } : { ok: true, balance: { outcome: "not_found" } });
			if (url.pathname === "/v1/stock/opening/eligibility") return Response.json({
				schema: "dinkuskit.inventory.opening-balance-eligibility-read-result/v1",
				sku: { inventorySkuId: skuId, unit: "each" }, key: { poolId: "pool_1", skuId, locationId },
				location: { locationId, status: "active" }, eligibility: "eligible", balance: null, hasStockHistory: false,
			});
			throw new Error(`Unexpected service call: ${url.pathname}`);
		} },
	};
	const send = input => plugin.routes.admin.handler({ input, user: { id: ADMIN } }, ctx);
	const submit = (action_id, values) => send({ type: "form_submit", action_id, values });
	const view = (sku_id, sku_search) => submit("select_stock", { location_id: "loc_0", sku_id, ...(sku_search === undefined ? {} : { sku_search }) });
	return { ctx, posts, send, submit, view };
}

// Same traversal as the host validator: every value in the response is one node.
function countNodes(value) {
	if (typeof value !== "object" || value === null) return 1;
	return 1 + Object.values(value).reduce((total, child) => total + countNodes(child), 0);
}
function assertRenderable(response) {
	const result = validateBlockResponse(response, POLICY);
	assert.deepEqual([...result.errors], []);
	assert.equal(result.valid, true);
	const nodes = countNodes(response);
	assert.ok(nodes <= BLOCK_RESPONSE_LIMITS.maxNodes, `${nodes} nodes`);
	return nodes;
}
const formFor = (response, action) => response.blocks.find(block => block.type === "form" && block.submit.action_id === action);
const field = (form, id) => form.fields.find(item => item.action_id === id);
const picker = response => field(formFor(response, "select_stock"), "sku_id");
const listedIds = response => picker(response).options.map(option => option.value);
const contexts = response => response.blocks.filter(block => block.type === "context").map(block => block.text).join("\n");

test("the node counter agrees with the host validator at its limit", () => {
	assert.equal(BLOCK_RESPONSE_LIMITS.maxNodes, 2000);
	const atLimit = { blocks: Array.from({ length: 666 }, () => ({ type: "context", text: "x" })) };
	assert.equal(countNodes(atLimit), 2000);
	assert.equal(validateBlockResponse(atLimit, POLICY).valid, true);
	const overLimit = { blocks: [...atLimit.blocks.slice(1), { type: "context", text: "x", block_id: "one-more" }] };
	assert.equal(countNodes(overLimit), 2001);
	assert.match(validateBlockResponse(overLimit, POLICY).errors[0].message, /maximum node count 2000/);
});

for (const skuCount of [1, 200, 1_000, 5_000]) {
	for (const locationCount of [1, 2, 5]) {
		test(`${skuCount} SKUs across ${locationCount} locations stay within the host response limits`, async t => {
			const skus = makeSkus(skuCount);
			const locations = makeLocations(locationCount);
			const last = skus.at(-1).inventorySkuId;
			const counts = {};
			for (const [state, history, action] of [["adjustment", true, "preview_adjustment"], ["opening", false, "preview_opening_balance"]]) {
				const { send, view } = harness({ skus, locations, history });
				const loaded = await send(PAGE_LOAD);
				counts[state] = assertRenderable(loaded);
				assert.ok(formFor(loaded, action), `${action} form is present`);
				assert.equal(Boolean(formFor(loaded, "preview_location_move")), locationCount >= 2);
				assert.equal(listedIds(loaded).length, Math.min(skuCount, 100));

				// The largest page: a full list, a chosen SKU from outside it, and a search.
				const searched = await view(last, "item");
				counts[`${state} + search`] = assertRenderable(searched);
				assert.equal(listedIds(searched).length, Math.min(skuCount, 100));
				assert.equal(picker(searched).initial_value, last);
			}
			if (locationCount >= 2) {
				const { send } = harness({ skus, locations, kv: { [MOVE_KEY]: {
					status: "rejected", initiatingAdminId: ADMIN, commandId: "move_1", code: "insufficient_available",
					draft: { originLocationId: "loc_0", destinationLocationId: "loc_1", skuId: last, quantity: each("3") },
				} } });
				const correction = await send(PAGE_LOAD);
				counts["move correction"] = assertRenderable(correction);
				const move = formFor(correction, "preview_location_move");
				assert.deepEqual(field(move, "sku_id").options.map(option => option.value), [last]);
				assert.equal(field(move, "quantity_value").initial_value, "3");
			}
			t.diagnostic(`nodes ${JSON.stringify(counts)}`);
		});
	}
}

test("only the picker lists SKUs; each action form carries the chosen one", async () => {
	for (const [history, stockAction] of [[true, "preview_adjustment"], [false, "preview_opening_balance"]]) {
		const { view } = harness({ skus: makeSkus(500), history });
		const response = await view("sku_0321");
		const lists = response.blocks.filter(block => block.type === "form").flatMap(block => block.fields)
			.filter(item => item.type === "select" && item.action_id === "sku_id" && item.options.length > 1);
		assert.equal(lists.length, 1);
		for (const action of [stockAction, "preview_location_move"]) {
			const chosen = field(formFor(response, action), "sku_id");
			assert.deepEqual(chosen.options, [{ label: "Item 0321 (CODE-0321)", value: "sku_0321" }]);
			assert.equal(chosen.initial_value, "sku_0321");
		}
	}
});

test("choosing another SKU or location replaces the action forms; searching does not", async () => {
	const { view, submit } = harness({ skus: makeSkus(300) });
	const ids = response => ["preview_adjustment", "preview_location_move"].map(action => formFor(response, action).block_id);
	const first = await view("sku_0001");
	const searched = await view("sku_0001", "item 02");
	assert.deepEqual(ids(searched), ids(first), "typed quantities survive a search");
	assert.notEqual(formFor(searched, "select_stock").block_id, formFor(first, "select_stock").block_id);
	const second = await view("sku_0002");
	const moved = await submit("select_stock", { location_id: "loc_1", sku_id: "sku_0002" });
	for (const [before, after] of [[first, second], [second, moved]]) {
		ids(after).forEach((id, index) => assert.notEqual(id, ids(before)[index], "the host must not reuse the earlier form values"));
	}
});

test("search matches names and codes in any case and word order", async () => {
	const skus = [
		...makeSkus(300),
		{ inventorySkuId: "sku_mug", sku: "MUG-BLUE-L", displayName: "Workshop Mug, Large", unit: "each" },
	];
	const { view, ctx } = harness({ skus });
	for (const query of ["workshop", "mug-blue", "  LARGE   mug ", "blue workshop"]) {
		const response = await view("sku_0000", query);
		assert.deepEqual(listedIds(response), ["sku_0000", "sku_mug"], query);
		assert.equal(field(formFor(response, "select_stock"), "sku_search").initial_value, query.trim());
		assert.match(contexts(response), /^1 SKU matches ".*"\. Item 0000 \(CODE-0000\) stays listed/m);
	}
	const chosen = await view("sku_mug", "workshop");
	assert.deepEqual(listedIds(chosen), ["sku_mug"]);
	assert.doesNotMatch(contexts(chosen), /stays listed/);
	assert.equal(await ctx.kv.get("state:selected-sku"), "sku_mug");
	assert.deepEqual(listedIds(await view("sku_mug", "item 0299")), ["sku_mug", "sku_0299"]);
});

test("an empty search lists the first 100 SKUs and says when more exist", async () => {
	for (const query of [undefined, "", "   "]) {
		const { view } = harness({ skus: makeSkus(101) });
		const response = await view("sku_0000", query);
		assert.deepEqual(listedIds(response), makeSkus(100).map(sku => sku.inventorySkuId));
		assert.match(contexts(response), /101 SKUs registered\. The list shows 100\. Search by name or code/);
	}
	const { send } = harness({ skus: makeSkus(100) });
	const complete = await send(PAGE_LOAD);
	assert.equal(listedIds(complete).length, 100);
	assert.equal(contexts(complete), "");
});

test("a search without matches keeps the chosen SKU and its forms", async () => {
	const { view } = harness({ skus: makeSkus(300) });
	const response = await view("sku_0250", "no such thing");
	assertRenderable(response);
	assert.deepEqual(listedIds(response), ["sku_0250"]);
	assert.match(contexts(response), /No SKUs match "no such thing"\. Item 0250 \(CODE-0250\) stays listed/);
	assert.equal(field(formFor(response, "preview_adjustment"), "sku_id").initial_value, "sku_0250");
});

test("a chosen SKU outside the first 100 stays listed, survives reload and can be adjusted", async () => {
	const { view, send, submit, posts } = harness({ skus: makeSkus(5_000) });
	await view("sku_4999");
	const reloaded = await send(PAGE_LOAD);
	assert.equal(listedIds(reloaded).length, 100);
	assert.deepEqual(listedIds(reloaded).slice(0, 2), ["sku_4999", "sku_0000"]);
	assert.equal(picker(reloaded).initial_value, "sku_4999");
	const form = formFor(reloaded, "preview_adjustment");
	const values = Object.fromEntries(form.fields.map(item => [item.action_id, item.initial_value]));
	const refused = await submit("preview_adjustment", { ...values, delta_value: "0", note: "Count" });
	assert.deepEqual(posts.map(post => [post.path, post.body.skuId]), [["/v1/stock/adjust/preview", "sku_4999"]]);
	assertRenderable(refused);
	assert.equal(field(formFor(refused, "preview_adjustment"), "sku_id").initial_value, "sku_4999");
	assert.equal(picker(refused).initial_value, "sku_4999");
});

test("no registered SKUs shows registration and no stock forms", async () => {
	const { send } = harness({ skus: [] });
	const response = await send(PAGE_LOAD);
	assertRenderable(response);
	assert.deepEqual(response.blocks.filter(block => block.type === "form").map(block => block.submit.action_id), ["register_sku"]);
	assert.match(contexts(response), /No SKUs are registered yet/);
});

test("100 longest names in a multi-byte script and an oversized search stay within the byte limit", async () => {
	const skus = makeSkus(5_000).map((sku, index) => ({
		...sku, sku: `${"碼".repeat(196)}${pad(index)}`, displayName: `${"名".repeat(196)}${pad(index)}`,
	}));
	const { view } = harness({ skus, locations: makeLocations(5) });
	assertRenderable(await view("sku_4999"));
	const response = await view("sku_4999", "名".repeat(5_000));
	assertRenderable(response);
	assert.equal(field(formFor(response, "select_stock"), "sku_search").initial_value.length, 200);
});

test("warns when keeping a non-matching chosen SKU hides the 100th search match", async () => {
	const skus = [
		...makeSkus(100).map((sku, index) => ({ ...sku, sku: `ALPHA-${pad(index)}`, displayName: `Alpha ${pad(index)}` })),
		{ ...makeSkus(1)[0], inventorySkuId: "sku_other", sku: "OTHER-9999", displayName: "Other item" },
	];
	const { view } = harness({ skus });
	const response = await view("sku_other", "alpha");
	assertRenderable(response);
	assert.equal(listedIds(response).length, 100);
	assert.equal(listedIds(response)[0], "sku_other");
	assert.equal(listedIds(response).includes("sku_0099"), false);
	assert.equal(picker(response).initial_value, "sku_other");
	assert.match(contexts(response), /100 SKUs match "alpha"\. The list shows 99\. Search by name or code to narrow it\./);
});
