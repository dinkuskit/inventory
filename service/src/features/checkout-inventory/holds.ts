import {
	addExactDecimal,
	subtractExactDecimal,
} from "../../domain/exact-decimal.ts";
import {
	COMMAND_RESULT_SCHEMA,
	RECEIPT_SCHEMA,
	assertBalanceConservationInvariant,
	normalizeCommandPrincipal,
	type BalanceRecord,
	type CommandPrincipal,
	type ExactQuantity,
} from "../../domain/opening-balance.ts";
import type {
	InventoryStore,
	InventoryTransaction,
	StockReservationBatchCommit,
} from "../../storage/inventory-store.ts";
import {
	assertReservationTransition,
	holdIsOpen,
	reservationOrderLineKey,
	type ReservationRecord,
	type StockReservationBalanceEffect,
} from "../stock-reservation/index.ts";
import {
	CHECKOUT_RELEASE_TYPE,
	checkoutReleaseCommandId,
	checkoutReserveCommandId,
	type CheckoutInventoryReceiptV2,
	type CheckoutInventoryResult,
} from "./domain.ts";

export const CHECKOUT_HOLD_PROTOCOL_VERSION = 1 as const;
export const CHECKOUT_HOLD_REF_VERSION = 1 as const;
export const CHECKOUT_HOLD_REF_FORMAT =
	"dkh1:<kind>:<generation>:<uri_encoded_order_id>" as const;
export const CHECKOUT_HOLD_CAPABILITIES_SCHEMA =
	"dinkuskit.inventory.checkout-hold-capabilities/v1" as const;
export const CHECKOUT_HOLD_RECEIPT_SCHEMA =
	"dinkuskit.inventory.checkout-hold-receipt/v1" as const;
export const CHECKOUT_HOLD_NOT_HELD_RECEIPT_SCHEMA =
	"dinkuskit.inventory.checkout-hold-not-held/v1" as const;
export const CHECKOUT_HOLD_KINDS = ["stock"] as const;

export type CheckoutHoldKind = (typeof CHECKOUT_HOLD_KINDS)[number];
export type CheckoutHoldStatus = "pinned" | "released" | "consumed" | "not_held";

export type CheckoutHoldCapabilitiesResponse = Readonly<{
	ok: true;
	schema: typeof CHECKOUT_HOLD_CAPABILITIES_SCHEMA;
	protocolVersion: typeof CHECKOUT_HOLD_PROTOCOL_VERSION;
	holdRefVersion: typeof CHECKOUT_HOLD_REF_VERSION;
	holdRefFormat: typeof CHECKOUT_HOLD_REF_FORMAT;
	notHeldReceiptSchema: typeof CHECKOUT_HOLD_NOT_HELD_RECEIPT_SCHEMA;
	holdReceiptSchema: typeof CHECKOUT_HOLD_RECEIPT_SCHEMA;
	capabilities: Readonly<{
		deterministicHoldRefs: true;
		durableNotHeldFencing: true;
		generationFencing: true;
		atomicConsumptionSerialization: true;
		supersessionGate: "prohibit_unresolved_release";
	}>;
}>;

export type CheckoutHoldPinReceipt = Readonly<{
	schema: typeof CHECKOUT_HOLD_RECEIPT_SCHEMA;
	receiptId: string;
	outcome: "pinned";
	orderId: string;
	generation: number;
	holdKind: CheckoutHoldKind;
	holdRef: string;
	operationKey: string;
	attemptId: string | null;
	linkedOperationId: string | null;
	siteId: string;
	poolId: string;
	committedAt: string;
	ownershipVersion: number;
}>;

export type CheckoutHoldReleaseReceipt = Readonly<{
	schema: typeof CHECKOUT_HOLD_RECEIPT_SCHEMA;
	receiptId: string;
	outcome: "released";
	orderId: string;
	generation: number;
	holdKind: CheckoutHoldKind;
	holdRef: string;
	operationKey: string;
	attemptId: string | null;
	linkedOperationId: string | null;
	releasedReservationIds: readonly string[];
	siteId: string;
	poolId: string;
	committedAt: string;
	ownershipVersion: number;
}>;

export type CheckoutHoldNotHeldReceipt = Readonly<{
	schema: typeof CHECKOUT_HOLD_NOT_HELD_RECEIPT_SCHEMA;
	receiptId: string;
	outcome: "not-held";
	fencedPin: true;
	orderId: string;
	generation: number;
	holdKind: CheckoutHoldKind;
	holdRef: string;
	operationKey: string;
	attemptId: string | null;
	siteId: string;
	poolId: string;
	committedAt: string;
	ownershipVersion: number;
}>;

export type CheckoutHoldConsumedReceipt = Readonly<{
	schema: typeof CHECKOUT_HOLD_RECEIPT_SCHEMA;
	receiptId: string;
	outcome: "consumed";
	orderId: string;
	generation: number;
	holdKind: CheckoutHoldKind;
	holdRef: string;
	operationKey: string;
	attemptId: string | null;
	linkedOperationId: string | null;
	siteId: string;
	poolId: string;
	committedAt: string;
	ownershipVersion: number;
}>;

export type CheckoutHoldTerminalReceipt =
	| CheckoutHoldReleaseReceipt
	| CheckoutHoldNotHeldReceipt
	| CheckoutHoldConsumedReceipt;

export type CheckoutHoldReceipt =
	| CheckoutHoldPinReceipt
	| CheckoutHoldTerminalReceipt;

export type CheckoutHoldOwnerRecord = Readonly<{
	poolId: string;
	siteId: string;
	orderId: string;
	holdKind: CheckoutHoldKind;
	currentGeneration: number;
	holdRef: string;
	attemptId: string | null;
	operationKey: string;
	linkedOperationId: string | null;
	status: CheckoutHoldStatus;
	releaseObligated: boolean;
	version: number;
	updatedAt: string;
}>;

export type CheckoutHoldSlotRecord = Readonly<{
	poolId: string;
	siteId: string;
	orderId: string;
	holdKind: CheckoutHoldKind;
	generation: number;
	holdRef: string;
	attemptId: string | null;
	linkedOperationId: string | null;
	pinOperationKey: string | null;
	releaseOperationKey: string | null;
	consumeOperationKey: string | null;
	status: CheckoutHoldStatus;
	pinReceipt: CheckoutHoldPinReceipt | null;
	terminalReceipt: CheckoutHoldTerminalReceipt | null;
}>;

export type CheckoutHoldRejectionCode =
	| "INVALID_HOLD_REQUEST"
	| "PROTOCOL_VERSION_MISMATCH"
	| "STALE_GENERATION"
	| "ALREADY_CONSUMED"
	| "HOLD_FENCED_NOT_HELD"
	| "HOLD_FENCED_RELEASED"
	| "UNRESOLVED_RELEASE_OBLIGATION"
	| "HOLD_CONFLICT"
	| "HOLD_ALREADY_RELEASED"
	| "HOLD_NOT_FOUND";

