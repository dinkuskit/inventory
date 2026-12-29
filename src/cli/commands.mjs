// Command implementations for dinkus-inventory. Each one calls the hosted
// Inventory API through the shared client and shapes the result for the kernel.
import { randomBytes } from "node:crypto";
import { CliError, EXIT, createHttp, usageError } from "./kernel.mjs";
import {
	CANONICAL_CONFIRM_PATHS,
	COMMAND_SCHEMA,
	PENDING_SCHEMA_V2,
	assertCommandId,
	assertConnectionMatchesRecord,
	beginReplayAttempt,
	computeEnvelopeDigestV2,
	createPendingRecord,
	loadRecord,
	reloadTerminalIfClosed,
	settleRecord,
} from "./pending-store.mjs";
import { TOKEN_ENV, createInventoryClient, readyContext, resolveConnection } from "../client/inventory-client.mjs";

const CONFIRMATION_GATE = new Set([
	"confirmation_expired",
	"confirmation_mismatch",
	"confirmation_already_used",
	"confirmation_not_found",
	"unauthorized_context",
]);
// Refusals that never prove a command-level terminal outcome on their own
// (whether on an initial send or a replay) must keep contested records pending.
const AMBIGUOUS_GATE_REFUSALS = new Set(["confirmation_expired", "confirmation_already_used"]);

// ---------------------------------------------------------------------------
// Formatting helpers

const quantity = (value) => (value && typeof value === "object" ? `${value.value} ${value.unit}` : String(value ?? ""));

function table(headers, rows) {
	if (rows.length === 0) return "(none)";
	const widths = headers.map((header, index) => Math.max(header.length, ...rows.map((row) => String(row[index] ?? "").length)));
	const line = (cells) => cells.map((cell, index) => String(cell ?? "").padEnd(widths[index])).join("  ").trimEnd();
	return [line(headers), ...rows.map(line)].join("\n");
}

function contextLine(context) {
	return Object.entries(context)
		.filter(([, value]) => value !== undefined)
		.map(([key, value]) => `${key}=${value}`)
		.join(" ");
}

export function planned(what) {
	return async () => {
		throw new CliError("not_implemented", `Not available: ${what}`, { exit: EXIT.failure });
	};
}

// ---------------------------------------------------------------------------
// Reads

export async function status(ctx) {
	const client = createInventoryClient(ctx);
	const result = await client.status();
	const context = { siteId: client.connection.siteId, poolId: result.operation?.poolId };
	const clientVersion = ctx.spec.version;
	const human = [`client: ${ctx.spec.name} ${clientVersion}`, `status: ${result.status}`, ...(context.poolId ? [`pool: ${context.poolId}`] : [])].join("\n");
	return {
		context,
		data: { clientVersion, connection: result },
		human,
		plain: [[["clientVersion", clientVersion], ["status", result.status], ["poolId", context.poolId ?? ""]]],
	};
}

async function readContext(ctx) {
	const client = createInventoryClient(ctx);
	const context = await readyContext(client, { poolId: ctx.config.resolve("pool") });
	return { client, context };
}

const locationRow = (location) => [location.locationId, location.name, location.status];
const locationRecord = (location) => [["locationId", location.locationId], ["name", location.name], ["status", location.status]];

export async function locationsList(ctx) {
	const { client, context } = await readContext(ctx);
	const { locations = [] } = await client.locations();
	return {
		context,
		data: { locations },
		human: table(["LOCATION", "NAME", "STATUS"], locations.map(locationRow)),
		plain: locations.map(locationRecord),
	};
}

export async function locationsShow(ctx) {
	const { client, context } = await readContext(ctx);
	const { locations = [] } = await client.locations();
	const location = locations.find((entry) => entry.locationId === ctx.args["location-id"]);
	if (!location) throw new CliError("location_not_found", `No active location ${ctx.args["location-id"]} in pool ${context.poolId}.`);
	return { context: { ...context, locationId: location.locationId }, data: location, human: table(["LOCATION", "NAME", "STATUS"], [locationRow(location)]), plain: [locationRecord(location)] };
}

