import type { PluginContext } from "emdash";
import * as z from "zod/mini";
import { check, validCommand, decimal, effect, factKey, factSchema, fresh, identity, locationSchema,
	positive, scope, skuKey, skuVersion, skuSchema, withinCapacity, type Binding, type Root, type Tracker } from "./tracker.ts";

// One part fits a single Block Kit code block even at maximum field lengths.
// Worst case: open + recovery 6, verify snapshot 2, checkpoint + existing
// facts 2, create-only rows 11, catalog verification + publish + display 3.
// No partially installed catalog or history is addressable through the live root.
const PART = 11;
const header = z.strictObject({ ...identity, version: z.literal(1), kind: z.enum(["backup", "handoff"]),
	bundleId: z.uuid(), snapshot: z.string().check(z.minLength(1), z.maxLength(200)), locations: locationSchema,
	skuCount: z.int().check(z.gte(0), z.lte(4000)), factCount: z.int().check(z.gte(0)) });
const partSchema = z.strictObject({ ...header.shape, part: positive, parts: positive,
	skus: z.array(skuSchema).check(z.maxLength(PART)), facts: z.array(factSchema).check(z.maxLength(PART)),
	onHand: z.array(z.array(z.nullable(decimal)).check(z.maxLength(PART))).check(z.maxLength(3)),
	checksum: z.string() });
type Header = z.infer<typeof header>;
type Stage = { meta: Header; part: number; root: Root; replay: Root["onHand"]; target: Binding | null };

async function checksum(value: unknown) {
	const bytes = new TextEncoder().encode(JSON.stringify(value));
	const digest = await crypto.subtle.digest("SHA-256", bytes);
	return Array.from(new Uint8Array(digest), n => n.toString(16).padStart(2, "0")).join("");
}
function range(meta: Header, part: number) {
	const parts = Math.max(1, Math.ceil((meta.skuCount + meta.factCount) / PART));
	check(Number.isSafeInteger(part) && part >= 1 && part <= parts);
	const offset = (part - 1) * PART;
	const start = Math.min(offset, meta.skuCount);
	const end = Math.min(offset + PART, meta.skuCount);
	const first = offset - start + 1;
	const count = Math.min(meta.factCount - first + 1, PART - (end - start));
	return { parts, start, end, first, count };
}
export async function exportPart(t: Tracker, b: Binding, part = 1, id?: string) {
	t.match(b);
	const r = t.root;
	check(r && r.authorityMode !== "delegated" && !r.pendingMovement);
	const meta = header.parse({ ...scope(r), version: 1, kind: r.authorityMode === "frozen" ? "handoff" : "backup",
		bundleId: r.bundleId ?? id ?? crypto.randomUUID(), snapshot: b.revision,
		locations: r.locations, skuCount: r.skuRefs.length, factCount: r.factCount });
	const { parts, start, end, first, count } = range(meta, part);
	const skus = end > start ? (await t.catalog()).slice(start, end) : [];
	const data = { ...meta, part, parts, skus, facts: count ? await t.history(first, count) : [],
		onHand: r.onHand.map(line => skus.map((_, i) => line[start + i] ?? null)) };
	return { ...data, checksum: await checksum(data) };
}