export type CheckoutHoldPinResult =
	| Readonly<{
			ok: true;
			outcome: "pinned";
			orderId: string;
			generation: number;
			holdKind: CheckoutHoldKind;
			holdRef: string;
			alreadyPinned: boolean;
			consumed?: boolean;
			receipt: CheckoutHoldPinReceipt;
	  }>
	| Readonly<{
			ok: false;
			outcome: "rejected";
			code: CheckoutHoldRejectionCode;
			message: string;
			currentGeneration?: number;
			currentStatus?: CheckoutHoldStatus;
			holdRef?: string;
			receipt?: CheckoutHoldTerminalReceipt;
	  }>;

export type CheckoutHoldReleaseResult =
	| Readonly<{
			ok: true;
			outcome: "released" | "not-held";
			orderId: string;
			generation: number;
			holdKind: CheckoutHoldKind;
			holdRef: string;
			alreadyReleased: boolean;
			notHeld: boolean;
			receipt: CheckoutHoldReleaseReceipt | CheckoutHoldNotHeldReceipt;
	  }>
	| Readonly<{
			ok: false;
			outcome: "rejected";
			code: CheckoutHoldRejectionCode;
			message: string;
			currentGeneration?: number;
			currentStatus?: CheckoutHoldStatus;
			holdRef?: string;
	  }>;

export type CheckoutHoldConsumeResult =
	| Readonly<{
			ok: true;
			outcome: "consumed";
			orderId: string;
			generation: number;
			holdKind: CheckoutHoldKind;
			holdRef: string;
			alreadyConsumed: boolean;
			receipt: CheckoutHoldConsumedReceipt;
	  }>
	| Readonly<{
			ok: false;
			outcome: "rejected";
			code: CheckoutHoldRejectionCode;
			message: string;
			currentGeneration?: number;
			currentStatus?: CheckoutHoldStatus;
			holdRef?: string;
			receipt?: CheckoutHoldTerminalReceipt;
	  }>;

export type NormalizedCheckoutHoldInput = Readonly<{
	orderId: string;
	generation: number;
	holdKind: CheckoutHoldKind;
	holdRef: string;
	operationKey: string;
	attemptId: string | null;
	linkedOperationId: string | null;
}>;

export type CheckoutHoldExecution = Readonly<{
	siteId: string;
	principal: CommandPrincipal;
}>;

export type CheckoutHoldDependencies = Readonly<{
	store: InventoryStore;
	poolId: string;
	now: () => Date;
	createReceiptId: () => string;
}>;

export class InvalidCheckoutHoldRequestError extends Error {
	readonly code: CheckoutHoldRejectionCode;
	constructor(message: string, code: CheckoutHoldRejectionCode = "INVALID_HOLD_REQUEST") {
		super(message);
		this.name = "InvalidCheckoutHoldRequestError";
		this.code = code;
	}
}

function hasControlChars(value: string): boolean {
	for (let i = 0; i < value.length; i += 1) {
		const code = value.charCodeAt(i);
		if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return true;
	}
	return false;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		return false;
	}
	const proto = Object.getPrototypeOf(value);
	return proto === Object.prototype || proto === null;
}

function failInvalid(
	message: string,
	code: CheckoutHoldRejectionCode = "INVALID_HOLD_REQUEST",
): never {
	throw new InvalidCheckoutHoldRequestError(message, code);
}

function assertBoundedText(value: unknown, field: string, max = 200): string {
	if (typeof value !== "string") {
		failInvalid(`${field} must be a non-empty string.`);
	}
	const trimmed = value.trim();
	if (trimmed.length === 0 || trimmed.length > max || trimmed !== value) {
		failInvalid(`${field} must be a trimmed string between 1 and ${max} characters.`);
	}
	if (hasControlChars(value)) {
		failInvalid(`${field} contains invalid control characters.`);
	}
	return value;
}

function normalizeHoldKind(value: unknown, field = "kind"): CheckoutHoldKind {
	if (value === "stock" || value === "inventory") {
		return "stock";
	}
	failInvalid(`${field} must be 'stock' or 'inventory'.`);
}

function assertGeneration(value: unknown, field = "generation"): number {
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
		failInvalid(`${field} must be a non-negative safe integer.`);
	}
	return value;
}

/**
 * Formats a deterministic versioned hold reference for `(orderId, generation, kind)`.
 */
export function formatDeterministicCheckoutHoldRef(input: {
	orderId: string;
	generation: number;
	kind?: "stock" | "inventory";
}): string {
	const orderId = assertBoundedText(input.orderId, "orderId", 200);
	const generation = assertGeneration(input.generation, "generation");
	const kind = input.kind === undefined ? "stock" : normalizeHoldKind(input.kind, "kind");
	return `dkh1:${kind}:${generation}:${encodeURIComponent(orderId)}`;
}

/**
 * Parses a `dkh1:<kind>:<generation>:<uri_encoded_order_id>` deterministic hold reference.
 * Returns `null` when the string is not in `dkh1:` format.
 */
export function parseDeterministicCheckoutHoldRef(holdRef: string): {
	orderId: string;
	generation: number;
	holdKind: CheckoutHoldKind;
} | null {
	if (typeof holdRef !== "string" || !holdRef.startsWith("dkh1:")) {
		return null;
	}
	const parts = holdRef.split(":");
	if (parts.length !== 4 || parts[0] !== "dkh1") {
		return null;
	}
	const [, rawKind, rawGeneration, rawOrderId] = parts;
	if (rawKind !== "stock") {
		return null;
	}
	if (!/^(?:0|[1-9]\d*)$/u.test(rawGeneration)) {
		return null;
	}
	const generation = Number(rawGeneration);
	if (!Number.isSafeInteger(generation) || generation < 0) {
		return null;
	}
	if (!rawOrderId) {
		return null;
	}
	let orderId: string;
	try {
		orderId = decodeURIComponent(rawOrderId);
	} catch {
		return null;
	}
	if (
		orderId.length === 0 ||
		orderId.length > 200 ||
		orderId.trim() !== orderId ||
		hasControlChars(orderId)
	) {
		return null;
	}
	// Require canonical URI encoding so non-canonical duplicates cannot alias.
	if (encodeURIComponent(orderId) !== rawOrderId) {
		return null;
	}
	return {
		orderId,
		generation,
		holdKind: "stock",
	};
}

/**
 * Validates capability preflight arguments and returns the negotiated checkout hold capabilities.
 * Fails closed on any version skew or malformed request.
 */
