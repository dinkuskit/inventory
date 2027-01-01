import type {
	BalanceRecord,
	OpeningBalanceResult,
	SkuLocationKey,
} from "../domain/opening-balance.ts";
import type {
	InventoryCommandResult,
	InventoryReceiptV2,
	LocationBalanceBlocker,
	LocationCommandResult,
	LocationReceiptV2,
	LocationRecord,
	LocationStatus,
} from "../domain/location-registry.ts";
import type { OpeningBalanceReceiptV2 } from "../domain/opening-balance.ts";
import type { InventoryStockReceiptV2 } from "../domain/inventory-read.ts";
import type {
	ManagedSkuRecord,
	RegisterManagedSkuResult,
} from "../features/managed-sku/index.ts";
import type {
	StockAdjustmentReceiptV2,
	StockAdjustmentResult,
} from "../features/stock-adjustment/index.ts";
import type {
	ReadStockTransferInput,
	StockTransferListView,
	StockTransferReceiptV2,
	StockTransferRecord,
	StockTransferResult,
} from "../features/stock-transfer/index.ts";
import type {
	ReservationRecord,
	StockReservationReceiptV2,
	StockReservationResult,
} from "../features/stock-reservation/index.ts";
import type {
	CheckoutHoldKind,
	CheckoutHoldOwnerRecord,
	CheckoutHoldSlotRecord,
} from "../features/checkout-inventory/index.ts";

export type StoredCommandResult<
	TResult extends InventoryCommandResult = InventoryCommandResult,
> = Readonly<{
	commandId: string;
	commandDigest: string;
	result: TResult;
}>;

export type OpeningBalanceCommit = Readonly<{
	commandId: string;
	commandDigest: string;
	previous: BalanceRecord | null;
	balance: BalanceRecord;
	receipt: OpeningBalanceReceiptV2;
	result: OpeningBalanceResult;
}>;

export type LocationCommit = Readonly<{
	commandId: string;
	commandDigest: string;
	previous: LocationRecord | null;
	location: LocationRecord;
	receipt: LocationReceiptV2;
	result: LocationCommandResult;
}>;

export type ManagedSkuCommit = Readonly<{
	commandId: string;
	commandDigest: string;
	sku: ManagedSkuRecord;
	result: RegisterManagedSkuResult;
}>;

export type StockAdjustmentCommit = Readonly<{
	commandId: string;
	commandDigest: string;
	previousVersion: string;
	balance: BalanceRecord;
	receipt: StockAdjustmentReceiptV2;
	result: StockAdjustmentResult;
}>;

export type StockTransferCommit = Readonly<{
	commandId: string;
	commandDigest: string;
	previous: StockTransferRecord | null;
	transfer: StockTransferRecord;
	referenceKey: string;
	balances: readonly Readonly<{
		previous: BalanceRecord | null;
		balance: BalanceRecord;
	}>[];
	receipt: StockTransferReceiptV2;
	result: StockTransferResult;
}>;

export type StockReservationCommit = Readonly<{
	commandId: string;
	commandDigest: string;
	previous: ReservationRecord | null;
	reservation: ReservationRecord;
	orderLineKey: string;
	previousBalance: BalanceRecord;
	balance: BalanceRecord;
	receipt: StockReservationReceiptV2;
	result: StockReservationResult;
}>;

export type StockReservationBatchCommit = Readonly<{
	commandId: string;
	commandDigest: string;
	reservations: readonly Readonly<{
		previous: ReservationRecord | null;
		reservation: ReservationRecord;
		orderLineKey: string;
	}>[];
	balances: readonly Readonly<{
		previous: BalanceRecord;
		balance: BalanceRecord;
	}>[];
	receipt: InventoryReceiptV2;
	result: InventoryCommandResult;
}>;

export type CheckoutHoldMutationCommit = Readonly<{
	previousOwner: CheckoutHoldOwnerRecord | null;
	owner: CheckoutHoldOwnerRecord | null;
	previousSlot: CheckoutHoldSlotRecord | null;
	slot: CheckoutHoldSlotRecord;
	reservationBatch?: StockReservationBatchCommit;
}>;

export type StoredOpeningBalanceConfirmation = Readonly<{
	confirmationDigest: string;
	poolId: string;
	actionDigest: string;
	principalDigest: string;
	issuedAt: string;
	expiresAt: string;
	commandId: string | null;
}>;

export type StoredStockAdjustmentConfirmation =
	StoredOpeningBalanceConfirmation;

export type ReceiptListCursor = Readonly<{
	committedAt: string;
	receiptId: string;
}>;

export type ListReceiptsQuery = Readonly<{
	poolId: string;
	locationId?: string;
	limit: number;
	before?: ReceiptListCursor;
}>;

export type ListLocationsQuery = Readonly<{
	poolId: string;
	status: LocationStatus;
}>;

export type StockTransferListPosition = Readonly<{
	sortDate: string;
	updatedAt: string;
	transferId: string;
	snapshotUpdatedAt: string;
}>;

export type ListStockTransfersQuery = Readonly<{
	poolId: string;
	view: StockTransferListView;
	locationId?: string;
	limit: number;
	after?: StockTransferListPosition;
}>;

export type StoredStockTransferListRow = Readonly<{
	transfer: StockTransferRecord;
	origin: LocationRecord;
	destination: LocationRecord;
	position: StockTransferListPosition;
}>;

export type StoredStockTransferListPage = Readonly<{
	selectedLocation: LocationRecord | null;
	rows: readonly StoredStockTransferListRow[];
}>;

export type ReadSkuActiveLocationSnapshotQuery = Readonly<{
	poolId: string;
	skuId: string;
}>;

export type ReadManagedSkuQuery = Readonly<{
	poolId: string;
	skuId: string;
}>;

