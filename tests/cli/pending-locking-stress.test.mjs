import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";

import { EXIT } from "../../src/cli/kernel.mjs";
import {
	PENDING_SCHEMA_V2,
	beginReplayAttempt,
	computeEnvelopeDigestV2,
	createPendingRecord,
	loadRecord,
	pendingStoreDirectory,
	settleRecord,
} from "../../src/cli/pending-store.mjs";

const ROOT = new URL("../../", import.meta.url);
const TOKEN = ["stress", "test", "token"].join("-");
const SITE_ID = "site_demo";
const POOL_ID = "pool_demo";
const LOCATION_ID = "location_north";
const CONFIRM_VALUE = ["confirm", "stress", "777"].join("_");

function makeStressRecord(commandId, endpoint) {
	const body = JSON.stringify({
		confirmation: CONFIRM_VALUE,
		command: {
			schema: "dinkuskit.inventory.command/v1",
			commandId,
			type: "stock.adjust",
			context: { siteId: SITE_ID, poolId: POOL_ID, locationId: LOCATION_ID },
			payload: { skuId: "sku_keychain", delta: { value: "-1", unit: "each" } },
			reason: { note: "Concurrency stress" },
			references: [],
			expectedVersions: [{ skuId: "sku_keychain", locationId: LOCATION_ID, version: "8" }],
		},
	});
	const record = {
		schema: PENDING_SCHEMA_V2,
		state: "pending",
		commandId,
		command: "stock.adjust",
		endpoint,
		path: "/v1/stock/adjust/confirm",
		context: { siteId: SITE_ID, poolId: POOL_ID, locationId: LOCATION_ID },
		body,
		createdAt: "2026-01-01T12:00:00.000Z",
	};
	record.digest = computeEnvelopeDigestV2(record);
	return record;
}

function spawnCliResolve(stateHome, endpoint, commandId) {
	return new Promise((resolve) => {
		const child = spawn(
			process.execPath,
			[new URL("bin/dinkus-inventory.mjs", ROOT).pathname, "--site", SITE_ID, "--endpoint", endpoint, "commands", "resolve", commandId, "--json"],
			{
				env: {
					...process.env,
					HOME: stateHome,
					XDG_STATE_HOME: stateHome,
					XDG_CONFIG_HOME: join(stateHome, "xdg"),
					DINKUS_INVENTORY_TOKEN: TOKEN,
				},
				stdio: ["ignore", "pipe", "pipe"],
			},
		);
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (chunk) => { stdout += chunk; });
		child.stderr.on("data", (chunk) => { stderr += chunk; });
		child.on("exit", (code, signal) => resolve({ code, signal, stdout, stderr }));
	});
}

