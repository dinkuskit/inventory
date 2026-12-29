# Can checkout reserve stock?

**The Template Store starter cannot reserve stock through Inventory yet.**
Commerce can use a product’s manual stock status. Inventory can reserve a
whole basket locally. Installing the Inventory plugin does not connect those
two paths.

## What the storefront shows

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

## Where the connection stops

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
   for private `POST holds/pin`, `POST holds/release`, and `POST holds/capabilities`
   routes. The [plugin][routes] now exposes private store-only `POST holds/capabilities`,
   `POST holds/pin`, `POST holds/release`, and `POST holds/consume` routes backed by
   the [hosted Worker][worker] (`/v1/checkout/holds/*`) and the [pool][pool] SQLite
   Durable Object (`inventory_checkout_holds` and `inventory_checkout_hold_slots`, schema v10).
   - **Preflight (`holds/capabilities`):** Returns `ok: true`, `protocolVersion: 1`,
     `holdRefVersion: 1`, `notHeldReceiptSchema: "dinkuskit.inventory.checkout-hold-not-held/v1"`,
     and `capabilities.supersessionGate: "prohibit_unresolved_release"`, failing closed on
     version skew or unconnected sites.
   - **Deterministic hold refs & durable `not-held` fencing:** Supports deterministic
     `(orderId, generation, kind)` hold references (`dkh1:<kind>:<generation>:<uri_encoded_order_id>`
     or explicit `(orderId, generation, kind, holdRef)`). When `holds/release` arrives for an
     unpinned or never-pinned `(orderId, generation, kind)`, the Pool DO persists a durable
     `not-held` receipt (`dinkuskit.inventory.checkout-hold-not-held/v1`) that permanently fences
     any late `holds/pin` for that exact `(orderId, generation, kind)` (`HOLD_FENCED_NOT_HELD`)
     and returns the original durable receipt on retry.
   - **Monotonic generation fencing & supersession gate:** `pin`, `release`, superseding `pin`,
     and `consume` serialize atomically in the Pool DO SQLite transaction against the same
     `(pool_id, site_id, order_id, hold_kind)` ownership record. Stale-generation releases reject
     with `STALE_GENERATION`, releases of consumed holds reject with `ALREADY_CONSUMED`, and
     exact retries return the original durable receipt idempotently. **Ownership supersession is
     prohibited while an earlier generation has unresolved release obligations**
     (`UNRESOLVED_RELEASE_OBLIGATION`), preventing supersession races from trapping earlier
     generations in infinite `STALE_GENERATION` reconciliation loops.
4. **Ledger access.** The [hosted Worker][worker] supports locations,
   SKUs, stock, opening counts, adjustments, receipts, packing, transfers, and
   checkout hold coordination (`/v1/checkout/holds/*`). Whole-basket stock
   reserve/release (`CheckoutInventoryPort`) remains in the pool library.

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

First agree how Inventory will expose [reserve and release][adapter] to
[Commerce][checkout] and how Host will pin and release existing holds.
Then exercise one local `workerd` or Miniflare checkout with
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
