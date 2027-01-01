import type {
	BalanceRecord,
	SkuLocationKey,
} from "../domain/opening-balance.ts";
import { normalizeCommandPrincipal } from "../domain/opening-balance.ts";
import type {
	InventoryCommandResult,
	InventoryReceiptV2,
	LocationBalanceBlocker,
	LocationRecord,
} from "../domain/location-registry.ts";
import type { InventoryStockReceiptV2 } from "../domain/inventory-read.ts";
import { sqliteSkuAdmin, visibleBalance } from "./sqlite-sku-admin.ts";
import { buildListReceiptsSql } from "./receipt-history-schema.ts";
import { managedSkuUnit, type ManagedSkuRecord } from "../features/managed-sku/index.ts";
import type {
	ReadStockTransferInput,
	StockTransferRecord,
} from "../features/stock-transfer/index.ts";
import type { ReservationRecord } from "../features/stock-reservation/index.ts";
import type {
	CheckoutHoldKind,
	CheckoutHoldOwnerRecord,
	CheckoutHoldSlotRecord,
} from "../features/checkout-inventory/index.ts";
import {
	checkoutHoldOwnerFrom,
	checkoutHoldSlotFrom,
} from "./checkout-hold-schema.ts";
import type {
	ActiveLocationBalanceSnapshot,
	CheckoutHoldMutationCommit,
	InventoryStore,
	InventoryTransaction,
	ListLocationsQuery,
	ListManagedSkusQuery,
	ListReceiptsQuery,
	ListStockTransfersQuery,
	LocationCommit,
	ManagedSkuCommit,
	OpeningBalanceCommit,
	ReadManagedSkuQuery,
	ReadSkuActiveLocationSnapshotQuery,
	StoredCommandResult,
	StoredOpeningBalanceConfirmation,
	StoredStockAdjustmentConfirmation,
	StoredStockTransferListPage,
	StockAdjustmentCommit,
	StockTransferCommit,
	StockReservationBatchCommit,
	StockReservationCommit,
} from "./inventory-store.ts";

type SqlRow = Record<string, SqlStorageValue>;

function json<T>(value: unknown): T {
	return JSON.parse(String(value)) as T;
}

function first(
	storage: DurableObjectStorage,
	query: string,
	...bindings: unknown[]
): SqlRow | undefined {
	return storage.sql.exec<SqlRow>(query, ...bindings).toArray()[0];
}

function balanceFrom(row: SqlRow | undefined): BalanceRecord | null {
	if (row === undefined) {
		return null;
	}
	const unit = managedSkuUnit(row.unit);
	return {
		poolId: String(row.pool_id),
		locationId: String(row.location_id),
		skuId: String(row.sku_id),
		onHand: { value: String(row.on_hand_value), unit },
		reserved: { value: String(row.reserved_value), unit },
		outgoingTransferCommitted: {
			value: String(row.outgoing_transfer_committed_value),
			unit,
		},
		available: { value: String(row.available_value), unit },
		expected: { value: String(row.expected_value), unit },
		inTransit: { value: String(row.in_transit_value), unit },
		version: String(row.version),
		hasStockHistory: Number(row.has_stock_history) === 1,
	};
}

function stockTransferFrom(row: SqlRow | undefined): StockTransferRecord | null {
	return row === undefined
		? null
		: json<StockTransferRecord>(row.transfer_json);
}

function reservationFrom(row: SqlRow | undefined): ReservationRecord | null {
	return row === undefined
		? null
		: json<ReservationRecord>(row.reservation_json);
}

function locationFrom(row: SqlRow | undefined): LocationRecord | null {
	if (row === undefined) {
		return null;
	}
	return {
		poolId: String(row.pool_id),
		locationId: String(row.location_id),
		name: String(row.name),
		nameKey: String(row.name_key),
		status: String(row.status) as LocationRecord["status"],
		version: String(row.version),
		createdAt: String(row.created_at),
		updatedAt: String(row.updated_at),
		archivedAt: row.archived_at === null ? null : String(row.archived_at),
	};
}

function transferListLocationFrom(
	row: SqlRow,
	prefix: "origin" | "destination",
): LocationRecord {
	const locationId = row[`${prefix}_location_id`];
	if (locationId === null || locationId === undefined) {
		throw new Error("Stored stock transfer references a missing location.");
	}
	return {
		poolId: String(row[`${prefix}_pool_id`]),
		locationId: String(locationId),
		name: String(row[`${prefix}_name`]),
		nameKey: String(row[`${prefix}_name_key`]),
		status: String(row[`${prefix}_status`]) as LocationRecord["status"],
		version: String(row[`${prefix}_version`]),
		createdAt: String(row[`${prefix}_created_at`]),
		updatedAt: String(row[`${prefix}_updated_at`]),
		archivedAt: row[`${prefix}_archived_at`] === null
			? null
			: String(row[`${prefix}_archived_at`]),
	};
}

function storedStockTransferListRowFrom(row: SqlRow, snapshotUpdatedAt: string) {
	const transfer = stockTransferFrom(row);
	if (transfer === null) {
		throw new Error("Stored stock-transfer list row is missing its transfer.");
	}
	if (
		typeof row.materialized_status !== "string" ||
		row.materialized_status !== transfer.status
	) {
		throw new Error("Stored stock transfer status is inconsistent.");
	}
	if (
		typeof row.sort_date !== "string" ||
		row.sort_date.length === 0 ||
		typeof row.transfer_updated_at !== "string" ||
		row.transfer_updated_at.length === 0 ||
		String(row.transfer_id) !== transfer.transferId ||
		snapshotUpdatedAt.length === 0
	) {
		throw new Error("Stored stock-transfer list position is invalid.");
	}
	return {
		transfer,
		origin: transferListLocationFrom(row, "origin"),
		destination: transferListLocationFrom(row, "destination"),
		position: {
			sortDate: row.sort_date,
			updatedAt: row.transfer_updated_at,
			transferId: transfer.transferId,
			snapshotUpdatedAt,
		},
	};
}

function managedSkuFrom(row: SqlRow | undefined): ManagedSkuRecord | null {
	if (row === undefined || row.sku === null) {
		return null;
	}
	return {
		poolId: String(row.pool_id),
		inventorySkuId: String(row.inventory_sku_id),
		sku: String(row.sku),
		displayName: String(row.display_name),
		unit: managedSkuUnit(row.unit),
		version: "1",
		registeredAt: String(row.registered_at),
		registeredBy: normalizeCommandPrincipal(json(row.registered_by_json)),
	};
}

