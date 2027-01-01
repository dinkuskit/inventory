import { bundlePlugin } from "@emdash-cms/plugin-cli";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, rm } from "node:fs/promises";
import { resolve } from "node:path";
import { findForbiddenRegistryCode, findForbiddenSandboxImports } from "./registry-react-policy.mjs";

// Runs the official Registry packaging on this repository's root plugin, so a
// backend over the 128 KiB per-file cap (RFC 0001) fails the build instead of a
// later install. bundlePlugin enforces the limit; this reports the headroom.
const REGISTRY_FILE_LIMIT_BYTES = 128 * 1024;
const forbidden = await findForbiddenSandboxImports(resolve("src/plugin.ts"));
if (forbidden.length) throw new Error(`the Registry plugin is Block Kit only; React and Kumo belong to ./admin-ui:\n${forbidden.join("\n")}`);
const directory = resolve(".tmp/registry-bundle");
await rm(directory, { recursive: true, force: true });
const extracted = resolve(directory, "extracted");
await mkdir(extracted, { recursive: true });
const artifact = await bundlePlugin({ dir: resolve("."), outDir: resolve(directory, "build") });
execFileSync("tar", ["-xf", artifact.tarballPath, "-C", extracted]);
const backend = await readFile(resolve(extracted, "backend.js"));
const manifest = JSON.parse(await readFile(resolve(extracted, "manifest.json"), "utf8"));
// The portable React admin subpaths (#108) ship beside the plugin, never inside its sandbox.
const leaked = [...findForbiddenRegistryCode(backend.toString("utf8")), ...["InventoryAdminApp", "createHttpAdminClient", "dk-inv"].filter(marker => backend.includes(marker))];
if (leaked.length) throw new Error(`the Registry backend must not bundle the portable admin: ${leaked.join(", ")}`);
if (manifest.id !== "dinkus-inventory") throw new Error(`unexpected plugin id ${manifest.id}`);
// The one public route is the store-proof receipt DinkusKit.com reads during Connect.
if (manifest.routes.some(route => route.public && route.name !== "store-proof")) throw new Error("the Inventory plugin's only public route is store-proof");
console.log([
  "registry_bundle=pass",
  `backend_bytes=${backend.byteLength}`,
  `headroom_bytes=${REGISTRY_FILE_LIMIT_BYTES - backend.byteLength}`,
  `backend_sha256=${createHash("sha256").update(backend).digest("hex")}`,
  `hosts=${manifest.allowedHosts.join(",")}`,
].join(" "));
