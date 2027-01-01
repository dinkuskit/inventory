import { normalizeCommandPrincipal, type CommandPrincipal } from "../../domain/opening-balance.ts";
import type { InventoryStore } from "../../storage/inventory-store.ts";
import {
	digestStockReservationCommand, executePackAllStockInTransaction, executePackStockInTransaction,
	normalizePackAllStockCommand, normalizePackStockCommand,
	type PackAllStockCommandV1, type PackStockCommandV1, type StockReservationResult,
} from "../stock-reservation/index.ts";
import { checkoutTicketSiteId } from "./execute.ts";
import { markLinkedCheckoutHoldsConsumedForTickets } from "./holds.ts";

/** Ticket ownership, pack and linked hold consumption share one commit, including retries. */
export async function packCheckoutTickets(
	store: InventoryStore, input: PackStockCommandV1 | PackAllStockCommandV1,
	actor: CommandPrincipal, locationId?: string,
): Promise<StockReservationResult | { outcome: "unauthorized_ticket" }> {
	const command = input.type === "stock.pack" ? normalizePackStockCommand(input) : normalizePackAllStockCommand(input);
	const principal = normalizeCommandPrincipal(actor);
	const digest = await digestStockReservationCommand(command);
	const { siteId, poolId } = command.context;
	const ids = command.type === "stock.pack" ? [command.payload.reservationId] : command.payload.reservationIds;
	const deps = { now: () => new Date(), createReceiptId: () => crypto.randomUUID() };
	return store.runTransaction(poolId, tx => {
		const owners = new Map();
		for (const id of ids) {
			if (checkoutTicketSiteId(tx, id, owners) !== siteId ||
				(locationId !== undefined && tx.getReservation(id)?.locationId !== locationId)) {
				return { outcome: "unauthorized_ticket" } as const;
			}
		}
		const result = command.type === "stock.pack"
			? executePackStockInTransaction(tx, command, principal, digest, deps)
			: executePackAllStockInTransaction(tx, command, principal, digest, deps);
		if (result.outcome === "packed" || result.outcome === "packed_all") {
			markLinkedCheckoutHoldsConsumedForTickets(tx, siteId, poolId, ids, command.commandId, deps);
		}
		return result;
	});
}
