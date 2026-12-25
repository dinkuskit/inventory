import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import { createAccountAuthenticator } from "../../src/cloudflare/account-auth.ts";
import { createHostedInventoryHandler } from "../../src/cloudflare/hosted-worker.ts";
import { stockList, stockShow } from "../../../src/cli/commands.mjs";
import { CliError } from "../../../src/cli/kernel.mjs";

const origin = "https://inventory.invalid";
const issuer = "https://accounts.inventory.invalid";
async function authority() {
 const keys = await generateKeyPair("ES256");
 const jwk = { ...await exportJWK(keys.publicKey), alg: "ES256", kid: "synthetic-key" };
 const handler = createHostedInventoryHandler(env, createAccountAuthenticator({ issuer, jwksUrl: issuer + "/jwks", audience: "inventory" }, createLocalJWKSet({ keys: [jwk] })));
 return async (subject, siteId) => {
  const token = await new SignJWT({ site_id: siteId, scope: "inventory:admin" }).setProtectedHeader({ alg: "ES256", kid: "synthetic-key" }).setIssuer(issuer).setAudience("inventory").setSubject(subject).setIssuedAt().setExpirationTime("5m").sign(keys.privateKey);
  const request = (path, body, extraHeaders = {}) => handler(new Request(origin + path, { method: body === undefined ? "GET" : "POST", headers: { Authorization: `Bearer ${token}`, "X-Inventory-Site": siteId, "Content-Type": "application/json", ...extraHeaders }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }));
  const cli = async (command, location, skuId) => {
   const config = { endpoint: origin, site: siteId, location };
   try {
    return { code: 0, body: await command({
     config: { resolve: (name) => config[name], source: () => "flag" },
     env: { DINKUS_INVENTORY_TOKEN: token }, args: { "sku-id": skuId }, timeoutMs: 5000,
     fetchImpl: (url, init) => handler(new Request(url, init)),
    }) };
   } catch (error) {
    if (!(error instanceof CliError)) throw error;
    return { code: error.exit, body: { error: { code: error.code } } };
   }
  };
  return { request, siteId, cli };
 };
}
async function connect(shop, requestId = "connect") {
 const response = await shop.request("/v1/connect", { type: "create", requestId, locationName: "Shared Depot" });
 expect(response.status).toBe(200);
 return (await response.json()).operation;
}
async function register(shop, commandId = "register") {
 const response = await shop.request("/v1/skus/register", { commandId, sku: "HAT-BLACK", displayNameIfNew: "Black Hat" });
 expect(response.status).toBe(200);
 return response.json();
}
async function opening(shop, operation, sku, quantity, commandId) {
 const p = await shop.request("/v1/stock/opening/preview", { locationId: operation.locationId, skuId: sku.inventorySkuId, quantity: { value: quantity, unit: "each" }, reason: { code: "opening_balance", note: "Reviewed synthetic count" }, references: [] });
 expect(p.status).toBe(200);
 const preview = await p.json();
 const envelope = { confirmation: preview.confirmation.value, command: { schema: "dinkuskit.inventory.command/v1", commandId, type: "stock.opening_balance", context: preview.context, payload: { skuId: preview.effect.skuId, quantity: preview.effect.onHandDelta }, reason: preview.reason, references: preview.references, expectedVersions: [{ skuId: preview.effect.skuId, locationId: preview.context.locationId, version: preview.effect.balanceBefore.version }] } };
 const response = await shop.request("/v1/stock/opening/confirm", envelope);
 expect(response.status).toBe(200);
 return { envelope, result: await response.json() };
}
const stockPath = (sku, operation) => `/v1/stock?sku_id=${encodeURIComponent(sku.inventorySkuId)}&location_id=${encodeURIComponent(operation.locationId)}`;

