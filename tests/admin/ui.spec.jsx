// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InventoryAdminApp } from "@dinkuskit/inventory/admin-ui";
import { DEFAULT_DISPLAY, InventoryError } from "@dinkuskit/inventory/admin-contract";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
Element.prototype.scrollIntoView = () => {}; // Kumo tabs scroll themselves into view; jsdom has no layout
globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };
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
const dialog = (selector = "") => find(`[role=dialog] ${selector}`.trim());
/** The options of an open Kumo select; closed ones stay mounted elsewhere in the page. */
const options = trigger => [...document.getElementById(trigger.getAttribute("aria-controls")).querySelectorAll("[role=option]")];
/** Opens a Kumo select and presses the option with this exact text. */
const choose = async (trigger, text) => {
	await click(trigger);
	await click(options(trigger).find(option => option.textContent === text));
};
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
	localStorage.clear();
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
	await choose(label("Category"), "Kitchen");
	expect(document.querySelectorAll("tbody tr")).toHaveLength(2);
	await type(label("Search inventory"), "cup");
	expect(document.querySelectorAll("tbody tr")).toHaveLength(1);
	await click("Untracked"); await click("+ Track");
	const unit = dialog("[role=combobox]");
	expect(unit.textContent).toBe("Unit");
	await click(unit);
	expect(options(unit)[0].textContent).toBe("Unit");
	expect(options(unit)[0].getAttribute("aria-selected")).toBe("true");
	await click(options(unit)[0]);
	expect(dialog().textContent).not.toMatch(/auto/i);
	await type(dialog("input[inputmode=decimal]"), "12");
	await click("Track SKU");
	expect(client.track).toHaveBeenCalledWith(expect.objectContaining({ sku: "CUP", unit: "each", opening: "12", display: DEFAULT_DISPLAY }));
});

it("drawer adjusts, sets an exact count, logs off-sale stock, edits display and confirms untrack inline", async () => {
	await click(bag.displayName);
	expect(dialog()).not.toBeNull();
	expect(find(".dk-equation").textContent).not.toContain("off-sale");
	expect(button("Adjust (±)").getAttribute("aria-selected")).toBe("true");
	await type(dialog("input"), "+0.1"); await click("Apply adjustment");
	await click("Set Count"); await type(dialog("input"), "0.1"); await click("Save count");
	expect(client.adjust.mock.calls.map(([input]) => input.delta)).toEqual(["0.1", "-0.2"]);
	await click("⋯"); await click("Log return (off-sale)");
	await type(dialog("input"), "0.5");
	rows = [mug, { ...bag, version: "2", quarantine: "0.5" }];
	await click("Log return");
	expect(client.quarantine).toHaveBeenCalledWith(expect.objectContaining({ quantity: "0.5" }));
	expect(find(".dk-equation").textContent).toContain("0.5 off-sale");
	expect(dialog().textContent).not.toMatch(/quarantine/i);
	await click("Edit"); await type(dialog("input[type=number]"), "9"); await click("Save");
	expect(client.setDisplay.mock.calls[0][0].display.lowStockThreshold).toBe(9);
	await click("⋯"); await click("Untrack SKU");
	expect(client.untrack).not.toHaveBeenCalled();
	await click("Confirm untrack"); expect(client.untrack).toHaveBeenCalledOnce();
	expect(dialog()).toBeNull();
});

it.each([
	["adjust", "Apply adjustment"], ["adjust", "Save count"], ["quarantine", "Log return"],
])("clears the submitted drawer entry after replaying %s: %s", async (action, submit) => {
	await click(bag.displayName);
	if (submit === "Save count") await click("Set Count");
	if (action === "quarantine") { await click("⋯"); await click("Log return (off-sale)"); }
	const [amount, note] = dialog("form").querySelectorAll("input");
	await type(amount, "0.125"); await type(note, "Sample");
	client[action].mockRejectedValueOnce(new TypeError("disconnected"));
	await click(submit);
	expect([amount.value, note.value]).toEqual(["0.125", "Sample"]);
	await click("Retry original command");
	expect(client[action].mock.calls[1]).toEqual(client[action].mock.calls[0]);
	expect([amount.value, note.value]).toEqual(["", ""]);
	expect(button("Apply adjustment")).toBeDefined();
});

