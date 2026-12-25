# DinkusKit Inventory service

The inventory ledger and the Cloudflare Workers that host it. This directory has
its own `package.json` and lockfile, and nothing in it reaches the
`@dinkuskit/inventory` npm package or the Registry bundle, except the few shared
modules the plugin compiles in from `src/features/managed-sku` and
`src/features/store-connect`.

It has not been deployed for production use. See Status in the
[repository README](../README.md).

## Layout

| Path | What it is |
| --- | --- |
| `src/domain/`, `src/application/`, `src/features/` | The platform-neutral ledger. [FEATURE_MAP.md](../FEATURE_MAP.md) says which feature owns what. |
| `src/storage/` | The storage port, the Cloudflare SQLite adapter and a local-test adapter. |
| `src/cloudflare/` | The Workers and Durable Objects. |
| `spec/` | Tests. `spec/handoff/` runs the plugin at the repository root against this service. |
| `tools/` | Local proof programs used by `../bin/prove-*-real`. |

## Workers

| Config | Worker | Purpose |
| --- | --- | --- |
| `wrangler.jsonc` | `dinkuskit-inventory` | Private, read-only stock reads for the same Cloudflare account |
| `wrangler.hosted.jsonc` | `dinkuskit-inventory-hosted` | The HTTP API the plugin and CLI call |
| `wrangler.probe.jsonc`, `wrangler.*-proof.jsonc` | none | Local probes and proofs; never deployed |

Neither Worker has a public route in this repository, and `workers.dev` and
preview URLs are off.

## Run the checks

From this directory, on Node 24:

```sh
npm ci
npm run typecheck
npm test
npm run build
```

`npm run build` is a Wrangler dry run of both Workers. It uploads nothing.
`npm run test:handoff` also needs `npm ci` at the repository root, because it
loads the plugin. `../bin/verify-inventory full` runs all of this together with
the plugin checks.

Run every Wrangler command from this directory. Deploying needs the owner's
explicit approval.
