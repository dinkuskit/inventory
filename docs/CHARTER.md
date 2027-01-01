# Dinkuskit Inventory — Charter

Recorded from GrillTrack cycle 1 on 2026-07-24 (product identity and home),
then extended on 2026-08-25 with the canonical architecture, operating model,
manual cutover, command/receipt boundary, CLI, public EmDash plugin, and
Commerce provider locks. Durable decision ledger: `.grilltrack/ledger.json`.
Business-sensitive rationale (figures, forecasts, tenant specifics) lives in
the operator's private planning repo — cross-referenced here by issue or path —
and is deliberately never committed to this repository.

## inventory-alt2-standalone-and-do-001 — manual or checkout-managed (locked)

The 2026-12-31 owner decision supersedes the hosted-first Registry flow,
Connect and public proof requirements below, and narrows the CMS storage
exclusion to checkout-managed pools. The [Standalone Stock Tracker](standalone.md)
uses EmDash 1.8.0 plugin storage, with no network access. One root CAS publishes
balances, immutable SKU references and the pending movement. Freeze advances
the dataset epoch and permanently retires standalone writing before export.
Delegation is read-only. No local fallback, second Worker or synchronization.
The SQLite Durable Object remains the sole engine for automated checkout,
transfers, pack conversions and shared pools. Prior service and historical
integration decisions below are retained for context, not as current Registry
requirements.

## inventory-standalone-mcp-001 — scoped standalone tools (locked)

For #135 only, five private EmDash MCP tools use the standalone tracker.
Editor and administrator stock reads and adjustment suggestions never write
or repair storage. Low stock uses physical on-hand (default ≤ 1), not checkout
availability. Apply requires a bound administrator and independent short-lived
approval of the exact change, committing through the existing tracker root CAS
and movement receipt. Frozen and delegated datasets expose status only. No
network, checkout access, handoff action or other writer is added.

## identity-001 — one product, EmDash-native (locked)

The successor ledger that retires the Katana subscription IS Dinkuskit
Inventory v1. One product, one ledger:

- a platform-neutral inventory kernel: SKU/variant identity, explicit
  locations, on-hand/reserved/outgoing/available/expected/in-transit, immutable movement
  receipts, exact decimal/unit handling;
- an in-dashboard EmDash admin plugin as the product surface;
- no storefront-shaped base code, ever.

Rationale: durable investment must survive the first tenant's storefront
migration to EmDash. The kernel/adapter split (proven in AICommerce) makes
that structural rather than aspirational.

## exit-001 — thin disposable WooCommerce adapter (superseded)

The first cycle proposed one disposable WooCommerce adapter for Katana shadow
validation and a low-volume legacy tail. That decision is preserved for
history, but it no longer authorizes implementation.

`cutover-004` supersedes it with a physical count and manually reviewed opening
balances. Dinkuskit Inventory v1 contains no WooCommerce or Katana adapter,
importer, shadow sync, or tail synchronization. Shipping labels remain on the
legacy storefront's native path and outside this ledger.

## architecture-002 — canonical Inventory service (locked)

Dinkuskit Inventory owns the sole canonical ledger for each physical inventory
pool. Its platform-neutral kernel owns inventory schema, migrations, commands,
transactions, idempotency, and immutable receipts. Clients never read or write
its tables directly.

The Cloudflare production adapter uses one SQLite-backed Durable Object per
physical pool behind an Inventory-owned service. Every location and every
EmDash site mapped to that pool uses the same object, allowing a multi-item
reservation or movement to commit atomically under one writer. Site-local CMS
storage and reporting projections may hold settings or caches, but never
authoritative balances.

EmDash is the authenticated human administration surface. Commerce consumes a
thin Inventory provider boundary for availability, reserve, commit, release,
expiry, packing, and balance reads when a product is stock-managed through
Dinkuskit Inventory. Those critical calls must be network-aware, awaited,
idempotent, and fail closed; the current AICommerce in-process synchronous
contract must not be treated as production transport. A missing or unhealthy
configured provider never falls back to a local counter.

The Durable Object topology is a locked production direction, not a deployment
claim. It must still pass bounded concurrency, idempotency, export/restore, and
provider-conformance proof before any production migration or write is
considered.

## operating-model-003 — shared pool and exact locations (locked)

- One Inventory account may own multiple pools. Each new store receives its own
  pool by default. The merchant may explicitly join an existing pool only after
  the server verifies ownership within the same account. Different customers
  remain isolated; browser-supplied identifiers never grant authority. Joining
  does not silently merge or migrate a populated pool.
- One physical inventory pool may serve multiple EmDash sites and channels.
- Each physical location has exact on-hand, reserved-for-orders,
  outgoing-transfer-committed, available, expected, and in-transit quantities
  inside that pool. Available is on-hand minus order reservations and outgoing
  transfer commitments.
- Each ecommerce connection maps explicitly to one fulfillment source
  location; names, domains, or matching SKUs never imply a mapping.