it("keeps the drawer draft on a replay conflict and an unrelated successful retry", async () => {
	await click(bag.displayName);
	const amount = dialog("input");
	await type(amount, "0.125");
	client.adjust.mockRejectedValueOnce(new TypeError("disconnected"))
		.mockRejectedValueOnce(new InventoryError("VERSION_CONFLICT", "Stock changed", { ...bag, version: "2" }));
	await click("Apply adjustment"); await click("Retry original command");
	expect(amount.value).toBe("0.125");
	client.revert.mockRejectedValueOnce(new TypeError("disconnected"));
	await click("Revert"); await click("Retry original command");
	expect(amount.value).toBe("0.125");
});

it("explains holds, closes on backdrop and native cancel, and marks a clean revert immutable", async () => {
	await click(mug.displayName); await click("⋯");
	expect(button("Untrack SKU").disabled).toBe(true);
	expect(dialog().textContent).toContain("Release all holds");
	await click(find(".dk-backdrop")); expect(dialog()).toBeNull();
	await click(mug.displayName);
	client.getReceipts.mockResolvedValue([{ ...receipt, reverted: true }]);
	rows = [{ ...mug, version: "2" }];
	await click("Revert");
	expect(client.revert).toHaveBeenCalledWith(expect.objectContaining({ receiptId: receipt.receiptId, expectedVersion: "1" }));
	expect(button("Revert")).toBeUndefined(); expect(dialog().textContent).toContain("Reverted");
	await key(dialog(), "Escape");
	expect(dialog()).toBeNull();
});

it.each([false, true])("409 revert refresh requires explicit confirmation unless held (blocked: %s)", async blocked => {
	await click(mug.displayName);
	const current = { ...mug, version: "7", onHand: "7", reserved: blocked ? "6" : "2", available: blocked ? "1" : "5" };
	client.revert.mockRejectedValueOnce(new InventoryError("VERSION_CONFLICT", "Stock changed", current));
	await click("Revert");
	expect(client.revert).toHaveBeenCalledOnce();
	expect(dialog().textContent).toContain(`7 on hand · ${current.reserved} held · ${current.available} available`);
	if (blocked) {
		expect(button("Confirm revert")).toBeUndefined();
		expect(button("Revert")).toBeUndefined();
	} else {
		client.revert.mockRejectedValueOnce(new InventoryError("ALREADY_REVERTED", "Already reverted"));
		await click("Confirm revert");
		expect(client.revert.mock.calls[1][0].expectedVersion).toBe("7");
		expect(client.revert.mock.calls[1][0].commandId).not.toBe(client.revert.mock.calls[0][0].commandId);
		expect(dialog().textContent).toContain("Already reverted");
	}
});

it("renders stock controls, tabs, notices and the drawer through Kumo", async () => {
	const kumo = element => element?.closest("[data-kumo-component]")?.dataset.kumoComponent;
	expect(kumo(label("Increase MUG"))).toBe("Button");
	expect(kumo(label("Category"))).toBe("Select");
	expect(kumo(button("Tracked"))).toBe("Tabs");
	// No raw control is left: every button, and no native select, comes from Kumo.
	expect([...document.querySelectorAll("button")].filter(b => !kumo(b))).toEqual([]);
	expect(find("select")).toBeNull();
	await click(mug.displayName);
	expect(dialog().getAttribute("aria-label")).toBe(mug.displayName);
	expect([...dialog().querySelectorAll("button")].filter(b => !kumo(b))).toEqual([]);
});

