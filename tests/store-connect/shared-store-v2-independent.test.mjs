import assert from "node:assert/strict";
import test from "node:test";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import { createAccountAuthenticator } from "../../service/src/cloudflare/account-auth.ts";

// Service authentication remains independent of the offline Registry plugin.
const canonicalId = "canonical_server_store_123";
test("independent signed authority: Payments and other-store credentials cannot authenticate Inventory", async () => {
	const { publicKey, privateKey } = await generateKeyPair("ES256");
	const jwk = await exportJWK(publicKey);
	const issuer = "https://dinkuskit.com/account";
	const auth = createAccountAuthenticator({ issuer, audience: "inventory", jwksUrl: issuer + "/.well-known/jwks.json" }, createLocalJWKSet({ keys: [{ ...jwk, alg: "ES256" }] }));
	async function request(audience, scope, claimId, headerId = canonicalId) {
		const token = await new SignJWT({ site_id: claimId, scope }).setProtectedHeader({ alg: "ES256" })
			.setIssuer(issuer).setAudience(audience).setSubject("org_authority").setIssuedAt().setExpirationTime("5m").sign(privateKey);
		return new Request("https://inventory.dinkuskit.invalid/v1/status", { headers: { Authorization: `Bearer ${token}`, "X-Inventory-Site": headerId } });
	}
	assert.equal((await auth(await request("inventory", "inventory:admin", canonicalId))).siteId, canonicalId);
	await assert.rejects(auth(await request("dinkus-payments", "payments:admin", canonicalId)));
	await assert.rejects(auth(await request("inventory", "payments:admin", canonicalId)));
	await assert.rejects(auth(await request("inventory", "inventory:admin", "other_store")));
	await assert.rejects(auth(await request("inventory", "inventory:admin", canonicalId, "other_store")));
});
