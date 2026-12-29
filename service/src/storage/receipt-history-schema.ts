import type { ListReceiptsQuery } from "./inventory-store.ts";

export const RECEIPT_HISTORY_TYPES = [
	"stock.opening_balance",
	"stock.adjust",
	"stock.reserve",
	"stock.release",
	"stock.pack",
	"stock.pack_all",
	"stock.pack_some",
	"stock.unpack",
	"stock.deliver",
	"stock.undo_deliver",
	"transfer.create",
	"transfer.update",
	"transfer.cancel",
	"transfer.dispatch",
	"transfer.receive",
	"transfer.reopen",
] as const;

const receiptHistoryTypeList = RECEIPT_HISTORY_TYPES.map((type) => `'${type}'`).join(", ");

/**
 * Partial expression index matches `/v1/receipts` pool, type filter, and keyset order;
 * the pool/committedAt index serves `sqliteSkuAdmin.history` (including `sku.*` receipts).
 */
export const RECEIPT_HISTORY_INDEX_STATEMENTS = [
	`CREATE INDEX IF NOT EXISTS inventory_receipts_stock_history_idx
	ON inventory_receipts (
		json_extract(receipt_json, '$.context.poolId'),
		json_extract(receipt_json, '$.committedAt') DESC,
		receipt_id DESC
	)
	WHERE json_extract(receipt_json, '$.type') IN (${receiptHistoryTypeList})`,
	`CREATE INDEX IF NOT EXISTS inventory_receipts_pool_committed_idx
	ON inventory_receipts (
		json_extract(receipt_json, '$.context.poolId'),
		json_extract(receipt_json, '$.committedAt')
	)`,
] as const;

export function ensureReceiptHistoryIndexes(
	execute: (statement: string) => void,
): void {
	for (const statement of RECEIPT_HISTORY_INDEX_STATEMENTS) {
		execute(statement);
	}
}

export function buildListReceiptsSql(
	query: ListReceiptsQuery,
): Readonly<{ sql: string; bindings: Array<string | number> }> {
	const clauses = [
		"json_extract(receipt_json, '$.context.poolId') = ?",
		`json_extract(receipt_json, '$.type') IN (${receiptHistoryTypeList})`,
	];
	const bindings: Array<string | number> = [query.poolId];
	if (query.locationId !== undefined) {
		clauses.push(
			`EXISTS (
				SELECT 1
				FROM json_each(inventory_receipts.receipt_json, '$.effects') AS effect
				WHERE json_extract(effect.value, '$.locationId') = ?
			)`,
		);
		bindings.push(query.locationId);
	}
	if (query.before !== undefined) {
		// Redundant upper bound lets SQLite seek directly into the DESC committedAt index range.
		clauses.push(
			`(
				json_extract(receipt_json, '$.committedAt') <= ? AND
				(
					json_extract(receipt_json, '$.committedAt') < ? OR
					(
						json_extract(receipt_json, '$.committedAt') = ? AND
						receipt_id < ?
					)
				)
			)`,
		);
		bindings.push(
			query.before.committedAt,
			query.before.committedAt,
			query.before.committedAt,
			query.before.receiptId,
		);
	}
	bindings.push(query.limit);
	return {
		sql: `SELECT receipt_json
			 FROM inventory_receipts
			 WHERE ${clauses.join(" AND ")}
			 ORDER BY json_extract(receipt_json, '$.committedAt') DESC,
			          receipt_id DESC
			 LIMIT ?`,
		bindings,
	};
}