function activeLocationBalanceSnapshotFrom(
	row: SqlRow,
): ActiveLocationBalanceSnapshot {
	const location = locationFrom(row);
	if (location === null) {
		throw new Error("An active location snapshot row is required.");
	}
	const balance = row.balance_sku_id === null ? null : balanceFrom({
		pool_id: row.pool_id, location_id: row.location_id, sku_id: row.balance_sku_id,
		on_hand_value: row.balance_on_hand_value, reserved_value: row.balance_reserved_value,
		outgoing_transfer_committed_value: row.balance_outgoing_transfer_committed_value,
		available_value: row.balance_available_value, expected_value: row.balance_expected_value,
		in_transit_value: row.balance_in_transit_value, unit: row.balance_unit,
		version: row.balance_version, has_stock_history: row.balance_has_stock_history,
	});
	return { location, balance };
}

function commandFrom<
	TResult extends InventoryCommandResult = InventoryCommandResult,
>(row: SqlRow | undefined): StoredCommandResult<TResult> | null {
	return row === undefined
		? null
		: {
				commandId: String(row.command_id),
				commandDigest: String(row.command_digest),
				result: json<TResult>(row.terminal_result_json),
			};
}

class CloudflareSqliteInventoryTransaction implements InventoryTransaction {
	readonly #backingStorage: DurableObjectStorage;
	readonly #poolId: string;
	#closed = false;

	constructor(storage: DurableObjectStorage, poolId: string) {
		this.#backingStorage = storage;
		this.#poolId = poolId;
	}

