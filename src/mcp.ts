import type { PluginContext, RouteHandler, SandboxedPlugin } from "emdash/plugin";
import { z as discovery } from "zod";
import { addExactDecimal, compareExactDecimal } from "../service/src/domain/exact-decimal.ts";
import { storeConnectSchema as z } from "../service/src/features/store-connect/index.ts";
import type { BalanceRecord } from "../service/src/domain/opening-balance.ts";
import type { InventorySkuIdentity, ManagedSkuUnit } from "../service/src/features/managed-sku/index.ts";
import type { StockAdjustmentPreviewV1 } from "../service/src/features/stock-adjustment/index.ts";

const APPLY = "inventory_apply_adjustment";
const DENIED = { ok: false, error: "Not authorized" };
const EXPIRED = { ok: false, error: "Approval expired; review and reapprove." };
const STALE = { ok: false, error: "Stock changed; review a new proposal.", code: "stale_version" };
const INVALID = { ok: false, error: "Invalid inventory request" };
const DECIMAL = /^-?\d+(?:\.\d+)?$/u;
const PAGE = 20;
const EDITOR = 40, ADMIN = 50; // EmDash 1.8.0 host role levels
const frozen = z.strictObject({
	fingerprint: z.string().check(z.length(44)),
	confirmation: z.string().check(z.minLength(1), z.maxLength(500)),
});

// Field order is also the v1 approval wire order. No user-controlled object
// serialization, actor, endpoint, service confirmation or arbitrary command.
function proposalFields<T>(text: T) {
	return {
		commandId: text, siteId: text, poolId: text, skuId: text, locationId: text,
		unit: text, version: text, delta: text, onHandBefore: text, onHandAfter: text,
		availableBefore: text, availableAfter: text, note: text,
	};
}

// EmDash's build probe extracts these schemas. The runtime backend uses the
// same lightweight boundary validator as Block Kit, including for direct POSTs.
export function inventoryTools() {
	const text = discovery.string().min(1).max(200);
	const page = { locationId: text.optional(), offset: discovery.int().nonnegative().optional() };
	const decimal = discovery.string().max(50).regex(DECIMAL);
	return {
		inventory_stock_list: {
			route: "inventory_stock_list", description: "List stock by Inventory SKU and active location. Follow nextOffset until null; uncounted is not confirmed zero.",
			input: discovery.strictObject(page),
		},
		inventory_sku_show: {
			route: "inventory_sku_show", description: "Show one permanent Inventory skuId by active location. Follow nextOffset until null.",
			input: discovery.strictObject({ ...page, skuId: text }),
		},
		inventory_low_stock: {
			route: "inventory_low_stock", description: "Find counted stock with available <= threshold (decimal string, default 5 in each SKU's own unit). Follow nextOffset even for empty pages; check uncounted separately.",
			input: discovery.strictObject({ ...page, threshold: decimal.optional() }),
		},
		inventory_propose_adjustment: {
			route: "inventory_propose_adjustment", description: "Draft a count correction using a nonzero signed decimal delta in the SKU's stock unit. No writes. Send the proposal for independent human review.",
			input: discovery.strictObject({ skuId: text, locationId: text, delta: decimal, note: text }),
		},
		inventory_apply_adjustment: {
			route: APPLY, destructive: true, description: "Administrator only. Apply an unchanged proposal with independent signed human approval. Retry unknown outcomes with the same proposal and commandId.",
			input: discovery.strictObject({
				proposal: discovery.strictObject(proposalFields(text)),
				approval: discovery.strictObject({ issuedAt: discovery.int(), expiresAt: discovery.int(), signature: text }),
			}),
		},
	};
}

const text = z.string().check(z.minLength(1), z.maxLength(200));
const decimal = z.string().check(z.minLength(1), z.maxLength(50));
const page = { locationId: z.optional(text), offset: z.optional(z.number().check(z.int(), z.nonnegative(), z.maximum(Number.MAX_SAFE_INTEGER))) };
const proposal = z.strictObject(proposalFields(text));
const applyInput = z.strictObject({
	proposal,
	approval: z.strictObject({ issuedAt: z.number().check(z.int()), expiresAt: z.number().check(z.int()), signature: text }),
});
const suggestInput = z.strictObject({ skuId: text, locationId: text, delta: decimal, note: text });
type Proposal = z.infer<typeof proposal>;

