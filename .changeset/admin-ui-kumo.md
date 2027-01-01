---
"@dinkuskit/inventory": minor
---

`@dinkuskit/inventory/admin-ui` now renders with `@cloudflare/kumo` components and tokens, so the React workbench matches EmDash Admin in light and dark mode. `@cloudflare/kumo` 2.19.0 is a new peer dependency, the version EmDash 1.8.0 already installs. Hosts other than EmDash Admin must load Kumo's stylesheet; `inventory-admin.css` now holds layout only. The Registry plugin is unchanged and contains no React or Kumo.
