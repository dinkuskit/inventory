# Feature ownership map

This map is the repository contract for bounded Inventory feature work. A
feature owns its listed paths and reaches a migrated feature only through that
feature's public entry. The service entry `service/src/index.ts` composes
feature entries; it does not import feature internals.

The checkout ledger and its Workers live in `service/`. The root CLI is a
thin service client. The offline EmDash plugin owns only explicitly started
standalone datasets, never checkout or delegated inventory.

Managed SKU established the first feature-local pilot and stock adjustment
follows the same migrated boundary. Opening balance, location
registry, and stock read remain mapped at their current paths until separate
behavior-preserving migration cycles are confirmed.

| Stable feature ID | Responsibility | Owned paths | Public entry point | Allowed shared dependencies | Fixtures and tests | Quick verifier | Full verifier | Public compatibility surface | Structure |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `dinkus.opening-balance` | Preview, confirm, commit, replay, conflict, reason, and immutable-receipt behavior for one initial SKU-location balance | `service/src/domain/opening-balance.ts`; `service/src/application/set-opening-balance.ts`; `service/src/application/preview-confirm-opening-balance.ts` | `service/src/index.ts` | `service/src/storage/inventory-store.ts`; location and managed-SKU public contracts | `service/spec/opening-balance/`; `scripts/verify-active-location-admission.mjs` | `bin/verify-inventory quick` | `bin/verify-inventory full` | opening command, preview, confirmation, result, receipt, quantity, principal, and factory exports | mapped current location |
| `dinkus.location-registry` | Permanent location identity, unique names, active/archive lifecycle, blockers, receipts, and list behavior | `service/src/domain/location-registry.ts`; `service/src/application/location-registry.ts` | `service/src/index.ts` | `service/src/domain/opening-balance.ts`; `service/src/storage/inventory-store.ts`; managed-SKU public result | `service/spec/locations/`; `service/spec/helpers/location-fixture.mjs` | `bin/verify-inventory quick` | `bin/verify-inventory full` | location commands, records, results, receipts, normalization, execution, and list exports | mapped current location |
| `dinkus.stock-read` | Explicit one-location and all-active-location stock reads, registered-SKU active-location opening eligibility, plus mutation and receipt-history lookup | `service/src/domain/inventory-read.ts`; `service/src/application/read-inventory.ts` | `service/src/index.ts` | `service/src/features/managed-sku/index.ts`; `service/src/domain/opening-balance.ts`; `service/src/domain/location-registry.ts`; `service/src/storage/inventory-store.ts` | `service/spec/inventory/`; read-back and receipt-history tests under `service/spec/opening-balance/` | `bin/verify-inventory quick` | `bin/verify-inventory full` | read inputs, results, normalization, errors, and read factories | mapped current location |
| `dinkus.managed-sku` | Pool-wide permanent Inventory SKU identity, visible-SKU register-or-return behavior, one-time display name, setup audit, and logical-zero admission | `service/src/features/managed-sku/` | `service/src/features/managed-sku/index.ts`; `service/src/index.ts` | `service/src/domain/exact-decimal.ts`; `service/src/domain/opening-balance.ts`; `service/src/storage/inventory-store.ts` | `service/spec/managed-sku/`; `service/spec/helpers/managed-sku-fixture.mjs`; `service/spec/cloudflare/inventory-pool.test.mjs` | `bin/verify-inventory quick` | `bin/verify-inventory full` | managed-SKU identity, immutable stock units, exact inbound pack preview, record, command, result, validation, digest, and registration factory exports | migrated pilot |
| `dinkus.stock-adjustment` | Signed-delta preview, five-minute confirmation, exact arithmetic, atomic commit, replay/conflict, shortage warning with outgoing transfer commitments, and immutable actor receipt | `service/src/features/stock-adjustment/` | `service/src/features/stock-adjustment/index.ts`; `service/src/index.ts` | `service/src/domain/exact-decimal.ts`; `service/src/domain/opening-balance.ts`; `service/src/storage/inventory-store.ts` | `service/spec/stock-adjustment/`; `service/spec/cloudflare/stock-adjustment.test.mjs` | `bin/verify-inventory quick` | `bin/verify-inventory full` | adjustment command, preview, confirmation, result, receipt, errors, arithmetic, digest, and execution factory exports | migrated feature |
| `dinkus.stock-transfer` | Created transfer create/edit/cancel, dispatch, In-transit reopen, atomic whole receipt, contextual detail read, explicit Open/Done location-scoped list read, outgoing/expected/in-transit/on-hand effects, atomic replay/conflict, and immutable actor receipts | `service/src/features/stock-transfer/` | `service/src/features/stock-transfer/index.ts`; `service/src/index.ts` | `service/src/features/managed-sku/index.ts`; `service/src/domain/exact-decimal.ts`; `service/src/domain/opening-balance.ts`; `service/src/storage/inventory-store.ts` | `service/spec/stock-transfer/`; `service/spec/stock-transfer/list-stock-transfers.test.mjs`; `service/spec/cloudflare/stock-transfer.test.mjs`; `service/spec/cloudflare/inventory-pool.test.mjs` | `bin/verify-inventory quick` | `bin/verify-inventory full` | transfer commands, record, line and line-stock context, compact list rows, list view/scope/result and opaque pagination, receipt, warning, detail read result, errors, normalization, digest, and execution/read factories | migrated feature |
| `dinkus.stock-reservation` | Named order-line holds, fail-closed available checks, one live Not shipped hold per order/line, cancel-to-history release, full-hold pack consume at Packed, one-or-more pack-all consume, named-quantity pack-some with partially packed leftover, Katana-shaped unpack of all packed quantity on a ticket back to Not shipped, all-or-none Packed to Delivered and one-ticket Undo Delivered back to Packed, both with no stock-count change, reserved/available/on-hand effects, atomic replay/conflict, and immutable actor receipts | `service/src/features/stock-reservation/` | `service/src/features/stock-reservation/index.ts`; `service/src/index.ts` | `service/src/domain/exact-decimal.ts`; `service/src/domain/opening-balance.ts`; `service/src/storage/inventory-store.ts` | `service/spec/stock-reservation/`; `service/spec/cloudflare/stock-reservation.test.mjs`; `tests/workflows/stock-reservation-real-proof-contract.test.mjs`; `service/tools/stock-reservation-local-proof.ts`; `service/tools/stock-reservation-local-sqlite-proof.mjs`; `bin/prove-stock-reservation-real` | `bin/verify-inventory quick` | `bin/verify-inventory full` | reserve, release, pack, pack-all, pack-some, unpack, deliver, and undo-deliver commands, reservation record, receipt, rejection codes, normalization, digest, and execution factories | migrated feature |
| `dinkus.checkout-inventory` | First-party whole-basket CheckoutInventoryPort: reserve only at Checkout, one trusted configured provider/pool/location binding admitted before mutation, site-bound operation identity, all basket lines held atomically or durable terminal rejection with no holds, exact operation replay returns the minted ticket ids, terminal release fence, fail-closed missing/ambiguous release, no independent TTL, fail-closed backorder and binding/content conflicts | `service/src/features/checkout-inventory/` | `service/src/features/checkout-inventory/index.ts`; `service/src/index.ts` | `service/src/features/managed-sku/index.ts`; `service/src/domain/exact-decimal.ts`; `service/src/domain/opening-balance.ts`; `service/src/storage/inventory-store.ts`; `service/src/features/stock-reservation/index.ts` | `service/spec/checkout-inventory/`; `service/spec/cloudflare/checkout-inventory.test.mjs`; `tests/workflows/checkout-inventory-real-proof-contract.test.mjs`; `service/tools/checkout-inventory-local-sqlite-proof.mjs`; `service/tools/checkout-inventory-local-proof.ts`; `service/tools/checkout-inventory-concurrency-proof.mjs`; `service/tools/checkout-inventory-commerce-port-proof.mjs`; `service/wrangler.checkout-inventory-proof.jsonc`; `bin/prove-checkout-inventory-real` | `bin/verify-inventory quick` | `bin/verify-inventory full` | CheckoutInventoryPort, StockRequest, binding, reserve/release factories, checkout command IDs, rejection codes, and receipt/result exports | migrated feature |
| `dinkus.hosted-onboarding` | Account-authorized site binding, owned-operation selection, frozen provisioning, replay-safe setup status and read-only account metadata overview; no stock ledger | `service/src/features/hosted-onboarding/` | `service/src/features/hosted-onboarding/index.ts` | zod validation; injected control-plane store and pool provisioner | `service/spec/hosted-onboarding/`; `service/spec/hosted-runtime/`; `service/spec/handoff/` | `bin/verify-inventory quick` | `bin/verify-inventory full` | connection input, authenticated principal, operation metadata, state results, overview snapshot/projection and factory | migrated feature |
| `dinkus.store-connect` | Host-attested store-control challenge, site origin/callback, PKCE S256, public proof receipt, originating-admin bind; no stock ledger or account issuance | `service/src/features/store-connect/` | `service/src/features/store-connect/index.ts`; `service/src/index.ts` | zod validation | `service/spec/store-connect/`; `tests/store-connect/` | `bin/verify-inventory quick` | `bin/verify-inventory full` | site-origin, PKCE, proof receipt, start/token schemas, frozen `/account/connect` verification URI, authoritative `expires_at`, administrator bind helpers | migrated feature |
| `dinkus.local-store` | Site and pool bound single-writer composition, explicit fulfillment source and checkout ticket ownership (#102, local-single-store-uom-beta-001) | `service/src/features/local-store/` | `service/src/features/local-store/index.ts`; `service/src/index.ts` | `service/src/storage/inventory-store.ts`; `service/src/domain/location-registry.ts`; `service/src/domain/opening-balance.ts`; `service/src/application/location-registry.ts`; `service/src/application/read-inventory.ts`; `service/src/application/preview-confirm-opening-balance.ts`; `service/src/application/set-opening-balance.ts`; `service/src/domain/exact-decimal.ts`; `service/src/domain/sku-admin.ts`; `service/src/admin-contract/index.ts`; managed SKU, adjustment, transfer, reservation and checkout public entries | `service/spec/local-store/`; `service/spec/helpers/local-store-fixture.mjs`; `service/spec/cloudflare/local-store.test.mjs`; `service/spec/cloudflare/admin.test.mjs` | `bin/verify-inventory quick` | `bin/verify-inventory full` | createLocalSingleStoreInventory, createInventoryAdmin (#108), scoped stock operations and checkout fulfillment port | migrated feature |
| `dinkus.standalone-tracker` | Manual SKU and location catalog, counts, receipts, adjustments, low-stock and history views, backup/restore and one-way handoff (`inventory-alt2-standalone-and-do-001`) | `src/standalone/`; `src/plugin.ts`; `emdash-plugin.jsonc` | `src/plugin.ts` | `service/src/domain/exact-decimal.ts`; EmDash storage, KV, Block Kit and zod/mini | `tests/helpers/tracker.mjs`; `tests/store-connect/`; `scripts/check-registry-bundle.mjs` | `bin/verify-inventory quick` | `bin/verify-inventory full` | private `plugins:manage` admin page; versioned stock JSON and Host receipt | Registry plugin |

## Toolchain pin

- Exact `emdash@1.8.0` is the development scaffold pin with a lockfile. The
  kernel does not import EmDash; this is not a plugin runtime or
  minimum-compatible-version claim.
- Prior scaffold install proof: `proof/emdash-0.41.0-pin-20260926/`. The current workerd proof runs the extracted backend in `tests/store-connect/plugin-site-identity.test.mjs`.

## Shared kernel and adapter ownership

- `service/src/storage/inventory-store.ts` is the platform-neutral persistence port
  shared by application features.
- `service/src/domain/exact-decimal.ts` is the shared exact-arithmetic kernel used by
  stock mutations; feature-owned arithmetic may not diverge from it.
- `service/src/storage/managed-sku-schema.ts` owns the SQLite registry and its v9 upgrades. `service/src/storage/sqlite-sku-admin.ts` implements the shared transactional SKU projection, history, archive and display port; `service/src/domain/sku-admin.ts` owns metadata outcomes.
- `service/src/admin-contract/index.ts` owns the host-neutral #108 client, DTOs, exact count validation and shopper labels; `service/src/admin-handler.ts` maps authorized `/v1` requests to the local-store public entry. The root `src/admin-ui/index.tsx` and its scoped stylesheet own the optional React adapter. `scripts/build-admin.mjs` publishes both as the `@dinkuskit/inventory/admin-contract` and `@dinkuskit/inventory/admin-ui` subpaths, outside the Registry bundle; neither loads the server. `tests/admin/` covers portability and UI behavior against the built subpaths.
- `service/src/storage/local-sqlite-test-store.ts` is a disposable local-test adapter,
  never a production storage fallback.
- `service/src/storage/cloudflare-sqlite-inventory-store.ts` and `service/src/cloudflare/` are
  production adapter surfaces. They own SQLite and Durable Object mechanics,
  not domain policy.
- `service/spec/helpers/` may compose public feature entries with test-only adapters.
- `scripts/proof-runtime.sh` owns PID-lineage shutdown for the four local
  `bin/prove-*-real` runners. `tests/workflows/proof-runtime-cleanup.test.mjs`
  covers restart, failure, signal, stdio and outer-process-group containment;
  it does not substitute for the real ledger/runtime proofs.

## Boundary rules

- Install type: the sandboxed Registry plugin is the supported product. A
  native entry is a developer and test setup with no features the Registry
  build lacks, except gaps the README lists (owner rule, 2026-10-08).
- A migrated feature may import its own files, declared shared dependencies,
  and another migrated feature only through that feature's `index.ts`.
- Files outside a migrated feature may reach it only through its `index.ts`.
- `service/src/index.ts` is the service composition root and may re-export only the
  migrated feature entry, never a feature internal.
- Existing focused `bin/verify-*` commands remain developer diagnostics.
  `bin/verify-inventory quick|full` is the canonical repository gate.
- `node scripts/check-architecture.mjs` validates this map and every governed
  import before a change is review-ready.

The feature grain is an Inventory responsibility, not a demand that shared
storage adapters be duplicated into every feature.

- `service/src/cloudflare/account-connections.ts` is the account-scoped SQLite control plane; it stores connection metadata only. `service/src/cloudflare/hosted-worker.ts` verifies access tokens before routing to account and pool objects.
- `src/standalone/tracker.ts` owns root publication, immutable versions/facts and fences. `src/standalone/backup.ts` stages validated restores. The Registry plugin has no Connect, public route, network permission or automated holds. `tests/hosted-client.ts` is a pinned historical client for the service compatibility suite only, never packaged.

- Opening-stock transport uses the existing opening-balance kernel; `service/spec/hosted-runtime/opening-stock.test.mjs` covers hosted admission/retry. The standalone plugin uses its own count protocol. `tools/opening-stock-proof*` are explicit synthetic dispatcher/workerd proof fixtures, never deployment entry points.
