import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { expect, it, vi } from "vitest";
import { initializeCloudflareInventorySchema } from "../../src/cloudflare/schema.ts";
import { createCloudflareSqliteInventoryStore } from "../../src/storage/cloudflare-sqlite-inventory-store.ts";
import { fixture } from "../helpers/local-store-fixture.mjs";

it("one pool, no network: atomic checkout, fulfillment, quarantined returns and durable lot history", async () => {
	const poolId = "pool_local_fulfillment";
	const pool = env.INVENTORY_POOLS.getByName(poolId);
	await runInDurableObject(pool, async (_instance, { storage }) => {
		const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Network disabled"));
		try {
			const connect = () => fixture(createCloudflareSqliteInventoryStore({ storage, poolId }), poolId);
			const { api, context, execution, command, location, stock, move, register, binding, port, prepare, movement } = connect();
			const source = await location("Fulfillment");
			const returns = await location("Returns");
			const spare = await location("Spare");
			await api.renameLocation(command("location.rename", { name: "Storage" }, spare), execution);
			await api.archiveLocation(command("location.archive", {}, spare), execution);
			expect((await api.listLocations({ poolId, status: "archived" })).locations[0].name).toBe("Storage");
			await api.restoreLocation(command("location.restore", {}, spare), execution);
			expect((await api.listLocations({ poolId, status: "active" })).locations).toHaveLength(3);
			const lines = [];
			for (const unit of ["g", "ml"]) {
				const { inventorySkuId: skuId } = (await api.registerManagedSku(register(`ITEM-${unit}`, unit), execution)).inventorySku;
				const key = { poolId, skuId, locationId: source };
				expect((await api.readOpeningBalanceEligibility(key)).sku.unit).toBe(unit);
				await move(skuId, source, unit, "1.5");
				expect((await api.readSkuLocationBalance(key)).balance.onHand).toEqual({ unit, value: "1.5" });
				lines.push({ skuId, unit, quantity: "1.25", allowBackorders: false });
			}
			const checkout = port(source);
			const request = { operationId: "checkout", requirements: lines, binding: binding(source) };
			const [first, second] = lines;
			const failed = { ...request, operationId: "short", requirements: [first, { ...second, quantity: "2" }] };
			expect(await checkout.reserve(failed)).toBe("rejected");
			expect(await checkout.reserve({ ...request, binding: binding(returns) })).toBe("rejected");
			for (const line of lines) expect((await stock(line.skuId, source)).reserved.value).toBe("0");
			const held = await checkout.reserve(request);
			expect(held.ticketIds).toHaveLength(2);
			expect(await connect().port(source).reserve(request)).toEqual(held);
			for (const line of lines) expect((await stock(line.skuId, source)).available.value).toBe("0.25");
			expect(await checkout.release(request)).toBe("released");
			expect(await checkout.reserve(request)).toBe("rejected");
			for (const line of lines) expect((await stock(line.skuId, source)).available.value).toBe("1.5");

			const attempts = await Promise.all(["a", "b"].map(operationId => connect().port(source).reserve({ ...request, operationId })));
			expect(attempts.filter(result => result === "rejected")).toHaveLength(1);
			const { ticketIds } = attempts.find(result => result.outcome === "reserved");
			const ticket = { reservationId: ticketIds[0] };
			const partial = await checkout.packSome(command("stock.pack_some", { ...ticket, quantity: { unit: "g", value: "0.25" } }));
			expect(partial.reservation.quantity).toEqual({ unit: "g", value: "1" });
			expect((await checkout.unpack(command("stock.unpack", ticket))).outcome).toBe("unpacked");
			const pack = command("stock.pack_all", { reservationIds: ticketIds });
			await expect(checkout.packAll({ ...pack, context: { ...context, siteId: "other" } })).rejects.toThrow("unauthorized_context");
			expect((await checkout.packAll(pack)).outcome).toBe("packed_all");
			expect((await checkout.deliver(command("stock.deliver", { reservationIds: ticketIds }))).outcome).toBe("delivered");
			expect((await checkout.undoDeliver(command("stock.undo_deliver", ticket))).outcome).toBe("undelivered");
			const { skuId } = first;
			await move(skuId, returns, "g", "0");
			const lot = { kind: "lot", id: "LOT-001" };
			const confirm = await prepare(movement(skuId, returns, "g", "1.25", "Return to quarantine", [lot]));
			const receipt = await confirm();
			expect(await confirm(connect().api)).toEqual(receipt);
			await move(skuId, returns, "g", "-0.25", "Damaged", [lot]);
			const history = await connect().api.readReceiptHistory({ poolId, scope: { kind: "location", locationId: returns } });
			expect(history.receipts.filter(r => r.type === "stock.adjust").map(r => r.references)).toEqual([[lot], [lot]]);
			expect((await stock(skuId, returns)).onHand.value).toBe("1");
			expect((await stock(skuId, source)).onHand.value).toBe("0.25");
			expect(await checkout.reserve({ ...request, operationId: "isolated", requirements: [first] })).toBe("rejected");
			expect(fetch).not.toHaveBeenCalled();
		} finally { fetch.mockRestore(); }
	});
});

