import assert from "node:assert/strict";
import test from "node:test";
import * as zodMini from "zod/mini";
import {
	STORE_CONNECT_CLIENT_ID,
	STORE_CONNECT_MAX_LIFETIME_SECONDS,
	STORE_CONNECT_PROOF_VERSION,
	STORE_CONNECT_PROTOCOL_VERSION,
	STORE_CONNECT_SERVICE,
	challengeSessionSchema,
	legacyDeviceSessionSchema,
	proofReceiptSchema,
	startRequestSchema,
	startResponseSchema,
	storeConnectSessionSchema,
	storeConnectSchema as z,
	tokenFailureSchema,
	tokenPendingSchema,
	tokenRequestSchema,
	tokenSessionSchema,
	tokenSuccessSchema,
} from "../../src/features/store-connect/index.ts";

function assertFullParity(microSchema, zodSchema, samples, label) {
	for (const sample of samples) {
		const expected = zodSchema.safeParse(sample);
		const actual = microSchema.safeParse(sample);
		assert.equal(actual.success, expected.success, `${label}: success mismatch for ${JSON.stringify(sample)}`);
		if (expected.success && actual.success) {
			assert.deepEqual(actual.data, expected.data, `${label}: data mismatch for ${JSON.stringify(sample)}`);
		} else if (!expected.success && !actual.success) {
			assert.deepEqual(
				actual.error.issues,
				expected.error.issues,
				`${label}: full issue mismatch for ${JSON.stringify(sample)}`,
			);
		}
	}
}

test("micro-schema preserves full zod/mini issue metadata across primitives, bounds, formats, strictness, defaults, and unions", () => {
	assertFullParity(
		z.string().check(z.trim(), z.minLength(1), z.maxLength(5)),
		zodMini.string().check(zodMini.trim(), zodMini.minLength(1), zodMini.maxLength(5)),
		["  hi  ", "   ", "123456", 123, ["a"], null, undefined],
		"trimmed string",
	);

	assertFullParity(
		z.url(),
		zodMini.url(),
		["  https://shop.example.com/a  ", "not a url", 123],
		"url",
	);

	assertFullParity(
		z.iso.date(),
		zodMini.iso.date(),
		["2024-02-29", "2026-02-29", "2026-04-31", "2026-13-01", 123],
		"iso.date",
	);

	assertFullParity(
		z.number().check(z.int(), z.positive(), z.maximum(60)),
		zodMini.number().check(zodMini.int(), zodMini.positive(), zodMini.maximum(60)),
		[60, 0, 61, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53, -(2 ** 53), "5"],
		"bounded int",
	);

	assertFullParity(
		z.number().check(z.int(), z.nonnegative()),
		zodMini.number().check(zodMini.int(), zodMini.nonnegative()),
		[0, -1, 1.2],
		"nonnegative int",
	);

	assertFullParity(
		z.boolean(),
		zodMini.boolean(),
		[true, false, "true", 1],
		"boolean",
	);

	assertFullParity(
		z.array(z.string()).check(z.minLength(1)),
		zodMini.array(zodMini.string()).check(zodMini.minLength(1)),
		[["ok"], [], [1], "not-array"],
		"array minLength",
	);

	assertFullParity(
		z.array(z.string()).check(z.length(2)),
		zodMini.array(zodMini.string()).check(zodMini.length(2)),
		[["a", "b"], ["a"], ["a", "b", "c"]],
		"array exact length",
	);

	const strictMicro = z.strictObject({
		a: z.string(),
		b: z.optional(z.string()),
		c: z._default(z.array(z.string()), []),
	});
	const strictZod = zodMini.strictObject({
		a: zodMini.string(),
		b: zodMini.optional(zodMini.string()),
		c: zodMini._default(zodMini.array(zodMini.string()), []),
	});
	assertFullParity(
		strictMicro,
		strictZod,
		[{ a: "ok" }, { a: "ok", b: undefined }, { a: "ok", extra: 1 }, { a: 1, b: 2 }, null, []],
		"strictObject",
	);

	// Default arrays must not alias across parses
	const r1 = strictMicro.parse({ a: "one" });
	r1.c.push("mutated");
	assert.deepEqual(strictMicro.parse({ a: "two" }).c, []);

	assertFullParity(
		z.object({ values: z.unknown() }),
		zodMini.object({ values: zodMini.unknown() }),
		[{}, { values: undefined }, { values: 1 }],
		"nonoptional unknown",
	);

	assertFullParity(
		z.discriminatedUnion("kind", [
			z.strictObject({ kind: z.literal("a"), v: z.string() }),
			z.strictObject({ kind: z.enum(["b", "c"]), n: z.number() }),
		]),
		zodMini.discriminatedUnion("kind", [
			zodMini.strictObject({ kind: zodMini.literal("a"), v: zodMini.string() }),
			zodMini.strictObject({ kind: zodMini.enum(["b", "c"]), n: zodMini.number() }),
		]),
		[{ kind: "b", n: 3 }, { kind: "z" }, { kind: "a", v: 123 }, {}, null, []],
		"discriminatedUnion",
	);

	assertFullParity(
		z.union([z.string().check(z.minLength(2)), z.number().check(z.positive())]),
		zodMini.union([zodMini.string().check(zodMini.minLength(2)), zodMini.number().check(zodMini.positive())]),
		["ok", 5, "x", 0, true],
		"union nested errors",
	);

	assertFullParity(
		z.union([z.strictObject({ a: z.string() }), z.strictObject({ b: z.number() })]),
		zodMini.union([zodMini.strictObject({ a: zodMini.string() }), zodMini.strictObject({ b: zodMini.number() })]),
		[{ a: "ok" }, { b: 1 }, { a: 1 }, { c: 1 }, null],
		"union object branch errors",
	);
});