export function negotiateCheckoutHoldCapabilities(
	input: unknown = {},
): CheckoutHoldCapabilitiesResponse {
	if (input !== undefined && !isPlainRecord(input)) {
		failInvalid("Capabilities preflight input must be a plain object.");
	}
	const record = input ?? {};
	for (const key of Object.keys(record)) {
		if (
			key !== "protocolVersion" &&
			key !== "holdRefVersion" &&
			key !== "notHeldReceiptSchema"
		) {
			failInvalid(`Unsupported capability preflight field '${key}'.`);
		}
	}
	if (
		record.protocolVersion !== undefined &&
		record.protocolVersion !== CHECKOUT_HOLD_PROTOCOL_VERSION
	) {
		failInvalid(
			`Unsupported protocolVersion; expected ${CHECKOUT_HOLD_PROTOCOL_VERSION}.`,
			"PROTOCOL_VERSION_MISMATCH",
		);
	}
	if (
		record.holdRefVersion !== undefined &&
		record.holdRefVersion !== CHECKOUT_HOLD_REF_VERSION
	) {
		failInvalid(
			`Unsupported holdRefVersion; expected ${CHECKOUT_HOLD_REF_VERSION}.`,
			"PROTOCOL_VERSION_MISMATCH",
		);
	}
	if (
		record.notHeldReceiptSchema !== undefined &&
		record.notHeldReceiptSchema !== CHECKOUT_HOLD_NOT_HELD_RECEIPT_SCHEMA
	) {
		failInvalid(
			`Unsupported notHeldReceiptSchema; expected ${CHECKOUT_HOLD_NOT_HELD_RECEIPT_SCHEMA}.`,
			"PROTOCOL_VERSION_MISMATCH",
		);
	}
	return {
		ok: true,
		schema: CHECKOUT_HOLD_CAPABILITIES_SCHEMA,
		protocolVersion: CHECKOUT_HOLD_PROTOCOL_VERSION,
		holdRefVersion: CHECKOUT_HOLD_REF_VERSION,
		holdRefFormat: CHECKOUT_HOLD_REF_FORMAT,
		notHeldReceiptSchema: CHECKOUT_HOLD_NOT_HELD_RECEIPT_SCHEMA,
		holdReceiptSchema: CHECKOUT_HOLD_RECEIPT_SCHEMA,
		capabilities: {
			deterministicHoldRefs: true,
			durableNotHeldFencing: true,
			generationFencing: true,
			atomicConsumptionSerialization: true,
			supersessionGate: "prohibit_unresolved_release",
		},
	};
}

const PIN_ALLOWED_KEYS = new Set([
	"orderId",
	"generation",
	"kind",
	"holdKind",
	"holdRef",
	"operationKey",
	"attemptId",
	"linkedOperationId",
]);

const RELEASE_ALLOWED_KEYS = new Set([
	"orderId",
	"generation",
	"kind",
	"holdKind",
	"holdRef",
	"operationKey",
	"attemptId",
]);

function normalizeHoldControlInput(
	input: unknown,
	allowedKeys: ReadonlySet<string>,
): NormalizedCheckoutHoldInput {
	if (!isPlainRecord(input)) {
		failInvalid("Hold control payload must be a plain object.");
	}
	for (const key of Object.keys(input)) {
		if (!allowedKeys.has(key)) {
			failInvalid(`Unsupported hold field '${key}'.`);
		}
	}
	const operationKey = assertBoundedText(input.operationKey, "operationKey", 200);
	const attemptId =
		input.attemptId === undefined || input.attemptId === null
			? null
			: assertBoundedText(input.attemptId, "attemptId", 200);
	const linkedOperationId =
		allowedKeys.has("linkedOperationId") &&
		input.linkedOperationId !== undefined &&
		input.linkedOperationId !== null
			? assertBoundedText(input.linkedOperationId, "linkedOperationId", 200)
			: null;

	const rawKind = input.kind;
	const rawHoldKind = input.holdKind;
	let explicitKind: CheckoutHoldKind | undefined;
	if (rawKind !== undefined && rawHoldKind !== undefined) {
		const left = normalizeHoldKind(rawKind, "kind");
		const right = normalizeHoldKind(rawHoldKind, "holdKind");
		if (left !== right) {
			failInvalid("kind and holdKind disagree.");
		}
		explicitKind = left;
	} else if (rawKind !== undefined) {
		explicitKind = normalizeHoldKind(rawKind, "kind");
	} else if (rawHoldKind !== undefined) {
		explicitKind = normalizeHoldKind(rawHoldKind, "holdKind");
	}

	const rawHoldRef =
		input.holdRef === undefined
			? undefined
			: assertBoundedText(input.holdRef, "holdRef", 512);
	const parsedRef =
		rawHoldRef !== undefined && rawHoldRef.startsWith("dkh1:")
			? parseDeterministicCheckoutHoldRef(rawHoldRef)
			: null;
	if (rawHoldRef !== undefined && rawHoldRef.startsWith("dkh1:") && parsedRef === null) {
		failInvalid("Malformed deterministic holdRef.");
	}

	const orderId =
		input.orderId === undefined
			? parsedRef?.orderId ?? failInvalid("orderId is required.")
			: assertBoundedText(input.orderId, "orderId", 200);
	if (parsedRef && parsedRef.orderId !== orderId) {
		failInvalid("holdRef orderId does not match orderId.");
	}

	const generation =
		input.generation === undefined
			? parsedRef?.generation ?? failInvalid("generation is required.")
			: assertGeneration(input.generation, "generation");
	if (parsedRef && parsedRef.generation !== generation) {
		failInvalid("holdRef generation does not match generation.");
	}

	const holdKind = explicitKind ?? parsedRef?.holdKind ?? "stock";
	if (parsedRef && parsedRef.holdKind !== holdKind) {
		failInvalid("holdRef kind does not match holdKind.");
	}

	const holdRef =
		rawHoldRef ??
		formatDeterministicCheckoutHoldRef({
			orderId,
			generation,
			kind: holdKind,
		});

	return {
		orderId,
		generation,
		holdKind,
		holdRef,
		operationKey,
		attemptId,
		linkedOperationId,
	};
}

export function normalizePinCheckoutHoldInput(input: unknown): NormalizedCheckoutHoldInput {
	return normalizeHoldControlInput(input, PIN_ALLOWED_KEYS);
}

export function normalizeReleaseCheckoutHoldInput(
	input: unknown,
): NormalizedCheckoutHoldInput {
	return normalizeHoldControlInput(input, RELEASE_ALLOWED_KEYS);
}

export function normalizeConsumeCheckoutHoldInput(
	input: unknown,
): NormalizedCheckoutHoldInput {
	return normalizeHoldControlInput(input, RELEASE_ALLOWED_KEYS);
}

function nowIso(now: () => Date): string {
	const value = now();
	if (!(value instanceof Date) || Number.isNaN(value.getTime())) {
		throw new TypeError("now must return a valid Date.");
	}
	return value.toISOString();
}

function nextReceiptId(createReceiptId: () => string): string {
	const value = createReceiptId();
	if (typeof value !== "string" || value.trim().length === 0) {
		throw new TypeError("createReceiptId must return a non-empty string.");
	}
	return value.trim();
}

function incrementVersion(version: string): string {
	return (BigInt(version) + 1n).toString();
}

function balanceQuantities(
	balance: BalanceRecord,
): StockReservationBalanceEffect["balanceBefore"] {
	return {
		onHand: balance.onHand,
		reserved: balance.reserved,
		outgoingTransferCommitted: balance.outgoingTransferCommitted,
		available: balance.available,
		version: balance.version,
	};
}

