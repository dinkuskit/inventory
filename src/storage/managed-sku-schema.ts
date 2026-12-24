import { MANAGED_SKU_UNITS } from "../features/managed-sku/index.ts";

const legacyCheck = "CHECK (unit = 'each')";
const unitCheck = `CHECK (unit IN (${MANAGED_SKU_UNITS.map((unit) => `'${unit}'`).join(", ")}))`;

export const managedSkuTable = `CREATE TABLE inventory_skus (
	pool_id TEXT NOT NULL,
	inventory_sku_id TEXT NOT NULL,
	sku TEXT NOT NULL,
	display_name TEXT NOT NULL,
	unit TEXT NOT NULL ${unitCheck},
	version INTEGER NOT NULL CHECK (version = 1),
	registered_at TEXT NOT NULL,
	registered_by_json TEXT NOT NULL,
	PRIMARY KEY (pool_id, inventory_sku_id),
	UNIQUE (pool_id, sku)
) STRICT`;

/** Widen only the known legacy constraint, atomically, without changing v9 history. */
export function widenManagedSkuUnits(sql: string, execute: (statement: string) => void): void {
	const canonical = (value: string) => value.replace(/\s+/gu, " ").trim();
	if (canonical(sql) === canonical(managedSkuTable)) return;
	if (canonical(sql) !== canonical(managedSkuTable.replace(unitCheck, legacyCheck))) {
		throw new Error("Incompatible managed SKU schema.");
	}
	execute("ALTER TABLE inventory_skus RENAME TO inventory_skus_legacy");
	execute(managedSkuTable);
	execute("INSERT INTO inventory_skus SELECT * FROM inventory_skus_legacy");
	execute("DROP TABLE inventory_skus_legacy");
}
