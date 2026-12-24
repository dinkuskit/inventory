import { env } from "cloudflare:workers";
import { describe, it } from "vitest";

const principal = Object.freeze({
	kind: "human",
	id: "account_boundary",
	displayName: "Site Administrator",
	surface: "emdash",
});

describe("worker command boundary", () => {
	it("returns invalid_command for an adjustment preview the decimal parser rejects", async ({ expect }) => {
		const poolId = "pool_adjust_preview_boundary";
		const stub = env.INVENTORY_POOLS.getByName(poolId);
		const input = {
			schema: "dinkuskit.inventory.stock-adjustment-preview-input/v1",
			type: "stock.adjust",
			context: { siteId: "site_test", poolId, locationId: "location_north" },
			payload: { skuId: "sku_hat", delta: { value: "0", unit: "each" } },
			reason: { note: "Shelf count" },
			references: [],
		};

		await expect(stub.previewStockAdjustment(input, { principal })).resolves.toEqual({
			ok: false,
			error: "invalid_command",
			message: "payload.delta.value must not be zero.",
		});
		await expect(stub.previewStockAdjustment({
			...input,
			payload: { skuId: "sku_hat", delta: { value: "foo", unit: "each" } },
		}, { principal })).resolves.toEqual({
			ok: false,
			error: "invalid_command",
			message: "payload.delta.value must be an exact signed decimal string.",
		});
	});

	it("returns invalid_command when an opening confirmation names a different SKU", async ({ expect }) => {
		const poolId = "pool_opening_confirm_boundary";
		const stub = env.INVENTORY_POOLS.getByName(poolId);
		const command = {
			schema: "dinkuskit.inventory.command/v1",
			commandId: "cmd_opening_boundary",
			type: "stock.opening_balance",
			context: { siteId: "site_test", poolId, locationId: "location_north" },
			payload: { skuId: "sku_hat", quantity: { value: "5", unit: "each" } },
			reason: { code: "physical_count", note: "Reviewed opening count" },
			references: [],
			expectedVersions: [
				{ skuId: "sku_other", locationId: "location_north", version: "0" },
			],
		};

		await expect(stub.confirmOpeningBalance(
			"confirm_opening_boundary",
			command,
			{ principal },
		)).resolves.toEqual({
			ok: false,
			error: "invalid_command",
			message: "expectedVersions must name the command SKU-location.",
		});
	});
});