function releaseBalanceDelta(
	before: BalanceRecord,
	quantity: string,
): BalanceRecord {
	assertBalanceConservationInvariant(before);
	const unit = before.onHand.unit;
	const nextReserved = subtractExactDecimal(before.reserved.value, quantity);
	const nextAvailable = subtractExactDecimal(
		subtractExactDecimal(before.onHand.value, nextReserved),
		before.outgoingTransferCommitted.value,
	);
	const next: BalanceRecord = {
		...before,
		reserved: { value: nextReserved, unit },
		available: { value: nextAvailable, unit },
		version: incrementVersion(before.version),
	};
	assertBalanceConservationInvariant(next);
	return next;
}

function buildBalanceEffect(
	before: BalanceRecord,
	after: BalanceRecord,
	reservedDelta: ExactQuantity,
): StockReservationBalanceEffect {
	return {
		skuId: before.skuId,
		locationId: before.locationId,
		onHandDelta: { value: "0", unit: before.onHand.unit },
		reservedDelta,
		balanceBefore: balanceQuantities(before),
		balanceAfter: balanceQuantities(after),
	};
}

function validateLinkedOperationForPin(
	transaction: InventoryTransaction,
	siteId: string,
	orderId: string,
	holdKind: CheckoutHoldKind,
	linkedOperationId: string,
): CheckoutHoldPinResult | null {
	const existingBound = transaction.getCheckoutHoldOwnerByLinkedOperationId(
		siteId,
		linkedOperationId,
	);
	if (
		existingBound !== null &&
		(existingBound.orderId !== orderId || existingBound.holdKind !== holdKind)
	) {
		return {
			ok: false,
			outcome: "rejected",
			code: "HOLD_CONFLICT",
			message:
				"The linked checkout operation is already bound to another checkout hold.",
			holdRef: existingBound.holdRef,
		};
	}
	const releaseFence = transaction.getCommand<CheckoutInventoryResult>(
		checkoutReleaseCommandId(linkedOperationId),
	);
	if (releaseFence !== null) {
		return {
			ok: false,
			outcome: "rejected",
			code: "HOLD_FENCED_RELEASED",
			message: "The linked checkout reservation has already been released.",
		};
	}
	const reserveCmd = transaction.getCommand<CheckoutInventoryResult>(
		checkoutReserveCommandId(linkedOperationId),
	);
	if (reserveCmd === null || reserveCmd.result.outcome !== "reserved") {
		return {
			ok: false,
			outcome: "rejected",
			code: "HOLD_CONFLICT",
			message: "The linked checkout reservation does not exist.",
		};
	}
	if (reserveCmd.result.receipt.context.siteId !== siteId) {
		return {
			ok: false,
			outcome: "rejected",
			code: "HOLD_CONFLICT",
			message: "The linked checkout reservation belongs to a different site.",
		};
	}
	for (const listed of reserveCmd.result.reservations) {
		const live = transaction.getReservation(listed.reservationId);
		if (live === null) {
			return {
				ok: false,
				outcome: "rejected",
				code: "HOLD_CONFLICT",
				message: "A linked checkout reservation row is missing.",
			};
		}
		if (live.status === "packed" || live.status === "partially_packed" || live.status === "delivered") {
			return {
				ok: false,
				outcome: "rejected",
				code: "ALREADY_CONSUMED",
				message: "The linked checkout reservation has already been consumed.",
			};
		}
		if (!holdIsOpen(live.status)) {
			return {
				ok: false,
				outcome: "rejected",
				code: "HOLD_FENCED_RELEASED",
				message: "The linked checkout reservation is no longer open.",
			};
		}
	}
	return null;
}

function pinInTransaction(
	transaction: InventoryTransaction,
	input: NormalizedCheckoutHoldInput,
	siteId: string,
	poolId: string,
	deps: CheckoutHoldDependencies,
): CheckoutHoldPinResult {
	const existingSlot = transaction.getCheckoutHoldSlot(
		siteId,
		input.orderId,
		input.holdKind,
		input.generation,
	);
	const existingOwner = transaction.getCheckoutHoldOwner(
		siteId,
		input.orderId,
		input.holdKind,
	);

	// 1. Check per-generation slot first so `not-held` tombstones permanently fence
	// late pins for that exact `(orderId, generation, kind)` even across newer generations.
	if (existingSlot !== null) {
		if (existingSlot.status === "not_held") {
			return {
				ok: false,
				outcome: "rejected",
				code: "HOLD_FENCED_NOT_HELD",
				message:
					"This checkout hold generation was already fenced by a prior not-held release.",
				holdRef: existingSlot.holdRef,
				...(existingSlot.terminalReceipt
					? { receipt: existingSlot.terminalReceipt }
					: {}),
			};
		}
		if (existingSlot.status === "released") {
			return {
				ok: false,
				outcome: "rejected",
				code: "HOLD_FENCED_RELEASED",
				message: "This checkout hold generation was already released.",
				holdRef: existingSlot.holdRef,
				...(existingSlot.terminalReceipt
					? { receipt: existingSlot.terminalReceipt }
					: {}),
			};
		}
		const exactRetry =
			existingSlot.pinOperationKey === input.operationKey &&
			existingSlot.holdRef === input.holdRef &&
			(existingSlot.attemptId ?? null) === input.attemptId &&
			(existingSlot.linkedOperationId ?? null) === input.linkedOperationId;
		if (existingSlot.status === "consumed") {
			if (exactRetry && existingSlot.pinReceipt !== null) {
				return {
					ok: true,
					outcome: "pinned",
					orderId: input.orderId,
					generation: input.generation,
					holdKind: input.holdKind,
					holdRef: existingSlot.holdRef,
					alreadyPinned: true,
					consumed: true,
					receipt: existingSlot.pinReceipt,
				};
			}
			return {
				ok: false,
				outcome: "rejected",
				code: "ALREADY_CONSUMED",
				message: "This checkout hold generation was already consumed.",
				holdRef: existingSlot.holdRef,
			};
		}
		if (exactRetry && existingSlot.pinReceipt !== null) {
			return {
				ok: true,
				outcome: "pinned",
				orderId: input.orderId,
				generation: input.generation,
				holdKind: input.holdKind,
				holdRef: existingSlot.holdRef,
				alreadyPinned: true,
				receipt: existingSlot.pinReceipt,
			};
		}
		return {
			ok: false,
			outcome: "rejected",
			code: "HOLD_CONFLICT",
			message:
				"This checkout hold generation is already pinned with different parameters.",
			holdRef: existingSlot.holdRef,
		};
	}

	// 2. Enforce monotonic generation and OpenAI Round-4 Blocker #2 supersession gate.
	if (existingOwner !== null) {
		if (input.generation < existingOwner.currentGeneration) {
			return {
				ok: false,
				outcome: "rejected",
				code: "STALE_GENERATION",
				message: "A newer generation already owns this checkout hold.",
				currentGeneration: existingOwner.currentGeneration,
				currentStatus: existingOwner.status,
				holdRef: existingOwner.holdRef,
			};
		}
		if (input.generation > existingOwner.currentGeneration) {
			if (existingOwner.status === "consumed") {
				return {
					ok: false,
					outcome: "rejected",
					code: "ALREADY_CONSUMED",
					message:
						"Cannot supersede a checkout hold that was already consumed by payment.",
					currentGeneration: existingOwner.currentGeneration,
					currentStatus: existingOwner.status,
					holdRef: existingOwner.holdRef,
				};
			}
			if (existingOwner.status === "pinned" || existingOwner.releaseObligated) {
				return {
					ok: false,
					outcome: "rejected",
					code: "UNRESOLVED_RELEASE_OBLIGATION",
					message:
						"Cannot supersede ownership while an earlier generation has unresolved release obligations.",
					currentGeneration: existingOwner.currentGeneration,
					currentStatus: existingOwner.status,
					holdRef: existingOwner.holdRef,
				};
			}
		}
	}

	if (input.linkedOperationId !== null) {
		const linkedRejection = validateLinkedOperationForPin(
			transaction,
			siteId,
			input.orderId,
			input.holdKind,
			input.linkedOperationId,
		);
		if (linkedRejection !== null) {
			return linkedRejection;
		}
	}

	const committedAt = nowIso(deps.now);
	const ownershipVersion = existingOwner === null ? 1 : existingOwner.version + 1;
	const pinReceipt: CheckoutHoldPinReceipt = {
		schema: CHECKOUT_HOLD_RECEIPT_SCHEMA,
		receiptId: nextReceiptId(deps.createReceiptId),
		outcome: "pinned",
		orderId: input.orderId,
		generation: input.generation,
		holdKind: input.holdKind,
		holdRef: input.holdRef,
		operationKey: input.operationKey,
		attemptId: input.attemptId,
		linkedOperationId: input.linkedOperationId,
		siteId,
		poolId,
		committedAt,
		ownershipVersion,
	};

	const nextOwner: CheckoutHoldOwnerRecord = {
		poolId,
		siteId,
		orderId: input.orderId,
		holdKind: input.holdKind,
		currentGeneration: input.generation,
		holdRef: input.holdRef,
		attemptId: input.attemptId,
		operationKey: input.operationKey,
		linkedOperationId: input.linkedOperationId,
		status: "pinned",
		releaseObligated: true,
		version: ownershipVersion,
		updatedAt: committedAt,
	};
	const nextSlot: CheckoutHoldSlotRecord = {
		poolId,
		siteId,
		orderId: input.orderId,
		holdKind: input.holdKind,
		generation: input.generation,
		holdRef: input.holdRef,
		attemptId: input.attemptId,
		linkedOperationId: input.linkedOperationId,
		pinOperationKey: input.operationKey,
		releaseOperationKey: null,
		consumeOperationKey: null,
		status: "pinned",
		pinReceipt,
		terminalReceipt: null,
	};

	transaction.commitCheckoutHoldMutation({
		previousOwner: existingOwner,
		owner: nextOwner,
		previousSlot: null,
		slot: nextSlot,
	});

	return {
		ok: true,
		outcome: "pinned",
		orderId: input.orderId,
		generation: input.generation,
		holdKind: input.holdKind,
		holdRef: input.holdRef,
		alreadyPinned: false,
		receipt: pinReceipt,
	};
}

