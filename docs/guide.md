# Inventory integration and development

[Back to Inventory](../README.md)

[Repository layout](#repository-layout) ·
[Install Inventory](#install-inventory) ·
[Portable admin preview (#108)](#portable-admin-preview-108) ·
[v1 boundary](#v1-boundary) ·
[Status](#status) ·
[Development](#development)

## Repository layout

| Path | What it is |
| --- | --- |
| `/` | The EmDash plugin and the npm package `@dinkuskit/inventory`: `emdash-plugin.jsonc`, `src/plugin.ts`, and the `dinkus-inventory` CLI in `bin/dinkus-inventory.mjs`, `src/cli/` and `src/client/`. |
| [`service/`](../service/README.md) | The inventory ledger and the Cloudflare Workers that host it, with their own `package.json`, lockfile and tests. Never part of the npm package or the Registry bundle. |
| `tests/` | Plugin, CLI, release and repository workflow tests. |
| `tools/`, `bin/`, `scripts/` | Local proof hosts, verification commands and repository checks. |
| `docs/` | Product contracts, implementation notes and [releasing](RELEASING.md). |

## Install Inventory

The released plugin provides the admin interface. The
[service](../service/README.md) has no production deployment. To try the
ledger without a service, use the [local tests](implementation/local-pool-units.md#verify-locally).
The Registry plugin connects to `inventory.dinkuskit.com` and uses
`dinkuskit.com` for account approval. It cannot point to a local test
ledger. For a site with service access, install **DinkusKit Inventory**
(`dinkus-inventory`) from the Registry. Its test channel is `dinkus-inventory-beta`.
For the CLI, local testing, or programmatic integration, install the npm
package:

```bash
npm install @dinkuskit/inventory
```

Inventory's plugin is the sandboxed Block Kit plugin at the root of this
repository. Neither the Registry plugin nor the npm package installs or
deploys the ledger in `service/`. To try the single-store adapter, follow the
[local pool guide](implementation/local-pool-units.md#verify-locally)
from a checkout of this repository.

For each deployment, verify the Registry publisher identity and
make sure the plugin's declared hosts match the account and Inventory
endpoints. See [release setup](RELEASING.md#one-time-setup-owner).

## Portable admin preview (#108)

The [admin integration guide](implementation/portable-admin.md) covers the
optional React `@dinkuskit/inventory/admin-ui` grid and drawer and the React-free
`@dinkuskit/inventory/admin-contract` client and shopper labels. These are
built package subpaths for host integrations, not a new plugin install type,
and they never enter the Registry bundle. The Registry plugin keeps its Block
Kit views. The grid, inline counts, display editor, linked reverts and archive
controls are not embedded in those views; #108 tracks host integration and
follow-up warehouse screens.

## v1 boundary

- Built for EmDash: a platform-neutral inventory kernel plus one generic
  standard-format sandboxed EmDash plugin with a real host-rendered Block Kit
  admin GUI. The same plugin artifact must work on a real store without
  storefront-specific code or a site-specific fork.
- A connected site uses the Inventory service as its stock ledger. The
  Cloudflare adapter uses one SQLite-backed Durable Object per physical pool.
  Within the service, every site and location mapped to that pool shares the same ledger.
- Movements are immutable receipts: adjustments, transfers, and stock-in with
  operation-typed reasons. Exactly one writer owns a pool; there is never a second stock
  ledger.
- Every stock mutation is an awaited, idempotent command. Success means the
  canonical writer committed the balance effects and immutable receipt
  together; a timeout remains unknown until the same command identity is
  resolved.
- EmDash, Commerce, the CLI and jobs use the same command engine. Clients
  must respect its permissions and never fall back to another stock counter.
- Commerce's Registry build currently supports manual availability. For a
  managed integration, the library can use one provider for the site, either
  DinkusKit Inventory or a conforming alternative. Unmanaged products send
  no stock commands, and Commerce keeps no fallback ledger.
- Opening a production stock ledger requires a separately approved physical
  count and reviewed opening balances before the storefront sells against it.
  No legacy adapter or shadow synchronization is in v1.
- Out of scope for v1: manufacturing orders, recipes/BOM, materials/batches,
  purchasing, production scheduling, costing, forecasting — this is not an
  MRP.

## Status

See the [charter](CHARTER.md) for product scope, the
[command and receipt contract](COMMAND-RECEIPT-CONTRACT.md) for mutation
semantics, and the [CLI specification](CLI-SPEC.md) for operator commands.

### Opening counts and adjustments

The `Set opening balance` command starts with a preview. It changes no stock,
is usable immediately, expires after exactly five minutes and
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

The local adapter tests exercise reservations without a live checkout.
Commerce’s Registry build does not make those calls.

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
the [local pool guide](implementation/local-pool-units.md) for units, pack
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

The Inventory Admin **Preview location move** form uses three separate commands
for one SKU: Create, Dispatch and Receive. Check which step stopped:

- **Not enough stock to move**: Create was refused. No stock was committed.
  Edit the retained form, then preview and confirm again.
- **Not enough stock to dispatch**: Create succeeded. Dispatch was refused,
  but Dispatch did not release the stock committed at the source. Copy the
  transfer ID before selecting **Back to Inventory**. Check that transfer
  before starting another move. Dismissing the message does not cancel it.
- **Outcome unknown / pending**: use **Retry move** on the original request.
  Do not start a second move.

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
has. All become Delivered, or none if any is not fully packed. Stock counts do not change. Use `stock.undo_deliver` to reverse a delivery
status. Inventory does not store the order number. These operations in the
ledger do not enable reservations in Commerce's Registry checkout.

### Storage and migrations

Use the local SQLite adapter for development and tests. It refuses production
mode and in-memory storage. The [service](../service/README.md) has two Workers.
The private `dinkuskit-inventory` Worker serves same-account stock reads with a
SQLite-backed Durable Object per pool. The plugin and CLI call the separate
[`dinkuskit-inventory-hosted` API](../service/src/cloudflare/hosted-worker.ts)
for authorized reads and changes. Neither configuration declares a public
route. Workers.dev and preview URLs are disabled.

The [Cloudflare schema](../service/src/cloudflare/schema.ts) uses version 9, including Not shipped / partially packed / packed / Delivered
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
Incompatible shapes stop the migration before a partial upgrade. Local workerd
tests cover these transitions. They don't verify production data or a physical
stock cutover. See the [CLI specification](CLI-SPEC.md) for the commands
available against the hosted API.

## Development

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

The canonical verifier enforces [FEATURE_MAP.md](../FEATURE_MAP.md), feature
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
