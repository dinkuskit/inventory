import { InventoryError, type InventoryAdminClient, type InventoryErrorCode, type InventoryRowDto } from "./index.ts";

export const statusByCode = Object.freeze({
	UNAUTHENTICATED: 401, FORBIDDEN: 403, VALIDATION: 400, VERSION_CONFLICT: 409,
	RESERVED_NONZERO: 409, ALREADY_REVERTED: 409, NOT_FOUND: 404, UNAVAILABLE: 503,
} satisfies Record<InventoryErrorCode, number>);

/** Host supplies the base URL, session and CSRF transport. Never infer authority from a SKU. */
export function createHttpAdminClient(send: (path: string, init: RequestInit) => Promise<Response>): InventoryAdminClient {
	async function call(path: string, input?: { commandId: string }) {
		const response = await send(`/v1/${path}`, input
			? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input) }
			: { method: "GET", cache: "no-store" });
		const body: unknown = await response.json();
		if (!response.ok) {
			const error = body as { code: InventoryErrorCode; message: string; currentRow?: InventoryRowDto };
			if (error && Object.hasOwn(statusByCode, error.code) && response.status === statusByCode[error.code]
				&& typeof error.message === "string") {
				throw new InventoryError(error.code, error.message, error.currentRow);
			}
			throw new InventoryError("UNAVAILABLE", "Inventory unavailable.");
		}
		return body;
	}
	async function post(path: string, input: { commandId: string }) {
		const ack = await call(path, input) as { commandId?: string; receiptId?: string; locationId?: string; transferId?: string; reference?: string };
		if (ack?.commandId !== input.commandId || typeof ack.receiptId !== "string" || !ack.receiptId) {
			throw new InventoryError("UNAVAILABLE", "Missing inventory receipt.");
		}
		return ack;
	}
	return {
		getState: () => call("state") as ReturnType<InventoryAdminClient["getState"]>,
		getReceipts: skuId => call(`skus/${encodeURIComponent(skuId)}/receipts`) as ReturnType<InventoryAdminClient["getReceipts"]>,
		track: input => post("track", input) as ReturnType<InventoryAdminClient["track"]>,
		adjust: input => post("adjust", input) as ReturnType<InventoryAdminClient["adjust"]>,
		receive: input => post("receive", input) as ReturnType<InventoryAdminClient["receive"]>,
		quarantine: input => post("quarantine", input) as ReturnType<InventoryAdminClient["quarantine"]>,
		revert: input => post("revert", input) as ReturnType<InventoryAdminClient["revert"]>,
		setDisplay: input => post("display", input) as ReturnType<InventoryAdminClient["setDisplay"]>,
		untrack: input => post("untrack", input) as ReturnType<InventoryAdminClient["untrack"]>,
		listLocations: () => call("locations") as ReturnType<NonNullable<InventoryAdminClient["listLocations"]>>,
		createLocation: async input => {
			const ack = await post("locations/create", input);
			if (typeof ack.locationId !== "string" || !ack.locationId) throw new InventoryError("UNAVAILABLE", "Missing location ID.");
			return { commandId: ack.commandId!, receiptId: ack.receiptId!, locationId: ack.locationId };
		},
		renameLocation: input => post("locations/rename", input) as ReturnType<NonNullable<InventoryAdminClient["renameLocation"]>>,
		archiveLocation: input => post("locations/archive", input) as ReturnType<NonNullable<InventoryAdminClient["archiveLocation"]>>,
		restoreLocation: input => post("locations/restore", input) as ReturnType<NonNullable<InventoryAdminClient["restoreLocation"]>>,
		listTransfers: query => {
			const params = new URLSearchParams();
			if (query?.view) params.set("view", query.view);
			if (query?.cursor) params.set("cursor", query.cursor);
			if (query?.limit !== undefined) params.set("limit", String(query.limit));
			const qs = params.toString();
			return call(qs ? `transfers?${qs}` : "transfers") as ReturnType<NonNullable<InventoryAdminClient["listTransfers"]>>;
		},
		createTransfer: async input => {
			const ack = await post("transfers/create", input);
			if (typeof ack.transferId !== "string" || !ack.transferId || typeof ack.reference !== "string") {
				throw new InventoryError("UNAVAILABLE", "Missing transfer ID.");
			}
			return { commandId: ack.commandId!, receiptId: ack.receiptId!, transferId: ack.transferId, reference: ack.reference };
		},
		dispatchTransfer: input => post("transfers/dispatch", input) as ReturnType<NonNullable<InventoryAdminClient["dispatchTransfer"]>>,
		receiveTransfer: input => post("transfers/receive", input) as ReturnType<NonNullable<InventoryAdminClient["receiveTransfer"]>>,
		cancelTransfer: input => post("transfers/cancel", input) as ReturnType<NonNullable<InventoryAdminClient["cancelTransfer"]>>,
	};
}