function releaseLinkedReservations(
	transaction: InventoryTransaction,
	linkedOperationId: string,
	principal: CommandPrincipal,
	siteId: string,
	poolId: string,
	releasedAt: string,
	deps: CheckoutHoldDependencies,
):
	| {
			ok: true;
			reservationBatch?: {
				commandId: string;
				commandDigest: string;
				reservations: readonly Readonly<{
					previous: ReservationRecord;
					reservation: ReservationRecord;
					orderLineKey: string;
				}>[];
				balances: readonly Readonly<{
					previous: BalanceRecord;
					balance: BalanceRecord;
				}>[];
				receipt: CheckoutInventoryReceiptV2;
				result: CheckoutInventoryResult;
			};
			releasedIds: string[];
	  }
	| { ok: false; code: CheckoutHoldRejectionCode; message: string } {
	const reserveCmd = transaction.getCommand<CheckoutInventoryResult>(
		checkoutReserveCommandId(linkedOperationId),
	);
	if (reserveCmd === null || reserveCmd.result.outcome !== "reserved") {
		return { ok: true, releasedIds: [] };
	}
	const releaseCommandId = checkoutReleaseCommandId(linkedOperationId);
	const existingRelease = transaction.getCommand<CheckoutInventoryResult>(releaseCommandId);
	const currents: ReservationRecord[] = [];
	for (const listed of reserveCmd.result.reservations) {
		const live = transaction.getReservation(listed.reservationId);
		if (live === null) {
			return {
				ok: false,
				code: "HOLD_CONFLICT",
				message: "Linked checkout reservation row is missing.",
			};
		}
		if (
			live.status === "packed" ||
			live.status === "partially_packed" ||
			live.status === "delivered"
		) {
			return {
				ok: false,
				code: "ALREADY_CONSUMED",
				message: "Linked checkout stock reservation has already been packed or delivered.",
			};
		}
		if (holdIsOpen(live.status)) {
			currents.push(live);
		}
	}
	if (currents.length === 0) {
		return { ok: true, releasedIds: [] };
	}

	const originals = new Map<string, BalanceRecord>();
	const working = new Map<string, BalanceRecord>();
	const canceled: ReservationRecord[] = [];
	const holds: Array<{ before: ReservationRecord; after: ReservationRecord }> = [];
	const effects: StockReservationBalanceEffect[] = [];

	for (const current of currents) {
		const key = `${current.locationId}:${current.skuId}`;
		let before = working.get(key);
		if (before === undefined) {
			const loaded = transaction.getBalance({
				poolId,
				locationId: current.locationId,
				skuId: current.skuId,
			});
			if (loaded === null) {
				throw new Error("An active checkout hold is missing its balance row.");
			}
			originals.set(key, loaded);
			before = loaded;
		}
		const after = releaseBalanceDelta(before, current.quantity.value);
		working.set(key, after);
		assertReservationTransition(current.status, "canceled");
		const next: ReservationRecord = {
			...current,
			status: "canceled",
			version: incrementVersion(current.version),
			canceledAt: releasedAt,
			canceledBy: principal,
		};
		canceled.push(next);
		holds.push({ before: current, after: next });
		effects.push(
			buildBalanceEffect(before, after, {
				value: `-${current.quantity.value}`,
				unit: current.quantity.unit,
			}),
		);
	}

	if (existingRelease !== null) {
		return {
			ok: false,
			code: "HOLD_CONFLICT",
			message: "Linked checkout release command already exists with live reservations.",
		};
	}

	const committedReceipt: CheckoutInventoryReceiptV2 = {
		schema: RECEIPT_SCHEMA,
		receiptId: nextReceiptId(deps.createReceiptId),
		commandId: releaseCommandId,
		commandDigest: reserveCmd.commandDigest,
		status: "committed",
		type: CHECKOUT_RELEASE_TYPE,
		committedAt: releasedAt,
		principal,
		context: { siteId, poolId },
		operationId: linkedOperationId,
		binding: reserveCmd.result.receipt.binding,
		holds,
		effects,
		references: holds.map((hold) => hold.after.orderLine),
	};
	const result: CheckoutInventoryResult = {
		schema: COMMAND_RESULT_SCHEMA,
		outcome: "released",
		commandId: releaseCommandId,
		reservations: canceled,
		receipt: committedReceipt,
	};
	return {
		ok: true,
		releasedIds: canceled.map((r) => r.reservationId),
		reservationBatch: {
			commandId: releaseCommandId,
			commandDigest: reserveCmd.commandDigest,
			reservations: holds.map((hold) => ({
				previous: hold.before,
				reservation: hold.after,
				orderLineKey: reservationOrderLineKey(hold.before.orderLine),
			})),
			balances: [...working.entries()].map(([key, balance]) => ({
				previous: originals.get(key) as BalanceRecord,
				balance,
			})),
			receipt: committedReceipt,
			result,
		},
	};
}

