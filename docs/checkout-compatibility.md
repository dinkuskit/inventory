# Can checkout reserve stock?

**The Standalone Stock Tracker cannot reserve stock.** The current Registry
build exposes only private Block Kit administration. It has no Connect, hold,
release, consume or public proof routes. Checkout-Managed Inventory requires
the Store Worker's SQLite Durable Object, wired separately. A frozen export
or delegation receipt does not install that integration. See [handoff](standalone.md).

## Checkout-Managed Inventory (Alternative 2)

Re-export `InventoryPool` from `@dinkuskit/inventory/store-worker` in the
Store Worker. Use a SQLite Durable Object namespace and one named stub
(`getByName(poolId)`). The [RPC entry](../service/src/cloudflare/store-worker.ts)
uses trusted `INVENTORY_STORE` configuration, not request routing:

- `storeId` is the exact configured site origin; `siteId` and `poolId` bind
  the writer. `locationId` is the one fulfillment source, not aggregate stock.
  Import maps one-based location and SKU IDs to `location_1`, `sku_1`, etc.
  `returnsId` must be distinct. The admin workbench needs a separate active
  returns location; do not silently treat a selling location as returns.
- Authorize the administrator and verify CSRF before import or `admin` RPC.
  Pass **all** frozen parts in order to `importHandoff(parts)` in one call.
  The [validator](../service/src/features/local-store/handoff.ts) checks
  headers, checksums, counts and locations, then replays facts with exact
  decimal arithmetic. A checksum is not proof of origin: accept only trusted
  exports. The whole bundle must fit a Worker RPC and memory budget.
- [Activation](../service/src/cloudflare/handoff.ts) writes the catalog,
  balances, original parts and authority in one `transactionSync`. A null
  balance has no count history; a recorded zero does. Existing ledgers are
  not overwritten. Identical retries return the saved receipt, even after
  stock changes. A changed bundle conflicts. Return that receipt unchanged
  to the offline tracker to finish delegation.
- Save the receipt as the `StoreAuthority` argument to subsequent RPCs.
  Inactive, uninitialized and stale writers fail closed. **Authority generation
  is not checkout generation.** A checkout retry keeps its order generation,
  operation identity, binding and contents. Never fail over to the plugin.

### Hold protocol

`checkoutHoldCapabilities` negotiates protocol and hold-ref version 1.
`reserveCheckoutBasket` reserves all requirements or rejects the whole
basket. `pinCheckoutHold` links the reservation via `linkedOperationId`.
`releaseCheckoutHold` restores linked stock or records a durable `not-held`
receipt fencing any later pin of that `(orderId, generation, kind)`. If a
reserve succeeded but its pin was fenced, use `releaseCheckoutBasket` with
that original request; it cannot bypass a live or consumed hold.

A newer pin cannot supersede unresolved release obligations. Stale releases
reject with `STALE_GENERATION`; `consumeCheckoutHold` prevents cancellation
with `ALREADY_CONSUMED`. `executeCheckoutTicketPack` checks ticket ownership
and packs and consumes linked holds in the **same** SQLite transaction.
These operations use v10 hold ownership and slot tables, not a Registry HTTP
route. The historical hosted service is a separate compatibility lane; it is
not a second writer or a fallback for a Store Worker.

[Packaged workerd tests](../tests/workflows/store-worker.test.mjs) cover a
real freeze/import/delegate round trip, 100 contenders for one unit,
overlapping 8/16-line baskets, and forced rollback during activation and
packing. These are local tests, not a deployed Host or Template Store checkout.

## Historical starter review (29 December 2026)

At the revisions below the Template Store starter could not reserve stock.
Commerce can use a product’s manual stock status. Inventory can reserve a
whole basket locally. Installing the Inventory plugin does not connect those
two paths.

### What the storefront showed

| Configuration | What happens |
| --- | --- |
| Unmanaged product | Commerce uses the catalog’s manual availability and skips Inventory. |
| Managed stock disabled | The Commerce Registry build rejects `manageStock: true` with `MANAGE_STOCK_UNAVAILABLE`. A managed item reads as unavailable. |
| Managed product with an unavailable provider | In a library integration, missing configuration, a failed stock read or an invalid response gives `availability-unavailable` with `sellable: false`. If a reserve or release has an unknown outcome, checkout stays in `reserving` or `releasing`. It never switches ledgers. |

For a managed item, [Commerce reads stock][availability] at the configured
fulfillment location. The [Inventory ledger][balance] calculates
`available = onHand - reserved - outgoingTransferCommitted`.
Reserving the last unit at checkout takes availability to zero. Packing
subtracts one from both on-hand and reserved stock, so availability stays
at zero. Delivery changes the ticket status only.

### Where the connection stopped

1. **Storefront.** Template Store’s [demo][demo] uses an in-memory store
   and pins Inventory at `11c317bf`. The [starter archive check][archive]
   excludes that dependency from merchant sites.
2. **Checkout.** The Commerce [Registry build][build] removes managed
   stock, reserve, release and Pack. The library retains those paths, but
   [`resolveHostCheckoutServices()`][services] supplies neither
   `resolveInventory` nor `resolveAvailabilityProvider`. The library’s
   [Pack transport][pack] can submit existing tickets to `POST /v1/stock/pack`.
   It cannot create the initial reservation.
3. **Hold coordination.** [Host][host] checks a mounted Inventory plugin
   for private `POST holds/pin` and `POST holds/release` routes. These act
   on a hold reference. The [then-current plugin][routes] exposed only `admin` and
   `GET store-proof`. When Host detects the plugin without those routes,
   it reports `inventory:holds/pin+release`, sets `inventoryHolds` and
   Commerce’s `pinnedHolds` to false, and prevents replacing a checkout
   attempt. Host skips the check if the plugin is absent.