test("all exported store-connect schemas preserve full zod/mini validation issue parity", () => {
	const zStartReq = zodMini.strictObject({
		protocol_version: zodMini.literal(STORE_CONNECT_PROTOCOL_VERSION),
		client_id: zodMini.literal(STORE_CONNECT_CLIENT_ID),
		service: zodMini.literal(STORE_CONNECT_SERVICE),
		site_origin: zodMini.string().check(zodMini.url()),
		callback_uri: zodMini.string().check(zodMini.url()),
		code_challenge: zodMini.string().check(zodMini.trim(), zodMini.minLength(1), zodMini.maxLength(200)),
		code_challenge_method: zodMini.literal("S256"),
	});
	const zStartRes = zodMini.strictObject({
		protocol_version: zodMini.literal(STORE_CONNECT_PROTOCOL_VERSION),
		connection_id: zodMini.string().check(zodMini.trim(), zodMini.minLength(1), zodMini.maxLength(200)),
		challenge: zodMini.string().check(zodMini.trim(), zodMini.minLength(1), zodMini.maxLength(200)),
		site_id: zodMini.string().check(zodMini.trim(), zodMini.minLength(1), zodMini.maxLength(200)),
		verification_uri: zodMini.url(),
		expires_in: zodMini.number().check(zodMini.int(), zodMini.positive(), zodMini.maximum(STORE_CONNECT_MAX_LIFETIME_SECONDS)),
		expires_at: zodMini.number().check(zodMini.int(), zodMini.positive()),
		interval: zodMini.number().check(zodMini.int(), zodMini.positive(), zodMini.maximum(60)),
	});
	const zProof = zodMini.strictObject({
		version: zodMini.literal(STORE_CONNECT_PROOF_VERSION),
		connection_id: zodMini.string().check(zodMini.trim(), zodMini.minLength(1), zodMini.maxLength(200)),
		challenge: zodMini.string().check(zodMini.trim(), zodMini.minLength(1), zodMini.maxLength(200)),
		client_id: zodMini.literal(STORE_CONNECT_CLIENT_ID),
		service: zodMini.literal(STORE_CONNECT_SERVICE),
		site_id: zodMini.string().check(zodMini.trim(), zodMini.minLength(1), zodMini.maxLength(200)),
		site_origin: zodMini.string().check(zodMini.url()),
		callback_uri: zodMini.string().check(zodMini.url()),
		code_challenge: zodMini.string().check(zodMini.trim(), zodMini.minLength(1), zodMini.maxLength(200)),
		expires_at: zodMini.number().check(zodMini.int(), zodMini.positive()),
	});
	const zTokenReq = zodMini.strictObject({
		client_id: zodMini.literal(STORE_CONNECT_CLIENT_ID),
		connection_id: zodMini.string().check(zodMini.trim(), zodMini.minLength(1), zodMini.maxLength(200)),
		code_verifier: zodMini.string().check(zodMini.trim(), zodMini.minLength(43), zodMini.maxLength(128)),
	});
	const zTokenPending = zodMini.strictObject({
		error: zodMini.literal("authorization_pending"),
		interval: zodMini.optional(zodMini.number().check(zodMini.int(), zodMini.positive(), zodMini.maximum(60))),
	});
	const zTokenSuccess = zodMini.strictObject({
		access_token: zodMini.string().check(zodMini.minLength(1)),
		token_type: zodMini.literal("Bearer"),
		expires_in: zodMini.number().check(zodMini.int(), zodMini.positive()),
		site_id: zodMini.string().check(zodMini.trim(), zodMini.minLength(1), zodMini.maxLength(200)),
	});
	const zTokenFailure = zodMini.strictObject({
		error: zodMini.enum([
			"access_denied",
			"expired_token",
			"invalid_grant",
			"slow_down",
			"already_redeemed",
			"originating_admin_mismatch",
			"ownership_conflict",
			"proof_mismatch",
		]),
	});
	const zChallenge = zodMini.strictObject({
		protocolVersion: zodMini.literal(STORE_CONNECT_PROTOCOL_VERSION),
		phase: zodMini.literal("challenge"),
		connectionId: zodMini.string().check(zodMini.minLength(1)),
		challenge: zodMini.string().check(zodMini.minLength(1)),
		verificationUri: zodMini.string().check(zodMini.url()),
		expiresAt: zodMini.number().check(zodMini.int(), zodMini.positive()),
		interval: zodMini.number().check(zodMini.int(), zodMini.positive()),
		nextPoll: zodMini.number().check(zodMini.int(), zodMini.nonnegative()),
		codeVerifier: zodMini.string().check(zodMini.minLength(43), zodMini.maxLength(128)),
		initiatingAdminId: zodMini.string().check(zodMini.minLength(1), zodMini.maxLength(200)),
		siteId: zodMini.string().check(zodMini.minLength(1), zodMini.maxLength(200)),
		siteOrigin: zodMini.string().check(zodMini.url()),
		callbackUri: zodMini.string().check(zodMini.url()),
		codeChallenge: zodMini.string().check(zodMini.minLength(1)),
	});
	const zTokenSession = zodMini.strictObject({
		phase: zodMini.literal("token"),
		protocolVersion: zodMini.literal(STORE_CONNECT_PROTOCOL_VERSION),
		token: zodMini.string().check(zodMini.minLength(1)),
		siteId: zodMini.string().check(zodMini.minLength(1), zodMini.maxLength(200)),
		expiresAt: zodMini.number().check(zodMini.int(), zodMini.positive()),
	});
	const zSession = zodMini.discriminatedUnion("phase", [zChallenge, zTokenSession]);
	const zLegacy = zodMini.object({
		phase: zodMini.literal("device"),
		deviceCode: zodMini.string(),
		userCode: zodMini.string(),
		verificationUri: zodMini.string().check(zodMini.url()),
		expiresAt: zodMini.number(),
		interval: zodMini.number(),
		nextPoll: zodMini.number(),
	});

	assertFullParity(
		startRequestSchema,
		zStartReq,
		[
			{
				protocol_version: 2,
				client_id: STORE_CONNECT_CLIENT_ID,
				service: STORE_CONNECT_SERVICE,
				site_origin: "https://shop.example.com",
				callback_uri: "https://shop.example.com/_emdash/admin/plugins/dinkus-inventory/inventory",
				code_challenge: "  abc  ",
				code_challenge_method: "S256",
			},
			{},
			{ protocol_version: 1, client_id: "wrong", site_origin: "bad", code_challenge: "", extra: true },
			null,
			[],
		],
		"startRequestSchema",
	);
	assertFullParity(
		startResponseSchema,
		zStartRes,
		[{}, { verification_uri: "bad", expires_in: 601, interval: 0, expires_at: 1.5 }, null],
		"startResponseSchema",
	);
	assertFullParity(proofReceiptSchema, zProof, [{}, { version: 1, site_origin: "nope", expires_at: 0 }, null], "proofReceiptSchema");
	assertFullParity(tokenRequestSchema, zTokenReq, [{}, { code_verifier: "short" }, null], "tokenRequestSchema");
	assertFullParity(tokenPendingSchema, zTokenPending, [{}, { error: "authorization_pending", interval: 61 }, null], "tokenPendingSchema");
	assertFullParity(tokenSuccessSchema, zTokenSuccess, [{}, { access_token: "", token_type: "Basic", expires_in: -1 }, null], "tokenSuccessSchema");
	assertFullParity(tokenFailureSchema, zTokenFailure, [{}, { error: "unknown_code" }, { error: "slow_down" }, null], "tokenFailureSchema");
	assertFullParity(challengeSessionSchema, zChallenge, [{}, { phase: "challenge", nextPoll: -1, codeVerifier: "x" }, null], "challengeSessionSchema");
	assertFullParity(tokenSessionSchema, zTokenSession, [{}, { phase: "token", token: "", expiresAt: 0 }, null], "tokenSessionSchema");
	assertFullParity(storeConnectSessionSchema, zSession, [{}, { phase: "unknown" }, { phase: "token", token: "" }, null], "storeConnectSessionSchema");
	assertFullParity(legacyDeviceSessionSchema, zLegacy, [{}, { phase: "device", verificationUri: "bad" }, null], "legacyDeviceSessionSchema");
});
