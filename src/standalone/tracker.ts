import type { PluginContext } from "emdash";
import * as z from "zod/mini";
import { addExactDecimal, compareExactDecimal } from "../../service/src/domain/exact-decimal.ts";

export class TrackerError extends Error {
	readonly code: string;
	readonly reason?: string;
	constructor(code: string, reason?: string) { super(code); this.code = code; this.reason = reason; }
}
export function check(condition: unknown, code = "invalid_input"): asserts condition {
	if (!condition) throw new TrackerError(code);
}
export const units = ["each", "g", "kg", "oz", "lb", "ml", "fl_oz", "l"] as const;
const label = z.string().check(z.minLength(1), z.maxLength(100), z.refine(s => s === s.trim() && !/[\x00-\x1f]/.test(s)));
export const positive = z.int().check(z.gte(1));
export const identity = { storeId: z.string(), datasetId: z.uuid(), epoch: positive };
export const skuSchema = z.strictObject({ id: positive, code: label, name: label, unit: z.enum(units), archived: z.boolean() });
export type Sku = z.infer<typeof skuSchema>;
export const locationSchema = z.array(label).check(z.minLength(1), z.maxLength(3),
	z.refine(names => new Set(names.map(n => n.toLowerCase())).size === names.length));
export const decimal = z.string().check(z.regex(/^(0|[1-9]\d{0,17})(\.\d{1,9})?$/));
export const movement = z.strictObject({ sku: positive, location: positive, kind: z.enum(["count", "adjust", "receive"]),
	quantity: z.string().check(z.regex(/^-?(0|[1-9]\d{0,17})(\.\d{1,9})?$/)), note: label });
export const factSchema = z.strictObject({ ...identity, ...movement.shape, seq: positive, commandId: z.string().check(z.maxLength(120)),
	actor: z.string().check(z.minLength(1), z.maxLength(200)), at: z.iso.datetime(), before: decimal, after: decimal });
