import { MANAGED_SKU_UNITS } from "../features/managed-sku/index.ts";

const legacyCheck = "CHECK (unit = 'each')";
const unitCheck = `CHECK (unit IN (${MANAGED_SKU_UNITS.map((unit) => `'${unit}'`).join(", ")}))`;

function registry(admin: boolean) {
	return `CREATE TABLE inventory_skus (
	pool_id TEXT NOT NULL,
	inventory_sku_id TEXT NOT NULL,
	sku TEXT${admin ? "" : " NOT NULL"},
	display_name TEXT NOT NULL,
	unit TEXT NOT NULL ${unitCheck},
	version INTEGER NOT NULL CHECK (version = 1),
	registered_at TEXT NOT NULL,
	registered_by_json TEXT NOT NULL,${admin ? `
	archived_sku TEXT,
	display_mode TEXT NOT NULL DEFAULT 'low' CHECK (display_mode IN ('low','always','never')),
	low_stock_threshold REAL NOT NULL DEFAULT 5 CHECK (low_stock_threshold >= 0),
	display_version INTEGER NOT NULL DEFAULT 0,
	CHECK ((sku IS NULL) <> (archived_sku IS NULL)),` : ""}
	PRIMARY KEY (pool_id, inventory_sku_id),
	UNIQUE (pool_id, sku)
) STRICT`;
}

export const managedSkuTable = registry(true);

/** Upgrade only known registry layouts, in the adapter's existing v9 transaction. */
export function widenManagedSkuUnits(sql: string, execute: (statement: string) => void): void {
	const canonical = (value: string) => value.replace(/\s+/gu, " ").trim();
	if (canonical(sql) === canonical(managedSkuTable)) return;
	const widened = canonical(sql.replace(legacyCheck, unitCheck));
	const hasAdmin = widened === canonical(managedSkuTable);
	if (!hasAdmin && widened !== canonical(registry(false))) throw new Error("Incompatible managed SKU schema.");
	const columns = hasAdmin ? "" : `(pool_id, inventory_sku_id, sku, display_name, unit, version, registered_at, registered_by_json)`;
	execute("ALTER TABLE inventory_skus RENAME TO inventory_skus_legacy");
	execute(managedSkuTable);
	execute(`INSERT INTO inventory_skus ${columns} SELECT * FROM inventory_skus_legacy`);
	execute("DROP TABLE inventory_skus_legacy");
}
