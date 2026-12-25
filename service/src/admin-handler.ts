import { parseAdminInput } from "./features/local-store/index.ts";
import { InventoryError, statusByCode, type InventoryAdminClient } from "./admin-contract/index.ts";

/** The host must verify session, admin role, binding and write CSRF before returning a scoped client. */
export function createAdminHandler(authorize: (request: Request) => Promise<InventoryAdminClient>) {
	return async (request: Request): Promise<Response> => {
		const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
		try {
			const client = await authorize(request);
			const path = new URL(request.url).pathname;
			if (request.method === "GET") {
				if (path === "/v1/state") return json(await client.getState());
				const match = /^\/v1\/skus\/([^/]+)\/receipts$/u.exec(path);
				if (match) return json(await client.getReceipts(decodeURIComponent(match[1])));
			}
			if (request.method === "POST") {
				if (request.headers.get("content-type")?.split(";")[0] !== "application/json") {
					throw new InventoryError("VALIDATION", "Expected a JSON command.");
				}
				const input = await request.json().catch(() => { throw new InventoryError("VALIDATION", "Invalid JSON."); });
				switch (path) {
					case "/v1/track": return json(await client.track(parseAdminInput("track", input)));
					case "/v1/adjust": return json(await client.adjust(parseAdminInput("adjust", input)));
					case "/v1/receive": return json(await client.receive(parseAdminInput("receive", input)));
					case "/v1/quarantine": return json(await client.quarantine(parseAdminInput("quarantine", input)));
					case "/v1/revert": return json(await client.revert(parseAdminInput("revert", input)));
					case "/v1/display": return json(await client.setDisplay(parseAdminInput("setDisplay", input)));
					case "/v1/untrack": return json(await client.untrack(parseAdminInput("untrack", input)));
				}
			}
			throw new InventoryError("NOT_FOUND", "Unknown inventory route.");
		} catch (error) {
			const { code, message, currentRow } = error instanceof InventoryError
				? error : new InventoryError("UNAVAILABLE", "Inventory unavailable.");
			return json({ code, message, currentRow }, statusByCode[code]);
		}
	};
}