	get #storage(): DurableObjectStorage {
		if (this.#closed) {
			throw new Error("Inventory transaction is closed.");
		}
		return this.#backingStorage;
	}

	close(): void {
		this.#closed = true;
	}

	#assertPool(key: SkuLocationKey): void {
		if (key.poolId !== this.#poolId) {
			throw new Error("A transaction cannot cross inventory pools.");
		}
	}

	getCommand<TResult extends InventoryCommandResult = InventoryCommandResult>(
		commandId: string,
	): StoredCommandResult<TResult> | null {
		return commandFrom<TResult>(
			first(
				this.#storage,
				`SELECT command_id, command_digest, terminal_result_json
				 FROM inventory_command_results
				 WHERE command_id = ?`,
				commandId,
			),
		);
	}

	getBalance(key: SkuLocationKey): BalanceRecord | null {
		this.#assertPool(key);
		return balanceFrom(
			first(
				this.#storage,
				`SELECT pool_id, location_id, sku_id, on_hand_value,
				        reserved_value, outgoing_transfer_committed_value,
				        available_value, expected_value, in_transit_value,
				        unit, version,
				        has_stock_history
				 FROM inventory_balances
				 WHERE pool_id = ? AND location_id = ? AND sku_id = ?`,
				key.poolId,
				key.locationId,
				key.skuId,
			),
		);
	}

	getManagedSku(inventorySkuId: string): ManagedSkuRecord | null {
		return managedSkuFrom(
			first(
				this.#storage,
				`SELECT pool_id, inventory_sku_id, sku, display_name, unit,
				        version, registered_at, registered_by_json
				 FROM inventory_skus
				 WHERE pool_id = ? AND inventory_sku_id = ?`,
				this.#poolId,
				inventorySkuId,
			),
		);
	}

	getManagedSkuBySku(sku: string): ManagedSkuRecord | null {
		return managedSkuFrom(
			first(
				this.#storage,
				`SELECT pool_id, inventory_sku_id, sku, display_name, unit,
				        version, registered_at, registered_by_json
				 FROM inventory_skus
				 WHERE pool_id = ? AND sku = ?`,
				this.#poolId,
				sku,
			),
		);
	}

	getStockTransfer(transferId: string): StockTransferRecord | null {
		return stockTransferFrom(
			first(
				this.#storage,
				`SELECT transfer_json
				 FROM inventory_transfers
				 WHERE pool_id = ? AND transfer_id = ?`,
				this.#poolId,
				transferId,
			),
		);
	}

	getStockTransferByReferenceKey(
		referenceKey: string,
	): StockTransferRecord | null {
		return stockTransferFrom(
			first(
				this.#storage,
				`SELECT transfer_json
				 FROM inventory_transfers
				 WHERE pool_id = ? AND reference_key = ?`,
				this.#poolId,
				referenceKey,
			),
		);
	}

	getReservation(reservationId: string): ReservationRecord | null {
		return reservationFrom(
			first(
				this.#storage,
				`SELECT reservation_json
				 FROM inventory_reservations
				 WHERE pool_id = ? AND reservation_id = ?`,
				this.#poolId,
				reservationId,
			),
		);
	}

	getActiveReservationByOrderLineKey(
		orderLineKey: string,
	): ReservationRecord | null {
		return reservationFrom(
			first(
				this.#storage,
				`SELECT reservation_json
				 FROM inventory_reservations
				 WHERE pool_id = ? AND order_line_key = ? AND status IN ('not_shipped', 'partially_packed')`,
				this.#poolId,
				orderLineKey,
			),
		);
	}
	getReservationByOrderLineKey(
		orderLineKey: string,
	): ReservationRecord | null {
		return reservationFrom(
			first(
				this.#storage,
				`SELECT reservation_json
				 FROM inventory_reservations
				 WHERE pool_id = ? AND order_line_key = ?
				 ORDER BY CASE
				            WHEN status IN ('not_shipped', 'partially_packed') THEN 0
				            WHEN status IN ('packed', 'delivered') THEN 1
				            ELSE 2 END,
				          json_extract(reservation_json, '$.createdAt') DESC,
				          json_extract(reservation_json, '$.updatedAt') DESC,
				          reservation_id LIMIT 1`,
				this.#poolId,
				orderLineKey,
			),
		);
	}

	getCheckoutHoldOwner(
		siteId: string,
		orderId: string,
		holdKind: CheckoutHoldKind,
	): CheckoutHoldOwnerRecord | null {
		return checkoutHoldOwnerFrom(
			first(
				this.#storage,
				`SELECT pool_id, site_id, order_id, hold_kind, current_generation,
				        hold_ref, attempt_id, operation_key, linked_operation_id,
				        status, release_obligated, version, updated_at
				 FROM inventory_checkout_holds
				 WHERE pool_id = ? AND site_id = ? AND order_id = ? AND hold_kind = ?`,
				this.#poolId,
				siteId,
				orderId,
				holdKind,
			),
		);
	}

	getCheckoutHoldSlot(
		siteId: string,
		orderId: string,
		holdKind: CheckoutHoldKind,
		generation: number,
	): CheckoutHoldSlotRecord | null {
		return checkoutHoldSlotFrom(
			first(
				this.#storage,
				`SELECT pool_id, site_id, order_id, hold_kind, generation,
				        hold_ref, attempt_id, linked_operation_id,
				        pin_operation_key, release_operation_key,
				        consume_operation_key, status, pin_receipt_json,
				        terminal_receipt_json
				 FROM inventory_checkout_hold_slots
				 WHERE pool_id = ? AND site_id = ? AND order_id = ? AND hold_kind = ? AND generation = ?`,
				this.#poolId,
				siteId,
				orderId,
				holdKind,
				generation,
			),
		);
	}

	getCheckoutHoldOwnerByLinkedOperationId(
		siteId: string,
		linkedOperationId: string,
	): CheckoutHoldOwnerRecord | null {
		return checkoutHoldOwnerFrom(
			first(
				this.#storage,
				`SELECT pool_id, site_id, order_id, hold_kind, current_generation,
				        hold_ref, attempt_id, operation_key, linked_operation_id,
				        status, release_obligated, version, updated_at
				 FROM inventory_checkout_holds
				 WHERE pool_id = ? AND site_id = ? AND linked_operation_id = ?`,
				this.#poolId,
				siteId,
				linkedOperationId,
			),
		);
	}

	getLocation(locationId: string): LocationRecord | null {
		return locationFrom(
			first(
				this.#storage,
				`SELECT pool_id, location_id, name, name_key, status, version,
				        created_at, updated_at, archived_at
				 FROM inventory_locations
				 WHERE pool_id = ? AND location_id = ?`,
				this.#poolId,
				locationId,
			),
		);
	}

	getLocationByNameKey(nameKey: string): LocationRecord | null {
		return locationFrom(
			first(
				this.#storage,
				`SELECT pool_id, location_id, name, name_key, status, version,
				        created_at, updated_at, archived_at
				 FROM inventory_locations
				 WHERE pool_id = ? AND name_key = ?`,
				this.#poolId,
				nameKey,
			),
		);
	}

	listLocationBalanceBlockers(
		locationId: string,
	): readonly LocationBalanceBlocker[] {
		return this.#storage.sql
			.exec<SqlRow>(
				`SELECT sku_id, on_hand_value, reserved_value,
				        outgoing_transfer_committed_value, expected_value,
				        in_transit_value, unit
				 FROM inventory_balances
				 WHERE pool_id = ? AND location_id = ? AND ${visibleBalance}
				   AND (
				     on_hand_value <> '0' OR reserved_value <> '0' OR
				     outgoing_transfer_committed_value <> '0' OR
				     expected_value <> '0' OR in_transit_value <> '0'
				   )
				 ORDER BY sku_id`,
				this.#poolId,
				locationId,
			)
			.toArray()
			.map((row) => {
				const unit = managedSkuUnit(row.unit);
				return {
					skuId: String(row.sku_id),
					onHand: { value: String(row.on_hand_value), unit },
					reserved: { value: String(row.reserved_value), unit },
					outgoingTransferCommitted: { value: String(row.outgoing_transfer_committed_value), unit },
					expected: { value: String(row.expected_value), unit },
					inTransit: { value: String(row.in_transit_value), unit },
				};
			});
	}

	getOpeningBalanceConfirmation(
		confirmationDigest: string,
	): StoredOpeningBalanceConfirmation | null {
		const row = first(
			this.#storage,
			`SELECT confirmation_digest, pool_id, action_digest,
			        principal_digest, issued_at, expires_at, command_id
			 FROM inventory_opening_balance_confirmations
			 WHERE confirmation_digest = ?`,
			confirmationDigest,
		);
		return row === undefined
			? null
			: {
					confirmationDigest: String(row.confirmation_digest),
					poolId: String(row.pool_id),
					actionDigest: String(row.action_digest),
					principalDigest: String(row.principal_digest),
					issuedAt: String(row.issued_at),
					expiresAt: String(row.expires_at),
					commandId:
						row.command_id === null ? null : String(row.command_id),
				};
	}

	storeOpeningBalanceConfirmation(
		record: StoredOpeningBalanceConfirmation,
	): void {
		if (record.poolId !== this.#poolId) {
			throw new Error("A transaction cannot cross inventory pools.");
		}
		this.#storage.sql
			.exec(
				`INSERT INTO inventory_opening_balance_confirmations
				   (confirmation_digest, pool_id, action_digest, principal_digest,
				    issued_at, expires_at, command_id)
				 VALUES (?, ?, ?, ?, ?, ?, ?)`,
				record.confirmationDigest,
				record.poolId,
				record.actionDigest,
				record.principalDigest,
				record.issuedAt,
				record.expiresAt,
				record.commandId,
			)
			.toArray();
	}

	bindOpeningBalanceConfirmation(
		confirmationDigest: string,
		commandId: string,
	): void {
		const rows = this.#storage.sql
			.exec<SqlRow>(
			`UPDATE inventory_opening_balance_confirmations
			 SET command_id = ?
			 WHERE confirmation_digest = ? AND command_id IS NULL
			 RETURNING confirmation_digest`,
			commandId,
			confirmationDigest,
			)
			.toArray();
		if (rows.length !== 1) {
			throw new Error("Opening-balance confirmation binding failed.");
		}
	}

	getStockAdjustmentConfirmation(
		confirmationDigest: string,
	): StoredStockAdjustmentConfirmation | null {
		return this.getOpeningBalanceConfirmation(confirmationDigest);
	}

	storeStockAdjustmentConfirmation(
		record: StoredStockAdjustmentConfirmation,
	): void {
		this.storeOpeningBalanceConfirmation(record);
	}

	bindStockAdjustmentConfirmation(
		confirmationDigest: string,
		commandId: string,
	): void {
		const rows = this.#storage.sql
			.exec<SqlRow>(
				`UPDATE inventory_opening_balance_confirmations
				 SET command_id = ?
				 WHERE confirmation_digest = ? AND command_id IS NULL
				 RETURNING confirmation_digest`,
				commandId,
				confirmationDigest,
			)
			.toArray();
		if (rows.length !== 1) {
			throw new Error("Stock-adjustment confirmation binding failed.");
		}
	}

	storeCommandResult(record: StoredCommandResult): void {
		this.#storage.sql
			.exec(
				`INSERT INTO inventory_command_results
				   (command_id, command_digest, terminal_result_json)
				 VALUES (?, ?, ?)`,
				record.commandId,
				record.commandDigest,
				JSON.stringify(record.result),
			)
			.toArray();
	}

	storeRejection(record: StoredCommandResult): void {
		this.storeCommandResult(record);
	}

	commitOpeningBalance(input: OpeningBalanceCommit): void {
		this.#assertPool(input.balance);
		if (input.previous === null) {
			this.#storage.sql.exec(
				`INSERT INTO inventory_balances
				   (pool_id, location_id, sku_id, on_hand_value,
				    reserved_value, outgoing_transfer_committed_value,
				    available_value, expected_value, in_transit_value,
				    unit, version, has_stock_history)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				input.balance.poolId,
				input.balance.locationId,
				input.balance.skuId,
				input.balance.onHand.value,
				input.balance.reserved.value,
				input.balance.outgoingTransferCommitted.value,
				input.balance.available.value,
				input.balance.expected.value,
				input.balance.inTransit.value,
				input.balance.onHand.unit,
				Number(input.balance.version),
				input.balance.hasStockHistory ? 1 : 0,
			).toArray();
		} else {
			const updated = this.#storage.sql.exec<SqlRow>(
				`UPDATE inventory_balances
				 SET on_hand_value = ?, reserved_value = ?,
				     outgoing_transfer_committed_value = ?, available_value = ?,
				     expected_value = ?, in_transit_value = ?, unit = ?,
				     version = ?, has_stock_history = ?
				 WHERE pool_id = ? AND location_id = ? AND sku_id = ?
				   AND version = ? AND has_stock_history = 0
				 RETURNING sku_id`,
				input.balance.onHand.value,
				input.balance.reserved.value,
				input.balance.outgoingTransferCommitted.value,
				input.balance.available.value,
				input.balance.expected.value,
				input.balance.inTransit.value,
				input.balance.onHand.unit,
				Number(input.balance.version),
				input.balance.hasStockHistory ? 1 : 0,
				input.balance.poolId,
				input.balance.locationId,
				input.balance.skuId,
				Number(input.previous.version),
			).toArray();
			if (updated.length !== 1) {
				throw new Error("Opening-balance update lost its planning row.");
			}
		}
		this.#storage.sql
			.exec(
				`INSERT INTO inventory_receipts
				   (receipt_id, command_id, receipt_json)
				 VALUES (?, ?, ?)`,
				input.receipt.receiptId,
				input.commandId,
				JSON.stringify(input.receipt),
			)
			.toArray();
		this.#storage.sql
			.exec(
				`INSERT INTO inventory_command_results
				   (command_id, command_digest, terminal_result_json)
				 VALUES (?, ?, ?)`,
				input.commandId,
				input.commandDigest,
				JSON.stringify(input.result),
			)
			.toArray();
	}

	commitStockAdjustment(input: StockAdjustmentCommit): void {
		this.#assertPool(input.balance);
		const updated = this.#storage.sql
			.exec<SqlRow>(
				`UPDATE inventory_balances
				 SET on_hand_value = ?, reserved_value = ?,
				     outgoing_transfer_committed_value = ?, available_value = ?,
				     expected_value = ?, in_transit_value = ?, unit = ?,
				     version = ?, has_stock_history = ?
				 WHERE pool_id = ? AND location_id = ? AND sku_id = ?
				   AND version = ? AND has_stock_history = 1
				 RETURNING sku_id`,
				input.balance.onHand.value,
				input.balance.reserved.value,
				input.balance.outgoingTransferCommitted.value,
				input.balance.available.value,
				input.balance.expected.value,
				input.balance.inTransit.value,
				input.balance.onHand.unit,
				Number(input.balance.version),
				input.balance.hasStockHistory ? 1 : 0,
				input.balance.poolId,
				input.balance.locationId,
				input.balance.skuId,
				Number(input.previousVersion),
			)
			.toArray();
		if (updated.length !== 1) {
			throw new Error("Stock-adjustment balance update lost its target row.");
		}
		this.#storage.sql
			.exec(
				`INSERT INTO inventory_receipts
				   (receipt_id, command_id, receipt_json)
				 VALUES (?, ?, ?)`,
				input.receipt.receiptId,
				input.commandId,
				JSON.stringify(input.receipt),
			)
			.toArray();
		this.storeCommandResult(input);
	}

	commitLocation(input: LocationCommit): void {
		if (input.location.poolId !== this.#poolId) {
			throw new Error("A transaction cannot cross inventory pools.");
		}
		if (input.previous === null) {
			this.#storage.sql
				.exec(
					`INSERT INTO inventory_locations
					   (pool_id, location_id, name, name_key, status, version,
					    created_at, updated_at, archived_at)
					 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
					input.location.poolId,
					input.location.locationId,
					input.location.name,
					input.location.nameKey,
					input.location.status,
					Number(input.location.version),
					input.location.createdAt,
					input.location.updatedAt,
					input.location.archivedAt,
				)
				.toArray();
		} else {
			const updated = this.#storage.sql
				.exec<SqlRow>(
					`UPDATE inventory_locations
					 SET name = ?, name_key = ?, status = ?, version = ?,
					     updated_at = ?, archived_at = ?
					 WHERE pool_id = ? AND location_id = ? AND version = ?
					 RETURNING location_id`,
					input.location.name,
					input.location.nameKey,
					input.location.status,
					Number(input.location.version),
					input.location.updatedAt,
					input.location.archivedAt,
					input.location.poolId,
					input.location.locationId,
					Number(input.previous.version),
				)
				.toArray();
			if (updated.length !== 1) {
				throw new Error("Location update lost its target row.");
			}
		}
		this.#storage.sql
			.exec(
				`INSERT INTO inventory_receipts
				   (receipt_id, command_id, receipt_json)
				 VALUES (?, ?, ?)`,
				input.receipt.receiptId,
				input.commandId,
				JSON.stringify(input.receipt),
			)
			.toArray();
		this.#storage.sql
			.exec(
				`INSERT INTO inventory_command_results
				   (command_id, command_digest, terminal_result_json)
				 VALUES (?, ?, ?)`,
				input.commandId,
				input.commandDigest,
				JSON.stringify(input.result),
			)
			.toArray();
	}

	get admin() {
		return sqliteSkuAdmin(this.#poolId, (sql, ...params) => this.#storage.sql.exec(sql, ...params).toArray());
	}

	commitManagedSku(input: ManagedSkuCommit): void {
		this.insertManagedSku(input);
		this.storeCommandResult(input);
	}

	insertManagedSku(input: Pick<ManagedSkuCommit, "sku">): void {
		if (input.sku.poolId !== this.#poolId) {
			throw new Error("A transaction cannot cross inventory pools.");
		}
		this.#storage.sql
			.exec(
				`INSERT INTO inventory_skus
				   (pool_id, inventory_sku_id, sku, display_name, unit, version,
				    registered_at, registered_by_json)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
				input.sku.poolId,
				input.sku.inventorySkuId,
				input.sku.sku,
				input.sku.displayName,
				input.sku.unit,
				Number(input.sku.version),
				input.sku.registeredAt,
				JSON.stringify(input.sku.registeredBy),
			)
			.toArray();
	}

	commitStockTransfer(input: StockTransferCommit): void {
		if (input.transfer.poolId !== this.#poolId) {
			throw new Error("A transaction cannot cross inventory pools.");
		}
		for (const change of input.balances) {
			this.#assertPool(change.balance);
			if (change.previous === null) {
				this.#storage.sql.exec(
					`INSERT INTO inventory_balances (
						pool_id, location_id, sku_id, on_hand_value, reserved_value,
						outgoing_transfer_committed_value, available_value,
						expected_value, in_transit_value, unit, version,
						has_stock_history
					) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
					change.balance.poolId,
					change.balance.locationId,
					change.balance.skuId,
					change.balance.onHand.value,
					change.balance.reserved.value,
					change.balance.outgoingTransferCommitted.value,
					change.balance.available.value,
					change.balance.expected.value,
					change.balance.inTransit.value,
					change.balance.onHand.unit,
					Number(change.balance.version),
					change.balance.hasStockHistory ? 1 : 0,
				).toArray();
			} else {
				const updated = this.#storage.sql.exec<SqlRow>(
					`UPDATE inventory_balances
					 SET on_hand_value = ?, reserved_value = ?,
					     outgoing_transfer_committed_value = ?, available_value = ?,
					     expected_value = ?, in_transit_value = ?, unit = ?,
					     version = ?, has_stock_history = ?
					 WHERE pool_id = ? AND location_id = ? AND sku_id = ?
					   AND version = ?
					 RETURNING sku_id`,
					change.balance.onHand.value,
					change.balance.reserved.value,
					change.balance.outgoingTransferCommitted.value,
					change.balance.available.value,
					change.balance.expected.value,
					change.balance.inTransit.value,
					change.balance.onHand.unit,
					Number(change.balance.version),
					change.balance.hasStockHistory ? 1 : 0,
					change.balance.poolId,
					change.balance.locationId,
					change.balance.skuId,
					Number(change.previous.version),
				).toArray();
				if (updated.length !== 1) {
					throw new Error("Stock-transfer balance update lost its target row.");
				}
			}
		}
		if (input.previous === null) {
			this.#storage.sql.exec(
				`INSERT INTO inventory_transfers
				   (pool_id, transfer_id, reference_key, status, version, transfer_json)
				 VALUES (?, ?, ?, ?, ?, ?)`,
				input.transfer.poolId,
				input.transfer.transferId,
				input.referenceKey,
				input.transfer.status,
				Number(input.transfer.version),
				JSON.stringify(input.transfer),
			).toArray();
		} else {
			const updated = this.#storage.sql.exec<SqlRow>(
				`UPDATE inventory_transfers
				 SET reference_key = ?, status = ?, version = ?, transfer_json = ?
				 WHERE pool_id = ? AND transfer_id = ? AND version = ?
				 RETURNING transfer_id`,
				input.referenceKey,
				input.transfer.status,
				Number(input.transfer.version),
				JSON.stringify(input.transfer),
				input.transfer.poolId,
				input.transfer.transferId,
				Number(input.previous.version),
			).toArray();
			if (updated.length !== 1) {
				throw new Error("Stock-transfer update lost its target row.");
			}
		}
		this.#storage.sql.exec(
			`INSERT INTO inventory_receipts (receipt_id, command_id, receipt_json)
			 VALUES (?, ?, ?)`,
			input.receipt.receiptId,
			input.commandId,
			JSON.stringify(input.receipt),
		).toArray();
		this.storeCommandResult(input);
	}

	commitStockReservation(input: StockReservationCommit): void {
		if (input.reservation.poolId !== this.#poolId) {
			throw new Error("A transaction cannot cross inventory pools.");
		}
		this.#assertPool(input.balance);
		const updatedBalance = this.#storage.sql.exec<SqlRow>(
			`UPDATE inventory_balances
			 SET on_hand_value = ?, reserved_value = ?, available_value = ?, version = ?
			 WHERE pool_id = ? AND location_id = ? AND sku_id = ? AND version = ?
			 RETURNING sku_id`,
			input.balance.onHand.value,
			input.balance.reserved.value,
			input.balance.available.value,
			Number(input.balance.version),
			input.balance.poolId,
			input.balance.locationId,
			input.balance.skuId,
			Number(input.previousBalance.version),
		).toArray();
		if (updatedBalance.length !== 1) {
			throw new Error("Reservation balance update lost its target row.");
		}
		if (input.previous === null) {
			this.#storage.sql.exec(
				`INSERT INTO inventory_reservations
				   (pool_id, reservation_id, order_line_key, status, version, reservation_json)
				 VALUES (?, ?, ?, ?, ?, ?)`,
				input.reservation.poolId,
				input.reservation.reservationId,
				input.orderLineKey,
				input.reservation.status,
				Number(input.reservation.version),
				JSON.stringify(input.reservation),
			).toArray();
		} else {
			const updated = this.#storage.sql.exec<SqlRow>(
				`UPDATE inventory_reservations
				 SET status = ?, version = ?, reservation_json = ?
				 WHERE pool_id = ? AND reservation_id = ? AND version = ?
				 RETURNING reservation_id`,
				input.reservation.status,
				Number(input.reservation.version),
				JSON.stringify(input.reservation),
				input.reservation.poolId,
				input.reservation.reservationId,
				Number(input.previous.version),
			).toArray();
			if (updated.length !== 1) {
				throw new Error("Reservation update lost its target row.");
			}
		}
		this.#storage.sql.exec(
			`INSERT INTO inventory_receipts (receipt_id, command_id, receipt_json)
			 VALUES (?, ?, ?)`,
			input.receipt.receiptId,
			input.commandId,
			JSON.stringify(input.receipt),
		).toArray();
		this.storeCommandResult(input);
	}

	commitStockReservationBatch(input: StockReservationBatchCommit): void {
		for (const entry of input.balances) {
			this.#assertPool(entry.balance);
			const updatedBalance = this.#storage.sql.exec<SqlRow>(
				`UPDATE inventory_balances
				 SET on_hand_value = ?, reserved_value = ?, available_value = ?, version = ?
				 WHERE pool_id = ? AND location_id = ? AND sku_id = ? AND version = ?
				 RETURNING sku_id`,
				entry.balance.onHand.value,
				entry.balance.reserved.value,
				entry.balance.available.value,
				Number(entry.balance.version),
				entry.balance.poolId,
				entry.balance.locationId,
				entry.balance.skuId,
				Number(entry.previous.version),
			).toArray();
			if (updatedBalance.length !== 1) {
				throw new Error("Reservation balance update lost its target row.");
			}
		}
		for (const entry of input.reservations) {
			if (entry.reservation.poolId !== this.#poolId) {
				throw new Error("A transaction cannot cross inventory pools.");
			}
			if (entry.previous === null) {
				this.#storage.sql.exec(
					`INSERT INTO inventory_reservations
					   (pool_id, reservation_id, order_line_key, status, version, reservation_json)
					 VALUES (?, ?, ?, ?, ?, ?)`,
					entry.reservation.poolId,
					entry.reservation.reservationId,
					entry.orderLineKey,
					entry.reservation.status,
					Number(entry.reservation.version),
					JSON.stringify(entry.reservation),
				).toArray();
				continue;
			}
			const updated = this.#storage.sql.exec<SqlRow>(
				`UPDATE inventory_reservations
				 SET status = ?, version = ?, reservation_json = ?
				 WHERE pool_id = ? AND reservation_id = ? AND version = ?
				 RETURNING reservation_id`,
				entry.reservation.status,
				Number(entry.reservation.version),
				JSON.stringify(entry.reservation),
				entry.reservation.poolId,
				entry.reservation.reservationId,
				Number(entry.previous.version),
			).toArray();
			if (updated.length !== 1) {
				throw new Error("Reservation update lost its target row.");
			}
		}
		this.#storage.sql.exec(
			`INSERT INTO inventory_receipts (receipt_id, command_id, receipt_json)
			 VALUES (?, ?, ?)`,
			input.receipt.receiptId,
			input.commandId,
			JSON.stringify(input.receipt),
		).toArray();
		this.storeCommandResult(input);
	}

	commitCheckoutHoldMutation(input: CheckoutHoldMutationCommit): void {
		if (input.slot.poolId !== this.#poolId) {
			throw new Error("A transaction cannot cross inventory pools.");
		}
		if (input.reservationBatch !== undefined) {
			this.commitStockReservationBatch(input.reservationBatch);
		}
		if (input.owner !== null) {
			if (input.owner.poolId !== this.#poolId) {
				throw new Error("A transaction cannot cross inventory pools.");
			}
			if (input.previousOwner === null) {
				this.#storage.sql.exec(
					`INSERT INTO inventory_checkout_holds (
						pool_id, site_id, order_id, hold_kind, current_generation,
						hold_ref, attempt_id, operation_key, linked_operation_id,
						status, release_obligated, version, updated_at
					) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
					input.owner.poolId,
					input.owner.siteId,
					input.owner.orderId,
					input.owner.holdKind,
					input.owner.currentGeneration,
					input.owner.holdRef,
					input.owner.attemptId,
					input.owner.operationKey,
					input.owner.linkedOperationId,
					input.owner.status,
					input.owner.releaseObligated ? 1 : 0,
					input.owner.version,
					input.owner.updatedAt,
				).toArray();
			} else {
				const updated = this.#storage.sql.exec<SqlRow>(
					`UPDATE inventory_checkout_holds
					 SET current_generation = ?, hold_ref = ?, attempt_id = ?,
					     operation_key = ?, linked_operation_id = ?, status = ?,
					     release_obligated = ?, version = ?, updated_at = ?
					 WHERE pool_id = ? AND site_id = ? AND order_id = ?
					   AND hold_kind = ? AND version = ?
					 RETURNING order_id`,
					input.owner.currentGeneration,
					input.owner.holdRef,
					input.owner.attemptId,
					input.owner.operationKey,
					input.owner.linkedOperationId,
					input.owner.status,
					input.owner.releaseObligated ? 1 : 0,
					input.owner.version,
					input.owner.updatedAt,
					input.owner.poolId,
					input.owner.siteId,
					input.owner.orderId,
					input.owner.holdKind,
					input.previousOwner.version,
				).toArray();
				if (updated.length !== 1) {
					throw new Error("Checkout hold ownership update lost its target row.");
				}
			}
		}
		if (input.previousSlot === null) {
			this.#storage.sql.exec(
				`INSERT INTO inventory_checkout_hold_slots (
					pool_id, site_id, order_id, hold_kind, generation, hold_ref,
					attempt_id, linked_operation_id, pin_operation_key,
					release_operation_key, consume_operation_key, status,
					pin_receipt_json, terminal_receipt_json
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				input.slot.poolId,
				input.slot.siteId,
				input.slot.orderId,
				input.slot.holdKind,
				input.slot.generation,
				input.slot.holdRef,
				input.slot.attemptId,
				input.slot.linkedOperationId,
				input.slot.pinOperationKey,
				input.slot.releaseOperationKey,
				input.slot.consumeOperationKey,
				input.slot.status,
				input.slot.pinReceipt ? JSON.stringify(input.slot.pinReceipt) : null,
				input.slot.terminalReceipt
					? JSON.stringify(input.slot.terminalReceipt)
					: null,
			).toArray();
		} else {
			const updated = this.#storage.sql.exec<SqlRow>(
				`UPDATE inventory_checkout_hold_slots
				 SET hold_ref = ?, attempt_id = ?, linked_operation_id = ?,
				     pin_operation_key = ?, release_operation_key = ?,
				     consume_operation_key = ?, status = ?, pin_receipt_json = ?,
				     terminal_receipt_json = ?
				 WHERE pool_id = ? AND site_id = ? AND order_id = ?
				   AND hold_kind = ? AND generation = ? AND status = ?
				 RETURNING order_id`,
				input.slot.holdRef,
				input.slot.attemptId,
				input.slot.linkedOperationId,
				input.slot.pinOperationKey,
				input.slot.releaseOperationKey,
				input.slot.consumeOperationKey,
				input.slot.status,
				input.slot.pinReceipt ? JSON.stringify(input.slot.pinReceipt) : null,
				input.slot.terminalReceipt
					? JSON.stringify(input.slot.terminalReceipt)
					: null,
				input.slot.poolId,
				input.slot.siteId,
				input.slot.orderId,
				input.slot.holdKind,
				input.slot.generation,
				input.previousSlot.status,
			).toArray();
			if (updated.length !== 1) {
				throw new Error("Checkout hold slot update lost its target row.");
			}
		}
	}
}