describe("signed-identity two-store onboarding on real SQLite Durable Objects", () => {
 it("isolates overlapping SKU names, opening balances and receipts, and replays original commands", async () => {
  const customer = await authority();
  const alpha = await customer("customer_alpha", "site_alpha");
  const beta = await customer("customer_beta", "site_beta");
  const a = await connect(alpha), b = await connect(beta);
  expect(a.poolId).not.toBe(b.poolId);
  expect(await connect(alpha)).toEqual(a);
  const ar = await register(alpha), br = await register(beta);
  const as = ar.inventorySku, bs = br.inventorySku;
  expect(as.inventorySkuId).not.toBe(bs.inventorySkuId);
  expect(await register(alpha)).toEqual(ar);
  expect((await register(alpha, "register_existing")).inventorySku).toEqual(as);
  expect((await (await alpha.request("/v1/skus")).json()).skus).toEqual([{ ...as, unit: "each" }]);
  expect((await (await beta.request("/v1/skus")).json()).skus).toEqual([{ ...bs, unit: "each" }]);
  expect((await (await alpha.request(stockPath(as, a))).json()).balance.outcome).toBe("not_found");
  const before = await (await alpha.request("/v1/receipts")).json();
  expect(before.receipts.filter(r => r.type === "stock.opening_balance")).toHaveLength(0);
  const ao = await opening(alpha, a, as, "7", "open_alpha");
  const bo = await opening(beta, b, bs, "11", "open_beta");
  expect(ao.result.receipt.receiptId).not.toBe(bo.result.receipt.receiptId);
  expect(await (await alpha.request("/v1/stock/opening/confirm", ao.envelope)).json()).toEqual(ao.result);
  // A new handler request re-resolves the account/pool rather than relying on client state.
  const alphaReload = await customer("customer_alpha", "site_alpha");
  expect((await (await alphaReload.request(stockPath(as, a))).json()).balance.balance.onHand.value).toBe("7");
  expect((await (await beta.request(stockPath(bs, b))).json()).balance.balance.onHand.value).toBe("11");
  for (const [shop, own, foreign] of [[alpha, ao, bo], [beta, bo, ao]]) {
   const receipts = (await (await shop.request("/v1/receipts")).json()).receipts;
   expect(receipts.filter(r => r.type === "stock.opening_balance")).toHaveLength(1);
   expect(receipts.some(r => r.receiptId === own.result.receipt.receiptId)).toBe(true);
   expect(receipts.some(r => r.receiptId === foreign.result.receipt.receiptId)).toBe(false);
  }
  expect((await (await alpha.request(stockPath(bs, b))).json()).balance.outcome).toBe("not_found");
  expect((await (await alpha.request(`/v1/receipts?location_id=${encodeURIComponent(b.locationId)}`)).json()).receipts).toHaveLength(0);
  expect((await (await beta.request("/v1/operations")).json()).operations.some(op => op.operationId === a.operationId)).toBe(false);
  expect((await beta.request("/v1/stock/opening/confirm", ao.envelope)).status).toBe(403);
  expect((await beta.request("/v1/connect", { type: "reconnect", requestId: "foreign", operationId: a.operationId })).status).toBe(404);
  for (const field of ["accountId", "poolId", "siteId", "principal", "context"]) {
   expect((await alpha.request("/v1/skus/register", { commandId: "foreign_claim", sku: "HAT-RED", displayNameIfNew: "Red Hat", [field]: b.poolId })).status).toBe(400);
  }
  expect((await alpha.request("/v1/skus", undefined, { "X-Inventory-Site": beta.siteId })).status).toBe(401);
  const altered = await alpha.request("/v1/skus/register", { commandId: "register", sku: "HAT-RED", displayNameIfNew: "Red Hat" });
  expect(altered.status).toBe(409); expect((await altered.json()).code).toBe("command_id_conflict");
 });
 it("lists newly registered stock at zero at the selected active location before the first count", async () => {
  const customer = await authority();
  const shop = await customer("customer_stock_count", "site_stock_count");
  const operation = await connect(shop, "stock-count");
  const location = operation.locationId;
  const sku = (await register(shop, "register_count_sku")).inventorySku;

  // The physical balance read and opening eligibility are not the merchant's logical stock view.
  const raw = await (await shop.request(stockPath(sku, operation))).json();
  expect(raw.balance.outcome).toBe("not_found");
  const pg = await shop.cli(stockList);
  expect(pg.code).toBe(0);
  expect(pg.body.data.stock[0].onHand).toEqual({ value: "0", unit: "each" });

  const listed = await shop.cli(stockList, location);
  const shown = await shop.cli(stockShow, location, sku.inventorySkuId);
  const unknown = await shop.cli(stockList, "loc_missing");
  console.log("first-count stock proof", JSON.stringify({ raw: raw.balance.outcome, aggregateRows: pg.body.data.stock.length,
   scopedRows: listed.body.data?.stock.length, scopedListCode: listed.code, scopedShowCode: shown.code,
   shownQuantity: shown.body.data?.balance?.onHand, showHasHistory: shown.body.data?.balance?.hasStockHistory,
   unknownLocationCode: unknown.code }));
  expect(listed.code).toBe(0);
  expect(listed.body.data.stock).toMatchObject([{ skuId: sku.inventorySkuId, locationId: operation.locationId, onHand: { value: "0", unit: "each" }, version: "0" }]);
  expect(shown.code).toBe(0);
  expect(shown.body.data.balance).toMatchObject({ onHand: { value: "0", unit: "each" }, version: "0", hasStockHistory: false });
  expect(unknown.code).toBe(1);
  expect(unknown.body.error.code).toBe("location_not_found");
  expect((await (await shop.request("/v1/receipts")).json()).receipts.filter(r => r.type === "stock.opening_balance")).toHaveLength(0);

  await opening(shop, operation, sku, "7", "first-count");
  const after = await shop.cli(stockShow, location, sku.inventorySkuId);
  expect(after.code).toBe(0);
  expect(after.body.data.balance).toMatchObject({ onHand: { value: "7", unit: "each" }, version: "1", hasStockHistory: true });
 });
 it("defaults same-account new stores to separate pools and permits only deliberate authorized joining", async () => {
  const customer = await authority();
  const first = await customer("same_customer", "same_site_a");
  const second = await customer("same_customer", "same_site_b");
  const joiner = await customer("same_customer", "same_site_c");
  const outsider = await customer("other_customer", "outside_site");
  const a = await connect(first), b = await connect(second);
  expect(a.poolId).not.toBe(b.poolId);
  const sku = (await register(first)).inventorySku;
  const joinInput = { type: "reconnect", requestId: "join_owned", operationId: a.operationId };
  const joined = await joiner.request("/v1/connect", joinInput);
  expect(joined.status).toBe(200); expect((await joined.json()).operation).toEqual(a);
  expect((await (await joiner.request("/v1/skus")).json()).skus).toEqual([{ ...sku, unit: "each" }]);
  expect((await (await joiner.request("/v1/connect", joinInput)).json()).operation).toEqual(a);
  expect((await outsider.request("/v1/connect", joinInput)).status).toBe(404);
  // A store that already has a separate pool cannot silently migrate or merge it.
  expect((await second.request("/v1/connect", joinInput)).status).toBe(409);
  expect((await (await second.request("/v1/status")).json()).operation.poolId).toBe(b.poolId);
 });
});