- Goods are received where they physically arrive.
- Transfers advance `Created -> In transit -> Received`. Origin availability
  is removed before destination availability appears, and corrections use
  explicit reversal receipts instead of rewriting history.
- Reservations, releases, fulfillment decrements, adjustments, stock-in,
  reconciliation, and visible exceptions all use the same human-administered
  ledger.

## cutover-004 — manual EmDash opening balance (locked)

WooCommerce and Katana remain untouched and canonical for the legacy
merchandise catalog until a separately approved physical cutover. Before the
EmDash storefront begins selling the migrated products, the human operator:

1. marks those products out of stock on WooCommerce;
2. performs an in-house physical count;
3. reviews and records the resulting opening balance for each SKU and location
   in Dinkuskit Inventory; and
4. explicitly makes Dinkuskit Inventory the canonical ledger for the EmDash
   storefront.

There is no dual-writer interval. A production count, opening-balance entry,
WooCommerce change, canonical-writer switch, deploy, or rollback remains a
separate human gate; this charter authorizes none of them.

## command-outcome-005 through command-result-007 — awaited, replay-safe commands (locked)

Every authoritative mutation is an awaited command. It succeeds only when the
canonical pool writer atomically commits its effects and immutable receipt. A
timeout or transport failure is an unknown outcome: callers look up or replay
the exact original command, never assume failure or create a replacement.

The initiating client creates and persists one command ID before first send.
The same ID and normalized contents return the original terminal result; changed
contents under that ID conflict. Inventory stores either one committed receipt
or one structured business rejection. A new attempt after rejection receives a
new ID. Full contract: [COMMAND-RECEIPT-CONTRACT.md](COMMAND-RECEIPT-CONTRACT.md).

## receipt-audit-008 — one immutable audit ledger (locked)

Every committed stock mutation produces one machine-stable, human-readable
receipt with command/actor/type/time/reason identity, explicit pool and
locations, exact SKU effects, relevant typed references, and resulting balance
versions. It excludes unnecessary customer data. Corrections create linked
reversal or compensating receipts; receiving, transfer, adjustment, and
fulfillment histories are filtered views of the same receipt ledger.

## location-balance-009 through command-location-011 — explicit independent locations (locked)

An active SKU is logically visible at every active location with zero stock,
but each SKU-location balance is independent. Commands affect only their named
location; transfers explicitly name both endpoints. Neither a site, hostname,
SKU, profile, nor remembered default may imply physical location.

For a SKU-location with no committed stock history, EmDash offers `Set initial
stock`. It previews one opening-balance adjustment for human confirmation and
then creates the immutable receipt. Once history exists, ordinary adjustment
replaces that affordance even if the current balance is zero. Later corrections
never rewrite the opening receipt.

A Created transfer may create a planning-only destination row with expected
stock before physical stock history begins there. That row does not remove the
`Set initial stock` affordance. Opening preview binds to its exact version, and
confirmation preserves the transfer quantities while starting on-hand history.

## aggregate-stock-view-026 through zero-stock-location-029 — Katana-style read scope (locked)

A one-location inventory view shows only that location. An `all locations`
view shows the combined SKU total plus a per-location breakdown. Both are
read-only. Each row exposes on-hand, reserved-for-orders,
outgoing-transfer-committed, derived available, expected, and in-transit
quantities, with on-hand as the main number. Every active location appears even
when all six values are zero, so known emptiness cannot be confused with
missing or unauthorized data.

Reserved-order detail is deferred until Inventory owns the reservation records
and order references needed to support it without guessing through Commerce.
The later admin view shows order number, reserved quantity, and exact location,
with no customer, address, payment, or other unnecessary order data.

## location-lifecycle-030 through location-name-uniqueness-032 — recoverable locations (locked)

Inventory owns a permanent opaque ID for each location. A future EmDash admin
surface asks Inventory to create it. The display name may change without
changing identity or rewriting history, and no two locations in one pool may
share the same normalized name even when one or both are archived.

## fresh-schema-initialization-034 — exact predecessor storage upgrades safely (locked)

A new empty Cloudflare Durable Object initializes directly at complete schema
v9 and records history `[9]`. The committed v2 through v8 schemas remain real
predecessor contracts even though no production pool exists. Exact v8 storage
allows packed tickets to become Delivered, producing `[8, 9]`. Exact v7 storage
renames live reservation status `active` to `not_shipped`, then allows Delivered,
producing `[7, 8, 9]`. Exact v6 storage first adds original quantity and
partially packed status, then the not-shipped rename and Delivered, producing
`[6, 7, 8, 9]`. Exact v5 storage first allows packed reservation status, then
v7 through v9, producing `[5, 6, 7, 8, 9]`. Exact v4 storage adds reservation
records then packed status and the later reservation upgrades, producing
`[4, 5, 6, 7, 8, 9]`. Exact v3 storage first adds transfer-planning quantities
and transfer records, then reservation records and packed status, producing
`[3, 4, 5, 6, 7, 8, 9]`. Exact v2 storage first backfills each legacy balanced
SKU key as a stable managed identity, then advances through v9, producing
`[2, 3, 4, 5, 6, 7, 8, 9]`. All paths preserve predecessor records. Version 1,
partial, conflicting-unit, extra-table, or otherwise incompatible storage fails
closed without a partial migration.

