# DinkusKit Inventory

See how much stock you have at each location and how much is available
to sell. If a shop has 12 mugs on the shelf, three reserved for orders
and two committed to a transfer, **seven are available**. The ledger keeps
a receipt for each change.

## Set up Inventory

Install **DinkusKit Inventory** (`dinkus-inventory`) from the EmDash
Registry for the admin interface. Connect it to an
[Inventory service](https://github.com/dinkuskit/inventory/blob/main/service/README.md) to keep the stock ledger.
Installing the plugin or npm package alone won’t deploy the service.

To try the ledger without a cloud account, follow the
[local setup guide](https://github.com/dinkuskit/inventory/blob/main/docs/implementation/local-pool-units.md#verify-locally).
Those tests use a disposable store. For the admin walkthrough below, use
a test site connected to the service. You need two active locations and
permission to manage plugins.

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

## Status

The Inventory service has not been deployed for production use.

Start with an approved physical count and reviewed opening balances.
One ledger owns each stock pool. A payment refund does not restock items.

[Commerce](https://github.com/dinkuskit/commerce) can use manual availability
without Inventory. Its Registry build does not yet reserve stock at checkout.

## For developers

```sh
npm install @dinkuskit/inventory
```

The package includes the EmDash plugin and the `dinkus-inventory` CLI.

[Setup and implementation](https://github.com/dinkuskit/inventory/blob/main/docs/guide.md) ·
[Stock commands and receipts](https://github.com/dinkuskit/inventory/blob/main/docs/COMMAND-RECEIPT-CONTRACT.md) ·
[CLI](https://github.com/dinkuskit/inventory/blob/main/docs/CLI-SPEC.md) · [Verification](https://github.com/dinkuskit/inventory/blob/main/docs/implementation/local-pool-units.md#verify-locally)
