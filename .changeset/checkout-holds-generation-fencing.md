---
"@dinkuskit/inventory": minor
---

Add `@dinkuskit/inventory/store-worker` for Store-owned SQLite checkout. Import a frozen multipart Standalone Stock Tracker handoff once and return its delegation receipt. The Durable Object fences stock commands by active generation and checkout holds by order generation, with capability preflight, durable `not-held` receipts and atomic pack plus consumption. The Registry plugin remains offline and cannot reserve stock.