## opening-balance-location-admission-035 — active locations only (locked)

Every new opening-balance command must name an existing active location in its
explicit pool. Unknown locations durably reject as `location_not_found` and
archived locations durably reject as `location_not_active`; neither creates
stock or a receipt. The check and terminal result share the same serialized
transaction as a successful balance and receipt commit. Exact retries return
the original result even if the location is later created, archived, or
restored.

## managed-sku-registration-036 — managed products begin at logical zero (locked)

Turning Commerce `Manage stock` on submits one awaited Inventory
`sku.register` command for an explicit pool with the canonical visible SKU and
`displayNameIfNew`. A new registration atomically mints the permanent opaque
`inventorySkuId`, stores the pool-unique visible SKU, one-time independent
Inventory display name, unit `each`, trusted setup actor and timestamp, and
terminal command result. It creates no balance or stock receipt. The registered
identity immediately reads as zero at every active location.

An exact retry returns the original terminal result and minted ID. A new command
for an existing visible SKU returns the original identity and display name for
Commerce confirmation without renaming it, minting an ID, or creating a
duplicate. Changed contents under one command ID still conflict. Stock reads and
mutations use the permanent Inventory ID rather than the visible Commerce SKU.

Opening-balance preview fails for an unregistered SKU. Opening-balance commit
durably rejects an unregistered SKU as `sku_not_registered` and rejects a unit
different from the registered SKU as `sku_unit_mismatch`; neither creates
stock or a receipt. Case/box conversion and turning `Manage stock` off are
deferred until Inventory, Commerce, and Blocks pass a real-store end-to-end
proof.

Deactivation archives rather than deletes. Archived locations disappear from
normal selectors and inventory views, remain accessible in an explicit Archive
view with their full history, and can be restored with the same ID. Archive is
blocked unless every SKU at that location has exactly zero on-hand,
reserved-for-orders, outgoing-transfer-committed, expected, and in-transit
stock. Any physical stock, order reservation, or transfer planning/transport
quantity is returned as a blocker. Create, rename, archive, and restore use the same awaited,
idempotent, actor-bearing command-and-receipt boundary as stock mutations.

## surface-permissions-012 — one engine, scoped clients (locked)

EmDash administrators may receive, adjust, transfer, reconcile, establish
opening balances, and inspect audit views. AICommerce receives only its
configured location's availability, reservation, release, commit, expiry, and
fulfillment capabilities. Jobs, CLIs, bots, and agents receive named operations,
pools, and locations. Every surface uses the same command identities, results,
and receipts without direct database access or hidden powers.

AICommerce's present in-process provider is not the production integration. Its
provider and checkout saga must become promise-based; gain explicit location
binding; freeze stable command contents before first send; reject changed
replay contents; and preserve terminal business rejections. The existing
atomic reservation, compensation, fail-closed provider, and exactly-once pack
conformance behavior must remain proven through that migration.

## emdash-plugin-distribution-016 — one public Block Kit admin plugin (locked)

Dinkuskit Inventory ships its human administration surface as one generic
standard-format sandboxed EmDash plugin. EmDash renders the real GUI through
Block Kit; authenticated plugin routes call the canonical Inventory service
through declared network access. A native React plugin is not the public
distribution path because it would require npm/configuration/redeployment and
could not use EmDash's one-click Marketplace or experimental Registry path.

The first proof sequence is:

1. run the plugin against one pinned current EmDash fixture;
2. run the exact same artifact against the pinned SmokyClub EmDash version; and
3. install that unchanged artifact in SmokyClub for the first real inventory
   workflow.

SmokyClub is the first user, not the source of Inventory product rules. Exact
service hosting and authentication, package identity, minimum EmDash version,
MCP timing, listing, publication, deployment, and production configuration
remain separate grills or gates.

## commerce-stock-provider-017 — simple product choice, advanced provider choice (locked)

Commerce exposes one plain `Manage stock?` setting on each product:

- **Off:** Inventory does not constrain that product and Commerce sends no
  availability, reservation, release, commit, or packing commands for it.
  Other product rules may still apply, but no stock quantity is enforced.
- **On:** Commerce uses exactly one inventory provider configured for that
  EmDash site/store. Dinkuskit Inventory is the default and only first-party v1
  provider, giving humans and agents the EmDash-administered experience.

Advanced site/plugin settings may replace the default with one user-supplied
provider that conforms to Commerce's inventory contract. Provider selection is
not repeated on every product page. Commerce never fans one product out to
multiple providers, automatically fails over, or keeps its own production
stock ledger. A managed product with a missing, incompatible, or unhealthy
configured provider fails closed.

