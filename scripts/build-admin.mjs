import { build } from "esbuild";
import { execFileSync } from "node:child_process";
import { copyFile, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";

// Builds the portable #108 admin subpaths. They ship beside the sandboxed
// Registry plugin in the npm package and never enter its bundle.
const root = resolve(import.meta.dirname, "..");
const dist = resolve(root, "dist");
const types = resolve(dist, "admin-types");
const scratch = resolve(root, ".tmp/admin-types");
const CONTRACT = resolve(root, "service/src/admin-contract/index.ts");
const UI = resolve(root, "src/admin-ui/index.tsx");
const REACT = ["react", "react/jsx-runtime"];
// The host's Kumo supplies components and tokens; a bundled copy would split its React contexts.
const KUMO = ["@cloudflare/kumo", "@cloudflare/kumo/primitives/dialog"];

const common = { bundle: true, format: "esm", platform: "neutral", target: "es2022", metafile: true, logLevel: "warning" };
const contract = await build({ ...common, entryPoints: [CONTRACT], outfile: resolve(dist, "admin-contract.mjs") });
const ui = await build({
	...common,
	entryPoints: [UI],
	outfile: resolve(dist, "admin-ui.mjs"),
	jsx: "automatic",
	external: [...REACT, ...KUMO],
	plugins: [{
		name: "shared-admin-contract",
		setup(context) {
			// One runtime contract instance, so InventoryError stays one class for hosts.
			context.onResolve({ filter: /admin-contract\/index\.ts$/ }, () => ({ path: "./admin-contract.mjs", external: true }));
		},
	}],
});
await copyFile(resolve(root, "src/admin-ui/inventory-admin.css"), resolve(dist, "inventory-admin.css"));

const imports = result => Object.values(result.metafile.outputs).flatMap(output => output.imports.map(({ path }) => path));
if (imports(contract).length) throw new Error(`admin-contract must be self-contained: ${imports(contract).join(", ")}`);
const uiImports = [...new Set(imports(ui))].sort();
if (uiImports.some(path => ![...REACT, ...KUMO, "./admin-contract.mjs"].includes(path))) {
	throw new Error(`admin-ui may import only React, Kumo and the admin contract: ${uiImports.join(", ")}`);
}

if (!uiImports.includes("@cloudflare/kumo")) throw new Error("admin-ui must render through @cloudflare/kumo");

// Declarations: emit, flatten to dist/admin-types/{admin-contract,admin-ui}, and
// rewrite source specifiers to the published layout.
await rm(scratch, { recursive: true, force: true });
await rm(types, { recursive: true, force: true });
const tsc = resolve(root, "node_modules/.bin/tsc");
execFileSync(tsc, ["--project", "tsconfig.admin.json", "--noEmit", "false", "--declaration", "--emitDeclarationOnly",
	"--rootDir", ".", "--outDir", scratch], { cwd: root, stdio: "inherit" });
const layout = new Map([
	["service/src/admin-contract", "admin-contract"],
	["src/admin-ui", "admin-ui"],
]);
const published = source => {
	for (const [from, to] of layout) if (source.startsWith(`${from}/`)) return join(to, source.slice(from.length + 1));
	return undefined;
};
for (const [from] of layout) {
	for (const name of await readdir(resolve(scratch, from))) {
		const source = `${from}/${name}`;
		const target = published(source);
		const code = (await readFile(resolve(scratch, source), "utf8")).replace(/(from\s*|import\()(["'])(\.[^"']+)\2/gu, (_, lead, quote, specifier) => {
			const resolved = relative(".", join(dirname(source), specifier)).replace(/\.tsx?$/u, ".d.ts");
			const mapped = published(resolved);
			if (!mapped) throw new Error(`${source} declares an unpublished import ${specifier}`);
			let path = relative(dirname(target), mapped).replace(/\.d\.ts$/u, ".js");
			if (!path.startsWith(".")) path = `./${path}`;
			return `${lead}${quote}${path}${quote}`;
		});
		await mkdir(dirname(resolve(types, target)), { recursive: true });
		await writeFile(resolve(types, target), code);
	}
}
await writeFile(resolve(dist, "admin-contract.d.mts"), 'export * from "./admin-types/admin-contract/index.js";\n');
await writeFile(resolve(dist, "admin-ui.d.mts"), 'export * from "./admin-types/admin-ui/index.js";\n');
console.log(`admin_build=pass contract_bytes=${Object.values(contract.metafile.outputs)[0].bytes} ui_bytes=${Object.values(ui.metafile.outputs)[0].bytes} ui_imports=${uiImports.join(",")}`);
