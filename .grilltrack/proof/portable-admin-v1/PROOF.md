# Portable inventory admin v1 — #108

Base: `21a8026346d354a1e8e046175165cb2bc3750176`. Reviewed change identity:
`d88c97535d736e80a76f0d14999abd45ee33680e68c4be4018c30e34e49f1cff`
(SHA-256 of `git diff --binary <base> HEAD -- . ':!.grilltrack'`).

Local verification on Node 24.24.0:

- `node scripts/check-architecture.mjs`, `npm run audit:features`, all three
  typechecks, `npm run build:plugin`, `npm test`, `bin/verify-inventory quick`
  and `bin/verify-inventory full` passed. The full gate also validated the
  59.7 KB Registry bundle and built the Worker in dry-run mode.
- 394 Node, 14 portable contract/DOM, 40 Cloudflare and 31 hosted tests passed
  (479 distinct tests; repeated workflow checks excluded).
- `tests/local-store/admin.test.mjs` exercises JSON requests backed by SQLite,
  rollback, replay, concurrent corrections, holds, archived identity separation
  and integrity checks. `tests/cloudflare/admin.test.mjs` exercises v9 registry
  upgrade, stale CAS, correction history, re-registration and foreign key checks
  in the pool runtime.
- Headless Chrome, 1220 × 820, synthetic catalog: inspected the grid and open
  modal in light and dark presentations. The first capture showed a truncated
  search placeholder and a distant unit label; corrected spacing and repeated
  the smoke. DOM tests cover edits, recovery, filtering and drawer interactions.
- Source review: the portable imports stay outside the server and Registry
  bundle. The authorized handler delegates to one pool writer. Adjustments
  and corrections use the existing transactional stock engine, with the
  original receipt preserved. Reviewed scope excludes PO and transfer screens.

This is local component and adapter proof, not a live host installation,
a production authentication check, or release approval. Host session, role,
CSRF and pool binding remain explicit host integration responsibilities.
