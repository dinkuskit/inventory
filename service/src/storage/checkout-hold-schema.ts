import type {
	CheckoutHoldKind,
	CheckoutHoldOwnerRecord,
	CheckoutHoldPinReceipt,
	CheckoutHoldSlotRecord,
	CheckoutHoldStatus,
	CheckoutHoldTerminalReceipt,
} from "../features/checkout-inventory/index.ts";

export function createCheckoutHoldTables(
	execute: (statement: string) => void,
): void {
	execute(
		`CREATE TABLE inventory_checkout_holds (
			pool_id TEXT NOT NULL,
			site_id TEXT NOT NULL,
			order_id TEXT NOT NULL,
			hold_kind TEXT NOT NULL CHECK (hold_kind IN ('stock')),
			current_generation INTEGER NOT NULL CHECK (current_generation >= 0),
			hold_ref TEXT NOT NULL,
			attempt_id TEXT,
			operation_key TEXT NOT NULL,
			linked_operation_id TEXT,
			status TEXT NOT NULL CHECK (status IN ('pinned', 'released', 'consumed', 'not_held')),
			release_obligated INTEGER NOT NULL DEFAULT 0 CHECK (release_obligated IN (0, 1)),
			version INTEGER NOT NULL CHECK (version >= 1),
			updated_at TEXT NOT NULL,
			PRIMARY KEY (pool_id, site_id, order_id, hold_kind)
		) STRICT`,
	);
	execute(
		`CREATE UNIQUE INDEX inventory_checkout_holds_linked_operation
		 ON inventory_checkout_holds (pool_id, site_id, linked_operation_id)
		 WHERE linked_operation_id IS NOT NULL`,
	);
	execute(
		`CREATE TABLE inventory_checkout_hold_slots (
			pool_id TEXT NOT NULL,
			site_id TEXT NOT NULL,
			order_id TEXT NOT NULL,
			hold_kind TEXT NOT NULL CHECK (hold_kind IN ('stock')),
			generation INTEGER NOT NULL CHECK (generation >= 0),
			hold_ref TEXT NOT NULL,
			attempt_id TEXT,
			linked_operation_id TEXT,
			pin_operation_key TEXT,
			release_operation_key TEXT,
			consume_operation_key TEXT,
			status TEXT NOT NULL CHECK (status IN ('pinned', 'released', 'consumed', 'not_held')),
			pin_receipt_json TEXT,
			terminal_receipt_json TEXT,
			PRIMARY KEY (pool_id, site_id, order_id, hold_kind, generation)
		) STRICT`,
	);
}

type RawRow = Record<string, unknown>;

export function checkoutHoldOwnerFrom(
	row: RawRow | undefined,
): CheckoutHoldOwnerRecord | null {
	if (row === undefined) return null;
	return {
		poolId: String(row.pool_id),
		siteId: String(row.site_id),
		orderId: String(row.order_id),
		holdKind: String(row.hold_kind) as CheckoutHoldKind,
		currentGeneration: Number(row.current_generation),
		holdRef: String(row.hold_ref),
		attemptId: row.attempt_id === null ? null : String(row.attempt_id),
		operationKey: String(row.operation_key),
		linkedOperationId:
			row.linked_operation_id === null ? null : String(row.linked_operation_id),
		status: String(row.status) as CheckoutHoldStatus,
		releaseObligated: Number(row.release_obligated) === 1,
		version: Number(row.version),
		updatedAt: String(row.updated_at),
	};
}

export function checkoutHoldSlotFrom(
	row: RawRow | undefined,
): CheckoutHoldSlotRecord | null {
	if (row === undefined) return null;
	return {
		poolId: String(row.pool_id),
		siteId: String(row.site_id),
		orderId: String(row.order_id),
		holdKind: String(row.hold_kind) as CheckoutHoldKind,
		generation: Number(row.generation),
		holdRef: String(row.hold_ref),
		attemptId: row.attempt_id === null ? null : String(row.attempt_id),
		linkedOperationId:
			row.linked_operation_id === null ? null : String(row.linked_operation_id),
		pinOperationKey:
			row.pin_operation_key === null ? null : String(row.pin_operation_key),
		releaseOperationKey:
			row.release_operation_key === null
				? null
				: String(row.release_operation_key),
		consumeOperationKey:
			row.consume_operation_key === null
				? null
				: String(row.consume_operation_key),
		status: String(row.status) as CheckoutHoldStatus,
		pinReceipt:
			row.pin_receipt_json === null
				? null
				: (JSON.parse(String(row.pin_receipt_json)) as CheckoutHoldPinReceipt),
		terminalReceipt:
			row.terminal_receipt_json === null
				? null
				: (JSON.parse(
						String(row.terminal_receipt_json),
					) as CheckoutHoldTerminalReceipt),
	};
}
