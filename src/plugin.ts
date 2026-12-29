import { MANAGED_SKU_UNITS } from "../service/src/features/managed-sku/index.ts";
import {
	CHECKOUT_HOLD_CAPABILITIES_SCHEMA,
	CHECKOUT_HOLD_NOT_HELD_RECEIPT_SCHEMA,
	CHECKOUT_HOLD_PROTOCOL_VERSION,
	CHECKOUT_HOLD_RECEIPT_SCHEMA,
	CHECKOUT_HOLD_REF_FORMAT,
	CHECKOUT_HOLD_REF_VERSION,
	InvalidCheckoutHoldRequestError,
	negotiateCheckoutHoldCapabilities,
	normalizeConsumeCheckoutHoldInput,
	normalizePinCheckoutHoldInput,
	normalizeReleaseCheckoutHoldInput,
	type NormalizedCheckoutHoldInput,
} from "../service/src/features/checkout-inventory/index.ts";
import type { SandboxedPlugin } from "emdash/plugin";
import { pluginResponse } from "emdash/plugin";
import type { PluginContext } from "emdash";
import type { Block, BlockResponse } from "@emdash-cms/blocks/server";
import {
	STORE_CONNECT_CALLBACK_PATH,
	STORE_CONNECT_CLIENT_ID,
	STORE_CONNECT_PROTOCOL_VERSION,
	STORE_CONNECT_SERVICE,
	STORE_CONNECT_TOKEN_TTL_SECONDS,
	StoreConnectError,
	approvedCallbackUri,
	assertStartResponseBounds,
	assertVerificationUri,
	canonicalizeSiteOrigin,
	createPkcePair,
	createProofReceipt,
	interpretStoredConnectionSession,
	proofReceiptSchema,
	publicProofFor,
	requireBoundAdministrator,
	requireOriginatingAdministrator,
	resumeActiveChallenge,
	startRequestSchema,
	startResponseSchema,
	storeConnectSchema as z,
	tokenFailureSchema,
	tokenPendingSchema,
	tokenSuccessSchema,
	type StoreConnectSession,
} from "../service/src/features/store-connect/index.ts";
const LOC_MOVE_KEY = "state:location-move-intent";
const ADJ_KEY = "state:stock-adjustment-intent";
const OPEN_KEY = "state:opening-balance-intent";
const SKU_REG_KEY = "state:sku-registration-intent";
const CONN_INTENT_KEY = "state:connection-intent";
const CMD_SCHEMA = "dinkuskit.inventory.command/v1";
const APP_JSON = "application/json";


// Keep both origins in sync with the manifest's allowedHosts.
const SERVICE = "https://inventory.dinkuskit.com";
const WEBSITE = "https://dinkuskit.com";
type Session = StoreConnectSession;

class InventoryApiError extends Error {
	readonly code: string;
	readonly status: number;
	constructor(code: string, status: number) {
		super("Inventory request rejected");
		this.code = code;
		this.status = status;
	}
}

function isStockPreviewInputError(error: unknown): boolean {
	return error instanceof InventoryApiError && error.status === 400 &&
		(error.code === "invalid_request" || error.code === "invalid_command");
}

function buildPluginSchemas() {
	const id = z.lazy(() => z.string().check(z.minLength(1), z.maxLength(200)));
	const unit = z.enum(MANAGED_SKU_UNITS);
	const qty = z.lazy(() => z.object({ value: z.string(), unit }));
	const locationsSchema = z.lazy(() => z.object({ locations: z.array(z.object({ name: z.string(), locationId: id })) }));
	const receiptSchema = z.lazy(() => z.object({ receiptId: z.string(), committedAt: z.string() }));

	const intentSchema = z.lazy(() => z.discriminatedUnion("type", [
		z.strictObject({ type: z.literal("create"), requestId: id, locationName: z.string().check(z.trim(), z.minLength(1), z.maxLength(200)) }),
		z.strictObject({ type: z.literal("reconnect"), requestId: id, operationId: id }),
	]));
	const operationSchema = z.lazy(() => z.object({ operationId: id, poolId: id, locationName: z.string(), locationId: z.nullable(z.string()), status: z.enum(["pending", "ready", "failed"]), failureCode: z.nullable(z.string()) }));
	const statusSchema = z.lazy(() => z.discriminatedUnion("status", [z.object({ status: z.literal("unconnected") }), z.object({ status: z.enum(["pending", "ready", "failed"]), operation: operationSchema })]));
	const managedSkuIdentitySchema = z.lazy(() => z.strictObject({ inventorySkuId: id, sku: z.string(), displayName: z.string() }));
	const managedSkuSchema = z.lazy(() => z.extend(managedSkuIdentitySchema, { unit }));
	const managedSkuListSchema = z.lazy(() => z.strictObject({ skus: z.array(managedSkuSchema) }));

	const previewEffectBalanceSchema = z.lazy(() => z.object({ onHand: qty, reserved: qty, available: qty, version: z.string() }));
	const adjustmentWarningSchema = z.lazy(() => z.object({ code: z.literal("negative_available"), reserved: qty, oversoldBy: qty, message: z.string() }));

	const adjustmentPreviewSchema = z.lazy(() => z.strictObject({
		schema: z.literal("dinkuskit.inventory.stock-adjustment-preview/v1"),
		type: z.literal("stock.adjust"),
		context: z.strictObject({
			siteId: z.string(),
			poolId: z.string(),
			locationId: z.string(),
		}),
		effect: z.strictObject({
			skuId: z.string(),
			locationId: z.string(),
			onHandDelta: qty,
			reservedDelta: qty,
			balanceBefore: previewEffectBalanceSchema,
			balanceAfter: previewEffectBalanceSchema,
		}),
		reason: z.strictObject({ note: z.string() }),
		references: z._default(z.array(z.strictObject({ kind: z.string(), id: z.string() })), []),
		warnings: z._default(z.array(adjustmentWarningSchema), []),
		confirmation: z.strictObject({
			value: z.string(),
			expiresAt: z.string(),
		}),
	}));

	const stockCommandSchema = z.lazy(() => z.strictObject({
		schema: z.literal(CMD_SCHEMA),
		commandId: z.string(),
		type: z.literal("stock.adjust"),
		context: z.strictObject({
			siteId: z.string(),
			poolId: z.string(),
			locationId: z.string(),
		}),
		payload: z.object({
			skuId: z.string(),
			delta: z.strictObject(qty.shape),
		}),
		reason: z.strictObject({ note: z.string() }),
		references: z._default(z.array(z.strictObject({ kind: z.string(), id: z.string() })), []),
		expectedVersions: z.array(z.strictObject({
			skuId: z.string(),
			locationId: z.string(),
			version: z.string(),
		})).check(z.minLength(1)),
	}));

	const adjustmentIntentSchema = z.lazy(() => z.discriminatedUnion("status", [
		z.strictObject({
			status: z.literal("preview"),
			initiatingAdminId: id,
			preview: adjustmentPreviewSchema,
			command: stockCommandSchema,
			expiresAt: z.number(),
		}),
		z.strictObject({
			status: z.literal("pending"),
			initiatingAdminId: id,
			preview: adjustmentPreviewSchema,
			command: stockCommandSchema,
			expiresAt: z.number(),
		}),
		z.strictObject({
			status: z.literal("committed"),
			initiatingAdminId: id,
			commandId: z.string(),
			receipt: z.object({
				receiptId: z.string(),
				committedAt: z.string(),
			}),
		}),
		z.strictObject({
			status: z.literal("rejected"),
			initiatingAdminId: id,
			commandId: z.string(),
			code: z.string(),
			message: z.optional(z.string()),
		}),
	]));

	const openingEffectBalanceSchema = z.lazy(() => z.strictObject({
		...previewEffectBalanceSchema.shape,
		outgoingTransferCommitted: qty,
		expected: qty,
		inTransit: qty,
	}));
	const openingPreviewSchema = z.lazy(() => z.extend(z.omit(adjustmentPreviewSchema, { warnings: true }), {
		schema: z.literal("dinkuskit.inventory.opening-balance-preview/v1"),
		type: z.literal("stock.opening_balance"),
		effect: z.extend(adjustmentPreviewSchema.shape.effect, { balanceBefore: openingEffectBalanceSchema, balanceAfter: openingEffectBalanceSchema }),
		reason: z.strictObject({ code: z.string(), note: z.string() }),
		warning: z.string(),
	}));
	const balanceSchema = z.lazy(() => z.object({ ...openingEffectBalanceSchema.shape, hasStockHistory: z.boolean() }));
	const stockReadSchema = z.lazy(() => z.object({ ok: z.literal(true), balance: z.object({ outcome: z.literal("found"), balance: balanceSchema }) }));
	const openingEligibilitySchema = z.lazy(() => z.object({
		sku: z.object({ inventorySkuId: id, unit }),
		schema: z.literal("dinkuskit.inventory.opening-balance-eligibility-read-result/v1"),
		key: z.object({ poolId: z.string(), skuId: z.string(), locationId: z.string() }),
		eligibility: z.enum(["eligible", "history_exists"]),
		location: z.object({ locationId: z.string(), status: z.literal("active") }),
		balance: z.nullable(balanceSchema),
		hasStockHistory: z.boolean(),
	}));
	const openingCommandSchema = z.lazy(() => z.extend(stockCommandSchema, {
		type: z.literal("stock.opening_balance"),
		payload: z.strictObject({ skuId: z.string(), quantity: z.strictObject(qty.shape) }),
		reason: openingPreviewSchema.shape.reason,
		expectedVersions: stockCommandSchema.shape.expectedVersions.check(z.length(1)),
	}));
	const openingProgressSchema = z.lazy(() => z.strictObject({ initiatingAdminId: id, preview: openingPreviewSchema, command: openingCommandSchema, expiresAt: z.number() }));
	const openingIntentSchema = z.lazy(() => z.discriminatedUnion("status", [
		z.extend(openingProgressSchema, { status: z.literal("preview") }),
		z.extend(openingProgressSchema, { status: z.literal("pending") }),
		adjustmentIntentSchema.def.options[2],
		adjustmentIntentSchema.def.options[3],
	]));

	// Match the hosted /v1/skus/register text bounds before storing a command.
	const registrationField = z.lazy(() => z.string().check(z.trim(), z.minLength(1), z.maxLength(200)));
	const registrationFields = z.lazy(() => z.object({ sku: registrationField, displayNameIfNew: registrationField }));
	const registrationBaseSchema = z.lazy(() => z.object({ initiatingAdminId: id, commandId: id }));
	const registrationResultBaseSchema = z.lazy(() => z.object({ schema: z.optional(z.literal("dinkuskit.inventory.command-result/v1")), commandId: id }));
	const registrationResultSchema = z.lazy(() => z.discriminatedUnion("outcome", [
		z.extend(registrationResultBaseSchema, { outcome: z.enum(["registered", "existing"]), inventorySku: managedSkuIdentitySchema }),
		z.extend(registrationResultBaseSchema, { outcome: z.literal("rejected"), code: z.string(), message: z.optional(z.string()) }),
	]));
	const registrationIntentSchema = z.lazy(() => z.discriminatedUnion("status", [
		// A form from an older build may have omitted an untouched input. Read it for recovery only.
		z.strictObject({ ...registrationBaseSchema.shape, status: z.literal("pending"), sku: z.optional(z.string()), displayNameIfNew: z.optional(z.string()), unit: z.optional(unit) }),
		z.strictObject({ ...registrationBaseSchema.shape, status: z.literal("committed"), inventorySku: managedSkuIdentitySchema }),
		z.strictObject({ ...registrationBaseSchema.shape, status: z.literal("rejected"), code: z.string(), message: z.optional(z.string()) }),
	]));

	const canonicalStockAdjustmentResultSchema = z.lazy(() => z.discriminatedUnion("outcome", [
		z.object({
			schema: z.optional(z.literal("dinkuskit.inventory.command-result/v1")),
			outcome: z.literal("committed"),
			commandId: z.string(),
			receipt: receiptSchema,
		}),
		z.object({
			schema: z.optional(z.literal("dinkuskit.inventory.command-result/v1")),
			outcome: z.literal("rejected"),
			commandId: z.string(),
			code: z.string(),
			message: z.optional(z.string()),
		}),
	]));

	const moveDraftSchema = z.lazy(() => z.object({
		originLocationId: id,
		destinationLocationId: id,
		skuId: id,
		quantity: qty,
	}));
	const moveDataSchema = z.lazy(() => z.extend(moveDraftSchema, {
		initiatingAdminId: id,
		commandId: id,
		originLocationName: z.string(),
		destinationLocationName: z.string(),
		skuDisplayName: z.string(),
		expiresAt: z.number(),
		planningDate: z.optional(z.iso.date()),
		transferId: z.optional(z.string()),
		transferVersion: z.optional(z.string()),
	}));
	const locationMoveIntentSchema = z.lazy(() => z.discriminatedUnion("status", [
		z.extend(moveDataSchema, { status: z.literal("preview") }),
		z.extend(moveDataSchema, { status: z.literal("pending") }),
		z.extend(moveDataSchema, { status: z.literal("committed"), receipt: receiptSchema }),
		z.extend(adjustmentIntentSchema.def.options[3], { draft: z.optional(moveDraftSchema) }),
	]));

	const interactionSchema = z.lazy(() => z.union([
		z.object({ type: z.literal("page_load"), page: z.literal("/inventory") }),
		z.object({ type: z.literal("block_action"), action_id: z.string(), block_id: z.optional(z.string()), value: z.optional(z.unknown()) }),
		z.object({ type: z.literal("form_submit"), action_id: z.string(), block_id: z.optional(z.string()), values: z.catchall(z.object({}), z.string()) }),
	]));
	const errorBodySchema = z.lazy(() => z.object({ error: z.string(), message: z.optional(z.string()) }));
	const operationsListSchema = z.lazy(() => z.object({ operations: z.array(operationSchema) }));
	const connectionIdQuerySchema = z.lazy(() => z.object({ connection_id: registrationField }));

	return {
		id,
		locationsSchema,
		intentSchema,
		statusSchema,
		managedSkuSchema,
		managedSkuListSchema,
		adjustmentPreviewSchema,
		stockCommandSchema,
		adjustmentIntentSchema,
		openingPreviewSchema,
		openingEligibilitySchema,
		stockReadSchema,
		unit,
		openingCommandSchema,
		openingIntentSchema,
		registrationField,
		registrationFields,
		registrationResultSchema,
		registrationIntentSchema,
		canonicalStockAdjustmentResultSchema,
		moveDraftSchema,
		locationMoveIntentSchema,
		interactionSchema,
		errorBodySchema,
		operationsListSchema,
		connectionIdQuerySchema,
	};
}

