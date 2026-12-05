import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { expect, test } from "vitest";
import plugin from "../../plugins/emdash-inventory/src/plugin.ts";
import { createSetOpeningBalance } from "../../src/application/set-opening-balance.ts";
import { createHostedInventoryHandler } from "../../src/cloudflare/hosted-worker.ts";
import { createCheckoutInventoryPort } from "../../src/features/checkout-inventory/index.ts";
import { createCloudflareSqliteInventoryStore } from "../../src/storage/cloudflare-sqlite-inventory-store.ts";
import { createFixtureLocation } from "../helpers/location-fixture.mjs";
import { createFixtureManagedSku } from "../helpers/managed-sku-fixture.mjs";

const site = "https://shop.example.test";
const stock = "sku_fixture_item";
const destination = "location_fixture_pickup";
const user = { id: "admin_fixture" };
const principal = { accountId: "acct_move_stockroom", siteId: "site_move_stockroom" };
const actor = { kind: "human", id: user.id, displayName: "Site Administrator", surface: "emdash" };
const quantity = value => ({ value, unit: "each" });
const intentKey = "state:location-move-intent";

function versionedKv() {
	const rows = new Map();
	let version = 0;
	return {
		async get(key) { return structuredClone(rows.get(key)?.value ?? null); },
		async getVersioned(key) { return structuredClone(rows.get(key) ?? null); },
		async compareAndSet(key, revision, value) {
			if ((rows.get(key)?.revision ?? null) !== revision) return { applied: false };
			const next = String(++version);
			rows.set(key, { value: structuredClone(value), revision: next });
			return { applied: true, revision: next };
		},
		async compareAndDelete(key, revision) {
			if (rows.get(key)?.revision !== revision) return { applied: false };
			rows.delete(key);
			return { applied: true };
		},
	};
}