export interface InventoryClient {
	siteId: string;
	poolId(): Promise<string>;
	skus(): Promise<(InventorySkuIdentity & { unit: ManagedSkuUnit })[]>;
	locations(): Promise<{ locationId: string; name: string }[]>;
	balance(skuId: string, locationId: string): Promise<{ key: Key; balance: BalanceRecord | null }>;
	preview(p: Proposal): Promise<StockAdjustmentPreviewV1>;
	confirm(p: Proposal, confirmation: string): Promise<
		| { outcome: "committed"; receipt: { receiptId: string; committedAt: string } }
		| { outcome: "rejected"; code: string }
	>;
}
type Services = { ctx: PluginContext; client: InventoryClient };

function bytes(base64: string) {
	const decoded = atob(base64);
	if (btoa(decoded) !== base64) throw new Error();
	return Uint8Array.from(decoded, c => c.charCodeAt(0));
}

function fields(p: Proposal) {
	return Object.keys(proposal.shape).map(key => p[key as keyof Proposal]);
}

async function authorize(ctx: PluginContext, actor: string, input: z.infer<typeof applyInput>) {
	try {
		const { issuedAt, expiresAt, signature } = input.approval;
		const raw = await ctx.settings.get<string>("mcpApprovalPublicKey");
		if (!raw) return DENIED;
		const key = await crypto.subtle.importKey("raw", bytes(raw), "Ed25519", false, ["verify"]);
		const message = JSON.stringify(["dinkus-inventory/v1", APPLY, actor, issuedAt, expiresAt, ...fields(input.proposal)]);
		if (!await crypto.subtle.verify("Ed25519", key, bytes(signature), new TextEncoder().encode(message))) return DENIED;
		const now = Date.now();
		if (issuedAt > now || issuedAt < 0 || expiresAt <= issuedAt || expiresAt - issuedAt > 300_000) return DENIED;
		return expiresAt <= now ? EXPIRED : null;
	} catch { return DENIED; }
}

type Key = Pick<BalanceRecord, "poolId" | "skuId" | "locationId">;
function matches(a: Key, b: Key) {
	return a.poolId === b.poolId && a.locationId === b.locationId && a.skuId === b.skuId;
}

async function readBalance({ client }: Services, key: Key, unit: string) {
	const { key: returned, balance: b } = await client.balance(key.skuId, key.locationId);
	if (!matches(returned, key)) throw new Error();
	if (!b) return null;
	const quantities = [b.onHand, b.reserved, b.outgoingTransferCommitted, b.available, b.expected, b.inTransit];
	if (!matches(b, key) || !/^\d+$/u.test(b.version) || quantities.some(q => q.unit !== unit || !DECIMAL.test(q.value))) throw new Error();
	return {
		version: b.version, hasStockHistory: b.hasStockHistory, onHand: b.onHand.value,
		reserved: b.reserved.value, outgoingTransferCommitted: b.outgoingTransferCommitted.value,
		available: b.available.value, expected: b.expected.value, inTransit: b.inTransit.value,
	};
}

type Query = { skuId?: string; locationId?: string; offset?: number; threshold?: string };
async function inspect(services: Services, query: Query, draft?: z.infer<typeof suggestInput>) {
	const { client } = services;
	const { siteId } = client;
	const { offset = 0, threshold } = query;
	if (threshold !== undefined && !DECIMAL.test(threshold)) return INVALID;
	const poolId = await client.poolId();
	const skus = (await client.skus()).filter(sku => !query.skuId || sku.inventorySkuId === query.skuId);
	const locations = (await client.locations()).filter(loc => !query.locationId || loc.locationId === query.locationId);
	if ((query.skuId && skus.length !== 1) || (query.locationId && locations.length !== 1)) return INVALID;

	// Page the cross product BEFORE filtering. Four setup bridge calls plus
	// at most PAGE exact reads, even with no matches and thousands of SKUs.
	const total = skus.length * locations.length;
	const end = Math.min(offset + PAGE, total);
	const items = [], uncounted = [];
	for (let i = offset; i < end; i++) {
		const { inventorySkuId: skuId, sku, displayName, unit } = skus[Math.floor(i / locations.length)];
		const { locationId, name: location } = locations[i % locations.length];
		const key = { poolId, skuId, locationId };
		const balance = await readBalance(services, key, unit);
		const row = { skuId, sku, displayName, unit, locationId, location, balance };
		if (!balance?.hasStockHistory) {
			if (draft) return { ok: false, error: "Set initial stock before adjusting." };
			uncounted.push(row);
		} else if (draft) {
			const delta = addExactDecimal(draft.delta, "0");
			const p = proposal.parse({
				commandId: crypto.randomUUID(), siteId, ...key, unit, version: balance.version, delta,
				onHandBefore: balance.onHand, onHandAfter: addExactDecimal(balance.onHand, delta),
				availableBefore: balance.available, availableAfter: addExactDecimal(balance.available, delta), note: draft.note.trim(),
			});
			return { ok: true, approved: false, proposal: p, negativeAvailable: p.availableAfter.startsWith("-") };
		} else if (threshold === undefined || compareExactDecimal(balance.available, threshold) <= 0) items.push(row);
	}
	return { ok: true, items, uncounted, threshold, nextOffset: end < total ? end : null };
}

