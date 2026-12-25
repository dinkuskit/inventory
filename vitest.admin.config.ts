import { defineConfig } from "vitest/config";

// The admin specs import the built @dinkuskit/inventory subpaths; run `npm run build:admin` first.
export default defineConfig({
	test: { include: ["tests/admin/*.spec.{mjs,jsx}"] },
});