Commerce owns the checkbox, provider setting, and conformance seam. Inventory
owns only its provider implementation, service, ledger, and admin surface. The
exact advanced-settings screen and any external-provider implementation remain
for the Commerce-owned track; this charter does not claim they exist today.

## cli-interface-013 — first-class thin CLI (locked)

Inventory v1 plans one standalone `dinkus-inventory` executable from the
`@dinkuskit/inventory` package. It uses the shared authenticated client and
never opens the database or duplicates business rules. It provides human,
stable JSON, and stable plain output; explicit context; preview plus exact
confirmation; fail-closed non-interactive operation; retained command identity
for timeout recovery; small stable exit codes; and no credential flags or
logs. Exact interface: [CLI-SPEC.md](CLI-SPEC.md).

The package has no executable mapping yet because this cycle defines a
specification, not a runtime implementation. A future `dinkus inventory`
umbrella alias requires its own product decision.

## discord-sequencing-014 and discord-topology-015 — supported later, not launch-blocking (locked)

The contract supports one future multi-site Discord bot application and adapter
service. Each installation, server, or approved channel binds to explicit site,
pool, locations, Discord roles, and Inventory capabilities. The bot displays
context, previews and confirms human mutations, submits one command identity,
and returns its receipt or rejection through the shared client.

Discord follows proof of EmDash administration, AICommerce sales flow, and the
CLI. It is not a first-launch requirement, has no implicit all-sites authority,
does not read the database, and does not shell out to the CLI. These locks
authorize no account, token, installation, server mutation, or message send.

## home-001 — dinkuskit/inventory, born public (locked, amended)

This repository is the permanent home; npm namespace `@dinkuskit/*`. Born
public per the Dinkus org default ("dogfooding in the open"); publish gates
are releases, not repository visibility. Amendment note: an initial
private-until-release preference was revised on discovering the existing
public stub and the fact that git history survives any later visibility
flip — the public-safe content discipline is mandatory regardless, so
privacy added nothing.

## Banked (not locked) — storage schema and migration mechanics

The public command behavior, results, receipt facts, explicit location rules,
CLI surface, public plugin format, and Commerce consumer policy are locked. The
first local executable checkpoint now supplies exact TypeScript shapes and a
disposable SQLite test schema for one opening-balance command. Production
tables/indexes, migration numbering, Durable Object export/restore mechanics,
service authentication, and pinned EmDash compatibility proof remain banked.
The local adapter is not a production schema or final storage layer. Purchase
orders remain out of scope.

## opening-balance-storage-019 — local durability proof only (locked)

The first executable opening-balance slice writes a real local SQLite file
behind a platform-neutral transaction boundary. Tests close and reopen it to
prove that command identity, stable results, balances, and immutable receipts
persist together. The adapter has no default path, rejects in-memory storage,
refuses production mode, and records its development/test-only role in the
database.

This local file must never become canonical production truth. The locked
production direction remains one Cloudflare SQLite Durable Object per physical
pool, behind an Inventory-owned service and separate proof, account,
deployment, and cutover gates.

## opening-balance-confirmation-020 — five-minute recoverable confirmation (locked)

Opening-balance preview performs no stock mutation and repeats the exact site,
pool, location, SKU, quantity effect, reason, resulting balance, and observed
version. It returns an opaque confirmation bound to that normalized action and
principal, with an exact `expiresAt` five minutes after issue. Confirmation may
happen immediately; a future GUI derives a visible countdown from `expiresAt`.

The first valid confirmation binds the token to one caller-created command ID
and evaluates that command in the same atomic boundary. An exact retry with the
same confirmation, command ID, normalized contents, and principal returns the
original terminal result after a lost response even if the preview has since
expired. An unconfirmed expired preview, changed action, different principal,
or different command ID after first use requires a fresh preview.

The executable boundary remains platform-neutral. Its local SQLite persistence
is test-only and is not the final storage layer. Block Kit GUI, service/auth
transport, Cloudflare deployment, publication, and production cutover remain
separately gated.

## read-back-021 — exact balance and mutation lookup (locked)

Inventory exposes one read-only balance query for an explicit pool, location,
and SKU, plus one mutation lookup accepting exactly one receipt ID or command
ID. Receipt ID serves audit/viewing; command ID serves timeout recovery.
Committed results include the exact immutable receipt, stable rejections have
no receipt, and missing identity returns explicit `not_found`. Inventory never
guesses a latest record or lets a client read its database directly.

## receipt-actor-022 — signed-in EmDash actor snapshot (locked)

For a human EmDash mutation, the trusted authenticated-session adapter supplies
the stable EmDash user ID, public-safe display name, and `emdash` surface.
Inventory freezes those actor facts on receipt v2 and returns them during
read-back. Account renames do not rewrite history, email is not required, and
command contents cannot choose the actor. Confirmation and retry bind to stable
principal identity rather than mutable display text.