export class CloudflareSqliteInventoryStore implements InventoryStore {
	readonly #storage: DurableObjectStorage;
	readonly #poolId: string;
	readonly #assertAuthority?: () => void;

	constructor(
		options: Readonly<{
			storage: DurableObjectStorage;
			poolId: string;
			assertAuthority?: () => void;
		}>,
	) {
		if (options?.storage === undefined) {
			throw new TypeError("Durable Object storage is required.");
		}
		if (typeof options.poolId !== "string" || options.poolId.trim().length === 0) {
			throw new TypeError("An explicit pool ID is required.");
		}
		this.#storage = options.storage;
		this.#poolId = options.poolId.trim();
		this.#assertAuthority = options.assertAuthority;
		// A legacy service adapter must never open a Store Worker ledger as
		// an unfenced pool, even if a namespace is accidentally reused.
		if (!this.#assertAuthority && this.#storage.sql.exec(
			"SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'store_authority'",
		).toArray().length) throw new Error("STORE_AUTHORITY_REQUIRED");
		this.#assertAuthority?.();
	}

	async runTransaction<T>(
		poolId: string,
		operation: (transaction: InventoryTransaction) => T,
	): Promise<T> {
		if (poolId !== this.#poolId) {
			throw new Error("A transaction cannot cross inventory pools.");
		}
		const transaction = new CloudflareSqliteInventoryTransaction(
			this.#storage,
			this.#poolId,
		);
		try {
			return this.#storage.transactionSync(() => {
				// Recheck after any async command digest, before replay or mutation.
				this.#assertAuthority?.();
				const value = operation(transaction);
				if (value instanceof Promise) {
					throw new TypeError(
						"Cloudflare SQLite transaction callbacks must be synchronous.",
					);
				}
				return value;
			});
		} finally {
			transaction.close();
		}
	}

	async readBalance(key: SkuLocationKey): Promise<BalanceRecord | null> {
		if (key.poolId !== this.#poolId) {
			throw new Error("A store cannot read across inventory pools.");
		}
		return balanceFrom(
			first(
				this.#storage,
				`SELECT pool_id, location_id, sku_id, on_hand_value,
				        reserved_value, outgoing_transfer_committed_value,
				        available_value, expected_value, in_transit_value,
				        unit, version,
				        has_stock_history
				 FROM inventory_balances
				 WHERE pool_id = ? AND location_id = ? AND sku_id = ? AND ${visibleBalance}`,
				key.poolId,
				key.locationId,
				key.skuId,
			),
		);
	}

	async readManagedSku(
		query: ReadManagedSkuQuery,
	): Promise<ManagedSkuRecord | null> {
		if (query.poolId !== this.#poolId) {
			throw new Error("A store cannot read across inventory pools.");
		}
		return managedSkuFrom(
			first(
				this.#storage,
				`SELECT pool_id, inventory_sku_id, sku, display_name, unit,
				        version, registered_at, registered_by_json
				 FROM inventory_skus
				 WHERE pool_id = ? AND inventory_sku_id = ?`,
				query.poolId,
				query.skuId,
			),
		);
	}

	async listManagedSkus(
		query: ListManagedSkusQuery,
	): Promise<readonly ManagedSkuRecord[]> {
		if (query.poolId !== this.#poolId) {
			throw new Error("A store cannot read across inventory pools.");
		}
		return this.#storage.sql
			.exec(
				`SELECT pool_id, inventory_sku_id, sku, display_name, unit,
				        version, registered_at, registered_by_json
				 FROM inventory_skus
				 WHERE pool_id = ? AND sku IS NOT NULL
				 ORDER BY sku, inventory_sku_id`,
				query.poolId,
			)
			.toArray()
			.map((row) => managedSkuFrom(row))
			.filter((sku): sku is ManagedSkuRecord => sku !== null);
	}

	async readStockTransfer(
		query: ReadStockTransferInput,
	): Promise<StockTransferRecord | null> {
		if (query.poolId !== this.#poolId) {
			throw new Error("A store cannot read across inventory pools.");
		}
		return stockTransferFrom(
			first(
				this.#storage,
				`SELECT transfer_json
				 FROM inventory_transfers
				 WHERE pool_id = ? AND transfer_id = ?`,
				query.poolId,
				query.transferId,
			),
		);
	}

	async listStockTransfers(
		query: ListStockTransfersQuery,
	): Promise<StoredStockTransferListPage> {
		if (query.poolId !== this.#poolId) {
			throw new Error("A store cannot read across inventory pools.");
		}
		let selectedLocation: LocationRecord | null = null;
		if (query.locationId !== undefined) {
			selectedLocation = locationFrom(first(
				this.#storage,
				`SELECT pool_id, location_id, name, name_key, status, version,
				        created_at, updated_at, archived_at
				 FROM inventory_locations
				 WHERE pool_id = ? AND location_id = ?`,
				query.poolId,
				query.locationId,
			));
			if (selectedLocation === null || selectedLocation.status !== "active") {
				return { selectedLocation, rows: [] };
			}
		}

		const statuses = query.view === "open"
			? ["created", "in_transit"]
			: ["received", "canceled"];
		const snapshotUpdatedAt = query.after?.snapshotUpdatedAt ??
			String(
				first(
					this.#storage,
					`SELECT MAX(json_extract(transfer_json, '$.updatedAt')) AS snapshot_updated_at
					 FROM inventory_transfers
					 WHERE pool_id = ? AND status IN (?, ?)`,
					query.poolId,
					...statuses,
				)?.snapshot_updated_at ?? "",
			);
		const clauses = query.locationId === undefined
			? [
					`(origin.location_id IS NULL OR destination.location_id IS NULL OR
					   origin.status = 'active' OR destination.status = 'active')`,
				]
			: ["(transfer_row.origin_location_id = ? OR transfer_row.destination_location_id = ?)"];
		const bindings: Array<string | number> = [
			query.poolId,
			...statuses,
			query.poolId,
			query.poolId,
			...(query.locationId === undefined
				? []
				: [query.locationId, query.locationId]),
		];
		if (query.after !== undefined) {
			clauses.push(
				"(transfer_row.transfer_updated_at IS NULL OR transfer_row.transfer_updated_at = '' OR transfer_row.transfer_updated_at <= ?)",
				"transfer_row.transfer_id <> ?",
			);
			bindings.push(snapshotUpdatedAt, query.after.transferId);
			const primaryOperator = query.view === "open" ? ">" : "<";
			clauses.push(
				`(
					transfer_row.sort_date IS NULL OR
					transfer_row.sort_date ${primaryOperator} ? OR
					(
						transfer_row.sort_date = ? AND
						transfer_row.transfer_updated_at < ?
					) OR
					(
						transfer_row.sort_date = ? AND
						transfer_row.transfer_updated_at = ? AND
						transfer_row.transfer_id > ?
					)
				)`,
			);
			bindings.push(
				query.after.sortDate,
				query.after.sortDate,
				query.after.updatedAt,
				query.after.sortDate,
				query.after.updatedAt,
				query.after.transferId,
			);
		}
		bindings.push(query.limit);
		const direction = query.view === "open" ? "ASC" : "DESC";
		return {
			selectedLocation,
			rows: this.#storage.sql
				.exec<SqlRow>(
					`WITH transfer_row AS (
						SELECT transfer_id, status AS materialized_status, transfer_json,
						       json_extract(transfer_json, '$.originLocationId') AS origin_location_id,
						       json_extract(transfer_json, '$.destinationLocationId') AS destination_location_id,
						       json_extract(transfer_json, '$.updatedAt') AS transfer_updated_at,
						       CASE status
						         WHEN 'created' THEN json_extract(transfer_json, '$.expectedDispatchDate')
						         WHEN 'in_transit' THEN json_extract(transfer_json, '$.expectedArrivalDate')
						         WHEN 'received' THEN json_extract(transfer_json, '$.receivedDate')
						         WHEN 'canceled' THEN json_extract(transfer_json, '$.canceledAt')
						       END AS sort_date
						FROM inventory_transfers
						WHERE pool_id = ? AND status IN (?, ?)
					)
					SELECT transfer_row.transfer_id, transfer_row.materialized_status,
					       transfer_row.transfer_json,
					       transfer_row.sort_date, transfer_row.transfer_updated_at,
					       origin.pool_id AS origin_pool_id,
					       origin.location_id AS origin_location_id,
					       origin.name AS origin_name,
					       origin.name_key AS origin_name_key,
					       origin.status AS origin_status,
					       origin.version AS origin_version,
					       origin.created_at AS origin_created_at,
					       origin.updated_at AS origin_updated_at,
					       origin.archived_at AS origin_archived_at,
					       destination.pool_id AS destination_pool_id,
					       destination.location_id AS destination_location_id,
					       destination.name AS destination_name,
					       destination.name_key AS destination_name_key,
					       destination.status AS destination_status,
					       destination.version AS destination_version,
					       destination.created_at AS destination_created_at,
					       destination.updated_at AS destination_updated_at,
					       destination.archived_at AS destination_archived_at
					FROM transfer_row
					LEFT JOIN inventory_locations AS origin
					  ON origin.pool_id = ?
					 AND origin.location_id = transfer_row.origin_location_id
					LEFT JOIN inventory_locations AS destination
					  ON destination.pool_id = ?
					 AND destination.location_id = transfer_row.destination_location_id
					WHERE ${clauses.join(" AND ")}
					ORDER BY transfer_row.sort_date ${direction},
					         transfer_row.transfer_updated_at DESC,
					         transfer_row.transfer_id ASC
					LIMIT ?`,
					...bindings,
				)
				.toArray()
				.map((row) => storedStockTransferListRowFrom(row, snapshotUpdatedAt)),
		};
	}

	async readSkuActiveLocationSnapshot(
		query: ReadSkuActiveLocationSnapshotQuery,
	): Promise<readonly ActiveLocationBalanceSnapshot[]> {
		if (query.poolId !== this.#poolId) {
			throw new Error("A store cannot read across inventory pools.");
		}
		return this.#storage.sql
			.exec<SqlRow>(
				`SELECT location.pool_id, location.location_id, location.name,
				        location.name_key, location.status, location.version,
				        location.created_at, location.updated_at,
				        location.archived_at,
				        balance.sku_id AS balance_sku_id,
				        balance.on_hand_value AS balance_on_hand_value,
				        balance.reserved_value AS balance_reserved_value,
				        balance.outgoing_transfer_committed_value AS balance_outgoing_transfer_committed_value,
				        balance.available_value AS balance_available_value,
				        balance.expected_value AS balance_expected_value,
				        balance.in_transit_value AS balance_in_transit_value,
				        balance.unit AS balance_unit,
				        balance.version AS balance_version,
				        balance.has_stock_history AS balance_has_stock_history
				 FROM inventory_locations AS location
				 LEFT JOIN inventory_balances AS balance
				   ON balance.pool_id = location.pool_id
				  AND balance.location_id = location.location_id
				  AND balance.sku_id = ?
				 WHERE location.pool_id = ? AND location.status = 'active'
				 ORDER BY location.name_key, location.location_id`,
				query.skuId,
				query.poolId,
			)
			.toArray()
			.map(activeLocationBalanceSnapshotFrom);
	}

	async readCommand<
		TResult extends InventoryCommandResult = InventoryCommandResult,
	>(commandId: string): Promise<StoredCommandResult<TResult> | null> {
		return commandFrom<TResult>(
			first(
				this.#storage,
				`SELECT command_id, command_digest, terminal_result_json
				 FROM inventory_command_results
				 WHERE command_id = ?`,
				commandId,
			),
		);
	}

	async readCommandByReceiptId<
		TResult extends InventoryCommandResult = InventoryCommandResult,
	>(
		receiptId: string,
	): Promise<StoredCommandResult<TResult> | null> {
		return commandFrom<TResult>(
			first(
				this.#storage,
				`SELECT result.command_id, result.command_digest,
				        result.terminal_result_json
				 FROM inventory_receipts AS receipt
				 JOIN inventory_command_results AS result
				   ON result.command_id = receipt.command_id
				 WHERE receipt.receipt_id = ?`,
				receiptId,
			),
		);
	}

	async readReceipt(
		receiptId: string,
	): Promise<InventoryReceiptV2 | null> {
		const row = first(
			this.#storage,
			"SELECT receipt_json FROM inventory_receipts WHERE receipt_id = ?",
			receiptId,
		);
		return row === undefined
			? null
			: json<InventoryReceiptV2>(row.receipt_json);
	}

	async listReceipts(
		query: ListReceiptsQuery,
	): Promise<readonly InventoryStockReceiptV2[]> {
		if (query.poolId !== this.#poolId) {
			throw new Error("A store cannot read across inventory pools.");
		}
		const { sql, bindings } = buildListReceiptsSql(query);
		return this.#storage.sql
			.exec<SqlRow>(sql, ...bindings)
			.toArray()
			.map((row) => json<InventoryStockReceiptV2>(row.receipt_json));
	}

	async listLocations(
		query: ListLocationsQuery,
	): Promise<readonly LocationRecord[]> {
		if (query.poolId !== this.#poolId) {
			throw new Error("A store cannot read across inventory pools.");
		}
		return this.#storage.sql
			.exec<SqlRow>(
				`SELECT pool_id, location_id, name, name_key, status, version,
				        created_at, updated_at, archived_at
				 FROM inventory_locations
				 WHERE pool_id = ? AND status = ?
				 ORDER BY name_key, location_id`,
				query.poolId,
				query.status,
			)
			.toArray()
			.map((row) => locationFrom(row) as LocationRecord);
	}

	async close(): Promise<void> {}
}

export function createCloudflareSqliteInventoryStore(
	options: Readonly<{
		storage: DurableObjectStorage;
		poolId: string;
		assertAuthority?: () => void;
	}>,
): CloudflareSqliteInventoryStore {
	return new CloudflareSqliteInventoryStore(options);
}