export type Fact = z.infer<typeof factSchema>;
const fenceSchema = z.strictObject({ ...identity, bundleId: z.uuid() });
type Fence = z.infer<typeof fenceSchema>;
const receiptSchema = z.strictObject({ ...fenceSchema.shape, delegatedAt: z.iso.datetime(), generation: positive,
	workbench: z.string().check(z.maxLength(256), z.regex(/^\/_emdash\/admin\/[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*\/?$/)) });
type Receipt = z.infer<typeof receiptSchema>;
export type Binding = { datasetId: string; epoch: number; revision: string };
export type Root = {
	storeId: string; datasetId: string; epoch: number; authorityMode: "standalone" | "frozen" | "delegated";
	locations: string[]; skuRefs: string[]; onHand: (string | null)[][];
	stream: string; factCount: number; pendingMovement: Fact | null; bundleId?: string; receipt?: Receipt;
};
export function fresh(storeId: string): Root {
	return { storeId, datasetId: crypto.randomUUID(), epoch: 1, authorityMode: "standalone", locations: ["Main"],
		skuRefs: [], onHand: [[]], stream: `1:${crypto.randomUUID()}`, factCount: 0, pendingMovement: null };
}
export function scope(r: Root) { return { storeId: r.storeId, datasetId: r.datasetId, epoch: r.epoch }; }
type Scope = Pick<Binding, "datasetId" | "epoch">;
function sameScope(r: Scope, b: Scope) {
	return r.datasetId === b.datasetId && r.epoch === b.epoch;
}
export function skuKey(r: Root, id: number, ref: string) { return `${r.datasetId}:${id}:${ref}`; }
export function factKey(r: Root, seq: number) { return `${r.datasetId}:${r.stream}:${seq}`; }
export function validCommand(f: Fact) {
	const prefix = `${f.datasetId}:${f.epoch}:${f.seq}:`;
	return f.commandId.startsWith(prefix) && z.uuid().safeParse(f.commandId.slice(prefix.length)).success;
}
function previewSlot(r: Root, actor: string) { return `state:preview:${r.datasetId}:${r.epoch}:${actor}`; }
export function skuVersion(r: Root) { return `${r.epoch}.${crypto.randomUUID().replaceAll("-", "").slice(0, 20)}`; }
function calculate(m: z.infer<typeof movement>, before: string) {
	const q = compareExactDecimal(m.quantity, "0");
	if (m.kind === "adjust" && q === 0) return "zero_adjustment";
	if (m.kind === "receive" && q <= 0) return "nonpositive_receipt";
	if (m.kind === "count" && q < 0) return "negative_count";
	const after = addExactDecimal(m.kind === "count" ? "0" : before, m.quantity);
	if (after.startsWith("-")) return "negative_stock";
	if (!decimal.safeParse(after).success) return "stock_overflow";
	return { ...m, before, after };
}
export function effect(input: unknown, before: string) {
	const result = calculate(movement.parse(input), before);
	if (typeof result === "string") throw new TrackerError("invalid_quantity", result);
	return result;
}
export function withinCapacity(r: Root) {
	// Leave space for the one-way transition even when the catalog is full.
	const reserve = r.authorityMode === "standalone" ? 2048 : 0;
	check(r.skuRefs.length <= 4000 && new TextEncoder().encode(JSON.stringify(r)).length + reserve <= 256 * 1024, "capacity");
}
const ROOT = "current";
const MARKER = "state:inventory-fence";

// One instance per invocation. Never rebase an operation onto a newer revision.
// MCP snapshots never repair storage. An approved retry may seal only its
// own pending movement; it cannot repair a fence or replace a UI preview.
export async function openTracker(ctx: PluginContext, mode: "interactive" | "snapshot" | "approved" = "interactive") {
	const origin = new URL(ctx.site.url);
	check(["https:", "http:"].includes(origin.protocol), "site_required");
	const storeId = origin.origin;
	const { roots, fences, skus, facts } = ctx.storage;
	const row = await roots.getVersioned(ROOT);
	let root = row?.value as Root | undefined;
	let revision = row?.revision ?? null;
	let publicationStarted = false;
	const stored = await fences.get(ROOT);
	const marker = await ctx.kv.get(MARKER);
	const fence = stored ?? marker;
	if (root) check(root.storeId === storeId, "wrong_store");
	if (fence != null) check(!root || root.authorityMode !== "standalone", "fenced");

	async function publish(next: Root) {
		check(mode !== "snapshot");
		withinCapacity(next);
		publicationStarted = true;
		const result = await roots.compareAndSet(ROOT, revision, next);
		check(result.applied, "stale");
		revision = result.revision;
		root = next;
	}
	function requireRoot(): Root { check(root, "not_started"); return root; }
	function binding(): Binding | null {
		return root && revision ? { datasetId: root.datasetId, epoch: root.epoch, revision } : null;
	}
	function match(b: Binding | null) {
		check(root ? b && sameScope(root, b) && b.revision === revision : b === null, "stale");
	}
	function writable(b: Binding) {
		check(mode !== "snapshot");
		match(b);
		const r = requireRoot();
		check(r.authorityMode === "standalone" && fence == null, "fenced");
		return r;
	}
	async function drain(r: Root) {
		const f = r.pendingMovement;
		if (!f) return;
		check(factSchema.safeParse(f).success && r.authorityMode === "standalone" && sameScope(r, f) &&
			f.storeId === storeId && f.seq === r.factCount && validCommand(f) &&
			r.onHand[f.location - 1]?.[f.sku - 1] === f.after, "corrupt_pending");
		const key = factKey(r, f.seq);
		if (!(await facts.compareAndSet(key, null, f)).applied) {
			check(JSON.stringify(await facts.get(key)) === JSON.stringify(f), "fact_conflict");
		}
		await publish({ ...r, pendingMovement: null });
	}
	function validateMarkers(expected: Fence) {
		for (const value of [stored, marker]) {
			if (value == null) continue;
			const prior = fenceSchema.parse(value);
			check(prior.storeId === storeId && sameScope(expected, prior) && prior.bundleId === expected.bundleId, "fenced");
		}
	}
	// The root CAS is the linearization point. Neither mirror can be transacted
	// with it in EmDash. Repair interruptions before releasing any handoff data.
	async function mirror(r: Root) {
		const expected = fenceSchema.parse({ ...scope(r), bundleId: r.bundleId });
		validateMarkers(expected);
		if (stored == null) check((await fences.compareAndSet(ROOT, null, expected)).applied, "stale");
		if (marker == null) check((await ctx.kv.compareAndSet(MARKER, null, expected)).applied, "stale");
	}
	if (mode === "interactive") {
		if (root?.authorityMode === "standalone") await drain(root);
		else if (root) await mirror(root);
	} else if (root && root.authorityMode !== "standalone") {
		validateMarkers(fenceSchema.parse({ ...scope(root), bundleId: root.bundleId }));
	}

	async function catalog(r = requireRoot()) {
		const keys = r.skuRefs.map((ref, i) => skuKey(r, i + 1, ref));
		const docs = await skus.getMany(keys);
		return keys.map((key, i) => {
			const sku = docs.get(key) as Sku;
			check(sku?.id === i + 1, "missing_sku");
			return sku;
		});
	}
	async function history(start: number, count: number) {
		const r = requireRoot();
		const keys = Array.from({ length: count }, (_, i) => factKey(r, start + i));
		const docs = await facts.getMany(keys);
		return keys.map((key, i) => {
			const f = docs.get(key) as Fact;
			check(f?.seq === start + i && f.datasetId === r.datasetId && f.storeId === storeId, "missing_fact");
			return f;
		});
	}
	async function saveSku(b: Binding, data: unknown) {
		const r = writable(b);
		const sku = skuSchema.parse(data);
		const list = await catalog();
		const old = list[sku.id - 1];
		check(old ? !old.archived && sku.unit === old.unit : sku.id === list.length + 1 && !sku.archived);
		check(!list.some(s => s.id !== sku.id && s.code.toLowerCase() === sku.code.toLowerCase()), "duplicate_sku");
		if (sku.archived) check(r.onHand.every(line => (line[sku.id - 1] ?? "0") === "0"), "stock_remaining");
		const ref = skuVersion(r);
		const next = { ...r, skuRefs: [...r.skuRefs] };
		next.skuRefs[sku.id - 1] = ref;
		withinCapacity(next);
		check((await skus.compareAndSet(skuKey(r, sku.id, ref), null, sku)).applied, "stale");
		await publish(next);
	}
	async function location(b: Binding, id: number, name: string) {
		const r = writable(b);
		check(Number.isInteger(id) && id > 0 && id <= r.locations.length + 1);
		const locations = [...r.locations];
		locations[id - 1] = name;
		check(locationSchema.safeParse(locations).success, "invalid_location");
		await publish({ ...r, locations, onHand: locations.map((_, i) => r.onHand[i] ?? []) });
	}
	async function preview(b: Binding, input: unknown, actor: string) {
		const r = writable(b);
		const m = movement.parse(input);
		const sku = (await catalog())[m.sku - 1];
		check(sku && !sku.archived, "invalid_sku");
		check(r.locations[m.location - 1], "invalid_stock_location");
		const change = calculate(m, r.onHand[m.location - 1][m.sku - 1] ?? "0");
		if (typeof change === "string") throw new TrackerError(change);
		const key = `${r.datasetId}:${r.epoch}:${r.factCount + 1}:${crypto.randomUUID()}`;
		const slot = previewSlot(r, actor);
		const prior = await ctx.kv.getVersioned(slot);
		check((await ctx.kv.compareAndSet(slot, prior?.revision ?? null, { b, key, m, actor, expires: Date.now() + 300000 })).applied, "stale");
		return { key, change, sku };
	}
	async function replay(b: Binding, key: string, actor: string) {
		const current = requireRoot();
		check(sameScope(current, b) && current.authorityMode === "standalone", "stale");
		if (b.revision === revision) return null;
		// Never rebase a retry. Only the original actor can recover the exact receipt.
		const number = Number(key.split(":")[2]);
		check(Number.isSafeInteger(number) && number > 0 && number <= current.factCount, "stale");
		const pending = current.pendingMovement?.seq === number ? current.pendingMovement : null;
		const original = pending ?? (await history(number, 1))[0];
		check(original.commandId === key && original.actor === actor && sameScope(current, original), "stale");
		if (pending && mode === "approved") {
			// This exact command already crossed the root CAS in a prior invocation.
			publicationStarted = true;
			await drain(current);
		}
		return original;
	}
	async function confirm(b: Binding, key: string, actor: string) {
		const original = await replay(b, key, actor);
		if (original) return original;
		const r = writable(b);
		const intent = await ctx.kv.get<{ b: Binding; key: string; m: z.infer<typeof movement>; actor: string; expires: number }>(previewSlot(r, actor));
		check(intent && intent.key === key && intent.actor === actor && intent.expires > Date.now(), "invalid_preview");
		match(intent.b);
		return commit(r, key, actor, intent.m);
	}
	async function approvedAdjustment(b: Binding, key: string, actor: string, input: unknown, unit: string, expiresAt: number) {
		check(mode === "approved");
		const r = writable(b);
		const m = movement.parse(input);
		check(m.kind === "adjust");
		check(r.locations[m.location - 1], "invalid_stock_location");
		const sku = (await catalog())[m.sku - 1];
		check(sku && !sku.archived, "invalid_sku");
		check(sku.unit === unit, "invalid_unit");
		check(Date.now() < expiresAt, "approval_expired");
		return commit(r, key, actor, m);
	}
	async function commit(r: Root, key: string, actor: string, m: z.infer<typeof movement>) {
		check(!r.pendingMovement, "pending");
		const seq = r.factCount + 1;
		const onHand = r.onHand.map(line => [...line]);
		const line = onHand[m.location - 1];
		const change = effect(m, line[m.sku - 1] ?? "0");
		while (line.length < m.sku) line.push(null);
		line[m.sku - 1] = change.after;
		const fact = factSchema.parse({ ...scope(r), ...change, actor, seq, commandId: key, at: new Date().toISOString() });
		check(validCommand(fact), "invalid_preview");
		const next = { ...r, onHand, factCount: seq, pendingMovement: fact };
		await publish(next);
		await drain(next);
		return fact;
	}
	async function freeze(b: Binding) {
		const r = writable(b);
		const frozen: Root = { ...r, authorityMode: "frozen", epoch: r.epoch + 1, bundleId: crypto.randomUUID() };
		await publish(frozen);
		await mirror(frozen);
	}
	async function delegate(b: Binding | null, data: unknown) {
		match(b);
		const receipt = receiptSchema.parse(data);
		check(receipt.storeId === storeId, "wrong_store");
		validateMarkers(receipt);
		if (root) check(root.authorityMode === "frozen" && sameScope(root, receipt) && root.bundleId === receipt.bundleId, "wrong_bundle");
		const next: Root = { ...(root ?? fresh(storeId)), datasetId: receipt.datasetId, epoch: receipt.epoch,
			bundleId: receipt.bundleId, authorityMode: "delegated", receipt };
		await publish(next);
		if (!b) await mirror(next);
	}
	async function install(b: Binding | null, next: Root) {
		match(b);
		check(fence == null && (!root || (root.authorityMode === "standalone" && root.datasetId === next.datasetId && next.epoch > root.epoch)), "fenced");
		await publish(next);
	}
	return { storeId, get root() { return root; }, get publicationStarted() { return publicationStarted; },
		fenced: fence != null, binding, match, install, catalog, history,
		saveSku, location, preview, confirm, replay, approvedAdjustment, freeze, delegate };
}
export type Tracker = Awaited<ReturnType<typeof openTracker>>;
