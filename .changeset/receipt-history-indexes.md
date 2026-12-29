---
"@dinkuskit/inventory": patch
---

Add SQLite expression and partial indexes on `inventory_receipts` so receipt history and revert queries stay indexed as receipt logs grow.
