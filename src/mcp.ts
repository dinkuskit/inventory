import type { PluginContext, RouteHandler, SandboxedPlugin } from "emdash/plugin";
import * as z from "zod/mini";
import { compareExactDecimal } from "../service/src/domain/exact-decimal.ts";
import {
	check, decimal, effect, identity, movement, openTracker, positive, scope, skuSchema, TrackerError,
	type Fact, type Root, type Tracker,
} from "./standalone/tracker.ts";

const APPLY = "inventory_apply_adjustment";
const DENIED = { ok: false, error: "Not authorized" };
const EXPIRED = { ok: false, error: "Approval expired; review and reapprove." };
// EmDash 1.8.0 treats a returned object as success. Throw only fixed, public
// messages for client errors so the private JSON dispatcher emits HTTP 400.
const rejections: Record<string, string> = {
	zero_adjustment: "Adjustment cannot be zero. Enter a nonzero delta.",
	negative_stock: "Reduce the adjustment. Stock cannot go below zero.",
	stock_overflow: "Reduce the quantity. The resulting stock cannot exceed 18 whole digits.",
	invalid_quantity: "Use a nonzero decimal delta with up to 18 whole and 9 fractional digits.",
	invalid_sku: "Choose an active SKU from the stock list.",
	invalid_unit: "Check the SKU unit and review a new proposal.",
	invalid_stock_location: "Choose a location from the stock list.",
	capacity: "Standalone capacity reached. Ask an administrator to plan a Store Worker handoff before recording more stock.",
	invalid_input: "Check the SKU, location and adjustment details before requesting approval.",
	pending: "Open Inventory to finish recording the pending movement.",
	stale: "stale_version: Inventory changed; check the movement log and review a new proposal.",
	command_id_conflict: "command_id_conflict: Use the original unchanged proposal and commandId.",
	invalid_preview: "Review a new proposal and obtain approval.",
	wrong_store: "Open Inventory on the original store.",
	site_required: "Ask an administrator to check the site URL.",
	missing_sku: "Ask an administrator to check the standalone catalog before continuing.",
};
const PAGE = 20;
const EDITOR = 40, ADMIN = 50; // EmDash 1.8.0 host role levels
const page = { locationId: z.optional(positive), offset: z.optional(z.int().check(z.gte(0))) };
const list = z.strictObject(page);
const show = z.strictObject({ ...page, skuId: positive });
const low = z.strictObject({ ...page, threshold: z.optional(decimal) });
const draft = z.strictObject({ skuId: positive, locationId: positive, delta: movement.shape.quantity, note: movement.shape.note });
const proposal = z.strictObject({
	...identity, revision: z.string().check(z.minLength(1), z.maxLength(200)), seq: positive,
	...draft.shape, unit: skuSchema.shape.unit, recorded: z.boolean(), onHandBefore: decimal, onHandAfter: decimal,
	commandId: z.string().check(z.maxLength(120)),
});
const apply = z.strictObject({
	proposal,
	approval: z.strictObject({ issuedAt: z.int(), expiresAt: z.int(), signature: z.string().check(z.length(88)) }),
});
type Proposal = z.infer<typeof proposal>;
type Application = z.infer<typeof apply>;

// The build probe emits these same input schemas for native MCP discovery.
export function inventoryTools() {
	return {
		inventory_stock_list: {
			route: "inventory_stock_list", input: list,
			description: "List standalone physical on-hand by active SKU and location. Follow nextOffset until null. Unrecorded stock is logical zero, not a count. No checkout availability.",
		},
		inventory_sku_show: {
			route: "inventory_sku_show", input: show,
			description: "Show one standalone SKU by numeric skuId, with physical counts by location. Not checkout availability.",
		},
		inventory_low_stock: {
			route: "inventory_low_stock", input: low,
			description: "Find physical on-hand <= threshold (decimal string, default 1 in each SKU's unit). Check recorded before treating logical zero as counted. Follow nextOffset until null.",
		},
		inventory_propose_adjustment: {
			route: "inventory_propose_adjustment", input: draft,
			description: "Draft a standalone correction with a nonzero signed decimal delta and reason. No writes. Send the exact proposal for independent human approval.",
		},
		inventory_apply_adjustment: {
			route: APPLY, input: apply, destructive: true,
			description: "Administrator only. Apply an unchanged proposal with signed human approval. Retry unknown outcomes with the same proposal and commandId.",
		},
	};
}