const skuRow = (sku) => [sku.inventorySkuId, sku.sku, sku.displayName, sku.unit];
const skuRecord = (sku) => [["inventorySkuId", sku.inventorySkuId], ["sku", sku.sku], ["displayName", sku.displayName], ["unit", sku.unit]];

export async function skusList(ctx) {
	const { client, context } = await readContext(ctx);
	const { skus = [] } = await client.skus();
	return { context, data: { skus }, human: table(["SKU ID", "SKU", "NAME", "UNIT"], skus.map(skuRow)), plain: skus.map(skuRecord) };
}

export async function skusShow(ctx) {
	const { client, context } = await readContext(ctx);
	const { skus = [] } = await client.skus();
	const id = ctx.args["sku-id"];
	const sku = skus.find((entry) => entry.inventorySkuId === id || entry.sku === id);
	if (!sku) throw new CliError("sku_not_registered", `SKU ${id} is not registered in pool ${context.poolId}.`);
	return { context, data: sku, human: table(["SKU ID", "SKU", "NAME", "UNIT"], [skuRow(sku)]), plain: [skuRecord(sku)] };
}

const STOCK_HEADERS = ["SKU ID", "LOCATION", "ON HAND", "RESERVED", "AVAILABLE", "EXPECTED", "IN TRANSIT", "VERSION"];

function stockRows(skuId, response) {
	if (response.balance) {
		const balance = response.balance.outcome === "found" ? response.balance.balance : undefined;
		if (!balance) return [];
		return [{ skuId, locationId: balance.locationId, onHand: balance.onHand, reserved: balance.reserved, available: balance.available, expected: balance.expected, inTransit: balance.inTransit, version: balance.version }];
	}
	const stock = response.stock;
	if (!stock || stock.outcome !== "found") return [];
	return stock.locations.map((location) => ({ skuId, locationId: location.locationId, ...location.stock }));
}

const stockTableRow = (row) => [row.skuId, row.locationId, quantity(row.onHand), quantity(row.reserved), quantity(row.available), quantity(row.expected), quantity(row.inTransit), row.version ?? ""];

function stockTableRows(skuId, response, locations) {
	const aggregate = response.stock;
	const rows = locations.map(stockTableRow);
	if (aggregate?.outcome === "found" && aggregate.scope?.kind === "all_locations") {
		rows.unshift(stockTableRow({ skuId, locationId: "All locations", ...aggregate.stock }));
	}
	return rows;
}

const stockRecord = (row) => [
	["skuId", row.skuId],
	["locationId", row.locationId],
	["onHand", row.onHand?.value],
	["reserved", row.reserved?.value],
	["available", row.available?.value],
	["expected", row.expected?.value],
	["inTransit", row.inTransit?.value],
	["unit", row.onHand?.unit],
	["version", row.version ?? ""],
];

async function requireActiveStockLocation(client, context, locationId) {
	if (locationId === undefined) return;
	const { locations = [] } = await client.locations();
	if (!locations.some((location) => location.locationId === locationId && location.status === "active")) {
		throw new CliError("location_not_found", `No active location ${locationId} in pool ${context.poolId}.`);
	}
}

async function readDisplayStock(client, context, skuId, locationId) {
	const response = await client.stock(skuId, locationId);
	if (locationId === undefined || response.balance?.outcome !== "not_found") return response;

	// A stored balance is not required for registered stock to appear. The eligibility read verifies the active
	// location and SKU together and supplies the registered unit (or a balance if one now exists).
	const initial = await client.openingEligibility(skuId, locationId);
	const { key, sku, location } = initial;
	if (key?.poolId !== context.poolId || key?.skuId !== skuId || key?.locationId !== locationId ||
		sku?.inventorySkuId !== skuId || location?.status !== "active" || location?.locationId !== locationId) {
		throw new CliError("invalid_response", "Stock eligibility did not match the requested SKU and location.", { exit: EXIT.contract });
	}
	if (initial.balance) return { balance: { ...response.balance, outcome: "found", balance: initial.balance } };
	if (initial.balance !== null || initial.eligibility !== "eligible" || initial.hasStockHistory !== false || typeof sku.unit !== "string" || !sku.unit) {
		throw new CliError("invalid_response", "Stock eligibility did not confirm an uncounted SKU.", { exit: EXIT.contract });
	}
	const zero = { value: "0", unit: sku.unit };
	return { balance: { ...response.balance, outcome: "found", balance: {
		...key, onHand: zero, reserved: zero, outgoingTransferCommitted: zero, available: zero, expected: zero, inTransit: zero,
		version: "0", hasStockHistory: false,
	} } };
}

