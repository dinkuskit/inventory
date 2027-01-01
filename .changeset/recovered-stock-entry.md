---
"@dinkuskit/inventory": patch
---

In the portable Inventory admin, a successful retry now clears the stock drawer’s quantity and note just like a normal save. This helps prevent logging the same adjustment or off-sale return twice after a connection loss.
