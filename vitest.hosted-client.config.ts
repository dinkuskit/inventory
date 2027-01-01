import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import hosted from "./service/vitest.handoff.config.ts";

// These service specs exercise the legacy HTTP client (including transfer
// retries), not the offline Registry artifact. Keep their Worker, pool,
// fixtures and assertions unchanged. Pin the exact pre-split client bytes
// from 95d35ce6c07032a3372c5c9c63e2ab7439341d22:src/plugin.ts, test-only.
const client = fileURLToPath(new URL("./tests/hosted-client.ts", import.meta.url));
const digest = createHash("sha256").update(readFileSync(client)).digest("hex");
if (digest !== "8545c936448fa04a694832990f6bc14895595b25b5d05ea1bee7c6677669478f") {
	throw new Error("Hosted compatibility fixture differs from the pre-split plugin");
}
export default {
	...hosted,
	resolve: { alias: [{ find: "../../../src/plugin.ts", replacement: client }] },
};
