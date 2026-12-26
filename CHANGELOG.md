# @dinkuskit/inventory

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
