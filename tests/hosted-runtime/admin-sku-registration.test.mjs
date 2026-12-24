import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import plugin from "../../plugins/emdash-inventory/src/plugin.ts";
import { createHostedInventoryHandler } from "../../src/cloudflare/hosted-worker.ts";

const service = "https://inventory.dinkuskit.invalid";
const storeUrl = "https://shop.example.test";
const intentKey = "state:sku-registration-intent";
const user = { id: "admin_demo" };
const sku = "MUG-SAND";
const displayName = "Sand Camp Mug";
const submit = values => ({ type: "form_submit", action_id: "register_sku", values });
const click = (action_id, value) => ({ type: "block_action", action_id, value });
const open = { type: "page_load", page: "/inventory" };

function versionedKv() {
 const rows = new Map();
 let revision = 0;
 return {
  async get(key) { return structuredClone(rows.get(key)?.value ?? null); },
  async getVersioned(key) { return structuredClone(rows.get(key) ?? null); },
  async compareAndSet(key, expected, value) {
   if ((rows.get(key)?.revision ?? null) !== expected) return { applied: false };
   rows.set(key, { value: structuredClone(value), revision: String(++revision) });
   return { applied: true, revision: String(revision) };
  },
  async compareAndDelete(key, expected) {
   if (rows.get(key)?.revision !== expected) return { applied: false };
   rows.delete(key);
   return { applied: true };
  },
 };
}

async function fixture(label) {
 const principal = { accountId: `account_register_${label}`, siteId: `site_register_${label}` };
 const handle = createHostedInventoryHandler(env, async () => principal);
 const setup = await handle(new Request(`${service}/v1/connect`, {
  method: "POST", headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ type: "create", requestId: "demo_setup", locationName: "Demo Stockroom" }),
 }));
 expect(setup.status).toBe(200);
 const { operation } = await setup.json();
 expect(operation.status).toBe("ready");
 const kv = versionedKv();
 const settings = versionedKv();
 await settings.compareAndSet("connectionSession", null, JSON.stringify({
  protocolVersion: 2, phase: "token", token: "synthetic", siteId: principal.siteId, expiresAt: Date.now() + 60_000,
 }));
 const registrationStatuses = [];
 const admin = (input, as = user) => plugin.routes.admin.handler({ input, user: as }, {
  site: { url: storeUrl }, url: path => storeUrl + path, kv, settings,
  http: { async fetch(url, init) {
   const response = await handle(new Request(url, init));
   if (new URL(url).pathname === "/v1/skus/register") registrationStatuses.push(response.status);
   return response;
  } },
 });
 const list = async () => (await (await handle(new Request(`${service}/v1/skus`))).json()).skus;
 return { admin, kv, list, registrationStatuses, location_id: operation.locationId };
}

const banner = page => page.blocks.find(block => block.type === "banner");
const form = page => page.blocks.find(block => block.type === "form" && block.block_id === "register-sku");
const hasAction = (page, id) => page.blocks.some(b => b.type === "actions" && b.elements.some(e => e.action_id === id));