## created-stock-transfer-039 through transfer-cancel-with-expected-055 — Created drafts (locked)

A Created stock transfer is a durable Open draft with one permanent opaque
Inventory transfer ID and one editable human reference. Inventory proposes an
`ST-...` reference, but the operator may replace, prepend, or append to the
whole value. Its normalized value remains unique across all transfers and
statuses in the pool. The draft explicitly names two distinct active locations,
one or more permanent Inventory SKU IDs, exact non-negative `each` quantities,
an optional note, and expected dispatch and arrival calendar dates. Zero
quantities are valid while Created.

Saving a positive Created line does not move physical on-hand. It adds an
outgoing commitment at the origin, reduces origin available, and adds expected
inbound at the destination. The result warns rather than blocks when origin
availability becomes negative, stating the order-reserved quantity, outgoing
commitment, and exact oversold amount. A full Created edit atomically releases
the prior planning effects and applies the replacement fields. Editing or
canceling requires the exact transfer version.

Deleting through the future GUI is `transfer.cancel`, never hard deletion. It
moves the transfer to durable Canceled/Done history and releases its outgoing
and expected effects. Create, update, and cancel each commit the transfer,
affected balances, immutable actor receipt, and terminal result together.
Exact retries recover the original terminal result and changed contents under
the same command ID conflict.

Whole transfer receipt remains v1. Partial receiving and Received reversion are
deferred.

## transfer-line-stock-context-046 and transfer-dispatch-command-056 through transfer-in-transit-reversal-057 — dispatch and reopen (verified)

Each Created transfer line exposes origin movable stock after customer-order
reservations and other outgoing transfers, excluding the current transfer so
it is not counted twice. It also exposes quantity to move, destination on-hand,
projected origin available, and an explicit Available/Not available state.
Customer orders have priority. Negative projected stock warns without blocking
dispatch; for 10 physical, 8 reserved, and 5 to move the message is `This
transfer will leave you with -3 stock. 8 are reserved for orders.`

`transfer.dispatch` requires an existing exact-version Created transfer with a
positive quantity on every line. One transaction removes origin outgoing
commitments, decrements origin on-hand, moves destination expected into
in-transit, freezes shipment facts, and records the signed-in actor and
automatic dispatch timestamp. Users do not enter, backdate, or future-date the
actual timestamp.

`transfer.reopen` requires an existing exact-version In-transit transfer and an
optional free-text reason. One transaction restores origin on-hand and outgoing
commitments, removes destination in-transit, restores destination expected,
leaves destination on-hand unchanged, and returns the transfer to editable
Created. The current dispatched timestamp clears, while immutable dispatch and
reopen receipts retain both actors and commit times. Both commands have stable
idempotent terminal results and fail atomically.

## transfer-whole-receipt-043 and transfer-receive-command-058 through transfer-receive-discrepancy-059 — whole receipt (verified)

`transfer.receive` requires an existing exact-version In-transit transfer. One
transaction receives every listed SKU at its complete transferred quantity,
removes destination in-transit, increments destination on-hand, establishes
physical stock history at the destination, leaves origin balances unchanged,
and moves the transfer to Received/Done. The frozen shipment facts and planned
dates remain intact; Inventory automatically records the signed-in receiver and
sets `receivedDate` to the trusted commit timestamp. Callers cannot supply an
actual date, partial quantities, or a normal receipt reason.

Receipt uses the already-dispatched frozen shipment even if an emptied origin
was archived after dispatch; destination in-transit quantities already prevent
archiving the receiving location. Exact replay returns the original terminal
result, changed command contents conflict, stale or wrong-state commands reject,
and any persistence failure rolls back every line, transfer, receipt, and
terminal result. A shortage or damaged unit is recorded after full receipt by
a separate destination `stock.adjust` command with its own required reason and
immutable receipt. Partial receipt and Received reversion remain deferred.

## transfer-list-view-selection-001 through transfer-list-pagination-006 — transfer list read model (locked)

The platform-neutral transfer list accepts one explicit pool and exactly one
view. `open` contains Created and In-transit transfers; `done` contains Received
and Canceled transfers. A future GUI defaults to Open, but the kernel never
guesses a view.

Each query selects either one active location or `all_locations`. One-location
scope includes transfers where that location is either the origin or the
destination and excludes unrelated transfers. All Locations returns each
eligible transfer once, including when both endpoints are active.

Archived locations are not selectable in the normal location control. A
transfer remains visible when an active endpoint is involved and the opposite
endpoint has since been archived; that endpoint is explicitly labeled
archived. A transfer whose origin and destination are both archived is excluded
from the normal All Locations list and reserved for a later archive area.

Each list row stays compact: editable reference, status, current origin and
destination identities, names, and archive status, distinct product-line
count, and relevant lifecycle dates. Open rows show Created and expected dates;
Received rows show dispatched and received dates; Canceled rows show Created
and canceled dates. Lines, quantities, note/reason, warnings, actors, receipts,
and full audit history remain on detail and audit reads.

