import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";
import { readFile } from "node:fs/promises";
import {
	STORE_CONNECT_CLIENT_ID,
	canonicalizeSiteOrigin,
} from "../../service/src/features/store-connect/index.ts";
import { createAccountConnections } from "../../service/src/features/hosted-onboarding/index.ts";

const require = createRequire(import.meta.url);

test("store-connect public entry does not expose protocol internals", async () => {
	const entry = await import("../../service/src/features/store-connect/index.ts");
	assert.equal(typeof entry.canonicalizeSiteOrigin, "function");
	assert.equal(typeof entry.createPkcePair, "function");
	assert.equal(entry.STORE_CONNECT_CLIENT_ID, STORE_CONNECT_CLIENT_ID);
	assert.equal(Object.hasOwn(entry, "bytesToBase64Url"), false);
	assert.equal(canonicalizeSiteOrigin("https://shop.example.com"), "https://shop.example.com");
});

test("package root composes the store-connect public entry", async () => {
	const root = await import("../../service/src/index.ts");
	assert.equal(root.STORE_CONNECT_CLIENT_ID, STORE_CONNECT_CLIENT_ID);
	assert.equal(typeof root.createAccountConnections, "function");
	assert.equal(typeof createAccountConnections, "function");
});

test("Registry surface requires host administration and has no Connect or public routes", async () => {
	const source = await readFile(new URL("../../src/plugin.ts", import.meta.url), "utf8");
	assert.match(source, /permission:\s*"plugins:manage"/);
	assert.match(source, /user\?\.id/);
	const manifest = await readFile(new URL("../../emdash-plugin.jsonc", import.meta.url), "utf8");
	assert.doesNotMatch(source + manifest, /store-proof|public:\s*true|network:request|dinkuskit\.com|connectionSession|react|@cloudflare\/kumo/i);
	assert.doesNotMatch(source, /oauth\/device_authorization/);
	assert.doesNotMatch(source, /device_code/);
	void require;
});
