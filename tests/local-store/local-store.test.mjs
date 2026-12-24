import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	MANAGED_SKU_UNIT, MANAGED_SKU_UNITS, convertInboundPackQuantity,
	createLocalSingleStoreInventory, normalizeStockRequest,
} from "../../src/index.ts";
import { createLocalSqliteTestStore } from "../../src/storage/local-sqlite-test-store.ts";
import { fixture } from "../helpers/local-store-fixture.mjs";

async function setup(t) {
	const dir = await mkdtemp(join(tmpdir(), "inventory-local-"));
	const filePath = join(dir, "stock.sqlite");
	const store = createLocalSqliteTestStore({ filePath });
	t.after(async () => { store.close(); await rm(dir, { recursive: true }); });
	return { ...fixture(store), store };
}

test("supplier packs use an explicit positive exact multiplier only", () => {
	assert.equal(MANAGED_SKU_UNIT, "each");
	assert.deepEqual(MANAGED_SKU_UNITS, ["each", "g", "kg", "oz", "lb", "ml", "fl_oz", "l"]);
	const convert = (purchaseQuantity, purchaseUnit, stockUnitsPerPurchaseUnit, stockUnit) =>
		convertInboundPackQuantity({ purchaseQuantity, purchaseUnit, stockUnitsPerPurchaseUnit, stockUnit });
	assert.deepEqual(convert("3", "case", "24", "each"), { value: "72", unit: "each" });
	assert.deepEqual(convert("2.50", "bag", "1000", "g"), { value: "2500", unit: "g" });
	assert.deepEqual(convert("0.000000000000000001", "kg", "1000", "g"), { value: "0.000000000000001", unit: "g" });
	assert.equal(convert("9007199254740993.1", "box", "0.2", "oz").value, "1801439850948198.62");
	for (const bad of ["", "0", "-1", "1e3", 1.1]) {
		assert.throws(() => convert(bad, "bag", "1", "g"));
		assert.throws(() => convert("1", "bag", bad, "g"));
	}
	assert.throws(() => convert("1", " ", "1", "g"));
	assert.throws(() => convert("1", "box", "1", "bag"));
});

for (const unit of MANAGED_SKU_UNITS) {
	test(`${unit}: register, count, adjust, transfer, reserve, pack and deliver exactly`, async t => {
		const { api, poolId, execution, command, location, register, stock, move, port, binding } = await setup(t);
		const origin = await location("Receiving");
		const destination = await location("Fulfillment");
		const { inventorySkuId: skuId } = (await api.registerManagedSku(register("ITEM", unit), execution)).inventorySku;
		assert.equal((await api.listManagedSkus({ poolId }))[0].unit, unit);
		assert.deepEqual((await stock(skuId, origin)).onHand, { value: "0", unit });
		await move(skuId, origin, unit, "12.5");
		await move(skuId, origin, unit, "0.25", "Received");
		assert.deepEqual((await stock(skuId, origin)).onHand, { value: "12.75", unit });
		const create = {
			...command("transfer.create", {
				originLocationId: origin, destinationLocationId: destination, reference: null, note: null,
				expectedDispatchDate: "2026-01-01", expectedArrivalDate: "2026-01-02",
				lines: [{ skuId, quantity: { value: "2.75", unit } }],
			}), expectedVersions: [],
		};
		const wrong = structuredClone(create);
		wrong.commandId = crypto.randomUUID();
		wrong.payload.lines[0].quantity.unit = unit === "g" ? "kg" : "g";
		assert.equal((await api.executeStockTransferCommand(wrong, execution)).code, "sku_unit_mismatch");
		const { transferId } = (await api.executeStockTransferCommand(create, execution)).transfer;
		for (const [type, version] of [["transfer.dispatch", "1"], ["transfer.receive", "2"]]) {
			const result = await api.executeStockTransferCommand({
				...command(type, { transferId }), expectedVersions: [{ transferId, version }],
			}, execution);
			assert.equal(result.outcome, "committed");
		}
		assert.equal((await api.readStockTransfer({ poolId, transferId })).transfer.lines[0].quantity.unit, unit);
		assert.equal((await api.readStockTransferList({ poolId, view: "done", scope: { kind: "all_locations" } })).transfers.length, 1);
		assert.deepEqual((await stock(skuId, origin)).onHand, { value: "10", unit });
		const checkout = port(destination);
		const request = {
			binding: binding(destination), operationId: "checkout",
			requirements: ["0.1", "0.2"].map(quantity => ({ skuId, quantity, unit, allowBackorders: false })),
		};
		const held = await checkout.reserve(request);
		assert.equal(held.ticketIds.length, 1);
		assert.deepEqual(await checkout.reserve(request), held);
		assert.deepEqual((await stock(skuId, destination)).reserved, { value: "0.3", unit });
		const [reservationId] = held.ticketIds;
		const pack = command("stock.pack", { reservationId });
		const packed = await checkout.pack(pack);
		assert.equal(packed.outcome, "packed");
		assert.deepEqual(await checkout.pack(pack), packed);
		assert.equal((await checkout.deliver(command("stock.deliver", { reservationIds: held.ticketIds }))).outcome, "delivered");
		assert.deepEqual((await stock(skuId, destination)).onHand, { value: "2.45", unit });
		assert.deepEqual((await api.readSkuStock({ poolId, skuId, scope: { kind: "all_locations" } })).stock.available, { value: "12.45", unit });
	});
}

