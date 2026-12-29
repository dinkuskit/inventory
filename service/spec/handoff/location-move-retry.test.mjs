import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { expect, test, vi } from "vitest";
import plugin from "../../../src/plugin.ts";
import { createSetOpeningBalance } from "../../src/application/set-opening-balance.ts";
import { createHostedInventoryHandler } from "../../src/cloudflare/hosted-worker.ts";
import { createCloudflareSqliteInventoryStore } from "../../src/storage/cloudflare-sqlite-inventory-store.ts";
import { fixture as localStore } from "../helpers/local-store-fixture.mjs";
import { createFixtureLocation } from "../helpers/location-fixture.mjs";
import { createFixtureManagedSku } from "../helpers/managed-sku-fixture.mjs";

const start = "2026-11-29T23:59:00Z";
const nextDay = "2026-11-30T00:06:00Z";
const sameDay = "2026-11-29T23:59:30Z";
const intentKey = "state:location-move-intent";
const skuId = "inventory_sample_medium";
const destination = "location_demo_pickup";
const site = "https://shop.example.test";
const qty = value => ({ value: String(value), unit: "each" });
const user = { id: "admin_demo" };

// EmDash KV stand-in with versioned writes and serialization at the host boundary.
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

async function fixture(lane) {
	const principal = { accountId: `acct_move_${lane}`, siteId: `site_move_${lane}` };
	const handle = createHostedInventoryHandler(env, async () => principal);
	const connect = await handle(new Request("https://inventory.dinkuskit.invalid/v1/connect", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ type: "create", requestId: "fixture_setup", locationName: "Main stockroom" }),
	}));
	const { operation } = await connect.json();
	expect(operation?.status).toBe("ready");
	const { poolId, locationId: origin } = operation;
	const pool = env.INVENTORY_POOLS.getByName(poolId);
	await runInDurableObject(pool, async (_, state) => {
		const store = createCloudflareSqliteInventoryStore({ storage: state.storage, poolId });
		await createFixtureLocation(store, { poolId, locationId: destination, name: "Pickup shelf" });
		await createFixtureManagedSku(store, { poolId, skuId, sku: "SAMPLE-M", displayName: "Sample item — M" });
		const opened = await createSetOpeningBalance({
			store, now: () => new Date("2026-11-29T22:00:00Z"), createReceiptId: () => "receipt_opening",
		})({
			schema: "dinkuskit.inventory.command/v1", commandId: "initial_stock", type: "stock.opening_balance",
			context: { siteId: principal.siteId, poolId, locationId: origin },
			payload: { skuId, quantity: qty(3) }, reason: { code: "opening_balance", note: "Fixture opening count" },
			references: [], expectedVersions: [{ locationId: origin, skuId, version: "0" }],
		}, { principal: { kind: "system", id: "fixture", surface: "test-fixture" } });
		expect(opened.outcome).toBe("committed");
	});
	const kv = versionedKv();
	const settings = versionedKv();
	await settings.compareAndSet("connectionSession", null, JSON.stringify({
		protocolVersion: 2, phase: "token", token: "fixture-placeholder", siteId: principal.siteId,
		expiresAt: Date.parse("2026-11-30T01:00:00Z"),
	}));
	return { handle, kv, settings, origin, pool, poolId };
}

async function readStocks({ pool, poolId, origin }) {
	const view = async locationId => {
		const result = await pool.readSkuLocationBalance({ poolId, locationId, skuId });
		return Object.fromEntries(["onHand", "available", "outgoingTransferCommitted", "expected", "inTransit"]
			.map(key => [key, Number(result.balance?.[key]?.value ?? 0)]));
	};
	return { origin: await view(origin), destination: await view(destination) };
}

async function transferReceiptTypes(handle) {
	const response = await handle(new Request("https://inventory.dinkuskit.invalid/v1/receipts"));
	expect(response.status).toBe(200);
	return (await response.json()).receipts.map(row => row.type).filter(type => type.startsWith("transfer.")).sort();
}

test("a refused dispatch identifies the transfer that still commits the stock", async () => {
	const state = await fixture("shortage");
	const steps = [];
	const admin = input => plugin.routes.admin.handler({ input, user }, {
		site: { url: site }, url: path => site + path, kv: state.kv, settings: state.settings,
		http: { async fetch(url, init) {
			const request = new Request(url, init);
			if (new URL(url).pathname === "/v1/transfers") {
				const { command } = await request.clone().json();
				steps.push(command.type);
				if (steps.length === 2) throw new Error("Dispatch not sent");
			}
			return state.handle(request);
		} },
	});
	vi.useFakeTimers({ toFake: ["Date"] });
	try {
		vi.setSystemTime(new Date(start));
		await admin({ type: "form_submit", action_id: "preview_location_move", values: {
			from_location_id: state.origin, to_location_id: destination, sku_id: skuId, quantity_value: "2",
		} });
		const { commandId } = await state.kv.get(intentKey);
		const action = action_id => admin({ type: "block_action", action_id, value: commandId });
		await action("confirm_location_move");
		const { transferId } = await state.kv.get(intentKey);
		expect(transferId).toBeTruthy();
		await runInDurableObject(state.pool, async (_, { storage }) => {
			const store = createCloudflareSqliteInventoryStore({ storage, poolId: state.poolId });
			await localStore(store, state.poolId, "site_move_shortage").move(skuId, state.origin, "each", "-2", "Damaged stock");
		});
		const blocked = await action("retry_location_move");
		const banner = blocked.blocks.find(block => block.type === "banner");
		expect(banner.title).toBe("Location move rejected");
		expect(blocked.blocks).toContainEqual({ type: "context", text: transferId });
		expect(banner.description).toContain("did not release");
		expect((await admin({ type: "page_load", page: "/inventory" })).blocks).toEqual(blocked.blocks);
		await action("clear_location_move_result");
		expect(steps).toEqual(["transfer.create", "transfer.dispatch", "transfer.dispatch"]);
		expect(await transferReceiptTypes(state.handle)).toEqual(["transfer.create"]);
		expect(await readStocks(state)).toMatchObject({
			origin: { onHand: 1, available: -1, outgoingTransferCommitted: 2 },
			destination: { onHand: 0, expected: 2, inTransit: 0 },
		});
	} finally { vi.useRealTimers(); }
});

