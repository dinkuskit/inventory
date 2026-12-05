import assert from "node:assert/strict";
import { test } from "node:test";

import { EXIT, runCli } from "../../src/cli/kernel.mjs";
import { spec } from "../../src/cli/spec.mjs";

const poolId = "pool_demo";
const skuId = "sku_keychain";
const otherSkuId = "sku_patch";
const locationId = "location_north";
const quantity = (value) => ({ value, unit: "each" });
const stock = (onHand, reserved, available, expected, inTransit) => ({
	onHand: quantity(onHand), reserved: quantity(reserved), available: quantity(available),
	expected: quantity(expected), inTransit: quantity(inTransit),
	outgoingTransferCommitted: quantity("0"),
});
const north = stock("0.1", "0", "0.1", "0.25", "0");
const south = stock("0.2", "0.025", "0.175", "0.25", "0.125");
const aggregate = {
	outcome: "found", poolId, skuId, scope: { kind: "all_locations" },
	stock: stock("0.3", "0.025", "0.275", "0.5", "0.125"),
	locations: [{ locationId, stock: north }, { locationId: "location_south", stock: south }],
};
const empty = stock("0", "0", "0", "0", "0");
const otherAggregate = { ...aggregate, skuId: otherSkuId, stock: empty, locations: aggregate.locations.map((row) => ({ ...row, stock: empty })) };

async function run(args) {
	let stdout = "";
	let stderr = "";
	const calls = [];
	const exit = await runCli(spec, {
		argv: ["--site", "site_demo", ...args],
		env: { DINKUS_INVENTORY_TOKEN: "test-only", DINKUS_INVENTORY_ENDPOINT: "https://inventory.example.test" },
		stdout: { write: (chunk) => { stdout += chunk; } },
		stderr: { write: (chunk) => { stderr += chunk; } },
		async fetchImpl(url, init) {
			const { pathname, searchParams } = new URL(url);
			assert.equal(init.method, "GET");
			calls.push(pathname);
			if (pathname === "/v1/status") return Response.json({ status: "ready", operation: { poolId } });
			if (pathname === "/v1/skus") return Response.json({ skus: [{ inventorySkuId: skuId }, { inventorySkuId: otherSkuId }] });
			if (pathname === "/v1/locations") return Response.json({ locations: [{ locationId, status: "active" }] });
			if (pathname === "/v1/stock") {
				const requestedSku = searchParams.get("sku_id");
				if (searchParams.has("location_id")) {
					assert.equal(searchParams.get("location_id"), locationId);
					return Response.json({ balance: { outcome: "found", balance: { locationId, ...north, version: "4" } } });
				}
				return Response.json({ stock: requestedSku === skuId ? aggregate : otherAggregate });
			}
			assert.fail(`Unexpected request: ${pathname}`);
		},
	});
	assert.equal(exit, EXIT.ok, stderr);
	assert.equal(stderr, "");
	return { stdout, calls };
}

const rows = (stdout) => stdout.trimEnd().split("\n").slice(1).map((row) => row.split(/ {2,}/));
const total = [skuId, "All locations", "0.3 each", "0.025 each", "0.275 each", "0.5 each", "0.125 each"];

test("human stock show displays the canonical total before the location breakdown", async () => {
	const { stdout, calls } = await run(["stock", "show", skuId]);
	assert.deepEqual(rows(stdout), [
		total,
		[skuId, "location_north", "0.1 each", "0 each", "0.1 each", "0.25 each", "0 each"],
		[skuId, "location_south", "0.2 each", "0.025 each", "0.175 each", "0.25 each", "0.125 each"],
	]);
	assert.deepEqual(calls, ["/v1/status", "/v1/stock"]);
});

test("human stock list groups a total with each SKU without adding requests", async () => {
	const { stdout, calls } = await run(["stock", "list"]);
	assert.deepEqual(rows(stdout).map((row) => row.slice(0, 3)), [
		total.slice(0, 3), [skuId, "location_north", "0.1 each"], [skuId, "location_south", "0.2 each"],
		[otherSkuId, "All locations", "0 each"], [otherSkuId, "location_north", "0 each"], [otherSkuId, "location_south", "0 each"],
	]);
	assert.deepEqual(calls, ["/v1/status", "/v1/skus", "/v1/stock", "/v1/stock"]);
});

test("one-location output and the existing JSON and plain records are unchanged", async () => {
	const scoped = await run(["--location", locationId, "stock", "show", skuId]);
	assert.deepEqual(rows(scoped.stdout), [[skuId, locationId, "0.1 each", "0 each", "0.1 each", "0.25 each", "0 each", "4"]]);
	const json = await run(["stock", "show", skuId, "--json"]);
	assert.deepEqual(JSON.parse(json.stdout).data, aggregate);
	const list = await run(["stock", "list", "--json"]);
	assert.deepEqual(JSON.parse(list.stdout).data.stock.map((row) => [row.skuId, row.locationId]), [
		[skuId, "location_north"], [skuId, "location_south"], [otherSkuId, "location_north"], [otherSkuId, "location_south"],
	]);
	for (const [command, size] of [[["show", skuId], 2], [["list"], 4]]) {
		const plain = await run(["stock", ...command, "--plain"]);
		assert.equal(plain.stdout.trimEnd().split("\n").length, size);
		assert.doesNotMatch(plain.stdout, /All locations/);
	}
});
