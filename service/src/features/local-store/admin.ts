import { z } from "zod";
import {
	DEFAULT_DISPLAY, DEFAULT_UNIT, InventoryError, UNIT_OPTIONS, countDelta, quantity, statusByCode,
	type AdminCommand, type CatalogItem, type InventoryAdminClient, type InventoryErrorCode,
	type InventoryReceiptDto, type InventoryRowDto,
} from "../../admin-contract/index.ts";
import { executeSetOpeningBalanceInTransaction } from "../../application/set-opening-balance.ts";
import { subtractExactDecimal } from "../../domain/exact-decimal.ts";
import {
	COMMAND_RESULT_SCHEMA, COMMAND_SCHEMA, RECEIPT_SCHEMA, digestCanonicalValue,
	normalizeCommandPrincipal, normalizeSetOpeningBalanceCommand, type CommandPrincipal,
} from "../../domain/opening-balance.ts";
import type { SkuAdminReceipt, SkuAdminResult } from "../../domain/sku-admin.ts";
import type { InventoryStore, InventoryTransaction } from "../../storage/inventory-store.ts";
import { executeAdjustStockInTransaction, normalizeAdjustStockCommand } from "../stock-adjustment/index.ts";

const id = z.string().min(1).max(256).refine(s => s.trim() === s);
const note = z.string().trim().max(500).optional();
const display = z.strictObject({ mode: z.enum(["low", "always", "never"]), lowStockThreshold: z.number().nonnegative() });
const versioned = { commandId: id, skuId: id, expectedVersion: id };
const delivery = z.strictObject({ ...versioned, quantity: z.string(), note });
const inputs = {
	track: z.strictObject({ commandId: id, sku: id, unit: z.enum(UNIT_OPTIONS), opening: z.string(), display, note }),
	adjust: z.strictObject({ ...versioned, delta: z.string(), note }),
	receive: delivery, quarantine: delivery,
	revert: z.strictObject({ ...versioned, receiptId: id }),
	setDisplay: z.strictObject({ ...versioned, display }),
	untrack: z.strictObject(versioned),
};

export function parseAdminInput<K extends keyof typeof inputs>(action: K, input: unknown): z.output<typeof inputs[K]> {
	const parsed = inputs[action].safeParse(input);
	if (!parsed.success) throw new InventoryError("VALIDATION", "Invalid inventory command.");
	return parsed.data as z.output<typeof inputs[K]>;
}

function history(tx: InventoryTransaction, skuId: string, source: string, returns: string): InventoryReceiptDto[] {
	const receipts = tx.admin.history(skuId);
	const corrected = new Set<string>();
	for (const receipt of receipts) {
		if (receipt.type !== "stock.adjust") continue;
		for (const ref of receipt.references) if (ref.kind === "corrects_receipt") corrected.add(ref.id);
	}
	const items: InventoryReceiptDto[] = [];
	for (const receipt of receipts) {
		const { receiptId, committedAt, type } = receipt;
		const reason = "reason" in receipt ? receipt.reason : null;
		const note = typeof reason === "string" ? reason : reason?.note ?? "";
		const base = { receiptId, committedAt, type, note, reverted: corrected.has(receiptId) };
		if (!("effects" in receipt)) {
			items.push({ ...base, delta: "0", offSale: false, reversible: false });
			continue;
		}
		const correctsReceipt = receipt.references.find(r => r.kind === "corrects_receipt")?.id;
		for (const effect of receipt.effects) {
			if (effect.skuId !== skuId || ![source, returns].includes(effect.locationId)) continue;
			const delta = effect.onHandDelta.value;
			const reversible = (type === "stock.adjust" || type === "stock.opening_balance") && delta !== "0" && !correctsReceipt;
			items.push({ ...base, delta, correctsReceipt, reversible, offSale: effect.locationId === returns });
		}
	}
	return items;
}