export async function stockShow(ctx) {
	const { client, context } = await readContext(ctx);
	const skuId = ctx.args["sku-id"];
	const locationId = ctx.config.resolve("location");
	await requireActiveStockLocation(client, context, locationId);
	const response = await readDisplayStock(client, context, skuId, locationId);
	const rows = stockRows(skuId, response);
	if (rows.length === 0) throw new CliError("stock_not_found", `No stock record for ${skuId}${locationId ? ` at ${locationId}` : ""}.`);
	return { context: { ...context, locationId }, data: response.balance ?? response.stock, human: table(STOCK_HEADERS, stockTableRows(skuId, response, rows)), plain: rows.map(stockRecord) };
}

export async function stockList(ctx) {
	const { client, context } = await readContext(ctx);
	const locationId = ctx.config.resolve("location");
	await requireActiveStockLocation(client, context, locationId);
	const { skus = [] } = await client.skus();
	const rows = [];
	const humanRows = [];
	for (const { inventorySkuId: skuId } of skus) {
		const response = await readDisplayStock(client, context, skuId, locationId);
		const locations = stockRows(skuId, response);
		rows.push(...locations);
		humanRows.push(...stockTableRows(skuId, response, locations));
	}
	return { context: { ...context, locationId }, data: { stock: rows }, human: table(STOCK_HEADERS, humanRows), plain: rows.map(stockRecord) };
}

export async function receiptsList(ctx) {
	const { client, context } = await readContext(ctx);
	const locationId = ctx.config.resolve("location");
	const history = await client.receipts(locationId);
	const receipts = history.receipts ?? [];
	return {
		context: { ...context, locationId },
		data: history,
		notes: history.next ? [
			"Older receipts are not shown. For a pending command, run dinkus-inventory commands resolve <command-id> with the original ID instead of submitting a replacement.",
		] : [],
		human: table(["RECEIPT", "TYPE", "COMMITTED", "COMMAND"], receipts.map((receipt) => [receipt.receiptId, receipt.type, receipt.committedAt, receipt.commandId])),
		plain: receipts.map((receipt) => [["receiptId", receipt.receiptId], ["type", receipt.type], ["committedAt", receipt.committedAt], ["commandId", receipt.commandId]]),
	};
}

// ---------------------------------------------------------------------------
// Mutations: preview, confirm, frozen envelope, awaited terminal result.

const DECIMAL = /^\d+(?:\.\d+)?$/;
const SIGNED_DECIMAL = /^[+-]?\d+(?:\.\d+)?$/;

function references(ctx) {
	return (ctx.flags.reference ?? []).map((text) => {
		const separator = text.indexOf(":");
		if (separator < 1 || separator === text.length - 1) throw usageError(`--reference "${text}" must look like <type>:<id>.`);
		return { kind: text.slice(0, separator), id: text.slice(separator + 1) };
	});
}

function mutationContext(ctx) {
	const missing = ["site", "pool", "location"].filter((name) => ctx.flags[name] === undefined);
	if (missing.length) {
		throw usageError(`Mutations need ${missing.map((name) => `--${name}`).join(", ")} on the command line; profiles and environment are not used for mutation context.`, "missing_context");
	}
	if (ctx.flags["dry-run"] && ctx.flags.confirm !== undefined) throw usageError("--dry-run and --confirm cannot be combined.");
	return { poolId: ctx.flags.pool, locationId: ctx.flags.location };
}

