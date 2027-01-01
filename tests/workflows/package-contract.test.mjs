import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";

const root = resolve(import.meta.dirname, "../..");
const json = (path) => JSON.parse(readFileSync(resolve(root, path), "utf8"));
const pkg = json("package.json");
const service = json("service/package.json");

test("the root package is the public @dinkuskit/inventory plugin and CLI", () => {
	assert.equal(pkg.name, "@dinkuskit/inventory");
	assert.equal(pkg.private, undefined);
	assert.deepEqual(pkg.publishConfig, { access: "public" });
	assert.equal(pkg.license, "MIT");
	assert.equal(pkg.repository.url, "git+https://github.com/dinkuskit/inventory.git");
	assert.equal(pkg.exports["."].default, "./dist/index.mjs");
	assert.equal(pkg.exports["./sandbox"], "./dist/plugin.mjs");
	assert.equal(pkg.bin["dinkus-inventory"], "./bin/dinkus-inventory.mjs");
	assert.equal(pkg.peerDependencies.emdash, pkg.devDependencies.emdash);
	assert.equal(pkg.dependencies, undefined, "the bundled plugin and the CLI need nothing at run time");
	assert.equal(json("emdash-plugin.jsonc").version, undefined, "package.json owns the version");
});

test("the packed tarball holds only the plugin, its manifest, CLI, portable admin and Store Worker builds", () => {
	if (!existsSync(resolve(root, "dist/plugin.mjs")) || !existsSync(resolve(root, "dist/admin-ui.mjs")) || !existsSync(resolve(root, "dist/store-worker.mjs"))) {
		execFileSync("npm", ["run", "build"], { cwd: root, stdio: "pipe" });
	}
	const output = JSON.parse(
		execFileSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], { cwd: root, encoding: "utf8" }),
	);
	const [tarball] = Array.isArray(output) ? output : Object.values(output);
	assert.deepEqual(tarball.files.map(({ path }) => path).sort(), [
		"LICENSE",
		"README.md",
		"bin/dinkus-inventory.mjs",
		"dist/admin-contract.d.mts",
		"dist/admin-contract.mjs",
		"dist/admin-types/admin-contract/http.d.ts",
		"dist/admin-types/admin-contract/index.d.ts",
		"dist/admin-types/admin-ui/drawer.d.ts",
		"dist/admin-types/admin-ui/index.d.ts",
		"dist/admin-types/admin-ui/receiving.d.ts",
		"dist/admin-types/admin-ui/settings.d.ts",
		"dist/admin-types/admin-ui/transfers.d.ts",
		"dist/admin-types/admin-ui/use-admin.d.ts",
		"dist/admin-ui.d.mts",
		"dist/admin-ui.mjs",
		"dist/index.d.mts",
		"dist/index.mjs",
		"dist/inventory-admin.css",
		"dist/manifest.json",
		"dist/plugin.d.mts",
		"dist/plugin.mjs",
		"dist/store-worker.d.mts",
		"dist/store-worker.mjs",
		"emdash-plugin.jsonc",
		"package.json",
		"src/cli/commands.mjs",
		"src/cli/kernel.mjs",
		"src/cli/pending-store.mjs",
		"src/cli/spec.mjs",
		"src/client/inventory-client.mjs",
	]);
});

test("the Store Worker is an explicit server-only subpath", () => {
	assert.deepEqual(pkg.exports["./store-worker"], { types: "./dist/store-worker.d.mts", default: "./dist/store-worker.mjs" });
	assert.doesNotMatch(readFileSync(resolve(root, "dist/store-worker.mjs"), "utf8"), /inventory\.dinkuskit\.com|from ["'](?:react|emdash|node:)/);
	const specifiers = [...readFileSync(resolve(root, "dist/store-worker.d.mts"), "utf8").matchAll(/from "([^"]+)"|import\("([^"]+)"\)/gu)];
	assert.deepEqual(specifiers.map(([, from, inline]) => from ?? inline), ["cloudflare:workers"]);
});

// The Workers types are a service dependency. Release jobs install the root
// alone; bin/verify-inventory and pull request CI always install both.
const workersTypes = "service/node_modules/@cloudflare/workers-types";
test("a consuming Worker compiles against the built Store Worker declarations", {
	skip: existsSync(resolve(root, workersTypes)) ? false : "service dependencies are not installed",
}, () => {
	execFileSync(resolve(root, "node_modules/.bin/tsc"), ["--ignoreConfig", "--strict", "--noEmit", "--module", "esnext",
		"--moduleResolution", "bundler", "--lib", "es2023", "--types", `./${workersTypes}`,
		"tests/workflows/store-worker-consumer.ts"], { cwd: root, stdio: "inherit" });
});

test("the portable admin subpaths are built files with an optional React peer", () => {
	assert.deepEqual(pkg.exports["./admin-contract"], { types: "./dist/admin-contract.d.mts", default: "./dist/admin-contract.mjs" });
	assert.deepEqual(pkg.exports["./admin-ui"], { types: "./dist/admin-ui.d.mts", default: "./dist/admin-ui.mjs" });
	assert.equal(pkg.exports["./admin-ui/inventory-admin.css"], "./dist/inventory-admin.css");
	assert.equal(pkg.peerDependencies.react, ">=18");
	assert.deepEqual(pkg.peerDependenciesMeta, { react: { optional: true } });
});

test("the hosted service stays private and shares the plugin's dependency pins", () => {
	assert.equal(service.name, "@dinkuskit/inventory-service");
	assert.equal(service.private, true);
	assert.deepEqual(service.engines, pkg.engines);
	assert.equal(readFileSync(resolve(root, ".nvmrc"), "utf8").trim().split(".")[0], "24");
	for (const name of ["jose", "zod", "typescript"]) {
		const pin = service.dependencies[name] ?? service.devDependencies[name];
		assert.equal(pkg.devDependencies[name], pin, `${name} differs between package.json and service/package.json`);
		assert.equal(json("package-lock.json").packages[`node_modules/${name}`].version, pin);
		assert.equal(json("service/package-lock.json").packages[`node_modules/${name}`].version, pin);
	}
});
