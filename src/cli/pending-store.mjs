// Operator-local pending-command store. It holds recovery metadata only: the
// command ID, the frozen public-safe envelope and its digest, and the terminal
// reference once known. It never stores credentials or balances.
import { createHash, randomBytes } from "node:crypto";
import {
	closeSync,
	constants,
	existsSync,
	fsyncSync,
	linkSync,
	mkdirSync,
	openSync,
	readFileSync,
	renameSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { CliError, EXIT, usageError, validateEndpoint } from "./kernel.mjs";

export const COMMAND_ID_PATTERN = /^cmd_[A-Za-z0-9]{8,64}$/;
export const COMMAND_SCHEMA = "dinkuskit.inventory.command/v1";
export const PENDING_SCHEMA_V1 = "dinkuskit.inventory.cli-pending/v1";
export const PENDING_SCHEMA_V2 = "dinkuskit.inventory.cli-pending/v2";

export const CANONICAL_CONFIRM_PATHS = Object.freeze({
	"stock.set-initial": "/v1/stock/opening/confirm",
	"stock.adjust": "/v1/stock/adjust/confirm",
});

export const CANONICAL_WIRE_TYPES = Object.freeze({
	"stock.set-initial": "stock.opening_balance",
	"stock.adjust": "stock.adjust",
});

// Pinned flat array order for v2 canonical envelope digest computation.
export const ENVELOPE_DIGEST_FIELDS_V2 = Object.freeze([
	"schema",
	"commandId",
	"command",
	"endpoint",
	"path",
	"siteId",
	"poolId",
	"locationId",
	"body",
]);

const ALLOWED_RECORD_KEYS = new Set([
	"schema",
	"state",
	"commandId",
	"command",
	"endpoint",
	"path",
	"context",
	"body",
	"digest",
	"createdAt",
	"replayStarted",
	"closedAt",
	"terminal",
]);
const ALLOWED_CONTEXT_KEYS = new Set(["siteId", "poolId", "locationId"]);
const ALLOWED_BODY_KEYS = new Set(["confirmation", "command"]);
const ALLOWED_COMMAND_KEYS = new Set([
	"schema",
	"commandId",
	"type",
	"context",
	"payload",
	"reason",
	"references",
	"expectedVersions",
]);
const DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/;
const DEFAULT_LOCK_TIMEOUT_MS = 5000;

function isPlainObject(value) {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isNonEmptyString(value) {
	return typeof value === "string" && value.length > 0;
}

function corruptError(commandId, field, detail) {
	const prefix = commandId ? `Pending record ${commandId}` : "Pending record";
	return new CliError("envelope_corrupt", `${prefix} failed validation at "${field}": ${detail}`, { exit: EXIT.contract });
}

function assertExactKeys(obj, allowedSet, commandId, fieldPrefix) {
	for (const key of Object.keys(obj)) {
		if (!allowedSet.has(key)) {
			throw corruptError(commandId, `${fieldPrefix}.${key}`, "unsupported field.");
		}
	}
}

export function pendingStoreDirectory(env) {
	const stateHome = env.XDG_STATE_HOME || join(env.HOME || homedir(), ".local", "state");
	return join(stateHome, "dinkuskit", "inventory", "commands");
}

export function assertCommandId(commandId) {
	if (typeof commandId !== "string" || !COMMAND_ID_PATTERN.test(commandId)) {
		throw usageError(`"${String(commandId ?? "")}" is not a command ID.`, "invalid_command_id");
	}
}

export function digest(text) {
	return `sha256:${createHash("sha256").update(text, "utf8").digest("hex")}`;
}

export function envelopeDigestPayloadV2(record) {
	const context = isPlainObject(record?.context) ? record.context : {};
	const values = {
		schema: record?.schema ?? null,
		commandId: record?.commandId ?? null,
		command: record?.command ?? null,
		endpoint: record?.endpoint ?? null,
		path: record?.path ?? null,
		siteId: context.siteId ?? null,
		poolId: context.poolId ?? null,
		locationId: context.locationId ?? null,
		body: record?.body ?? null,
	};
	return ENVELOPE_DIGEST_FIELDS_V2.map((field) => values[field]);
}

export function computeEnvelopeDigestV2(record) {
	return digest(JSON.stringify(envelopeDigestPayloadV2(record)));
}

function recordPath(env, commandId) {
	assertCommandId(commandId);
	return join(pendingStoreDirectory(env), `${commandId}.json`);
}

function lockFilePath(env, commandId) {
	assertCommandId(commandId);
	return join(pendingStoreDirectory(env), `${commandId}.lock`);
}

export function validateTerminal(terminal, commandId) {
	if (!isPlainObject(terminal)) throw corruptError(commandId, "terminal", "must be a JSON object.");
	if (terminal.outcome === "committed") {
		assertExactKeys(terminal, new Set(["outcome", "receiptId", "receipt"]), commandId, "terminal");
		if (!isNonEmptyString(terminal.receiptId)) {
			throw corruptError(commandId, "terminal.receiptId", "must be a non-empty string.");
		}
		if (terminal.receipt !== undefined) {
			if (!isPlainObject(terminal.receipt) || terminal.receipt.receiptId !== terminal.receiptId) {
				throw corruptError(commandId, "terminal.receipt", "must match terminal.receiptId.");
			}
		}
		return;
	}
	if (terminal.outcome === "rejected") {
		assertExactKeys(terminal, new Set(["outcome", "code", "message"]), commandId, "terminal");
		if (!isNonEmptyString(terminal.code)) {
			throw corruptError(commandId, "terminal.code", "must be a non-empty string.");
		}
		if (terminal.message !== undefined && typeof terminal.message !== "string") {
			throw corruptError(commandId, "terminal.message", "must be a string.");
		}
		return;
	}
	if (terminal.outcome === "blocked") {
		assertExactKeys(terminal, new Set(["outcome", "code"]), commandId, "terminal");
		if (!isNonEmptyString(terminal.code)) {
			throw corruptError(commandId, "terminal.code", "must be a non-empty string.");
		}
		return;
	}
	if (terminal.outcome === "refused") {
		assertExactKeys(terminal, new Set(["outcome", "code", "exit"]), commandId, "terminal");
		if (!isNonEmptyString(terminal.code)) {
			throw corruptError(commandId, "terminal.code", "must be a non-empty string.");
		}
		if (terminal.exit !== undefined && terminal.exit !== EXIT.failure && terminal.exit !== EXIT.blocked) {
			throw corruptError(commandId, "terminal.exit", "must be failure or blocked exit code.");
		}
		return;
	}
	throw corruptError(commandId, "terminal.outcome", "unsupported terminal outcome.");
}

function validateParsedBody(record) {
	let parsedBody;
	try {
		parsedBody = JSON.parse(record.body);
	} catch {
		throw corruptError(record.commandId, "body", "is not valid JSON.");
	}
	if (!isPlainObject(parsedBody)) {
		throw corruptError(record.commandId, "body", "must be a JSON object.");
	}
	assertExactKeys(parsedBody, ALLOWED_BODY_KEYS, record.commandId, "body");
	if (!isNonEmptyString(parsedBody.confirmation)) {
		throw corruptError(record.commandId, "body.confirmation", "must be a non-empty string.");
	}
	const command = parsedBody.command;
	if (!isPlainObject(command)) {
		throw corruptError(record.commandId, "body.command", "must be a JSON object.");
	}
	assertExactKeys(command, ALLOWED_COMMAND_KEYS, record.commandId, "body.command");
	if (command.schema !== COMMAND_SCHEMA) {
		throw corruptError(record.commandId, "body.command.schema", "unexpected command schema.");
	}
	if (command.commandId !== record.commandId) {
		throw corruptError(record.commandId, "body.command.commandId", "does not match record.commandId.");
	}
	if (command.type !== CANONICAL_WIRE_TYPES[record.command]) {
		throw corruptError(record.commandId, "body.command.type", "does not match record.command.");
	}
	if (!isPlainObject(command.context)) {
		throw corruptError(record.commandId, "body.command.context", "must be a JSON object.");
	}
	assertExactKeys(command.context, ALLOWED_CONTEXT_KEYS, record.commandId, "body.command.context");
	for (const key of ALLOWED_CONTEXT_KEYS) {
		if (!isNonEmptyString(command.context[key]) || command.context[key] !== record.context[key]) {
			throw corruptError(record.commandId, `body.command.context.${key}`, `does not match record.context.${key}.`);
		}
	}
	if (!isPlainObject(command.payload) || !isNonEmptyString(command.payload.skuId)) {
		throw corruptError(record.commandId, "body.command.payload.skuId", "must be a non-empty string.");
	}
	if (record.command === "stock.set-initial") {
		assertExactKeys(command.payload, new Set(["skuId", "quantity"]), record.commandId, "body.command.payload");
		if (!isPlainObject(command.payload.quantity) || !isNonEmptyString(command.payload.quantity.value) || !isNonEmptyString(command.payload.quantity.unit)) {
			throw corruptError(record.commandId, "body.command.payload.quantity", "must include value and unit strings.");
		}
		assertExactKeys(command.payload.quantity, new Set(["value", "unit"]), record.commandId, "body.command.payload.quantity");
		if (!isPlainObject(command.reason) || !isNonEmptyString(command.reason.code) || typeof command.reason.note !== "string") {
			throw corruptError(record.commandId, "body.command.reason", "must include code and note strings.");
		}
		assertExactKeys(command.reason, new Set(["code", "note"]), record.commandId, "body.command.reason");
	} else {
		assertExactKeys(command.payload, new Set(["skuId", "delta"]), record.commandId, "body.command.payload");
		if (!isPlainObject(command.payload.delta) || !isNonEmptyString(command.payload.delta.value) || !isNonEmptyString(command.payload.delta.unit)) {
			throw corruptError(record.commandId, "body.command.payload.delta", "must include value and unit strings.");
		}
		assertExactKeys(command.payload.delta, new Set(["value", "unit"]), record.commandId, "body.command.payload.delta");
		if (!isPlainObject(command.reason) || typeof command.reason.note !== "string") {
			throw corruptError(record.commandId, "body.command.reason", "must include note string.");
		}
		assertExactKeys(command.reason, new Set(["note"]), record.commandId, "body.command.reason");
	}
	if (!Array.isArray(command.references)) {
		throw corruptError(record.commandId, "body.command.references", "must be an array.");
	}
	for (const [index, ref] of command.references.entries()) {
		if (!isPlainObject(ref) || !isNonEmptyString(ref.kind) || !isNonEmptyString(ref.id)) {
			throw corruptError(record.commandId, `body.command.references[${index}]`, "must include kind and id strings.");
		}
		assertExactKeys(ref, new Set(["kind", "id"]), record.commandId, `body.command.references[${index}]`);
	}
	if (!Array.isArray(command.expectedVersions) || command.expectedVersions.length < 1) {
		throw corruptError(record.commandId, "body.command.expectedVersions", "must be a non-empty array.");
	}
	for (const [index, entry] of command.expectedVersions.entries()) {
		if (!isPlainObject(entry) || !isNonEmptyString(entry.skuId) || entry.locationId !== record.context.locationId || !isNonEmptyString(entry.version)) {
			throw corruptError(record.commandId, `body.command.expectedVersions[${index}]`, "must match locationId and include skuId and version.");
		}
		assertExactKeys(entry, new Set(["skuId", "locationId", "version"]), record.commandId, `body.command.expectedVersions[${index}]`);
	}
}

export function validateEnvelopeRecord(raw, expectedCommandId) {
	if (!isPlainObject(raw)) {
		throw corruptError(expectedCommandId, "record", "must be a JSON object.");
	}
	assertExactKeys(raw, ALLOWED_RECORD_KEYS, expectedCommandId, "record");
	if (raw.schema !== PENDING_SCHEMA_V1 && raw.schema !== PENDING_SCHEMA_V2) {
		throw corruptError(expectedCommandId, "schema", "unsupported pending record schema.");
	}
	if (raw.state !== "pending" && raw.state !== "closed") {
		throw corruptError(expectedCommandId, "state", "must be pending or closed.");
	}
	if (!isNonEmptyString(raw.commandId) || !COMMAND_ID_PATTERN.test(raw.commandId)) {
		throw corruptError(expectedCommandId, "commandId", "does not match command ID grammar.");
	}
	if (expectedCommandId !== undefined && raw.commandId !== expectedCommandId) {
		throw corruptError(expectedCommandId, "commandId", "does not match requested command ID.");
	}
	if (!isNonEmptyString(raw.command) || !Object.hasOwn(CANONICAL_CONFIRM_PATHS, raw.command)) {
		throw corruptError(raw.commandId, "command", "unsupported command type.");
	}
	if (!isNonEmptyString(raw.endpoint)) {
		throw corruptError(raw.commandId, "endpoint", "must be a non-empty URL string.");
	}
	let canonicalEndpoint;
	try {
		canonicalEndpoint = validateEndpoint(raw.endpoint, "record.endpoint");
	} catch {
		throw corruptError(raw.commandId, "endpoint", "must be a valid HTTPS or loopback URL without credentials, query, or fragment.");
	}
	if (canonicalEndpoint !== raw.endpoint) {
		throw corruptError(raw.commandId, "endpoint", "must match canonical endpoint format.");
	}
	if (raw.path !== CANONICAL_CONFIRM_PATHS[raw.command]) {
		throw corruptError(raw.commandId, "path", "does not match canonical confirm route.");
	}
	if (!isPlainObject(raw.context)) {
		throw corruptError(raw.commandId, "context", "must be a JSON object.");
	}
	assertExactKeys(raw.context, ALLOWED_CONTEXT_KEYS, raw.commandId, "context");
	for (const key of ALLOWED_CONTEXT_KEYS) {
		if (!isNonEmptyString(raw.context[key])) {
			throw corruptError(raw.commandId, `context.${key}`, "must be a non-empty string.");
		}
	}
	if (!isNonEmptyString(raw.body)) {
		throw corruptError(raw.commandId, "body", "must be a non-empty string.");
	}
	if (!isNonEmptyString(raw.digest) || !DIGEST_PATTERN.test(raw.digest)) {
		throw corruptError(raw.commandId, "digest", "must be a sha256 hex digest.");
	}
	const expectedDigest = raw.schema === PENDING_SCHEMA_V1 ? digest(raw.body) : computeEnvelopeDigestV2(raw);
	if (raw.digest !== expectedDigest) {
		throw corruptError(raw.commandId, "digest", "does not match frozen envelope.");
	}
	if (!isNonEmptyString(raw.createdAt)) {
		throw corruptError(raw.commandId, "createdAt", "must be a non-empty timestamp.");
	}
	if (raw.replayStarted !== undefined && typeof raw.replayStarted !== "boolean") {
		throw corruptError(raw.commandId, "replayStarted", "must be a boolean.");
	}
	if (raw.state === "closed") {
		if (!isNonEmptyString(raw.closedAt)) {
			throw corruptError(raw.commandId, "closedAt", "must be a non-empty timestamp when closed.");
		}
		validateTerminal(raw.terminal, raw.commandId);
	} else if (raw.closedAt !== undefined || raw.terminal !== undefined) {
		throw corruptError(raw.commandId, "terminal", "must not be set while pending.");
	}
	validateParsedBody(raw);
	return raw;
}

function readRecordFileSync(path, commandId) {
	let text;
	try {
		text = readFileSync(path, "utf8");
	} catch (error) {
		if (error?.code === "ENOENT") return undefined;
		throw error;
	}
	let parsed;
	try {
		parsed = JSON.parse(text);
	} catch {
		throw corruptError(commandId, "record", "contains malformed JSON.");
	}
	return validateEnvelopeRecord(parsed, commandId);
}

function fsyncDirectorySync(directory) {
	let fd;
	try {
		fd = openSync(directory, "r");
		fsyncSync(fd);
	} catch (error) {
		// Windows and some filesystems do not permit opening directories for fsync.
		if (!["EISDIR", "EACCES", "EINVAL", "EPERM", "ENOTSUP"].includes(error?.code)) throw error;
	} finally {
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch {}
		}
	}
}

function atomicWriteSync(directory, targetPath, record, { exclusive = false } = {}) {
	if (exclusive && existsSync(targetPath)) {
		throw new CliError("command_already_exists", `Pending record ${record.commandId} already exists.`, { exit: EXIT.contract });
	}
	const tempPath = `${targetPath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
	const payload = `${JSON.stringify(record, null, 2)}\n`;
	let fd;
	try {
		fd = openSync(tempPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
		writeFileSync(fd, payload, "utf8");
		fsyncSync(fd);
		closeSync(fd);
		fd = undefined;
		if (exclusive) {
			try {
				linkSync(tempPath, targetPath);
				unlinkSync(tempPath);
			} catch (linkError) {
				if (linkError?.code === "EEXIST") {
					throw new CliError("command_already_exists", `Pending record ${record.commandId} already exists.`, { exit: EXIT.contract });
				}
				if (!["EXDEV", "EPERM", "ENOTSUP"].includes(linkError?.code)) throw linkError;
				if (existsSync(targetPath)) {
					throw new CliError("command_already_exists", `Pending record ${record.commandId} already exists.`, { exit: EXIT.contract });
				}
				renameSync(tempPath, targetPath);
			}
		} else {
			renameSync(tempPath, targetPath);
		}
		fsyncDirectorySync(directory);
	} catch (error) {
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch {}
		}
		try {
			unlinkSync(tempPath);
		} catch {}
		throw error;
	}
}

// Crash-released cross-process advisory lock using SQLite's OS pager lock
// (POSIX fcntl byte-range lock on macOS/Linux, Win32 LockFileEx on Windows).
// The stable .lock file is never unlinked while held and never bypassed on contention.
function withCommandLock(env, commandId, fn, { timeoutMs = DEFAULT_LOCK_TIMEOUT_MS } = {}) {
	assertCommandId(commandId);
	const directory = pendingStoreDirectory(env);
	const path = recordPath(env, commandId);
	const lockPath = lockFilePath(env, commandId);
	mkdirSync(directory, { recursive: true, mode: 0o700 });
	let lockFd;
	try {
		lockFd = openSync(lockPath, constants.O_WRONLY | constants.O_CREAT, 0o600);
	} finally {
		if (lockFd !== undefined) closeSync(lockFd);
	}

	let db;
	let locked = false;
	try {
		db = new DatabaseSync(lockPath, { timeout: timeoutMs });
		db.exec("BEGIN EXCLUSIVE");
		locked = true;
	} catch (error) {
		if (db) {
			try {
				db.close();
			} catch {}
		}
		throw new CliError(
			"pending_store_locked",
			`Pending record ${commandId} is locked by another process or locking is unavailable (${error?.message ?? "locked"}). Retry shortly.`,
			{ exit: EXIT.unavailable },
		);
	}

	try {
		const result = fn({ directory, path });
		if (result && typeof result.then === "function") {
			throw new TypeError("Pending store lock critical section must remain synchronous (no async HTTP I/O inside lock).");
		}
		return result;
	} finally {
		if (locked) {
			try {
				db.exec("COMMIT");
			} catch {}
		}
		try {
			db.close();
		} catch {}
	}
}

function assertSameImmutableEnvelope(current, attempted) {
	const mismatches = [];
	for (const field of ["schema", "commandId", "command", "endpoint", "path", "body", "digest"]) {
		if (current[field] !== attempted[field]) mismatches.push(field);
	}
	for (const key of ALLOWED_CONTEXT_KEYS) {
		if (current.context[key] !== attempted.context[key]) mismatches.push(`context.${key}`);
	}
	if (mismatches.length > 0) {
		throw corruptError(attempted.commandId, mismatches[0], "on-disk envelope changed unexpectedly.");
	}
}

function connectionMismatchError(commandId, field, expected, actual) {
	return new CliError(
		field === "endpoint" ? "endpoint_mismatch" : "site_mismatch",
		`Pending record ${commandId} targets a different ${field} ("${expected}") than the active trusted profile ("${actual}"). Select or restore the matching trusted profile (--profile, --endpoint, --site, DINKUS_INVENTORY_ENDPOINT, or user config) before resolving.`,
		{ exit: EXIT.blocked },
	);
}

export function assertConnectionMatchesRecord(record, connection) {
	if (record.endpoint !== connection.endpoint) {
		throw connectionMismatchError(record.commandId, "endpoint", record.endpoint, connection.endpoint);
	}
	if (record.context.siteId !== connection.siteId) {
		throw connectionMismatchError(record.commandId, "context.siteId", record.context.siteId, connection.siteId);
	}
}

export async function loadRecord(env, commandId) {
	const path = recordPath(env, commandId);
	return readRecordFileSync(path, commandId);
}

export async function createPendingRecord(env, record, lockOptions) {
	validateEnvelopeRecord(record, record?.commandId);
	return withCommandLock(env, record.commandId, ({ directory, path }) => {
		atomicWriteSync(directory, path, record, { exclusive: true });
		return record;
	}, lockOptions);
}

export async function beginReplayAttempt(env, commandId, connection, lockOptions) {
	return withCommandLock(env, commandId, ({ directory, path }) => {
		const record = readRecordFileSync(path, commandId);
		if (!record) return { action: "missing" };
		if (record.state === "closed") return { action: "already_closed", record };
		assertConnectionMatchesRecord(record, connection);
		if (record.schema === PENDING_SCHEMA_V2 && record.replayStarted !== true) {
			const updated = { ...record, replayStarted: true };
			atomicWriteSync(directory, path, updated);
			return { action: "replay", record: updated };
		}
		return { action: "replay", record };
	}, lockOptions);
}

export async function settleRecord(env, attemptedRecord, resolution, lockOptions) {
	return withCommandLock(env, attemptedRecord.commandId, ({ directory, path }) => {
		const current = readRecordFileSync(path, attemptedRecord.commandId);
		if (!current) {
			throw corruptError(attemptedRecord.commandId, "record", "disappeared before settlement.");
		}
		assertSameImmutableEnvelope(current, attemptedRecord);

		if (resolution.kind === "committed") {
			if (current.state === "closed") {
				if (current.terminal.outcome === "committed" && current.terminal.receiptId === resolution.receipt.receiptId) {
					return { status: "settled", record: current, deduplicated: true };
				}
				return { status: "contradiction", record: current, incoming: resolution };
			}
			const updated = {
				...current,
				state: "closed",
				closedAt: new Date().toISOString(),
				terminal: {
					outcome: "committed",
					receiptId: resolution.receipt.receiptId,
					receipt: resolution.receipt,
				},
			};
			atomicWriteSync(directory, path, updated);
			return { status: "settled", record: updated, deduplicated: false };
		}

		if (resolution.kind === "rejected") {
			if (current.state === "closed") {
				if (current.terminal.outcome === "committed") {
					return { status: "already_committed", record: current };
				}
				if (current.terminal.outcome === "rejected" && current.terminal.code === resolution.code) {
					return { status: "settled", record: current, deduplicated: true };
				}
				return { status: "contradiction", record: current, incoming: resolution };
			}
			const terminal = { outcome: "rejected", code: resolution.code };
			if (typeof resolution.message === "string") terminal.message = resolution.message;
			const updated = {
				...current,
				state: "closed",
				closedAt: new Date().toISOString(),
				terminal,
			};
			atomicWriteSync(directory, path, updated);
			return { status: "settled", record: updated, deduplicated: false };
		}

		if (resolution.kind === "refusal") {
			if (current.state === "closed") {
				if (current.terminal.outcome === "committed") {
					return { status: "already_committed", record: current };
				}
				return { status: "already_closed", record: current };
			}
			const canCloseInitial =
				resolution.definitiveInitialEligible === true &&
				resolution.replay === false &&
				current.schema === PENDING_SCHEMA_V2 &&
				current.replayStarted !== true;
			if (!canCloseInitial) {
				return { status: "kept_pending", record: current };
			}
			const terminal = { outcome: resolution.outcome, code: resolution.code };
			if (resolution.outcome === "refused" && resolution.exit !== undefined) {
				terminal.exit = resolution.exit;
			}
			const updated = {
				...current,
				state: "closed",
				closedAt: new Date().toISOString(),
				terminal,
			};
			atomicWriteSync(directory, path, updated);
			return { status: "settled", record: updated };
		}

		throw new TypeError(`Unknown settlement resolution kind: ${resolution?.kind}`);
	}, lockOptions);
}

export async function reloadTerminalIfClosed(env, commandId, lockOptions) {
	return withCommandLock(env, commandId, ({ path }) => {
		const current = readRecordFileSync(path, commandId);
		return current?.state === "closed" ? current : undefined;
	}, lockOptions);
}
