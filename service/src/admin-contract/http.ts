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
		const ack = await call(path, input) as { commandId?: string; receiptId?: string };
		if (ack?.commandId !== input.commandId || typeof ack.receiptId !== "string" || !ack.receiptId) {
			throw new InventoryError("UNAVAILABLE", "Missing inventory receipt.");
		}
		return { commandId: ack.commandId, receiptId: ack.receiptId };
	}
	return {
		getState: () => call("state") as ReturnType<InventoryAdminClient["getState"]>,
		getReceipts: skuId => call(`skus/${encodeURIComponent(skuId)}/receipts`) as ReturnType<InventoryAdminClient["getReceipts"]>,
		track: input => post("track", input),
		adjust: input => post("adjust", input),
		receive: input => post("receive", input),
		quarantine: input => post("quarantine", input),
		revert: input => post("revert", input),
		setDisplay: input => post("display", input),
		untrack: input => post("untrack", input),
	};
}
