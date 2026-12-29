import type { DisplaySettings } from "../admin-contract/index.ts";
import { managedSkuUnit } from "../features/managed-sku/index.ts";
import type { SkuAdminStorage } from "./inventory-store.ts";

/** Keep archived balances for audit without exposing them as active stock. */
export const visibleBalance = `NOT EXISTS (SELECT 1 FROM inventory_skus AS s
	WHERE s.pool_id = inventory_balances.pool_id AND s.inventory_sku_id = inventory_balances.sku_id AND s.sku IS NULL)`;

export const SKU_ADMIN_HISTORY_SQL = `SELECT receipt_json FROM inventory_receipts WHERE json_extract(receipt_json, '$.context.poolId') = ?
	AND (json_extract(receipt_json, '$.effect.skuId') = ? OR EXISTS (
		SELECT 1 FROM json_each(receipt_json, '$.effects') e WHERE json_extract(e.value, '$.skuId') = ?))
	ORDER BY json_extract(receipt_json, '$.committedAt') DESC, rowid DESC`;

type Query = (statement: string, ...bindings: (string | number)[]) => Record<string, unknown>[];

/** Both adapters supply a synchronous query bound to the current pool transaction. */
export function sqliteSkuAdmin(pool: string, query: Query): SkuAdminStorage {
	function display(skuId: string, settings: DisplaySettings) {
		query(`UPDATE inventory_skus SET display_mode = ?, low_stock_threshold = ?, display_version = display_version + 1
			WHERE pool_id = ? AND inventory_sku_id = ? AND sku IS NOT NULL`,
			settings.mode, settings.lowStockThreshold, pool, skuId);
	}
	return {
		display,
		rows(location, returns, skuId) {
			return query(`SELECT s.*, b.on_hand_value, b.reserved_value, b.available_value,
				b.version AS stock_version, r.on_hand_value AS off_sale, r.version AS return_version
				FROM inventory_skus s
				LEFT JOIN inventory_balances b ON b.pool_id = s.pool_id AND b.sku_id = s.inventory_sku_id AND b.location_id = ?
				LEFT JOIN inventory_balances r ON r.pool_id = s.pool_id AND r.sku_id = s.inventory_sku_id AND r.location_id = ?
				WHERE s.pool_id = ? AND s.sku IS NOT NULL ${skuId === undefined ? "" : "AND s.inventory_sku_id = ?"}`,
				location, returns, pool, ...(skuId === undefined ? [] : [skuId])).map(row => ({
				skuId: String(row.inventory_sku_id), sku: String(row.sku), displayName: String(row.display_name),
				unit: managedSkuUnit(row.unit), onHand: String(row.on_hand_value ?? 0), reserved: String(row.reserved_value ?? 0),
				available: String(row.available_value ?? 0), quarantine: String(row.off_sale ?? 0),
				version: `${row.stock_version ?? 0}:${row.return_version ?? 0}:${row.display_version}`,
				display: { mode: row.display_mode as DisplaySettings["mode"], lowStockThreshold: Number(row.low_stock_threshold) },
			}));
		},
		skus() {
			return query(`SELECT inventory_sku_id, COALESCE(sku, archived_sku, inventory_sku_id) AS code,
				display_name, unit, sku IS NOT NULL AS active
				FROM inventory_skus WHERE pool_id = ?`, pool).map(row => ({
				skuId: String(row.inventory_sku_id),
				sku: String(row.code),
				displayName: String(row.display_name),
				unit: managedSkuUnit(row.unit),
				active: Boolean(row.active),
			}));
		},
		history(skuId) {
			return query(SKU_ADMIN_HISTORY_SQL, pool, skuId, skuId)
				.map(row => JSON.parse(String(row.receipt_json)));
		},
		blockers(skuId, locationId, returnsId) {
			const [row] = query(`SELECT EXISTS (SELECT 1 FROM inventory_balances
				WHERE pool_id = ? AND sku_id = ? AND reserved_value <> '0') OR EXISTS (
				SELECT 1 FROM inventory_reservations WHERE pool_id = ? AND status IN ('not_shipped','partially_packed')
				AND json_extract(reservation_json, '$.skuId') = ?) AS held,
				EXISTS (SELECT 1 FROM inventory_balances WHERE pool_id = ? AND sku_id = ? AND
				(outgoing_transfer_committed_value <> '0' OR expected_value <> '0' OR in_transit_value <> '0')) AS moving,
				EXISTS (SELECT 1 FROM inventory_balances WHERE pool_id = ? AND sku_id = ? AND on_hand_value <> '0'
				AND location_id NOT IN (?, ?)) AS elsewhere`,
				pool, skuId, pool, skuId, pool, skuId, pool, skuId, locationId, returnsId);
			return { held: Boolean(row.held), moving: Boolean(row.moving), elsewhere: Boolean(row.elsewhere) };
		},
		commitMetadata(receipt) {
			if (receipt.context.poolId !== pool) throw new Error("Invalid receipt pool.");
			const { skuId, after } = receipt.effect;
			if (after) display(skuId, after);
			else query(`UPDATE inventory_skus SET archived_sku = sku, sku = NULL
				WHERE pool_id = ? AND inventory_sku_id = ? AND sku IS NOT NULL`, pool, skuId);
			query(`INSERT INTO inventory_receipts (receipt_id, command_id, receipt_json) VALUES (?, ?, ?)`,
				receipt.receiptId, receipt.commandId, JSON.stringify(receipt));
		},
	};
}
