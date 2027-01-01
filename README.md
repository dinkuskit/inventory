# DinkusKit Inventory

Track exact counts for up to three locations inside EmDash. The **Standalone
Stock Tracker** needs no account, network permission or additional Worker.
It records physical stock, not checkout availability.

## Status

This describes the source build for EmDash 1.8.0, not a Registry release.
**Automated checkout enforcement requires Checkout-Managed Inventory in the
Store Worker.** Its SQLite Durable Object is the only writer for managed
pools. Installing this plugin does not deploy or connect that engine.

[Commerce](https://github.com/dinkuskit/commerce) can use manual availability
without Inventory. Its Registry build does not reserve stock at checkout.

## Try the ledger locally

From a source checkout with Node 24.22.0, follow the
[local setup and stock tests](https://github.com/dinkuskit/inventory/blob/main/docs/implementation/local-pool-units.md#verify-locally).
Install both sets of dependencies, then run the SQLite tests. Look for
passing checks on pack conversion, reservations and retries. They use a
disposable ledger and need no store connection or Cloudflare account.

## Set up a test site

1. As a plugin administrator, open **Inventory** and select **Start standalone
   inventory** for a new pool. If reinstalling, recover your Host receipt or
   restore a standalone backup instead. Never start a second writer.
2. Name **Main** under **Locations**, then **Add SKU**. Choose its permanent
   unit. Select **Count or edit**, choose the location and record an opening
   count with a note. Preview and confirm.
3. Use **Receive stock** for deliveries or a signed adjustment for corrections.
   Check **Movement log** before retrying any interrupted action.
4. Under **Backup & handoff**, copy every JSON part. EmDash site export omits
   plugin storage. Preparing a handoff permanently freezes local editing.

See [backup, restore and delegation](https://github.com/dinkuskit/inventory/blob/main/docs/standalone.md)
for limits and the receipt format. The CLI and optional portable admin target
service integrations, not standalone storage.

## Inventory MCP tools

Review and enable these private tools in EmDash for the standalone tracker.
Use a user-bound `mcp:tools:dinkus-inventory` grant. EmDash prefixes each
name with `dinkus-inventory__`. The tools make no network calls. Frozen and
delegated datasets return status only; use the Store Worker for live stock.

- Editors and administrators can call `inventory_stock_list` and
  `inventory_sku_show` (one-based numeric `skuId`). `inventory_low_stock`
  compares physical **on-hand** to `threshold` (decimal string, inclusive,
  default `"1"` in each SKU’s unit). All three accept numeric `locationId`.
  Follow `nextOffset` as `offset` until null. Pages include up to 20 matching
  active SKU/location pairs. `recorded: false` means logical zero, not a
  confirmed count. These values are not checkout availability.
- `inventory_propose_adjustment` takes `skuId`, `locationId`, a signed
  nonzero `delta` string and a short `note`. It returns an unapproved
  proposal with exact before/after quantities. It writes nothing.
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
the store and dataset, and display the full proposal before signing.

Use integer Unix milliseconds with `issuedAt <= now < expiresAt` and a
lifetime of at most 300,000 ms. Sign the UTF-8 bytes of `JSON.stringify`
of this ordered array, using the bound administrator’s EmDash user ID
and exact proposal values (preserve decimal strings and numeric IDs):

```js
["dinkus-inventory/standalone/v1", "inventory_apply_adjustment", adminId,
 issuedAt, expiresAt, p.commandId, p.storeId, p.datasetId, p.epoch, p.revision,
 p.seq, p.skuId, p.locationId, p.unit, p.recorded, p.delta, p.onHandBefore,
 p.onHandAfter, p.note]
```

Return `{ issuedAt, expiresAt, signature }` with a standard padded base64
signature. The tracker publishes the stock change and pending receipt
in the same root CAS as manual movements. Check **Movement log** before
resolving interrupted commands. Approvals do not survive a restore or freeze.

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