type PluginSchemas = ReturnType<typeof buildPluginSchemas>;
let cachedPluginSchemas: PluginSchemas | undefined;
function schemas(): PluginSchemas {
	return (cachedPluginSchemas ??= buildPluginSchemas());
}

type AdjustmentPreview = z.infer<PluginSchemas["adjustmentPreviewSchema"]>;
type StockCommand = z.infer<PluginSchemas["stockCommandSchema"]>;
type AdjustmentIntent = z.infer<PluginSchemas["adjustmentIntentSchema"]>;
type OpeningPreview = z.infer<PluginSchemas["openingPreviewSchema"]>;
type OpeningCommand = z.infer<PluginSchemas["openingCommandSchema"]>;
type OpeningIntent = z.infer<PluginSchemas["openingIntentSchema"]>;
type RegistrationIntent = z.infer<PluginSchemas["registrationIntentSchema"]>;
type LocationMoveIntent = z.infer<PluginSchemas["locationMoveIntentSchema"]>;

function isConfirmationFailureCode(code: string): boolean {
	return code === "confirmation_expired" ||
		code === "confirmation_mismatch" ||
		code === "confirmation_already_used" ||
		code === "confirmation_not_found";
}

function btn(action_id: string, label: string, value?: unknown) { return { type: "button" as const, action_id, label, value: value !== undefined ? value : undefined }; }
function button(action_id: string, label: string, value?: unknown): Block { return { type: "actions", elements: [btn(action_id, label, value)] }; }
function twoButtons(a1: string, l1: string, v1: unknown, a2: string, l2: string, v2: unknown): Block { return { type: "actions", elements: [btn(a1, l1, v1), btn(a2, l2, v2)] }; }
function terminalPage(title: string, desc: string, clearAction: string, cmdId: string, isAlert?: boolean) {
	return page([
		{ type: "banner", ...(isAlert ? { variant: "alert" } : {}), title, description: desc },
		twoButtons(clearAction, "Back to Inventory", cmdId, "refresh", "Refresh Inventory", undefined),
	]);
}
function selectField(action_id: string, label: string, options: SelectOption[], initial_value?: string) { return { type: "select" as const, action_id, label, options, initial_value }; }
function textField(action_id: string, label: string) { return { type: "text_input" as const, action_id, label }; }
function registrationForm(sku?: string, displayName?: string, unit = "each"): Block {
	return {
		type: "form", block_id: "register-sku",
		fields: [
			{ ...textField("sku", "Visible Commerce SKU"), initial_value: sku },
			{ ...textField("display_name", "Display name"), initial_value: displayName },
			selectField("unit", "Stock unit", MANAGED_SKU_UNITS.map(value => ({ value, label: value === "each" ? "Unit" : value })), unit),
		],
		submit: { label: "Register SKU for Inventory", action_id: "register_sku" },
	};
}

type SelectOption = { label: string; value: string };
type ManagedSku = z.infer<PluginSchemas["managedSkuSchema"]>;
// EmDash rejects a page above 2,000 response nodes, and each option costs three.
const SKU_OPTION_LIMIT = 100;
function skuOption(sku: ManagedSku): SelectOption { return { label: `${sku.displayName} (${sku.sku})`, value: sku.inventorySkuId }; }
// The admin keeps a form's typed values for as long as its block_id is unchanged.
// Naming the SKU in the id stops a form from submitting the SKU chosen before it.
function formId(name: string, ...parts: string[]) { return `${name}:${JSON.stringify(parts)}`; }
function chosenSkuField(sku: ManagedSku) { return selectField("sku_id", "Chosen SKU", [skuOption(sku)], sku.inventorySkuId); }
function skuPicker(skus: ManagedSku[], selected: ManagedSku, locations: SelectOption[], locationId: string, search: string): Block[] {
	const words = search.toLowerCase().split(/\s+/u).filter(Boolean);
	const matches = skus.filter(sku => {
		const text = skuOption(sku).label.toLowerCase();
		return words.every(word => text.includes(word));
	});
	const kept = !matches.slice(0, SKU_OPTION_LIMIT).includes(selected);
	const listed = (kept ? [selected, ...matches] : matches).slice(0, SKU_OPTION_LIMIT);
	const blocks: Block[] = [{
		type: "form",
		block_id: formId("select-stock-view", locationId, selected.inventorySkuId, search),
		fields: [
			selectField("location_id", "Active location", locations, locationId),
			{ ...textField("sku_search", "Search SKUs by name or code"), initial_value: search || undefined },
			selectField("sku_id", "Registered SKU", listed.map(skuOption), selected.inventorySkuId),
		],
		submit: { label: "Search / view stock", action_id: "select_stock" },
	}];
	const found = search
		? `${matches.length || "No"} ${matches.length === 1 ? "SKU matches" : "SKUs match"} "${search}".`
		: `${skus.length} SKUs registered.`;
	const shownMatches = Math.min(matches.length, SKU_OPTION_LIMIT - (kept ? 1 : 0));
	const capped = matches.length > shownMatches ? ` The list shows ${shownMatches}. Search by name or code to narrow it.` : "";
	const current = kept ? ` ${skuOption(selected).label} stays listed because it is the chosen SKU.` : "";
	if (search || capped) blocks.push(context(found + capped + current));
	return blocks;
}
function locationMoveForm(locations: SelectOption[], sku: ManagedSku, fields: {
	originLocationId: string; destinationLocationId: string; quantity?: string;
}): Block {
	return {
		type: "form", block_id: formId("location-move", sku.inventorySkuId, fields.originLocationId),
		fields: [
			selectField("from_location_id", "From location", locations, fields.originLocationId),
			selectField("to_location_id", "To location", locations, fields.destinationLocationId),
			chosenSkuField(sku),
			{ ...textField("quantity_value", "Quantity"), initial_value: fields.quantity },
		],
		submit: { label: "Preview location move", action_id: "preview_location_move" },
	};
}

function alert(title: string, description: string): Block { return { type: "banner", variant: "alert", title, description }; }
function section(text: string): Block { return { type: "section", text }; }
function context(text: string): Block { return { type: "context", text }; }
function page(blocks: Block[]): BlockResponse { return { blocks: [{ type: "header", text: "Inventory" }, ...blocks] }; }
function notice(title: string, description: string) { return page([alert(title, description)]); }
const UNAVAILABLE_TITLE = "Connection could not be confirmed";
const UNAVAILABLE_DESC = "Account or Inventory service is unavailable. Reload or retry safely; your original connection is preserved.";
function unavailablePage() { return page([alert(UNAVAILABLE_TITLE, UNAVAILABLE_DESC), button("refresh", "Check status"), button("retry", "Retry connection")]); }
const ADJ_ADMIN_TITLE = "Adjustment requires its originating administrator";
const ADJ_LEGACY_DESC = "This adjustment is preserved safely. Resolve the existing legacy state before preparing another.";
const SITE_IDENTITY_DESC = "The authoritative site identity did not match this signed-in session. Reconnect Inventory.";
function trial(): Block { return context("Start your Inventory trial. No payment details are needed to connect or begin use."); }

async function setKvKey(ctx: PluginContext, key: string, value: unknown) {
	const cur = await ctx.kv.getVersioned<unknown>(key);
	if (cur) {
		await ctx.kv.compareAndSet(key, cur.revision, value);
	} else {
		await ctx.kv.compareAndSet(key, null, value);
	}
}

function siteOrigin(ctx: PluginContext): string {
	const host = ctx.site.url?.trim();
	if (!host) throw new StoreConnectError("invalid_site_origin");
	let parsed: URL;
	try { parsed = new URL(host); } catch { throw new StoreConnectError("invalid_site_origin"); }
	const loopback = ["localhost", "127.0.0.1", "[::1]", "::1"].includes(parsed.hostname);
	return canonicalizeSiteOrigin(host, { allowLoopback: loopback });
}

async function readSession(ctx: PluginContext) {
	const stored = await ctx.settings.getVersioned<string>("connectionSession");
	if (!stored) return null;
	const interpreted = interpretStoredConnectionSession(JSON.parse(stored.value));
	if (interpreted.kind === "current") return { session: interpreted.session, revision: stored.revision };
	if (interpreted.kind === "obsolete") return null;
	throw new Error("Session changed; reload Inventory");
}

async function inspectSession(ctx: PluginContext): Promise<Session | null> {
	const stored = await ctx.settings.getVersioned<string>("connectionSession");
	if (!stored) return null;
	try {
		const interpreted = interpretStoredConnectionSession(JSON.parse(stored.value));
		if (interpreted.kind === "current") return interpreted.session;
		return null;
	} catch {
		return null;
	}
}

async function obsoleteSessionRevision(ctx: PluginContext): Promise<string | null> {
	const stored = await ctx.settings.getVersioned<string>("connectionSession");
	if (!stored) return null;
	try {
		return interpretStoredConnectionSession(JSON.parse(stored.value)).kind === "obsolete" ? stored.revision : null;
	} catch {
		return null;
	}
}

async function saveSession(ctx: PluginContext, session: Session, revision: string | null) {
	const result = await ctx.settings.compareAndSet("connectionSession", revision, JSON.stringify(session));
	if (!result.applied) throw new Error("Session changed; reload Inventory");
	return (result as { applied: boolean; revision?: string | null }).revision ?? null;
}

async function clearSession(ctx: PluginContext, revision: string | null) {
	return revision ? (await ctx.settings.compareAndDelete("connectionSession", revision)).applied : false;
}

