import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Runs the published plugin's own handlers (../src/plugin.ts) against the real
// hosted Worker, so the root package's dependencies must be installed too.
export default defineConfig({
	plugins: [cloudflareTest({ wrangler: { configPath: "./wrangler.hosted.jsonc" } })],
	test: { include: ["spec/handoff/**/*.test.mjs"], maxWorkers: 1 },
});