const newCommandId = () => `cmd_${randomBytes(16).toString("hex")}`;

const OPENING = {
	name: "stock.set-initial",
	previewPath: "/v1/stock/opening/preview",
	confirmPath: "/v1/stock/opening/confirm",
	input(ctx, locationId) {
		const value = ctx.flags.quantity;
		if (!DECIMAL.test(value)) throw usageError(`--quantity "${value}" must be a non-negative decimal such as 5 or 2.5.`);
		return {
			locationId,
			skuId: ctx.args["sku-id"],
			quantity: { value, unit: ctx.flags.unit },
			reason: { code: ctx.flags.reason, note: ctx.flags.note },
			references: references(ctx),
		};
	},
	async currentVersion(client, input) {
		const eligibility = await client.openingEligibility(input.skuId, input.locationId);
		return eligibility.balance?.version ?? "0";
	},
	command: ({ commandId, context, input, version }) => ({
		schema: COMMAND_SCHEMA,
		commandId,
		type: "stock.opening_balance",
		context,
		payload: { skuId: input.skuId, quantity: input.quantity },
		reason: input.reason,
		references: input.references,
		expectedVersions: [{ skuId: input.skuId, locationId: input.locationId, version }],
	}),
};

const ADJUST = {
	name: "stock.adjust",
	previewPath: "/v1/stock/adjust/preview",
	confirmPath: "/v1/stock/adjust/confirm",
	input(ctx, locationId) {
		const delta = ctx.flags.delta;
		if (!SIGNED_DECIMAL.test(delta) || Number(delta) === 0) throw usageError(`--delta "${delta}" must be a non-zero signed decimal such as -2 or +3.`);
		return {
			locationId,
			skuId: ctx.args["sku-id"],
			delta: { value: delta.replace(/^\+/, ""), unit: ctx.flags.unit },
			reason: { note: ctx.flags.note },
			references: references(ctx),
		};
	},
	async currentVersion(client, input) {
		const response = await client.stock(input.skuId, input.locationId);
		const version = response.balance?.outcome === "found" ? response.balance.balance.version : undefined;
		if (!version) throw new CliError("opening_balance_required", `${input.skuId} has no balance at ${input.locationId}; set initial stock first.`);
		return version;
	},
	command: ({ commandId, context, input, version }) => ({
		schema: COMMAND_SCHEMA,
		commandId,
		type: "stock.adjust",
		context,
		payload: { skuId: input.skuId, delta: input.delta },
		reason: input.reason,
		references: input.references,
		expectedVersions: [{ skuId: input.skuId, locationId: input.locationId, version }],
	}),
};

function previewHuman(context, preview) {
	const effect = preview.effect ?? {};
	const before = effect.balanceBefore ?? {};
	const after = effect.balanceAfter ?? {};
	const lines = [
		`context: ${contextLine(context)}`,
		`sku: ${effect.skuId}`,
		`on hand: ${quantity(before.onHand)} -> ${quantity(after.onHand)}`,
		`available: ${quantity(before.available)} -> ${quantity(after.available)}`,
	];
	for (const warning of preview.warnings ?? []) lines.push(`warning: ${warning.message ?? warning.code}`);
	if (preview.warning) lines.push(`warning: ${preview.warning}`);
	lines.push(`confirmation: ${preview.confirmation?.value} (expires ${preview.confirmation?.expiresAt})`);
	return lines.join("\n");
}

function recordSummary(record) {
	return { commandId: record.commandId, command: record.command, state: record.state, createdAt: record.createdAt, digest: record.digest, terminal: record.terminal ?? null };
}

