---
"@dinkuskit/inventory": patch
---

The Inventory service now rejects unpacking a ticket if its original location was archived or its SKU was untracked. Restore an archived location before trying again with a new command ID.
