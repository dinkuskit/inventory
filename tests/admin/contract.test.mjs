import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, normalize } from "node:path";
import { build } from "esbuild";
import { expect, it } from "vitest";
import {
	DEFAULT_DISPLAY, DEFAULT_UNIT, UNIT_OPTIONS, shopperLabel, unitLabel,
} from "@dinkuskit/inventory/admin-contract";
import { MANAGED_SKU_UNITS } from "../../src/features/managed-sku/index.ts";

it("uses the canonical ledger choices with an explicit Unit default", () => {
	expect(UNIT_OPTIONS).toEqual(["each", "g", "kg", "oz", "lb", "ml", "fl_oz", "l"]);
	expect(UNIT_OPTIONS).toEqual(MANAGED_SKU_UNITS);
	expect(DEFAULT_UNIT).toBe("each");
	expect(unitLabel(DEFAULT_UNIT)).toBe("Unit");
	expect(DEFAULT_DISPLAY).toEqual({ mode: "low", lowStockThreshold: 5 });
});

it("renders only shopper counts, including exact threshold edges and sold-out precedence", () => {
	for (const mode of ["always", "low", "never"]) {
		for (const count of [-1, 0, "0.00"]) expect(shopperLabel(count, { mode, lowStockThreshold: 6 })).toBe("Sold out");
	}
	expect(shopperLabel(5)).toBe("Only 5 left");
	expect(shopperLabel(1e-7, { mode: "low", lowStockThreshold: 0.1 })).toBe("Only 0.0000001 left");
	expect(shopperLabel("5.00000000000000001")).toBe("In stock");
	expect(shopperLabel("0.5", { mode: "always", lowStockThreshold: 1 })).toBe("0.5 in stock");
	expect(shopperLabel(1, { mode: "never", lowStockThreshold: 4 })).toBe("In stock");
	expect(shopperLabel(1, { mode: "low", lowStockThreshold: 0 })).toBe("In stock");
	expect(shopperLabel(8, { mode: "low", lowStockThreshold: 9 })).toBe("Only 8 left");
});

it("allows only React, portable sources and the pure decimal kernel, including type-only imports", async () => {
	const allowed = /^src\/(?:admin-contract\/|admin-ui\/|domain\/exact-decimal\.ts$)/u;
	for (const directory of ["src/admin-contract", "src/admin-ui"]) {
		for (const name of readdirSync(directory, { recursive: true })) {
			if (!/\.tsx?$/u.test(name)) continue;
			const file = join(directory, name);
			const code = readFileSync(file, "utf8");
			for (const [, path] of code.matchAll(/(?:\bfrom\s*|\b(?:import|require)\s*\(?\s*)["']([^"']+)["']/gu)) {
				if (path === "react" && directory === "src/admin-ui") continue;
				expect(path.startsWith("."), path).toBe(true);
				const target = normalize(join(dirname(file), path));
				expect(target).toMatch(allowed);
				if (directory === "src/admin-contract") expect(target).not.toContain("admin-ui/");
			}
		}
	}
	const bundle = await build({ entryPoints: ["@dinkuskit/inventory/admin-ui"], platform: "browser", jsx: "automatic",
		bundle: true, write: false, metafile: true, external: ["react"] });
	for (const input of Object.keys(bundle.metafile.inputs)) expect(input).toMatch(allowed);
});
