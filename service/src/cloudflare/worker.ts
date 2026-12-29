import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import { createExecuteLocationCommand, createListLocations } from "../application/location-registry.ts";
import type { AccountPrincipal, Operation, ProvisionResult } from "../features/hosted-onboarding/index.ts";

import {
	createReadReceiptHistory,
	createReadOpeningBalanceEligibility,
	createReadSkuLocationBalance,
	createReadSkuStock,
} from "../application/read-inventory.ts";
import {
	normalizeReadSkuLocationBalanceInput,
	normalizeReadSkuStockInput,
	type ReadSkuLocationBalanceInput,
	type ReadSkuStockInput,
	type SkuStockReadResult,
	type SkuLocationBalanceReadResult,
} from "../domain/inventory-read.ts";
import {
	InvalidStockAdjustmentCommandError,
	StockAdjustmentConfirmationError,
	StockAdjustmentPreviewError,
	createConfirmStockAdjustment,
	createPreviewStockAdjustment,
	type AdjustStockCommandV1,
	type ConfirmStockAdjustmentExecution,
	type PreviewStockAdjustmentExecution,
	type PreviewStockAdjustmentInputV1,
	type StockAdjustmentPreviewV1,
	type StockAdjustmentResult,
} from "../features/stock-adjustment/index.ts";
import {
	OpeningBalanceConfirmationError,
	OpeningBalancePreviewError,
	createConfirmOpeningBalance,
	createPreviewOpeningBalance,
	type ConfirmOpeningBalanceExecution,
	type PreviewOpeningBalanceExecution,
} from "../application/preview-confirm-opening-balance.ts";
import {
	InvalidOpeningBalanceCommandError,
	normalizeCommandPrincipal,
	type CommandPrincipal,
	type OpeningBalancePreviewV1,
	type OpeningBalanceResult,
	type PreviewOpeningBalanceInputV1,
	type SetOpeningBalanceCommandV1,
} from "../domain/opening-balance.ts";
import {
	createRegisterManagedSku,
	type RegisterManagedSkuCommandV1,
	type RegisterManagedSkuResult,
} from "../features/managed-sku/index.ts";
import {
	createPackAllStock,
	createPackStock,
	digestStockReservationCommand,
	executePackAllStockInTransaction,
	executePackStockInTransaction,
	normalizePackAllStockCommand,
	normalizePackStockCommand,
	type PackAllStockCommandV1,
	type PackStockCommandV1,
	type StockReservationResult,
} from "../features/stock-reservation/index.ts";
import {
	createExecuteStockTransferCommand,
	type StockTransferCommandV1,
	type StockTransferResult,
} from "../features/stock-transfer/index.ts";
import {
	InvalidCheckoutHoldRequestError,
	checkoutTicketSiteId,
	createConsumeCheckoutHold,
	createPinCheckoutHold,
	createReleaseCheckoutHold,
	markLinkedCheckoutHoldsConsumedForTickets,
	negotiateCheckoutHoldCapabilities,
	type CheckoutHoldCapabilitiesResponse,
	type CheckoutHoldConsumeResult,
	type CheckoutHoldExecution,
	type CheckoutHoldPinResult,
	type CheckoutHoldReleaseResult,
} from "../features/checkout-inventory/index.ts";
import { createCloudflareSqliteInventoryStore } from "../storage/cloudflare-sqlite-inventory-store.ts";
import {
	initializeCloudflareInventorySchema,
	readCloudflareInventoryRecordCounts,
	readCloudflareInventorySchemaStatus,
	type CloudflareInventoryRecordCounts,
	type CloudflareInventorySchemaStatus,
} from "./schema.ts";

export interface InventoryWorkerEnv {
	INVENTORY_POOLS: DurableObjectNamespace<InventoryPool>;
}

export type InventoryInspection = Readonly<{
	schema: CloudflareInventorySchemaStatus;
	balance: SkuLocationBalanceReadResult;
	recordCounts: CloudflareInventoryRecordCounts;
}>;

export class InventoryPool extends DurableObject<InventoryWorkerEnv> {
	constructor(ctx: DurableObjectState, env: InventoryWorkerEnv) {
		super(ctx, env);
		ctx.blockConcurrencyWhile(async () => {
			initializeCloudflareInventorySchema(ctx.storage);
		});
	}

	async schemaStatus(): Promise<CloudflareInventorySchemaStatus> {
		return readCloudflareInventorySchemaStatus(this.ctx.storage);
	}

