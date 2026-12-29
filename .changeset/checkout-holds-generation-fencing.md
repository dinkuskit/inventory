---
"@dinkuskit/inventory": patch
---

Add versioned checkout hold preflight (`holds/capabilities`), deterministic `(orderId, generation, kind)` hold references, durable `not-held` fencing tombstones, and monotonic generation fencing with atomic `pin`/`release`/`consume` serialization and unresolved-release supersession prohibition in `InventoryPool` (SQLite schema v10), hosted worker routes, and the EmDash plugin.