async function readProof(ctx: PluginContext, connectionId: string) {
	const stored = await ctx.kv.get<unknown>(`state:store-proof:${connectionId}`);
	if (!stored) return null;
	const parsed = proofReceiptSchema.safeParse(stored);
	return parsed.success ? parsed.data : null;
}

async function saveProof(ctx: PluginContext, receipt: ReturnType<typeof createProofReceipt>) {
	await ctx.kv.compareAndSet(`state:store-proof:${receipt.connection_id}`, null, receipt);
}

async function deleteProof(ctx: PluginContext, connectionId: string) {
	const stored = await ctx.kv.getVersioned<unknown>(`state:store-proof:${connectionId}`);
	if (stored) await ctx.kv.compareAndDelete(`state:store-proof:${connectionId}`, stored.revision);
}

async function fetchJson(ctx: PluginContext, url: string, init?: RequestInit) {
	if (!ctx.http) throw new Error("Inventory network capability unavailable");
	const response = await ctx.http.fetch(url, init);
	return { response, body: await response.json() as unknown };
}

function apiHeaders(token: string, siteId: string) { return { Authorization: `Bearer ${token}`, "X-Inventory-Site": siteId, "Content-Type": APP_JSON }; }

async function api(ctx: PluginContext, token: string, siteId: string, path: string, input?: unknown) {
	const { response, body } = await fetchJson(ctx, SERVICE + path, {
		method: input ? "POST" : "GET",
		headers: apiHeaders(token, siteId),
		body: input ? JSON.stringify(input) : undefined,
	});
	if (!response.ok) {
		if (response.status === 401) throw new Error("sign_in_required");
		const rejected = schemas().errorBodySchema.safeParse(body);
		if (rejected.success && [400, 403, 404, 409].includes(response.status)) throw new InventoryApiError(rejected.data.error, response.status);
		throw new Error("Inventory request unavailable");
	}
	return body;
}

async function startStoreConnect(ctx: PluginContext, adminId: string) {
	const stored = await readSession(ctx);
	if (stored?.session.phase === "token" && stored.session.expiresAt > Date.now()) return;
	let writeRevision = stored?.revision ?? null;
	if (stored?.session.phase === "challenge") {
		try {
			if (resumeActiveChallenge(stored.session, adminId, Date.now())) return;
		} catch (error) {
			if (error instanceof StoreConnectError && error.code === "wrong_originating_admin") throw error;
		}
		if (stored.session.expiresAt > Date.now()) throw new StoreConnectError("connection_in_progress");
		await deleteProof(ctx, stored.session.connectionId);
		if (!await clearSession(ctx, stored.revision)) throw new StoreConnectError("connection_in_progress");
		writeRevision = null;
	}
	const origin = siteOrigin(ctx);
	const callbackUri = approvedCallbackUri(origin);
	if (ctx.url(STORE_CONNECT_CALLBACK_PATH) !== callbackUri) throw new StoreConnectError("invalid_site_origin");
	const pkce = await createPkcePair();
	const request = startRequestSchema.parse({
		protocol_version: STORE_CONNECT_PROTOCOL_VERSION,
		client_id: STORE_CONNECT_CLIENT_ID,
		service: STORE_CONNECT_SERVICE,
		site_origin: origin,
		callback_uri: callbackUri,
		code_challenge: pkce.challenge,
		code_challenge_method: "S256",
	});
	const { response, body } = await fetchJson(ctx, WEBSITE + "/api/store-connections", {
		method: "POST", headers: { "Content-Type": APP_JSON }, body: JSON.stringify(request),
	});
	if (!response.ok) throw new StoreConnectError("unexpected_website_response");
	const started = startResponseSchema.parse(body);
	if (started.protocol_version !== STORE_CONNECT_PROTOCOL_VERSION) throw new StoreConnectError("unexpected_website_response");
	assertVerificationUri(started.verification_uri, WEBSITE, started.connection_id);
	const expiresAt = assertStartResponseBounds(started, Date.now());
	const interval = started.interval * 1000;
	const receipt = createProofReceipt({
		connectionId: started.connection_id,
		challenge: started.challenge,
		siteId: started.site_id,
		siteOrigin: origin,
		callbackUri,
		codeChallenge: pkce.challenge,
		expiresAt,
	});
	await saveProof(ctx, receipt);
	try {
		await saveSession(ctx, {
			phase: "challenge",
			protocolVersion: STORE_CONNECT_PROTOCOL_VERSION,
			connectionId: started.connection_id,
			challenge: started.challenge,
			verificationUri: started.verification_uri,
			expiresAt,
			interval,
			nextPoll: Date.now() + interval,
			codeVerifier: pkce.verifier,
			initiatingAdminId: adminId,
			siteId: started.site_id,
			siteOrigin: origin,
			callbackUri,
			codeChallenge: pkce.challenge,
		}, writeRevision);
	} catch (error) {
		await deleteProof(ctx, receipt.connection_id);
		throw error;
	}
}

async function pollStoreConnect(ctx: PluginContext, adminId: string) {
	const stored = await readSession(ctx);
	if (!stored || stored.session.phase !== "challenge") return;
	const session = stored.session;
	requireOriginatingAdministrator(session.initiatingAdminId, adminId);
	if (session.expiresAt <= Date.now()) {
		await deleteProof(ctx, session.connectionId);
		await clearSession(ctx, stored.revision);
		throw new StoreConnectError("challenge_expired");
	}
	if (session.nextPoll > Date.now()) return;
	const pollRevision = await saveSession(ctx, { ...session, nextPoll: session.expiresAt }, stored.revision);
	const reserved = await readSession(ctx);
	if (!reserved || reserved.session.phase !== "challenge" || reserved.session.connectionId !== session.connectionId || reserved.session.initiatingAdminId !== session.initiatingAdminId) return;
	const activeRevision = pollRevision ?? reserved.revision;
	let terminal = false;
	try {
		const { response, body } = await fetchJson(ctx, WEBSITE + "/api/store-connections/token", {
			method: "POST", headers: { "Content-Type": APP_JSON },
			body: JSON.stringify({ client_id: STORE_CONNECT_CLIENT_ID, connection_id: session.connectionId, code_verifier: session.codeVerifier }),
		});
		if (!response.ok) {
			const pending = tokenPendingSchema.safeParse(body);
			if (pending.success) {
				const interval = pending.data.interval === undefined ? session.interval : pending.data.interval * 1000;
				await saveSession(ctx, { ...session, interval, nextPoll: Date.now() + interval }, activeRevision);
				return;
			}
			const failure = tokenFailureSchema.safeParse(body);
			terminal = true;
			await deleteProof(ctx, session.connectionId);
			await clearSession(ctx, activeRevision);
			if (failure.success && failure.data.error !== "already_redeemed") return;
			throw new StoreConnectError("unexpected_website_response");
		}
		const token = tokenSuccessSchema.safeParse(body);
		if (!token.success || token.data.site_id !== session.siteId || token.data.expires_in > STORE_CONNECT_TOKEN_TTL_SECONDS) {
			terminal = true;
			await deleteProof(ctx, session.connectionId);
			await clearSession(ctx, activeRevision);
			throw new StoreConnectError("unexpected_website_response");
		}
		terminal = true;
		await saveSession(ctx, { phase: "token", protocolVersion: STORE_CONNECT_PROTOCOL_VERSION, token: token.data.access_token, siteId: token.data.site_id, expiresAt: Date.now() + token.data.expires_in * 1000 }, activeRevision);
		await deleteProof(ctx, session.connectionId);
	} catch (error) {
		if (!terminal) {
			// A malformed or lost exchange response may already have consumed the
			// one-use grant. Only explicit authorization_pending permits polling.
			await deleteProof(ctx, session.connectionId);
			await clearSession(ctx, activeRevision);
		}
		throw error;
	}
}

async function executeStockConfirm(
	ctx: PluginContext,
	adminId: string,
	token: string,
	siteId: string,
	targetCommandId: unknown,
	type: "adjustment" | "opening",
): Promise<BlockResponse> {
	if (typeof targetCommandId !== "string" || !targetCommandId.trim()) return render(ctx, adminId);
	const key = type === "adjustment" ? ADJ_KEY : OPEN_KEY;
	const schema = type === "adjustment" ? schemas().adjustmentIntentSchema : schemas().openingIntentSchema;
	const path = type === "adjustment" ? "/v1/stock/adjust/confirm" : "/v1/stock/opening/confirm";
	const record = await ctx.kv.getVersioned<unknown>(key);
	if (!record) return render(ctx, adminId);
	const parsed = schema.safeParse(record.value);
	if (!parsed.success) return render(ctx, adminId);
	const intent = parsed.data;
	requireOriginatingAdministrator(intent.initiatingAdminId, adminId);
	if ((intent.status !== "preview" && intent.status !== "pending") || intent.command.commandId !== targetCommandId) return render(ctx, adminId);
	let revision: string | null = record.revision;
	let frozen = intent;
	if (intent.status === "preview") {
		if (intent.expiresAt <= Date.now()) {
			await ctx.kv.compareAndDelete(key, record.revision);
			return notice("Preview expired", "The preview has expired. Prepare it again.");
		}
		const pending = { ...intent, status: "pending" as const };
		const cas = await ctx.kv.compareAndSet(key, record.revision, pending);
		if (!cas.applied) return render(ctx, adminId);
		revision = (cas as { revision?: string }).revision ?? null;
		frozen = pending;
	}
	let response: Response;
	let body: unknown;
	try {
		({ response, body } = await fetchJson(ctx, SERVICE + path, {
			method: "POST",
			headers: apiHeaders(token, siteId),
			body: JSON.stringify({ confirmation: frozen.preview.confirmation.value, command: frozen.command }),
		}));
	} catch {
		return render(ctx, adminId);
	}
	const canonical = schemas().canonicalStockAdjustmentResultSchema.safeParse(body);
	if (canonical.success) {
		const res = canonical.data;
		if (res.commandId !== frozen.command.commandId) return render(ctx, adminId);
		if (response.status !== (res.outcome === "committed" ? 200 : 409)) return render(ctx, adminId);
		const terminal = res.outcome === "committed"
			? { status: "committed", initiatingAdminId: frozen.initiatingAdminId, commandId: res.commandId, receipt: { receiptId: res.receipt.receiptId, committedAt: res.receipt.committedAt } }
			: { status: "rejected", initiatingAdminId: frozen.initiatingAdminId, commandId: res.commandId, code: res.code, message: res.message };
		if (revision) await ctx.kv.compareAndSet(key, revision, terminal);
		return await render(ctx, adminId);
	}
	if (response.status === 409) {
		const parsedError = schemas().errorBodySchema.safeParse(body);
		if (parsedError.success && isConfirmationFailureCode(parsedError.data.error) && revision) {
			await ctx.kv.compareAndSet(key, revision, {
				status: "rejected", initiatingAdminId: frozen.initiatingAdminId, commandId: frozen.command.commandId, code: parsedError.data.error, message: parsedError.data.message,
			});
		}
	}
	return render(ctx, adminId);
}

function executeAdjustmentConfirm(ctx: PluginContext, adminId: string, token: string, siteId: string, id: unknown) { return executeStockConfirm(ctx, adminId, token, siteId, id, "adjustment"); }
function executeOpeningConfirm(ctx: PluginContext, adminId: string, token: string, siteId: string, id: unknown) { return executeStockConfirm(ctx, adminId, token, siteId, id, "opening"); }