// Single shared terminal-result decoder for live settlements and offline
// closed-record resolution. Preserves outcome, service code, receipt, and exit.
export function decodeTerminalResult(record, { fromResolve = false } = {}) {
	const context = record.context;
	const terminal = record.terminal;
	const summaryData = fromResolve ? { data: recordSummary(record) } : {};
	if (terminal.outcome === "committed") {
		const receipt = terminal.receipt ?? { receiptId: terminal.receiptId };
		return {
			outcome: "committed",
			context,
			commandId: record.commandId,
			receipt,
			...summaryData,
			human: `committed ${record.command} ${record.commandId}\nreceipt: ${terminal.receiptId}`,
			exit: EXIT.ok,
		};
	}
	if (terminal.outcome === "rejected") {
		return {
			outcome: "rejected",
			context,
			commandId: record.commandId,
			rejection: { code: terminal.code, ...(terminal.message !== undefined ? { message: terminal.message } : {}) },
			...summaryData,
			human: `rejected ${record.command}: ${terminal.code}${terminal.message ? ` (${terminal.message})` : ""}`,
			exit: EXIT.failure,
		};
	}
	if (terminal.outcome === "blocked") {
		throw new CliError(
			terminal.code,
			`Confirmation gate blocked ${record.command} (${terminal.code}); nothing was committed. Preview again.`,
			{
				exit: EXIT.blocked,
				outcome: "blocked",
				details: { context, document: { commandId: record.commandId, ...summaryData } },
			},
		);
	}
	if (terminal.outcome === "refused") {
		throw new CliError(
			terminal.code,
			`The service refused ${record.command} (${terminal.code}); nothing was committed.`,
			{
				exit: terminal.exit === EXIT.failure ? EXIT.failure : EXIT.blocked,
				outcome: "refused",
				details: { context, document: { commandId: record.commandId, ...summaryData } },
			},
		);
	}
	throw new CliError("envelope_corrupt", `Pending record ${record.commandId} has an unknown terminal outcome.`, { exit: EXIT.contract });
}

// Interpret the confirm response. A record closes only on an answer that
// settles this command: a canonical result naming record.commandId with the
// status the service uses for it (200 committed, 409 rejected), or a refusal
// that demonstrably occurred before any replay or command execution on a fresh
// v2 initial send. Confirmation expiry/already-used, 401/403 on replay or
// contested sends, and ambiguous errors never close a contested record.
async function terminalResult(ctx, kind, record, response, replay) {
	const { json } = response;
	const context = record.context;
	if (json?.outcome === "committed" || json?.outcome === "rejected") {
		const committed = json.outcome === "committed";
		const validReceipt = !committed || (typeof json.receipt?.receiptId === "string" && json.receipt.receiptId.length > 0);
		const validRejection = committed || (typeof json.code === "string" && json.code.length > 0);
		if (json.commandId !== record.commandId || response.status !== (committed ? 200 : 409) || !validReceipt || !validRejection) {
			const existingCommitted = await reloadTerminalIfClosed(ctx.env, record.commandId, { timeoutMs: ctx.lockTimeoutMs });
			if (existingCommitted) return decodeTerminalResult(existingCommitted, { fromResolve: replay });
			return unknownResult(record, "unmatched_result", EXIT.contract);
		}
		const resolution = committed
			? { kind: "committed", receipt: json.receipt }
			: { kind: "rejected", code: json.code, message: json.message };
		const settlement = await settleRecord(ctx.env, record, resolution, { timeoutMs: ctx.lockTimeoutMs });
		if (settlement.status === "contradiction") {
			throw new CliError(
				"contradictory_terminal_result",
				`${record.commandId} is already closed as ${settlement.record.terminal.outcome}, contradicting the late ${json.outcome} response. Existing local history was preserved; run receipts list to reconcile before taking another action.`,
				{
					exit: EXIT.contract,
					outcome: "error",
					details: { context, document: { commandId: record.commandId, existingTerminal: settlement.record.terminal } },
				},
			);
		}
		return decodeTerminalResult(settlement.record, { fromResolve: replay });
	}

	const refusal = json && typeof json.error === "string" ? json.error : undefined;
	const gate = refusal !== undefined && (response.status === 409 || response.status === 403) && CONFIRMATION_GATE.has(refusal);
	const refused = refusal !== undefined && [400, 401, 403].includes(response.status);
	if (gate || refused) {
		const exit = response.status === 400 ? EXIT.failure : EXIT.blocked;
		const definitiveInitialEligible = !AMBIGUOUS_GATE_REFUSALS.has(refusal);
		const settlement = await settleRecord(
			ctx.env,
			record,
			{
				kind: "refusal",
				code: refusal,
				outcome: gate ? "blocked" : "refused",
				exit,
				definitiveInitialEligible,
				replay,
			},
			{ timeoutMs: ctx.lockTimeoutMs },
		);
		if (settlement.status === "already_committed" || settlement.status === "already_closed") {
			return decodeTerminalResult(settlement.record, { fromResolve: replay });
		}
		if (settlement.status === "settled") {
			return decodeTerminalResult(settlement.record, { fromResolve: false });
		}
		throw new CliError(
			refusal,
			`The service refused ${replay ? "this retry of " : ""}${kind} (${refusal}). The command outcome is unresolved, so ${record.commandId} stays pending. Re-run: dinkus-inventory commands resolve ${record.commandId} or inspect receipts list.`,
			{
				exit,
				outcome: "unknown",
				details: { context, document: { commandId: record.commandId, unknown: { reason: refusal, next: `dinkus-inventory commands resolve ${record.commandId}` } } },
			},
		);
	}

	const existingCommitted = await reloadTerminalIfClosed(ctx.env, record.commandId, { timeoutMs: ctx.lockTimeoutMs });
	if (existingCommitted) return decodeTerminalResult(existingCommitted, { fromResolve: replay });
	const pending = unknownResult(record, response.json === undefined ? "malformed_response" : `http_${response.status}`, response.json === undefined ? EXIT.contract : EXIT.unavailable);
	if (replay && response.status === 409 && refusal === "inventory_not_ready") {
		pending.notes.unshift("Inventory is not ready for the account and site used for this retry. Check that you are using the original account's access token and that the site is connected to Inventory.");
	}
	return pending;
}