/** Construct inside the authorized pool writer. The caller, not the request body, binds both locations. */
export function createInventoryAdmin({ store, siteId, poolId, locationId, returnsId, principal: actor, catalog }: {
	store: InventoryStore; siteId: string; poolId: string; locationId: string; returnsId: string;
	principal: CommandPrincipal; catalog: readonly CatalogItem[];
}): InventoryAdminClient {
	const principal = normalizeCommandPrincipal(actor);
	for (const value of [siteId, poolId, locationId, returnsId]) id.parse(value);
	if (locationId === returnsId) throw new TypeError("Returns require a separate non-fulfillment location.");
	const products = new Map(catalog.map(item => [id.parse(item.sku), {
		sku: item.sku, displayName: id.parse(item.displayName), category: item.category,
	}]));
	if (products.size !== catalog.length) throw new TypeError("Duplicate catalog SKU.");
	const deps = { now: () => new Date(), createReceiptId: () => crypto.randomUUID() };
	const active = (tx: InventoryTransaction) => [locationId, returnsId].every(key => tx.getLocation(key)?.status === "active");

	async function mutate(request: AdminCommand) {
		const command = { action: request.action, input: parseAdminInput(request.action, request.input) } as AdminCommand;
		const { commandId } = command.input;
		const commandDigest = await digestCanonicalValue({ schema: "inventory.admin/v1", siteId, poolId, locationId, returnsId,
			actor: { kind: principal.kind, id: principal.id }, ...command });
		const result = await store.runTransaction(poolId, tx => {
			const existing = tx.getCommand(commandId);
			if (existing) {
				if (existing.commandDigest !== commandDigest) throw new InventoryError("VALIDATION", "Command ID already used.");
				return existing.result;
			}
			const terminal = (result: SkuAdminResult) => {
				tx.storeCommandResult({ commandId, commandDigest, result });
				return result;
			};
			const reject = (code: InventoryErrorCode, message: string, currentRow?: InventoryRowDto) => terminal({
				schema: COMMAND_RESULT_SCHEMA, commandId, outcome: "rejected", code, message, currentRow,
			});
			if (!active(tx)) return reject("NOT_FOUND", "An active inventory location is missing.");
			const move = (skuId: string, unit: InventoryRowDto["unit"], target: string, value: string, note: string, correction?: string) => {
				const before = tx.getBalance({ poolId, locationId: target, skuId });
				const envelope = {
					schema: COMMAND_SCHEMA, commandId, context: { siteId, poolId, locationId: target },
					references: correction ? [{ kind: "corrects_receipt", id: correction }] : [],
					expectedVersions: [{ skuId, locationId: target, version: before?.version ?? "0" }],
				};
				const amount = { value, unit };
				return before?.hasStockHistory
					? executeAdjustStockInTransaction(tx, normalizeAdjustStockCommand({ ...envelope,
						type: "stock.adjust", payload: { skuId, delta: amount }, reason: { note },
					}), principal, commandDigest, deps)
					: executeSetOpeningBalanceInTransaction(tx, normalizeSetOpeningBalanceCommand({ ...envelope,
						type: "stock.opening_balance", payload: { skuId, quantity: amount }, reason: { code: "physical_count", note },
					}), principal, commandDigest, deps);
			};
			if (command.action === "track") {
				const { sku, unit, opening, display, note } = command.input;
				const item = products.get(sku);
				if (!item) return reject("NOT_FOUND", "Unknown catalog SKU.");
				if (tx.getManagedSkuBySku(sku)) return reject("VALIDATION", "SKU already tracked.");
				let count: string;
				try { count = quantity(opening, unit); }
				catch (error) {
					if (error instanceof InventoryError) return reject(error.code, error.message);
					throw error;
				}
				const skuId = `inventory_sku_${crypto.randomUUID()}`;
				tx.insertManagedSku({ sku: { poolId, inventorySkuId: skuId, sku, displayName: item.displayName,
					unit, version: "1", registeredAt: deps.now().toISOString(), registeredBy: principal } });
				tx.admin.display(skuId, display);
				const opened = move(skuId, unit, locationId, count, note || "Opening count");
				if (opened.outcome !== "committed") throw new Error("Failed to open new SKU."); // roll back registration too
				return opened;
			}
			const { skuId, expectedVersion } = command.input;
			const [row] = tx.admin.rows(locationId, returnsId, skuId);
			if (!row) return reject("NOT_FOUND", "SKU is not tracked.");
			if (command.action === "untrack") {
				const { held, moving, elsewhere } = tx.admin.blockers(skuId, locationId, returnsId);
				if (held) return reject("RESERVED_NONZERO", "Release all holds before untracking.");
				if (moving) return reject("VALIDATION", "Finish pending transfers before untracking.");
				if (elsewhere) return reject("VALIDATION", "Another location still has stock.");
			}
			const original = command.action === "revert"
				? history(tx, skuId, locationId, returnsId).find(r => r.receiptId === command.input.receiptId) : undefined;
			if (original?.reverted) return reject("ALREADY_REVERTED", "Receipt already reverted.");
			if (row.version !== expectedVersion) return reject("VERSION_CONFLICT", "Stock changed. Review the new count.", row);
			if (command.action === "setDisplay" || command.action === "untrack") {
				const receipt: SkuAdminReceipt = {
					schema: RECEIPT_SCHEMA, status: "committed", type: command.action === "untrack" ? "sku.archive" : "sku.display",
					commandId, commandDigest, receiptId: deps.createReceiptId(), committedAt: deps.now().toISOString(),
					principal, context: { siteId, poolId, locationId }, reason: { note: command.action === "untrack" ? "Untracked SKU" : "Updated display" },
					effect: { skuId, sku: row.sku, before: row.display, after: command.action === "untrack" ? null : command.input.display },
				};
				tx.admin.commitMetadata(receipt);
				return terminal({ schema: COMMAND_RESULT_SCHEMA, commandId, outcome: "committed", receipt });
			}
			const offSale = command.action === "quarantine" || original?.offSale;
			const target = offSale ? returnsId : locationId;
			const balance = tx.getBalance({ poolId, skuId, locationId: target });
			let delta: string;
			let note: string;
			try {
				if (command.action === "revert") {
					if (!original) return reject("NOT_FOUND", "Receipt not found.");
					if (!original.reversible || !balance?.hasStockHistory) return reject("VALIDATION", "Receipt cannot be reverted.");
					delta = subtractExactDecimal("0", original.delta);
					note = "Reverted receipt";
				} else if (command.action === "adjust") {
					delta = command.input.delta;
					note = command.input.note || "Stock adjustment";
				} else {
					delta = quantity(command.input.quantity, row.unit);
					note = command.input.note || (offSale ? "Returned (off-sale)" : "Received stock");
				}
				delta = countDelta({ ...row, onHand: balance?.onHand.value ?? "0", reserved: balance?.reserved.value ?? "0" }, delta, true);
			} catch (error) {
				if (error instanceof InventoryError) return reject(error.code, error.message);
				throw error;
			}
			if (delta === "0") return reject("VALIDATION", "Enter a non-zero change.");
			return move(skuId, row.unit, target, delta, note, original?.receiptId);
		});
		if (result.outcome === "rejected") {
			const code = Object.hasOwn(statusByCode, result.code) ? result.code as InventoryErrorCode : "VALIDATION";
			throw new InventoryError(code, result.message, "currentRow" in result ? result.currentRow : undefined);
		}
		if (result.outcome !== "committed") throw new Error("Unexpected command outcome.");
		return { commandId, receiptId: result.receipt.receiptId };
	}
	return {
		getState: () => store.runTransaction(poolId, tx => {
			if (!active(tx)) throw new InventoryError("NOT_FOUND", "An active inventory location is missing.");
			const rows = tx.admin.rows(locationId, returnsId);
			const tracked = new Set(rows.map(row => row.sku));
			for (const row of rows) row.category = products.get(row.sku)?.category;
			for (const item of products.values()) if (!tracked.has(item.sku)) rows.push({ ...item, skuId: null,
				unit: DEFAULT_UNIT, onHand: "0", reserved: "0", available: "0", quarantine: "0", version: "0", display: DEFAULT_DISPLAY });
			return { rows };
		}),
		getReceipts: skuId => store.runTransaction(poolId, tx => history(tx, skuId, locationId, returnsId)),
		track: input => mutate({ action: "track", input }),
		adjust: input => mutate({ action: "adjust", input }),
		receive: input => mutate({ action: "receive", input }),
		quarantine: input => mutate({ action: "quarantine", input }),
		revert: input => mutate({ action: "revert", input }),
		setDisplay: input => mutate({ action: "setDisplay", input }),
		untrack: input => mutate({ action: "untrack", input }),
	};
}