async function executeRegistration(
	ctx: PluginContext,
	adminId: string,
	token: string,
	siteId: string,
	targetCommandId: string,
): Promise<BlockResponse> {
	const record = await ctx.kv.getVersioned<unknown>(SKU_REG_KEY);
	if (!record) return render(ctx, adminId);
	const s = schemas();
	const parsed = s.registrationIntentSchema.safeParse(record.value);
	if (!parsed.success || parsed.data.status !== "pending" || parsed.data.commandId !== targetCommandId) return render(ctx, adminId);
	requireOriginatingAdministrator(parsed.data.initiatingAdminId, adminId);
	if (!s.registrationFields.safeParse(parsed.data).success) return render(ctx, adminId);
	let response: Response;
	let body: unknown;
	try {
		({ response, body } = await fetchJson(ctx, SERVICE + "/v1/skus/register", {
			method: "POST",
			headers: apiHeaders(token, siteId),
			body: JSON.stringify({
				commandId: parsed.data.commandId,
				sku: parsed.data.sku,
				displayNameIfNew: parsed.data.displayNameIfNew,
				unit: parsed.data.unit,
			}),
		}));
	} catch {
		return render(ctx, adminId);
	}
	const canonical = s.registrationResultSchema.safeParse(body);
	const expectedStatus = canonical.success && canonical.data.outcome === "rejected" ? 409 : 200;
	if (!canonical.success || response.status !== expectedStatus || canonical.data.commandId !== parsed.data.commandId) return render(ctx, adminId);
	const next: RegistrationIntent = canonical.data.outcome === "rejected"
		? { status: "rejected", initiatingAdminId: parsed.data.initiatingAdminId, commandId: canonical.data.commandId, code: canonical.data.code, message: canonical.data.message }
		: { status: "committed", initiatingAdminId: parsed.data.initiatingAdminId, commandId: canonical.data.commandId, inventorySku: canonical.data.inventorySku };
	await ctx.kv.compareAndSet(SKU_REG_KEY, record.revision, next);
	return render(ctx, adminId);
}

async function executeLocationMoveConfirm(ctx: PluginContext, adminId: string, token: string, siteId: string, targetCommandId: unknown): Promise<BlockResponse> {
	if (typeof targetCommandId !== "string" || !targetCommandId.trim()) return render(ctx, adminId);
	const record = await ctx.kv.getVersioned<unknown>(LOC_MOVE_KEY);
	if (!record) return render(ctx, adminId);
	const s = schemas();
	const parsed = s.locationMoveIntentSchema.safeParse(record.value);
	if (!parsed.success) return render(ctx, adminId);
	const intent = parsed.data;
	requireOriginatingAdministrator(intent.initiatingAdminId, adminId);
	if ((intent.status !== "preview" && intent.status !== "pending") || intent.commandId !== targetCommandId) return render(ctx, adminId);

	let revision: string | null = record.revision;
	let frozen = intent;
	if (intent.status === "preview") {
		const confirmedAt = new Date();
		if (intent.expiresAt <= confirmedAt.getTime()) {
			await ctx.kv.compareAndDelete(LOC_MOVE_KEY, record.revision);
			return notice("Preview expired", "The preview expired. Prepare it again.");
		}
		// Freeze the create payload before sending it under this intent's key.
		frozen = { ...intent, status: "pending", planningDate: confirmedAt.toISOString().slice(0, 10) };
		const cas = await ctx.kv.compareAndSet(LOC_MOVE_KEY, record.revision, frozen);
		if (!cas.applied) return render(ctx, adminId);
		revision = (cas as { revision?: string }).revision ?? null;
	}

	const headers = apiHeaders(token, siteId);
	const send = async (type: string, suffix: string, payload: object, expectedVersions: { transferId: string; version: string }[]) => {
		try {
			const commandId = `${frozen.commandId}:${suffix}`;
			const { response: res, body } = await fetchJson(ctx, SERVICE + "/v1/transfers", {
				method: "POST", headers,
				body: JSON.stringify({ command: { schema: CMD_SCHEMA, commandId, type, payload, references: [], expectedVersions } }),
			});
			const raw = z.object({
				commandId: z.string(), schema: z.optional(z.string()), outcome: z.string(),
				code: z.optional(z.string()), message: z.optional(z.string()),
				transfer: z.optional(z.object({ transferId: z.string(), version: z.union([z.string(), z.number().check(z.int(), z.positive())]) })),
				receipt: z.optional(z.object({ receiptId: z.string(), committedAt: z.string() })),
			}).parse(body);
			if (raw.commandId !== commandId) return null;
			return { ok: res.ok, status: res.status, raw };
		} catch { return null; }
	};

	let tid = frozen.transferId;
	let tver = frozen.transferVersion ?? "1";

	const updateKv = async (val: LocationMoveIntent) => {
		if (revision) {
			const cas = await ctx.kv.compareAndSet(LOC_MOVE_KEY, revision, val);
			if (cas.applied && cas.revision) revision = cas.revision;
		}
	};
	const fail = async (raw: { code?: string; message?: string }, fallback: string) => {
		await updateKv({ status: "rejected", initiatingAdminId: frozen.initiatingAdminId, commandId: frozen.commandId, code: raw?.code ?? fallback, message: raw?.message });
		return render(ctx, adminId);
	};

	if (!tid) {
		// An older pending request has no proven payload for the original key.
		if (!frozen.planningDate) return render(ctx, adminId);
		const res = await send("transfer.create", "create", {
			reference: null,
			originLocationId: frozen.originLocationId,
			destinationLocationId: frozen.destinationLocationId,
			lines: [{ skuId: frozen.skuId, quantity: frozen.quantity }],
			note: null,
			expectedDispatchDate: frozen.planningDate,
			expectedArrivalDate: frozen.planningDate,
		}, []);
		if (!res) return render(ctx, adminId);
		if (res.status === 409 && res.raw?.schema === "dinkuskit.inventory.command-result/v1" &&
			res.raw.outcome === "rejected" && res.raw.code === "insufficient_available" && typeof res.raw.message === "string") {
			// Create made no stock changes. Keep the form values, not a retryable command.
			await updateKv({
				status: "rejected", initiatingAdminId: frozen.initiatingAdminId, commandId: frozen.commandId,
				code: res.raw.code, message: res.raw.message, draft: s.moveDraftSchema.parse(frozen),
			});
			return render(ctx, adminId);
		}
		if (!res.ok || res.raw?.outcome === "rejected") return fail(res.raw, "transfer_create_failed");
		tid = res.raw?.transfer?.transferId;
		tver = String(res.raw?.transfer?.version ?? "1");
		if (!tid) return render(ctx, adminId);
		await updateKv({ ...frozen, transferId: tid, transferVersion: tver });
	}

	for (const [step, ver] of [["dispatch", "1"], ["receive", "2"]] as const) {
		if (tver === ver) {
			const res = await send(`transfer.${step}`, step, { transferId: tid }, [{ transferId: tid, version: ver }]);
			if (!res) return render(ctx, adminId);
			if (!res.ok || res.raw?.outcome === "rejected") return fail(res.raw, `transfer_${step}_failed`);
			if (step === "receive") {
				const r = res.raw?.receipt;
				if (r) await updateKv({ ...frozen, status: "committed", receipt: { receiptId: r.receiptId, committedAt: r.committedAt } });
				return render(ctx, adminId);
			}
			tver = String(res.raw?.transfer?.version ?? "2");
			await updateKv({ ...frozen, transferId: tid, transferVersion: tver });
		}
	}
	return render(ctx, adminId);
}

type StockPreviewDraft = {
	kind: "opening" | "adjustment";
	locationId: string;
	skuId: string;
	quantity?: string;
	note?: string;
};
function draftText(value: unknown) { return typeof value === "string" ? value : undefined; }