function unknownResult(record, reason, exit = EXIT.unavailable) {
	return {
		outcome: "unknown",
		context: record.context,
		commandId: record.commandId,
		unknown: { reason, next: `dinkus-inventory commands resolve ${record.commandId}` },
		human: `outcome=unknown commandId=${record.commandId}`,
		notes: [`The outcome is unknown. The frozen command is kept locally; run: dinkus-inventory commands resolve ${record.commandId} (or reconcile with receipts list before submitting a new command).`],
		exit,
	};
}

async function send(ctx, kind, record, connection, { replay = false } = {}) {
	assertConnectionMatchesRecord(record, connection);
	const confirmPath = CANONICAL_CONFIRM_PATHS[record.command];
	if (!confirmPath || record.path !== confirmPath) {
		throw new CliError("envelope_corrupt", `Pending record ${record.commandId} has an invalid confirm route for "${record.command}".`, { exit: EXIT.contract });
	}
	const request = createHttp({
		baseUrl: connection.endpoint,
		headers: { authorization: `Bearer ${connection.token}`, "x-inventory-site": connection.siteId },
		timeoutMs: ctx.timeoutMs,
		fetchImpl: ctx.fetchImpl,
		signal: ctx.signal,
	});
	ctx.lifecycle.sending = true;
	let response;
	try {
		response = await request("POST", confirmPath, { body: record.body });
	} catch (error) {
		if (error instanceof CliError && error.exit === EXIT.unavailable) {
			const existingCommitted = await reloadTerminalIfClosed(ctx.env, record.commandId, { timeoutMs: ctx.lockTimeoutMs });
			if (existingCommitted) return decodeTerminalResult(existingCommitted, { fromResolve: replay });
			return unknownResult(record, error.code);
		}
		throw error;
	} finally {
		ctx.lifecycle.sending = false;
	}
	return terminalResult(ctx, kind, record, response, replay);
}

