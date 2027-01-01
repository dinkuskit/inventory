import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, normalize } from "node:path";
import { build } from "esbuild";
import { expect, it } from "vitest";
import {
	DEFAULT_DISPLAY, DEFAULT_UNIT, UNIT_OPTIONS, packQuantity, shopperLabel, unitLabel,
} from "@dinkuskit/inventory/admin-contract";
import { MANAGED_SKU_UNITS } from "../../service/src/features/managed-sku/index.ts";

/** Supplied by the host, sorted; the pure contract may import none of them. */
const hostPackages = ["@cloudflare/kumo", "@cloudflare/kumo/primitives/dialog", "react", "react/jsx-runtime"];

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

it("computes exact pack-to-unit conversion and rejects invalid pack inputs", () => {
	expect(packQuantity("12", "24", "each")).toBe("288");
	expect(packQuantity("3", "0.25", "kg")).toBe("0.75");
	expect(packQuantity("2", "1.125", "l")).toBe("2.25");
	expect(() => packQuantity("0", "12", "each")).toThrow(/at least 1 pack/i);
	expect(() => packQuantity("1.5", "12", "each")).toThrow(/whole units/i);
	expect(() => packQuantity("-2", "12", "each")).toThrow(/non-negative/i);
	expect(() => packQuantity("2", "0", "each")).toThrow(/positive pack size/i);
	expect(() => packQuantity("2", "1.5", "each")).toThrow(/whole units/i);
});

it("allows only React, Kumo, portable sources and the pure decimal kernel, including type-only imports", async () => {
	const allowed = /^(?:src\/admin-ui\/|service\/src\/admin-contract\/|service\/src\/domain\/exact-decimal\.ts$)/u;
	for (const directory of ["service/src/admin-contract", "src/admin-ui"]) {
		for (const name of readdirSync(directory, { recursive: true })) {
			if (!/\.tsx?$/u.test(name)) continue;
			const file = join(directory, name);
			const code = readFileSync(file, "utf8");
			for (const [, path] of code.matchAll(/(?:\bfrom\s*|\b(?:import|require)\s*\(?\s*)["']([^"']+)["']/gu)) {
				if (directory === "src/admin-ui" && hostPackages.includes(path)) continue;
				expect(path.startsWith("."), path).toBe(true);
				const target = normalize(join(dirname(file), path));
				expect(target).toMatch(allowed);
				if (directory === "service/src/admin-contract") expect(target).not.toContain("admin-ui/");
			}
		}
	}
	const source = await build({ entryPoints: ["src/admin-ui/index.tsx"], platform: "browser", jsx: "automatic",
		bundle: true, write: false, metafile: true, external: hostPackages });
	for (const input of Object.keys(source.metafile.inputs)) expect(input).toMatch(allowed);
});

it("publishes subpaths that share one contract and load only the host's React and Kumo", async () => {
	const packaged = await build({ entryPoints: ["@dinkuskit/inventory/admin-ui"], platform: "browser",
		bundle: true, write: false, metafile: true, external: hostPackages });
	expect(Object.keys(packaged.metafile.inputs).sort()).toEqual(["dist/admin-contract.mjs", "dist/admin-ui.mjs"]);
	const ui = readFileSync("dist/admin-ui.mjs", "utf8");
	const specifiers = [...ui.matchAll(/\bfrom\s*["']([^"']+)["']/gu)].map(([, path]) => path);
	expect([...new Set(specifiers)].sort()).toEqual(["./admin-contract.mjs", ...hostPackages]);
	expect(readFileSync("dist/admin-contract.mjs", "utf8")).not.toMatch(/\bfrom\s*["']/u);
	expect(readFileSync("dist/admin-ui.d.mts", "utf8")).toContain("./admin-types/admin-ui/index.js");
	expect(readFileSync("dist/admin-types/admin-ui/index.d.ts", "utf8")).toContain('"../admin-contract/index.js"');
});
