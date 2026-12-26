import { addExactDecimal, compareExactDecimal, multiplyExactDecimal, subtractExactDecimal } from "../domain/exact-decimal.ts";

export { createHttpAdminClient, statusByCode } from "./http.ts";

export const UNIT_OPTIONS = Object.freeze(["each", "g", "kg", "oz", "lb", "ml", "fl_oz", "l"] as const);
export type Unit = typeof UNIT_OPTIONS[number];
export const DEFAULT_UNIT: Unit = "each";
export const unitLabel = (unit: Unit) => unit === "each" ? "Unit" : unit;
export type DisplaySettings = { mode: "low" | "always" | "never"; lowStockThreshold: number };
export const DEFAULT_DISPLAY: DisplaySettings = Object.freeze({ mode: "low", lowStockThreshold: 5 });

function decimal(value: number | string) {
	if (typeof value === "string") return value;
	if (!Number.isFinite(value)) throw new TypeError("Expected a finite count.");
	// Expand exponential number literals without rounding exact ledger strings.
	const [digits, power] = Math.abs(value).toString().split("e");
	if (!power) return String(value);
	const [whole, fraction = ""] = digits.split(".");
	const point = whole.length + Number(power);
	const all = whole + fraction;
	const magnitude = point <= 0 ? `0.${"0".repeat(-point)}${all}`
		: point >= all.length ? all.padEnd(point, "0") : `${all.slice(0, point)}.${all.slice(point)}`;
	return value < 0 ? `-${magnitude}` : magnitude;
}

export function isLow(available: string, { lowStockThreshold }: DisplaySettings) {
	return lowStockThreshold > 0 && compareExactDecimal(available, decimal(lowStockThreshold)) <= 0;
}

export function shopperLabel(available: string | number, display = DEFAULT_DISPLAY): string {
	const count = decimal(available);
	if (compareExactDecimal(count, "0") <= 0) return "Sold out";
	if (display.mode === "never") return "In stock";
	if (display.mode === "always") return `${count} in stock`;
	return isLow(count, display) ? `Only ${count} left` : "In stock";
}

export type CatalogItem = { sku: string; displayName: string; category?: string };
export type InventoryRowDto = CatalogItem & {
	skuId: string | null;
	unit: Unit;
	onHand: string;
	reserved: string;
	available: string;
	quarantine: string;
	version: string;
	display: DisplaySettings;
};
export type InventoryStateDto = { rows: InventoryRowDto[] };
export type InventoryReceiptDto = {
	receiptId: string;
	committedAt: string;
	type: string;
	note: string;
	delta: string;
	offSale: boolean;
	reverted: boolean;
	reversible: boolean;
	correctsReceipt?: string;
};
export type InventoryErrorCode = "UNAUTHENTICATED" | "FORBIDDEN" | "VALIDATION" | "VERSION_CONFLICT"
	| "RESERVED_NONZERO" | "ALREADY_REVERTED" | "NOT_FOUND" | "UNAVAILABLE";
export class InventoryError extends Error {
	readonly code: InventoryErrorCode;
	readonly currentRow?: InventoryRowDto;
	constructor(code: InventoryErrorCode, message: string, currentRow?: InventoryRowDto) {
		super(message);
		this.code = code;
		this.currentRow = currentRow;
	}
}

export type LocationStatus = "active" | "archived";
export type AdminLocationDto = {
	locationId: string;
	name: string;
	status: LocationStatus;
	version: string;
	primary: boolean;
};
export type TransferStatus = "created" | "in_transit" | "received" | "canceled";
export type AdminTransferLineDto = {
	skuId: string;
	sku: string;
	displayName: string;
	unit: Unit;
	quantity: string;
};
export type AdminTransferDto = {
	transferId: string;
	reference: string;
	status: TransferStatus;
	version: string;
	originLocationId: string;
	originName: string;
	destinationLocationId: string;
	destinationName: string;
	expectedDispatchDate: string;
	expectedArrivalDate: string;
	dispatchedDate: string | null;
	receivedDate: string | null;
	note: string | null;
	lines: AdminTransferLineDto[];
};
export type AdminTransferListQuery = {
	view?: "open" | "done";
	cursor?: string;
	limit?: number;
};
export type AdminTransferPageDto = {
	rows: AdminTransferDto[];
	nextCursor: string | null;
};

