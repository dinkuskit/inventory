import { build } from "esbuild";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { rm, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";

// Builds the server-only Store Worker subpath. It ships beside the sandboxed
// Registry plugin in the npm package and never enters its bundle.
const root = resolve(import.meta.dirname, "..");
const dist = resolve(root, "dist");
const scratch = resolve(root, ".tmp/store-worker-types");
const ENTRY = "service/src/cloudflare/store-worker";
const RUNTIME = "cloudflare:workers";

const { metafile } = await build({
	absWorkingDir: root,
	entryPoints: [`${ENTRY}.ts`],
	outfile: resolve(dist, "store-worker.mjs"),
	bundle: true,
	format: "esm",
	platform: "neutral",
	target: "es2022",
	metafile: true,
	logLevel: "warning",
	external: [RUNTIME],
	// The service tree and the standalone tracker must share one zod copy.
	alias: { zod: resolve(root, "node_modules/zod") },
});
const [output] = Object.values(metafile.outputs);
const foreign = output.imports.map(({ path }) => path).filter(path => path !== RUNTIME);
if (foreign.length) throw new Error(`store-worker may import only ${RUNTIME}: ${foreign.join(", ")}`);

// Declarations: emit the private tree, then roll the declarations the entry
// reaches into one file. Consumers get neither the service tree nor zod types.
// This reads tsc's own output, where every top-level statement starts in column
// zero. Anything it does not recognize fails the build.
await rm(scratch, { recursive: true, force: true });
execFileSync(resolve(root, "node_modules/.bin/tsc"), ["--project", "tsconfig.store-worker.json"], { cwd: root, stdio: "inherit" });

const modules = new Map();
function load(file) {
	if (modules.has(file)) return modules.get(file);
	const module = { file, declarations: new Map(), imports: new Map(), exports: new Map() };
	modules.set(file, module);
	const source = readFileSync(file, "utf8").replace(/^\/\*\*[\s\S]*?\*\/\n/gmu, "");
	for (const statement of source.split(/\n(?=[a-z])/u).map(text => text.trim()).filter(Boolean)) {
		const link = statement.match(/^(import|export) (type )?\{([^}]*)\} from "([^"]+)";$/u);
		const declared = statement.match(/^(export )?(?:declare )?(?:abstract )?(type|interface|const|function|class) ([\w$]+)/u);
		if (link) {
			const [, direction, typeOnly, names, from] = link;
			for (const item of names.split(",").map(name => name.trim()).filter(Boolean)) {
				const [, inlineType, name, alias] = item.match(/^(type )?([\w$]+)(?: as ([\w$]+))?$/u);
				if (alias) throw new Error(`${file} renames ${name}; the declaration rollup keeps one name per type`);
				module[`${direction}s`].set(name, { from, typeOnly: Boolean(typeOnly || inlineType) });
			}
		} else if (declared) {
			const [, exported, kind, name] = declared;
			const text = statement.replace(/^export /u, "").replace(/^(?=(?:abstract )?(?:const|function|class) )/u, "declare ");
			module.declarations.set(name, [...(module.declarations.get(name) ?? []), text]);
			if (exported) module.exports.set(name, { typeOnly: kind === "type" || kind === "interface" });
		} else if (statement.startsWith("import ")) {
			module.opaque = [...(module.opaque ?? []), statement];
		} else if (statement !== "export {};") {
			throw new Error(`${file} has an unsupported declaration: ${statement.slice(0, 80)}`);
		}
	}
	return module;
}

const emitted = new Map();
const external = new Set();
const target = (file, specifier) => resolve(dirname(file), specifier.replace(/\.ts$/u, ".d.ts"));
function reach(file, name) {
	const module = load(file);
	const link = module.declarations.has(name) ? undefined : module.imports.get(name) ?? module.exports.get(name);
	if (link?.from?.startsWith(".")) return reach(target(file, link.from), name);
	if (link?.from === RUNTIME) return external.add(name);
	if (!module.declarations.has(name)) throw new Error(`${file} cannot publish ${name}${link?.from ? ` from ${link.from}` : ""}`);
	const existing = emitted.get(name);
	if (existing?.file === file) return;
	if (existing) throw new Error(`${name} is declared by both ${existing.file} and ${file}`);
	const entry = { file, text: "" };
	emitted.set(name, entry);
	entry.text = module.declarations.get(name).join("\n").replace(/import\("([^"]+)"\)\.([\w$]+)/gu, (_, specifier, member) => {
		if (!specifier.startsWith(".")) throw new Error(`${file} exposes ${specifier} through ${name}`);
		reach(target(file, specifier), member);
		return member;
	});
	if (module.opaque) throw new Error(`${file} exposes ${module.opaque.join(" ")} through ${name}`);
	const code = module.declarations.get(name).join("\n").replace(/import\("[^"]+"\)\.[\w$]+|"(?:[^"\\]|\\.)*"|\/\*[\s\S]*?\*\//gu, "");
	for (const [word] of code.matchAll(/[A-Za-z_$][\w$]*/gu)) {
		if (word !== name && (module.declarations.has(word) || module.imports.has(word))) reach(file, word);
	}
}

const entry = resolve(scratch, `${ENTRY}.d.ts`);
const published = [...load(entry).exports];
for (const [name] of published) reach(entry, name);
const list = typeOnly => published.filter(([, item]) => item.typeOnly === typeOnly).map(([name]) => name).sort().join(", ");
await writeFile(resolve(dist, "store-worker.d.mts"), [
	`import { ${[...external].join(", ")} } from "${RUNTIME}";`,
	...[...emitted.values()].map(({ text }) => text),
	`export { ${list(false)} };`,
	`export type { ${list(true)} };`,
	"",
].join("\n"));
console.log(`store_worker_build=pass bytes=${output.bytes} declarations=${emitted.size} imports=${RUNTIME}`);
