import { build } from "esbuild";

// The sandboxed Registry plugin is Block Kit JSON only. React and Kumo are for
// trusted native admin entries: the portable ./admin-ui subpath (#108) is built
// on its own by scripts/build-admin.mjs and may use them; src/plugin.ts may not.
const FORBIDDEN_PACKAGE = String.raw`(?:react|react-dom|@cloudflare\/kumo)(?:\/[^"'\`]*)?`;
const FORBIDDEN_SPECIFIER = new RegExp(`^${FORBIDDEN_PACKAGE}$`);
const FORBIDDEN_REGISTRY_CODE = [
  // import/export from, side-effect import, import() and require(), minified or not.
  new RegExp(String.raw`(?:\bfrom|\bimport|\brequire)\s*\(?\s*(["'\`])${FORBIDDEN_PACKAGE}\1`, "g"),
  // A copy of React or Kumo inlined into the bundle.
  /(["'`])react\.(?:transitional\.)?element\1/g,
  /__SECRET_INTERNALS_DO_NOT_USE_OR_YOU_WILL_BE_FIRED|__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE/g,
  /node_modules\/(?:react|react-dom|@cloudflare\/kumo)\//g,
];

/** Returns each React or Kumo reference found in Registry backend code. */
export function findForbiddenRegistryCode(code) {
  return [...new Set(FORBIDDEN_REGISTRY_CODE.flatMap(pattern => [...code.matchAll(pattern)].map(([match]) => match)))];
}

/** Walks the sandbox entry's local source graph; packages stay external, so each bare import is checked by name. */
export async function findForbiddenSandboxImports(entry, root = process.cwd()) {
  const { metafile } = await build({
    entryPoints: [entry], absWorkingDir: root, bundle: true, write: false, metafile: true,
    packages: "external", format: "esm", platform: "neutral", logLevel: "silent",
  });
  return Object.entries(metafile.inputs).flatMap(([file, { imports }]) => [
    ...(/\.[jt]sx$/.test(file) ? [`${file} is JSX in the sandbox source graph`] : []),
    ...imports.filter(({ path, external }) => external && FORBIDDEN_SPECIFIER.test(path)).map(({ path }) => `${file} imports ${path}`),
  ]);
}
