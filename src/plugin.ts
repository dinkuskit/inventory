import type { SandboxedPlugin } from "emdash/plugin";
import type { PluginContext } from "emdash";
import type { Block, BlockResponse } from "@emdash-cms/blocks/server";
import * as z from "zod/mini";
import { compareExactDecimal } from "../service/src/domain/exact-decimal.ts";
import { check, decimal, fresh, movement, openTracker, positive, skuSchema, TrackerError, units, type Binding, type Root,
	type Sku, type Tracker } from "./standalone/tracker.ts";
import { inventoryRoutes, inventoryTools } from "./mcp.ts";
import { exportPart, restorePart } from "./standalone/backup.ts";

const PAGE = 20;
const interaction = z.discriminatedUnion("type", [
	z.object({ type: z.literal("page_load") }),
	z.object({ type: z.literal("block_action"), action_id: z.string(), value: z.optional(z.string()) }),
	z.object({ type: z.literal("form_submit"), action_id: z.string(), block_id: z.string(), values: z.record(z.string(), z.string()) }),
]);
const cursor = z.object({
	b: z.nullable(z.object({ datasetId: z.uuid(), epoch: positive, revision: z.string() })),
	id: z.optional(positive), page: z.optional(positive), key: z.optional(z.string()), bundle: z.optional(z.uuid()),
	search: z.optional(z.string().check(z.maxLength(100))), low: z.optional(decimal), archived: z.optional(z.boolean()),
});
type Cursor = z.infer<typeof cursor>;
function page(...blocks: Block[]): BlockResponse {
	return { blocks: [{ type: "header", text: "Standalone Stock Tracker" },
		{ type: "context", text: "Automated checkout stock enforcement requires Checkout-Managed Inventory in the Store Worker." }, ...blocks] };
}
function info(text: string): Block { return { type: "section", text }; }
function button(action_id: string, label: string, state?: Cursor) {
	return { type: "button" as const, action_id, label, value: JSON.stringify(state ?? { b: null }) };
}
function actions(...elements: ReturnType<typeof button>[]): Block { return { type: "actions", elements }; }
function text(action_id: string, label: string, initial_value = "", multiline = false) {
	return { type: "text_input" as const, action_id, label, initial_value, multiline };
}
function select(action_id: string, label: string, options: { label: string; value: string }[], initial_value = options[0].value) {
	return { type: "select" as const, action_id, label, options, initial_value };
}
function form(action_id: string, label: string, state: Cursor, ...fields: ReturnType<typeof text | typeof select>[]): Block {
	return { type: "form", block_id: JSON.stringify({ ...state, action_id }), submit: { action_id, label }, fields };
}
function receipt(b: Binding | null) { return form("delegate", "Import Host delegation receipt", { b }, text("json", "Receipt JSON • permanently read-only", "", true)); }
function restore(b: Binding | null, part = 1) {
	return form("restore", "Validate and restore backup", { b, page: part }, text("json", `Backup JSON • part ${part}`, "", true));
}
const home = () => actions(button("home", "Back to Inventory"));
function pager(action: string, state: Cursor, count: number): Block[] {
	const n = state.page ?? 1;
	const buttons = [];
	if (n > 1) buttons.push(button(action, "Previous", { ...state, page: n - 1 }));
	if (n * PAGE < count) buttons.push(button(action, "Next", { ...state, page: n + 1 }));
	return buttons.length ? [actions(...buttons)] : [];
}
function stock(r: Root, s: Sku) {
	return `${s.code} · ${s.name} — ` + r.locations.map((name, i) => `${name}: ${r.onHand[i][s.id - 1] ?? "0"} ${s.unit}`).join(" · ");
}
function list(r: Root, catalog: Sku[], state: Cursor): BlockResponse {
	const { b, low, search = "", archived = false, page: n = 1 } = state;
	const rows = catalog.filter(s => s.archived === archived && `${s.code} ${s.name}`.toLowerCase().includes(search.toLowerCase()) &&
		(!low || r.onHand.some(line => compareExactDecimal(line[s.id - 1] ?? "0", low) <= 0)));
	const blocks: Block[] = [actions(button("new", "Add SKU", { b }), button("locations", "Locations", { b }),
		button("log", "Movement log", { b }), button("backup", "Backup & handoff", { b })),
		form("filter", "Filter stock", { b }, text("search", "SKU or name", search), text("low", "At or below at any location (optional)", low)),
		actions(button("list", "All stock", { b }), button("list", "Low stock (≤ 1)", { b, low: "1" }), button("list", "Archived", { b, archived: true })),
		info(`${archived ? "Archived" : low ? `Low stock ≤ ${low}` : "Stock"} • ${rows.length} SKUs • Page ${n}`)];
	for (const s of rows.slice((n - 1) * PAGE, n * PAGE)) {
		blocks.push(info(stock(r, s)));
		if (!archived) blocks.push(actions(button("item", `Count or edit ${s.code}`, { b, id: s.id })));
	}
	return page(...blocks, ...pager("list", state, rows.length));
}
function choice(field: string, label: string, options: { label: string; value: string }[], draft?: Record<string, string>) {
	const value = draft?.[field];
	// Never silently substitute the first option for a refused selection.
	if (draft && !options.some(o => o.value === value)) options.unshift({ label: `Choose ${label}`, value: value || "unset" });
	return select(field, label, options, value || options[0].value);
}
function stockForm(r: Root, state: Cursor, unit?: string, draft?: Record<string, string>) {
	return form("preview", "Preview stock change", state,
		choice("location", "Location", r.locations.map((label, i) => ({ label, value: String(i + 1) })), draft),
		choice("kind", "Operation", [{ label: "Opening balance / exact count", value: "count" },
			{ label: "Adjust by signed delta", value: "adjust" }, { label: "Receive stock", value: "receive" }], draft),
		text("quantity", unit ? `Quantity (${unit})` : "Quantity", draft?.quantity),
		text("note", "Reason or receiving reference (required)", draft?.note));
}
function skuCreateForm(b: Binding, draft?: Record<string, string>) {
	return form("create", "Create SKU", { b }, text("code", "SKU", draft?.code ?? ""), text("name", "Name", draft?.name ?? ""),
		choice("unit", "Stock unit (permanent)", units.map(value => ({ label: value, value })), draft));
}
function item(r: Root, s: Sku, b: Binding, renameDraft?: Record<string, string>, renameError?: string) {
	const state = { b, id: s.id };
	return page(...(renameError ? [{ type: "banner" as const, variant: "alert" as const, title: "Check SKU details", description: renameError }] : []),
		info(stock(r, s)), stockForm(r, state, s.unit),
		form("rename", "Save SKU", state, text("code", "SKU", renameDraft ? renameDraft.code ?? "" : s.code),
			text("name", "Name", renameDraft ? renameDraft.name ?? "" : s.name)),
		actions(button("archive", "Archive empty SKU", state)), home());
}
async function submitSku(t: Tracker, r: Root, b: Binding, existing: Sku | null, v: Record<string, string>): Promise<BlockResponse | null> {
	const refuse = (description: string) => existing
		? item(r, existing, b, v, description)
		: page({ type: "banner", variant: "alert", title: "Check SKU details", description }, skuCreateForm(b, v), home());
	const code = v.code?.trim() ?? "";
	if (!code) return refuse("Enter a SKU code.");
	if (!skuSchema.shape.code.safeParse(code).success) return refuse("Enter a single-line SKU code of at most 100 characters without control characters.");
	const name = v.name?.trim() ?? "";
	if (!name) return refuse("Enter a SKU name.");
	if (!skuSchema.shape.name.safeParse(name).success) return refuse("Enter a single-line SKU name of at most 100 characters without control characters.");
	if (!existing && !skuSchema.shape.unit.safeParse(v.unit).success) return refuse("Choose a stock unit.");
	try {
		await t.saveSku(b, existing ? { ...existing, code, name } : { id: r.skuRefs.length + 1, name, code, unit: v.unit, archived: false });
		return null;
	} catch (err) {
		if (err instanceof TrackerError && err.code === "duplicate_sku") return refuse("That SKU is already registered. Enter a different SKU code.");
		throw err;
	}
}
const previewErrors: Record<string, string> = {
	invalid_sku: "This SKU is unavailable. Return to Inventory and select an active SKU.",
	invalid_stock_location: "Choose a location for this stock movement.",
	zero_adjustment: "Adjustment cannot be zero.",
	nonpositive_receipt: "Enter a quantity greater than zero to receive stock.",
	negative_count: "Enter a count of zero or more.",
	negative_stock: "Reduce the adjustment. Stock cannot go below zero.",
	stock_overflow: "Reduce the quantity. The resulting stock cannot exceed 18 whole digits.",
};
async function preview(t: Tracker, r: Root, b: Binding, id: number, v: Record<string, string>, actor: string) {
	const refuse = async (description: string) => {
		const s = (await t.catalog())[id - 1];
		return page({ type: "banner", variant: "alert", title: "Check stock change", description },
			...(s ? [info(stock(r, s))] : []), stockForm(r, { b, id: id || undefined }, s?.unit, v), home());
	};
	const location = r.locations.findIndex((_, i) => String(i + 1) === v.location) + 1;
	if (!id || id > r.skuRefs.length) return refuse(previewErrors.invalid_sku);
	if (!location) return refuse(previewErrors.invalid_stock_location);
	if (!movement.shape.kind.safeParse(v.kind).success) return refuse("Choose a stock operation.");
	const note = v.note?.trim();
	if (!note) return refuse("Enter a reason for this stock movement.");
	if (!movement.shape.note.safeParse(note).success) return refuse("Enter a single-line reason of at most 100 characters without control characters.");
	const quantity = v.quantity?.trim();
	if (!movement.shape.quantity.safeParse(quantity).success) return refuse("Enter a decimal quantity in the SKU's unit, without a unit suffix (up to 18 whole and 9 fractional digits).");
	try {
		const { key, sku, change: m } = await t.preview(b, { sku: id, location, kind: v.kind, quantity, note }, actor);
		return page(info(`${sku.code} at ${r.locations[m.location - 1]} · ${m.kind} ${m.quantity} ${sku.unit} · ${m.before} → ${m.after} · ${m.note}`),
			actions(button("confirm", "Confirm stock change", { b, key })), home());
	} catch (err) {
		if (err instanceof TrackerError && previewErrors[err.code]) return refuse(previewErrors[err.code]);
		throw err;
	}
}
async function history(t: Tracker, r: Root, state: Cursor) {
	const n = state.page ?? 1;
	const last = r.factCount - (n - 1) * PAGE;
	check(last >= 0);
	const facts = await t.history(Math.max(1, last - PAGE + 1), Math.min(PAGE, last));
	const skus = await t.catalog();
	return page(info(`Movement log • ${r.factCount} entries • Page ${n}`), ...facts.reverse().map(f => {
		const s = skus[f.sku - 1];
		return info(`#${f.seq} · ${f.at} · ${s.code} at ${r.locations[f.location - 1]} · ${f.kind} ${f.quantity} ${s.unit} · ${f.before} → ${f.after} · ${f.note} · ${f.actor}`);
	}), ...pager("log", state, r.factCount), home());
}
async function download(t: Tracker, b: Binding, part = 1, bundle?: string) {
	const data = await exportPart(t, b, part, bundle);
	return page(info(`${data.kind === "backup" ? "Backup" : "Frozen handoff"} • Copy JSON part ${part} of ${data.parts}. Keep every part together in order.`),
		{ type: "code", language: "jsonc", code: JSON.stringify(data) },
		...(part < data.parts ? [actions(button("export", "Next part", { b, page: part + 1, bundle: data.bundleId }))] : []), home());
}
function status(t: Tracker): BlockResponse {
	const r = t.root;
	const b = t.binding();
	if (!r) return page(info(t.fenced ? "Delegation recorded. Recover read-only access with the matching Host receipt." :
		"New or reinstalled? Starting creates a separate dataset. If already delegated, import the Host receipt instead. Only restore a backup if this store has never delegated stock."),
		...(t.fenced ? [] : [actions(button("start", "Start standalone inventory")), restore(null)]), receipt(null));
	if (r.authorityMode === "frozen") return page(info("Frozen • Local editing is permanently disabled. Export to the Store Worker, then import its receipt."),
		actions(button("export", "Export frozen handoff JSON", { b })), receipt(b));
	const ack = r.receipt;
	check(ack && r.authorityMode === "delegated");
	// Block Kit requires an absolute navigation URL. Only the host supplies its origin.
	return page(info(`Read-only • Delegated ${ack.delegatedAt} • Active generation ${ack.generation}`),
		{ type: "actions", elements: [{ type: "link", label: "Open Store Worker live workbench", target: { kind: "external", url: t.storeId + ack.workbench } }] });
}
async function handle(ctx: PluginContext, actor: string, input: unknown): Promise<BlockResponse> {
	const action = interaction.parse(input);
	const t = await openTracker(ctx);
	const a = action.type === "page_load" ? "home" : action.action_id;
	const v = action.type === "form_submit" ? action.values : {};
	const raw = action.type === "form_submit" ? action.block_id : action.type === "block_action" ? action.value : undefined;
	const state = a === "home" ? { b: t.binding() } as Cursor : cursor.parse(JSON.parse(raw ?? "{}"));
	if (t.root?.authorityMode === "delegated") return status(t);
	if (action.type === "form_submit") check(JSON.parse(action.block_id).action_id === a);
	if (a === "confirm") {
		check(state.b && state.key);
		const fact = await t.confirm(state.b, state.key, actor);
		const result = list(t.root!, await t.catalog(), { b: t.binding() });
		result.blocks.splice(2, 0, info(`Recorded movement #${fact.seq} · ${fact.before} → ${fact.after} · ${fact.note}`));
		return result;
	}
	if (a === "delegate") {
		await t.delegate(state.b, JSON.parse(v.json));
		return status(t);
	}
	if (a === "restore") {
		const next = await restorePart(ctx, t, state.b, JSON.parse(v.json));
		if (next) return page(info("Part validated. No live inventory has changed yet."), restore(state.b, next), home());
	} else if (a === "start") {
		check(state.b === null && !t.root);
		await t.install(null, fresh(t.storeId));
	} else if (a !== "home") t.match(state.b);
	const r = t.root;
	const b = t.binding();
	if (a === "export" && b) return download(t, b, state.page, state.bundle);
	if (!r || !b || r.authorityMode !== "standalone") return status(t);
	const id = state.id ?? 0;
	switch (a) {
		case "new": return page(skuCreateForm(b), home());
		case "create": {
			const refused = await submitSku(t, r, b, null, v);
			if (refused) return refused;
			break;
		}
		case "item": case "rename": case "archive": {
			const sku = (await t.catalog())[id - 1];
			check(sku && !sku.archived);
			if (a === "item") return item(r, sku, b);
			if (a === "rename") {
				const refused = await submitSku(t, r, b, sku, v);
				if (refused) return refused;
				break;
			}
			await t.saveSku(b, { ...sku, archived: true });
			break;
		}
		case "locations": return page(...r.locations.map((name, i) => form("location", "Rename location", { b, id: i + 1 }, text("name", `Location ${i + 1}`, name))),
			...(r.locations.length < 3 ? [form("location", "Add location", { b, id: r.locations.length + 1 }, text("name", "New location"))] : []), home());
		case "location": await t.location(b, id, v.name.trim()); break;
		case "preview": return preview(t, r, b, id, v, actor);
		case "filter": return list(r, await t.catalog(), cursor.parse({ b, search: v.search?.trim(), low: v.low?.trim() || undefined }));
		case "log": return history(t, r, state);
		case "backup": return page(info("Site exports omit plugin storage. Keep a separate JSON backup. Restore never overwrites newer changes."),
			actions(button("export", "Export JSON backup", { b })), restore(b),
			info("Preparing a handoff freezes this dataset permanently. Only proceed when the Store Worker is ready."),
			actions(button("freeze", "Prepare handoff to Store Worker Inventory", { b })), home());
		case "freeze": await t.freeze(b); return download(t, t.binding()!);
		case "list": return list(r, await t.catalog(), state);
		case "home": case "start": case "restore": break;
		default: throw new TrackerError("invalid_input");
	}
	return list(t.root!, await t.catalog(), { b: t.binding() });
}
const messages: Record<string, string> = {
	capacity: "Standalone capacity reached (4,000 SKUs or 256 KiB). Prepare a handoff before adding more stock.",
	stale: "Inventory changed. Check the movement log and reload before continuing.",
	fenced: "Delegation recorded. Standalone writes and backup restores are disabled.",
	invalid_preview: "Preview expired or belongs to another administrator. Preview again.",
	invalid_location: "Use up to three distinct location names.", duplicate_sku: "That SKU is already registered.",
	stock_remaining: "Count remaining stock before archiving. All locations must be zero.",
	invalid_quantity: "Use an exact decimal. Receiving must be positive and stock cannot go below zero.",
	invalid_backup: "Backup validation failed. Check the file, store and part order.",
};
// EmDash's build probe accepts Zod Mini schemas and emits their JSON Schema.
const mcp = { tools: inventoryTools() } as unknown as SandboxedPlugin["mcp"];
const plugin: SandboxedPlugin = { mcp, routes: { ...inventoryRoutes(), admin: {
	permission: "plugins:manage",
	handler: async ({ input, user }, ctx) => {
		if (!user?.id) return page(info("A signed-in site administrator is required."));
		try { return await handle(ctx, user.id, input); }
		catch (err) {
			const code = err instanceof TrackerError ? err.code : err instanceof SyntaxError || err instanceof z.core.$ZodError ? "invalid_input" : "unknown_outcome";
			return page({ type: "banner", variant: "alert", title: `Inventory • ${code}`,
				description: messages[code] ?? (code === "unknown_outcome" ? "Reload and check the movement log before retrying." : "Check your input and reload Inventory.") }, home());
		}
	},
} } };
export default plugin;
