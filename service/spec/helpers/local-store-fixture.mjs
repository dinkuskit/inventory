import { createLocalSingleStoreInventory } from "../../src/features/local-store/index.ts";
import { COMMAND_SCHEMA, OPENING_BALANCE_PREVIEW_INPUT_SCHEMA } from "../../src/domain/opening-balance.ts";
import { STOCK_ADJUSTMENT_PREVIEW_INPUT_SCHEMA } from "../../src/features/stock-adjustment/index.ts";

export function fixture(store, poolId = "pool_local", siteId = "site_local") {
	const context = { siteId, poolId };
	const execution = { principal: { kind: "human", id: "operator", displayName: "Operator", surface: "emdash" } };
	const api = createLocalSingleStoreInventory({ store, ...context });
	const command = (type, payload, locationId) => ({
		schema: COMMAND_SCHEMA, commandId: crypto.randomUUID(), type, payload, references: [],
		context: locationId ? { ...context, locationId } : context,
	});
	async function location(name) {
		const result = await api.createLocation(command("location.create", { name }), execution);
		return result.receipt.effect.after.locationId;
	}
	const register = (sku, unit) => command("sku.register", { sku, displayNameIfNew: sku, unit });
	const binding = defaultFulfillmentLocationId => ({ providerRef: "local", poolId, defaultFulfillmentLocationId });
	const port = locationId => api.checkoutInventoryPort({ ...execution, binding: binding(locationId) });
	const stock = async (skuId, locationId) => (await api.readSkuStock({
		poolId, skuId, scope: { kind: "location", locationId },
	})).stock;
	function movement(skuId, locationId, unit, value, note, references = []) {
		const quantity = { value, unit };
		return {
			context: { ...context, locationId }, references,
			...(note ? {
				schema: STOCK_ADJUSTMENT_PREVIEW_INPUT_SCHEMA, type: "stock.adjust",
				payload: { skuId, delta: quantity }, reason: { note },
			} : {
				schema: OPENING_BALANCE_PREVIEW_INPUT_SCHEMA, type: "stock.opening_balance",
				payload: { skuId, quantity }, reason: { code: "physical_count", note: "Counted" },
			}),
		};
	}
	async function prepare(input) {
		const opening = input.type === "stock.opening_balance";
		const preview = await (opening ? api.previewOpeningBalance : api.previewStockAdjustment)(input, execution);
		const { skuId, locationId, balanceBefore } = preview.effect;
		const commit = {
			...input, schema: COMMAND_SCHEMA, commandId: crypto.randomUUID(),
			expectedVersions: [{ skuId, locationId, version: balanceBefore.version }],
		};
		return (target = api) => (opening ? target.confirmOpeningBalance : target.confirmStockAdjustment)(
			preview.confirmation.value, commit, execution,
		);
	}
	async function move(...args) {
		const confirm = await prepare(movement(...args));
		const result = await confirm();
		if (result.outcome !== "committed") throw new Error(result.code);
		return result.receipt;
	}
	return { api, poolId, context, execution, command, location, register, binding, port, stock, movement, prepare, move };
}