it("unpack cannot restore a hold at an archived location, even on retry after restore", async () => {
	const poolId = "pool_unpack_archive";
	await runInDurableObject(env.INVENTORY_POOLS.getByName(poolId), async (_instance, { storage }) => {
		const connect = () => fixture(createCloudflareSqliteInventoryStore({ storage, poolId }), poolId);
		const { api, execution, command, location, register, move, stock, port, binding } = connect();
		const source = await location("Pop-up");
		const { inventorySkuId: skuId } = (await api.registerManagedSku(register("ITEM", "each"), execution)).inventorySku;
		await move(skuId, source, "each", "2");
		const checkout = port(source);
		const { ticketIds: [reservationId] } = await checkout.reserve({
			operationId: "order", binding: binding(source), requirements: [{ skuId, quantity: 2, allowBackorders: false }],
		});
		expect((await checkout.pack(command("stock.pack", { reservationId }))).outcome).toBe("packed");
		const empty = await stock(skuId, source);
		expect((await api.archiveLocation(command("location.archive", {}, source), execution)).outcome).toBe("committed");
		const unpack = command("stock.unpack", { reservationId });
		const rejected = await checkout.unpack(unpack);
		expect(rejected).toMatchObject({ outcome: "rejected", code: "location_not_active" });

		await api.restoreLocation(command("location.restore", {}, source), execution);
		const restarted = connect().port(source);
		expect(await restarted.unpack(unpack)).toEqual(rejected);
		expect(await stock(skuId, source)).toEqual(empty);
		expect((await restarted.unpack(command("stock.unpack", { reservationId }))).outcome).toBe("unpacked");
		const restored = await stock(skuId, source);
		expect([restored.onHand.value, restored.reserved.value]).toEqual(["2", "2"]);
	});
});

it("widens a populated each-only v9 registry once, preserving command, identity, balance and history", async () => {
	const poolId = "pool_local_legacy";
	const pool = env.INVENTORY_POOLS.getByName(poolId);
	await runInDurableObject(pool, async (_instance, { storage }) => {
		const sql = statement => storage.sql.exec(statement).toArray();
		const { api, execution, register, move, location, stock } = fixture(createCloudflareSqliteInventoryStore({ storage, poolId }), poolId);
		const source = await location("Source");
		const command = register("LEGACY", "each");
		const original = await api.registerManagedSku(command, execution);
		const skuId = original.inventorySku.inventorySkuId;
		await move(skuId, source, "each", "4");
		const [table] = sql("SELECT sql FROM sqlite_schema WHERE name = 'inventory_skus'");
		sql("ALTER TABLE inventory_skus RENAME TO fixture_skus");
		sql(table.sql.replace(/CHECK \(unit IN \([^)]+\)\)/u, "CHECK (unit = 'each')"));
		sql("INSERT INTO inventory_skus SELECT * FROM fixture_skus");
		sql("DROP TABLE fixture_skus");
		const before = await api.listManagedSkus({ poolId });
		initializeCloudflareInventorySchema(storage);
		expect(await api.listManagedSkus({ poolId })).toEqual(before);
		expect(await api.registerManagedSku(command, execution)).toEqual(original);
		expect((await stock(skuId, source)).onHand).toEqual({ value: "4", unit: "each" });
		expect((await api.registerManagedSku(register("NEW", "kg"), execution)).outcome).toBe("registered");
		initializeCloudflareInventorySchema(storage);
		expect(sql("SELECT version FROM inventory_schema_migrations")).toEqual([{ version: 10 }]);
		expect((await api.listManagedSkus({ poolId })).map(s => s.unit).sort()).toEqual(["each", "kg"]);
	});
});
