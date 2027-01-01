# DinkusKit Inventory

See how much stock you have at each location and how much is available
to sell. If a shop has 12 mugs on the shelf, three reserved for orders
and two committed to a transfer, **seven are available**. The ledger keeps
a receipt for each change.

## Status

**The Inventory service has not been deployed for production use.** The
[service](https://github.com/dinkuskit/inventory/blob/main/service/README.md)
owns the stock ledger. The released EmDash plugin provides the admin
interface. Installing the plugin or npm package won’t deploy the service.

[Commerce](https://github.com/dinkuskit/commerce) can use manual availability
without Inventory. Its Registry build does not reserve stock at checkout.

## Try the ledger locally

From a source checkout with Node 24.22.0, follow the
[local setup and stock tests](https://github.com/dinkuskit/inventory/blob/main/docs/implementation/local-pool-units.md#verify-locally).
Install both sets of dependencies, then run the SQLite tests. Look for
passing checks on pack conversion, reservations and retries. They use a
disposable ledger and need no store connection or Cloudflare account.

## Set up a test site

This walkthrough requires a test site with access to the hosted Inventory
service, two active locations and permission to manage plugins.

Install **DinkusKit Inventory** (`dinkus-inventory`) from the EmDash
Registry. As an administrator, select **Connect Inventory**, sign in to
DinkusKit and approve the site.

## Move two mugs between locations

1. In Inventory, choose a registered SKU with at least two available units
   in the stockroom. Note the count there and on the shop floor.
2. Choose the stockroom under **From location** and the shop floor under
   **To location**. Enter a quantity of 2 and select **Preview location move**.
3. Review the SKU, unit and locations. Select **Confirm location move**.
4. Check the receipt and both balances. The stockroom should have two
   fewer mugs, the shop floor two more and the same total across both.

If the outcome is pending, use **Retry move** on the original request.
Starting another move could count the change twice.

## Inventory MCP tools (draft)

On a connected test site, review and enable this plugin’s tools in EmDash.
Use a user-bound `mcp:tools:dinkus-inventory` grant. EmDash prefixes each
name below with `dinkus-inventory__`. Enabling MCP does not provision an
approval signer or authorize stock changes.

- Editors and administrators can call `inventory_stock_list` and
  `inventory_sku_show` (permanent `skuId`). `inventory_low_stock` compares
  **available**, not on-hand, to `threshold` (decimal string, inclusive,
  default `"5"` in each SKU’s own unit). All three accept `locationId`.
  Follow `nextOffset` as `offset` until null, **even on empty pages**.
  Each page checks up to 20 SKU/location pairs, not a single snapshot.
  `uncounted` entries lack physical stock history; don’t treat them as
  confirmed zeros. Never sum unlike units or infer a store reorder policy.
- `inventory_propose_adjustment` takes `skuId`, `locationId`, a signed
  nonzero `delta` string and a short `note`. It returns an unapproved
  proposal with exact before/after quantities. It writes nothing. Review
  the SKU, location, reason, version and any negative availability.
- `inventory_apply_adjustment` requires an administrator and an independent
  signed approval. Pass the unchanged `proposal` and `approval` objects.
  A stale version needs a fresh proposal and review. After an unknown
  outcome retry **the same proposal and commandId**, renewing the human
  approval if necessary. Never submit a replacement adjustment on timeout.

### Provisioning approval

Leave `mcpApprovalPublicKey` empty to disable apply. A store that enables
it must supply its own independent human review process. Set only the
raw Ed25519 public key (standard padded base64) in the plugin settings.
Keep signing and settings access outside the agent’s permissions. The
signer must independently authenticate the approving administrator, verify
the target site and pool, and display the full proposal before signing.

Use integer Unix milliseconds with `issuedAt <= now < expiresAt` and a
lifetime of at most 300,000 ms. Sign the UTF-8 bytes of `JSON.stringify`
of this ordered array, using the bound administrator’s EmDash user ID
and the exact proposal strings (no numeric conversions):

```js
["dinkus-inventory/v1", "inventory_apply_adjustment", adminId, issuedAt, expiresAt,
 p.commandId, p.siteId, p.poolId, p.skuId, p.locationId, p.unit, p.version, p.delta,
 p.onHandBefore, p.onHandAfter, p.availableBefore, p.availableAfter, p.note]
```

Return `{ issuedAt, expiresAt, signature }` with a standard padded base64
signature. The plugin keeps the private ledger confirmation and proposal
fingerprint by command ID for retries, not a second stock balance. The
service still checks the preview and version atomically and owns receipts.

## Before using real stock

Start with an approved physical count and reviewed opening balances.
One ledger owns each stock pool. A payment refund does not restock items.

## For developers

```sh
npm install @dinkuskit/inventory
```

The package includes the EmDash plugin and the `dinkus-inventory` CLI.

Repository guides follow `main`. For an installed version, select its
matching `vX.Y.Z` tag on GitHub.

[Setup and implementation](https://github.com/dinkuskit/inventory/blob/main/docs/guide.md) ·
[Stock commands and receipts](https://github.com/dinkuskit/inventory/blob/main/docs/COMMAND-RECEIPT-CONTRACT.md) ·
[CLI](https://github.com/dinkuskit/inventory/blob/main/docs/CLI-SPEC.md) · [Verification](https://github.com/dinkuskit/inventory/blob/main/docs/implementation/local-pool-units.md#verify-locally)
