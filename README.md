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
