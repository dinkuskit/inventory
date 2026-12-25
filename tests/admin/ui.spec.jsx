// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { InventoryAdminApp } from "@dinkuskit/inventory/admin-ui";
import { DEFAULT_DISPLAY, InventoryError } from "@dinkuskit/inventory/admin-contract";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
HTMLDialogElement.prototype.showModal = function () { this.open = true; };
HTMLDialogElement.prototype.close = function () { this.open = false; };
const mug = { skuId: "one", sku: "MUG", displayName: "Ceramic Pour-Over", category: "Kitchen", version: "1",
	onHand: "8", reserved: "2", available: "6", quarantine: "0", unit: "each", display: DEFAULT_DISPLAY };
const bag = { ...mug, skuId: "two", sku: "BAG", displayName: "Canvas Daypack", category: "Outdoor", unit: "kg",
	onHand: "0.3", reserved: "0", available: "0.3" };
const cup = { ...mug, skuId: null, sku: "CUP", displayName: "Cup" };
const receipt = { receiptId: "receipt-1", committedAt: "2026-01-01T00:00:00Z", type: "stock.adjust", delta: "3",
	offSale: false, note: "Counted", reversible: true, reverted: false };
const ack = async ({ commandId }) => ({ commandId, receiptId: "new" });
const find = selector => document.querySelector(selector);
const label = name => find(`[aria-label="${name}"]`);
const button = name => [...document.querySelectorAll("button")].find(b => b.textContent === name);
const click = target => act(async () => (typeof target === "string" ? button(target) : target).click());
const key = (input, key) => act(async () => {
	input.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key }));
});
const type = (input, value) => act(async () => {
	input.focus();
	Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, value);
	input.dispatchEvent(new Event("input", { bubbles: true }));
});
let root, client, rows;
beforeEach(async () => {
	sessionStorage.clear();
	rows = [mug, bag, cup];
	client = { getState: vi.fn(async () => ({ rows })), getReceipts: vi.fn(async () => [receipt]),
		adjust: vi.fn(ack), track: vi.fn(ack), revert: vi.fn(ack), setDisplay: vi.fn(ack), quarantine: vi.fn(ack), untrack: vi.fn(ack) };
	root = createRoot(document.body.appendChild(document.createElement("main")));
	await act(async () => root.render(<InventoryAdminApp client={client} scope="test" />));
});
afterEach(async () => {
	await act(async () => root.unmount());
	document.body.replaceChildren();
	vi.restoreAllMocks();
});

it("commits exact deltas on Enter and blur once, cancels Escape and ignores window focus loss", async () => {
	const field = label("On hand BAG");
	await type(field, "0.10000000000000001");
	await key(field, "Enter");
	await act(async () => field.blur());
	expect(client.adjust).toHaveBeenCalledTimes(1);
	expect(client.adjust).toHaveBeenCalledWith({ skuId: "two", expectedVersion: "1", delta: "-0.19999999999999999", commandId: expect.any(String) });
	await type(field, "2.3");
	await act(async () => label("On hand MUG").focus());
	expect(client.adjust.mock.calls[1][0].delta).toBe("2");
	await type(field, "0.4");
	await key(field, "Escape");
	expect(field.value).toBe("0.3");
	await type(field, "19");
	vi.spyOn(document, "hasFocus").mockReturnValue(false);
	await act(async () => field.blur());
	expect(client.adjust).toHaveBeenCalledTimes(2);
});

it("refuses negative, partial, fractional-unit and below-held counts, and applies steppers", async () => {
	const field = label("On hand MUG");
	for (const raw of ["-3", "2.", "3.1", "1", "", "8"]) {
		await type(field, raw); await key(field, "Enter");
	}
	expect(client.adjust).not.toHaveBeenCalled();
	await click(label("Increase MUG")); await click(label("Decrease MUG"));
	expect(client.adjust.mock.calls.map(([input]) => input.delta)).toEqual(["1", "-1"]);
	expect(button("Undo")).toBeUndefined();
});

it("queues different rows without losing the second draft or rebasing its CAS", async () => {
	const first = Promise.withResolvers();
	client.adjust.mockImplementationOnce(async input => { await first.promise; return ack(input); });
	await type(label("On hand MUG"), "10");
	await type(label("On hand BAG"), "0.8");
	await key(label("On hand BAG"), "Enter");
	expect(client.adjust).toHaveBeenCalledTimes(1);
	rows = [mug, { ...bag, version: "2" }];
	await act(async () => first.resolve());
	const [a, b] = client.adjust.mock.calls.map(([input]) => input);
	expect([a.delta, b.delta, b.expectedVersion]).toEqual(["2", "0.5", "1"]);
	expect(a.commandId).not.toBe(b.commandId);
});

it("reconciles the authoritative row on conflict and never retries an inline edit automatically", async () => {
	client.adjust.mockRejectedValueOnce(new InventoryError("VERSION_CONFLICT", "Stock changed", { ...mug, version: "2", onHand: "12", available: "10" }));
	await type(label("On hand MUG"), "10"); await key(label("On hand MUG"), "Enter");
	expect(label("On hand MUG").value).toBe("12");
	expect(find("[role=status]").textContent).toContain("12 on hand · 2 held · 10 available");
	expect(client.adjust).toHaveBeenCalledTimes(1);
});

