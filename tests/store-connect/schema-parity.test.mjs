import assert from "node:assert/strict";
import test from "node:test";
import * as zodMini from "zod/mini";
import {
	STORE_CONNECT_CLIENT_ID,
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
	tokenSuccessSchema,
} from "../../src/features/store-connect/index.ts";

test("micro-schema matches zod/mini semantics on strings, numbers, dates, URLs, strictness, defaults, and unions", () => {
	const trimmed = z.string().check(z.trim(), z.minLength(1), z.maxLength(5));
	assert.equal(trimmed.parse("  hi  "), "hi");
	assert.equal(trimmed.safeParse("   ").success, false);
	assert.equal(trimmed.safeParse("123456").success, false);

	const urlSchema = z.url();
	assert.equal(urlSchema.parse("  https://shop.example.com/a  "), "https://shop.example.com/a");
	assert.equal(urlSchema.safeParse("not a url").success, false);

	const isoDate = z.iso.date();
	assert.equal(isoDate.parse("2024-02-29"), "2024-02-29");
	assert.equal(isoDate.safeParse("2026-02-29").success, false);
	assert.equal(isoDate.safeParse("2026-04-31").success, false);
	assert.equal(isoDate.safeParse("2026-13-01").success, false);

	const boundedInt = z.number().check(z.int(), z.positive(), z.maximum(60));
	assert.equal(boundedInt.parse(60), 60);
	assert.equal(boundedInt.safeParse(0).success, false);
	assert.equal(boundedInt.safeParse(61).success, false);
	assert.equal(boundedInt.safeParse(1.5).success, false);
	assert.equal(boundedInt.safeParse(Number.NaN).success, false);
	assert.equal(boundedInt.safeParse(Number.POSITIVE_INFINITY).success, false);
	assert.equal(boundedInt.safeParse(2 ** 53).success, false);

	const strict = z.strictObject({
		a: z.string(),
		b: z.optional(z.string()),
		c: z._default(z.array(z.string()), []),
	});
	assert.deepEqual(strict.parse({ a: "ok" }), { a: "ok", c: [] });
	assert.deepEqual(strict.parse({ a: "ok", b: undefined }), { a: "ok", b: undefined, c: [] });
	const extra = strict.safeParse({ a: "ok", extra: 1 });
	assert.equal(extra.success, false);
	assert.equal(extra.error.issues[0].code, "unrecognized_keys");
	assert.deepEqual(extra.error.issues[0].keys, ["extra"]);

	// Default arrays must not alias across parses
	const r1 = strict.parse({ a: "one" });
	r1.c.push("mutated");
	assert.deepEqual(strict.parse({ a: "two" }).c, []);

	const nonoptAny = z.object({ values: z.any() });
	assert.equal(nonoptAny.safeParse({}).success, false);
	assert.equal(nonoptAny.safeParse({ values: undefined }).success, true);

	const disc = z.discriminatedUnion("kind", [
		z.strictObject({ kind: z.literal("a"), v: z.string() }),
		z.strictObject({ kind: z.enum(["b", "c"]), n: z.number() }),
	]);
	assert.deepEqual(disc.parse({ kind: "b", n: 3 }), { kind: "b", n: 3 });
	const badDisc = disc.safeParse({ kind: "z" });
	assert.equal(badDisc.success, false);
	assert.deepEqual(badDisc.error.issues[0].path, ["kind"]);
	assert.equal(badDisc.error.issues[0].code, "invalid_union");
});

test("store-connect exported schemas match zod/mini error paths and strict acceptance", () => {
	const zodStart = zodMini.strictObject({
		protocol_version: zodMini.literal(STORE_CONNECT_PROTOCOL_VERSION),
		client_id: zodMini.literal(STORE_CONNECT_CLIENT_ID),
		service: zodMini.literal(STORE_CONNECT_SERVICE),
		site_origin: zodMini.string().check(zodMini.url()),
		callback_uri: zodMini.string().check(zodMini.url()),
		code_challenge: zodMini.string().check(zodMini.trim(), zodMini.minLength(1), zodMini.maxLength(200)),
		code_challenge_method: zodMini.literal("S256"),
	});

	const samples = [
		{
			protocol_version: 2,
			client_id: STORE_CONNECT_CLIENT_ID,
			service: STORE_CONNECT_SERVICE,
			site_origin: "https://shop.example.com",
			callback_uri: "https://shop.example.com/_emdash/admin/plugins/dinkus-inventory/inventory",
			code_challenge: "  abc  ",
			code_challenge_method: "S256",
		},
		{ protocol_version: 1, client_id: "wrong", extra: true },
		null,
		[],
	];
	for (const sample of samples) {
		const a = zodStart.safeParse(sample);
		const b = startRequestSchema.safeParse(sample);
		assert.equal(b.success, a.success);
		if (a.success && b.success) assert.deepEqual(b.data, a.data);
		if (!a.success && !b.success) {
			assert.deepEqual(
				b.error.issues.map((i) => ({ code: i.code, path: i.path })),
				a.error.issues.map((i) => ({ code: i.code, path: i.path })),
			);
		}
	}

	// Ensure all exported schemas remain callable
	for (const schema of [
		proofReceiptSchema,
		startResponseSchema,
		tokenRequestSchema,
		tokenPendingSchema,
		tokenSuccessSchema,
		tokenFailureSchema,
		challengeSessionSchema,
		storeConnectSessionSchema,
		legacyDeviceSessionSchema,
	]) {
		assert.equal(schema.safeParse(null).success, false);
	}
});