describe("progressive disclosure: Settings, Batch Receiving, and Multi-Location Transfers", () => {
	let locations, transfers, fullClient;
	const MUG = "MUG — Ceramic Pour-Over (Unit)", BAG = "BAG — Canvas Daypack (kg)";
	async function mountFull(features) {
		locations = [{ locationId: "loc-main", name: "Main Warehouse", status: "active", version: "1", primary: true }];
		transfers = [];
		fullClient = {
			...client,
			receive: vi.fn(ack),
			listLocations: vi.fn(async () => locations),
			createLocation: vi.fn(async ({ commandId, name }) => {
				const locationId = `loc-${locations.length + 1}`;
				locations = [...locations, { locationId, name, status: "active", version: "1", primary: false }];
				return { commandId, receiptId: "loc-r", locationId };
			}),
			renameLocation: vi.fn(async ({ commandId, locationId, name }) => {
				locations = locations.map(l => l.locationId === locationId ? { ...l, name, version: String(Number(l.version) + 1) } : l);
				return { commandId, receiptId: "loc-r" };
			}),
			archiveLocation: vi.fn(async ({ commandId, locationId }) => {
				locations = locations.map(l => l.locationId === locationId ? { ...l, status: "archived", version: String(Number(l.version) + 1) } : l);
				return { commandId, receiptId: "loc-r" };
			}),
			restoreLocation: vi.fn(async ({ commandId, locationId }) => {
				locations = locations.map(l => l.locationId === locationId ? { ...l, status: "active", version: String(Number(l.version) + 1) } : l);
				return { commandId, receiptId: "loc-r" };
			}),
			listTransfers: vi.fn(async (query = {}) => {
				const view = query.view ?? "open";
				const filtered = transfers.filter(t => view === "open"
					? t.status === "created" || t.status === "in_transit"
					: t.status === "received" || t.status === "canceled");
				const start = query.cursor ? Number(query.cursor) : 0;
				const limit = query.limit ?? 50;
				const slice = filtered.slice(start, start + limit);
				const nextCursor = start + limit < filtered.length ? String(start + limit) : null;
				return { rows: slice, nextCursor };
			}),
			createTransfer: vi.fn(async ({ commandId, originLocationId, destinationLocationId, lines: tLines, expectedDispatchDate, expectedArrivalDate, note }) => {
				const origin = locations.find(l => l.locationId === originLocationId);
				const dest = locations.find(l => l.locationId === destinationLocationId);
				const transferId = `tr-${transfers.length + 1}`;
				const reference = `ST-000${transfers.length + 1}`;
				transfers = [...transfers, {
					transferId, reference, status: "created", version: "1",
					originLocationId, originName: origin.name,
					destinationLocationId, destinationName: dest.name,
					expectedDispatchDate, expectedArrivalDate,
					dispatchedDate: null, receivedDate: null, note: note ?? null,
					lines: tLines.map(line => {
						const row = rows.find(r => r.skuId === line.skuId);
						return { skuId: line.skuId, sku: row.sku, displayName: row.displayName, unit: row.unit, quantity: line.quantity };
					}),
				}];
				return { commandId, receiptId: "tr-r", transferId, reference };
			}),
			dispatchTransfer: vi.fn(async ({ commandId, transferId }) => {
				transfers = transfers.map(t => t.transferId === transferId
					? { ...t, status: "in_transit", version: String(Number(t.version) + 1), dispatchedDate: "2026-05-01" } : t);
				return { commandId, receiptId: "tr-r" };
			}),
			receiveTransfer: vi.fn(async ({ commandId, transferId }) => {
				transfers = transfers.map(t => t.transferId === transferId
					? { ...t, status: "received", version: String(Number(t.version) + 1), receivedDate: "2026-05-02" } : t);
				return { commandId, receiptId: "tr-r" };
			}),
			cancelTransfer: vi.fn(async ({ commandId, transferId }) => {
				transfers = transfers.map(t => t.transferId === transferId
					? { ...t, status: "canceled", version: String(Number(t.version) + 1) } : t);
				return { commandId, receiptId: "tr-r" };
			}),
		};
		await act(async () => root.render(<InventoryAdminApp client={fullClient} scope="full" features={features} />));
	}

	it("hides Receiving and Transfers by default, then unlocks them progressively from Settings", async () => {
		await mountFull();
		expect(button("Stock")).toBeDefined();
		expect(button("Settings")).toBeDefined();
		expect(button("Receiving")).toBeUndefined();
		expect(button("Transfers")).toBeUndefined();

		await click("Settings");
		expect(find("section").textContent).toContain("Single-location store");
		// Primary location cannot be archived
		expect(button("Archive").disabled).toBe(true);

		// Toggle Purchase Orders & Receiving on
		const checkbox = find('input[type="checkbox"]');
		await act(async () => checkbox.click());
		expect(button("Receiving")).toBeDefined();
		expect(localStorage.getItem("dk-inv:v1:po:full")).toBe("1");

		// Add a second location -> Transfers unlocks
		await type(label("New location name"), "East Annex");
		await click("+ Add location");
		expect(fullClient.createLocation).toHaveBeenCalledWith(expect.objectContaining({ name: "East Annex" }));
		expect(button("Transfers")).toBeDefined();
		expect(find("section").textContent).toContain("2 active locations");

		// Rename the second location
		const renameButtons = [...document.querySelectorAll("button")].filter(b => b.textContent === "Rename");
		await click(renameButtons[1]);
		await type(label("Rename East Annex"), "East Hub");
		await click("Save");
		expect(fullClient.renameLocation).toHaveBeenCalledWith(expect.objectContaining({ locationId: "loc-2", name: "East Hub" }));

		// Archive the second location -> Transfers hides again; Restore unlocks it again
		const archiveButtons = [...document.querySelectorAll("button")].filter(b => b.textContent === "Archive");
		await click(archiveButtons[1]);
		expect(button("Transfers")).toBeUndefined();
		await click("Restore");
		expect(button("Transfers")).toBeDefined();
	});

	it("submits multi-SKU batch receiving with direct quantities and exact pack conversion", async () => {
		await mountFull({ purchaseOrders: true });
		await click("Receiving");
		await type(find('input[placeholder="PO-1042"]'), "PO-209");
		await type(find('input[placeholder="Distributor or delivery note"]'), "Acme Supply");

		// Line 1: MUG in Packs × size mode (3 packs × 12 = 36)
		await choose(label("Entry mode 1"), "Packs × size");
		await type(label("Packs 1"), "3");
		await type(label("Units per pack 1"), "12");
		expect(find("section").textContent).toContain("36 Unit");

		// Line 2: BAG in Direct quantity mode (2.5 kg)
		await click("+ Add SKU line");
		expect(label("Receive SKU 2").textContent).toBe(BAG);
		await type(label("Receive quantity 2"), "2.5");

		await click("Receive delivery");
		expect(fullClient.receive).toHaveBeenCalledTimes(2);
		expect(fullClient.receive.mock.calls[0][0]).toEqual(expect.objectContaining({
			skuId: "one", expectedVersion: "1", quantity: "36", note: "PO PO-209 · Acme Supply · 3 × 12 = 36 Unit",
		}));
		expect(fullClient.receive.mock.calls[1][0]).toEqual(expect.objectContaining({
			skuId: "two", expectedVersion: "1", quantity: "2.5", note: "PO PO-209 · Acme Supply",
		}));
		expect(find("[role=status]").textContent).toContain("Received 2 lines.");

		// Duplicate SKU rejected before any write; conflict halts batch and preserves remaining line
		await click("+ Add SKU line");
		await choose(label("Receive SKU 2"), MUG);
		await type(label("Receive quantity 1"), "2");
		await type(label("Receive quantity 2"), "3");
		await click("Receive delivery");
		expect(find("[role=alert]").textContent).toContain("Duplicate SKU MUG");
		expect(fullClient.receive).toHaveBeenCalledTimes(2);

		await choose(label("Receive SKU 2"), BAG);
		fullClient.receive
			.mockImplementationOnce(ack)
			.mockRejectedValueOnce(new InventoryError("VERSION_CONFLICT", "Stock changed", { ...bag, version: "2", onHand: "1" }));
		await click("Receive delivery");
		expect(fullClient.receive).toHaveBeenCalledTimes(4);
		expect(label("Receive SKU 1").textContent).toBe(BAG);
		expect(label("Receive SKU 2")).toBeNull();
	});

	it("creates, dispatches, receives, and cancels multi-location transfers", async () => {
		await mountFull();
		await click("Settings");
		await type(label("New location name"), "West Depot");
		await click("+ Add location");

		await click("Transfers");
		await click("+ New transfer");
		await type(label("Transfer quantity 1"), "4");
		await click("Create transfer");
		expect(fullClient.createTransfer).toHaveBeenCalledWith(expect.objectContaining({
			originLocationId: "loc-main", destinationLocationId: "loc-2",
			lines: [{ skuId: "one", quantity: "4" }],
		}));
		expect(find("tbody").textContent).toContain("ST-0001");
		expect(find("tbody").textContent).toContain("Main Warehouse → West Depot");

		await click("Dispatch");
		expect(fullClient.dispatchTransfer).toHaveBeenCalledWith(expect.objectContaining({ transferId: "tr-1", expectedVersion: "1" }));
		expect(find("tbody").textContent).toContain("In transit");

		await click("Receive");
		expect(fullClient.receiveTransfer).toHaveBeenCalledWith(expect.objectContaining({ transferId: "tr-1", expectedVersion: "2" }));
		expect(find("section").textContent).toContain("No open transfers.");

		await click("Completed");
		expect(find("tbody").textContent).toContain("ST-0001");
		expect(find("tbody").textContent).toContain("Received");

		// Second transfer canceled before dispatch
		await click("Open");
		await click("+ New transfer");
		await type(label("Transfer quantity 1"), "2");
		await click("Create transfer");
		await click("Cancel");
		expect(fullClient.cancelTransfer).toHaveBeenCalledWith(expect.objectContaining({ transferId: "tr-2", expectedVersion: "1" }));
		await click("Completed");
		expect(find("tbody").textContent).toContain("Canceled");
	});

	it("keeps stock loading when optional location/transfer endpoints return 404", async () => {
		const minimalHttpClient = {
			...client,
			listLocations: vi.fn(async () => { throw new InventoryError("NOT_FOUND", "Unknown inventory route."); }),
			listTransfers: vi.fn(async () => { throw new InventoryError("NOT_FOUND", "Unknown inventory route."); }),
		};
		await act(async () => root.render(<InventoryAdminApp client={minimalHttpClient} scope="legacy-host" />));
		expect(find("tbody").textContent).toContain("MUG");
		expect(find("tbody").textContent).toContain("BAG");
		expect(find("[role=status]")).toBeNull();
		expect(button("Settings")).toBeUndefined();
		expect(button("Transfers")).toBeUndefined();
	});

	it("consumes delivery and transfer drafts after Retry original command succeeds", async () => {
		await mountFull({ purchaseOrders: true });
		await click("Receiving");
		await choose(label("Entry mode 1"), "Packs × size");
		await type(label("Packs 1"), "3");
		await type(label("Units per pack 1"), "12");
		await click("+ Add SKU line");
		await type(label("Receive quantity 2"), "2.5");

		// Line 1 fails with unknown transport error -> fenced in sessionStorage
		fullClient.receive.mockRejectedValueOnce(new TypeError("disconnected"));
		await click("Receive delivery");
		expect(fullClient.receive).toHaveBeenCalledTimes(1);
		expect(button("Retry original command")).toBeDefined();

		// Retry original command replays exact commandId and consumes Line 1 so only Line 2 remains
		await click("Retry original command");
		expect(fullClient.receive).toHaveBeenCalledTimes(2);
		expect(fullClient.receive.mock.calls[0][0]).toEqual(fullClient.receive.mock.calls[1][0]);
		expect(label("Receive SKU 1").textContent).toBe(BAG);
		expect(label("Receive SKU 2")).toBeNull();

		// Same replay reconciliation for createTransfer
		await click("Settings");
		await type(label("New location name"), "North Annex");
		await click("+ Add location");
		await click("Transfers");
		await click("+ New transfer");
		await type(label("Transfer quantity 1"), "4");
		fullClient.createTransfer.mockRejectedValueOnce(new TypeError("timeout"));
		await click("Create transfer");
		expect(fullClient.createTransfer).toHaveBeenCalledTimes(1);
		expect(button("Retry original command")).toBeDefined();
		await click("Retry original command");
		expect(fullClient.createTransfer).toHaveBeenCalledTimes(2);
		expect(fullClient.createTransfer.mock.calls[0][0]).toEqual(fullClient.createTransfer.mock.calls[1][0]);
		// Form closed automatically after recovered creation
		expect(button("+ New transfer")).toBeDefined();
		expect(find("tbody").textContent).toContain("ST-0001");
	});

	it("preserves missing SKU identity as invalid instead of substituting another SKU", async () => {
		await mountFull({ purchaseOrders: true });
		await click("Receiving");
		await type(label("Receive quantity 1"), "5");

		// Simulate another admin untracking MUG before submit
		fullClient.receive.mockRejectedValueOnce(new InventoryError("NOT_FOUND", "SKU is not tracked."));
		rows = [bag, cup];
		await click("Receive delivery");
		expect(label("Receive SKU 1").textContent).toContain("Unavailable SKU");

		// Re-submitting refuses instead of receiving 5 into BAG
		await click("Receive delivery");
		expect(find("[role=alert]").textContent).toContain("no longer tracked");
		expect(fullClient.receive).toHaveBeenCalledTimes(1);
	});

	it("never lets an opened picker fall back to its first SKU when the chosen one disappears", async () => {
		await mountFull({ purchaseOrders: true });
		await click("Receiving");
		// Opening the list registers its options; Base UI resets a value whose option later unmounts.
		await choose(label("Receive SKU 1"), BAG);
		await type(label("Receive quantity 1"), "5");
		fullClient.receive.mockRejectedValueOnce(new InventoryError("NOT_FOUND", "SKU is not tracked."));
		rows = [mug, cup];
		await click("Receive delivery");
		expect(label("Receive SKU 1").textContent).toContain("Unavailable SKU");
		await click(label("Receive SKU 1"));
		expect(options(label("Receive SKU 1")).map(option => [option.textContent.includes("Unavailable"), option.getAttribute("aria-disabled") === "true"]))
			.toEqual([[true, true], [false, false]]);
		await key(document.activeElement, "Escape");
		await click("Receive delivery");
		expect(find("[role=alert]").textContent).toContain("no longer tracked");
		expect(fullClient.receive).toHaveBeenCalledTimes(1);
	});

	it("names repeated line fields by their line, not their shared visible label", async () => {
		await mountFull({ purchaseOrders: true });
		await click("Receiving");
		for (const name of ["Receive SKU 1", "Entry mode 1", "Receive quantity 1"]) {
			expect(label(name).hasAttribute("aria-labelledby"), name).toBe(false);
		}
	});

	it("loads subsequent transfer pages via Load more", async () => {
		await mountFull();
		locations = [
			...locations,
			{ locationId: "loc-2", name: "West Depot", status: "active", version: "1", primary: false },
		];
		transfers = [
			{
				transferId: "tr-1", reference: "ST-0001", status: "created", version: "1",
				originLocationId: "loc-main", originName: "Main Warehouse",
				destinationLocationId: "loc-2", destinationName: "West Depot",
				expectedDispatchDate: "2026-06-01", expectedArrivalDate: "2026-06-02",
				dispatchedDate: null, receivedDate: null, note: null,
				lines: [{ skuId: "one", sku: "MUG", displayName: "Ceramic Pour-Over", unit: "each", quantity: "1" }],
			},
			{
				transferId: "tr-2", reference: "ST-0002", status: "created", version: "1",
				originLocationId: "loc-main", originName: "Main Warehouse",
				destinationLocationId: "loc-2", destinationName: "West Depot",
				expectedDispatchDate: "2026-06-02", expectedArrivalDate: "2026-06-03",
				dispatchedDate: null, receivedDate: null, note: null,
				lines: [{ skuId: "one", sku: "MUG", displayName: "Ceramic Pour-Over", unit: "each", quantity: "2" }],
			},
		];
		fullClient.listTransfers.mockImplementation(async (query = {}) => {
			if ((query.view ?? "open") === "done") return { rows: [], nextCursor: null };
			if (!query.cursor) return { rows: [transfers[0]], nextCursor: "page-2" };
			return { rows: [transfers[1]], nextCursor: null };
		});
		await act(async () => root.render(<InventoryAdminApp client={fullClient} scope="paged" />));
		await click("Transfers");
		expect(find("tbody").textContent).toContain("ST-0001");
		expect(find("tbody").textContent).not.toContain("ST-0002");
		await click("Load more");
		expect(find("tbody").textContent).toContain("ST-0001");
		expect(find("tbody").textContent).toContain("ST-0002");
		expect(button("Load more")).toBeUndefined();
	});

	it("keeps outstanding transfers accessible after archiving their origin and gates new transfers", async () => {
		await mountFull();
		locations = [
			{ locationId: "loc-main", name: "Main Warehouse", status: "active", version: "1", primary: true },
			{ locationId: "loc-2", name: "West Depot", status: "archived", version: "2", primary: false },
		];
		transfers = [{
			transferId: "tr-in-transit", reference: "ST-9001", status: "in_transit", version: "2",
			originLocationId: "loc-2", originName: "West Depot",
			destinationLocationId: "loc-main", destinationName: "Main Warehouse",
			expectedDispatchDate: "2026-06-01", expectedArrivalDate: "2026-06-02",
			dispatchedDate: "2026-06-01", receivedDate: null, note: null,
			lines: [{ skuId: "one", sku: "MUG", displayName: "Ceramic Pour-Over", unit: "each", quantity: "4" }],
		}];
		await act(async () => root.render(<InventoryAdminApp client={fullClient} scope="archived-origin" />));
		expect(button("Transfers")).toBeDefined();
		await click("Transfers");
		expect(button("+ New transfer").disabled).toBe(true);
		expect(find("tbody").textContent).toContain("ST-9001");
		await click("Receive");
		expect(fullClient.receiveTransfer).toHaveBeenCalledWith(expect.objectContaining({ transferId: "tr-in-transit", expectedVersion: "2" }));
	});

	it("shows optional-read failures with Retry instead of an empty queue and isolates open vs completed reads", async () => {
		await mountFull();
		locations = [
			{ locationId: "loc-main", name: "Main Warehouse", status: "active", version: "1", primary: true },
			{ locationId: "loc-2", name: "West Depot", status: "active", version: "1", primary: false },
		];
		transfers = [{
			transferId: "tr-open", reference: "ST-1111", status: "created", version: "1",
			originLocationId: "loc-main", originName: "Main Warehouse",
			destinationLocationId: "loc-2", destinationName: "West Depot",
			expectedDispatchDate: "2026-06-01", expectedArrivalDate: "2026-06-02",
			dispatchedDate: null, receivedDate: null, note: null,
			lines: [{ skuId: "one", sku: "MUG", displayName: "Ceramic Pour-Over", unit: "each", quantity: "1" }],
		}];
		fullClient.listTransfers.mockImplementation(async (query = {}) => {
			if (query.view === "done") throw new InventoryError("UNAVAILABLE", "Completed list offline");
			return { rows: transfers, nextCursor: null };
		});
		await act(async () => root.render(<InventoryAdminApp client={fullClient} scope="partial-read-err" />));
		await click("Transfers");
		// Open transfers still rendered even though done failed
		expect(find("tbody").textContent).toContain("ST-1111");
		await click("Completed");
		expect(find("[role=alert]").textContent).toContain("Completed list offline");
		expect(find("section").textContent).not.toContain("No completed transfers yet.");

		// Retry clears error once list succeeds
		fullClient.listTransfers.mockResolvedValue({ rows: [], nextCursor: null });
		await click("Retry");
		expect(find("[role=alert]")).toBeNull();
		expect(find("section").textContent).toContain("No completed transfers yet.");
	});
});