describe("Inventory Admin SKU registration with the hosted ledger", () => {
 it("uses the selected stock unit through the plugin and pool", async () => {
  const { admin, kv, list, location_id } = await fixture("measured");
  const corrected = await admin(submit({ sku, unit: "ml" }));
  expect(form(corrected).fields.find(f => f.action_id === "unit").initial_value).toBe("ml");
  const saved = await admin(submit({ sku, display_name: displayName, unit: "ml" }));
  expect(banner(saved).title).toBe("SKU registered");
  const [item] = await list();
  expect(item.unit).toBe("ml");
  await admin(click("clear_registration_result", (await kv.get(intentKey)).commandId));
  const values = { location_id, sku_id: item.inventorySkuId, unit: "kg" };
  await admin({ type: "form_submit", action_id: "preview_opening_balance", values: { ...values, quantity_value: "12.50" } });
  const opening = await kv.get("state:opening-balance-intent");
  expect(opening.command.payload.quantity).toEqual({ value: "12.5", unit: "ml" });
  expect(banner(await admin(click("confirm_opening_balance", opening.command.commandId))).title).toBe("Initial stock committed");
  await admin(click("clear_opening_balance_result", opening.command.commandId));
  await admin({ type: "form_submit", action_id: "preview_adjustment", values: { ...values, delta_value: "0.25", note: "Received" } });
  const adjustment = await kv.get("state:stock-adjustment-intent");
  expect(adjustment.command.payload.delta).toEqual({ value: "0.25", unit: "ml" });
  expect(banner(await admin(click("confirm_adjustment", adjustment.command.commandId))).title).toBe("Stock adjustment committed");
  const page = await admin(click("clear_adjustment_result", adjustment.command.commandId));
  expect(JSON.stringify(page)).toContain("12.75 ml");
 });
 it.each([
  ["untouched", { sku }, "Display name"],
  ["whitespace", { sku, display_name: " \t " }, "Display name"],
  ["long-sku", { sku: "M".repeat(201), display_name: displayName }, "Visible Commerce SKU"],
 ])("lets the merchant correct %s without creating a pending request", async (label, values, invalidLabel) => {
  const { admin, kv, list, registrationStatuses } = await fixture(label);
  expect(form(await admin(open))).toBeDefined();
  const invalid = await admin(submit(values));
  expect(banner(invalid)).toMatchObject({ variant: "alert", title: "Check the SKU details" });
  expect(banner(invalid).description).toContain(invalidLabel);
  expect(form(invalid)?.fields).toContainEqual(expect.objectContaining(label === "long-sku"
   ? { action_id: "display_name", initial_value: displayName } : { action_id: "sku", initial_value: sku }));
  expect(await kv.get(intentKey)).toBeNull();
  expect(registrationStatuses).toEqual([]);
  expect(await list()).toEqual([]);
  const saved = await admin(submit({ sku: ` ${sku} `, display_name: ` ${displayName} ` }));
  expect(banner(saved).title).toBe("SKU registered");
  expect(registrationStatuses).toEqual([200]);
  expect(await list()).toEqual([{ inventorySkuId: expect.any(String), sku, displayName, unit: "each" }]);
 });

 it.each([["omitted", {}], ["blank", { displayNameIfNew: " " }]])("can dismiss a previous %s request without sending it", async (label, input) => {
  const { admin, kv, list, registrationStatuses } = await fixture(label);
  const commandId = "old_demo_registration";
  await kv.compareAndSet(intentKey, null, { commandId, initiatingAdminId: user.id, status: "pending", sku, ...input });
  const blocked = await admin(open);
  expect(banner(blocked).title).toBe("SKU registration needs correction");
  expect(hasAction(blocked, "clear_registration_result")).toBe(true);
  expect(hasAction(blocked, "retry_registration")).toBe(false);
  await admin(click("retry_registration", commandId));
  await admin(click("clear_registration_result", commandId), { id: "admin_other" });
  await admin(click("clear_registration_result", "different_registration"));
  expect((await kv.get(intentKey)).commandId).toBe(commandId);
  expect(registrationStatuses).toEqual([]);
  const ready = await admin(click("clear_registration_result", commandId));
  expect(form(ready)).toBeDefined();
  expect(await kv.get(intentKey)).toBeNull();
  expect(await list()).toEqual([]);
  expect(banner(await admin(submit({ sku, display_name: displayName }))).title).toBe("SKU registered");
 });

 it("still requires the original retry for a valid pending registration", async () => {
  const { admin, kv, list, registrationStatuses } = await fixture("valid_pending");
  const saved = { commandId: "pending_registration", initiatingAdminId: user.id, status: "pending", sku, displayNameIfNew: displayName };
  await kv.compareAndSet(intentKey, null, saved);
  const pending = await admin(click("clear_registration_result", saved.commandId));
  expect(hasAction(pending, "retry_registration")).toBe(true);
  expect(await kv.get(intentKey)).toEqual(saved);
  expect(registrationStatuses).toEqual([]);
  expect(banner(await admin(click("retry_registration", saved.commandId))).title).toBe("SKU registered");
  expect(registrationStatuses).toEqual([200]);
  expect(await list()).toHaveLength(1);
 });
});