	/** Internal service RPC; public callers must pass the hosted authorization boundary. */
	async provisionFirstLocation(operation: Operation, principal: AccountPrincipal): Promise<ProvisionResult> {
		const store = createCloudflareSqliteInventoryStore({ storage: this.ctx.storage, poolId: operation.poolId });
		const execute = createExecuteLocationCommand({ store, now: () => new Date(), createLocationId: () => `location_${operation.operationId}`, createReceiptId: () => crypto.randomUUID() });
		const result = await execute({ schema: "dinkuskit.inventory.command/v1", type: "location.create", commandId: operation.commandId, context: { poolId: operation.poolId, siteId: operation.originSiteId }, payload: { name: operation.locationName }, references: [] }, { principal: { kind: "human", id: principal.accountId, displayName: "DinkusKit account administrator", surface: "emdash" } });
		return result.outcome === "committed" ? { outcome: "committed", locationId: result.receipt.effect.after.locationId } : { outcome: "rejected", code: result.code };
	}

	async listLocations(poolId: string) {
		const store = createCloudflareSqliteInventoryStore({ storage: this.ctx.storage, poolId });
		return createListLocations({ store })({ poolId, status: "active" });
	}

	async listManagedSkus(poolId: string) {
		const store = createCloudflareSqliteInventoryStore({ storage: this.ctx.storage, poolId });
		const skus = await store.listManagedSkus({ poolId });
		return {
			skus: skus.map((sku) => ({
				inventorySkuId: sku.inventorySkuId,
				sku: sku.sku,
				displayName: sku.displayName,
				unit: sku.unit,
			})),
		};
	}

	async registerManagedSku(
		command: RegisterManagedSkuCommandV1,
		principal: AccountPrincipal,
	): Promise<RegisterManagedSkuResult> {
		const store = createCloudflareSqliteInventoryStore({
			storage: this.ctx.storage,
			poolId: command.context.poolId,
		});
		return createRegisterManagedSku({
			store,
			now: () => new Date(),
			createInventorySkuId: () => `inventory_sku_${crypto.randomUUID()}`,
		})(command, {
			principal: {
				kind: "human",
				id: principal.accountId,
				displayName: "Site Administrator",
				surface: "emdash",
			},
		});
	}

	async readSkuLocationBalance(
		input: ReadSkuLocationBalanceInput,
	): Promise<SkuLocationBalanceReadResult> {
		const key = normalizeReadSkuLocationBalanceInput(input);
		const store = createCloudflareSqliteInventoryStore({
			storage: this.ctx.storage,
			poolId: key.poolId,
		});
		return createReadSkuLocationBalance({ store })(key);
	}

	async readOpeningBalanceEligibility(input: ReadSkuLocationBalanceInput) {
		const key = normalizeReadSkuLocationBalanceInput(input);
		const store = createCloudflareSqliteInventoryStore({ storage: this.ctx.storage, poolId: key.poolId });
		return createReadOpeningBalanceEligibility({ store })(key);
	}

	async readSkuStock(input: ReadSkuStockInput): Promise<SkuStockReadResult> {
		const query = normalizeReadSkuStockInput(input);
		const store = createCloudflareSqliteInventoryStore({
			storage: this.ctx.storage,
			poolId: query.poolId,
		});
		return createReadSkuStock({ store })(query);
	}

	async previewStockAdjustment(
		input: PreviewStockAdjustmentInputV1,
		execution: PreviewStockAdjustmentExecution,
	): Promise<{ ok: true; preview: StockAdjustmentPreviewV1 } | { ok: false; error: string; message: string }> {
		const store = createCloudflareSqliteInventoryStore({
			storage: this.ctx.storage,
			poolId: input.context.poolId,
		});
		try {
			const preview = await createPreviewStockAdjustment({
				store,
				now: () => new Date(),
				createConfirmation: () => crypto.randomUUID(),
			})(input, execution);
			return { ok: true, preview };
		} catch (error) {
			if (error instanceof StockAdjustmentPreviewError) {
				return { ok: false, error: error.code, message: error.message };
			}
			if (error instanceof InvalidStockAdjustmentCommandError) {
				return { ok: false, error: "invalid_command", message: error.message };
			}
			throw error;
		}
	}

	async previewOpeningBalance(
		input: PreviewOpeningBalanceInputV1,
		execution: PreviewOpeningBalanceExecution,
	): Promise<{ ok: true; preview: OpeningBalancePreviewV1 } | { ok: false; error: string; message: string }> {
		const store = createCloudflareSqliteInventoryStore({ storage: this.ctx.storage, poolId: input.context.poolId });
		try {
			return { ok: true, preview: await createPreviewOpeningBalance({
				store, now: () => new Date(), createConfirmation: () => crypto.randomUUID(),
			})(input, execution) };
		} catch (error) {
			if (error instanceof OpeningBalancePreviewError) return { ok: false, error: error.code, message: error.message };
			throw error;
		}
	}

