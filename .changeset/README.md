# Changesets

Every pull request adds a changeset file here (`npm run changeset`) that says
what the published `@dinkuskit/inventory` package gets from it. While Inventory
is on 0.x, bug fixes are `patch` and everything else is `minor`; `major` is
rejected until the 1.0.0 gate. Docs, tests, CI-only and hosted-service-only pull
requests use an empty changeset (`npm run changeset -- --empty`): the Workers under
`service/` are deployed on their own, not released through the Registry or npm.

See [docs/RELEASING.md](../docs/RELEASING.md) for the full release flow.
