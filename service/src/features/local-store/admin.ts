import * as z from "zod";
import {
	DEFAULT_DISPLAY, DEFAULT_UNIT, InventoryError, UNIT_OPTIONS, countDelta, quantity, statusByCode,
	type AdminCommand, type AdminLocationDto, type AdminTransferListQuery, type AdminTransferPageDto, type CatalogItem, type InventoryAdminClient,
	type InventoryErrorCode, type InventoryReceiptDto, type InventoryRowDto,
} from "../../admin-contract/index.ts";
import { createExecuteLocationCommand, createListLocations } from "../../application/location-registry.ts";
import { executeSetOpeningBalanceInTransaction } from "../../application/set-opening-balance.ts";
import { compareExactDecimal, subtractExactDecimal } from "../../domain/exact-decimal.ts";
import {
	ARCHIVE_LOCATION_TYPE, CREATE_LOCATION_TYPE, InvalidLocationCommandError, RENAME_LOCATION_TYPE, RESTORE_LOCATION_TYPE,
	type LocationCommandV1,
} from "../../domain/location-registry.ts";
import {
	COMMAND_RESULT_SCHEMA, COMMAND_SCHEMA, RECEIPT_SCHEMA, digestCanonicalValue,
	normalizeCommandPrincipal, normalizeSetOpeningBalanceCommand, type CommandPrincipal,
} from "../../domain/opening-balance.ts";
import type { SkuAdminReceipt, SkuAdminResult } from "../../domain/sku-admin.ts";
import type { InventoryStore, InventoryTransaction } from "../../storage/inventory-store.ts";
import { executeAdjustStockInTransaction, normalizeAdjustStockCommand } from "../stock-adjustment/index.ts";
import {
	CANCEL_STOCK_TRANSFER_TYPE, CREATE_STOCK_TRANSFER_TYPE, DISPATCH_STOCK_TRANSFER_TYPE,
	InvalidStockTransferCommandError, InvalidStockTransferListQueryError, RECEIVE_STOCK_TRANSFER_TYPE,
	createExecuteStockTransferCommand, decodeStockTransferListCursor, encodeStockTransferListCursor,
	normalizeReadStockTransferListInput,
} from "../stock-transfer/index.ts";