	async confirmOpeningBalance(
		confirmation: string,
		command: SetOpeningBalanceCommandV1,
		execution: ConfirmOpeningBalanceExecution,
	): Promise<{ ok: true; result: OpeningBalanceResult } | { ok: false; error: string; message: string }> {
		const store = createCloudflareSqliteInventoryStore({ storage: this.ctx.storage, poolId: command.context.poolId });
		try {
			return { ok: true, result: await createConfirmOpeningBalance({
				store, now: () => new Date(), createReceiptId: () => crypto.randomUUID(),
			})(confirmation, command, execution) };
		} catch (error) {
			if (error instanceof OpeningBalanceConfirmationError) return { ok: false, error: error.code, message: error.message };
			if (error instanceof InvalidOpeningBalanceCommandError) {
				return { ok: false, error: "invalid_command", message: error.message };
			}
			throw error;
		}
	}

	async confirmStockAdjustment(
		confirmation: string,
		command: AdjustStockCommandV1,
		execution: ConfirmStockAdjustmentExecution,
	): Promise<{ ok: true; result: StockAdjustmentResult } | { ok: false; error: string; message: string }> {
		const store = createCloudflareSqliteInventoryStore({
			storage: this.ctx.storage,
			poolId: command.context.poolId,
		});
		try {
			const result = await createConfirmStockAdjustment({
				store,
				now: () => new Date(),
				createReceiptId: () => crypto.randomUUID(),
			})(confirmation, command, execution);
			return { ok: true, result };
		} catch (error) {
			if (error instanceof StockAdjustmentConfirmationError) {
				return { ok: false, error: error.code, message: error.message };
			}
			if (error instanceof InvalidStockAdjustmentCommandError) {
				return { ok: false, error: "invalid_command", message: error.message };
			}
			throw error;
		}
	}

	async executeStockPack(
		command: PackStockCommandV1 | PackAllStockCommandV1,
		execution: { principal: CommandPrincipal },
	): Promise<StockReservationResult> {
		const store = createCloudflareSqliteInventoryStore({
			storage: this.ctx.storage,
			poolId: command.context.poolId,
		});
		const dependencies = {
			store,
			now: () => new Date(),
			createReceiptId: () => crypto.randomUUID(),
		};
		if (command.type === "stock.pack") {
			return createPackStock(dependencies)(command, execution);
		}
		return createPackAllStock(dependencies)(command, execution);
	}

	/**
	 * Hosted Commerce Pack: every named ticket must exist and have been minted
	 * by a checkout reserve for the signed-in site, so a site sharing this pool
	 * cannot pack another site's tickets. Ownership is fixed at reserve time.
	 */
	async executeCheckoutTicketPack(
		commandInput: PackStockCommandV1 | PackAllStockCommandV1,
		execution: { principal: CommandPrincipal },
	): Promise<StockReservationResult | { outcome: "unauthorized_ticket" }> {
		const command = commandInput.type === "stock.pack"
			? normalizePackStockCommand(commandInput)
			: normalizePackAllStockCommand(commandInput);
		const principal = normalizeCommandPrincipal(execution.principal);
		const commandDigest = await digestStockReservationCommand(command);
		const store = createCloudflareSqliteInventoryStore({
			storage: this.ctx.storage,
			poolId: command.context.poolId,
		});
		const ticketIds = command.type === "stock.pack"
			? [command.payload.reservationId]
			: command.payload.reservationIds;
		const deps = {
			now: () => new Date(),
			createReceiptId: () => crypto.randomUUID(),
		};
		return store.runTransaction(command.context.poolId, (transaction) => {
			const owners = new Map();
			if (
				ticketIds.some(
					(ticketId) => checkoutTicketSiteId(transaction, ticketId, owners) !== command.context.siteId,
				)
			) {
				return { outcome: "unauthorized_ticket" } as const;
			}
			const result = command.type === "stock.pack"
				? executePackStockInTransaction(transaction, command, principal, commandDigest, deps)
				: executePackAllStockInTransaction(transaction, command, principal, commandDigest, deps);
			if (result.outcome === "packed" || result.outcome === "packed_all") {
				markLinkedCheckoutHoldsConsumedForTickets(
					transaction,
					command.context.siteId,
					command.context.poolId,
					ticketIds,
					command.commandId,
					deps,
				);
			}
			return result;
		});
	}

