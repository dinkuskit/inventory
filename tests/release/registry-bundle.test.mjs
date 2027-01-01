import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { findForbiddenRegistryCode, findForbiddenSandboxImports } from "../../scripts/registry-react-policy.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));

test("React and Kumo never reach the Registry backend.js", async () => {
  for (const code of ['import{jsx as e}from"react/jsx-runtime";', 'export{Button}from"@cloudflare/kumo";', 'import("react-dom/client");',
    'const e=Symbol.for("react.transitional.element");', "e.__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;"]) {
    assert.notDeepEqual(findForbiddenRegistryCode(code), [], code);
  }
  assert.deepEqual(findForbiddenRegistryCode("export default { admin: () => ({ blocks: [] }) };"), []);
  // npm test builds and unpacks the real Registry archive first (scripts/check-registry-bundle.mjs).
  const backend = await readFile(join(root, ".tmp/registry-bundle/extracted/backend.js"));
  assert.ok(backend.byteLength < 120 * 1024, `Registry backend: ${backend.byteLength} bytes`);
  assert.deepEqual(findForbiddenRegistryCode(backend.toString("utf8")), []);
});

test("the sandbox source graph refuses React and Kumo while ./admin-ui may use them", async (t) => {
  assert.deepEqual(await findForbiddenSandboxImports("src/plugin.ts", root), []);

  const fixture = await mkdtemp(join(tmpdir(), "inventory-registry-react-"));
  t.after(() => rm(fixture, { recursive: true, force: true }));
  await mkdir(join(fixture, "src/admin-ui"), { recursive: true });
  const sandbox = async (files) => {
    for (const [name, source] of Object.entries(files)) await writeFile(join(fixture, "src", name), source);
    return findForbiddenSandboxImports("src/plugin.ts", fixture);
  };
  // The native admin entry imports React and Kumo; it is outside the sandbox graph, so the plugin passes.
  assert.deepEqual(await sandbox({
    "plugin.ts": 'import { routes } from "./routes.ts";\nexport default { routes };',
    "routes.ts": 'import "emdash";\nexport const routes = {};',
    "admin-ui/index.tsx": 'import { useState } from "react";\nimport { Button } from "@cloudflare/kumo";\nexport const App = () => <Button>{useState(0)[0]}</Button>;',
  }), []);
  assert.deepEqual(await sandbox({ "routes.ts": 'import { createRoot } from "react-dom/client";\nexport const routes = { createRoot };' }),
    ["src/routes.ts imports react-dom/client"]);
  assert.deepEqual(await sandbox({ "routes.ts": 'export const routes = { kumo: () => import("@cloudflare/kumo") };' }),
    ["src/routes.ts imports @cloudflare/kumo"]);
  // Reaching the admin entry from the sandbox is refused.
  assert.deepEqual(await sandbox({ "routes.ts": 'export { App as routes } from "./admin-ui/index.tsx";' }),
    ["src/admin-ui/index.tsx is JSX in the sandbox source graph", "src/admin-ui/index.tsx imports react", "src/admin-ui/index.tsx imports @cloudflare/kumo"]);
});

test("the built ./admin-ui imports the host's React and Kumo while dist/plugin.mjs has neither", async () => {
  const ui = await readFile(join(root, "dist/admin-ui.mjs"), "utf8");
  const imported = [...ui.matchAll(/^import .*?from "([^"]+)";$/gms)].map(([, specifier]) => specifier);
  assert.ok(imported.includes("@cloudflare/kumo") && imported.includes("react"), imported.join(", "));
  // Imported, not inlined: a second copy would not share the host's React or Kumo.
  assert.doesNotMatch(ui, /node_modules\/(?:react|@cloudflare\/kumo)\/|react\.(?:transitional\.)?element/);
  assert.deepEqual(findForbiddenRegistryCode(await readFile(join(root, "dist/plugin.mjs"), "utf8")), []);
  const pkg = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
  const host = JSON.parse(await readFile(join(root, "node_modules/@emdash-cms/admin/package.json"), "utf8"));
  assert.equal(pkg.peerDependencies["@cloudflare/kumo"], host.dependencies["@cloudflare/kumo"], "match the Kumo EmDash Admin pins");
});