const id = z.string().min(1).max(256).refine(s => s.trim() === s);
const nameField = z.string().trim().min(1).max(120);
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/u);
const note = z.string().trim().max(500).optional();
const display = z.strictObject({ mode: z.enum(["low", "always", "never"]), lowStockThreshold: z.number().nonnegative() });
const versioned = { commandId: id, skuId: id, expectedVersion: id };
const transferRef = z.strictObject({ commandId: id, transferId: id, expectedVersion: id });
const delivery = z.strictObject({ ...versioned, quantity: z.string(), note });
const inputs = {
	track: z.strictObject({ commandId: id, sku: id, unit: z.enum(UNIT_OPTIONS), opening: z.string(), display, note }),
	adjust: z.strictObject({ ...versioned, delta: z.string(), note }),
	receive: delivery, quarantine: delivery,
	revert: z.strictObject({ ...versioned, receiptId: id }),
	setDisplay: z.strictObject({ ...versioned, display }),
	untrack: z.strictObject(versioned),
	createLocation: z.strictObject({ commandId: id, name: nameField }),
	renameLocation: z.strictObject({ commandId: id, locationId: id, name: nameField }),
	archiveLocation: z.strictObject({ commandId: id, locationId: id }),
	restoreLocation: z.strictObject({ commandId: id, locationId: id }),
	createTransfer: z.strictObject({
		commandId: id,
		originLocationId: id,
		destinationLocationId: id,
		lines: z.array(z.strictObject({ skuId: id, quantity: z.string() })).min(1).max(100),
		expectedDispatchDate: isoDate,
		expectedArrivalDate: isoDate,
		note,
	}),
	dispatchTransfer: transferRef,
	receiveTransfer: transferRef,
	cancelTransfer: transferRef,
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
	const deps = {
		store,
		now: () => new Date(),
		createReceiptId: () => crypto.randomUUID(),
		createLocationId: () => `location_${crypto.randomUUID()}`,
		createTransferId: () => `transfer_${crypto.randomUUID()}`,
		createTransferReference: () => `ST-${crypto.randomUUID().slice(0, 8).toUpperCase()}`,
	};
	const executeLocation = createExecuteLocationCommand(deps);
	const listPoolLocations = createListLocations({ store });
	const executeTransfer = createExecuteStockTransferCommand(deps);
	const active = (tx: InventoryTransaction) => [locationId, returnsId].every(key => tx.getLocation(key)?.status === "active");

	function mapRejection(code: string, message: string): never {
		if (code === "location_not_found" || code === "transfer_not_found" || code === "sku_not_found" || code === "sku_not_registered") {
			throw new InventoryError("NOT_FOUND", message);
		}
		if (
			code === "stale_version" || code === "version_conflict" || code === "expected_version_mismatch"
			|| code === "transfer_version_conflict" || code === "transfer_not_created" || code === "transfer_not_in_transit"
			|| code === "location_already_archived" || code === "location_not_archived"
		) {
			throw new InventoryError("VERSION_CONFLICT", message);
		}
		throw new InventoryError("VALIDATION", message);
	}

	async function runLocation(command: LocationCommandV1) {
		let result;
		try {
			result = await executeLocation(command, { principal });
		} catch (error) {
			if (error instanceof InvalidLocationCommandError) throw new InventoryError("VALIDATION", error.message);
			throw error;
		}
		if (result.outcome === "rejected") mapRejection(result.code, result.message);
		return { commandId: command.commandId, receiptId: result.receipt.receiptId, locationId: result.receipt.effect.after.locationId };
	}

	async function runTransferAction(
		type: typeof DISPATCH_STOCK_TRANSFER_TYPE | typeof RECEIVE_STOCK_TRANSFER_TYPE | typeof CANCEL_STOCK_TRANSFER_TYPE,
		raw: unknown,
		action: "dispatchTransfer" | "receiveTransfer" | "cancelTransfer",
	) {
		const parsed = parseAdminInput(action, raw);
		let result;
		try {
			result = await executeTransfer({
				schema: COMMAND_SCHEMA,
				commandId: parsed.commandId,
				type,
				context: { siteId, poolId },
				payload: { transferId: parsed.transferId },
				references: [],
				expectedVersions: [{ transferId: parsed.transferId, version: parsed.expectedVersion }],
			}, { principal });
		} catch (error) {
			if (error instanceof InvalidStockTransferCommandError) throw new InventoryError("VALIDATION", error.message);
			throw error;
		}
		if (result.outcome === "rejected") mapRejection(result.code, result.message);
		return { commandId: parsed.commandId, receiptId: result.receipt.receiptId };
	}

	type SkuAdminCommand = Extract<AdminCommand, { action: "track" | "adjust" | "receive" | "quarantine" | "revert" | "setDisplay" | "untrack" }>;
	async function mutate(request: SkuAdminCommand) {
		const command = { action: request.action, input: parseAdminInput(request.action, request.input) } as SkuAdminCommand;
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
		listLocations: async (): Promise<AdminLocationDto[]> => {
			const [activeList, archivedList] = await Promise.all([
				listPoolLocations({ poolId, status: "active" }),
				listPoolLocations({ poolId, status: "archived" }),
			]);
			return [...activeList.locations, ...archivedList.locations]
				.filter(loc => loc.locationId !== returnsId)
				.map(loc => ({
					locationId: loc.locationId,
					name: loc.name,
					status: loc.status,
					version: loc.version,
					primary: loc.locationId === locationId,
				}));
		},
		createLocation: async raw => {
			const parsed = parseAdminInput("createLocation", raw);
			return runLocation({
				schema: COMMAND_SCHEMA,
				commandId: parsed.commandId,
				type: CREATE_LOCATION_TYPE,
				context: { siteId, poolId },
				payload: { name: parsed.name },
				references: [],
			});
		},
		renameLocation: async raw => {
			const parsed = parseAdminInput("renameLocation", raw);
			if (parsed.locationId === returnsId) throw new InventoryError("NOT_FOUND", "Location not found.");
			const { commandId, receiptId } = await runLocation({
				schema: COMMAND_SCHEMA,
				commandId: parsed.commandId,
				type: RENAME_LOCATION_TYPE,
				context: { siteId, poolId, locationId: parsed.locationId },
				payload: { name: parsed.name },
				references: [],
			});
			return { commandId, receiptId };
		},
		archiveLocation: async raw => {
			const parsed = parseAdminInput("archiveLocation", raw);
			if (parsed.locationId === returnsId) throw new InventoryError("NOT_FOUND", "Location not found.");
			if (parsed.locationId === locationId) throw new InventoryError("VALIDATION", "Cannot archive the primary fulfillment location.");
			const { commandId, receiptId } = await runLocation({
				schema: COMMAND_SCHEMA,
				commandId: parsed.commandId,
				type: ARCHIVE_LOCATION_TYPE,
				context: { siteId, poolId, locationId: parsed.locationId },
				payload: {},
				references: [],
			});
			return { commandId, receiptId };
		},
		restoreLocation: async raw => {
			const parsed = parseAdminInput("restoreLocation", raw);
			if (parsed.locationId === returnsId) throw new InventoryError("NOT_FOUND", "Location not found.");
			const { commandId, receiptId } = await runLocation({
				schema: COMMAND_SCHEMA,
				commandId: parsed.commandId,
				type: RESTORE_LOCATION_TYPE,
				context: { siteId, poolId, locationId: parsed.locationId },
				payload: {},
				references: [],
			});
			return { commandId, receiptId };
		},
		listTransfers: async (rawQuery?: AdminTransferListQuery): Promise<AdminTransferPageDto> => {
			let normalized;
			let after;
			try {
				normalized = normalizeReadStockTransferListInput({
					poolId,
					view: rawQuery?.view ?? "open",
					scope: { kind: "all_locations" },
					...(rawQuery?.limit !== undefined ? { limit: rawQuery.limit } : {}),
					...(rawQuery?.cursor !== undefined ? { cursor: rawQuery.cursor } : {}),
				});
				after = normalized.cursor === undefined
					? undefined
					: decodeStockTransferListCursor(normalized.cursor, normalized);
			} catch (error) {
				if (error instanceof InvalidStockTransferListQueryError) throw new InventoryError("VALIDATION", error.message);
				throw error;
			}
			const [stored, skuCatalog] = await Promise.all([
				store.listStockTransfers({
					poolId,
					view: normalized.view,
					limit: normalized.limit + 1,
					...(after === undefined ? {} : { after }),
				}),
				store.runTransaction(poolId, tx => tx.admin.skus()),
			]);
			const hasMore = stored.rows.length > normalized.limit;
			const page = stored.rows.slice(0, normalized.limit);
			const last = hasMore ? page.at(-1) : undefined;
			const skuById = new Map(skuCatalog.map(sku => [sku.skuId, sku]));
			return {
				rows: page.map(({ transfer, origin, destination }) => ({
					transferId: transfer.transferId,
					reference: transfer.reference,
					status: transfer.status,
					version: transfer.version,
					originLocationId: transfer.originLocationId,
					originName: origin.name,
					destinationLocationId: transfer.destinationLocationId,
					destinationName: destination.name,
					expectedDispatchDate: transfer.expectedDispatchDate,
					expectedArrivalDate: transfer.expectedArrivalDate,
					dispatchedDate: transfer.dispatchedDate,
					receivedDate: transfer.receivedDate,
					note: transfer.note,
					lines: transfer.lines.map(line => {
						const found = skuById.get(line.skuId);
						return {
							skuId: line.skuId,
							sku: found?.sku ?? line.skuId,
							displayName: found?.displayName ?? line.skuId,
							unit: line.quantity.unit,
							quantity: line.quantity.value,
						};
					}),
				})),
				nextCursor: last === undefined ? null : encodeStockTransferListCursor(normalized, last.position),
			};
		},
		createTransfer: async raw => {
			const parsed = parseAdminInput("createTransfer", raw);
			const { stored, skuCatalog } = await store.runTransaction(poolId, tx => ({
				stored: tx.getCommand(parsed.commandId),
				skuCatalog: tx.admin.skus(),
			}));
			const skuById = new Map(skuCatalog.map(sku => [sku.skuId, sku]));
			if (parsed.originLocationId === returnsId || parsed.destinationLocationId === returnsId) {
				if (stored) throw new InventoryError("VALIDATION", "Command ID already used.");
				throw new InventoryError("VALIDATION", "Transfers can only move stock between fulfillment locations.");
			}
			if (parsed.originLocationId === parsed.destinationLocationId) {
				if (stored) throw new InventoryError("VALIDATION", "Command ID already used.");
				throw new InventoryError("VALIDATION", "Origin and destination locations must differ.");
			}
			const seen = new Set<string>();
			const lines = parsed.lines.map(line => {
				if (seen.has(line.skuId)) throw new InventoryError("VALIDATION", "Duplicate SKU in transfer lines.");
				seen.add(line.skuId);
				const found = skuById.get(line.skuId);
				if (!found) {
					if (stored) throw new InventoryError("VALIDATION", "Command ID already used.");
					throw new InventoryError("NOT_FOUND", "Transfer SKU is not tracked.");
				}
				if (!found.active && !stored) {
					throw new InventoryError("NOT_FOUND", "Transfer SKU is not tracked.");
				}
				const value = quantity(line.quantity, found.unit);
				if (compareExactDecimal(value, "0") <= 0) throw new InventoryError("VALIDATION", "Enter a positive transfer quantity.");
				return { skuId: line.skuId, quantity: { value, unit: found.unit } };
			});
			let result;
			try {
				result = await executeTransfer({
					schema: COMMAND_SCHEMA,
					commandId: parsed.commandId,
					type: CREATE_STOCK_TRANSFER_TYPE,
					context: { siteId, poolId },
					payload: {
						reference: null,
						originLocationId: parsed.originLocationId,
						destinationLocationId: parsed.destinationLocationId,
						lines,
						note: parsed.note ?? null,
						expectedDispatchDate: parsed.expectedDispatchDate,
						expectedArrivalDate: parsed.expectedArrivalDate,
					},
					references: [],
					expectedVersions: [],
				}, { principal });
			} catch (error) {
				if (error instanceof InvalidStockTransferCommandError) throw new InventoryError("VALIDATION", error.message);
				throw error;
			}
			if (result.outcome === "rejected") mapRejection(result.code, result.message);
			return {
				commandId: parsed.commandId,
				receiptId: result.receipt.receiptId,
				transferId: result.transfer.transferId,
				reference: result.transfer.reference,
			};
		},
		dispatchTransfer: raw => runTransferAction(DISPATCH_STOCK_TRANSFER_TYPE, raw, "dispatchTransfer"),
		receiveTransfer: raw => runTransferAction(RECEIVE_STOCK_TRANSFER_TYPE, raw, "receiveTransfer"),
		cancelTransfer: raw => runTransferAction(CANCEL_STOCK_TRANSFER_TYPE, raw, "cancelTransfer"),
	};
}