export async function restorePart(ctx: PluginContext, t: Tracker, target: Binding | null, input: unknown) {
	t.match(target);
	check(!t.fenced && (!t.root || t.root.authorityMode === "standalone"), "fenced");
	const { checksum: expected, ...data } = partSchema.parse(input);
	check(data.kind === "backup" && expected === await checksum(data), "invalid_backup");
	const { part, parts, skus, facts, onHand, ...meta } = data;
	check(meta.storeId === t.storeId, "wrong_store");
	// Never roll back even a same-epoch edit. Recovery into an empty install
	// is explicit; the restored dataset advances to a new generation.
	if (target) {
		check(target.datasetId === meta.datasetId && target.epoch === meta.epoch && target.revision === meta.snapshot, "stale");
		// A checksum is not a signature: do not let edited JSON replace published history.
		const live = await exportPart(t, target, part, meta.bundleId);
		check(live.checksum === expected, "invalid_backup");
	}
	const span = range(meta, part);
	check(parts === span.parts && skus.length === span.end - span.start && facts.length === span.count &&
		onHand.length === meta.locations.length && onHand.every(line => line.length === skus.length), "invalid_backup");
	const { imports } = ctx.storage;
	const key = `${meta.datasetId}:${meta.epoch}:${meta.bundleId}`;
	const saved = await imports.getVersioned(key);
	let stage: Stage;
	if (!saved) {
		check(part === 1 && Number.isSafeInteger(meta.epoch + 1), "wrong_part");
		const root = { ...fresh(t.storeId), datasetId: meta.datasetId, epoch: meta.epoch + 1,
			stream: `${meta.epoch + 1}:${crypto.randomUUID()}`,
			locations: meta.locations, onHand: meta.locations.map(() => []) };
		stage = { root, meta, target, part: 0, replay: meta.locations.map(() => []) };
	} else {
		stage = saved.value as Stage;
		check(JSON.stringify(stage.meta) === JSON.stringify(meta), "wrong_part");
		t.match(stage.target);
		check(stage.part === part - 1, "wrong_part");
	}
	const { root, replay } = stage;
	check(root.datasetId === meta.datasetId && root.epoch === meta.epoch + 1 && root.skuRefs.length === span.start &&
		root.factCount === span.first - 1, "wrong_part");
	for (const sku of skus) {
		check(sku.id === root.skuRefs.length + 1, "invalid_backup");
		root.skuRefs.push(skuVersion(root));
	}
	for (const [i, line] of onHand.entries()) root.onHand[i].push(...line);
	for (const f of facts) {
		check(f.datasetId === meta.datasetId && f.storeId === meta.storeId && f.epoch <= meta.epoch &&
			f.seq === root.factCount + 1 && validCommand(f) && f.sku <= meta.skuCount &&
			f.location <= meta.locations.length, "invalid_backup");
		const { sku, location, kind, quantity, note } = f;
		const line = replay[location - 1];
		const result = effect({ sku, location, kind, quantity, note }, line[sku - 1] ?? "0");
		check(result.before === f.before && result.after === f.after, "invalid_backup");
		line[sku - 1] = f.after;
		root.factCount++;
	}
	// Keep column offsets during staging, but not in the final compact root.
	if (part === parts) {
		for (const line of root.onHand) while (line.at(-1) === null) line.pop();
		withinCapacity(root);
	}
	for (const sku of skus) {
		const id = skuKey(root, sku.id, root.skuRefs[sku.id - 1]);
		check((await ctx.storage.skus.compareAndSet(id, null, sku)).applied, "stale");
	}
	// A crash can leave immutable rows ahead of the checkpoint. Only resume
	// over identical rows; never let a different payload overwrite a fact.
	const existing = facts.length ? await ctx.storage.facts.getMany(facts.map(f => factKey(root, f.seq))) : new Map();
	for (const f of facts) {
		const id = factKey(root, f.seq);
		if (existing.has(id)) check(JSON.stringify(existing.get(id)) === JSON.stringify(f), "fact_conflict");
		else check((await ctx.storage.facts.compareAndSet(id, null, f)).applied, "stale");
	}
	if (part < parts) {
		stage.part = part;
		check((await imports.compareAndSet(key, saved?.revision ?? null, stage)).applied, "stale");
		return part + 1;
	}
	const catalog = await t.catalog(root);
	check(new Set(catalog.map(s => s.code.toLowerCase())).size === catalog.length, "duplicate_sku");
	for (const s of catalog) for (const [i, line] of root.onHand.entries()) {
		const amount = line[s.id - 1] ?? null;
		check(amount === (replay[i][s.id - 1] ?? null) && (!s.archived || !amount || amount === "0"), "invalid_backup");
	}
	await t.install(target, root);
	return null;
}