test("D11/D12/D22: >= 20 competing OS processes resolve concurrently with crash/SIGKILL recovery and zero torn reads", async (t) => {
	const stateHome = mkdtempSync(join(tmpdir(), "inv-stress-"));
	t.after(() => rmSync(stateHome, { recursive: true, force: true }));

	let postCount = 0;
	const server = createServer((req, res) => {
		let body = "";
		req.on("data", (chunk) => { body += chunk; });
		req.on("end", () => {
			postCount += 1;
			const parsed = JSON.parse(body);
			// Mix transient 503s early and 200 committed to exercise retry + settlement contention.
			if (postCount <= 3) {
				res.writeHead(503, { "content-type": "application/json" });
				res.end(JSON.stringify({ error: "service_unavailable" }));
				return;
			}
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({
				outcome: "committed",
				commandId: parsed.command.commandId,
				receipt: { receiptId: `rcpt_stress_${parsed.command.commandId}` },
			}));
		});
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(() => server.close());
	const endpoint = `http://127.0.0.1:${server.address().port}`;

	const commandId = "cmd_stress24procs01";
	const env = { XDG_STATE_HOME: stateHome };
	const record = makeStressRecord(commandId, endpoint);
	await createPendingRecord(env, record);

	const storeDir = pendingStoreDirectory(env);
	const recordFile = join(storeDir, `${commandId}.json`);
	if (process.platform !== "win32") {
		assert.equal(statSync(recordFile).mode & 0o777, 0o600, "pending record must have 0o600 permissions");
	}

	// 1. Spawn a holder process that acquires the lock and gets SIGKILLed mid-critical-section.
	const lockPath = join(storeDir, `${commandId}.lock`);
	const victim = spawn(
		process.execPath,
		[
			"--input-type=module",
			"-e",
			`import { DatabaseSync } from "node:sqlite";
			const db = new DatabaseSync(${JSON.stringify(lockPath)});
			db.exec("BEGIN EXCLUSIVE");
			process.stdout.write("LOCKED\\n");
			setInterval(() => {}, 1000);`,
		],
		{ stdio: ["ignore", "pipe", "pipe"] },
	);
	await new Promise((resolve, reject) => {
		victim.stdout.on("data", (chunk) => {
			if (chunk.toString().includes("LOCKED")) resolve();
		});
		victim.on("exit", (code) => reject(new Error(`victim exited early: ${code}`)));
	});

	// While victim holds the lock, a short-timeout resolve must fail retryably (never steal lock or fallback).
	await assert.rejects(
		() => beginReplayAttempt(env, commandId, { endpoint, siteId: SITE_ID }, { timeoutMs: 40 }),
		(err) => err.code === "pending_store_locked" && err.exit === EXIT.unavailable,
	);

	// Kill victim with SIGKILL without manual lock cleanup.
	victim.kill("SIGKILL");
	await new Promise((resolve) => victim.on("exit", resolve));

	// 2. Launch 24 competing OS processes + a concurrent reader polling the JSON file continuously.
	let stopPolling = false;
	const tornReads = [];
	const pollPromise = (async () => {
		while (!stopPolling) {
			try {
				const raw = readFileSync(recordFile, "utf8");
				const parsed = JSON.parse(raw);
				if (parsed.commandId !== commandId) tornReads.push("wrong commandId");
			} catch (err) {
				tornReads.push(err.message);
			}
			await new Promise((r) => setTimeout(r, 2));
		}
	})();

	const workers = Array.from({ length: 24 }, () => spawnCliResolve(stateHome, endpoint, commandId));
	const results = await Promise.all(workers);
	stopPolling = true;
	await pollPromise;

	assert.deepEqual(tornReads, [], "concurrent readers must never observe torn JSON");

	// All 24 processes either exited 0 (committed) or 3 (early 503 before commit); re-running resolve converges all to committed.
	for (const res of results) {
		assert.ok(res.code === EXIT.ok || res.code === EXIT.unavailable, `unexpected exit ${res.code}: ${res.stderr}`);
		const doc = JSON.parse(res.stdout.trim());
		if (res.code === EXIT.ok) {
			assert.equal(doc.outcome, "committed");
			assert.equal(doc.receipt.receiptId, `rcpt_stress_${commandId}`);
		} else {
			assert.equal(doc.outcome, "unknown");
		}
	}

	const finalRecord = await loadRecord(env, commandId);
	assert.equal(finalRecord.state, "closed");
	assert.equal(finalRecord.terminal.outcome, "committed");
	assert.equal(finalRecord.terminal.receiptId, `rcpt_stress_${commandId}`);
	if (process.platform !== "win32") {
		assert.equal(statSync(recordFile).mode & 0o777, 0o600);
	}
	// Verify closed record converges identically with zero additional POSTs.
	const afterPostCount = postCount;
	const verify = await spawnCliResolve(stateHome, endpoint, commandId);
	assert.equal(verify.code, EXIT.ok);
	assert.equal(postCount, afterPostCount);
});

test("D11/D12: exclusive creation rejects duplicate commandId and unavailable locking refuses unsafe fallback", async (t) => {
	const stateHome = mkdtempSync(join(tmpdir(), "inv-excl-"));
	t.after(() => rmSync(stateHome, { recursive: true, force: true }));
	const env = { XDG_STATE_HOME: stateHome };
	const id = "cmd_exclusivetest1";
	const record = makeStressRecord(id, "https://inventory.example.test");
	await createPendingRecord(env, record);
	await assert.rejects(
		() => createPendingRecord(env, record),
		(err) => err.code === "command_already_exists" && err.exit === EXIT.contract,
	);

	// Hold lock in external process, verify settleRecord fails retryably without modifying record.
	const lockPath = join(pendingStoreDirectory(env), `${id}.lock`);
	const holder = spawn(
		process.execPath,
		[
			"--input-type=module",
			"-e",
			`import { DatabaseSync } from "node:sqlite";
			const db = new DatabaseSync(${JSON.stringify(lockPath)});
			db.exec("BEGIN EXCLUSIVE");
			process.stdout.write("HELD\\n");
			setInterval(() => {}, 1000);`,
		],
		{ stdio: ["ignore", "pipe", "pipe"] },
	);
	t.after(() => { try { holder.kill("SIGKILL"); } catch {} });
	await new Promise((resolve) => holder.stdout.on("data", (d) => { if (d.toString().includes("HELD")) resolve(); }));

	await assert.rejects(
		() => settleRecord(env, record, { kind: "committed", receipt: { receiptId: "rcpt_should_wait" } }, { timeoutMs: 40 }),
		(err) => err.code === "pending_store_locked" && err.exit === EXIT.unavailable,
	);
	const stillPending = await loadRecord(env, id);
	assert.equal(stillPending.state, "pending");
});