async function render(ctx: PluginContext, adminId: string, draft?: StockPreviewDraft, skuSearch = ""): Promise<BlockResponse> {
	const s = schemas();
	if (await obsoleteSessionRevision(ctx)) {
		return page([
			alert("Reconnect required", "This Inventory connection is from an obsolete development protocol. It is not reused or silently cleared. Discard only this connection session, then explicitly reconnect Inventory."),
			button("discard_obsolete_connection", "Discard obsolete connection"),
		]);
	}
	const stored = await readSession(ctx);
	if (!stored || stored.session.expiresAt <= Date.now()) {
		if (stored?.session.phase === "challenge") await deleteProof(ctx, stored.session.connectionId);
		return page([
			section("Connect Inventory, then sign in or create your DinkusKit account and approve this site. Your stock stays in one Inventory operation."),
			trial(),
			button("connect", "Connect Inventory"),
		]);
	}
	const session = stored.session;
	if (session.phase === "challenge") {
		if (session.initiatingAdminId !== adminId) {
			return page([
				alert("Connect already started", "Another site administrator started this connection. The originating administrator must finish or let it expire."),
				button("refresh", "Check status"),
			]);
		}
		return page([
			section("Sign in or create your DinkusKit account, then explicitly approve this site for Inventory."),
			{ type: "actions", elements: [{ type: "link", label: "Approve this site", target: { kind: "external", url: session.verificationUri } }] },
			button("check_sign_in", "I’ve approved this site — continue"),
			context("Waiting for explicit merchant consent. Stock has not been provisioned yet. After approval you return to Inventory."),
		]);
	}

	const registrationRaw = await ctx.kv.getVersioned<unknown>(SKU_REG_KEY);
	if (registrationRaw) {
		const registrationParsed = s.registrationIntentSchema.safeParse(registrationRaw.value);
		if (!registrationParsed.success) return notice("SKU registration requires its originating administrator", "The saved request is invalid. Contact support.");
		const registration = registrationParsed.data;
		if (registration.initiatingAdminId !== adminId) return notice("SKU registration belongs to another administrator", "The originating administrator must resolve this request.");
		if (registration.status === "pending" && !s.registrationFields.safeParse(registration).success) return terminalPage(
			"SKU registration needs correction", "These SKU details could not be registered. Go back to Inventory and enter a SKU and display name, each no longer than 200 characters.",
			"clear_registration_result", registration.commandId, true,
		);
		if (registration.status === "pending") return page([
			alert("SKU registration outcome unknown / pending", `Command ${registration.commandId} has an unconfirmed outcome. Retry safely.`),
			button("retry_registration", "Retry SKU registration", registration.commandId),
		]);
		if (registration.status === "committed") return terminalPage("SKU registered", `${registration.inventorySku.displayName} (${registration.inventorySku.sku}) is registered. Stock was unchanged.`, "clear_registration_result", registration.commandId);
		return terminalPage("SKU registration rejected", `Rejected code: ${registration.code}.`, "clear_registration_result", registration.commandId, true);
	}

	const openingRaw = await ctx.kv.getVersioned<unknown>(OPEN_KEY);
	if (openingRaw) {
		const openingParsed = s.openingIntentSchema.safeParse(openingRaw.value);
		if (!openingParsed.success) return notice("Opening stock requires its originating administrator", "This opening-stock request is preserved safely.");
		const opening = openingParsed.data;
		if (opening.initiatingAdminId !== adminId) return notice("Opening stock belongs to another administrator", "Only that administrator can change it.");
		if (opening.status === "preview") return page([
			alert("Confirm initial stock", `SKU: ${opening.preview.effect.skuId} | Location: ${opening.preview.context.locationId} | On hand: ${opening.preview.effect.onHandDelta.value} ${opening.preview.effect.onHandDelta.unit}`),
			section(`${opening.preview.warning} Reason: ${opening.preview.reason.note}`),
			twoButtons("confirm_opening_balance", "Confirm initial stock", opening.command.commandId, "cancel_opening_balance", "Cancel", opening.command.commandId),
		]);
		if (opening.status === "pending") return page([
			alert("Initial stock outcome unknown / pending", `Command ${opening.command.commandId} was sent but the outcome is unconfirmed. Retry the original command safely.`),
			button("retry_opening_balance", "Retry initial stock", opening.command.commandId),
		]);
		if (opening.status === "committed") return terminalPage("Initial stock committed", `Receipt: ${opening.receipt.receiptId}.`, "clear_opening_balance_result", opening.commandId);
		return terminalPage("Initial stock rejected", `Rejected code: ${opening.code}.`, "clear_opening_balance_result", opening.commandId, true);
	}

	const moveRaw = await ctx.kv.getVersioned<unknown>(LOC_MOVE_KEY);
	if (moveRaw) {
		const moveParsed = s.locationMoveIntentSchema.safeParse(moveRaw.value);
		if (!moveParsed.success) return notice("Location move requires its originating administrator", "This move is preserved.");
		const move = moveParsed.data;
		if (move.initiatingAdminId !== adminId) return notice("Location move belongs to another administrator", "Only that administrator can change it.");
		if (move.status === "preview") {
			if (move.expiresAt <= Date.now()) {
				await ctx.kv.compareAndDelete(LOC_MOVE_KEY, moveRaw.revision);
				return await render(ctx, adminId);
			}
			return page([
				alert("Confirm location move", `SKU: ${move.skuDisplayName} (${move.skuId}) | Quantity: ${move.quantity.value} ${move.quantity.unit}`),
				section(`Move ${move.quantity.value} ${move.quantity.unit} from ${move.originLocationName} to ${move.destinationLocationName}.`),
				twoButtons("confirm_location_move", "Confirm location move", move.commandId, "cancel_location_move", "Cancel", move.commandId),
			]);
		}
		if (move.status === "pending") {
			if (!move.transferId && !move.planningDate) {
				return page([
					alert("Location move needs review", "Original date missing. Check the ledger before moving this stock again."),
					context(`Command: ${move.commandId}:create`),
				]);
			}
			return page([
				alert("Location move outcome unknown / pending", `Command ${move.commandId} is unconfirmed. Retry.`),
				button("retry_location_move", "Retry move", move.commandId),
			]);
		}
		if (move.status === "committed") return terminalPage("Location move committed", `Moved ${move.quantity.value} ${move.quantity.unit} to ${move.destinationLocationName}. Receipt ${move.receipt.receiptId}.`, "clear_location_move_result", move.commandId);
		if (move.code === "insufficient_available" && move.draft) {
			const { draft } = move;
			try {
				const { locations } = s.locationsSchema.parse(await api(ctx, session.token, session.siteId, "/v1/locations"));
				const { skus } = s.managedSkuListSchema.parse(await api(ctx, session.token, session.siteId, "/v1/skus"));
				const locationOptions = locations.map(location => ({ label: location.name, value: location.locationId }));
				const draftSku = skus.find(sku => sku.inventorySkuId === draft.skuId);
				if (draftSku && [draft.originLocationId, draft.destinationLocationId].every(id => locationOptions.some(option => option.value === id))) {
					return page([
						alert("Not enough stock to move", "No stock moved. Reduce the quantity or choose another source location, then preview the move again."),
						locationMoveForm(locationOptions, draftSku, { ...draft, quantity: draft.quantity.value }),
						button("clear_location_move_result", "Back to Inventory", move.commandId),
					]);
				}
			} catch { /* Keep the saved rejection visible if the choices cannot be loaded. */ }
		}
		return terminalPage("Location move rejected", `Rejected code: ${move.code}. ${move.message ?? ""}`, "clear_location_move_result", move.commandId, true);
	}

	// Check for active stock adjustment intent first
	const intentRaw = await ctx.kv.getVersioned<unknown>(ADJ_KEY);
	if (intentRaw) {
		const intentParsed = s.adjustmentIntentSchema.safeParse(intentRaw.value);
		if (!intentParsed.success) {
			return notice(ADJ_ADMIN_TITLE, "This adjustment is preserved safely. The administrator who created it must continue, or support must resolve legacy state.");
		}
		const intent = intentParsed.data;
		if (intent.initiatingAdminId !== adminId) {
			return notice("Adjustment belongs to another administrator", "Only the administrator who created this adjustment can confirm, retry, cancel, clear, or replace it.");
		}
		if (intent.status === "preview") {
			if (intent.expiresAt <= Date.now()) {
				const cleared = await ctx.kv.compareAndDelete(ADJ_KEY, intentRaw.revision);
				if (!cleared.applied) return notice("Preview changed", "Reload Inventory to inspect the current adjustment.");
				return await render(ctx, adminId);
			} else {
					const p = intent.preview;
					const delta = p.effect.onHandDelta.value;
					const deltaSign = delta.startsWith("-") ? delta : `+${delta}`;
					const blocks: Block[] = [
						alert(
							`Confirm Stock Adjustment: ${deltaSign} ${p.effect.onHandDelta.unit}`,
							`SKU: ${p.effect.skuId} | Location: ${p.context.locationId} | Note: ${p.reason.note}`,
						),
						section(`On Hand: ${p.effect.balanceBefore.onHand.value} -> ${p.effect.balanceAfter.onHand.value} ${p.effect.onHandDelta.unit} | Available: ${p.effect.balanceBefore.available.value} -> ${p.effect.balanceAfter.available.value} ${p.effect.onHandDelta.unit}`),
					];
					if (p.warnings.length > 0) {
						blocks.push(alert("Oversell Warning", p.warnings[0].message));
					}
					blocks.push(twoButtons("confirm_adjustment", "Confirm stock adjustment", intent.command.commandId, "cancel_adjustment", "Cancel", intent.command.commandId));
					return page(blocks);
			}
		} else if (intent.status === "pending") {
			return page([
				alert("Adjustment outcome unknown / pending", `Command ${intent.command.commandId} was sent but the network outcome is unconfirmed. Retry safely to resolve the original command without double-adjusting.`),
				button("retry_adjustment", "Retry adjustment", intent.command.commandId),
			]);
		} else if (intent.status === "committed") {
			return terminalPage("Stock adjustment committed", `Receipt: ${intent.receipt.receiptId}. Committed at: ${intent.receipt.committedAt}.`, "clear_adjustment_result", intent.commandId);
		} else if (intent.status === "rejected") {
			return terminalPage("Stock adjustment rejected", `Rejected code: ${intent.code}.`, "clear_adjustment_result", intent.commandId, true);
		}
	}

	let result: z.infer<PluginSchemas["statusSchema"]>;
	try {
		result = s.statusSchema.parse(await api(ctx, session.token, session.siteId, "/v1/status"));
	} catch {
		return unavailablePage();
	}
	if (result.status === "unconnected") {
		const saved = await ctx.kv.get<unknown>(CONN_INTENT_KEY);
		if (saved) return page([alert("Connection outcome unknown", "Check or retry the original connection. Its Inventory operation will be preserved."), button("retry", "Retry connection")]);
		const { operations } = s.operationsListSchema.parse(await api(ctx, session.token, session.siteId, "/v1/operations"));
		const blocks: Block[] = [trial(), { type: "form", block_id: "first-location", fields: [textField("location_name", "Name your first stock location")], submit: { label: "Create Inventory", action_id: "create" } }];
		if (operations.length) blocks.push({ type: "form", block_id: "existing-operation", fields: [{ type: "select", action_id: "operation_id", label: "Connect an existing Inventory operation", options: operations.map(op => ({ label: `${op.locationName} (${op.status})`, value: op.operationId })) }], submit: { label: "Connect selected operation", action_id: "reconnect" } });
		return page(blocks);
	}
	if (result.status === "pending") return page([alert("Inventory provisioning pending", "The outcome is not confirmed. Retry safely to check the same operation."), button("retry", "Retry provisioning")]);
	if (result.status === "failed") return notice("Inventory setup failed", `Provisioning was rejected (${result.operation.failureCode}). Your original operation is preserved. Contact DinkusKit support.`);

	const locations = s.locationsSchema.parse(await api(ctx, session.token, session.siteId, "/v1/locations"));
	if (locations.locations.length === 0) {
		return page([{ type: "banner", title: "Inventory connected", description: "No stock locations found." }, button("refresh", "Refresh Inventory")]);
	}

	const skuList = s.managedSkuListSchema.parse(await api(ctx, session.token, session.siteId, "/v1/skus"));
	const selectedLocId = draft?.locationId ?? await ctx.kv.get<string>("state:selected-location");
	const storedSkuId = draft?.skuId ?? await ctx.kv.get<string>("state:selected-sku");
	const selectedSku = skuList.skus.find(sku => sku.inventorySkuId === storedSkuId) ?? skuList.skus[0];
	const selectedSkuId = selectedSku?.inventorySkuId;
	const activeLocation = locations.locations.find(l => l.locationId === selectedLocId) ?? locations.locations[0];
	const locationOptions = locations.locations.map(location => ({ label: location.name, value: location.locationId }));

	let stockBalance: {
		onHand: string;
		reserved: string;
		outgoingTransferCommitted: string;
		available: string;
		expected: string;
		inTransit: string;
		version: string;
	} | null = null;
	let openingEligible = false;

	if (selectedSkuId && activeLocation) {
		try {
			const stockRaw = s.stockReadSchema.safeParse(await api(ctx, session.token, session.siteId, `/v1/stock?sku_id=${encodeURIComponent(selectedSkuId)}&location_id=${encodeURIComponent(activeLocation.locationId)}`));
			if (stockRaw.success) {
				const b = stockRaw.data.balance.balance;
				if (b.hasStockHistory && [b.onHand, b.reserved, b.outgoingTransferCommitted, b.available, b.expected, b.inTransit].every(q => q.unit === selectedSku.unit)) stockBalance = {
					onHand: `${b.onHand.value} ${b.onHand.unit}`,
					reserved: `${b.reserved.value} ${b.reserved.unit}`,
					outgoingTransferCommitted: `${b.outgoingTransferCommitted.value} ${b.onHand.unit}`,
					available: `${b.available.value} ${b.available.unit}`,
					expected: `${b.expected.value} ${b.onHand.unit}`,
					inTransit: `${b.inTransit.value} ${b.onHand.unit}`,
					version: b.version,
				};
			}
		} catch {}
	}

 if (selectedSkuId && activeLocation && !stockBalance) {
  try {
   const eligibility = s.openingEligibilitySchema.parse(await api(ctx, session.token, session.siteId, `/v1/stock/opening/eligibility?sku_id=${encodeURIComponent(selectedSkuId)}&location_id=${encodeURIComponent(activeLocation.locationId)}`));
   openingEligible = eligibility.sku.inventorySkuId === selectedSkuId && eligibility.sku.unit === selectedSku.unit &&
    eligibility.key.poolId === result.operation.poolId && eligibility.key.skuId === selectedSkuId && eligibility.key.locationId === activeLocation.locationId && eligibility.location.locationId === activeLocation.locationId && eligibility.eligibility === "eligible" && !eligibility.hasStockHistory;
  } catch { /* Missing or unavailable authoritative eligibility offers no mutation. */ }
 }

	const blocks: Block[] = [
		{ type: "banner", title: "Inventory connected", description: "Your Inventory operation is ready." },
		section(`Active stock locations: ${locations.locations.map(l => l.name).join(", ")}`),
		registrationForm(),
	];

	if (selectedSku) blocks.push(...skuPicker(skuList.skus, selectedSku, locationOptions, activeLocation.locationId, skuSearch));
	else blocks.push(context("No SKUs are registered yet. Register one above to view or change its stock."));

	if (selectedSkuId && activeLocation) {
		const matchingDraft = draft?.locationId === activeLocation.locationId && draft.skuId === selectedSkuId ? draft : undefined;
		if (stockBalance) {
			const correction = matchingDraft?.kind === "adjustment" ? matchingDraft : undefined;
			blocks.push(section(`Canonical Stock for SKU ${selectedSkuId} at ${activeLocation.name}: On-Hand: ${stockBalance.onHand} | Reserved: ${stockBalance.reserved} | Available: ${stockBalance.available} | Outgoing Transfer: ${stockBalance.outgoingTransferCommitted} | Expected: ${stockBalance.expected} | In-Transit: ${stockBalance.inTransit} (v${stockBalance.version})`));
			if (correction) blocks.push(alert("Check the stock adjustment", "Enter a non-zero decimal change and a reason. No stock changed."));
			blocks.push({
				type: "form",
				block_id: formId("adjust-stock", selectedSkuId, activeLocation.locationId),
				fields: [
					selectField("location_id", "Active location", locationOptions, activeLocation.locationId),
					chosenSkuField(selectedSku),
					{ ...textField("delta_value", "Signed quantity delta (e.g. -2 or 5)"), initial_value: correction?.quantity },
					{ ...textField("note", "Reason note"), initial_value: correction?.note },
				],
				submit: { label: "Preview stock adjustment", action_id: "preview_adjustment" },
			});
		} else {
			blocks.push(context(
				openingEligible
					? `No stock history exists for SKU "${selectedSkuId}" at ${activeLocation.name}. Set Initial Stock to begin stock adjustments.`
					: `No authoritative stock balance found for SKU "${selectedSkuId}" at ${activeLocation.name}.`,
			));
			if (openingEligible) {
				const correction = matchingDraft?.kind === "opening" ? matchingDraft : undefined;
				if (correction) blocks.push(alert("Check the initial stock count", "Enter zero or a positive decimal count. No stock changed."));
				blocks.push({
					type: "form",
					block_id: formId("opening-stock", selectedSkuId, activeLocation.locationId),
					fields: [
						selectField("location_id", "Active location", locationOptions, activeLocation.locationId),
						chosenSkuField(selectedSku),
						{ ...textField("quantity_value", "Initial quantity (non-negative)"), initial_value: correction?.quantity },
					],
					submit: { label: "Preview initial stock", action_id: "preview_opening_balance" },
				});
			}
		}
	}
	if (locations.locations.length >= 2 && selectedSku) {
		const defaultFrom = activeLocation?.locationId ?? locations.locations[0].locationId;
		const defaultTo = (locations.locations.find(l => l.locationId !== defaultFrom) ?? locations.locations[1]).locationId;
		blocks.push(locationMoveForm(locationOptions, selectedSku, {
			originLocationId: defaultFrom, destinationLocationId: defaultTo,
		}));
	}

	blocks.push(button("refresh", "Refresh Inventory"));
	return page(blocks);
}