function releaseInTransaction(
	transaction: InventoryTransaction,
	input: NormalizedCheckoutHoldInput,
	siteId: string,
	poolId: string,
	principal: CommandPrincipal,
	deps: CheckoutHoldDependencies,
): CheckoutHoldReleaseResult {
	const existingOwner = transaction.getCheckoutHoldOwner(
		siteId,
		input.orderId,
		input.holdKind,
	);
	const existingSlot = transaction.getCheckoutHoldSlot(
		siteId,
		input.orderId,
		input.holdKind,
		input.generation,
	);

	// 1. Stale-generation release always fails closed with STALE_GENERATION.
	if (existingOwner !== null && input.generation < existingOwner.currentGeneration) {
		return {
			ok: false,
			outcome: "rejected",
			code: "STALE_GENERATION",
			message: "Cannot release a stale checkout hold generation.",
			currentGeneration: existingOwner.currentGeneration,
			currentStatus: existingOwner.status,
			holdRef: existingOwner.holdRef,
		};
	}

	// 2. Inspect existing slot for exact `(orderId, generation, kind)`.
	if (existingSlot !== null) {
		if (existingSlot.holdRef !== input.holdRef) {
			return {
				ok: false,
				outcome: "rejected",
				code: "HOLD_CONFLICT",
				message: "Release holdRef does not match the recorded hold.",
				holdRef: existingSlot.holdRef,
			};
		}
		if (
			input.attemptId !== null &&
			existingSlot.attemptId !== null &&
			existingSlot.attemptId !== input.attemptId
		) {
			return {
				ok: false,
				outcome: "rejected",
				code: "HOLD_CONFLICT",
				message: "Release attemptId does not match the recorded hold.",
				holdRef: existingSlot.holdRef,
			};
		}
		if (existingSlot.status === "consumed") {
			return {
				ok: false,
				outcome: "rejected",
				code: "ALREADY_CONSUMED",
				message: "Cannot release a hold that has already been consumed by payment.",
				currentGeneration: existingOwner?.currentGeneration ?? existingSlot.generation,
				currentStatus: "consumed",
				holdRef: existingSlot.holdRef,
			};
		}
		if (existingSlot.status === "released" || existingSlot.status === "not_held") {
			const terminal = existingSlot.terminalReceipt;
			if (
				terminal === null ||
				(terminal.outcome !== "released" && terminal.outcome !== "not-held")
			) {
				throw new Error("Released checkout hold slot is missing its durable receipt.");
			}
			return {
				ok: true,
				outcome: terminal.outcome,
				orderId: input.orderId,
				generation: input.generation,
				holdKind: input.holdKind,
				holdRef: existingSlot.holdRef,
				alreadyReleased: true,
				notHeld: terminal.outcome === "not-held",
				receipt: terminal,
			};
		}

		// Transition `pinned` -> `released` atomically.
		const releasedAt = nowIso(deps.now);
		let releasedReservationIds: string[] = [];
		let reservationBatch: StockReservationBatchCommit | undefined;

		if (existingSlot.linkedOperationId !== null) {
			const linked = releaseLinkedReservations(
				transaction,
				existingSlot.linkedOperationId,
				principal,
				siteId,
				poolId,
				releasedAt,
				deps,
			);
			if (!linked.ok) {
				return {
					ok: false,
					outcome: "rejected",
					code: linked.code,
					message: linked.message,
					currentGeneration: existingOwner?.currentGeneration ?? existingSlot.generation,
					currentStatus: existingOwner?.status ?? existingSlot.status,
					holdRef: existingSlot.holdRef,
				};
			}
			releasedReservationIds = linked.releasedIds;
			reservationBatch = linked.reservationBatch;
		}

		const nextVersion = existingOwner ? existingOwner.version + 1 : 1;
		const releaseReceipt: CheckoutHoldReleaseReceipt = {
			schema: CHECKOUT_HOLD_RECEIPT_SCHEMA,
			receiptId: nextReceiptId(deps.createReceiptId),
			outcome: "released",
			orderId: input.orderId,
			generation: input.generation,
			holdKind: input.holdKind,
			holdRef: existingSlot.holdRef,
			operationKey: input.operationKey,
			attemptId: existingSlot.attemptId ?? input.attemptId,
			linkedOperationId: existingSlot.linkedOperationId,
			releasedReservationIds,
			siteId,
			poolId,
			committedAt: releasedAt,
			ownershipVersion: nextVersion,
		};

		const nextOwner: CheckoutHoldOwnerRecord = {
			poolId,
			siteId,
			orderId: input.orderId,
			holdKind: input.holdKind,
			currentGeneration: input.generation,
			holdRef: existingSlot.holdRef,
			attemptId: existingSlot.attemptId ?? input.attemptId,
			operationKey: input.operationKey,
			linkedOperationId: existingSlot.linkedOperationId,
			status: "released",
			releaseObligated: false,
			version: nextVersion,
			updatedAt: releasedAt,
		};
		const nextSlot: CheckoutHoldSlotRecord = {
			...existingSlot,
			releaseOperationKey: input.operationKey,
			status: "released",
			terminalReceipt: releaseReceipt,
		};

		transaction.commitCheckoutHoldMutation({
			previousOwner: existingOwner,
			owner: nextOwner,
			previousSlot: existingSlot,
			slot: nextSlot,
			reservationBatch,
		});

		return {
			ok: true,
			outcome: "released",
			orderId: input.orderId,
			generation: input.generation,
			holdKind: input.holdKind,
			holdRef: existingSlot.holdRef,
			alreadyReleased: false,
			notHeld: false,
			receipt: releaseReceipt,
		};
	}

	// 3. Unpinned / never-pinned `(orderId, generation, kind)`:
	if (existingOwner !== null && existingOwner.status === "consumed") {
		return {
			ok: false,
			outcome: "rejected",
			code: "ALREADY_CONSUMED",
			message: "Cannot release a hold for an order that was already consumed.",
			currentGeneration: existingOwner.currentGeneration,
			currentStatus: existingOwner.status,
			holdRef: existingOwner.holdRef,
		};
	}

	// Persist durable `not-held` tombstone for this exact `(orderId, generation, kind)`.
	// If an earlier generation is still `pinned`, keep `existingOwner` intact while fencing this new slot.
	const recordedAt = nowIso(deps.now);
	const keepExistingPinnedOwner =
		existingOwner !== null &&
		(existingOwner.status === "pinned" || existingOwner.releaseObligated);
	const ownershipVersion = keepExistingPinnedOwner
		? existingOwner.version
		: existingOwner === null
			? 1
			: existingOwner.version + 1;

	const notHeldReceipt: CheckoutHoldNotHeldReceipt = {
		schema: CHECKOUT_HOLD_NOT_HELD_RECEIPT_SCHEMA,
		receiptId: nextReceiptId(deps.createReceiptId),
		outcome: "not-held",
		fencedPin: true,
		orderId: input.orderId,
		generation: input.generation,
		holdKind: input.holdKind,
		holdRef: input.holdRef,
		operationKey: input.operationKey,
		attemptId: input.attemptId,
		siteId,
		poolId,
		committedAt: recordedAt,
		ownershipVersion,
	};

	const nextSlot: CheckoutHoldSlotRecord = {
		poolId,
		siteId,
		orderId: input.orderId,
		holdKind: input.holdKind,
		generation: input.generation,
		holdRef: input.holdRef,
		attemptId: input.attemptId,
		linkedOperationId: null,
		pinOperationKey: null,
		releaseOperationKey: input.operationKey,
		consumeOperationKey: null,
		status: "not_held",
		pinReceipt: null,
		terminalReceipt: notHeldReceipt,
	};

	const ownerWrite = keepExistingPinnedOwner
		? null
		: {
				previousOwner: existingOwner,
				owner: {
					poolId,
					siteId,
					orderId: input.orderId,
					holdKind: input.holdKind,
					currentGeneration: input.generation,
					holdRef: input.holdRef,
					attemptId: input.attemptId,
					operationKey: input.operationKey,
					linkedOperationId: null,
					status: "not_held" as const,
					releaseObligated: false,
					version: ownershipVersion,
					updatedAt: recordedAt,
				},
			};

	transaction.commitCheckoutHoldMutation({
		previousOwner: ownerWrite?.previousOwner ?? null,
		owner: ownerWrite?.owner ?? null,
		previousSlot: null,
		slot: nextSlot,
	});

	return {
		ok: true,
		outcome: "not-held",
		orderId: input.orderId,
		generation: input.generation,
		holdKind: input.holdKind,
		holdRef: input.holdRef,
		alreadyReleased: false,
		notHeld: true,
		receipt: notHeldReceipt,
	};
}

