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
