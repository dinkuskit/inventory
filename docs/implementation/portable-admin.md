# Portable inventory admin v1 (#108)

The React grid and the sandboxed Registry plugin are separate clients, not
separate inventory systems. The Registry plugin still renders Block Kit. The
npm package `@dinkuskit/inventory` publishes the two portable subpaths as built
ES modules with declarations (`scripts/build-admin.mjs`); `admin-ui` needs an
optional React 18+ peer. Server and shopper imports do not load React, and
neither subpath enters the sandboxed Registry bundle.

| Subpath | Source |
| --- | --- |
| `@dinkuskit/inventory/admin-contract` | `service/src/admin-contract/` |
| `@dinkuskit/inventory/admin-ui` | `src/admin-ui/` |
| `@dinkuskit/inventory/admin-ui/inventory-admin.css` | `src/admin-ui/inventory-admin.css` |

## Host integration

Mount a stable client and import the scoped stylesheet once:

```tsx
import { createHttpAdminClient } from "@dinkuskit/inventory/admin-contract";
import { InventoryAdminApp } from "@dinkuskit/inventory/admin-ui";
import "@dinkuskit/inventory/admin-ui/inventory-admin.css";

// The host supplies authenticated same-origin fetch with write CSRF protection.
const client = createHttpAdminClient(adminFetch);
<InventoryAdminApp client={client} scope={adminScope} />;
```

`scope` must be stable and distinct per user, site, pool and location binding.
Use an opaque non-secret identifier. The tab stores the exact pending command
in session storage before sending it. A lost or malformed reply blocks further
writes and offers original-ID replay, including after a reload. An explicit
version conflict is terminal: review the current count before a new attempt.

On the server, the ledger service entry (`service/src/index.ts`) exports
`createAdminHandler(authorize)`, which returns a Web Request handler.
The host must authenticate every request, require an administrator, enforce
CSRF on writes and resolve the authorized pool **before** returning a client
from `authorize`. Throw `InventoryError("UNAUTHENTICATED", ...)` or
`InventoryError("FORBIDDEN", ...)` on denial. No public route is mounted by
this package. Inside the single-store pool writer construct the client with
`createInventoryAdmin({ store, principal, siteId, poolId, locationId, returnsId, catalog })`.
Use trusted configuration and the verified actor, never request parameters.
`locationId` is fulfillment; `returnsId` must be a different active location
excluded from checkout. `catalog` supplies unique `{ sku, displayName, category? }`
items, including those not yet tracked. The principal must be authorized for
pool-wide SKU management, not just one location.

## Receive a delivery

In the React app, track the SKUs under **Stock**. In **Settings**, turn on
**Enable Purchase Orders & Receiving**. This is off by default. The browser
saves the choice in local storage for this `scope`. A host can lock the
switch on or off by setting `features.purchaseOrders` to `true` or `false`.

Under **Receiving**, enter one line per SKU. For example, for tea tracked
in kg, choose **Packs × size** and enter `3` packs of `0.125` kg. Check the
`0.375 kg` total before selecting **Receive delivery**. The PO reference
is a receipt note, not a saved purchase order or a duplicate check.

The HTTP client sends one `POST /v1/receive` per line to the primary
location. **Earlier lines stay committed if a later line fails.** If you
lose the reply for line two of three, choose **Retry original command**.
Once it succeeds, review and submit line three separately. Reloading the
tab preserves the pending command, not the unsent lines. After a reload,
check each SKU’s **Receipt history** before re-entering missing lines.

## Move stock between locations

If the host supports locations and transfers, add a second active location
in **Settings** to unlock **Transfers**. The off-sale returns location
doesn’t count. Setting `features.multiLocationTransfers` to `true` can show
the tab earlier, but creation still requires two active locations and a
tracked SKU. Setting it to `false` doesn’t hide the tab at two locations.

1. Choose **+ New transfer**, check the origin and destination, then enter
   the items and dates. **Create transfer** reduces availability at the
   origin without changing the on-hand count.
2. Under **Open**, choose **Dispatch** when the stock leaves. You can
   **Cancel** instead if it hasn’t shipped.
