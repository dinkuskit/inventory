import { createExecuteLocationCommand, createListLocations } from "../../application/location-registry.ts";
import { createConfirmOpeningBalance, createPreviewOpeningBalance } from "../../application/preview-confirm-opening-balance.ts";
import {
	createReadOpeningBalanceEligibility, createReadReceiptHistory,
	createReadSkuLocationBalance, createReadSkuStock,
} from "../../application/read-inventory.ts";
import type { LocationCommandV1 } from "../../domain/location-registry.ts";
import { normalizeCommandPrincipal, type CommandPrincipal } from "../../domain/opening-balance.ts";
import type { InventoryStore } from "../../storage/inventory-store.ts";
import { createRegisterManagedSku } from "../managed-sku/index.ts";
import { createConfirmStockAdjustment, createPreviewStockAdjustment } from "../stock-adjustment/index.ts";
import {
	createExecuteStockTransferCommand, createReadStockTransfer, createReadStockTransferList,
} from "../stock-transfer/index.ts";
import {
	checkoutTicketSiteId, createCheckoutInventoryPort, normalizeInventoryProviderBinding, packCheckoutTickets,
	type InventoryProviderBinding,
} from "../checkout-inventory/index.ts";
import {
	createDeliverStock, createPackSomeStock,
	createUndoDeliverStock, createUnpackStock, normalizeDeliverStockCommand,
	normalizePackSomeStockCommand, type PackStockCommandV1, type PackAllStockCommandV1,
	normalizeUndoDeliverStockCommand, normalizeUnpackStockCommand,
	type StockReservationResult,
} from "../stock-reservation/index.ts";

export { createInventoryAdmin, parseAdminInput } from "./admin.ts";
export { validateFrozenHandoff } from "./handoff.ts";
export type { FrozenHandoffPart, StoreBinding, StoreAuthority, DelegationReceipt } from "./handoff.ts";

type Context = Readonly<{ siteId: string; poolId: string }>;
type Action = Readonly<{ context: Context }>;
type Execution = Readonly<{ principal: CommandPrincipal }>;

/** Construct inside the pool writer, using trusted site configuration, never request routing. */
export function createLocalSingleStoreInventory({ store, siteId, poolId }: Context & { store: InventoryStore }) {
	for (const id of [siteId, poolId]) {
		if (typeof id !== "string" || !id || id.trim() !== id) throw new TypeError("Invalid local Inventory binding.");
	}
	const uuid = () => crypto.randomUUID();
	const deps = {
		store, now: () => new Date(), createReceiptId: uuid, createConfirmation: uuid,
		createLocationId: () => `location_${uuid()}`,
		createInventorySkuId: () => `inventory_sku_${uuid()}`,
		createTransferId: () => `transfer_${uuid()}`,
		createTransferReference: () => `ST-${uuid().slice(0, 8).toUpperCase()}`,
		createReservationId: () => `reservation_${uuid()}`,
	};
	function admit({ context }: Action) {
		if (context.siteId !== siteId || context.poolId !== poolId) throw new Error("unauthorized_context");
	}
	function read<Q extends { poolId: string }, R>(query: (input: Q) => Promise<R>) {
		return async (input: Q) => {
			if (input.poolId !== poolId || ("siteId" in input && input.siteId !== siteId)) {
				throw new Error("unauthorized_context");
			}
			return query(input);
		};
	}
	function action<C extends Action, R>(execute: (command: C, execution: Execution) => Promise<R>) {
		return async (command: C, execution: Execution) => {
			admit(command);
			return execute(command, execution);
		};
	}
	function confirm<C extends Action, R>(execute: (token: string, command: C, execution: Execution) => Promise<R>) {
		return async (token: string, command: C, execution: Execution) => {
			admit(command);
			return execute(token, command, execution);
		};
	}
	const executeLocation = action(createExecuteLocationCommand(deps));
	function location<T extends LocationCommandV1["type"]>(type: T) {
		return async (command: Extract<LocationCommandV1, { type: T }>, execution: Execution) => {
			if (command.type !== type) throw new Error("Unexpected location command.");
			return executeLocation(command, execution);
		};
	}

	/** Only the configured fulfillment location supplies checkout, never aggregate or returned stock. */
	function checkoutInventoryPort(config: Execution & { binding: InventoryProviderBinding }) {
		const binding = normalizeInventoryProviderBinding(config.binding);
		if (binding.poolId !== poolId || ("siteId" in config && config.siteId !== siteId)) {
			throw new Error("unauthorized_context");
		}
		const principal = normalizeCommandPrincipal(config.principal);
		type TicketAction = Action & { payload: { reservationId: string } | { reservationIds: readonly string[] } };
		function ticket<C extends TicketAction>(
			normalize: (input: unknown) => C,
			execute: (command: C, execution: Execution) => Promise<StockReservationResult>,
		) {
			return async (input: C) => {
				const command = normalize(input);
				admit(command);
				const ids = "reservationIds" in command.payload ? command.payload.reservationIds : [command.payload.reservationId];
				// Ownership and source are immutable. Reuse the reserve receipt, not caller assertions.
				await store.runTransaction(poolId, (tx) => {
					const owners = new Map();
					for (const id of ids) {
						if (checkoutTicketSiteId(tx, id, owners) !== siteId ||
							tx.getReservation(id)?.locationId !== binding.defaultFulfillmentLocationId) {
							throw new Error("unauthorized_ticket");
						}
					}
				});
				return execute(command, { principal });
			};
		}
		async function pack(command: PackStockCommandV1 | PackAllStockCommandV1) {
			admit(command);
			const result = await packCheckoutTickets(store, command, principal, binding.defaultFulfillmentLocationId);
			if (result.outcome === "unauthorized_ticket") throw new Error("unauthorized_ticket");
			return result;
		}
		return {
			...createCheckoutInventoryPort({ ...deps, siteId, binding, principal }),
			pack: (command: PackStockCommandV1) => pack(command),
			packAll: (command: PackAllStockCommandV1) => pack(command),
			packSome: ticket(normalizePackSomeStockCommand, createPackSomeStock(deps)),
			unpack: ticket(normalizeUnpackStockCommand, createUnpackStock(deps)),
			deliver: ticket(normalizeDeliverStockCommand, createDeliverStock(deps)),
			undoDeliver: ticket(normalizeUndoDeliverStockCommand, createUndoDeliverStock(deps)),
		};
	}
	return {
		createLocation: location("location.create"),
		listLocations: read(createListLocations(deps)),
		renameLocation: location("location.rename"),
		archiveLocation: location("location.archive"),
		restoreLocation: location("location.restore"),
		registerManagedSku: action(createRegisterManagedSku(deps)),
		listManagedSkus: read((query) => store.listManagedSkus(query)),
		readSkuStock: read(createReadSkuStock(deps)),
		readSkuLocationBalance: read(createReadSkuLocationBalance(deps)),
		readOpeningBalanceEligibility: read(createReadOpeningBalanceEligibility(deps)),
		readReceiptHistory: read(createReadReceiptHistory(deps)),
		previewOpeningBalance: action(createPreviewOpeningBalance(deps)),
		confirmOpeningBalance: confirm(createConfirmOpeningBalance(deps)),
		previewStockAdjustment: action(createPreviewStockAdjustment(deps)),
		confirmStockAdjustment: confirm(createConfirmStockAdjustment(deps)),
		executeStockTransferCommand: action(createExecuteStockTransferCommand(deps)),
		readStockTransfer: read(createReadStockTransfer(deps)),
		readStockTransferList: read(createReadStockTransferList(deps)),
		checkoutInventoryPort,
	};
}
