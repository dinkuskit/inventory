import * as z from "zod/mini";
import {
	decimal, effect, factSchema, identity, locationSchema, positive, skuSchema, validCommand, type Sku,
} from "../../../../src/standalone/tracker.ts";
import { normalizeLocationName } from "../../domain/location-registry.ts";

// Preserve exportPart's field order for JSON.stringify. The Registry entry
// itself must never depend on the Worker or its storage.
const width = 11;
const partSchema = z.strictObject({
	...identity, version: z.literal(1), kind: z.literal("handoff"), bundleId: z.uuid(),
	snapshot: z.string().check(z.minLength(1), z.maxLength(200)), locations: locationSchema,
	skuCount: z.int().check(z.gte(0), z.lte(4000)), factCount: z.int().check(z.gte(0)),
	part: positive, parts: positive, skus: z.array(skuSchema).check(z.maxLength(width)),
	facts: z.array(factSchema).check(z.maxLength(width)),
	onHand: z.array(z.array(z.nullable(decimal)).check(z.maxLength(width))).check(z.maxLength(3)),
	checksum: z.string().check(z.regex(/^[a-f0-9]{64}$/)),
});
function parseParts(input: readonly unknown[]) {
	return z.array(partSchema).check(z.minLength(1)).parse(input);
}
export type FrozenHandoffPart = ReturnType<typeof parseParts>[number];
export type StoreBinding = Readonly<{
	storeId: string; siteId: string; poolId: string; locationId: string; returnsId: string;
}>;
export type StoreAuthority = Readonly<{
	storeId: string; datasetId: string; epoch: number; bundleId: string; generation: number;
}>;
export type DelegationReceipt = StoreAuthority & Readonly<{ delegatedAt: string; workbench: string }>;

function requireValid(condition: unknown): asserts condition {
	if (!condition) throw new Error("INVALID_HANDOFF");
}

async function digest(data: unknown) {
	const bytes = new TextEncoder().encode(JSON.stringify(data));
	const hash = await crypto.subtle.digest("SHA-256", bytes);
	return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, "0")).join("");
}

function header({ part, parts, skus, facts, onHand, checksum, ...meta }: FrozenHandoffPart) {
	return meta;
}

/** Stage a private snapshot before awaiting any checksums. No live writes during validation. */
export async function validateFrozenHandoff(input: readonly unknown[], storeId: string) {
	const parts = parseParts(input);
	const meta = header(parts[0]);
	if (meta.storeId !== storeId) throw new Error("WRONG_STORE");
	const { locations, skuCount, factCount } = meta;
	const normalizedLocations = locations.map(raw => normalizeLocationName(raw));
	const locationKeys = new Set<string>();
	for (const { nameKey } of normalizedLocations) {
		requireValid(!locationKeys.has(nameKey));
		locationKeys.add(nameKey);
	}
	requireValid(meta.epoch > 1 && parts.length === Math.max(1, Math.ceil((skuCount + factCount) / width)));
	const skus: Sku[] = [];
	const codes = new Set<string>();
	const totals = locations.map((): (string | null)[] => []);
	const replay = locations.map((): string[] => []);
	let seq = 0;
	let epoch = 1;
	for (const [index, item] of parts.entries()) {
		const { checksum, ...data } = item;
		requireValid(item.part === index + 1 && item.parts === parts.length &&
			JSON.stringify(header(item)) === JSON.stringify(meta) && await digest(data) === checksum);
		const count = Math.min(width, skuCount - skus.length);
		requireValid(item.skus.length === count && item.facts.length === Math.min(width - count, factCount - seq));
		requireValid(item.onHand.length === locations.length);
		for (const [i, line] of item.onHand.entries()) {
			requireValid(line.length === count);
			totals[i].push(...line);
		}
		for (const sku of item.skus) {
			const key = sku.code.toLowerCase();
			requireValid(sku.id === skus.length + 1 && !codes.has(key));
			codes.add(key);
			skus.push(sku);
		}
		for (const f of item.facts) {
			seq++;
			requireValid(f.storeId === storeId && f.datasetId === meta.datasetId && f.epoch >= epoch &&
				f.epoch < meta.epoch && f.seq === seq && validCommand(f) && f.sku <= skuCount && f.location <= locations.length);
			epoch = f.epoch;
			const line = replay[f.location - 1];
			const { sku, location, kind, quantity, note } = f;
			const change = effect({ sku, location, kind, quantity, note }, line[sku - 1] ?? "0");
			requireValid(f.before === change.before && f.after === change.after);
			line[sku - 1] = f.after;
		}
	}
	requireValid(skus.length === skuCount && seq === factCount);
	for (const [i, line] of totals.entries()) {
		for (const [j, amount] of line.entries()) {
			requireValid(amount === (replay[i][j] ?? null) && (!skus[j].archived || amount === null || amount === "0"));
		}
	}
	return { meta, normalizedLocations, parts, skus, totals, fingerprint: await digest(parts.map(p => p.checksum)) };
}