it("fences unknown outcomes and replays the original command identity", async () => {
	client.adjust.mockRejectedValueOnce(new TypeError("disconnected"));
	await click(label("Increase MUG"));
	expect(label("Increase BAG").disabled).toBe(true);
	expect(sessionStorage.getItem("dk-inv:v1:test")).toContain(client.adjust.mock.calls[0][0].commandId);
	await act(async () => root.render(null));
	await act(async () => root.render(<InventoryAdminApp client={client} scope="test" />));
	expect(client.adjust).toHaveBeenCalledOnce();
	await click("Retry original command");
	expect(client.adjust.mock.calls[0]).toEqual(client.adjust.mock.calls[1]);
	expect(sessionStorage.length).toBe(0);
});

it("filters the KPI categories and low or sold-out tab instantly", async () => {
	expect([...document.querySelectorAll(".dk-kpis b")].map(node => node.textContent)).toEqual(["2", "1", "1", "0", "1"]);
	await click("Low / Sold out");
	expect(document.querySelectorAll("tbody tr")).toHaveLength(1);
	expect(find("tbody").textContent).toContain("BAG");
	await click("Tracked");
	expect(document.querySelectorAll("tbody tr")).toHaveLength(2);
});

it("filters, sorts and tracks with explicit Unit, default display and optional note", async () => {
	await click("SKU");
	expect(find("tbody tr").textContent).toContain("BAG");
	await act(async () => { label("Category").value = "Kitchen"; label("Category").dispatchEvent(new Event("change", { bubbles: true })); });
	expect(document.querySelectorAll("tbody tr")).toHaveLength(2);
	await type(label("Search inventory"), "cup");
	expect(document.querySelectorAll("tbody tr")).toHaveLength(1);
	await click("Untracked"); await click("+ Track");
	expect(find("dialog select").value).toBe("each");
	expect(find("dialog option").textContent).toBe("Unit");
	expect(find("dialog").textContent).not.toMatch(/auto/i);
	await type(find("dialog input"), "12");
	await click("Track SKU");
	expect(client.track).toHaveBeenCalledWith(expect.objectContaining({ sku: "CUP", unit: "each", opening: "12", display: DEFAULT_DISPLAY }));
});

it("drawer adjusts, sets an exact count, logs off-sale stock, edits display and confirms untrack inline", async () => {
	await click(bag.displayName);
	expect(find("dialog").open).toBe(true);
	expect(find(".dk-equation").textContent).not.toContain("off-sale");
	expect(button("Adjust (±)").getAttribute("aria-pressed")).toBe("true");
	await type(find("dialog input"), "+0.1"); await click("Apply adjustment");
	await click("Set Count"); await type(find("dialog input"), "0.1"); await click("Save count");
	expect(client.adjust.mock.calls.map(([input]) => input.delta)).toEqual(["0.1", "-0.2"]);
	await click("⋯"); await click("Log return (off-sale)");
	await type(find("dialog input"), "0.5");
	rows = [mug, { ...bag, version: "2", quarantine: "0.5" }];
	await click("Log return");
	expect(client.quarantine).toHaveBeenCalledWith(expect.objectContaining({ quantity: "0.5" }));
	expect(find(".dk-equation").textContent).toContain("0.5 off-sale");
	expect(find("dialog").textContent).not.toMatch(/quarantine/i);
	await click("Edit"); await type(find("dialog input[type=number]"), "9"); await click("Save");
	expect(client.setDisplay.mock.calls[0][0].display.lowStockThreshold).toBe(9);
	await click("⋯"); await click("Untrack SKU");
	expect(client.untrack).not.toHaveBeenCalled();
	await click("Confirm untrack"); expect(client.untrack).toHaveBeenCalledOnce();
	expect(find("dialog")).toBeNull();
});

it("explains holds, closes on backdrop and native cancel, and marks a clean revert immutable", async () => {
	await click(mug.displayName); await click("⋯");
	expect(button("Untrack SKU").disabled).toBe(true);
	expect(find("dialog").textContent).toContain("Release all holds");
	await click(find("dialog")); expect(find("dialog")).toBeNull();
	await click(mug.displayName);
	client.getReceipts.mockResolvedValue([{ ...receipt, reverted: true }]);
	rows = [{ ...mug, version: "2" }];
	await click("Revert");
	expect(client.revert).toHaveBeenCalledWith(expect.objectContaining({ receiptId: receipt.receiptId, expectedVersion: "1" }));
	expect(button("Revert")).toBeUndefined(); expect(find("dialog").textContent).toContain("Reverted");
	await act(async () => { find("dialog").dispatchEvent(new Event("cancel")); });
	expect(find("dialog")).toBeNull();
});

it.each([false, true])("409 revert refresh requires explicit confirmation unless held (blocked: %s)", async blocked => {
	await click(mug.displayName);
	const current = { ...mug, version: "7", onHand: "7", reserved: blocked ? "6" : "2", available: blocked ? "1" : "5" };
	client.revert.mockRejectedValueOnce(new InventoryError("VERSION_CONFLICT", "Stock changed", current));
	await click("Revert");
	expect(client.revert).toHaveBeenCalledOnce();
	expect(find("dialog").textContent).toContain(`7 on hand · ${current.reserved} held · ${current.available} available`);
	if (blocked) {
		expect(button("Confirm revert")).toBeUndefined();
		expect(button("Revert")).toBeUndefined();
	} else {
		client.revert.mockRejectedValueOnce(new InventoryError("ALREADY_REVERTED", "Already reverted"));
		await click("Confirm revert");
		expect(client.revert.mock.calls[1][0].expectedVersion).toBe("7");
		expect(client.revert.mock.calls[1][0].commandId).not.toBe(client.revert.mock.calls[0][0].commandId);
		expect(find("dialog").textContent).toContain("Already reverted");
	}
});