Open work sorts by its next operational date ascending: expected dispatch for
Created and expected arrival for In-transit. Done history sorts by its terminal
date descending: received or canceled time. Both use `updatedAt` descending and
then permanent transfer ID ascending as deterministic tie-breakers.

Pagination defaults to 50 rows, accepts at most 100, and returns an opaque
keyset cursor bound to the pool, view, scope, and last ordering position. There
is no offset paging, exact total count, search, or caller-selected sort in this
slice. The read is additive and performs no command, receipt, balance, or
lifecycle mutation.

## v1 scope fence (inherited)

In: tenant/site-scoped SKU/variant identity; explicit locations;
on-hand/reserved/outgoing/available/expected/in-transit; immutable movement receipts; exact
decimal/unit handling; explicit site-to-pool and site-to-source-location
mappings; manual opening balances; operator-visible exceptions; one generic
standard-format EmDash admin plugin; the first-party Commerce provider; a thin
first-class CLI; scoped support for jobs and agents.

Out: manufacturing orders, recipes/BOM, materials/batches, purchasing,
production scheduling, costing, forecasting, general MRP; WooCommerce/Katana
adapters, imports, shadow synchronization, and tail synchronization; Commerce
product settings and external inventory-provider implementations.

## packing-consume-006 through packing-unpack-009 — consume at Packed (locked)

`stock.pack` consumes one named open hold in full when the order moves
Processing → Packed. On-hand and reserved both drop by the remaining hold
quantity; available stays the same because it already came off at reserve.
`stock.pack_all` packs one or more hold tickets Commerce already has for that
order, all or none. Inventory does not store or look up an order number. If any
named ticket is not an open hold, pack nothing; the remaining open ticket stays
reserved so the order can still be fulfilled. `stock.pack_some` packs a named
quantity from one ticket. Same ticket shrinks. Leftover stays reserved as
partially packed. Last bags or the full remaining quantity in one shot is
packed. Asking for more than remaining packs none. Reissuing the original
reserve for that order line returns the same partially packed ticket and does
not hold more stock. `stock.unpack` names one ticket and restores all packed
bags on that ticket onto the same Not shipped ticket. Packed 3 of 3 restores 3.
Packed 1 of 3 restores that 1 beside leftover 2. On-hand and reserved both come
back by the packed amount; available stays the same. No quantity field. Missing,
not-shipped, and canceled tickets reject. `stock.undo_deliver` names one Delivered ticket Commerce already has. No quantity. No order number. It returns that whole ticket to Packed, one at a time. Status only: on-hand, reserved, and available do not change. Missing and non-Delivered tickets reject. Exact command-ID retry returns the original result. Partial deliveries, partial packs, bulk undo, GUI, live Commerce, Woo, Katana, ShipTheory, and deploy wait.
Unpack-some waits; the Katana fix for a wrong pack quantity is unpack then pack
some again. Unpaid Hold cancels at 60 minutes through existing `stock.release`;
that clock is Commerce, not this kernel. `stock.deliver` names one or more packed
tickets Commerce already has. No quantity. No order number. All named tickets
become Delivered, or none if any is missing, not shipped, partially packed,
canceled, or already Delivered. Status only: on-hand, reserved, and available do
not change. A one-line order uses the same command with one ticket. Human click
and label-print webhook both call this command later. GUI, live Commerce, Woo,
Katana, ShipTheory, and GUI wait.

## reservation-domain-001 through reservation-cancel-005 — named order holds (locked)

Inventory owns named reservation records. Each active hold has one Inventory-minted
opaque ID, one explicit pool, one active location, one managed SKU, one exact
positive quantity, and one public-safe order/line reference. No customer,
address, or payment data is stored. `stock.reserve` fails closed when available
stock is less than the requested quantity. Available is on-hand minus existing
order reservations minus outgoing transfer commitments. One active hold exists
per pool and order/line: matching contents return the original hold, different
contents conflict. `stock.release` cancels the hold into durable history and
returns reserved stock to available; the same order/line may reserve again under
a new reservation ID. Packing, expiry, backorder, GUI, CLI, and live Commerce
transport remain deferred.

## checkout-basket-001 — whole-basket CheckoutInventoryPort adapter (locked)

Inventory owns a first-party whole-basket adapter for Commerce's current
public `CheckoutInventoryPort`. Reserve happens only at Checkout. Kernel
factories require one explicit provider/pool/location binding from trusted
configuration; `providerRef` is that configured opaque handle and is not
assumed to be a hardcoded canonical string. Request binding is validated
against the frozen factory binding before any mutation. A mismatch is rejected
on the first call, on replay, and after factory restart. The factory uses the
configured pool; it does not route from an unvalidated request `providerRef`.
The entire basket is held in one serialized pool transaction, or the operation
is a durable terminal rejection with no holds.