export type Versioned = { commandId: string; skuId: string; expectedVersion: string };
export type TransferActionInput = { commandId: string; transferId: string; expectedVersion: string };
export type AdminInputs = {
	track: { commandId: string; sku: string; unit: Unit; opening: string; display: DisplaySettings; note?: string };
	adjust: Versioned & { delta: string; note?: string };
	receive: Versioned & { quantity: string; note?: string };
	quarantine: Versioned & { quantity: string; note?: string };
	revert: Versioned & { receiptId: string };
	setDisplay: Versioned & { display: DisplaySettings };
	untrack: Versioned;
	createLocation: { commandId: string; name: string };
	renameLocation: { commandId: string; locationId: string; name: string };
	archiveLocation: { commandId: string; locationId: string };
	restoreLocation: { commandId: string; locationId: string };
	createTransfer: {
		commandId: string;
		originLocationId: string;
		destinationLocationId: string;
		lines: { skuId: string; quantity: string }[];
		expectedDispatchDate: string;
		expectedArrivalDate: string;
		note?: string;
	};
	dispatchTransfer: TransferActionInput;
	receiveTransfer: TransferActionInput;
	cancelTransfer: TransferActionInput;
};
export type AdminCommand = { [K in keyof AdminInputs]: { action: K; input: AdminInputs[K] } }[keyof AdminInputs];
export type AdminAck = { commandId: string; receiptId: string };
export type LocationAck = AdminAck & { locationId: string };
export type TransferAck = AdminAck & { transferId: string; reference: string };
export interface InventoryAdminClient {
	getState(): Promise<InventoryStateDto>;
	getReceipts(skuId: string): Promise<InventoryReceiptDto[]>;
	track(input: AdminInputs["track"]): Promise<AdminAck>;
	adjust(input: AdminInputs["adjust"]): Promise<AdminAck>;
	receive(input: AdminInputs["receive"]): Promise<AdminAck>;
	quarantine(input: AdminInputs["quarantine"]): Promise<AdminAck>;
	revert(input: AdminInputs["revert"]): Promise<AdminAck>;
	setDisplay(input: AdminInputs["setDisplay"]): Promise<AdminAck>;
	untrack(input: AdminInputs["untrack"]): Promise<AdminAck>;
	listLocations?(): Promise<AdminLocationDto[]>;
	createLocation?(input: AdminInputs["createLocation"]): Promise<LocationAck>;
	renameLocation?(input: AdminInputs["renameLocation"]): Promise<AdminAck>;
	archiveLocation?(input: AdminInputs["archiveLocation"]): Promise<AdminAck>;
	restoreLocation?(input: AdminInputs["restoreLocation"]): Promise<AdminAck>;
	listTransfers?(query?: AdminTransferListQuery): Promise<AdminTransferPageDto>;
	createTransfer?(input: AdminInputs["createTransfer"]): Promise<TransferAck>;
	dispatchTransfer?(input: AdminInputs["dispatchTransfer"]): Promise<AdminAck>;
	receiveTransfer?(input: AdminInputs["receiveTransfer"]): Promise<AdminAck>;
	cancelTransfer?(input: AdminInputs["cancelTransfer"]): Promise<AdminAck>;
}

export function quantity(raw: string, unit: Unit, signed = false): string {
	if (typeof raw !== "string" || raw.length > 100 || !/^[+-]?\d+(?:\.\d+)?$/u.test(raw) || (!signed && raw.startsWith("-"))) {
		throw new InventoryError("VALIDATION", signed ? "Enter a signed decimal." : "Enter a non-negative count.");
	}
	const value = addExactDecimal("0", raw.replace(/^\+/u, ""));
	if (unit === "each" && value.includes(".")) throw new InventoryError("VALIDATION", "Enter whole units only.");
	return value;
}

export function packQuantity(packsRaw: string, unitsPerPackRaw: string, unit: Unit): string {
	const packs = quantity(packsRaw, "each");
	if (compareExactDecimal(packs, "0") <= 0) throw new InventoryError("VALIDATION", "Enter at least 1 pack.");
	const perPack = quantity(unitsPerPackRaw, unit);
	if (compareExactDecimal(perPack, "0") <= 0) throw new InventoryError("VALIDATION", "Enter a positive pack size.");
	return quantity(multiplyExactDecimal(packs, perPack), unit);
}

export function countDelta(row: InventoryRowDto, raw: string, relative = false): string {
	const value = quantity(raw, row.unit, relative);
	const target = relative ? addExactDecimal(row.onHand, value) : value;
	if (compareExactDecimal(target, row.reserved) < 0 || compareExactDecimal(target, "0") < 0) {
		throw new InventoryError("VALIDATION", "Count cannot be below the quantity held.");
	}
	return subtractExactDecimal(target, row.onHand);
}
