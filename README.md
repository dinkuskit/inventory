# Dinkuskit Inventory

`* * *`

The inventory ledger for EmDash sites: tenant/site-scoped SKU and variant
identity, explicit locations, immutable movement receipts, reservations, and
operator-visible exceptions. The `@dinkuskit/inventory` npm package includes
the EmDash plugin and the `dinkus-inventory` CLI.

Dinkuskit Inventory is one product with one ledger. Its product contracts live
in [docs/CHARTER.md](docs/CHARTER.md).

## Kit direction

The canonical [vision](https://github.com/dinkuskit/.github/blob/main/VISION.md)
and [scope and planning](https://github.com/dinkuskit/.github/blob/main/ROADMAP.md)
set the direction of independently useful, connected tools. Inventory is optional
for the current [v1 store baseline](https://github.com/dinkuskit/.github/blob/main/ROADMAP.md#v1-store-baseline):
a store can use Commerce's manual availability without managed stock. When
Inventory is selected, it remains the sole physical-stock authority for its
pool. This direction does not restart Inventory work, reopen the superseded
WooCommerce/Katana bridge, or claim release readiness; current scope and status
remain below.

## Repository layout

| Path | What it is |
| --- | --- |
| `/` | The EmDash plugin and the npm package `@dinkuskit/inventory`: `emdash-plugin.jsonc`, `src/plugin.ts`, and the `dinkus-inventory` CLI in `bin/dinkus-inventory.mjs`, `src/cli/` and `src/client/`. |
| [`service/`](service/README.md) | The inventory ledger and the Cloudflare Workers that host it, with their own `package.json`, lockfile and tests. Never part of the npm package or the Registry bundle. |
| `tests/` | Plugin, CLI, release and repository workflow tests. |
| `tools/`, `bin/`, `scripts/` | Local proof hosts, verification commands and repository checks. |
| `docs/` | Product contracts, implementation notes and [releasing](docs/RELEASING.md). |

## Portable admin preview (#108)

The [admin integration guide](docs/implementation/portable-admin.md) covers the
optional React `@dinkuskit/inventory/admin-ui` grid and drawer and the React-free
`@dinkuskit/inventory/admin-contract` client and shopper labels. These are
built package subpaths for host integrations, not a new plugin install type,
and they never enter the Registry bundle. The Registry plugin keeps its Block
Kit views. The grid, inline counts, display editor, linked reverts and archive
controls are not embedded in those views; #108 tracks host integration and
follow-up warehouse screens.

## Install Inventory

In the EmDash Registry, choose **DinkusKit Inventory** for stable releases or
**DinkusKit Inventory (Beta)** for prereleases. For the CLI or an npm-based
integration, use the npm command for your channel.

| Channel | EmDash Registry slug | npm install command |
| --- | --- | --- |
| Stable | `dinkus-inventory` | `npm install @dinkuskit/inventory@latest` |
| Beta | `dinkus-inventory-beta` | `npm install @dinkuskit/inventory@beta` |

Check `npm view @dinkuskit/inventory dist-tags` before choosing a prerelease.
The `beta` tag can point to an older version than `latest`. The separate
`dinkus-inventory-beta` slug is for the Registry. Both npm channels use the
plugin ID `dinkus-inventory`.

See [what ships and where it runs](https://dinkuskit.com/docs/developers/contribute#what-ships-and-where-it-runs)
for the boundaries between Registry plugins, hosted services, the template,
the playground and developer-only test tools. Beta and stable plugin artifacts
do not include those developer preview controls.

DinkusKit plugins ship as EmDash Registry plugins: sandboxed and installed
from the plugin Registry, which is how most EmDash sites add plugins. The
Registry build is the supported product, and features are designed, tested and
documented for it first. A native entry (code a site registers in its own
configuration or Astro routes) is a developer and test setup only. It may not
offer features the Registry build lacks, except temporary gaps listed here with
the work that closes them. The project owner set this rule on 2026-10-08.

Inventory's plugin is the sandboxed Block Kit plugin at the root of this
repository. Neither the Registry plugin nor the npm package installs or
deploys the ledger in `service/`. To try the single-store adapter, follow the
[local pool guide](https://github.com/dinkuskit/inventory/blob/main/docs/implementation/local-pool-units.md#verify-locally)
from a checkout of this repository.

For each deployment, verify the Registry publisher identity and
make sure the plugin's declared hosts match the account and Inventory
endpoints. See [release setup](docs/RELEASING.md#one-time-setup-owner).

## v1 boundary

- Built for EmDash: a platform-neutral inventory kernel plus one generic
  standard-format sandboxed EmDash plugin with a real host-rendered Block Kit
  admin GUI. The same plugin artifact must work on a real store without
  storefront-specific code or a site-specific fork.
- Canonical production truth lives behind an Inventory-owned service. The
  Cloudflare adapter uses one SQLite-backed Durable Object per physical pool;
  every site and location mapped to that pool shares the same ledger.
- Movements are immutable receipts: adjustments, transfers, and stock-in with
  operation-typed reasons. Exactly one writer owns a pool; there is never a second stock
  ledger.
- Every stock mutation is an awaited, idempotent command. Success means the
  canonical writer committed the balance effects and immutable receipt
  together; a timeout remains unknown until the same command identity is
  resolved.
- EmDash, Commerce, the CLI, jobs, agents, and a future Discord adapter are
  permissioned clients of that same command engine. None reads the database or
  silently falls back to another stock counter.
- Commerce exposes `Manage stock?` per product. Managed products use exactly
  one site-configured provider: Dinkuskit Inventory by default, or one
  user-supplied conforming provider selected in advanced settings. Dinkuskit
  Inventory is the only first-party v1 integration. Unmanaged products send no
  stock commands, and Commerce owns no fallback production ledger.
- Opening a production stock ledger requires a separately approved physical
  count and reviewed opening balances before the storefront sells against it.
  No legacy adapter or shadow synchronization is in v1.
- Out of scope for v1: manufacturing orders, recipes/BOM, materials/batches,
  purchasing, production scheduling, costing, forecasting — this is not an
  MRP.

## Status

See the [charter](docs/CHARTER.md) for product scope, the
[command and receipt contract](docs/COMMAND-RECEIPT-CONTRACT.md) for mutation
semantics, and the [CLI specification](docs/CLI-SPEC.md) for operator commands.

The first executable kernel checkpoint implements one `Set opening balance`
command and its platform-neutral preview/confirmation boundary. Preview has no
stock effect, is usable immediately, expires after exactly five minutes, and
returns `expiresAt` for a future visible countdown. First confirmation binds
one command identity atomically; an exact retry can recover the original result
after expiry or a lost response. Tests prove atomic balance,
immutable-receipt, stable-result, replay, conflict, rejection, location,
restart, expiry, action/principal binding, and single-command confirmation
behavior. The kernel also exposes read-only, explicit-key balance lookup and
mutation-result lookup by receipt ID or command ID. Human receipt v2 records
the trusted EmDash user ID, display-name snapshot, and originating surface;
actor-like command fields cannot override it, and account renames do not alter
history or break exact retry. The kernel now also includes the Inventory-owned
location registry: permanent IDs, names reserved across active and archived
records, atomic create/rename/archive/restore receipts, active/archive reads,
and archive rejection for positive, negative, or reserved stock. A new opening
balance now resolves that registry inside its stock transaction: active
locations may commit, while unknown or archived locations receive stable
rejections without a balance or receipt. A read-only aggregate now accepts one
caller-supplied SKU and either one active location or all active locations. The
all-locations result returns exact on-hand, reserved, outgoing-transfer,
derived-available, expected, and in-transit totals plus a per-location
breakdown, including explicit zero rows; it does not
discover or synchronize Commerce catalog data. Inventory now also owns one
awaited `sku.register` command: a new visible Commerce SKU mints a permanent
opaque Inventory ID and one-time operational display name, while an existing
visible SKU returns its original record for Commerce confirmation. Registration
stores immutable setup actor/time audit but creates no balance or stock receipt.
The permanent Inventory ID reads at logical zero across active locations, and
opening previews and commands fail closed until that identity exists.
The kernel now also executes ordinary post-opening stock adjustments. Each
command names one explicit active location and permanent Inventory SKU, carries
one non-zero signed exact delta and a mandatory note-only reason, and is bound
to the previewed balance version. Five-minute preview shows before/after
on-hand, reserved, outgoing-transfer, available, expected, and in-transit
quantities plus the exact shortage when available stock goes negative. If
outgoing transfers contribute, the warning shows the quantities reserved for
orders and committed to transfers separately. Negative stock remains allowed.
Commit changes only on-hand, preserves order reservations and outgoing transfer
commitments, advances the version, and atomically creates one immutable receipt
with the trusted signed-in actor. Exact retries recover the original durable
result, changed contents conflict, stale previews reject, and corrections are
new linked receipts rather than edits.

### Local single-store beta (#102)

Inside the pool Durable Object, pass its `createCloudflareSqliteInventoryStore`
instance to `createLocalSingleStoreInventory({ store, siteId, poolId })`. Take
both IDs from trusted configuration. This in-process adapter makes no network
requests; it does not replace authentication or provision a Worker. Use the
existing kernel command, preview/confirmation, and read shapes. Construct
`checkoutInventoryPort({ binding, principal })` with a trusted provider and
fulfillment location. Its `reserve` and `release` take whole baskets; `pack`,
`packAll`, `packSome`, `unpack`, `deliver` and `undoDeliver` take ticket commands.

Registration fixes one unit per SKU: `each`, `g`, `kg`, `oz`, `lb`, `ml`,
`fl_oz` or `l`. A checkout line can specify `quantity: "0.25", unit: "kg"`;
legacy integer lines without a unit still mean `each`. For receiving, pass
`purchaseQuantity`, `purchaseUnit`, `stockUnitsPerPurchaseUnit` and `stockUnit`
to `convertInboundPackQuantity`. Use the resulting exact quantity as the
adjustment delta, never as a conversion rule inside the ledger.

Record returns by explicit adjustment at a separate, non-fulfillment location
with a reason and optional `{ kind: "lot", id }` reference. A refund does not
mutate stock. All-location totals include quarantine; checkout never uses
those totals. See `service/spec/cloudflare/local-store.test.mjs` for the full flow, and
the [local pool guide](docs/implementation/local-pool-units.md) for units, pack
conversion examples and local verification commands.

### Transfers and fulfillment

The stock-transfer kernel implements durable Created drafts, dispatch,
In-transit reopen, and whole-transfer receipt. A draft
has one permanent opaque transfer ID, an editable pool-unique `ST-...`
reference, explicit active origin and destination, one or more managed SKU
lines, an optional note, and expected dispatch and arrival dates. Zero
quantities are valid while Created. Positive quantities atomically commit
outgoing stock at the origin, reduce available stock, and add expected stock at
the destination without changing physical on-hand. Full Created edits rebalance
those effects; cancel records a durable Done/Canceled transfer and releases
them. Per-line read context shows customer-order-priority movable stock,
destination on-hand, and an explicit availability warning without counting the
current transfer twice. Dispatch requires positive quantities and atomically
decrements origin on-hand, removes its outgoing commitment, and moves
destination expected into in-transit; Inventory records the actual timestamp
automatically. Reopen applies the exact inverse, accepts an optional reason,
and preserves immutable dispatch and reversal actor history. Receive atomically
moves every full line from destination in-transit to destination on-hand,
establishes physical stock history there, and records the automatic receiver
and timestamp with no reason field. A shortage or damaged unit is a separate
reasoned destination adjustment after full receipt. Every command is versioned,
idempotent, actor-bearing, and committed with its immutable receipt. Partial
receipt and Received reversion remain later slices.

The Inventory Admin **Preview location move** form uses the existing Create,
Dispatch and Receive commands for a single SKU. If Create refuses the move
because the origin does not have enough available stock, nothing moved. The
administrator who started the move can edit the retained form and must preview
and confirm again. If the outcome is unknown, retry the original move instead.

The platform-neutral transfer read surface now also lists either Open or Done
work for one explicit active location or for All Locations. Open contains
Created and In-transit transfers; Done contains Received and Canceled
transfers. A location view includes both incoming and outgoing transfers, while
All Locations returns each transfer once when at least one endpoint is active.
An archived opposite endpoint remains visible and labeled; transfers whose two
endpoints are archived stay out of the normal list. Compact rows expose the
reference, status, current endpoint identities and names, product-line count,
and relevant lifecycle dates without leaking line quantities, notes, actors,
warnings, or receipts. Lifecycle-aware ordering and opaque keyset pagination
default to 50 rows and allow at most 100. This adds no schema migration,
Worker/CLI/GUI route, authentication, or mutation.

The kernel now also executes named order-line holds. `stock.reserve` mints a
permanent reservation ID for one active location, one managed SKU, one exact
positive quantity, and one public-safe order/line reference. It fails closed
when available stock is short. Available is on-hand minus existing holds minus
outgoing transfer commitments. One active hold exists per order line: matching
contents return the original hold, different contents conflict. `stock.release`
cancels the hold into durable history and returns reserved stock to available.
`stock.pack` consumes one open hold in full at Packed: on-hand and reserved
both drop; available stays the same. `stock.pack_all` packs one or more named
tickets in one shot, or none if any ticket is not an open hold.
`stock.pack_some` packs a named quantity from one ticket. Same ticket shrinks;
leftover stays reserved as partially packed; last bags or the full remaining
quantity finish the ticket as packed. Asking for more than remaining packs
none. `stock.unpack` names one ticket and restores all packed quantity onto the
same Not shipped ticket; leftover already reserved stays reserved. Retrying the
original reserve for that order line returns the same ticket and does not hold
more stock. `stock.deliver` names one or more packed tickets Commerce already
has. All become Delivered, or none if any is not fully packed. Status only;
counts do not change. Inventory does not store an order number. Unpack-some,
revert-from-Delivered, expiry, backorder, GUI, CLI, and live Commerce transport
remain later slices.

The real local SQLite test adapter remains explicitly development/test-only and
refuses production mode or in-memory use. It is not the final storage layer.
The first production-storage checkpoint is a private `dinkuskit-inventory`
Cloudflare Worker with a SQLite-backed Durable Object namespace and one object
database per explicit pool. Workers.dev and preview URLs are disabled, no route
is deployed, and its remote surface remains private and read-only: same-account
SKU-location inspection and aggregate SKU stock reads.
The source schema defines version 9 as the complete current real-database
schema, including Not shipped / partially packed / packed / Delivered
reservation status on top of location, managed-SKU, stock-transfer, and
reservation records plus the six stock dimensions. Fresh empty storage
initializes directly at version 9. Exact committed version-8 storage allows
packed tickets to become Delivered; exact version-7 storage renames live
reservation `active` to `not_shipped` then allows Delivered; exact version-6
storage first adds original quantity and partially packed status; exact
version-5 storage allows packed status; exact version-4 storage adds
reservation records then packed status; exact version-3 storage upgrades
through v4 to v9; exact version-2 storage moves through v3 to v9. Those paths
preserve prior durable records, and the v2 path backfills legacy balanced SKU
keys as stable managed identities.
Incompatible shapes fail closed without a partial upgrade. Workerd runtime
tests prove those transitions, but this is not a deployment or live-database
claim. Inventory mutations are not remotely exposed, no
storefront traffic is bound, and no physical stock cutover has happened.
The `dinkus-inventory` CLI calls the hosted API. See "Implementation status"
in [docs/CLI-SPEC.md](docs/CLI-SPEC.md) for its coverage.

Development is pinned to exact `emdash@1.8.0` with a lockfile. This is the
version the plugin is built and tested against, not a claim about the minimum
compatible version.

The locked development toolchain requires Node `>=24.15.0 <25` (CI pins 24.22.0). Its dependency tree
declares third-party lifecycle scripts, including install scripts for
`esbuild` and `workerd`. On the proof host, npm 11.13.0 does not implement `install-scripts` and did not
print `allowScripts` coverage warnings; another npm version or operator policy
may execute those scripts during `npm ci`. The
repository adds no lifecycle approval or bypass. Accepting this
development-only supply-chain boundary remains an explicit maintainer decision
at merge.

The root and `service/` have separate lockfiles. Run `npm ci` in both before
the commands below, which all run from the root.

```bash
npm test
npm ls emdash --depth=0
bin/verify-inventory quick
bin/verify-inventory full
```

The canonical verifier enforces [FEATURE_MAP.md](FEATURE_MAP.md), feature
entries, import boundaries, platform-neutral behavior, the Cloudflare workerd
runtime, deployment dry-runs of both Workers, the plugin bundle, and the npm
package contents. Focused diagnostics remain available:

```bash
bin/verify-opening-balance
bin/verify-location-registry
bin/verify-aggregate-stock-read
bin/verify-managed-sku
bin/verify-stock-adjustment
bin/verify-stock-transfer
bin/verify-stock-reservation
bin/verify-cloudflare-storage
```

Part of [DinkusKit](https://github.com/dinkuskit): commerce plugins and store
starter for [EmDash](https://github.com/emdash-cms/emdash) sites.

Under construction, dogfooding in the open. MIT.