Operation identity includes `operationId`, binding, basket contents, and the
stable EmDash `siteId`. Exact replay of that identity returns the original
result. A different site sharing the pool cannot recover or mutate the original
hold. Principal may change for authorized recovery of the same site-bound
operation. Terminal release permanently fences the operation and fails closed
when reservation rows are missing or ambiguous instead of reporting released
while a live hold could remain. Paid stock stays reserved until existing
fulfillment machinery. There is no independent TTL release. Schema versions and
ordinary named-hold reservation semantics are unchanged.

This lock is the Inventory adapter contract only. Live Commerce/Payments
transport and integration, GUI, CLI, onboarding, store-connect, Otta
adapters, cross-pool fanout, backorder fulfillment, independent expiry, and
deploy remain deferred. The hosted pack route is `commerce-pack-route-001`.

## commerce-pack-route-001 — ticket ids Commerce can pack (locked)

A successful `CheckoutInventoryPort.reserve` returns the tickets Inventory
already minted for that basket. Commerce persists exactly:

```json
{ "outcome": "reserved", "ticketIds": ["<ticket id>"] }
```

One stock line is one ticket. Three hats on one line is one ticket id, not
three. Two request lines for the same SKU are merged into one hold and one
ticket (Commerce already merges same-SKU lines before it reserves, so it sends
one line per SKU). Hats and shirts are two ids, in the order each SKU first
appears in the request. Replay of the same reserve
returns those same ids and does not mint another ticket. `"rejected"` and
`"unknown"` stay strings. Inventory does not store a Commerce order number.

`POST /v1/stock/pack` accepts `stock.pack` and `stock.pack_all` only. The body
names the command id and those ticket ids. The server fills site and pool from
the signed-in account. A mismatched site or pool is `403 unauthorized_context`
before pool I/O. Every named ticket must have been minted by a checkout
reserve for the signed-in site; a ticket another site reserved in a shared pool,
one no checkout reserve minted, or one that does not exist is
`403 unauthorized_ticket` and nothing is packed. The route packs those tickets. It does not mark them Delivered
and it does not buy a label.

## Next focused grill

Select the next Inventory-owned slice after the accepted whole-basket Checkout
adapter. Unpack-some, unpack-all, expiry, backorder, GUI, CLI, live
Commerce/Blocks transport and integration, service authentication, deployment,
and production mutation remain deferred until separately grilled and approved.
The packing-screen cap/flash that stops typing 4 on a 3-hat ticket is GUI, not
this kernel.

## Cross-references

- Control document: saari-co/x-api
  `plans/product/commerce-critical-path-20260713.md`
- Decision ledger issue: saari-co/x-api#399
- Business north star: saari-co/x-api `BUSINESS_NORTH_STAR.md`

## hosted-default-001 through trial-access-003 — hosted onboarding (locked)

DinkusKit operates the default hosted Inventory service. Users install one
standard sandboxed EmDash Registry plugin and configure Inventory through EmDash,
without configuring Cloudflare, deploying Workers or copying infrastructure
credentials. Inventory remains the sole stock authority per pool.

First use follows Install → Connect Inventory → sign in/create a DinkusKit
account → name the first stock location → begin adding stock. DinkusKit
provisions infrastructure automatically. Returning users explicitly select an
existing operation owned by their authenticated account. Daily stock work stays
inside EmDash.

Initial access is a trial with no payment details required to connect or begin
use. Duration, quotas, prices and conversion policy remain undecided. This lock
does not promise unlimited or permanently free service.

The current implementation is a bounded local onboarding slice. Real account
provider integration, hosted deployment, Registry publication and stock admin
screens are not claimed by its connection status. See
[hosted onboarding](implementation/hosted-inventory-onboarding.md).

## store-control-004 — Registry store-control challenge (historical, superseded narrowly)

The historical v1 decision is retained for lineage only. Its identity behavior
is superseded by the reviewed shared-store v2 consumer below; it does not
authorize a compatibility path.

## store-control-005 — shared-store v2 Inventory consumer (locked)

The sandboxed Inventory plugin starts Connect only for a host-attested
`plugins:manage` site administrator. It derives canonical site origin from host
site configuration, omits `site_id` from the mandatory protocol-version-2
start request, freezes the
initiating admin, and creates a fresh short-lived PKCE S256 challenge. A public
proof receipt is published only after that private start succeeds and echoes the
server-returned canonical site ID, connection, challenge, registered client,
service, origin, callback, PKCE challenge, and expiry with proof version 2.
DinkusKit
Better Auth owns merchant sessions, explicit site consent, persistent grants and
service JWT issuance. The plugin polls a one-use website exchange and returns to
the frozen Inventory callback. Shop owners do not configure Cloudflare, DNS, or
infrastructure credentials. Caller-supplied site identity is rejected.

