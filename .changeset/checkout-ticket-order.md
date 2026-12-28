---
"@dinkuskit/inventory": patch
---

The Inventory service now returns packing tickets in the order products first appear in the basket, even when a SKU ID has extra spaces. Retrying with the spaces removed keeps the same ticket order.