async function clearIntentIfMatching(ctx: PluginContext, key: string, adminId: string, commandId: unknown, validStatuses: string[]) {
	if (typeof commandId !== "string" || !commandId.trim()) return;
	const record = await ctx.kv.getVersioned<unknown>(key);
	if (!record || !record.value || typeof record.value !== "object") return;
	const v = record.value as { status: string; initiatingAdminId: string; commandId?: string; command?: { commandId: string } };
	if (!validStatuses.includes(v.status)) return;
	requireOriginatingAdministrator(v.initiatingAdminId, adminId);
	const cmdId = v.commandId ?? v.command?.commandId;
	if (cmdId === commandId) await ctx.kv.compareAndDelete(key, record.revision);
}

async function handleAdmin(routeCtx: { input: unknown; user?: { id?: string } }, ctx: PluginContext): Promise<BlockResponse> {
	let adminId: string;
	try { adminId = requireBoundAdministrator(routeCtx.user); }
	catch { return notice("Administrator required", "Connect requires a signed-in site administrator. Reload Inventory from the EmDash admin."); }
	const s = schemas();
	const parsed = s.interactionSchema.safeParse(routeCtx.input);
	if (!parsed.success) return notice("Invalid Inventory action", "Reload Inventory and try again.");
	let activeRequestId: string | null = null;
	try {
		const interaction = parsed.data;
		if (interaction.type === "page_load" || (interaction.type === "block_action" && interaction.action_id === "refresh")) {
			const stored = await readSession(ctx);
			if (stored?.session.phase === "challenge" && stored.session.initiatingAdminId === adminId) await pollStoreConnect(ctx, adminId);
		}
		if (interaction.type === "block_action" && interaction.action_id === "connect") await startStoreConnect(ctx, adminId);
		if (interaction.type === "block_action" && interaction.action_id === "discard_obsolete_connection") {
			const revision = await obsoleteSessionRevision(ctx);
			if (!revision || !(await clearSession(ctx, revision))) return notice("Connection changed", "Reload Inventory to inspect the current connection session.");
		}
		if (interaction.type === "block_action" && interaction.action_id === "check_sign_in") await pollStoreConnect(ctx, adminId);

		// Handle explicit stock view selection
		if (interaction.type === "form_submit" && interaction.action_id === "select_stock") {
			await setKvKey(ctx, "state:selected-location", interaction.values.location_id);
			await setKvKey(ctx, "state:selected-sku", interaction.values.sku_id);
			// A search is not saved; it only filters the picker in this response.
			return await render(ctx, adminId, undefined, draftText(interaction.values.sku_search)?.trim().slice(0, 200));
		}

		if (interaction.type === "form_submit" && interaction.action_id === "preview_location_move") {
			const stored = await readSession(ctx);
			if (!stored || stored.session.phase !== "token" || stored.session.expiresAt <= Date.now()) return render(ctx, adminId);

			const existingIntentRecord = await ctx.kv.getVersioned<unknown>(LOC_MOVE_KEY);
			if (existingIntentRecord) {
				const existingParsed = s.locationMoveIntentSchema.safeParse(existingIntentRecord.value);
				if (!existingParsed.success) return notice("Location move requires originating administrator", "Resolve preserved request first.");
				requireOriginatingAdministrator(existingParsed.data.initiatingAdminId, adminId);
				if (existingParsed.data.status === "pending") return notice("Location move pending", "Move is pending. Resolve or retry first.");
			}

			const fromId = interaction.values.from_location_id;
			const toId = interaction.values.to_location_id;
			const skuVal = interaction.values.sku_id;
			const qtyVal = interaction.values.quantity_value?.trim();

			if (!fromId || !toId || !skuVal || !qtyVal) return notice("Invalid move parameters", "All fields are required.");
			if (fromId === toId) return notice("Locations must be distinct", "Locations must differ.");
			// The transfer service accepts exact decimal strings, not JavaScript numbers.
			if (!/^\d+(?:\.\d+)?$/u.test(qtyVal) || !/[1-9]/u.test(qtyVal)) {
				return page([
					alert("Invalid quantity", "Enter a number greater than zero in decimal form, such as 2 or 0.5."),
					button("refresh", "Back to Inventory"),
				]);
			}

			const locationsData = s.locationsSchema.parse(await api(ctx, stored.session.token, stored.session.siteId, "/v1/locations"));
			const fromLoc = locationsData.locations.find(l => l.locationId === fromId);
			const toLoc = locationsData.locations.find(l => l.locationId === toId);
			if (!fromLoc || !toLoc) return notice("Location not found", "Location not active.");

			const skuList = s.managedSkuListSchema.parse(await api(ctx, stored.session.token, stored.session.siteId, "/v1/skus"));
			const foundSku = skuList.skus.find(s => s.inventorySkuId === skuVal);
			if (!foundSku) return notice("SKU not registered", "SKU not registered.");

			const moveIntent: LocationMoveIntent = {
				status: "preview",
				initiatingAdminId: adminId,
				commandId: crypto.randomUUID(),
				originLocationId: fromId,
				originLocationName: fromLoc.name,
				destinationLocationId: toId,
				destinationLocationName: toLoc.name,
				skuId: skuVal,
				skuDisplayName: foundSku.displayName,
				quantity: { value: qtyVal, unit: foundSku.unit },
				expiresAt: Date.now() + 5 * 60 * 1000,
			};

			const cas = await ctx.kv.compareAndSet(LOC_MOVE_KEY, existingIntentRecord?.revision ?? null, moveIntent);
			if (!cas.applied) return notice("Location move changed", "Reload to prepare move.");
			return await render(ctx, adminId);
		}

		if (interaction.type === "form_submit" && interaction.action_id === "register_sku") {
			const stored = await readSession(ctx);
			if (!stored || stored.session.phase !== "token" || stored.session.expiresAt <= Date.now()) return render(ctx, adminId);
			const existing = await ctx.kv.getVersioned<unknown>(SKU_REG_KEY);
			if (existing) {
				const prior = s.registrationIntentSchema.safeParse(existing.value);
				if (!prior.success) return notice("SKU registration requires its originating administrator", "Resolve the preserved registration request first.");
				requireOriginatingAdministrator(prior.data.initiatingAdminId, adminId);
				return notice("SKU registration pending", "Retry or resolve the existing registration before replacing it.");
			}
			const unit = s.unit.parse(interaction.values.unit ?? "each");
			const sku = s.registrationField.safeParse(interaction.values?.sku);
			const displayName = s.registrationField.safeParse(interaction.values?.display_name);
			if (!sku.success || !displayName.success) {
				const labels = !sku.success && !displayName.success ? "Visible Commerce SKU and Display name" : !sku.success ? "Visible Commerce SKU" : "Display name";
				return page([
					alert("Check the SKU details", `Use 1 to 200 characters for ${labels}.`),
					registrationForm(sku.data, displayName.data, unit),
					button("refresh", "Back to Inventory"),
				]);
			}
			const pending: RegistrationIntent = {
				status: "pending",
				initiatingAdminId: adminId,
				commandId: crypto.randomUUID(),
				sku: sku.data,
				displayNameIfNew: displayName.data,
				unit,
			};
			const saved = await ctx.kv.compareAndSet(SKU_REG_KEY, null, pending);
			if (!saved.applied) return render(ctx, adminId);
			return await executeRegistration(ctx, adminId, stored.session.token, stored.session.siteId, pending.commandId);
		}

		if (interaction.type === "form_submit" && interaction.action_id === "preview_opening_balance") {
			const stored = await readSession(ctx);
			if (!stored || stored.session.phase !== "token" || stored.session.expiresAt <= Date.now()) return render(ctx, adminId);
			const existing = await ctx.kv.getVersioned<unknown>(OPEN_KEY);
			const admittedRevision = existing?.revision ?? null;
			if (existing) {
				const prior = s.openingIntentSchema.safeParse(existing.value);
				if (!prior.success) return notice("Opening stock requires its originating administrator", "Resolve the preserved opening-stock request first.");
				requireOriginatingAdministrator(prior.data.initiatingAdminId, adminId);
				if (prior.data.status === "pending") return notice("Initial stock pending", "Retry or resolve the existing initial-stock command first.");
			}
			const locationsData = s.locationsSchema.parse(await api(ctx, stored.session.token, stored.session.siteId, "/v1/locations"));
			if (!locationsData.locations.some(l => l.locationId === interaction.values.location_id)) return notice("Location not found", "The selected location is not active in this inventory operation.");
			const eligibility = s.openingEligibilitySchema.parse(await api(ctx, stored.session.token, stored.session.siteId, "/v1/stock/opening/eligibility?sku_id=" + encodeURIComponent(interaction.values.sku_id) + "&location_id=" + encodeURIComponent(interaction.values.location_id)));
			if (eligibility.sku.inventorySkuId !== interaction.values.sku_id || eligibility.key.skuId !== interaction.values.sku_id || eligibility.key.locationId !== interaction.values.location_id || eligibility.location.locationId !== interaction.values.location_id) return notice("Initial stock unavailable", "The authoritative SKU or location identity did not match the request.");
			if (eligibility.eligibility !== "eligible" || eligibility.hasStockHistory) return notice("Initial stock unavailable", "This SKU-location has physical stock history, including zero balances. Review it as an adjustment.");
			let previewRaw: unknown;
			try {
				previewRaw = await api(ctx, stored.session.token, stored.session.siteId, "/v1/stock/opening/preview", {
					locationId: interaction.values.location_id,
					skuId: interaction.values.sku_id,
					quantity: { value: interaction.values.quantity_value, unit: eligibility.sku.unit },
					reason: { code: "physical_count", note: "Set Initial Stock after reviewing the authoritative SKU-location history" },
					references: [],
				});
			} catch (err) {
				if (!isStockPreviewInputError(err)) throw err;
				return await render(ctx, adminId, {
					kind: "opening", locationId: eligibility.key.locationId, skuId: eligibility.key.skuId,
					quantity: draftText(interaction.values.quantity_value),
				});
			}
			const preview = s.openingPreviewSchema.parse(previewRaw);
			if (preview.effect.onHandDelta.unit !== eligibility.sku.unit || preview.effect.skuId !== eligibility.key.skuId ||
				preview.context.locationId !== eligibility.key.locationId || preview.context.poolId !== eligibility.key.poolId ||
				preview.context.siteId !== stored.session.siteId) return notice("Inventory identity changed", SITE_IDENTITY_DESC);
			const command: OpeningCommand = {
				schema: CMD_SCHEMA,
				commandId: crypto.randomUUID(),
				type: "stock.opening_balance",
				context: preview.context,
				payload: { skuId: preview.effect.skuId, quantity: preview.effect.onHandDelta },
				reason: preview.reason,
				references: preview.references,
				expectedVersions: [{ skuId: preview.effect.skuId, locationId: preview.context.locationId, version: preview.effect.balanceBefore.version }],
			};
			const next: OpeningIntent = { status: "preview", initiatingAdminId: adminId, preview, command, expiresAt: Date.parse(preview.confirmation.expiresAt) };
			await ctx.kv.compareAndSet(OPEN_KEY, admittedRevision, next);
			return await render(ctx, adminId);
		}

		// Handle preview stock adjustment form submission
		if (interaction.type === "form_submit" && interaction.action_id === "preview_adjustment") {
			const stored = await readSession(ctx);
			if (!stored || stored.session.phase !== "token" || stored.session.expiresAt <= Date.now()) return render(ctx, adminId);

			// Check if an adjustment is already pending
			const existingIntentRecord = await ctx.kv.getVersioned<unknown>(ADJ_KEY);
			if (existingIntentRecord) {
				const existingParsed = s.adjustmentIntentSchema.safeParse(existingIntentRecord.value);
				if (!existingParsed.success) return notice(ADJ_ADMIN_TITLE, ADJ_LEGACY_DESC);
				requireOriginatingAdministrator(existingParsed.data.initiatingAdminId, adminId);
				if (existingParsed.data.status === "pending") return notice("Adjustment pending", "An adjustment is currently pending confirmation. Resolve or retry the pending adjustment first.");
			}

			const locId = interaction.values.location_id ?? (await ctx.kv.get<string>("state:selected-location"));
			if (!locId) return notice("Location required", "Explicit active stock location is required.");

			const locationsData = s.locationsSchema.parse(await api(ctx, stored.session.token, stored.session.siteId, "/v1/locations"));
			const targetLocation = locationsData.locations.find(l => l.locationId === locId);
			if (!targetLocation) return notice("Location not found", "The selected location is not active in this inventory operation.");

			const skuList = s.managedSkuListSchema.parse(await api(ctx, stored.session.token, stored.session.siteId, "/v1/skus"));
			const sku = skuList.skus.find(item => item.inventorySkuId === interaction.values.sku_id);
			if (!sku) return notice("SKU not registered", "SKU not registered.");
			await setKvKey(ctx, "state:selected-location", locId);
			await setKvKey(ctx, "state:selected-sku", interaction.values.sku_id);

			let previewRaw: unknown;
			try {
				previewRaw = await api(ctx, stored.session.token, stored.session.siteId, "/v1/stock/adjust/preview", {
					locationId: locId,
					skuId: interaction.values.sku_id,
					delta: { value: interaction.values.delta_value, unit: sku.unit },
					reason: { note: interaction.values.note },
				});
			} catch (err) {
				if (err instanceof InventoryApiError && err.code === "opening_balance_required") {
					return notice("Opening balance required", "Set Initial Stock before making a stock adjustment.");
				}
				if (isStockPreviewInputError(err)) {
					return await render(ctx, adminId, {
						kind: "adjustment", locationId: targetLocation.locationId, skuId: interaction.values.sku_id,
						quantity: draftText(interaction.values.delta_value), note: draftText(interaction.values.note),
					});
				}
				throw err;
			}
			const preview = s.adjustmentPreviewSchema.parse(previewRaw);
			if (preview.effect.onHandDelta.unit !== sku.unit || preview.effect.skuId !== sku.inventorySkuId ||
				preview.context.locationId !== locId || preview.context.siteId !== stored.session.siteId) return notice("Inventory identity changed", SITE_IDENTITY_DESC);
			const commandId = crypto.randomUUID();
			const command: StockCommand = {
				schema: CMD_SCHEMA,
				commandId,
				type: "stock.adjust",
				context: {
					siteId: stored.session.siteId,
					poolId: preview.context.poolId,
					locationId: preview.context.locationId,
				},
				payload: {
					skuId: preview.effect.skuId,
					delta: preview.effect.onHandDelta,
				},
				reason: preview.reason,
				references: preview.references,
				expectedVersions: [
					{
						skuId: preview.effect.skuId,
						locationId: preview.context.locationId,
						version: preview.effect.balanceBefore.version,
					},
				],
			};
			const intent: AdjustmentIntent = {
				status: "preview",
				initiatingAdminId: adminId,
				preview,
				command,
				expiresAt: Date.parse(preview.confirmation.expiresAt),
			};
			const latestIntent = await ctx.kv.getVersioned<unknown>(ADJ_KEY);
			if (latestIntent) {
				const latestParsed = s.adjustmentIntentSchema.safeParse(latestIntent.value);
				if (!latestParsed.success) return notice(ADJ_ADMIN_TITLE, ADJ_LEGACY_DESC);
				requireOriginatingAdministrator(latestParsed.data.initiatingAdminId, adminId);
				if (latestParsed.data.status === "pending") {
					return notice("Adjustment pending", "An adjustment is currently pending confirmation.");
				}
				await ctx.kv.compareAndSet(ADJ_KEY, latestIntent.revision, intent);
			} else {
				await ctx.kv.compareAndSet(ADJ_KEY, null, intent);
			}
			return await render(ctx, adminId);
		}

		if (interaction.type === "block_action") {
			const a = interaction.action_id;
			const v = interaction.value;
			const withToken = async (fn: (token: string, siteId: string) => Promise<BlockResponse>) => {
				const s = await readSession(ctx);
				if (!s || s.session.phase !== "token" || s.session.expiresAt <= Date.now()) return render(ctx, adminId);
				return await fn(s.session.token, s.session.siteId);
			};
			if (a === "confirm_adjustment" || a === "retry_adjustment") return await withToken((t, siteId) => executeAdjustmentConfirm(ctx, adminId, t, siteId, v));
			if (a === "cancel_adjustment") { await clearIntentIfMatching(ctx, ADJ_KEY, adminId, v, ["preview"]); return render(ctx, adminId); }
			if (a === "clear_adjustment_result") { await clearIntentIfMatching(ctx, ADJ_KEY, adminId, v, ["committed", "rejected"]); return render(ctx, adminId); }
			if (a === "confirm_opening_balance" || a === "retry_opening_balance") return await withToken((t, siteId) => executeOpeningConfirm(ctx, adminId, t, siteId, v));
			if (a === "cancel_opening_balance") { await clearIntentIfMatching(ctx, OPEN_KEY, adminId, v, ["preview"]); return render(ctx, adminId); }
			if (a === "clear_opening_balance_result") { await clearIntentIfMatching(ctx, OPEN_KEY, adminId, v, ["committed", "rejected"]); return render(ctx, adminId); }
			if (a === "retry_registration") return await withToken((t, siteId) => typeof v === "string" ? executeRegistration(ctx, adminId, t, siteId, v) : render(ctx, adminId));
			if (a === "clear_registration_result") {
				const record = await ctx.kv.getVersioned<unknown>(SKU_REG_KEY);
				const parsed = s.registrationIntentSchema.safeParse(record?.value);
				if (record && parsed.success && parsed.data.commandId === v) {
					requireOriginatingAdministrator(parsed.data.initiatingAdminId, adminId);
					// Missing fields were never sent by the older plugin; invalid text fails hosted admission.
					if (parsed.data.status !== "pending" || !s.registrationFields.safeParse(parsed.data).success) {
						await ctx.kv.compareAndDelete(SKU_REG_KEY, record.revision);
					}
				}
				return render(ctx, adminId);
			}
			if (a === "confirm_location_move" || a === "retry_location_move") return await withToken((t, siteId) => executeLocationMoveConfirm(ctx, adminId, t, siteId, v));
			if (a === "cancel_location_move") { await clearIntentIfMatching(ctx, LOC_MOVE_KEY, adminId, v, ["preview"]); return render(ctx, adminId); }
			if (a === "clear_location_move_result") { await clearIntentIfMatching(ctx, LOC_MOVE_KEY, adminId, v, ["committed", "rejected"]); return render(ctx, adminId); }
		}

		if ((interaction.type === "form_submit" && (interaction.action_id === "create" || interaction.action_id === "reconnect")) || (interaction.type === "block_action" && interaction.action_id === "retry")) {
			const stored = await readSession(ctx);
			if (!stored || stored.session.phase !== "token" || stored.session.expiresAt <= Date.now()) return render(ctx, adminId);
			let intent = await ctx.kv.get<unknown>(CONN_INTENT_KEY);
			if (interaction.type === "form_submit") {
				const values = interaction.values ?? {};
				const locationName = typeof values.location_name === "string" ? values.location_name.trim() : "";
				const operationId = typeof values.operation_id === "string" ? values.operation_id.trim() : "";
				if (interaction.action_id === "create" ? locationName.length < 1 || locationName.length > 200 : operationId.length < 1) return render(ctx, adminId);
				const candidate = interaction.action_id === "create" ? { type: "create", requestId: crypto.randomUUID(), locationName } : { type: "reconnect", requestId: crypto.randomUUID(), operationId };
				if (!intent) { await ctx.kv.compareAndSet(CONN_INTENT_KEY, null, candidate); intent = await ctx.kv.get(CONN_INTENT_KEY); }
				else {
					const previous = s.intentSchema.parse(intent);
					if (previous.type !== candidate.type || JSON.stringify({ ...previous, requestId: "" }) !== JSON.stringify({ ...candidate, requestId: "" })) return notice("Connection already started", "Use Retry to resolve your original connection before changing the setup.");
				}
			} else if (!intent) {
			const result = s.statusSchema.parse(await api(ctx, stored.session.token, stored.session.siteId, "/v1/status"));
				if (result.status === "unconnected") return render(ctx, adminId);
				await ctx.kv.compareAndSet(CONN_INTENT_KEY, null, { type: "reconnect", requestId: crypto.randomUUID(), operationId: result.operation.operationId });
				intent = await ctx.kv.get(CONN_INTENT_KEY);
			}
			const frozen = s.intentSchema.parse(intent);
			activeRequestId = frozen.requestId;
			await api(ctx, stored.session.token, stored.session.siteId, "/v1/connect", frozen);
		}
		return await render(ctx, adminId);
	} catch (error) {
		if (error instanceof StoreConnectError) {
			if (error.code === "wrong_originating_admin" && ((parsed.data.type === "form_submit" && ["preview_adjustment", "preview_opening_balance", "register_sku", "preview_location_move"].includes(parsed.data.action_id)) || (parsed.data.type === "block_action" && ["confirm_adjustment", "retry_adjustment", "cancel_adjustment", "clear_adjustment_result", "confirm_opening_balance", "retry_opening_balance", "cancel_opening_balance", "clear_opening_balance_result", "retry_registration", "clear_registration_result", "confirm_location_move", "retry_location_move", "cancel_location_move", "clear_location_move_result"].includes(parsed.data.action_id)))) {
				return notice("Request belongs to another administrator", "Only the administrator who created this request can continue or change it.");
			}
			if (error.code === "wrong_originating_admin" || error.code === "connection_in_progress") {
				return notice("Connect already started", "Only the originating site administrator can continue this connection. Wait for it to finish or expire.");
			}
			if (error.code === "unbound_administrator") return notice("Administrator required", "Connect requires a signed-in site administrator.");
			if (error.code === "invalid_site_origin") return notice("Site origin unavailable", "Inventory could not use the host-configured site address. Reload Inventory or ask DinkusKit support.");
			if (error.code === "challenge_expired") return notice("Connection expired", "Start Connect again. No Inventory operation was created.");
			return unavailablePage();
		}
		if (error instanceof InventoryApiError) {
			if (error.code === "operation_not_found") {
				const saved = await ctx.kv.getVersioned<unknown>(CONN_INTENT_KEY);
				if (saved && s.intentSchema.parse(saved.value).requestId === activeRequestId) await ctx.kv.compareAndDelete(CONN_INTENT_KEY, saved.revision);
				return notice("Operation unavailable", "The selected operation is not owned by this account. Reload Inventory to select an owned operation or create a new one.");
			}
			if (error.code === "opening_balance_required") {
				return notice("Opening balance required", "Set Initial Stock before making a stock adjustment.");
			}
			if (["opening_balance_already_set", "sku_not_registered", "sku_unit_mismatch", "stale_version"].includes(error.code)) {
				return notice("Initial stock unavailable", "The authoritative stock state changed or the SKU is not eligible. Reload and inspect the stock balance.");
			}
			if (error.code === "stale_version") {
				return notice("Version changed", "Stock balance version changed. Reload Inventory to preview again.");
			}
			if (error.code === "confirmation_expired") {
				return notice("Confirmation expired", "Adjustment confirmation expired. Prepare a new adjustment.");
			}
			if (error.code === "command_id_conflict") {
				return notice("Command conflict", "Adjustment command ID was previously used with different parameters.");
			}
			return notice("Connection request rejected", "This site already has a different connection or the original request was changed. Reload Inventory to inspect its current status.");
		}
		if (error instanceof Error && error.message === "sign_in_required") {
			const stored = await readSession(ctx);
			if (stored) await ctx.settings.compareAndDelete("connectionSession", stored.revision);
			return notice("Sign in again", "Your Inventory operation is preserved. Reload Inventory to reconnect your account.");
		}
		return unavailablePage();
	}
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

class InventoryPluginRouteError extends Error {
	override name = "PluginRouteError";
	readonly code: string;
	readonly status: number;
	constructor(code: string, message: string, status: number) {
		super(`${code}: ${message}`);
		this.code = code;
		this.status = status;
	}
}

function assertStoreOnly(routeCtx: { user?: unknown }) {
	if (routeCtx.user) {
		throw new InventoryPluginRouteError("STORE_ONLY", "Only the store's own code may use this door.", 403);
	}
}

async function callHoldService(
	ctx: PluginContext,
	endpoint: string,
	payload: unknown,
): Promise<Record<string, unknown>> {
	let stored: Awaited<ReturnType<typeof readSession>>;
	try {
		stored = await readSession(ctx);
	} catch {
		throw new InventoryPluginRouteError("PROVIDER_UNAVAILABLE", "Inventory session could not be read.", 503);
	}
	if (!stored || stored.session.phase !== "token" || stored.session.expiresAt <= Date.now()) {
		throw new InventoryPluginRouteError("INVENTORY_NOT_CONNECTED", "Inventory is not connected for this store.", 409);
	}
	let response: Response;
	let body: unknown;
	try {
		({ response, body } = await fetchJson(ctx, SERVICE + endpoint, {
			method: "POST",
			headers: apiHeaders(stored.session.token, stored.session.siteId),
			body: JSON.stringify(payload),
		}));
	} catch {
		throw new InventoryPluginRouteError("PROVIDER_UNAVAILABLE", "Inventory service is unavailable.", 503);
	}
	if (!response.ok) {
		if (isPlainRecord(body)) {
			if (typeof body.code === "string" && body.code.length > 0) {
				const message = typeof body.message === "string" ? body.message : "Inventory checkout hold rejected.";
				throw new InventoryPluginRouteError(body.code, message, response.status);
			}
			if (body.error === "inventory_not_ready") {
				throw new InventoryPluginRouteError("INVENTORY_NOT_CONNECTED", "Inventory connection is not ready.", 409);
			}
		}
		if (response.status === 401) {
			throw new InventoryPluginRouteError("INVENTORY_NOT_CONNECTED", "Inventory authorization failed.", 409);
		}
		throw new InventoryPluginRouteError("PROVIDER_UNAVAILABLE", "Inventory service request failed.", 503);
	}
	if (!isPlainRecord(body) || body.ok !== true) {
		throw new InventoryPluginRouteError("PROVIDER_UNAVAILABLE", "Inventory service returned a malformed hold acknowledgement.", 502);
	}
	return body;
}

function assertHoldAckMatches(
	action: "pin" | "release" | "consume",
	body: Record<string, unknown>,
	normalized: NormalizedCheckoutHoldInput,
) {
	const receipt = body.receipt;
	if (!isPlainRecord(receipt) ||
		body.orderId !== normalized.orderId ||
		body.generation !== normalized.generation ||
		body.holdKind !== normalized.holdKind ||
		body.holdRef !== normalized.holdRef ||
		receipt.orderId !== normalized.orderId ||
		receipt.generation !== normalized.generation ||
		receipt.holdKind !== normalized.holdKind ||
		receipt.holdRef !== normalized.holdRef ||
		typeof receipt.receiptId !== "string" ||
		receipt.receiptId.length === 0) {
		throw new InventoryPluginRouteError("PROVIDER_UNAVAILABLE", "Inventory service returned a mismatched hold receipt.", 502);
	}
	if (action === "pin") {
		if (body.outcome !== "pinned" || receipt.schema !== CHECKOUT_HOLD_RECEIPT_SCHEMA || receipt.outcome !== "pinned") {
			throw new InventoryPluginRouteError("PROVIDER_UNAVAILABLE", "Inventory service returned an invalid pin acknowledgement.", 502);
		}
		return;
	}
	if (action === "consume") {
		if (body.outcome !== "consumed" || receipt.schema !== CHECKOUT_HOLD_RECEIPT_SCHEMA || receipt.outcome !== "consumed") {
			throw new InventoryPluginRouteError("PROVIDER_UNAVAILABLE", "Inventory service returned an invalid consume acknowledgement.", 502);
		}
		return;
	}
	const validRelease = body.outcome === "released" && body.notHeld === false &&
		receipt.schema === CHECKOUT_HOLD_RECEIPT_SCHEMA && receipt.outcome === "released";
	const validNotHeld = body.outcome === "not-held" && body.notHeld === true &&
		receipt.schema === CHECKOUT_HOLD_NOT_HELD_RECEIPT_SCHEMA && receipt.outcome === "not-held" && receipt.fencedPin === true;
	if (!validRelease && !validNotHeld) {
		throw new InventoryPluginRouteError("PROVIDER_UNAVAILABLE", "Inventory service returned an invalid release acknowledgement.", 502);
	}
}

async function handleHoldsCapabilities(routeCtx: { input: unknown; user?: unknown }, ctx: PluginContext) {
	assertStoreOnly(routeCtx);
	try {
		negotiateCheckoutHoldCapabilities(routeCtx.input);
	} catch (error) {
		if (error instanceof InvalidCheckoutHoldRequestError) {
			throw new InventoryPluginRouteError(
				error.code === "INVALID_HOLD_REQUEST" ? "BAD_REQUEST" : error.code,
				error.message,
				error.code === "PROTOCOL_VERSION_MISMATCH" ? 409 : 400,
			);
		}
		throw error;
	}
	const body = await callHoldService(ctx, "/v1/checkout/holds/capabilities", routeCtx.input ?? {});
	const caps = body.capabilities;
	if (body.schema !== CHECKOUT_HOLD_CAPABILITIES_SCHEMA ||
		body.protocolVersion !== CHECKOUT_HOLD_PROTOCOL_VERSION ||
		body.holdRefVersion !== CHECKOUT_HOLD_REF_VERSION ||
		body.holdRefFormat !== CHECKOUT_HOLD_REF_FORMAT ||
		body.notHeldReceiptSchema !== CHECKOUT_HOLD_NOT_HELD_RECEIPT_SCHEMA ||
		body.holdReceiptSchema !== CHECKOUT_HOLD_RECEIPT_SCHEMA ||
		!isPlainRecord(caps) ||
		caps.deterministicHoldRefs !== true ||
		caps.durableNotHeldFencing !== true ||
		caps.generationFencing !== true ||
		caps.atomicConsumptionSerialization !== true ||
		caps.supersessionGate !== "prohibit_unresolved_release") {
		throw new InventoryPluginRouteError("PROTOCOL_VERSION_MISMATCH", "Inventory service hold capabilities did not match expected protocol.", 409);
	}
	return body;
}

async function handleHoldAction(
	action: "pin" | "release" | "consume",
	routeCtx: { input: unknown; user?: unknown },
	ctx: PluginContext,
) {
	assertStoreOnly(routeCtx);
	let normalized: NormalizedCheckoutHoldInput;
	try {
		normalized = action === "pin"
			? normalizePinCheckoutHoldInput(routeCtx.input)
			: action === "release"
				? normalizeReleaseCheckoutHoldInput(routeCtx.input)
				: normalizeConsumeCheckoutHoldInput(routeCtx.input);
	} catch (error) {
		if (error instanceof InvalidCheckoutHoldRequestError) {
			throw new InventoryPluginRouteError("BAD_REQUEST", error.message, 400);
		}
		throw error;
	}
	const payload = action === "pin"
		? {
			orderId: normalized.orderId,
			generation: normalized.generation,
			holdKind: normalized.holdKind,
			holdRef: normalized.holdRef,
			operationKey: normalized.operationKey,
			...(normalized.attemptId !== null ? { attemptId: normalized.attemptId } : {}),
			...(normalized.linkedOperationId !== null ? { linkedOperationId: normalized.linkedOperationId } : {}),
		}
		: {
			orderId: normalized.orderId,
			generation: normalized.generation,
			holdKind: normalized.holdKind,
			holdRef: normalized.holdRef,
			operationKey: normalized.operationKey,
			...(normalized.attemptId !== null ? { attemptId: normalized.attemptId } : {}),
		};
	const body = await callHoldService(ctx, `/v1/checkout/holds/${action}`, payload);
	assertHoldAckMatches(action, body, normalized);
	return body;
}

const plugin: SandboxedPlugin = { routes: {
	admin: {
		permission: "plugins:manage",
		handler: async (routeCtx, ctx) => handleAdmin(routeCtx, ctx),
	},
	"holds/capabilities": {
		public: false,
		permission: "plugins:manage",
		methods: ["POST"],
		handler: async (routeCtx, ctx) => handleHoldsCapabilities(routeCtx, ctx),
	},
	"holds/pin": {
		public: false,
		permission: "plugins:manage",
		methods: ["POST"],
		handler: async (routeCtx, ctx) => handleHoldAction("pin", routeCtx, ctx),
	},
	"holds/release": {
		public: false,
		permission: "plugins:manage",
		methods: ["POST"],
		handler: async (routeCtx, ctx) => handleHoldAction("release", routeCtx, ctx),
	},
	"holds/consume": {
		public: false,
		permission: "plugins:manage",
		methods: ["POST"],
		handler: async (routeCtx, ctx) => handleHoldAction("consume", routeCtx, ctx),
	},
	"store-proof": {
		public: true,
		methods: ["GET"],
		response: "raw",
		cacheControl: "no-store",
		handler: async (routeCtx, ctx) => {
			const connectionId = schemas().connectionIdQuerySchema.safeParse(routeCtx.input);
			if (!connectionId.success) {
				return pluginResponse({ status: 404, headers: { "content-type": APP_JSON }, body: { kind: "text", value: JSON.stringify({ error: "not_found" }) } });
			}
			const receipt = await readProof(ctx, connectionId.data.connection_id);
			const active = await inspectSession(ctx);
			// Receipt creation precedes session CAS. Only the winning active transaction
			// may publish, including while concurrent starts are still in progress.
			const bound = receipt && active?.phase === "challenge"
				&& active.connectionId === receipt.connection_id
				&& active.challenge === receipt.challenge
				&& active.siteId === receipt.site_id
				&& active.siteOrigin === receipt.site_origin
				&& active.callbackUri === receipt.callback_uri
				&& active.codeChallenge === receipt.code_challenge
				&& active.expiresAt === receipt.expires_at;
			const published = bound ? publicProofFor(receipt, connectionId.data.connection_id, Date.now()) : null;
			if (!published) {
				return pluginResponse({ status: 404, headers: { "content-type": APP_JSON }, body: { kind: "text", value: JSON.stringify({ error: "not_found" }) } });
			}
			return pluginResponse({
				status: 200,
				headers: { "content-type": APP_JSON },
				body: { kind: "text", value: JSON.stringify(published) },
			});
		},
	},
} };
export default plugin;
