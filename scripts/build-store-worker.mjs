import { rolldown } from "rolldown";
import { dts } from "rolldown-plugin-dts";

// Only this opt-in server entry may import cloudflare:workers. Bundle its
// types too: consumers need neither the private service tree nor its tooling.
const bundle = await rolldown({
	input: "service/src/cloudflare/store-worker.ts",
	external: ["cloudflare:workers"],
	resolve: { alias: { zod: `${import.meta.dirname}/../node_modules/zod` } },
	plugins: [dts({ tsconfig: "tsconfig.store-worker.json" })],
});
await bundle.write({ dir: "dist", format: "esm", entryFileNames: "[name].mjs" });
await bundle.close();