test("legacy each basket identity survives explicit exact quantities and adapter restart", async t => {
	const { store, api, execution, location, register, move, binding, port, stock } = await setup(t);
	const source = await location("Source");
	const { inventorySkuId: skuId } = (await api.registerManagedSku(register("SKU", "each"), execution)).inventorySku;
	await move(skuId, source, "each", "2");
	const line = { skuId, allowBackorders: false, quantity: 1 };
	const request = { operationId: "legacy", binding: binding(source), requirements: [line] };
	const explicit = { ...request, requirements: [{ ...line, unit: "each", quantity: "1.00" }] };
	assert.deepEqual(normalizeStockRequest(request), normalizeStockRequest(explicit));
	const held = await port(source).reserve(request);
	assert.equal(held.outcome, "reserved");
	const restarted = fixture(store).port(source);
	assert.deepEqual(await restarted.reserve(explicit), held);
	assert.equal((await stock(skuId, source)).reserved.value, "1");
	assert.equal(await restarted.release(explicit), "released");
});

test("unit conflicts, invalid bindings and mixed baskets fail before changing stock", async t => {
	const { api, context, execution, store, poolId, register, location, command, movement, move, port, binding, stock } = await setup(t);
	assert.throws(() => createLocalSingleStoreInventory({ store, ...context, siteId: " " }));
	assert.throws(() => createLocalSingleStoreInventory({ store, ...context, poolId: "" }));
	const request = register("SKU", "g");
	const first = await api.registerManagedSku(request, execution);
	const skuId = first.inventorySku.inventorySkuId;
	const mismatch = register("SKU", "kg");
	const rejected = await api.registerManagedSku(mismatch, execution);
	assert.equal(rejected.code, "sku_unit_mismatch");
	assert.deepEqual(await api.registerManagedSku(mismatch, execution), rejected);
	assert.equal((await api.registerManagedSku({ ...mismatch, commandId: request.commandId }, execution)).code, "command_id_conflict");
	assert.equal((await api.registerManagedSku(register("SKU", "g"), execution)).outcome, "existing");
	await assert.rejects(api.registerManagedSku(register("X", "box"), execution), /unit/);
	for (const changed of [{ siteId: "foreign" }, { poolId: "foreign" }]) {
		await assert.rejects(api.registerManagedSku({ ...request, context: { ...context, ...changed } }, execution), /unauthorized_context/);
		await assert.rejects(api.listManagedSkus({ poolId, ...changed }), /unauthorized_context/);
	}
	const source = await location("Source");
	await assert.rejects(api.previewOpeningBalance(movement(skuId, source, "kg", "1"), execution), { code: "sku_unit_mismatch" });
	await move(skuId, source, "g", "1");
	await assert.rejects(api.previewStockAdjustment(movement(skuId, source, "kg", "1", "Count"), execution), { code: "sku_unit_mismatch" });
	assert.throws(() => api.checkoutInventoryPort({ ...execution, binding: { ...binding(source), poolId: "other" } }), /unauthorized_context/);
	assert.throws(() => api.checkoutInventoryPort({ ...execution, binding: binding(source), siteId: "other" }), /unauthorized_context/);
	const checkout = port(source);
	const line = { skuId, unit: "g", quantity: "0.2", allowBackorders: false };
	const basket = { operationId: "hold", binding: binding(source), requirements: [line] };
	assert.throws(() => normalizeStockRequest({ ...basket, requirements: [line, { ...line, unit: "kg" }] }));
	assert.equal(await checkout.reserve({ ...basket, requirements: [{ ...line, unit: "kg" }] }), "rejected");
	assert.equal(await checkout.reserve(basket), "rejected");
	assert.deepEqual((await stock(skuId, source)).available, { value: "1", unit: "g" });
	const { ticketIds: [reservationId] } = await checkout.reserve({ ...basket, operationId: "new" });
	assert.equal((await checkout.packSome(command("stock.pack_some", { reservationId, quantity: { value: "0.1", unit: "kg" } }))).code, "sku_unit_mismatch");
	const other = fixture(store, poolId, "other_site");
	await assert.rejects(other.port(source).pack(other.command("stock.pack", { reservationId })), /unauthorized_ticket/);
	assert.equal((await stock(skuId, source)).reserved.value, "0.2");
});
