# Local pool: stock units and pack conversion

This guide covers the stock units a SKU can use, how to turn supplier packs into
a stock quantity, and how the single-store adapter runs inside the pool Durable
Object. The adapter is a beta slice
([#102](https://github.com/dinkuskit/inventory/issues/102)): the repository's
Workers do not construct it, and nothing here is a published package or a
deployment.

## Stock units

`MANAGED_SKU_UNITS` in `service/src/features/managed-sku/domain.ts` lists the only
accepted identifiers. They are case-sensitive and have no aliases.

| Identifier | Unit |
| --- | --- |
| `each` | Individual item |
| `g` | Gram |
| `kg` | Kilogram |
| `oz` | Ounce |
| `lb` | Pound |
| `ml` | Milliliter |
| `fl_oz` | Fluid ounce |
| `l` | Liter |

- **One unit per SKU, fixed at registration.** Registering an existing SKU with
  a different unit is rejected with `sku_unit_mismatch`.
- **No automatic conversion.** Inventory does not convert `kg` to `g` or `lb` to
  `oz`. Opening balances, adjustments, transfers and partial packs must use the
  SKU's own unit, or they fail with `sku_unit_mismatch`. A checkout in the wrong
  unit returns `"rejected"` and holds nothing.
- **Quantities are exact decimal strings**, such as `"12.75"`. Arithmetic does
  not use floating point and does not round. Exponent notation such as `"1e3"`
  is invalid.
- **Fractions are not limited to weight and volume.** The kernel also accepts a
  fractional `each`; a caller that sells whole items must enforce that itself.

A checkout line with a decimal string must name its unit, for example
`quantity: "0.25", unit: "kg"`. A line without a unit means `each` and must use
a positive safe integer, for example `quantity: 1`.

## Inbound pack conversion

`convertInboundPackQuantity` is a pure helper for receiving. It reads and writes
no stock.

```text
stock quantity = purchaseQuantity × stockUnitsPerPurchaseUnit
```

```ts
import { convertInboundPackQuantity } from "../../src/index.ts";

convertInboundPackQuantity({
	purchaseQuantity: "3",
	purchaseUnit: "case",
	stockUnitsPerPurchaseUnit: "24",
	stockUnit: "each",
});
// { value: "72", unit: "each" }
```

The import path is relative to a file in a directory such as
`service/spec/local-store/`. These examples match `service/spec/local-store/local-store.test.mjs`:

| Received | Stock units per purchase unit | Result |
| --- | --- | --- |
| `"3"` `case` | `"24"` | `{ value: "72", unit: "each" }` |
| `"2.50"` `bag` | `"1000"` | `{ value: "2500", unit: "g" }` |

- `purchaseQuantity` and `stockUnitsPerPurchaseUnit` must be positive decimal
  strings. Zero, negative values, exponents and JavaScript numbers throw.
- `purchaseUnit` is a required, free-text label. It does not affect the result
  and is not returned. Even when it is `kg` and the stock unit is `g`, the caller
  supplies the `"1000"`.
- `stockUnit` must be one of the eight identifiers. The helper does not look up
  the SKU, so pass the SKU's registered unit.

To receive the stock, use the result as `payload.delta` in a stock adjustment,
then preview and confirm it. The SKU needs an opening balance at that location
first; otherwise the preview fails with `opening_balance_required`. The pack size
is not saved as a rule, so supply it for each receipt.

## Single-store adapter

Construct `createLocalSingleStoreInventory` inside the pool Durable Object, over
that object's own SQLite storage:

```ts
import { createLocalSingleStoreInventory } from "../features/local-store/index.ts";
import { createCloudflareSqliteInventoryStore } from "../storage/cloudflare-sqlite-inventory-store.ts";

// In a Durable Object class under service/src/cloudflare/, after its constructor has run
// initializeCloudflareInventorySchema(ctx.storage). siteId and poolId come from
// trusted configuration.
const store = createCloudflareSqliteInventoryStore({ storage: this.ctx.storage, poolId });
const inventory = createLocalSingleStoreInventory({ store, siteId, poolId });
```

- **Same ledger, no network.** It calls the existing kernel commands in process
  and makes no network requests. It is not a second stock ledger.
- **Bound to one site and one pool.** A command or read that names another site
  or pool throws `unauthorized_context`. This check does not authenticate users;
  the caller supplies a trusted principal.
- **Checkout uses one location.** `checkoutInventoryPort({ binding, principal })`
  reserves only from `binding.defaultFulfillmentLocationId`, never from the
  all-locations total.
- **Baskets are all or nothing.** If any line is short, the whole reserve returns
  `"rejected"` with no holds. A shortage rejection is final for its
  `operationId`; a new attempt needs a new one. Until it is released, repeating a
  successful request returns the same tickets, including after the adapter is
  constructed again.
- **Tickets stay with their owner.** Pack, unpack and deliver commands throw
  `unauthorized_ticket` for a ticket from another site or fulfillment location.
- **Returns are explicit.** Record returned stock as an adjustment at a separate,
  non-fulfillment location, with a reason and an optional `{ kind: "lot", id }`
  reference. Checkout cannot sell it from there, although all-locations totals
  include it.

A version 9 pool database that allowed only `each` is widened to all eight units
when its schema is next initialized. Existing SKUs, balances and command history
are preserved.

## Verify locally

Use the Node version required by `package.json`, then run from the repository
root. The ledger and its test tools are in `service/`, which has its own
lockfile:

```bash
npm ci
npm --prefix service ci

# Units, pack conversion and the full stock flow, on the local SQLite test store
node --experimental-sqlite --experimental-strip-types --test service/spec/local-store/*.test.mjs

# The adapter inside a real Durable Object in the local workerd runtime
npm run test:cloudflare -- spec/cloudflare/local-store.test.mjs
```

Neither test command needs a Cloudflare account. For the whole repository:

- `bin/verify-inventory quick` runs architecture checks, type checks and the Node
  tests. It does not run the Durable Object tests.
- `npm run test:service` runs the service's Node, Durable Object and hosted
  runtime tests. `npm test` runs only the plugin, CLI and workflow tests.
- `bin/verify-inventory full` adds the Durable Object tests, a deployment dry
  run, the hosted runtime tests and the plugin bundle to `quick`.