export type ListManagedSkusQuery = Readonly<{
	poolId: string;
}>;

export type ActiveLocationBalanceSnapshot = Readonly<{
	location: LocationRecord;
	balance: BalanceRecord | null;
}>;

export type SkuAdminCatalogEntry = Readonly<{
	skuId: string;
	sku: string;
	displayName: string;
	unit: import("../admin-contract/index.ts").Unit;
	active: boolean;
}>;

export interface SkuAdminStorage {
	rows(locationId: string, returnsId: string, skuId?: string): import("../admin-contract/index.ts").InventoryRowDto[];
	skus(): SkuAdminCatalogEntry[];
	history(skuId: string): (InventoryStockReceiptV2 | import("../domain/sku-admin.ts").SkuAdminReceipt)[];
	blockers(skuId: string, locationId: string, returnsId: string): { held: boolean; moving: boolean; elsewhere: boolean };
	display(skuId: string, display: import("../admin-contract/index.ts").DisplaySettings): void;
	commitMetadata(receipt: import("../domain/sku-admin.ts").SkuAdminReceipt): void;
}

export interface InventoryTransaction {
	readonly admin: SkuAdminStorage;
	insertManagedSku(input: Pick<ManagedSkuCommit, "sku">): void;
	getCommand<TResult extends InventoryCommandResult = InventoryCommandResult>(
		commandId: string,
	): StoredCommandResult<TResult> | null;
	getBalance(key: SkuLocationKey): BalanceRecord | null;
	getManagedSku(inventorySkuId: string): ManagedSkuRecord | null;
	getManagedSkuBySku(sku: string): ManagedSkuRecord | null;
	getStockTransfer(transferId: string): StockTransferRecord | null;
	getStockTransferByReferenceKey(referenceKey: string): StockTransferRecord | null;
	getReservation(reservationId: string): ReservationRecord | null;
	getActiveReservationByOrderLineKey(
		orderLineKey: string,
	): ReservationRecord | null;
	getReservationByOrderLineKey(
		orderLineKey: string,
	): ReservationRecord | null;
	getCheckoutHoldOwner(
		siteId: string,
		orderId: string,
		holdKind: CheckoutHoldKind,
	): CheckoutHoldOwnerRecord | null;
	getCheckoutHoldSlot(
		siteId: string,
		orderId: string,
		holdKind: CheckoutHoldKind,
		generation: number,
	): CheckoutHoldSlotRecord | null;
	getCheckoutHoldOwnerByLinkedOperationId(
		siteId: string,
		linkedOperationId: string,
	): CheckoutHoldOwnerRecord | null;
	getLocation(locationId: string): LocationRecord | null;
	getLocationByNameKey(nameKey: string): LocationRecord | null;
	listLocationBalanceBlockers(
		locationId: string,
	): readonly LocationBalanceBlocker[];
	getOpeningBalanceConfirmation(
		confirmationDigest: string,
	): StoredOpeningBalanceConfirmation | null;
	storeOpeningBalanceConfirmation(
		record: StoredOpeningBalanceConfirmation,
	): void;
	bindOpeningBalanceConfirmation(
		confirmationDigest: string,
		commandId: string,
	): void;
	getStockAdjustmentConfirmation(
		confirmationDigest: string,
	): StoredStockAdjustmentConfirmation | null;
	storeStockAdjustmentConfirmation(
		record: StoredStockAdjustmentConfirmation,
	): void;
	bindStockAdjustmentConfirmation(
		confirmationDigest: string,
		commandId: string,
	): void;
	storeCommandResult(record: StoredCommandResult): void;
	storeRejection(record: StoredCommandResult): void;
	commitOpeningBalance(input: OpeningBalanceCommit): void;
	commitStockAdjustment(input: StockAdjustmentCommit): void;
	commitLocation(input: LocationCommit): void;
	commitManagedSku(input: ManagedSkuCommit): void;
	commitStockTransfer(input: StockTransferCommit): void;
	commitStockReservation(input: StockReservationCommit): void;
	commitStockReservationBatch(input: StockReservationBatchCommit): void;
	commitCheckoutHoldMutation(input: CheckoutHoldMutationCommit): void;
}

export interface InventoryStore {
	runTransaction<T>(
		poolId: string,
		operation: (transaction: InventoryTransaction) => T,
	): Promise<T>;
	readBalance(key: SkuLocationKey): Promise<BalanceRecord | null>;
	readManagedSku(query: ReadManagedSkuQuery): Promise<ManagedSkuRecord | null>;
	listManagedSkus(query: ListManagedSkusQuery): Promise<readonly ManagedSkuRecord[]>;
	readStockTransfer(query: ReadStockTransferInput): Promise<StockTransferRecord | null>;
	listStockTransfers(
		query: ListStockTransfersQuery,
	): Promise<StoredStockTransferListPage>;
	readSkuActiveLocationSnapshot(
		query: ReadSkuActiveLocationSnapshotQuery,
	): Promise<readonly ActiveLocationBalanceSnapshot[]>;
	readCommand<TResult extends InventoryCommandResult = InventoryCommandResult>(
		commandId: string,
	): Promise<StoredCommandResult<TResult> | null>;
	readCommandByReceiptId<
		TResult extends InventoryCommandResult = InventoryCommandResult,
	>(
		receiptId: string,
	): Promise<StoredCommandResult<TResult> | null>;
	readReceipt(receiptId: string): Promise<InventoryReceiptV2 | null>;
	listReceipts(
		query: ListReceiptsQuery,
	): Promise<readonly InventoryStockReceiptV2[]>;
	listLocations(query: ListLocationsQuery): Promise<readonly LocationRecord[]>;
	close(): Promise<void>;
}
