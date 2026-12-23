# Registry plugin cold-start optimization — 2026-12-13

Repository: `dinkuskit/inventory`. Base: `be54abd57f955908c1823a1f9778c99ebb9346c3` (`main`).
Branch: `perf/inventory-cold-start-20261213`.

## Diagnosis

Profiling `plugins/emdash-inventory/dist/plugin.mjs` with V8 `--cpu-prof`, esbuild metafiles, and `emdash-plugin-size-bench` (`workerd` via `CloudflareSandboxRunner`) showed why the Inventory Registry backend had a disproportionate cold-start cost relative to its byte size:

- On `be54abd`, `dist/plugin.mjs` was **81,480 bytes** (`31,400 B` = `37.6%` `zod/v4`, `47,541 B` = `56.9%` `plugin.ts`, `4,559 B` = `5.5%` `protocol.ts`).
- Over 95% of V8 module-evaluation CPU was spent inside Zod v4's `$constructor` (`Object.defineProperty`, `Set`/`WeakSet`/`WeakMap` trait wiring, getter bindings) eagerly constructing ~380 schema nodes across 48 named schemas at top-level import (`eval = 4.11 ms` vs `0.16 ms` on a larger zero-Zod Registry backend).
- Local `workerd` does not enforce Worker Loader's `cpuMs: 50` limit, and Cloudflare edge runs (`emdash-plugin-size-bench`) show one-off startup overruns are absorbed by per-isolate flexibility, while sustained route CPU overruns trip `Worker exceeded CPU time limit.`. Eliminating eager Zod construction cuts both cold-start CPU and first-request latency simultaneously.

## Change

1. **Zero-dependency micro-schema engine (`src/features/store-connect/schema.ts`):**
   - Implements the exact validation subset used by Store Connect and the Registry plugin (`string` with `trim`/`minLength`/`maxLength`/`url`/`iso.date`, `number` with `int`/`positive`/`nonnegative`/`maximum`, `boolean`, `literal`, `enum`, `unknown`/`any`, `optional`, `nullable`, `_default`, `array` with `minLength`/`length`, `object`/`strictObject`/`extend`/`omit`/`catchall`, `discriminatedUnion`, `union`, and `lazy`) with zero external dependencies and lazily-allocated primitive singletons.
   - Preserves `.parse()`, `.safeParse()`, `z.infer<typeof ...>`, strictness, trimming, safe-integer checks, calendar ISO date checks, non-aliasing default arrays, and Zod v4 issue codes/paths (`SchemaError.issues` + JSON message).
2. **Zero eager top-level schema construction (`src/features/store-connect/protocol.ts`, `plugins/emdash-inventory/src/plugin.ts`):**
   - Wrapped exported Store Connect schemas in `/*#__PURE__*/ z.lazy(...)` so V8's PreParser skips schema bodies on cold import and Rolldown tree-shakes unused schemas (`tokenRequestSchema`) from the plugin bundle.
   - Grouped internal plugin schemas into a memoized `buildPluginSchemas()` factory with lazy sub-schemas and converted top-level helper arrows/sets into `function` declarations (92.5% of the `56,710 B` bundle is lazily pre-parsed `FunctionDeclaration` code; `eval = 0.053 ms`).
   - Hoisted repeated inline schemas (`errorBodySchema`, `operationsListSchema`, `connectionIdQuerySchema`) and repeated Block Kit UI constructors (`alert`, `section`, `context`, `unavailablePage`).
3. **Regression coverage (`tests/store-connect/schema-parity.test.mjs`):**
   - Permanent unit tests verifying micro-schema edge cases and parity against `zod/mini` on exported Store Connect schemas.
4. **Rejected experiment:**
   - Lossless AST top-level string-literal pooling (`54,139 B` -> `51,296 B`, `-2.8 KB`) regressed both `cold_import_ms` (`0.838 ms` -> `0.899 ms`) and `first_request_total_ms` (`3.323 ms` -> `3.809 ms`) due to added module-scope bindings, so it was discarded.

## Benchmarks (`workerd` via `emdash-plugin-size-bench`)

Measured on Apple M5 Max (`darwin 25.5.0 arm64`, Node `v24.22.1`, `@cloudflare/workerd-darwin-arm64@1.20261006.1`).

### Cold isolate startup (`N = 50` fresh isolates per payload, 5 shuffled passes)

