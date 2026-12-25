import type { DisplaySettings, InventoryErrorCode, InventoryRowDto } from "../admin-contract/index.ts";
import type { COMMAND_RESULT_SCHEMA, RECEIPT_SCHEMA, CommandPrincipal } from "./opening-balance.ts";

export type SkuAdminReceipt = {
	schema: typeof RECEIPT_SCHEMA;
	type: "sku.display" | "sku.archive";
	status: "committed";
	commandId: string;
	commandDigest: string;
	receiptId: string;
	committedAt: string;
	context: { siteId: string; poolId: string; locationId: string };
	principal: CommandPrincipal;
	reason: { note: string };
	effect: { skuId: string; sku: string; before: DisplaySettings; after: DisplaySettings | null };
};

export type SkuAdminResult = { schema: typeof COMMAND_RESULT_SCHEMA; commandId: string } & (
	| { outcome: "committed"; receipt: SkuAdminReceipt }
	| { outcome: "rejected"; code: InventoryErrorCode; message: string; currentRow?: InventoryRowDto }
);