function bytes(base64: string) {
	const decoded = atob(base64);
	if (btoa(decoded) !== base64) throw new Error();
	return Uint8Array.from(decoded, c => c.charCodeAt(0));
}

// Explicit order, independent of JSON property order or client serialization.
function fields(p: Omit<Proposal, "commandId">) {
	return [p.storeId, p.datasetId, p.epoch, p.revision, p.seq, p.skuId, p.locationId,
		p.unit, p.recorded, p.delta, p.onHandBefore, p.onHandAfter, p.note];
}
function encode(values: unknown[]) { return new TextEncoder().encode(JSON.stringify(values)); }

// A content-bound UUIDv8 keeps the existing tracker command format. Replaying
// a different payload under an old identity fails even after a new approval.
async function commandId(p: Omit<Proposal, "commandId">) {
	const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", encode([APPLY, ...fields(p)])));
	hash[6] = (hash[6] & 15) | 128;
	hash[8] = (hash[8] & 63) | 128;
	const h = Array.from(hash.slice(0, 16), byte => byte.toString(16).padStart(2, "0")).join("");
	return `${p.datasetId}:${p.epoch}:${p.seq}:${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

async function authorize(ctx: PluginContext, actor: string, { proposal: p, approval }: Application) {
	try {
		const { issuedAt, expiresAt, signature } = approval;
		const raw = await ctx.settings.get<string>("mcpApprovalPublicKey");
		if (!raw || p.storeId !== new URL(ctx.site.url).origin) return DENIED;
		const key = await crypto.subtle.importKey("raw", bytes(raw), "Ed25519", false, ["verify"]);
		const message = encode(["dinkus-inventory/standalone/v1", APPLY, actor, issuedAt, expiresAt, p.commandId, ...fields(p)]);
		if (!await crypto.subtle.verify("Ed25519", key, bytes(signature), message)) return DENIED;
		const now = Date.now();
		if (issuedAt > now || issuedAt < 0 || expiresAt <= issuedAt || expiresAt - issuedAt > 300_000) return DENIED;
		return expiresAt <= now ? EXPIRED : null;
	} catch { return DENIED; }
}

type Query = { skuId?: number; locationId?: number; offset?: number; threshold?: string };
async function inspect(t: Tracker, r: Root, query: Query) {
	const { offset = 0, threshold } = query;
	check(!query.locationId || r.locations[query.locationId - 1], "invalid_stock_location");
	const items = [];
	let matches = 0;
	for (const sku of await t.catalog()) {
		if (sku.archived || (query.skuId && query.skuId !== sku.id)) continue;
		for (const [i, location] of r.locations.entries()) {
			if (query.locationId && query.locationId !== i + 1) continue;
			const value = r.onHand[i][sku.id - 1];
			const onHand = value ?? "0";
			if (threshold !== undefined && compareExactDecimal(onHand, threshold) > 0) continue;
			if (matches++ < offset) continue;
			if (items.length === PAGE) return { ok: true, items, nextOffset: offset + PAGE };
			items.push({ skuId: sku.id, sku: sku.code, displayName: sku.name, unit: sku.unit,
				locationId: i + 1, location, onHand, recorded: value != null });
		}
	}
	check(!query.skuId || matches, "invalid_sku");
	return { ok: true, items, nextOffset: null };
}

function adjustment({ skuId, locationId, delta, note }: z.infer<typeof draft>) {
	return { kind: "adjust", sku: skuId, location: locationId, quantity: delta, note };
}
async function propose(t: Tracker, r: Root, input: z.infer<typeof draft>) {
	check(!r.pendingMovement, "pending");
	const sku = (await t.catalog())[input.skuId - 1];
	check(sku && !sku.archived, "invalid_sku");
	check(r.locations[input.locationId - 1], "invalid_stock_location");
	const value = r.onHand[input.locationId - 1][input.skuId - 1];
	const change = effect(adjustment(input), value ?? "0");
	const p = { ...scope(r), revision: t.binding()!.revision, seq: r.factCount + 1, ...input,
		unit: sku.unit, recorded: value != null, onHandBefore: change.before, onHandAfter: change.after };
	return { ok: true, approved: false, proposal: { ...p, commandId: await commandId(p) } };
}

function receipt(f: Fact) {
	return { ok: true, commandId: f.commandId, receipt: { seq: f.seq, committedAt: f.at, before: f.before, after: f.after } };
}
async function commit(t: Tracker, r: Root, input: Application, actor: string, ctx: PluginContext) {
	const p = input.proposal;
	check(p.commandId === await commandId(p), "command_id_conflict");
	try {
		const prior = await t.replay(p, p.commandId, actor);
		if (prior) return receipt(prior);
		const value = r.onHand[p.locationId - 1]?.[p.skuId - 1];
		const m = adjustment(p);
		check(p.seq === r.factCount + 1 && p.recorded === (value != null) && p.onHandBefore === (value ?? "0") &&
			p.onHandAfter === effect(m, p.onHandBefore).after, "stale");
		return receipt(await t.approvedAdjustment(p, p.commandId, actor, m, p.unit, input.approval.expiresAt));
	} catch (err) {
		if (!(err instanceof TrackerError) || err.code !== "stale") throw err;
		// A concurrent retry can win either the publication or sealing CAS.
		// Observe its fact once; never retry the mutation on a newer root.
		const latest = await openTracker(ctx, "snapshot");
		const winner = await latest.replay(p, p.commandId, actor);
		check(winner, "stale");
		return receipt(winner);
	}
}

export function inventoryRoutes(): NonNullable<SandboxedPlugin["routes"]> {
	function route<T>(schema: z.ZodMiniType<T>, run: (t: Tracker, r: Root, input: T, actor: string, ctx: PluginContext) => Promise<unknown>,
		admin?: (ctx: PluginContext, actor: string, input: T) => Promise<typeof DENIED | null>) {
		const handler: RouteHandler = async ({ user, input }, ctx) => {
			if (typeof user?.id !== "string" || !user.id.trim() || user.id.length > 200 ||
				(user.role !== ADMIN && (admin || user.role !== EDITOR))) return DENIED;
			const parsed = schema.safeParse(input);
			if (!parsed.success) {
				if (admin) return DENIED;
				const field = parsed.error.issues[0]?.path[0];
				if (field === "delta") throw new Error(rejections.invalid_quantity);
				if (field === "note") throw new Error("Provide a trimmed, single-line reason of 1–100 characters.");
				throw new Error("Check the tool fields. Use positive IDs, a nonnegative offset and a nonnegative decimal threshold.");
			}
			if (admin) {
				const denied = await admin(ctx, user.id, parsed.data);
				if (denied) return denied;
			}
			let t: Tracker | undefined;
			try {
				t = await openTracker(ctx, admin ? "approved" : "snapshot");
				const r = t.root;
				if (!r || r.authorityMode !== "standalone") return { ok: false, status: r?.authorityMode ?? (t.fenced ? "fenced" : "not_started") };
				return await run(t, r, parsed.data, user.id, ctx);
			} catch (err) {
				if (err instanceof TrackerError) {
					if (err.code === "approval_expired") return EXPIRED;
					if (err.code === "fenced") return { ok: false, status: "fenced" };
					if (err.code === "stale") throw new Error(rejections.stale);
					if (["missing_fact", "corrupt_pending", "fact_conflict"].includes(err.code)) {
						throw new Error("Movement record inconsistent. Stop and ask an administrator to reconcile the movement log.");
					}
					if (!t?.publicationStarted) {
						const reason = err.reason ?? err.code;
						if (Object.hasOwn(rejections, reason)) throw new Error(rejections[reason]);
					}
				}
				return { ok: false, error: t?.publicationStarted
					? "Outcome unknown; retry the same proposal and commandId."
					: "Inventory unavailable. Ask an administrator to check the tracker and movement log." };
			}
		};
		return { permission: admin ? "plugins:manage" as const : "plugins:read" as const, methods: ["POST" as const], handler };
	}
	return {
		inventory_stock_list: route(list, inspect),
		inventory_sku_show: route(show, inspect),
		inventory_low_stock: route(low, (t, r, input) => inspect(t, r, { ...input, threshold: input.threshold ?? "1" })),
		inventory_propose_adjustment: route(draft, propose),
		[APPLY]: route(apply, commit, authorize),
	};
}