test("a move rejected for reserved stock can be corrected without re-entering the draft", async () => {
	const handle = createHostedInventoryHandler(env, async () => principal);
	const connected = await handle(new Request("https://inventory.invalid/v1/connect", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ type: "create", requestId: "fixture_stockroom", locationName: "Main stockroom" }),
	}));
	const { operation } = await connected.json();
	expect(operation.status).toBe("ready");
	const { poolId, locationId: origin } = operation;
	const pool = env.INVENTORY_POOLS.getByName(poolId);
	await runInDurableObject(pool, async (_, state) => {
		const store = createCloudflareSqliteInventoryStore({ storage: state.storage, poolId });
		await createFixtureLocation(store, { poolId, locationId: destination, name: "Pickup shelf" });
		await createFixtureManagedSku(store, { poolId, skuId: stock, sku: "ITEM-A", displayName: "Sample item" });
		const opening = await createSetOpeningBalance({ store, now: () => new Date(), createReceiptId: () => "rcpt_fixture_opening" })({
			schema: "dinkuskit.inventory.command/v1", commandId: "cmd_fixture_opening", type: "stock.opening_balance",
			context: { siteId: principal.siteId, poolId, locationId: origin },
			payload: { skuId: stock, quantity: quantity("3") }, reason: { code: "opening_balance", note: "Opening count" },
			references: [], expectedVersions: [{ skuId: stock, locationId: origin, version: "0" }],
		}, { principal: actor });
		expect(opening.outcome).toBe("committed");
		const binding = { providerRef: "dinkuskit.inventory", poolId, defaultFulfillmentLocationId: origin };
		const checkout = createCheckoutInventoryPort({ store, binding, now: () => new Date(), createReservationId: () => "fixture_hold", createReceiptId: () => "rcpt_fixture_hold", principal: actor, siteId: principal.siteId });
		const hold = await checkout.reserve({ operationId: "fixture_order", binding, requirements: [{ skuId: stock, quantity: 1, allowBackorders: false }] });
		expect(hold.outcome).toBe("reserved");
	});
	const kv = versionedKv();
	const settings = versionedKv();
	await settings.compareAndSet("connectionSession", null, JSON.stringify({
		protocolVersion: 2, phase: "token", token: "fixture-placeholder", siteId: principal.siteId, expiresAt: Date.now() + 60_000,
	}));
	const transferCalls = [];
	const admin = (input, actingUser = user) => plugin.routes.admin.handler({ input, user: actingUser }, {
		site: { url: site }, url: path => site + path, kv, settings,
		http: { async fetch(url, init) {
			const request = new Request(url, init);
			const command = new URL(url).pathname === "/v1/transfers" ? (await request.clone().json()).command : null;
			const response = await handle(request);
			if (command) transferCalls.push({ action: command.type, status: response.status, result: await response.clone().json() });
			return response;
		} },
	});
	const values = { from_location_id: origin, to_location_id: destination, sku_id: stock, quantity_value: "3" };
	const preview = fields => admin({ type: "form_submit", action_id: "preview_location_move", values: fields });
	const confirm = async () => admin({ type: "block_action", action_id: "confirm_location_move", value: (await kv.get(intentKey)).commandId });
	const banner = response => response.blocks.find(block => block.type === "banner")?.title;
	const readBalance = async locationId => (await pool.readSkuLocationBalance({ poolId, locationId, skuId: stock })).balance;
	const receiptTypes = async () => {
		const response = await handle(new Request("https://inventory.invalid/v1/receipts"));
		expect(response.status).toBe(200);
		return (await response.json()).receipts.map(row => row.type).filter(type => type.startsWith("transfer.")).sort();
	};

	expect(banner(await preview(values))).toBe("Confirm location move");
	const rejected = await confirm();
	const { commandId: rejectedCommandId } = await kv.get(intentKey);
	expect(transferCalls.map(row => [row.action, row.status, row.result.code])).toEqual([["transfer.create", 409, "insufficient_available"]]);
	expect(await readBalance(origin)).toMatchObject({ onHand: quantity("3"), reserved: quantity("1"), available: quantity("2"), outgoingTransferCommitted: quantity("0") });
	expect(await pool.readSkuLocationBalance({ poolId, locationId: destination, skuId: stock })).toMatchObject({ outcome: "not_found" });
	expect(await receiptTypes()).toEqual([]);
	expect(banner(rejected)).toBe("Not enough stock to move");
	const correction = rejected.blocks.find(block => block.type === "form" && block.submit.action_id === "preview_location_move");
	expect(correction?.fields.map(field => [field.action_id, field.initial_value])).toEqual(Object.entries(values));
	const reload = { type: "page_load", page: "/inventory" };
	expect((await admin(reload)).blocks.find(block => block.type === "form")).toEqual(correction);
	expect((await admin(reload, { id: "another_admin" })).blocks.some(block => block.type === "form")).toBe(false);

	expect(banner(await preview({ ...values, quantity_value: "2" }))).toBe("Confirm location move");
	expect((await kv.get(intentKey)).commandId).not.toBe(rejectedCommandId);
	expect(banner(await admin({ type: "block_action", action_id: "confirm_location_move", value: rejectedCommandId }))).toBe("Confirm location move");
	expect(transferCalls).toHaveLength(1);
	expect(banner(await confirm())).toBe("Location move committed");
	expect(transferCalls.slice(1).map(row => [row.action, row.result.outcome])).toEqual([
		["transfer.create", "committed"], ["transfer.dispatch", "committed"], ["transfer.receive", "committed"],
	]);
	expect(await readBalance(origin)).toMatchObject({ onHand: quantity("1"), reserved: quantity("1"), available: quantity("0"), outgoingTransferCommitted: quantity("0") });
	expect(await readBalance(destination)).toMatchObject({ onHand: quantity("2"), expected: quantity("0"), inTransit: quantity("0") });
	expect(await receiptTypes()).toEqual(["transfer.create", "transfer.dispatch", "transfer.receive"]);
});