| Payload | Size | Extra p50 [95% CI] | Outer cold p50 [95% CI] | Cold p50 | Cold p90 | Warm p50 | Errors |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `real-audit-log` (control) | 5 KB | `0.3 [0.1–0.3] ms` | `2.6 [2.6–2.7] ms` | `2 ms` | `3 ms` | `0 ms` | 0 |
| `real-dinkus-inventory` (full `zod`, `fd2df02`) | 128 KB | `9.9 [9.8–10.1] ms` | `12.4 [12.3–12.5] ms` | `12 ms` | `12 ms` | `0 ms` | 0 |
| `real-dinkus-inventory-zodmini` (`zod/mini`, `#53`) | 74 KB | `5.3 [5.2–5.3] ms` | `7.7 [7.7–7.9] ms` | `7 ms` | `8 ms` | `0 ms` | 0 |
| **`real-dinkus-inventory-opt` (this branch)** | **55 KB** | **`1.0 [1.0–1.0] ms`** | **`3.3 [3.3–3.4] ms`** | **`3 ms`** | **`3 ms`** | **`0 ms`** | **0** |
| `real-dinkus-commerce` (reference) | 114 KB | `2.6 [2.5–2.6] ms` | `5.0 [4.9–5.0] ms` | `5 ms` | `5 ms` | `0 ms` | 0 |
| `real-combo-commerce-inventory` (full `zod`) | 243 KB | `12.0 [12.0–12.1] ms` | `14.6 [14.4–14.6] ms` | `14 ms` | `15 ms` | `0 ms` | 0 |
| `real-combo-commerce-inventory-zodmini` | 189 KB | `7.3 [7.2–7.4] ms` | `9.8 [9.7–9.9] ms` | `9 ms` | `10 ms` | `0 ms` | 0 |
| **`real-combo-commerce-inventory-opt` (this branch)** | **170 KB** | **`3.2 [3.1–3.2] ms`** | **`5.6 [5.5–5.7] ms`** | **`5 ms`** | **`6 ms`** | **`0 ms`** | **0** |

Speedups on `extra` cold ms (`N = 50`):
- **`9.9×`** faster than full-Zod `real-dinkus-inventory` (`9.9 ms` -> `1.0 ms`).
- **`5.3×`** faster than `zod/mini` `#53` (`5.3 ms` -> `1.0 ms`), and **`5.9×`** faster than `be54abd` (`5.9 ms` -> `1.0 ms`, `N = 30`).
- **`3.75×`** faster combo vs full-Zod (`12.0 ms` -> `3.2 ms`) and **`2.28×`** faster combo vs `zod/mini` (`7.3 ms` -> `3.2 ms`), adding only **`+0.6 ms`** over Commerce alone (`2.6 ms`).

### Anti-gaming `first_request_total_ms` (`N = 30` cold `workerd` isolates + D1 `_plugin_storage`)

Each fresh isolate runs cold load plus 3 representative inventory operations:
1. Invalid-payload rejection (malformed admin action, blank `store-proof` ID, invalid upstream adjustment preview with 0 KV writes).
2. Persisted stock adjustment write (`preview_adjustment` -> D1 KV -> `confirm_adjustment` -> CAS transition `preview -> pending -> committed`).
3. Duplicate-write race / retry safety (post-commit duplicate confirm no-op + concurrent `Promise.all` confirm CAS race verifying exactly one upstream confirm POST).

| Version | Bundle bytes | Cold + Op 1 p50 | Remaining Ops p50 | `first_request_total` p50 | `first_request_total` p90 |
| --- | ---: | ---: | ---: | ---: | ---: |
| `be54abd` (`zod/mini`) | 81,480 B | `15.11 ms` | `272.85 ms` | `286.05 ms` | `368.03 ms` |
| **This branch** | **56,710 B** | **`4.36 ms`** (`3.47×`) | **`89.97 ms`** (`3.03×`) | **`94.60 ms`** (`3.02×`) | **`125.65 ms`** (`2.93×`) |

### V8 `SourceTextModule` micro-profile (`N = 25` cold contexts + 3 ops)

| Version | Bundle bytes | `parse_ms` | `eval_ms` | `cold_import_ms` | `ops3_ms` | `first_request_total_ms` |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `be54abd` (`zod/mini`) | 81,480 B | `1.457 ms` | `4.114 ms` | `5.565 ms` | `3.855 ms` | `9.518 ms` |
| **This branch** | **56,710 B** | **`0.667 ms`** | **`0.053 ms`** (`77.6×`) | **`0.717 ms`** (`7.76×`) | **`2.488 ms`** | **`3.256 ms`** (`2.92×`) |

## Correctness Verification

- **Golden schema parity oracle against `be54abd` (`zod/mini`):**
  - `48` named schemas (`plugin.*` + `protocol.*`), `0` missing, `144,000` seeded random + boundary inputs (`58,985` accepted, `85,015` rejected): **`0` data mismatches, `0` issue-shape mismatches**.
- **`bin/verify-inventory full`:** PASS
  - Architecture audit (`inventory_architecture=clean`) + `repository-architecture.test.mjs` (3/3)
  - `tsc --project tsconfig.cloudflare.json` + `tsc --project tsconfig.plugin.json`
  - Node suite: `336/336` PASS (including `tests/store-connect/schema-parity.test.mjs`)
  - Cloudflare storage suite: `36/36` PASS
  - Hosted runtime suite: `30/30` PASS
  - `npm run bundle:plugin`: PASS (`56,710 B`, gzip `15.12 kB`, 0 external imports, routes `admin, store-proof`, `74,362 B` headroom under 128 KiB Registry ceiling)

No public API, route contract, storage schema, or Registry manifest changed. Hosted service workers continue to use full `zod`.