async function mutate(ctx, kind) {
	const declared = mutationContext(ctx);
	const client = createInventoryClient(ctx);
	const base = await readyContext(client, { poolId: declared.poolId });
	const context = { ...base, locationId: declared.locationId };
	const input = kind.input(ctx, declared.locationId);

	if (ctx.flags["dry-run"]) {
		const preview = await client.preview(kind.previewPath, input, `Preview ${kind.name}`);
		const warnings = preview.warnings ?? (preview.warning ? [{ message: preview.warning }] : undefined);
		return { outcome: "preview", context, data: preview.effect, warnings, confirmation: preview.confirmation, human: previewHuman(context, preview) };
	}

	let confirmation;
	let version;
	if (ctx.flags.confirm !== undefined) {
		confirmation = ctx.flags.confirm;
		version = await kind.currentVersion(client, input);
	} else {
		if (ctx.flags["no-input"]) {
			throw new CliError("confirmation_required", "A real mutation with --no-input needs --confirm with the value from a fresh --dry-run.", { exit: EXIT.blocked });
		}
		const preview = await client.preview(kind.previewPath, input, `Preview ${kind.name}`);
		ctx.io.stderr.write(`${previewHuman(context, preview)}\n`);
		const answer = await ctx.prompt(`Type ${preview.confirmation.value} to commit, or anything else to cancel: `);
		if (answer !== preview.confirmation.value) {
			throw new CliError("not_confirmed", "Not confirmed; nothing was sent.", { exit: EXIT.blocked });
		}
		confirmation = preview.confirmation.value;
		version = preview.effect?.balanceBefore?.version;
	}

	const commandId = newCommandId();
	const body = JSON.stringify({ confirmation, command: kind.command({ commandId, context, input, version }) });
	const record = {
		schema: PENDING_SCHEMA_V2,
		state: "pending",
		commandId,
		command: kind.name,
		endpoint: client.connection.endpoint,
		path: CANONICAL_CONFIRM_PATHS[kind.name],
		context,
		body,
		createdAt: new Date().toISOString(),
	};
	record.digest = computeEnvelopeDigestV2(record);
	await createPendingRecord(ctx.env, record, { timeoutMs: ctx.lockTimeoutMs });
	return send(ctx, kind.name, record, client.connection, { replay: false });
}

export const setInitialStock = (ctx) => mutate(ctx, OPENING);
export const adjustStock = (ctx) => mutate(ctx, ADJUST);

// ---------------------------------------------------------------------------
// Unknown-outcome recovery

export async function commandsShow(ctx) {
	const commandId = ctx.args["command-id"];
	assertCommandId(commandId);
	const record = await loadRecord(ctx.env, commandId);
	if (!record) {
		throw new CliError("command_not_found", `No local record of ${commandId}. Service-side command lookup is not available yet.`);
	}
	const summary = recordSummary(record);
	return { context: record.context, commandId: record.commandId, data: summary, human: Object.entries(summary).map(([key, value]) => `${key}: ${typeof value === "object" && value ? JSON.stringify(value) : value}`).join("\n") };
}

export async function commandsResolve(ctx) {
	const commandId = ctx.args["command-id"];
	assertCommandId(commandId);
	const record = await loadRecord(ctx.env, commandId);
	if (!record) {
		throw new CliError("envelope_missing", `No frozen envelope for ${commandId} on this machine; replay is blocked and no new command is created.`);
	}
	if (record.state === "closed") {
		return decodeTerminalResult(record, { fromResolve: true });
	}
	const connection = resolveConnection(ctx);
	assertConnectionMatchesRecord(record, connection);
	const attempt = await beginReplayAttempt(ctx.env, commandId, connection, { timeoutMs: ctx.lockTimeoutMs });
	if (attempt.action === "missing") {
		throw new CliError("envelope_missing", `No frozen envelope for ${commandId} on this machine; replay is blocked and no new command is created.`);
	}
	if (attempt.action === "already_closed") {
		return decodeTerminalResult(attempt.record, { fromResolve: true });
	}
	return send(ctx, attempt.record.command, attempt.record, connection, { replay: true });
}