Token exchange retains the same client, connection, and verifier; only
`authorization_pending` continues polling with the returned interval. Token
success is bounded to five minutes, has no refresh or fallback, and must echo
the canonical site ID. The private session retains the explicit v2 marker. Every Inventory request uses that frozen
session identity as `X-Inventory-Site`; operation and command identities remain
unchanged. See
[store connection](implementation/store-connect.md).

Obsolete development sessions are not cleared on GET and are never reused. A
signed-in administrator may explicitly discard only the obsolete connection
session through the reconnect UI; this does not reset Inventory authority,
operations, pools, or identities. Ambiguous state fails closed and asks for
reconnect. This is a local consumer contract, not a live website, Registry, or
production transport claim.

## account-overview-metadata-009 and account-overview-read-token-010 (locked)

Inventory supplies one read-only organization metadata overview from retained
account control records: distinct pools, retained site relationships, provisioning
readiness and truthful observation/availability. Products, SKUs, stock quantities,
catalog and contacts are excluded. Website owns verified origins and access state.

Human-confirmed transport is a short-lived metadata-only signed token for exactly
one organization. Independent caller identity is separate from the signed stable
organization authority. A dedicated audience and sole scope prevent merchant
credentials or browser selectors from acquiring this read. Website must authorize
issuance independently; this lock grants no live operator access, deployment,
publication or stock authority. See [account overview](implementation/account-overview.md).

## Narrow WHAT / Unconstrained HOW

### Hard Admission Gate on WHAT (5 Binary Checks)

Default **NO** to any added or altered merchant- or integrator-facing surface
(UI screen/control, setting, CLI flag, env var, public API route/field, or
operator-visible schema). Merge only when all 5 are **YES**:

1. **Evidence of Need:** Linked public issue shows recurring friction or cash,
   payment, or inventory correctness risk.
2. **Subtract First:** Proven it cannot be solved by deleting, collapsing, or
   fixing an existing screen, workflow, or default.
3. **Zero-Config / Minimum Delta:** Works safely out of the box with zero new
   required settings or knobs; every added surface element is necessary.
4. **Explicit Bounded State & Compatibility:** Finite explicit states; retained
   workflows and rollback/migration recovery paths are tested.
5. **Maintainer Admission:** Explicit maintainer approval of this exact surface
   delta recorded in `.grilltrack/ledger.json` (and `FEATURE_MAP.md` if
   visible).

**Middle-ground rules:**
- **New shipped config flag / env knob for an optimization:** Reject by default
  (benchmark both paths, hardcode the winner). Any exposed knob **is WHAT**.
- **Purely internal schema migration** (e.g., covering index, zero operator
  steps, zero payload diff, safe under mixed-version/retry): **HOW**.
- **Deleting a screen or knob (Subtraction):** Fast-track **WHAT** (prove
  retained workflows still pass + transition path + maintainer approval).

### Unconstrained HOW — PDI Route Packet

`HOW`-only PRs do not require `.grilltrack/ledger.json` edits. Keep the `10x`
search anchor separate from the predeclared keep threshold (never make `10x` a
hard CI gate), and mechanically verify `git diff` touches **zero** declared
read-only oracle/fixture paths:

```markdown
# PDI Route Packet: <Title>

## 1. Frozen WHAT (Immutable Contract & Boundary)
- **Editable Scope:** `<allowed paths/modules>`
- **Frozen Surface:** Zero changes to public APIs, CLI/env flags, UI flows, wire formats, or operator-visible schemas.
- **State / Invariant Contract:** `<explicit state-machine, property invariants, or precision/compatibility bounds>`

## 2. One Scalar Metric & Ambitious Anchor
- **Primary Metric:** `<single scalar + unit, up or down>` | **Command:** `<deterministic command>`
- **Baseline -> Anchor -> Keep Threshold:** `<B>` -> **`<10x-style PDI anchor>`** | **Keep iff:** `<predeclared repeatable win>` (never make `10x` a hard CI gate).
- **Budget:** `<time or N trials>`

## 3. Hard Anti-Gaming Correctness Oracle (Read-Only Paths)
- **Read-Only Oracle/Fixture Paths:** `<exact paths>` *(keep/revert harness MUST mechanically verify `git diff` touches ZERO of these paths)*.
- **Gate Command (must exit 0):** `<unit + conformance/invariant + negative/retry/concurrency checks>`
- **Held-Out Check:** `<seed or fixture outside inner tuning loop>`

## 4. Forbidden Tactics
- No editing/weakening oracle, benchmark, or fixture files; no new config flags/fallback soup; no silent precision/validation/security cuts; no secrets or private data in public output.

## 5. Keep / Revert / Stop / Escalate
- **Keep** iff oracle exits `0`, zero read-only path edits, metric beats keep threshold repeatably, and complexity stays flat or drops.
- **Revert** immediately on oracle failure, noise wash, or dead scaffolding.
- **Stop & Escalate** at budget exhaustion or if a `>2x` win requires changing `WHAT` (propose the surface change separately; never widen scope mid-run).
```