3. On arrival, choose **Receive** on the transfer. This receives all lines
   at the destination. Don’t log them again under **Receiving**. Look under
   **Completed** for received or canceled transfers.

## SKU requests

| Request | Contents |
| --- | --- |
| `GET /v1/state` | Catalog and active managed SKUs with exact decimal strings and opaque versions |
| `GET /v1/skus/{skuId}/receipts` | Immutable history, including past identities, with derived correction state |
| `POST /v1/track` | `commandId`, visible `sku`, explicit `unit`, `opening`, `display`, optional `note` |
| `POST /v1/adjust` | Signed nonzero `delta`, optional `note` |
| `POST /v1/receive`, `POST /v1/quarantine` | Positive `quantity`, optional `note`; the latter affects only off-sale returns |
| `POST /v1/revert` | `receiptId` of an uncorrected, nonzero opening or adjustment at the original location |
| `POST /v1/display` | `display` settings |
| `POST /v1/untrack` | Archive the identity and release the visible code |

For each POST in this table except track, also send `commandId`, permanent
`skuId` and `expectedVersion`. Send JSON; success returns
`{ commandId, receiptId }`.
The row version covers fulfillment, returns and display changes. A stale
version returns HTTP 409 `VERSION_CONFLICT` with `currentRow`. Revert derives
the opposite delta on the writer and appends `stock.adjust` with a
`corrects_receipt` reference. A second correction returns `ALREADY_REVERTED`.
The admin rejects negative counts, fractional `each` and counts below holds.
The general adjustment kernel's shortage policy is unchanged.

Track registers a new identity, sets its display and opens stock atomically.
The known v9 registry layouts upgrade in the existing initialization transaction;
archival retains the original ID, code, balances and receipts. Active holds or
reserved quantities anywhere in the pool return 409 `RESERVED_NONZERO`.
Finish transfers and clear stock at other locations first. Re-registering
uses a fresh ID and may choose another unit. Existing references never point
to the new identity.

## Location and transfer requests

The [admin handler](../../service/src/admin-handler.ts) also supports these
optional routes. Send JSON with a `commandId` on every POST. A successful
POST returns `commandId` and `receiptId`, plus the fields noted below.

| Request | Contents |
| --- | --- |
| `GET /v1/locations` | Active and archived locations, excluding returns |
| `POST /v1/locations/create` | `name`; also returns `locationId` |
| `POST /v1/locations/rename` | `locationId`, `name` |
| `POST /v1/locations/archive`, `POST /v1/locations/restore` | `locationId` |
| `GET /v1/transfers` | `view=open` (default) or `view=done`, optional `limit` and `cursor`; returns `rows` and `nextCursor` |
| `POST /v1/transfers/create` | `originLocationId`, `destinationLocationId`, `lines` of `{ skuId, quantity }`, `expectedDispatchDate`, `expectedArrivalDate`, optional `note`; also returns `transferId` and `reference` |
| `POST /v1/transfers/dispatch`, `POST /v1/transfers/receive`, `POST /v1/transfers/cancel` | `transferId`, `expectedVersion` |

Use decimal strings for quantities and `YYYY-MM-DD` for dates. For each new
transfer action, use the **transfer’s** current `version` from the list, not
a SKU row version. For example, read the new version after dispatch before
receiving. On a transfer version conflict, reload the list; the 409 doesn’t
include a SKU `currentRow`.

## Shopper labels

Call `shopperLabel(available, display)` from `admin-contract` with the
fulfillment availability and SKU settings. The default is `Only 3 left` for
three available, `In stock` above five, and `Sold out` at zero or below.
Threshold zero suppresses low-count labels. `always` shows a positive count;
`never` hides it. No mode prints the warehouse unit. Do not expose the admin
state endpoint or receipt history to shoppers.

Run `npm run test:admin` (builds the subpaths first),
`node --experimental-sqlite --experimental-strip-types --test spec/local-store/admin.test.mjs`
from `service/`, and `npm run test:cloudflare -- spec/cloudflare/admin.test.mjs`
for focused proof.