async function apply({ ctx, client }: Services, { proposal: p, approval }: z.infer<typeof applyInput>) {
	const { siteId } = client;
	if (p.siteId !== siteId || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u.test(p.commandId)) return DENIED;
	const { commandId, skuId, locationId, unit, version } = p;
	const key = `state:mcp-adjust:${commandId}`;
	// Freeze only a private confirmation + fingerprint. The ledger, never
	// plugin KV, owns the CAS, terminal result and immutable receipt.
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(fields(p))));
	const fingerprint = btoa(String.fromCharCode(...new Uint8Array(digest)));
	let record = await ctx.kv.get(key);
	if (!record) {
		const preview = await client.preview(p);
		const { context, effect, confirmation } = preview;
		const { balanceBefore: before, balanceAfter: after } = effect;
		if (context.siteId !== siteId || context.poolId !== p.poolId || context.locationId !== locationId ||
			effect.skuId !== skuId || effect.locationId !== locationId || effect.onHandDelta.value !== p.delta ||
			preview.reason.note !== p.note || preview.references.length || before.version !== version ||
			[effect.onHandDelta, before.onHand, before.available, after.onHand, after.available].some(q => q.unit !== unit) ||
			before.onHand.value !== p.onHandBefore || after.onHand.value !== p.onHandAfter ||
			before.available.value !== p.availableBefore || after.available.value !== p.availableAfter) {
			// A concurrent retry may have committed between our KV read and preview.
			record = await ctx.kv.get(key);
			if (!record) return { ...STALE, commandId };
		} else {
			const candidate = frozen.parse({ fingerprint, confirmation: confirmation.value });
			const cas = await ctx.kv.compareAndSet(key, null, candidate);
			record = cas.applied ? candidate : await ctx.kv.get(key);
		}
	}
	const saved = frozen.parse(record);
	if (saved.fingerprint !== fingerprint) return { ok: false, code: "command_id_conflict" };
	if (approval.expiresAt <= Date.now()) return EXPIRED;
	const result = await client.confirm(p, saved.confirmation);
	if (result.outcome === "rejected") {
		if (result.code === "stale_version") return { ...STALE, commandId };
		if (result.code === "confirmation_expired") return { ok: false, error: "Preview expired; propose and review again." };
		return { ok: false, commandId, code: result.code === "command_id_conflict" ? result.code : "rejected" };
	}
	return { ok: true, commandId, receipt: result.receipt };
}

export function inventoryRoutes(connect: (ctx: PluginContext) => Promise<InventoryClient | null>): NonNullable<SandboxedPlugin["routes"]> {
	function route<T>(schema: z.Schema<T>, run: (svc: Services, input: T) => Promise<unknown>,
		admin?: (ctx: PluginContext, actor: string, input: T) => Promise<typeof DENIED | null>) {
		const handler: RouteHandler = async ({ user, input }, ctx) => {
			if (typeof user?.id !== "string" || !user.id.trim() || user.id.length > 200 || (user.role !== ADMIN && (admin || user.role !== EDITOR))) return DENIED;
			const parsed = schema.safeParse(input);
			if (!parsed.success) return admin ? DENIED : INVALID;
			if (admin) {
				const denied = await admin(ctx, user.id, parsed.data);
				if (denied) return denied;
			}
			try {
				const client = await connect(ctx);
				if (!client) return { ok: false, error: "Reconnect Inventory." };
				return await run({ ctx, client }, parsed.data);
			} catch {
				return { ok: false, error: admin ? "Outcome unknown; retry the same proposal and commandId." : "Inventory unavailable." };
			}
		};
		return { permission: admin ? "plugins:manage" as const : "plugins:read" as const, methods: ["POST" as const], handler };
	}
	return {
		inventory_stock_list: route(z.strictObject(page), inspect),
		inventory_sku_show: route(z.strictObject({ ...page, skuId: text }), inspect),
		inventory_low_stock: route(z.strictObject({ ...page, threshold: z.optional(decimal) }), (svc, input) => inspect(svc, { ...input, threshold: input.threshold ?? "5" })),
		inventory_propose_adjustment: route(suggestInput, async (svc, input) => {
			if (!DECIMAL.test(input.delta) || !/[1-9]/u.test(input.delta) || !input.note.trim()) return INVALID;
			return inspect(svc, input, input);
		}),
		[APPLY]: route(applyInput, apply, authorize),
	};
}