function consumeInTransaction(
	transaction: InventoryTransaction,
	input: NormalizedCheckoutHoldInput,
	siteId: string,
	poolId: string,
	deps: CheckoutHoldDependencies,
): CheckoutHoldConsumeResult {
	const existingOwner = transaction.getCheckoutHoldOwner(
		siteId,
		input.orderId,
		input.holdKind,
	);
	const existingSlot = transaction.getCheckoutHoldSlot(
		siteId,
		input.orderId,
		input.holdKind,
		input.generation,
	);

	if (existingOwner !== null && input.generation < existingOwner.currentGeneration) {
		return {
			ok: false,
			outcome: "rejected",
			code: "STALE_GENERATION",
			message: "Cannot consume a stale checkout hold generation.",
			currentGeneration: existingOwner.currentGeneration,
			currentStatus: existingOwner.status,
			holdRef: existingOwner.holdRef,
		};
	}

	if (existingSlot === null) {
		return {
			ok: false,
			outcome: "rejected",
			code: "HOLD_NOT_FOUND",
			message: "No pinned checkout hold exists for this generation.",
		};
	}

	if (existingSlot.holdRef !== input.holdRef) {
		return {
			ok: false,
			outcome: "rejected",
			code: "HOLD_CONFLICT",
			message: "Consume holdRef does not match the recorded hold.",
			holdRef: existingSlot.holdRef,
		};
	}
	if (
		input.attemptId !== null &&
		existingSlot.attemptId !== null &&
		existingSlot.attemptId !== input.attemptId
	) {
		return {
			ok: false,
			outcome: "rejected",
			code: "HOLD_CONFLICT",
			message: "Consume attemptId does not match the recorded hold.",
			holdRef: existingSlot.holdRef,
		};
	}

	if (existingSlot.status === "consumed") {
		if (
			existingSlot.consumeOperationKey === input.operationKey &&
			existingSlot.terminalReceipt?.outcome === "consumed"
		) {
			return {
				ok: true,
				outcome: "consumed",
				orderId: input.orderId,
				generation: input.generation,
				holdKind: input.holdKind,
				holdRef: existingSlot.holdRef,
				alreadyConsumed: true,
				receipt: existingSlot.terminalReceipt,
			};
		}
		return {
			ok: false,
			outcome: "rejected",
			code: "HOLD_CONFLICT",
			message:
				"This checkout hold was already consumed under a different operationKey.",
			holdRef: existingSlot.holdRef,
		};
	}

	if (existingSlot.status === "released" || existingSlot.status === "not_held") {
		return {
			ok: false,
			outcome: "rejected",
			code: "HOLD_ALREADY_RELEASED",
			message:
				"Checkout hold was already released or fenced not-held before payment consumption.",
			currentGeneration: existingOwner?.currentGeneration ?? existingSlot.generation,
			currentStatus: existingSlot.status,
			holdRef: existingSlot.holdRef,
			...(existingSlot.terminalReceipt
				? { receipt: existingSlot.terminalReceipt }
				: {}),
		};
	}

	if (existingSlot.linkedOperationId !== null) {
		const releaseFence = transaction.getCommand<CheckoutInventoryResult>(
			checkoutReleaseCommandId(existingSlot.linkedOperationId),
		);
		if (releaseFence !== null) {
			return {
				ok: false,
				outcome: "rejected",
				code: "HOLD_ALREADY_RELEASED",
				message:
					"Linked checkout stock reservation was already released before payment consumption.",
				currentGeneration: existingOwner?.currentGeneration ?? existingSlot.generation,
				currentStatus: existingSlot.status,
				holdRef: existingSlot.holdRef,
			};
		}
		const reserveCmd = transaction.getCommand<CheckoutInventoryResult>(
			checkoutReserveCommandId(existingSlot.linkedOperationId),
		);
		if (reserveCmd?.result.outcome === "reserved") {
			for (const listed of reserveCmd.result.reservations) {
				const live = transaction.getReservation(listed.reservationId);
				if (live === null || live.status === "canceled") {
					return {
						ok: false,
						outcome: "rejected",
						code: "HOLD_ALREADY_RELEASED",
						message:
							"Linked checkout stock reservation was already released before payment consumption.",
						currentGeneration: existingOwner?.currentGeneration ?? existingSlot.generation,
						currentStatus: existingSlot.status,
						holdRef: existingSlot.holdRef,
					};
				}
			}
		}
	}

	const consumedAt = nowIso(deps.now);
	const nextVersion = existingOwner ? existingOwner.version + 1 : 1;
	const consumeReceipt: CheckoutHoldConsumedReceipt = {
		schema: CHECKOUT_HOLD_RECEIPT_SCHEMA,
		receiptId: nextReceiptId(deps.createReceiptId),
		outcome: "consumed",
		orderId: input.orderId,
		generation: input.generation,
		holdKind: input.holdKind,
		holdRef: existingSlot.holdRef,
		operationKey: input.operationKey,
		attemptId: existingSlot.attemptId ?? input.attemptId,
		linkedOperationId: existingSlot.linkedOperationId,
		siteId,
		poolId,
		committedAt: consumedAt,
		ownershipVersion: nextVersion,
	};

	const nextOwner: CheckoutHoldOwnerRecord = {
		poolId,
		siteId,
		orderId: input.orderId,
		holdKind: input.holdKind,
		currentGeneration: input.generation,
		holdRef: existingSlot.holdRef,
		attemptId: existingSlot.attemptId ?? input.attemptId,
		operationKey: input.operationKey,
		linkedOperationId: existingSlot.linkedOperationId,
		status: "consumed",
		releaseObligated: false,
		version: nextVersion,
		updatedAt: consumedAt,
	};
	const nextSlot: CheckoutHoldSlotRecord = {
		...existingSlot,
		consumeOperationKey: input.operationKey,
		status: "consumed",
		terminalReceipt: consumeReceipt,
	};

	transaction.commitCheckoutHoldMutation({
		previousOwner: existingOwner,
		owner: nextOwner,
		previousSlot: existingSlot,
		slot: nextSlot,
	});

	return {
		ok: true,
		outcome: "consumed",
		orderId: input.orderId,
		generation: input.generation,
		holdKind: input.holdKind,
		holdRef: existingSlot.holdRef,
		alreadyConsumed: false,
		receipt: consumeReceipt,
	};
}