test.each([
	["same-day", sameDay, "reply-lost"],
	["after-midnight", nextDay, "reply-lost"],
	["not-delivered", nextDay, "request-lost"],
	["confirm-next-day", nextDay, null],
	["legacy-no-date", nextDay, "reply-lost"],
	["legacy-with-transfer", nextDay, "dispatch-reply-lost"],
])("location move preserves original command dates (%s)", async (lane, retryAt, loss) => {
	const state = await fixture(lane);
	const steps = [];
	const admin = async input => plugin.routes.admin.handler({ input, user }, {
		site: { url: site }, url: path => site + path, kv: state.kv, settings: state.settings,
		http: { async fetch(url, init) {
			const request = new Request(url, { ...init, redirect: "manual" });
			if (new URL(url).pathname !== "/v1/transfers") return state.handle(request);
			const body = await request.clone().json();
			const first = steps.length === 0;
			const row = { command: body.command, http: null, outcome: null };
			steps.push(row);
			if (loss === "request-lost" && first) throw new Error("Fixture transport did not send the first request");
			const response = await state.handle(request);
			const result = await response.clone().json();
			Object.assign(row, { http: response.status, outcome: result.code ?? result.outcome });
			if ((loss === "reply-lost" && first) || (loss === "dispatch-reply-lost" && steps.length === 2)) {
				throw new Error("Fixture transport dropped the committed reply");
			}
			return response;
		} },
	});
	vi.useFakeTimers({ toFake: ["Date"] });
	try {
		vi.setSystemTime(new Date(start));
		const preview = await admin({ type: "form_submit", action_id: "preview_location_move", values: {
			from_location_id: state.origin, to_location_id: destination, sku_id: skuId, quantity_value: "2",
		} });
		expect(preview.blocks.find(block => block.type === "banner")?.title).toBe("Confirm location move");
		const { commandId } = await state.kv.get(intentKey);
		const action = action_id => admin({ type: "block_action", action_id, value: commandId });
		if (!loss) vi.setSystemTime(new Date("2026-11-30T00:01:00Z")); // Confirm after midnight, before preview expiry.
		const first = await action("confirm_location_move");
		const beforeRetry = await readStocks(state);
		let result = first;
		if (loss) {
			expect(first.blocks.find(block => block.type === "banner")?.title).toBe("Location move outcome unknown / pending");
			expect(beforeRetry.origin).toMatchObject({
				onHand: loss === "dispatch-reply-lost" ? 1 : 3,
				available: loss === "request-lost" ? 3 : 1,
			});
			expect(beforeRetry.destination).toMatchObject({ onHand: 0, expected: loss === "reply-lost" ? 2 : 0 });
			if (lane.startsWith("legacy-")) {
				const { value: { planningDate, ...legacy }, revision } = await state.kv.getVersioned(intentKey);
				expect(planningDate).toBe("2026-11-29");
				expect((await state.kv.compareAndSet(intentKey, revision, legacy)).applied).toBe(true);
			}
			vi.setSystemTime(new Date(retryAt));
			result = await action("retry_location_move");
		}
		const after = await readStocks(state);
		const receipts = await transferReceiptTypes(state.handle);
		const title = result.blocks.find(block => block.type === "banner")?.title;
		if (lane === "legacy-no-date") {
			expect(title).toBe("Location move needs review");
			expect(steps).toHaveLength(1);
			expect(await state.kv.get(intentKey)).toMatchObject({ status: "pending", commandId });
			expect(after).toEqual(beforeRetry);
			expect(receipts).toEqual(["transfer.create"]);
			return;
		}
		expect(title).toBe("Location move committed");
		expect(steps[0].command.payload.expectedDispatchDate).toBe(loss ? "2026-11-29" : "2026-11-30");
		if (loss === "dispatch-reply-lost") expect(steps[2].command).toEqual(steps[1].command);
		else if (loss) expect(steps[1].command).toEqual(steps[0].command);
		expect(after.origin).toEqual({ onHand: 1, available: 1, outgoingTransferCommitted: 0, expected: 0, inTransit: 0 });
		expect(after.destination).toEqual({ onHand: 2, available: 2, outgoingTransferCommitted: 0, expected: 0, inTransit: 0 });
		expect(receipts).toEqual(["transfer.create", "transfer.dispatch", "transfer.receive"]);
	} finally { vi.useRealTimers(); }
});