4. **Ledger access.** The [hosted Worker][worker] supports locations,
   SKUs, stock, opening counts, adjustments, receipts, packing and transfers.
   Neither it nor the [pool][pool] exposes HTTP operations for checkout
   reserve, release, cancellation or expiry.

## Evidence from 29 December 2026

The EmDash 1.8.0 source review used Inventory [`ff7212ff`][inventory]
(five commits beyond [v0.1.1][inv-release], including [#121][unpack] and
[#122][order]), Commerce [`5a42af61`][commerce] (v0.10.0 at `2a5f39e6`),
Host [`281bb260`][host-repo] (v0.1.0 at `5d4b2421`) and Template Store
[`ccb55979`][template]. The route findings above come from source inspection.

The [original experiment][experiment] reported six passing SQLite checks
on Node 24.22.1 at the Inventory revision above. These observations concern
the [whole-basket adapter][adapter].

| Check | Result |
| --- | --- |
| Reserve, pack, deliver | Pack took on-hand and reserved counts from one to zero and advanced version 2 to 3. Delivery kept version 3. Release returned `reservation_already_packed` or `reservation_already_delivered`. |
| Two checkouts for one unit | One reserved it. The other received `insufficient_available`. A release from a different site returned `command_id_conflict`. |
| Cancellation and time | Advancing the clock 24 hours left the hold intact. Explicit release restored one available unit for a new checkout. The original operation returned `checkout_released` on reserve. |
| Retries | Exact retries preserved reservation and receipt IDs. Changed input returned `command_id_conflict`. Release before reserve prevented a later hold under the same operation. |
| Whole basket | One unavailable line prevented all holds. Backorders returned `unsupported_backorder_policy`, an unregistered SKU returned `sku_not_registered` and an archived location returned `location_not_active`. A mismatched binding also failed. |
| Ticket order | Ticket IDs followed the caller’s line order after SKU normalization. |

Run the related repository tests from an installed checkout with Node 24.

```sh
cd service
node --experimental-sqlite --experimental-strip-types --test spec/checkout-inventory/*.test.mjs spec/stock-reservation/*.test.mjs
```

The original six checks covered neither the full service suite nor a live
Commerce, Payments and Inventory checkout.

## Next integration test

Wire [Commerce][checkout] and Host to the Store Worker RPC port, not a
Registry plugin handshake. Exercise one local `workerd` or Miniflare checkout with
`InventoryPool`, `createInstalledCheckoutHandlers`, the library build and
a payment stub. Prove that only one shopper can reserve the last unit and
that cancellation restores it exactly once. Recheck the routes and released
Inventory version, including the fixes in #121 and #122, before enabling
managed stock in the starter.

[experiment]: https://github.com/dinkuskit/.github/blob/2cd23a7bbdae2d852e7c2b8495997e8579ed28d4/COMPATIBILITY.md#L162-L191
[adapter]: implementation/checkout-inventory.md
[balance]: ../service/src/domain/opening-balance.ts
[routes]: ../src/plugin.ts
[pool]: ../service/src/cloudflare/worker.ts
[worker]: ../service/src/cloudflare/hosted-worker.ts
[inventory]: https://github.com/dinkuskit/inventory/tree/ff7212ff71c68fcfd23b2933f771d7312ee81d8a
[inv-release]: https://github.com/dinkuskit/inventory/commit/b3bd6f0bfa14767dd190e687603d40be9b70689c
[unpack]: https://github.com/dinkuskit/inventory/pull/121
[order]: https://github.com/dinkuskit/inventory/pull/122
[commerce]: https://github.com/dinkuskit/commerce/tree/5a42af6163dd0ef2511c5730b00ce7b0367a599c
[availability]: https://github.com/dinkuskit/commerce/blob/5a42af6163dd0ef2511c5730b00ce7b0367a599c/src/features/storefront-availability/resolve.ts#L199-L247
[build]: https://github.com/dinkuskit/commerce/blob/5a42af6163dd0ef2511c5730b00ce7b0367a599c/src/shared/registry-build.ts
[services]: https://github.com/dinkuskit/commerce/blob/5a42af6163dd0ef2511c5730b00ce7b0367a599c/src/features/checkout/host-services.ts#L53-L62
[checkout]: https://github.com/dinkuskit/commerce/blob/5a42af6163dd0ef2511c5730b00ce7b0367a599c/src/features/checkout/orchestrate.ts#L417-L445
[pack]: https://github.com/dinkuskit/commerce/blob/5a42af6163dd0ef2511c5730b00ce7b0367a599c/src/features/orders/pack.ts#L53
[host-repo]: https://github.com/dinkuskit/host/tree/281bb2604d0ee88a8880a79472c72cd75b6d963e
[host]: https://github.com/dinkuskit/host/blob/281bb2604d0ee88a8880a79472c72cd75b6d963e/src/handshake.ts#L234-L260
[template]: https://github.com/dinkuskit/template-store/tree/ccb559794ee26e27ace5305448d137ba9c789599
[demo]: https://github.com/dinkuskit/template-store/blob/ccb559794ee26e27ace5305448d137ba9c789599/apps/proof/src/features/managed-product-availability/memory-inventory-store.ts
[archive]: https://github.com/dinkuskit/template-store/blob/ccb559794ee26e27ace5305448d137ba9c789599/scripts/lib/starter-archive.mjs#L252