function requireHoldDeps(deps: CheckoutHoldDependencies): string {
	if (deps?.store === undefined) throw new TypeError("store is required.");
	if (typeof deps.poolId !== "string" || deps.poolId.trim().length === 0) {
		throw new TypeError("poolId is required.");
	}
	if (typeof deps.now !== "function") throw new TypeError("now is required.");
	if (typeof deps.createReceiptId !== "function") {
		throw new TypeError("createReceiptId is required.");
	}
	return deps.poolId.trim();
}

function requireExecutionSite(execution: CheckoutHoldExecution): {
	siteId: string;
	principal: CommandPrincipal;
} {
	const siteId = execution?.siteId?.trim();
	if (!siteId) throw new TypeError("siteId is required.");
	const principal = normalizeCommandPrincipal(execution.principal);
	return { siteId, principal };
}

export function createPinCheckoutHold(
	dependencies: CheckoutHoldDependencies,
): (input: unknown, execution: CheckoutHoldExecution) => Promise<CheckoutHoldPinResult> {
	const poolId = requireHoldDeps(dependencies);
	return async (rawInput, executionInput) => {
		const input = normalizePinCheckoutHoldInput(rawInput);
		const { siteId } = requireExecutionSite(executionInput);
		return dependencies.store.runTransaction(poolId, (transaction) =>
			pinInTransaction(transaction, input, siteId, poolId, dependencies),
		);
	};
}

export function createReleaseCheckoutHold(
	dependencies: CheckoutHoldDependencies,
): (
	input: unknown,
	execution: CheckoutHoldExecution,
) => Promise<CheckoutHoldReleaseResult> {
	const poolId = requireHoldDeps(dependencies);
	return async (rawInput, executionInput) => {
		const input = normalizeReleaseCheckoutHoldInput(rawInput);
		const { siteId, principal } = requireExecutionSite(executionInput);
		return dependencies.store.runTransaction(poolId, (transaction) =>
			releaseInTransaction(
				transaction,
				input,
				siteId,
				poolId,
				principal,
				dependencies,
			),
		);
	};
}

export function createConsumeCheckoutHold(
	dependencies: CheckoutHoldDependencies,
): (
	input: unknown,
	execution: CheckoutHoldExecution,
) => Promise<CheckoutHoldConsumeResult> {
	const poolId = requireHoldDeps(dependencies);
	return async (rawInput, executionInput) => {
		const input = normalizeConsumeCheckoutHoldInput(rawInput);
		const { siteId } = requireExecutionSite(executionInput);
		return dependencies.store.runTransaction(poolId, (transaction) =>
			consumeInTransaction(transaction, input, siteId, poolId, dependencies),
		);
	};
}

/**
 * Atomically marks any active pinned checkout hold linked to a packed checkout ticket's
 * `operationId` as consumed so later `holds/release` fails with `ALREADY_CONSUMED`.
 */
export function markLinkedCheckoutHoldsConsumedForTickets(
	transaction: InventoryTransaction,
	siteId: string,
	poolId: string,
	ticketIds: readonly string[],
	operationKey: string,
	dependencies: Pick<CheckoutHoldDependencies, "now" | "createReceiptId">,
): void {
	const seenOps = new Set<string>();
	for (const reservationId of ticketIds) {
		const reservation = transaction.getReservation(reservationId);
		if (!reservation || reservation.orderLine.kind !== "checkout.operation_line") {
			continue;
		}
		let operationId: unknown;
		try {
			[operationId] = JSON.parse(reservation.orderLine.id) as unknown[];
		} catch {
			continue;
		}
		if (typeof operationId !== "string" || seenOps.has(operationId)) {
			continue;
		}
		seenOps.add(operationId);
		const owner = transaction.getCheckoutHoldOwnerByLinkedOperationId(
			siteId,
			operationId,
		);
		if (!owner || owner.status !== "pinned") continue;
		const slot = transaction.getCheckoutHoldSlot(
			siteId,
			owner.orderId,
			owner.holdKind,
			owner.currentGeneration,
		);
		if (!slot || slot.status !== "pinned") continue;
		const consumedAt = nowIso(dependencies.now);
		const nextVersion = owner.version + 1;
		const receipt: CheckoutHoldConsumedReceipt = {
			schema: CHECKOUT_HOLD_RECEIPT_SCHEMA,
			receiptId: nextReceiptId(dependencies.createReceiptId),
			outcome: "consumed",
			orderId: owner.orderId,
			generation: owner.currentGeneration,
			holdKind: owner.holdKind,
			holdRef: owner.holdRef,
			operationKey,
			attemptId: owner.attemptId,
			linkedOperationId: operationId,
			siteId,
			poolId,
			committedAt: consumedAt,
			ownershipVersion: nextVersion,
		};
		transaction.commitCheckoutHoldMutation({
			previousOwner: owner,
			owner: {
				...owner,
				operationKey,
				status: "consumed",
				releaseObligated: false,
				version: nextVersion,
				updatedAt: consumedAt,
			},
			previousSlot: slot,
			slot: {
				...slot,
				consumeOperationKey: operationKey,
				status: "consumed",
				terminalReceipt: receipt,
			},
		});
	}
}
