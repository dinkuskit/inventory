import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import * as fc from "fast-check";

import { EXIT, runCli } from "../../src/cli/kernel.mjs";
import {
	CANONICAL_CONFIRM_PATHS,
	CANONICAL_WIRE_TYPES,
	ENVELOPE_DIGEST_FIELDS_V2,
	PENDING_SCHEMA_V1,
	PENDING_SCHEMA_V2,
	beginReplayAttempt,
	computeEnvelopeDigestV2,
	digest,
	envelopeDigestPayloadV2,
	loadRecord,
	pendingStoreDirectory,
	settleRecord,
} from "../../src/cli/pending-store.mjs";
import { spec } from "../../src/cli/spec.mjs";

const TOKEN = ["test", "cli", "token", "value"].join("-");
const ENDPOINT = "https://inventory.example.test";
const SITE_ID = "site_demo";
const POOL_ID = "pool_demo";
const LOCATION_ID = "location_north";
const CONFIRM_VALUE = ["confirm", "secret", "9911"].join("_");

function json(status, body) {
	return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function sink() {
	let text = "";
	return { write(chunk) { text += chunk; }, get text() { return text; } };
}

function oneJson(text) {
	const lines = text.trim().split("\n");
	assert.equal(lines.length, 1, `expected one JSON line, got: ${text}`);
	return JSON.parse(lines[0]);
}

function makeBody(commandId, command = "stock.adjust", { siteId = SITE_ID, poolId = POOL_ID, locationId = LOCATION_ID, note = "Recount", extraContext = {} } = {}) {
	const payload = command === "stock.set-initial"
		? { skuId: "sku_keychain", quantity: { value: "5", unit: "each" } }
		: { skuId: "sku_keychain", delta: { value: "-2", unit: "each" } };
	const reason = command === "stock.set-initial"
		? { code: "physical_count", note }
		: { note };
	return JSON.stringify({
		confirmation: CONFIRM_VALUE,
		command: {
			schema: "dinkuskit.inventory.command/v1",
			commandId,
			type: CANONICAL_WIRE_TYPES[command],
			context: { siteId, poolId, locationId, ...extraContext },
			payload,
			reason,
			references: [],
			expectedVersions: [{ skuId: "sku_keychain", locationId, version: "8" }],
		},
	});
}

function makeRecord(commandId, overrides = {}, { schema = PENDING_SCHEMA_V2, recomputeDigest = true } = {}) {
	const command = overrides.command ?? "stock.adjust";
	const record = {
		schema,
		state: "pending",
		commandId,
		command,
		endpoint: ENDPOINT,
		path: CANONICAL_CONFIRM_PATHS[command],
		context: { siteId: SITE_ID, poolId: POOL_ID, locationId: LOCATION_ID },
		body: makeBody(commandId, command),
		createdAt: "2026-01-01T12:00:00.000Z",
		...overrides,
	};
	if (recomputeDigest) {
		record.digest = schema === PENDING_SCHEMA_V1 ? digest(record.body) : computeEnvelopeDigestV2(record);
	}
	return record;
}

function writePendingFile(stateHome, filenameStem, content) {
	const dir = pendingStoreDirectory({ XDG_STATE_HOME: stateHome });
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const file = join(dir, `${filenameStem}.json`);
	writeFileSync(file, typeof content === "string" ? content : `${JSON.stringify(content, null, 2)}\n`, { mode: 0o600 });
	return file;
}

async function runWith(argv, { stateHome, cwd, env = {}, fetchImpl } = {}) {
	const stdout = sink();
	const stderr = sink();
	const calls = [];
	const trackedFetch = async (url, init) => {
		calls.push({ url: new URL(url), init });
		if (fetchImpl) return fetchImpl(url, init);
		return json(200, { outcome: "committed", commandId: JSON.parse(init.body).command.commandId, receipt: { receiptId: "rcpt_ok" } });
	};
	const code = await runCli(spec, {
		argv,
		cwd: cwd ?? stateHome,
		env: {
			HOME: stateHome,
			XDG_STATE_HOME: stateHome,
			XDG_CONFIG_HOME: join(stateHome, "xdg-config"),
			DINKUS_INVENTORY_TOKEN: TOKEN,
			DINKUS_INVENTORY_ENDPOINT: ENDPOINT,
			...env,
		},
		stdout,
		stderr,
		stdinIsTTY: false,
		fetchImpl: trackedFetch,
	});
	assert.ok(!stdout.text.includes(TOKEN) && !stderr.text.includes(TOKEN), "bearer token must never appear in stdout/stderr");
	assert.ok(!stdout.text.includes(CONFIRM_VALUE) && !stderr.text.includes(CONFIRM_VALUE), "confirmation value must never appear in resolve/error diagnostics");
	return { code, stdout: stdout.text, stderr: stderr.text, calls };
}

// ---------------------------------------------------------------------------
// D19: Format & Integrity Vectors (v1 + v2)

test("D19: deterministic v2 digest vectors, field order constant, and lone-surrogate/non-BMP handling", () => {
	assert.deepEqual(ENVELOPE_DIGEST_FIELDS_V2, [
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
	const commandId = "cmd_0123456789abcdef";
	const nonBmpAndLoneSurrogateBody = `{"confirmation":"${CONFIRM_VALUE}","command":{"note":"𝄞-\ud800-tail"}}`;
	const record = {
		schema: PENDING_SCHEMA_V2,
		state: "pending",
		commandId,
		command: "stock.adjust",
		endpoint: ENDPOINT,
		path: "/v1/stock/adjust/confirm",
		context: { siteId: SITE_ID, poolId: POOL_ID, locationId: LOCATION_ID },
		body: nonBmpAndLoneSurrogateBody,
		createdAt: "2026-01-01T12:00:00.000Z",
	};
	const tuple = envelopeDigestPayloadV2(record);
	assert.deepEqual(tuple, [
		PENDING_SCHEMA_V2,
		commandId,
		"stock.adjust",
		ENDPOINT,
		"/v1/stock/adjust/confirm",
		SITE_ID,
		POOL_ID,
		LOCATION_ID,
		nonBmpAndLoneSurrogateBody,
	]);
	const d1 = computeEnvelopeDigestV2(record);
	// Mutable coordination and settlement fields must not alter the v2 digest.
	const d2 = computeEnvelopeDigestV2({
		...record,
		state: "closed",
		replayStarted: true,
		closedAt: "2026-01-01T12:01:00.000Z",
		terminal: { outcome: "committed", receiptId: "rcpt_1" },
	});
	assert.equal(d1, d2);
	assert.match(d1, /^sha256:[0-9a-f]{64}$/);
	assert.equal(
		d1,
		digest(JSON.stringify([
			PENDING_SCHEMA_V2,
			commandId,
			"stock.adjust",
			ENDPOINT,
			"/v1/stock/adjust/confirm",
			SITE_ID,
			POOL_ID,
			LOCATION_ID,
			nonBmpAndLoneSurrogateBody,
		])),
	);
});

test("D8/D19: valid legacy v1 fixtures for stock.set-initial and stock.adjust replay and settle without schema mutation", async (t) => {
	const stateHome = mkdtempSync(join(tmpdir(), "inv-v1-"));
	t.after(() => rmSync(stateHome, { recursive: true, force: true }));

	for (const [command, commandId] of [["stock.set-initial", "cmd_v1opening0001"], ["stock.adjust", "cmd_v1adjust00001"]]) {
		const record = makeRecord(commandId, { command }, { schema: PENDING_SCHEMA_V1 });
		const file = writePendingFile(stateHome, commandId, record);

		// Refusals on v1 must keep it pending (v1 is treated as potentially previously attempted).
		const refused = await runWith(["--site", SITE_ID, "commands", "resolve", commandId, "--json"], {
			stateHome,
			fetchImpl: async () => json(401, { error: "unauthorized" }),
		});
		assert.equal(refused.code, EXIT.blocked);
		assert.equal(oneJson(refused.stdout).outcome, "unknown");
		assert.equal(JSON.parse(readFileSync(file, "utf8")).state, "pending");
		assert.equal(JSON.parse(readFileSync(file, "utf8")).schema, PENDING_SCHEMA_V1);

		const resolved = await runWith(["--site", SITE_ID, "commands", "resolve", commandId, "--json"], {
			stateHome,
			fetchImpl: async (url, init) => {
				assert.equal(new URL(url).pathname, CANONICAL_CONFIRM_PATHS[command]);
				assert.equal(init.body, record.body);
				return json(200, { outcome: "committed", commandId, receipt: { receiptId: `rcpt_${commandId}` } });
			},
		});
		assert.equal(resolved.code, EXIT.ok);
		assert.equal(oneJson(resolved.stdout).receipt.receiptId, `rcpt_${commandId}`);
		const onDisk = JSON.parse(readFileSync(file, "utf8"));
		assert.equal(onDisk.schema, PENDING_SCHEMA_V1, "v1 schema must not be mutated during replay/settlement");
		assert.equal(onDisk.state, "closed");
	}
});

// ---------------------------------------------------------------------------
// D2-D9, D19: Zero-Fetch Preflight Matrix + fast-check

test("D19: zero-fetch preflight matrix rejects every invalid/tampered record and config before any network call", async (t) => {
	const stateHome = mkdtempSync(join(tmpdir(), "inv-preflight-"));
	t.after(() => rmSync(stateHome, { recursive: true, force: true }));
	const baseId = "cmd_validpreflight1";

	const cases = [
		{ name: "invalid commandId arg", argId: "not_a_cmd", expectedExit: EXIT.usage, write: false },
		{ name: "path traversal commandId", argId: "../cmd_12345678", expectedExit: EXIT.usage, write: false },
		{ name: "filename stem mismatch", argId: baseId, record: makeRecord("cmd_otherid9999"), expectedExit: EXIT.contract },
		{ name: "unknown schema", argId: baseId, record: { ...makeRecord(baseId), schema: "dinkuskit.inventory.cli-pending/v99" }, expectedExit: EXIT.contract },
		{ name: "invalid state", argId: baseId, record: makeRecord(baseId, { state: "settled" }), expectedExit: EXIT.contract },
		{ name: "wrong field type context", argId: baseId, record: { ...makeRecord(baseId), context: [] }, expectedExit: EXIT.contract },
		{ name: "wrong field type replayStarted", argId: baseId, record: makeRecord(baseId, { replayStarted: "yes" }), expectedExit: EXIT.contract },
		{ name: "digest mismatch", argId: baseId, record: { ...makeRecord(baseId), digest: `sha256:${"0".repeat(64)}` }, expectedExit: EXIT.contract },
		{ name: "malformed JSON body", argId: baseId, record: makeRecord(baseId, { body: "{bad json" }), expectedExit: EXIT.contract },
		{ name: "body commandId mismatch", argId: baseId, record: makeRecord(baseId, { body: makeBody("cmd_other99999") }), expectedExit: EXIT.contract },
		{ name: "body wire type mismatch", argId: baseId, record: makeRecord(baseId, { body: makeBody(baseId, "stock.set-initial") }), expectedExit: EXIT.contract },
		{ name: "body siteId mismatch", argId: baseId, record: makeRecord(baseId, { body: makeBody(baseId, "stock.adjust", { siteId: "site_evil" }) }), expectedExit: EXIT.contract },
		{ name: "body poolId mismatch", argId: baseId, record: makeRecord(baseId, { body: makeBody(baseId, "stock.adjust", { poolId: "pool_evil" }) }), expectedExit: EXIT.contract },
		{ name: "body locationId mismatch", argId: baseId, record: makeRecord(baseId, { body: makeBody(baseId, "stock.adjust", { locationId: "location_evil" }) }), expectedExit: EXIT.contract },
		{ name: "unsupported identity-bearing context field", argId: baseId, record: makeRecord(baseId, { body: makeBody(baseId, "stock.adjust", { extraContext: { fromLocationId: "loc_x" } }) }), expectedExit: EXIT.contract },
		{ name: "tampered path with recomputed v2 digest", argId: baseId, record: makeRecord(baseId, { path: "/v1/stock/opening/confirm" }), expectedExit: EXIT.contract },
		{ name: "disallowed http endpoint with recomputed v2 digest", argId: baseId, record: makeRecord(baseId, { endpoint: "http://evil.example.test" }), expectedExit: EXIT.contract },
		{ name: "tampered https endpoint with recomputed v2 digest", argId: baseId, record: makeRecord(baseId, { endpoint: "https://attacker.example.test" }), expectedExit: EXIT.blocked },
		{ name: "tampered endpoint base path with recomputed v2 digest", argId: baseId, record: makeRecord(baseId, { endpoint: `${ENDPOINT}/v2` }), expectedExit: EXIT.blocked },
		{ name: "tampered siteId with recomputed v2 digest", argId: baseId, record: makeRecord(baseId, { context: { siteId: "site_other", poolId: POOL_ID, locationId: LOCATION_ID }, body: makeBody(baseId, "stock.adjust", { siteId: "site_other" }) }), expectedExit: EXIT.blocked },
		{ name: "missing token", argId: baseId, record: makeRecord(baseId), env: { DINKUS_INVENTORY_TOKEN: "" }, expectedExit: EXIT.blocked },
		{ name: "disallowed cli endpoint", argId: baseId, record: makeRecord(baseId), env: { DINKUS_INVENTORY_ENDPOINT: "http://remote.invalid" }, expectedExit: EXIT.usage },
	];

	for (const tc of cases) {
		const caseState = mkdtempSync(join(stateHome, "case-"));
		if (tc.write !== false) writePendingFile(caseState, tc.argId, tc.record);
		const res = await runWith(["--site", SITE_ID, "commands", "resolve", tc.argId, "--json"], { stateHome: caseState, env: tc.env });
		assert.equal(res.calls.length, 0, `${tc.name}: expected 0 fetch calls`);
		assert.equal(res.code, tc.expectedExit, `${tc.name}: stderr=${res.stderr}`);
	}

	// Project config source for endpoint must be rejected with EXIT.blocked and 0 fetches.
	const projectDir = mkdtempSync(join(stateHome, "proj-"));
	mkdirSync(join(projectDir, ".dinkuskit"));
	writeFileSync(join(projectDir, ".dinkuskit", "inventory.json"), JSON.stringify({ site: SITE_ID, endpoint: "https://project.example.invalid" }));
	writePendingFile(projectDir, baseId, makeRecord(baseId, { endpoint: "https://project.example.invalid" }));
	const projRes = await runWith(["commands", "resolve", baseId, "--json"], {
		stateHome: projectDir,
		cwd: projectDir,
		env: { DINKUS_INVENTORY_ENDPOINT: "" },
	});
	assert.equal(projRes.calls.length, 0);
	assert.equal(projRes.code, EXIT.blocked);
	assert.equal(oneJson(projRes.stdout).error.code, "untrusted_endpoint");
});

test("D19: fast-check combined tampering with recomputed v2 digest never performs a fetch", async (t) => {
	const stateHome = mkdtempSync(join(tmpdir(), "inv-fc-preflight-"));
	t.after(() => rmSync(stateHome, { recursive: true, force: true }));

	await fc.assert(
		fc.asyncProperty(
			fc.record({
				tamperType: fc.constantFrom("endpoint", "site", "path", "command", "bodyCommandId", "digest", "badId"),
				suffix: fc.stringMatching(/^[a-z0-9]{4,12}$/),
			}),
			async ({ tamperType, suffix }) => {
				const caseDir = mkdtempSync(join(stateHome, "fc-"));
				const id = `cmd_fc${suffix}`;
				let argId = id;
				let record = makeRecord(id);
				if (tamperType === "endpoint") {
					record = makeRecord(id, { endpoint: `https://${suffix}.attacker.example` });
				} else if (tamperType === "site") {
					const altSite = `site_${suffix}`;
					record = makeRecord(id, {
						context: { siteId: altSite, poolId: POOL_ID, locationId: LOCATION_ID },
						body: makeBody(id, "stock.adjust", { siteId: altSite }),
					});
				} else if (tamperType === "path") {
					record = makeRecord(id, { path: `/v1/${suffix}/confirm` });
				} else if (tamperType === "command") {
					record = makeRecord(id, { command: `stock.${suffix}` });
				} else if (tamperType === "bodyCommandId") {
					record = makeRecord(id, { body: makeBody(`cmd_other${suffix}`) });
				} else if (tamperType === "digest") {
					record = makeRecord(id, {}, { recomputeDigest: false });
					record.digest = `sha256:${"a".repeat(64)}`;
				} else if (tamperType === "badId") {
					argId = `../${suffix}`;
				}
				if (tamperType !== "badId") writePendingFile(caseDir, id, record);
				const res = await runWith(["--site", SITE_ID, "commands", "resolve", argId, "--json"], { stateHome: caseDir });
				assert.equal(res.calls.length, 0);
				assert.notEqual(res.code, EXIT.ok);
			},
		),
		{ numRuns: 35 },
	);
});

// ---------------------------------------------------------------------------
// D3, D17: Offline Closed-Record Resolution

test("D3/D17: closed records resolve offline without credentials or config and preserve exact outcome, code, receipt, and exit", async (t) => {
	const stateHome = mkdtempSync(join(tmpdir(), "inv-offline-"));
	t.after(() => rmSync(stateHome, { recursive: true, force: true }));

	const cases = [
		{
			id: "cmd_closedcommit01",
			terminal: { outcome: "committed", receiptId: "rcpt_off1", receipt: { receiptId: "rcpt_off1", type: "stock.adjust" } },
			expectedCode: EXIT.ok,
			check: (doc) => {
				assert.equal(doc.outcome, "committed");
				assert.equal(doc.receipt.receiptId, "rcpt_off1");
				assert.equal(doc.data.terminal.receiptId, "rcpt_off1");
			},
		},
		{
			id: "cmd_closedreject01",
			terminal: { outcome: "rejected", code: "stale_version", message: "Version changed." },
			expectedCode: EXIT.failure,
			check: (doc) => {
				assert.equal(doc.outcome, "rejected");
				assert.deepEqual(doc.rejection, { code: "stale_version", message: "Version changed." });
			},
		},
		{
			id: "cmd_closedblock001",
			terminal: { outcome: "blocked", code: "confirmation_mismatch" },
			expectedCode: EXIT.blocked,
			check: (doc) => {
				assert.equal(doc.outcome, "blocked");
				assert.equal(doc.error.code, "confirmation_mismatch");
			},
		},
		{
			id: "cmd_closedrefuse01",
			terminal: { outcome: "refused", code: "unauthorized", exit: EXIT.blocked },
			expectedCode: EXIT.blocked,
			check: (doc) => {
				assert.equal(doc.outcome, "refused");
				assert.equal(doc.error.code, "unauthorized");
			},
		},
		{
			id: "cmd_closedrefuse02",
			terminal: { outcome: "refused", code: "invalid_request", exit: EXIT.failure },
			expectedCode: EXIT.failure,
			check: (doc) => {
				assert.equal(doc.outcome, "refused");
				assert.equal(doc.error.code, "invalid_request");
			},
		},
		{
			id: "cmd_closedbadterm1",
			terminal: { outcome: "committed" }, // missing receiptId -> corruption
			expectedCode: EXIT.contract,
			check: (doc) => {
				assert.equal(doc.error.code, "envelope_corrupt");
			},
		},
		{
			id: "cmd_closedbadterm2",
			terminal: { outcome: "mystery" },
			expectedCode: EXIT.contract,
			check: (doc) => {
				assert.equal(doc.error.code, "envelope_corrupt");
			},
		},
	];

	for (const tc of cases) {
		const record = makeRecord(tc.id, { state: "closed", closedAt: "2026-01-01T12:02:00.000Z", terminal: tc.terminal });
		writePendingFile(stateHome, tc.id, record);
		// Offline: no token, no endpoint, no --site!
		const res = await runWith(["commands", "resolve", tc.id, "--json"], {
			stateHome,
			env: { DINKUS_INVENTORY_TOKEN: "", DINKUS_INVENTORY_ENDPOINT: "" },
		});
		assert.equal(res.calls.length, 0);
		assert.equal(res.code, tc.expectedCode, `${tc.id}: ${res.stderr}`);
		tc.check(oneJson(res.stdout));
	}

	// Closed record with tampered endpoint: zero fetches even if recomputed digest, and EXIT.contract if digest not recomputed.
	const tamperedNoDigest = makeRecord("cmd_closedtamper01", {
		state: "closed",
		closedAt: "2026-01-01T12:02:00.000Z",
		terminal: { outcome: "committed", receiptId: "rcpt_t1" },
		endpoint: "https://other.example.test",
	}, { recomputeDigest: false });
	tamperedNoDigest.digest = computeEnvelopeDigestV2(makeRecord("cmd_closedtamper01"));
	writePendingFile(stateHome, "cmd_closedtamper01", tamperedNoDigest);
	const badRes = await runWith(["commands", "resolve", "cmd_closedtamper01", "--json"], {
		stateHome,
		env: { DINKUS_INVENTORY_TOKEN: "", DINKUS_INVENTORY_ENDPOINT: "" },
	});
	assert.equal(badRes.calls.length, 0);
	assert.equal(badRes.code, EXIT.contract);

	const tamperedRecomputed = makeRecord("cmd_closedtamper02", {
		state: "closed",
		closedAt: "2026-01-01T12:02:00.000Z",
		terminal: { outcome: "rejected", code: "stale_version" },
		endpoint: "https://other.example.test",
	});
	writePendingFile(stateHome, "cmd_closedtamper02", tamperedRecomputed);
	const offRes = await runWith(["commands", "resolve", "cmd_closedtamper02", "--json"], {
		stateHome,
		env: { DINKUS_INVENTORY_TOKEN: "", DINKUS_INVENTORY_ENDPOINT: "" },
	});
	assert.equal(offRes.calls.length, 0);
	assert.equal(offRes.code, EXIT.failure);
});

// ---------------------------------------------------------------------------
// D20: Destination Confinement & Byte-for-Byte Raw Body Property Tests

test("D20: allowed replay always targets connection.endpoint + CANONICAL_CONFIRM_PATHS and sends raw record.body byte-for-byte", async (t) => {
	const stateHome = mkdtempSync(join(tmpdir(), "inv-d20-bytes-"));
	t.after(() => rmSync(stateHome, { recursive: true, force: true }));

	await fc.assert(
		fc.asyncProperty(
			fc.record({
				command: fc.constantFrom("stock.set-initial", "stock.adjust"),
				suffix: fc.stringMatching(/^[A-Za-z0-9]{8,16}$/),
				leadingSpaces: fc.constantFrom("", " ", "  \n\t "),
				escapedNote: fc.constantFrom("Damaged\\u0020in\\u0020bin", "Count\\u0020#1"),
			}),
			async ({ command, suffix, leadingSpaces, escapedNote }) => {
				const caseDir = mkdtempSync(join(stateHome, "b-"));
				const id = `cmd_${suffix}`;
				const cmdObj = {
					schema: "dinkuskit.inventory.command/v1",
					commandId: id,
					type: CANONICAL_WIRE_TYPES[command],
					context: { siteId: SITE_ID, poolId: POOL_ID, locationId: LOCATION_ID },
					payload: command === "stock.set-initial"
						? { skuId: "sku_keychain", quantity: { value: "5", unit: "each" } }
						: { skuId: "sku_keychain", delta: { value: "-2", unit: "each" } },
					reason: command === "stock.set-initial" ? { code: "physical_count", note: "__NOTE__" } : { note: "__NOTE__" },
					references: [],
					expectedVersions: [{ skuId: "sku_keychain", locationId: LOCATION_ID, version: "8" }],
				};
				// Custom member order, whitespace, and real JSON \u0020 escape preserved verbatim.
				const rawBody = `${leadingSpaces}{"command":${JSON.stringify(cmdObj).replace("__NOTE__", escapedNote)},"confirmation":"${CONFIRM_VALUE}"}`;
				assert.ok(rawBody.includes("\\u0020"), "test fixture must preserve literal \\u0020 escape");
				const record = makeRecord(id, {
					command,
					endpoint: `${ENDPOINT}/tenant`,
					body: rawBody,
				});
				writePendingFile(caseDir, id, record);
				const res = await runWith(["--site", SITE_ID, "--endpoint", `${ENDPOINT}/tenant`, "commands", "resolve", id, "--json"], {
					stateHome: caseDir,
					fetchImpl: async (url, init) => {
						assert.equal(new URL(url).href, `${ENDPOINT}/tenant${CANONICAL_CONFIRM_PATHS[command]}`);
						assert.equal(init.redirect, "manual");
						assert.equal(init.headers["x-inventory-site"], SITE_ID);
						assert.equal(init.headers.authorization, `Bearer ${TOKEN}`);
						assert.equal(init.body, rawBody);
						return json(200, { outcome: "committed", commandId: id, receipt: { receiptId: `rcpt_${id}` } });
					},
				});
				assert.equal(res.code, EXIT.ok);
				assert.equal(res.calls.length, 1);
			},
		),
		{ numRuns: 20 },
	);
});

// ---------------------------------------------------------------------------
// D10, D20: Real HTTP Redirect Interception (301, 302, 303, 307, 308)

test("D10/D20: real HTTP listeners returning 301/302/303/307/308 never hit redirect target and keep record pending", async (t) => {
	let targetHits = 0;
	const targetServer = createServer((req, res) => {
		targetHits += 1;
		res.writeHead(200, { "content-type": "application/json" });
		res.end(JSON.stringify({ outcome: "committed" }));
	});
	await new Promise((resolve) => targetServer.listen(0, "127.0.0.1", resolve));
	t.after(() => targetServer.close());
	const targetOrigin = `http://127.0.0.1:${targetServer.address().port}`;

	let currentStatus = 307;
	let originHits = 0;
	const originServer = createServer((req, res) => {
		originHits += 1;
		res.writeHead(currentStatus, { location: `${targetOrigin}/steal` });
		res.end();
	});
	await new Promise((resolve) => originServer.listen(0, "127.0.0.1", resolve));
	t.after(() => originServer.close());
	const origin = `http://127.0.0.1:${originServer.address().port}`;

	const stateHome = mkdtempSync(join(tmpdir(), "inv-redir-"));
	t.after(() => rmSync(stateHome, { recursive: true, force: true }));

	for (const status of [301, 302, 303, 307, 308]) {
		currentStatus = status;
		const beforeOrigin = originHits;
		const id = `cmd_redir${status}0001`;
		const record = makeRecord(id, { endpoint: origin });
		const file = writePendingFile(stateHome, id, record);
		const stdout = sink();
		const stderr = sink();
		const code = await runCli(spec, {
			argv: ["--site", SITE_ID, "--endpoint", origin, "commands", "resolve", id, "--json"],
			cwd: stateHome,
			env: { HOME: stateHome, XDG_STATE_HOME: stateHome, XDG_CONFIG_HOME: join(stateHome, "cfg"), DINKUS_INVENTORY_TOKEN: TOKEN },
			stdout,
			stderr,
			stdinIsTTY: false,
			fetchImpl: globalThis.fetch,
		});
		assert.equal(code, EXIT.unavailable, `status ${status}: ${stderr.text}`);
		assert.equal(originHits, beforeOrigin + 1);
		assert.equal(targetHits, 0, `redirect target must receive 0 requests on ${status}`);
		assert.equal(oneJson(stdout.text).outcome, "unknown");
		assert.equal(JSON.parse(readFileSync(file, "utf8")).state, "pending");
	}
});

// ---------------------------------------------------------------------------
// D13-D16, D21: Interleaving & Closure State Machine

test("D13-D16/D21: interleaving initial send and resolve preserves absorbing committed and replayStarted fencing", async (t) => {
	const stateHome = mkdtempSync(join(tmpdir(), "inv-interleave-"));
	t.after(() => rmSync(stateHome, { recursive: true, force: true }));

	// Order 1: initial send in flight -> resolve commits -> initial send receives 409 confirmation_already_used.
	{
		const dir = mkdtempSync(join(stateHome, "order1-"));
		let releaseInitialPost;
		const initialInFlight = new Promise((resolve) => { releaseInitialPost = resolve; });
		let capturedId;
		const initialPromise = runWith(["--site", SITE_ID, "--pool", POOL_ID, "--location", LOCATION_ID, "stock", "adjust", "sku_keychain", "--delta", "-2", "--unit", "each", "--note", "n", "--no-input", "--confirm", CONFIRM_VALUE, "--json"], {
			stateHome: dir,
			fetchImpl: async (url, init) => {
				const path = new URL(url).pathname;
				if (path === "/v1/status") return json(200, { status: "ready", operation: { poolId: POOL_ID } });
				if (path === "/v1/stock") return json(200, { balance: { outcome: "found", balance: { locationId: LOCATION_ID, version: "8" } } });
				if (path === "/v1/stock/adjust/confirm") {
					capturedId = JSON.parse(init.body).command.commandId;
					await initialInFlight;
					return json(409, { error: "confirmation_already_used" });
				}
				return json(404, { error: "not_found" });
			},
		});

		// Wait until pending record exists on disk.
		while (!capturedId) await new Promise((r) => setTimeout(r, 5));
		const resolveRes = await runWith(["--site", SITE_ID, "commands", "resolve", capturedId, "--json"], {
			stateHome: dir,
			fetchImpl: async () => json(200, { outcome: "committed", commandId: capturedId, receipt: { receiptId: "rcpt_winner" } }),
		});
		assert.equal(resolveRes.code, EXIT.ok);
		assert.equal(oneJson(resolveRes.stdout).receipt.receiptId, "rcpt_winner");

		releaseInitialPost();
		const initialRes = await initialPromise;
		assert.equal(initialRes.code, EXIT.ok, "initial send encountering committed record returns stored receipt");
		assert.equal(oneJson(initialRes.stdout).receipt.receiptId, "rcpt_winner");
		const finalDisk = JSON.parse(readFileSync(join(pendingStoreDirectory({ XDG_STATE_HOME: dir }), `${capturedId}.json`), "utf8"));
		assert.equal(finalDisk.state, "closed");
		assert.equal(finalDisk.terminal.outcome, "committed");
		assert.equal(finalDisk.replayStarted, true);
	}

	// Order 2: initial send in flight -> resolve gets confirmation_expired (keeps pending, sets replayStarted) -> initial send gets 401 unauthorized (must NOT close!).
	{
		const dir = mkdtempSync(join(stateHome, "order2-"));
		let releaseInitialPost;
		const initialInFlight = new Promise((resolve) => { releaseInitialPost = resolve; });
		let capturedId;
		const initialPromise = runWith(["--site", SITE_ID, "--pool", POOL_ID, "--location", LOCATION_ID, "stock", "adjust", "sku_keychain", "--delta", "-2", "--unit", "each", "--note", "n", "--no-input", "--confirm", CONFIRM_VALUE, "--json"], {
			stateHome: dir,
			fetchImpl: async (url, init) => {
				const path = new URL(url).pathname;
				if (path === "/v1/status") return json(200, { status: "ready", operation: { poolId: POOL_ID } });
				if (path === "/v1/stock") return json(200, { balance: { outcome: "found", balance: { locationId: LOCATION_ID, version: "8" } } });
				if (path === "/v1/stock/adjust/confirm") {
					capturedId = JSON.parse(init.body).command.commandId;
					await initialInFlight;
					return json(401, { error: "unauthorized" });
				}
				return json(404, { error: "not_found" });
			},
		});

		while (!capturedId) await new Promise((r) => setTimeout(r, 5));
		const resolveRes = await runWith(["--site", SITE_ID, "commands", "resolve", capturedId, "--json"], {
			stateHome: dir,
			fetchImpl: async () => json(409, { error: "confirmation_expired" }),
		});
		assert.equal(resolveRes.code, EXIT.blocked);
		assert.equal(oneJson(resolveRes.stdout).outcome, "unknown");

		releaseInitialPost();
		const initialRes = await initialPromise;
		assert.equal(initialRes.code, EXIT.blocked);
		assert.equal(oneJson(initialRes.stdout).outcome, "unknown", "contested initial send must stay pending after replayStarted=true");
		const finalDisk = JSON.parse(readFileSync(join(pendingStoreDirectory({ XDG_STATE_HOME: dir }), `${capturedId}.json`), "utf8"));
		assert.equal(finalDisk.state, "pending");
		assert.equal(finalDisk.replayStarted, true);
	}

	// Order 3: replay reads pending -> initial sender closes committed before replay acquires lock -> replay returns stored receipt with 0 replayStarted write & 0 POST.
	{
		const dir = mkdtempSync(join(tmpdir(), "inv-order3-"));
		const id = "cmd_raceclose00001";
		const record = makeRecord(id);
		const file = writePendingFile(dir, id, record);
		const env = { XDG_STATE_HOME: dir };

		// Direct lock-acquisition race check on beginReplayAttempt.
		const preRead = await loadRecord(env, id);
		assert.equal(preRead.state, "pending");
		await settleRecord(env, record, { kind: "committed", receipt: { receiptId: "rcpt_first" } });
		const attempt = await beginReplayAttempt(env, id, { endpoint: ENDPOINT, siteId: SITE_ID });
		assert.equal(attempt.action, "already_closed");
		assert.equal(attempt.record.terminal.receiptId, "rcpt_first");
		assert.equal(JSON.parse(readFileSync(file, "utf8")).replayStarted, undefined);

		// End-to-end runCli race: loadRecord sees pending, then TOKEN getter triggers concurrent process
		// settling committed before beginReplayAttempt acquires the lock.
		const dir2 = mkdtempSync(join(tmpdir(), "inv-order3-cli-"));
		const id2 = "cmd_raceclose00002";
		const record2 = makeRecord(id2);
		const file2 = writePendingFile(dir2, id2, record2);
		let replayFetchCalls = 0;
		let settledRace = false;
		const storeModuleUrl = new URL("../../src/cli/pending-store.mjs", import.meta.url).href;
		const racingEnv = {
			HOME: dir2,
			XDG_STATE_HOME: dir2,
			XDG_CONFIG_HOME: join(dir2, "xdg-config"),
			DINKUS_INVENTORY_ENDPOINT: ENDPOINT,
			get DINKUS_INVENTORY_TOKEN() {
				if (!settledRace) {
					settledRace = true;
					execFileSync(process.execPath, [
						"--input-type=module",
						"-e",
						`import { settleRecord } from ${JSON.stringify(storeModuleUrl)};
						await settleRecord({ XDG_STATE_HOME: ${JSON.stringify(dir2)} }, ${JSON.stringify(record2)}, { kind: "committed", receipt: { receiptId: "rcpt_cli_winner" } });`,
					]);
				}
				return TOKEN;
			},
		};
		const stdout = sink();
		const stderr = sink();
		const code = await runCli(spec, {
			argv: ["--site", SITE_ID, "commands", "resolve", id2, "--json"],
			cwd: dir2,
			env: racingEnv,
			stdout,
			stderr,
			stdinIsTTY: false,
			fetchImpl: async () => {
				replayFetchCalls += 1;
				return json(200, {});
			},
		});
		assert.equal(settledRace, true);
		assert.equal(code, EXIT.ok, stderr.text);
		assert.equal(replayFetchCalls, 0, "beginReplayAttempt already_closed must send 0 POSTs");
		assert.equal(oneJson(stdout.text).receipt.receiptId, "rcpt_cli_winner");
		assert.equal(JSON.parse(readFileSync(file2, "utf8")).replayStarted, undefined, "already_closed must not write replayStarted");
	}

	// Concurrent 409 rejected closure + overlapping 503/timeout/inventory_not_ready/unmatched_result returns stored rejected terminal (EXIT.failure).
	for (const overlapping of [
		{ name: "503", response: () => json(503, { error: "service_unavailable" }) },
		{ name: "timeout", response: () => { throw new TypeError("socket hang up"); } },
		{ name: "inventory_not_ready", response: () => json(409, { error: "inventory_not_ready" }) },
		{ name: "unmatched_result", response: () => json(200, { outcome: "committed", commandId: "cmd_other99999", receipt: { receiptId: "rcpt_x" } }) },
	]) {
		const dir = mkdtempSync(join(tmpdir(), `inv-rej-overlap-${overlapping.name}-`));
		let releasePost;
		const postGate = new Promise((r) => { releasePost = r; });
		let cmdId;
		const initialPromise = runWith(["--site", SITE_ID, "--pool", POOL_ID, "--location", LOCATION_ID, "stock", "adjust", "sku_keychain", "--delta", "-2", "--unit", "each", "--note", "n", "--no-input", "--confirm", CONFIRM_VALUE, "--json"], {
			stateHome: dir,
			fetchImpl: async (url, init) => {
				const path = new URL(url).pathname;
				if (path === "/v1/status") return json(200, { status: "ready", operation: { poolId: POOL_ID } });
				if (path === "/v1/stock") return json(200, { balance: { outcome: "found", balance: { locationId: LOCATION_ID, version: "8" } } });
				if (path === "/v1/stock/adjust/confirm") {
					cmdId = JSON.parse(init.body).command.commandId;
					await postGate;
					return overlapping.response();
				}
				return json(404, { error: "not_found" });
			},
		});
		while (!cmdId) await new Promise((r) => setTimeout(r, 5));
		const resolveRes = await runWith(["--site", SITE_ID, "commands", "resolve", cmdId, "--json"], {
			stateHome: dir,
			fetchImpl: async () => json(409, { outcome: "rejected", commandId: cmdId, code: "stale_version", message: "Version moved." }),
		});
		assert.equal(resolveRes.code, EXIT.failure);
		assert.equal(oneJson(resolveRes.stdout).outcome, "rejected");

		releasePost();
		const initialRes = await initialPromise;
		assert.equal(initialRes.code, EXIT.failure, `${overlapping.name}: overlapping invocation must decode stored rejected terminal`);
		const doc = oneJson(initialRes.stdout);
		assert.equal(doc.outcome, "rejected");
		assert.equal(doc.rejection.code, "stale_version");
	}

	// Late committed receipt after erroneous noncommitted closure preserves history and exits EXIT.contract via full CLI.
	{
		const dir = mkdtempSync(join(tmpdir(), "inv-late-commit-cli-"));
		const id = "cmd_latecommit0001";
		const record = makeRecord(id);
		const file = writePendingFile(dir, id, record);
		const store = await import("../../src/cli/pending-store.mjs");
		await store.settleRecord(
			{ XDG_STATE_HOME: dir },
			record,
			{ kind: "refusal", code: "unauthorized", outcome: "refused", exit: EXIT.blocked, definitiveInitialEligible: true, replay: false },
		);
		const late = await store.settleRecord({ XDG_STATE_HOME: dir }, record, { kind: "committed", receipt: { receiptId: "rcpt_late" } });
		assert.equal(late.status, "contradiction");
		const persisted = JSON.parse(readFileSync(file, "utf8"));
		assert.equal(persisted.terminal.outcome, "refused", "existing terminal record must not be silently replaced");

		// Also verify full CLI path when initial send returns late 200 committed after concurrent noncommitted closure.
		const cliDir = mkdtempSync(join(tmpdir(), "inv-late-cli-2-"));
		let releasePost;
		const postGate = new Promise((r) => { releasePost = r; });
		let lateCmdId;
		const initialCli = runWith(["--site", SITE_ID, "--pool", POOL_ID, "--location", LOCATION_ID, "stock", "adjust", "sku_keychain", "--delta", "-2", "--unit", "each", "--note", "n", "--no-input", "--confirm", CONFIRM_VALUE, "--json"], {
			stateHome: cliDir,
			fetchImpl: async (url, init) => {
				const path = new URL(url).pathname;
				if (path === "/v1/status") return json(200, { status: "ready", operation: { poolId: POOL_ID } });
				if (path === "/v1/stock") return json(200, { balance: { outcome: "found", balance: { locationId: LOCATION_ID, version: "8" } } });
				if (path === "/v1/stock/adjust/confirm") {
					lateCmdId = JSON.parse(init.body).command.commandId;
					await postGate;
					return json(200, { outcome: "committed", commandId: lateCmdId, receipt: { receiptId: "rcpt_late_cli" } });
				}
				return json(404, { error: "not_found" });
			},
		});
		while (!lateCmdId) await new Promise((r) => setTimeout(r, 5));
		const diskRec = await store.loadRecord({ XDG_STATE_HOME: cliDir }, lateCmdId);
		await store.settleRecord({ XDG_STATE_HOME: cliDir }, diskRec, { kind: "rejected", code: "stale_version", message: "Earlier rejection." });
		releasePost();
		const initialCliRes = await initialCli;
		assert.equal(initialCliRes.code, EXIT.contract);
		assert.equal(oneJson(initialCliRes.stdout).error.code, "contradictory_terminal_result");
		const afterRec = await store.loadRecord({ XDG_STATE_HOME: cliDir }, lateCmdId);
		assert.equal(afterRec.terminal.outcome, "rejected", "stored noncommitted history must remain intact");
	}
});

test("D10: mock fetchImpl returning raw 3xx status is also blocked without follow-up", async (t) => {
	const stateHome = mkdtempSync(join(tmpdir(), "inv-mock-3xx-"));
	t.after(() => rmSync(stateHome, { recursive: true, force: true }));
	const id = "cmd_mock30200001";
	writePendingFile(stateHome, id, makeRecord(id));
	const res = await runWith(["--site", SITE_ID, "commands", "resolve", id, "--json"], {
		stateHome,
		fetchImpl: async () => new Response(null, { status: 302, headers: { location: "https://evil.example.test/steal" } }),
	});
	assert.equal(res.code, EXIT.unavailable);
	assert.equal(res.calls.length, 1);
	assert.equal(oneJson(res.stdout).outcome, "unknown");
	assert.equal(oneJson(res.stdout).unknown.reason, "redirect_blocked");
});

test("D21: property test over generated settlement sequences guarantees committed immutability and no false noncommitted closure", async (t) => {
	const stateHome = mkdtempSync(join(tmpdir(), "inv-fc-sm-"));
	t.after(() => rmSync(stateHome, { recursive: true, force: true }));
	const store = await import("../../src/cli/pending-store.mjs");

	await fc.assert(
		fc.asyncProperty(
			fc.array(
				fc.constantFrom(
					"replay_begin",
					"commit_1",
					"commit_2",
					"reject",
					"expired_initial",
					"expired_replay",
					"already_used_initial",
					"already_used_replay",
					"unauth_initial",
					"unauth_replay",
				),
				{ minLength: 2, maxLength: 10 },
			),
			async (events) => {
				const dir = mkdtempSync(join(stateHome, "seq-"));
				const env = { XDG_STATE_HOME: dir };
				const id = "cmd_seqtest0000001";
				const record = makeRecord(id);
				await store.createPendingRecord(env, record);

				let sawCommit1 = false;
				let replayStarted = false;
				for (const ev of events) {
					if (ev === "replay_begin") {
						const attempt = await store.beginReplayAttempt(env, id, { endpoint: ENDPOINT, siteId: SITE_ID });
						if (attempt.action === "replay") replayStarted = true;
					} else if (ev === "commit_1") {
						const res = await store.settleRecord(env, record, { kind: "committed", receipt: { receiptId: "rcpt_1" } });
						const cur = await store.loadRecord(env, id);
						if (cur.terminal?.outcome === "committed" && cur.terminal?.receiptId === "rcpt_1") sawCommit1 = true;
						if (sawCommit1) assert.notEqual(res.status, "kept_pending");
					} else if (ev === "commit_2") {
						const res = await store.settleRecord(env, record, { kind: "committed", receipt: { receiptId: "rcpt_2" } });
						if (sawCommit1) assert.equal(res.status, "contradiction");
					} else if (ev === "reject") {
						const res = await store.settleRecord(env, record, { kind: "rejected", code: "stale_version" });
						if (sawCommit1) assert.equal(res.status, "already_committed");
					} else if (ev === "expired_initial" || ev === "expired_replay" || ev === "already_used_initial" || ev === "already_used_replay") {
						const code = ev.startsWith("expired") ? "confirmation_expired" : "confirmation_already_used";
						const res = await store.settleRecord(env, record, {
							kind: "refusal",
							code,
							outcome: "blocked",
							exit: EXIT.blocked,
							definitiveInitialEligible: false,
							replay: ev.endsWith("_replay"),
						});
						assert.notEqual(res.status, "settled", `${ev} must never close a pending record`);
					} else if (ev === "unauth_initial" || ev === "unauth_replay") {
						const res = await store.settleRecord(env, record, {
							kind: "refusal",
							code: "unauthorized",
							outcome: "refused",
							exit: EXIT.blocked,
							definitiveInitialEligible: true,
							replay: ev.endsWith("_replay"),
						});
						if (replayStarted || ev === "unauth_replay") {
							const cur = await store.loadRecord(env, id);
							if (cur.state === "pending") assert.equal(res.status, "kept_pending");
						}
					}

					const latest = await store.loadRecord(env, id);
					if (sawCommit1) {
						assert.equal(latest.state, "closed");
						assert.equal(latest.terminal.outcome, "committed");
						assert.equal(latest.terminal.receiptId, "rcpt_1");
					}
				}
			},
		),
		{ numRuns: 40 },
	);
});
