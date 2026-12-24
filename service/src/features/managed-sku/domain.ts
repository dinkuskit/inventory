import {
	COMMAND_RESULT_SCHEMA,
	COMMAND_SCHEMA,
	digestCanonicalValue,
	normalizeNonNegativeDecimal,
	type CommandPrincipal,
	type ExternalReference,
} from "../../domain/opening-balance.ts";
import { multiplyExactDecimal } from "../../domain/exact-decimal.ts";

export const REGISTER_MANAGED_SKU_TYPE = "sku.register" as const;
export const MANAGED_SKU_UNIT = "each" as const;
export const MANAGED_SKU_UNITS = ["each", "g", "kg", "oz", "lb", "ml", "fl_oz", "l"] as const;
Object.freeze(MANAGED_SKU_UNITS);
export type ManagedSkuUnit = (typeof MANAGED_SKU_UNITS)[number];

export function managedSkuUnit(value: unknown): ManagedSkuUnit {
	const unit = MANAGED_SKU_UNITS.find((candidate) => candidate === value);
	if (!unit) invalid("Unsupported managed SKU unit.");
	return unit;
}

/** Receiving preview only. The supplier's explicit pack size is never a ledger rule. */
export function convertInboundPackQuantity(input: Readonly<{
	purchaseQuantity: string;
	purchaseUnit: string;
	stockUnitsPerPurchaseUnit: string;
	stockUnit: ManagedSkuUnit;
}>) {
	nonEmptyString(input.purchaseUnit, "purchaseUnit");
	const count = normalizeNonNegativeDecimal(input.purchaseQuantity, "purchaseQuantity");
	const size = normalizeNonNegativeDecimal(input.stockUnitsPerPurchaseUnit, "stockUnitsPerPurchaseUnit");
	if (count === "0" || size === "0") invalid("Inbound quantities and pack sizes must be positive.");
	return { value: multiplyExactDecimal(count, size), unit: managedSkuUnit(input.stockUnit) };
}

export type InventorySkuIdentity = Readonly<{
	inventorySkuId: string;
	sku: string;
	displayName: string;
}>;

export type ManagedSkuRecord = Readonly<{
	poolId: string;
	inventorySkuId: string;
	sku: string;
	displayName: string;
	unit: ManagedSkuUnit;
	version: "1";
	registeredAt: string;
	registeredBy: CommandPrincipal;
}>;

export type RegisterManagedSkuCommandV1 = Readonly<{
	schema: typeof COMMAND_SCHEMA;
	commandId: string;
	type: typeof REGISTER_MANAGED_SKU_TYPE;
	context: Readonly<{ siteId: string; poolId: string }>;
	payload: Readonly<{
		sku: string;
		displayNameIfNew: string;
		unit: ManagedSkuUnit;
	}>;
	references: readonly ExternalReference[];
}>;

export type RegisterManagedSkuRejectionCode = "command_id_conflict" | "sku_unit_mismatch";

export type RegisterManagedSkuResult =
	| Readonly<{
			schema: typeof COMMAND_RESULT_SCHEMA;
			outcome: "registered" | "existing";
			commandId: string;
			inventorySku: InventorySkuIdentity;
	  }>
	| Readonly<{
			schema: typeof COMMAND_RESULT_SCHEMA;
			outcome: "rejected";
			commandId: string;
			code: RegisterManagedSkuRejectionCode;
			message: string;
	  }>;

export class InvalidManagedSkuCommandError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "InvalidManagedSkuCommandError";
	}
}

function invalid(message: string): never {
	throw new InvalidManagedSkuCommandError(message);
}

function record(value: unknown, field: string): Record<string, unknown> {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		invalid(`${field} must be an object.`);
	}
	return value as Record<string, unknown>;
}

function exactKeys(
	value: Record<string, unknown>,
	field: string,
	allowed: readonly string[],
): void {
	const unexpected = Object.keys(value).filter((key) => !allowed.includes(key));
	if (unexpected.length > 0) {
		invalid(`${field} contains unsupported fields.`);
	}
}

function nonEmptyString(value: unknown, field: string): string {
	if (typeof value !== "string") {
		invalid(`${field} must be a string.`);
	}
	const normalized = value.trim();
	if (normalized.length === 0) {
		invalid(`${field} must not be empty.`);
	}
	return normalized;
}

function normalizeReferences(value: unknown): readonly ExternalReference[] {
	if (!Array.isArray(value)) {
		invalid("references must be an array.");
	}
	return value.map((reference, index) => {
		const item = record(reference, `references[${index}]`);
		exactKeys(item, `references[${index}]`, ["kind", "id"]);
		return {
			kind: nonEmptyString(item.kind, `references[${index}].kind`),
			id: nonEmptyString(item.id, `references[${index}].id`),
		};
	});
}

export function normalizeRegisterManagedSkuCommand(
	input: unknown,
): RegisterManagedSkuCommandV1 {
	const command = record(input, "command");
	exactKeys(command, "command", [
		"schema",
		"commandId",
		"type",
		"context",
		"payload",
		"references",
	]);
	if (command.schema !== COMMAND_SCHEMA) {
		invalid(`schema must be ${COMMAND_SCHEMA}.`);
	}
	if (command.type !== REGISTER_MANAGED_SKU_TYPE) {
		invalid(`type must be ${REGISTER_MANAGED_SKU_TYPE}.`);
	}

	const context = record(command.context, "context");
	exactKeys(context, "context", ["siteId", "poolId"]);
	const payload = record(command.payload, "payload");
	exactKeys(payload, "payload", ["sku", "displayNameIfNew", "unit"]);

	return {
		schema: COMMAND_SCHEMA,
		commandId: nonEmptyString(command.commandId, "commandId"),
		type: REGISTER_MANAGED_SKU_TYPE,
		context: {
			siteId: nonEmptyString(context.siteId, "context.siteId"),
			poolId: nonEmptyString(context.poolId, "context.poolId"),
		},
		payload: {
			sku: nonEmptyString(payload.sku, "payload.sku"),
			displayNameIfNew: nonEmptyString(
				payload.displayNameIfNew,
				"payload.displayNameIfNew",
			),
			unit: managedSkuUnit(payload.unit),
		},
		references: normalizeReferences(command.references),
	};
}

export async function digestRegisterManagedSkuCommand(
	command: RegisterManagedSkuCommandV1,
): Promise<string> {
	return digestCanonicalValue(command);
}
