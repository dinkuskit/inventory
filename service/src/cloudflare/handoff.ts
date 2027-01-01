import {
	validateFrozenHandoff, type DelegationReceipt, type StoreAuthority, type StoreBinding,
} from "../features/local-store/index.ts";
import { CLOUDFLARE_INVENTORY_TABLES } from "./schema.ts";

// Store Worker binding metadata is separate from the shared v10 kernel
// schema. An absent row is never an implicit activation.
export function initializeStoreAuthority(storage: DurableObjectStorage) {
	storage.transactionSync(() => {
		storage.sql.exec(`CREATE TABLE IF NOT EXISTS store_authority (
			id INTEGER PRIMARY KEY CHECK (id = 1), mode TEXT NOT NULL CHECK (mode IN ('inactive','active')),
			generation INTEGER NOT NULL CHECK (generation >= 0), store_id TEXT, site_id TEXT, pool_id TEXT,
			dataset_id TEXT, epoch INTEGER, bundle_id TEXT, fingerprint TEXT, receipt TEXT
		) STRICT`);
		storage.sql.exec(`CREATE TABLE IF NOT EXISTS store_handoff_parts (part INTEGER PRIMARY KEY, payload TEXT NOT NULL) STRICT`);
		storage.sql.exec(`INSERT OR IGNORE INTO store_authority (id, mode, generation) VALUES (1, 'inactive', 0)`);
	});
}

export function assertActive(sql: SqlStorage, binding: StoreBinding, expected: StoreAuthority) {
	const row = sql.exec("SELECT * FROM store_authority WHERE id = 1").one();
	if (row.mode !== "active" || row.pool_id !== binding.poolId || row.site_id !== binding.siteId ||
		row.store_id !== binding.storeId || expected?.storeId !== row.store_id || expected.datasetId !== row.dataset_id ||
		expected.bundleId !== row.bundle_id || expected.epoch !== row.epoch || expected.generation !== row.generation ||
		!Number.isSafeInteger(expected.generation) || expected.generation < 1) throw new Error("INACTIVE_OR_STALE_GENERATION");
}

export async function importFrozenHandoff(storage: DurableObjectStorage, binding: StoreBinding,
	input: readonly unknown[]): Promise<DelegationReceipt> {
	const { poolId, siteId, storeId } = binding;
	const { meta, normalizedLocations, parts, skus, totals, fingerprint } = await validateFrozenHandoff(input, storeId);
	const { datasetId, epoch, bundleId } = meta;
	const { sql } = storage;
	return storage.transactionSync(() => {
		const state = sql.exec("SELECT * FROM store_authority WHERE id = 1").one();
		if (state.mode === "active") {
			if (state.bundle_id !== bundleId) throw new Error("ALREADY_ACTIVE_GENERATION");
			if (state.fingerprint !== fingerprint) throw new Error("HANDOFF_CONTENT_CONFLICT");
			const original: DelegationReceipt = JSON.parse(String(state.receipt));
			assertActive(sql, binding, original);
			return original;
		}
		// Never overlay an existing ledger, even if its authority row was lost.
		if (state.mode !== "inactive" || state.receipt !== null || state.bundle_id !== null ||
			[...CLOUDFLARE_INVENTORY_TABLES, "store_handoff_parts"].some(table => table !== "inventory_schema_migrations" &&
				sql.exec(`SELECT 1 FROM ${table} LIMIT 1`).toArray().length)) throw new Error("NONEMPTY_INVENTORY");
		if (!meta.locations.some((_, i) => binding.locationId === `location_${i + 1}`)) throw new Error("INVALID_FULFILLMENT_LOCATION");
		const generation = Number(state.generation) + 1;
		if (!Number.isSafeInteger(generation) || generation < 1) throw new Error("INVALID_GENERATION");
		const delegatedAt = new Date().toISOString();
		const receipt = { storeId, datasetId, epoch, bundleId, delegatedAt, generation, workbench: "/_emdash/admin/inventory" };
		// Preserve original immutable facts, including archived and zero-count history.
		for (const part of parts) sql.exec("INSERT INTO store_handoff_parts VALUES (?, ?)", part.part, JSON.stringify(part));
		for (const [i, { name, nameKey }] of normalizedLocations.entries()) {
			sql.exec(`INSERT INTO inventory_locations (pool_id, location_id, name, name_key, status, version, created_at, updated_at)
				VALUES (?, ?, ?, ?, 'active', 1, ?, ?)`, poolId, `location_${i + 1}`, name, nameKey, delegatedAt, delegatedAt);
		}
		const actor = JSON.stringify({ kind: "system", id: "standalone_handoff", surface: "store_worker" });
		for (const sku of skus) {
			const id = `sku_${sku.id}`;
			sql.exec(`INSERT INTO inventory_skus (pool_id, inventory_sku_id, sku, archived_sku, display_name, unit,
				version, registered_at, registered_by_json) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)`, poolId, id,
				sku.archived ? null : sku.code, sku.archived ? sku.code : null, sku.name, sku.unit, delegatedAt, actor);
			for (const [i, line] of totals.entries()) {
				const value = line[sku.id - 1];
				if (value === null) continue;
				sql.exec(`INSERT INTO inventory_balances (pool_id, location_id, sku_id, on_hand_value, reserved_value,
					available_value, unit, version, has_stock_history) VALUES (?, ?, ?, ?, '0', ?, ?, 1, 1)`,
					poolId, `location_${i + 1}`, id, value, value, sku.unit);
			}
		}
		sql.exec(`UPDATE store_authority SET mode = 'active', generation = ?, store_id = ?, site_id = ?, pool_id = ?,
			dataset_id = ?, epoch = ?, bundle_id = ?, fingerprint = ?, receipt = ? WHERE id = 1 AND mode = 'inactive'`,
			generation, storeId, siteId, poolId, datasetId, epoch, bundleId, fingerprint, JSON.stringify(receipt));
		assertActive(sql, binding, receipt);
		return receipt;
	});
}