	async checkoutHoldCapabilities(
		input: unknown = {},
	): Promise<
		| CheckoutHoldCapabilitiesResponse
		| { ok: false; outcome: "rejected"; code: string; message: string }
	> {
		try {
			return negotiateCheckoutHoldCapabilities(input);
		} catch (error) {
			if (error instanceof InvalidCheckoutHoldRequestError) {
				return {
					ok: false,
					outcome: "rejected",
					code: error.code,
					message: error.message,
				};
			}
			throw error;
		}
	}

	async pinCheckoutHold(
		poolId: string,
		input: unknown,
		execution: CheckoutHoldExecution,
	): Promise<CheckoutHoldPinResult> {
		const store = createCloudflareSqliteInventoryStore({
			storage: this.ctx.storage,
			poolId,
		});
		try {
			return await createPinCheckoutHold({
				store,
				poolId,
				now: () => new Date(),
				createReceiptId: () => crypto.randomUUID(),
			})(input, execution);
		} catch (error) {
			if (error instanceof InvalidCheckoutHoldRequestError) {
				return {
					ok: false,
					outcome: "rejected",
					code: error.code,
					message: error.message,
				};
			}
			throw error;
		}
	}

	async releaseCheckoutHold(
		poolId: string,
		input: unknown,
		execution: CheckoutHoldExecution,
	): Promise<CheckoutHoldReleaseResult> {
		const store = createCloudflareSqliteInventoryStore({
			storage: this.ctx.storage,
			poolId,
		});
		try {
			return await createReleaseCheckoutHold({
				store,
				poolId,
				now: () => new Date(),
				createReceiptId: () => crypto.randomUUID(),
			})(input, execution);
		} catch (error) {
			if (error instanceof InvalidCheckoutHoldRequestError) {
				return {
					ok: false,
					outcome: "rejected",
					code: error.code,
					message: error.message,
				};
			}
			throw error;
		}
	}

	async consumeCheckoutHold(
		poolId: string,
		input: unknown,
		execution: CheckoutHoldExecution,
	): Promise<CheckoutHoldConsumeResult> {
		const store = createCloudflareSqliteInventoryStore({
			storage: this.ctx.storage,
			poolId,
		});
		try {
			return await createConsumeCheckoutHold({
				store,
				poolId,
				now: () => new Date(),
				createReceiptId: () => crypto.randomUUID(),
			})(input, execution);
		} catch (error) {
			if (error instanceof InvalidCheckoutHoldRequestError) {
				return {
					ok: false,
					outcome: "rejected",
					code: error.code,
					message: error.message,
				};
			}
			throw error;
		}
	}

	async executeStockTransfer(
		command: StockTransferCommandV1,
		execution: { principal: CommandPrincipal },
	): Promise<StockTransferResult> {
		const store = createCloudflareSqliteInventoryStore({
			storage: this.ctx.storage,
			poolId: command.context.poolId,
		});
		const execute = createExecuteStockTransferCommand({
			store,
			now: () => new Date(),
			createTransferId: () => "transfer_" + crypto.randomUUID().replace(/-/g, ""),
			createTransferReference: () => "ST-" + crypto.randomUUID().slice(0, 8).toUpperCase(),
			createReceiptId: () => "rcpt_transfer_" + crypto.randomUUID().replace(/-/g, ""),
		});
		return execute(command, execution);
	}

	async readReceiptHistory(input: {
		poolId: string;
		scope: { kind: "location"; locationId: string } | { kind: "all_locations" };
	}) {
		const store = createCloudflareSqliteInventoryStore({
			storage: this.ctx.storage,
			poolId: input.poolId,
		});
		return createReadReceiptHistory({ store })(input);
	}

	async recordCounts(): Promise<CloudflareInventoryRecordCounts> {
		return readCloudflareInventoryRecordCounts(this.ctx.storage);
	}
}

export default class InventoryService extends WorkerEntrypoint<InventoryWorkerEnv> {
	async readSkuStock(input: ReadSkuStockInput): Promise<SkuStockReadResult> {
		const query = normalizeReadSkuStockInput(input);
		return this.env.INVENTORY_POOLS.getByName(query.poolId).readSkuStock(query);
	}

	async inspectSkuLocation(
		input: ReadSkuLocationBalanceInput,
	): Promise<InventoryInspection> {
		const key = normalizeReadSkuLocationBalanceInput(input);
		const pool = this.env.INVENTORY_POOLS.getByName(key.poolId);
		const [schema, balance, recordCounts] = await Promise.all([
			pool.schemaStatus(),
			pool.readSkuLocationBalance(key),
			pool.recordCounts(),
		]);
		return { schema, balance, recordCounts };
	}

	fetch(): Response {
		return new Response("Not Found", { status: 404 });
	}
}
