# @dinkuskit/inventory

## 0.2.0

### Minor Changes

- [#136](https://github.com/dinkuskit/inventory/pull/136) [`5461c6a`](https://github.com/dinkuskit/inventory/commit/5461c6af36c90f1b6012c1749902c05c38d3bb3c) Thanks [@saariuslystoned](https://github.com/saariuslystoned)! - `@dinkuskit/inventory/admin-ui` now renders with `@cloudflare/kumo` components and tokens, so the React workbench matches EmDash Admin in light and dark mode. `@cloudflare/kumo` 2.19.0 is a new peer dependency, the version EmDash 1.8.0 already installs. Hosts other than EmDash Admin must load Kumo's stylesheet; `inventory-admin.css` now holds layout only. The Registry plugin is unchanged and contains no React or Kumo.

- [#137](https://github.com/dinkuskit/inventory/pull/137) [`c587390`](https://github.com/dinkuskit/inventory/commit/c587390a532187893fdeb4599a35b36da805d18d) Thanks [@saariuslystoned](https://github.com/saariuslystoned)! - Add `@dinkuskit/inventory/store-worker` for Store-owned SQLite checkout. Import a frozen multipart Standalone Stock Tracker handoff once and return its delegation receipt. The Durable Object fences stock commands by active generation and checkout holds by order generation, with capability preflight, durable `not-held` receipts and atomic pack plus consumption. The Registry plugin remains offline and cannot reserve stock.

- [#135](https://github.com/dinkuskit/inventory/pull/135) [`b9fac47`](https://github.com/dinkuskit/inventory/commit/b9fac474a06b7df74587ef8bcd09d0c49d01c1fa) Thanks [@saariuslystoned](https://github.com/saariuslystoned)! - Add native EmDash MCP tools to inspect stock, draft adjustments and apply independently approved corrections through the Inventory ledger.

- [#134](https://github.com/dinkuskit/inventory/pull/134) [`7c80f82`](https://github.com/dinkuskit/inventory/commit/7c80f82d08be9993bc8b606eec74fb33020cc9f1) Thanks [@saariuslystoned](https://github.com/saariuslystoned)! - Replace hosted Connect with a standalone EmDash stock tracker. Count, receive and adjust stock locally, export separate JSON backups, or freeze the dataset for a one-way Store Worker handoff. Existing hosted stock is not imported. Checkout enforcement requires a separate managed integration.

### Patch Changes

- [#122](https://github.com/dinkuskit/inventory/pull/122) [`ff7212f`](https://github.com/dinkuskit/inventory/commit/ff7212ff71c68fcfd23b2933f771d7312ee81d8a) Thanks [@saarius](https://github.com/saarius)! - The Inventory service now returns packing tickets in the order products first appear in the basket, even when a SKU ID has extra spaces. Retrying with the spaces removed keeps the same ticket order.

- [#129](https://github.com/dinkuskit/inventory/pull/129) [`95d35ce`](https://github.com/dinkuskit/inventory/commit/95d35ce6c07032a3372c5c9c63e2ab7439341d22) Thanks [@saariuslystoned](https://github.com/saariuslystoned)! - Harden CLI pending-command replay, envelope integrity, redirect prevention, and cross-process locking (`dinkuskit.inventory.cli-pending/v2`, strict `v1` continuity, runtime `resolveConnection` authorization, `redirect: "error"`, crash-released `node:sqlite` advisory locks, and unified terminal decoding).

- [#128](https://github.com/dinkuskit/inventory/pull/128) [`ac43a14`](https://github.com/dinkuskit/inventory/commit/ac43a1431e0c1e38536733bfb2ffc4f8d5470808) Thanks [@saariuslystoned](https://github.com/saariuslystoned)! - Add SQLite expression and partial indexes on `inventory_receipts` so receipt history and revert queries stay indexed as receipt logs grow.

- [#125](https://github.com/dinkuskit/inventory/pull/125) [`aa3e669`](https://github.com/dinkuskit/inventory/commit/aa3e66979f14d40e08fbf2b2f4735abe27f2a760) Thanks [@saarius](https://github.com/saarius)! - In the portable Inventory admin, a successful retry now clears the stock drawer’s quantity and note just like a normal save. This helps prevent logging the same adjustment or off-sale return twice after a connection loss.

- [#121](https://github.com/dinkuskit/inventory/pull/121) [`3aa0eca`](https://github.com/dinkuskit/inventory/commit/3aa0eca67ab0ba3a2be7013134fdab3996e447af) Thanks [@saarius](https://github.com/saarius)! - The Inventory service now rejects unpacking a ticket if its original location was archived or its SKU was untracked. Restore an archived location before trying again with a new command ID.

## 0.1.1

### Patch Changes

- [#116](https://github.com/dinkuskit/inventory/pull/116) [`79c501c`](https://github.com/dinkuskit/inventory/commit/79c501ca4241bdab7135e9330628b2742f93a331) Thanks [@saariuslystoned](https://github.com/saariuslystoned)! - Clarify how to install the Inventory beta and add project and issue links to the npm package.

## 0.1.0

### Minor Changes

- [#115](https://github.com/dinkuskit/inventory/pull/115) [`974f013`](https://github.com/dinkuskit/inventory/commit/974f013313d7ad91ad42cd24bdd8aa119cbb743b) Thanks [@saariuslystoned](https://github.com/saariuslystoned)! - Add progressive-disclosure Locations management, Multi-Location Transfers (`create`, `dispatch`, `receive`, `cancel`), and Settings-gated Batch Receiving with exact-decimal pack conversion to the portable `@dinkuskit/inventory/admin-contract` and `@dinkuskit/inventory/admin-ui` subpaths.

- [#111](https://github.com/dinkuskit/inventory/pull/111) [`e893eef`](https://github.com/dinkuskit/inventory/commit/e893eef12a5942fb1e7f47db7bb995aa69d4d17f) Thanks [@saariuslystoned](https://github.com/saariuslystoned)! - Add the portable admin subpaths: `@dinkuskit/inventory/admin-contract` (host-neutral client, DTOs and shopper labels) and `@dinkuskit/inventory/admin-ui` with its scoped stylesheet (optional React 18+ peer). Neither enters the sandboxed Registry bundle. The Registry plugin labels the `each` stock unit as `Unit`.

- [#107](https://github.com/dinkuskit/inventory/pull/107) [`3de6edf`](https://github.com/dinkuskit/inventory/commit/3de6edfec38dc0a3d090b5219965c1110f18c577) Thanks [@saariuslystoned](https://github.com/saariuslystoned)! - Package the EmDash Inventory plugin and the `dinkus-inventory` CLI as one publishable package, with the hosted Workers in `service/`.

### Patch Changes

- [#114](https://github.com/dinkuskit/inventory/pull/114) [`fe3fd3c`](https://github.com/dinkuskit/inventory/commit/fe3fd3cc28f67fad7b4dfead021f63827fe2c07c) Thanks [@saariuslystoned](https://github.com/saariuslystoned)! - Keep build messages out of the JSON output of `npm pack` so the release workflow can verify the tarball before publishing.

- [#112](https://github.com/dinkuskit/inventory/pull/112) [`f454009`](https://github.com/dinkuskit/inventory/commit/f4540090d799d59151378b522723a71c4535db64) Thanks [@saariuslystoned](https://github.com/saariuslystoned)! - Use the DinkusKit publisher identity and route account and Inventory requests to their dedicated hosts.

- [#110](https://github.com/dinkuskit/inventory/pull/110) [`668cfa5`](https://github.com/dinkuskit/inventory/commit/668cfa5d59c1d492c12fa4b3c9ef669e166605bf) Thanks [@saariuslystoned](https://github.com/saariuslystoned)! - Reduce the hosted Worker bundle by 58.1% (617 KB to 258 KB raw, -50.2% gzip), trim the plugin bundle by 565 bytes, and optimize checkout-inventory and local-store hot paths.
