# Portable inventory admin v1 (#108)

The React grid and the sandboxed Registry plugin are separate clients, not
separate inventory systems. The Registry plugin still renders Block Kit. The
npm package `@dinkuskit/inventory` publishes the two portable subpaths as built
ES modules with declarations (`scripts/build-admin.mjs`); `admin-ui` needs an
optional React 18+ peer and `@cloudflare/kumo` 2.19.0, the version EmDash 1.8.0
Admin pins. Server and shopper imports load neither, and neither subpath enters
the sandboxed Registry bundle.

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

The workbench renders [Kumo](https://github.com/cloudflare/kumo) components from
the host's own copy. EmDash Admin already loads Kumo's styles and tokens, so its
light and dark modes apply. Any other host must also load
`@cloudflare/kumo/styles/standalone`, or the Tailwind setup in Kumo's guide, and
set `data-mode="dark"` for dark mode. `inventory-admin.css` holds layout only.

`scope` must be stable and distinct per user, site, pool and location binding.
Use an opaque non-secret identifier. The tab stores the exact pending command
in session storage before sending it. A lost or malformed reply blocks further
writes and offers original-ID replay, including after a reload. An explicit
version conflict is terminal: review the current count before a new attempt.
The optional `features` flags reserve purchase-order and multi-location views;
neither screen is enabled in this slice.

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

Every POST except track also requires `commandId`, permanent `skuId` and
`expectedVersion`. Send JSON; success returns `{ commandId, receiptId }`.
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
