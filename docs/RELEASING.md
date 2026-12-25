# Releasing the Inventory plugin

This is the operating summary for releasing this repository. The release files
are the same ones DinkusKit Ship uses, with only the package names and
repository constants changed: Changesets, plus a separate beta listing in the
EmDash plugin Registry, so every release is proven in a real EmDash beta store
before a stable one. Betas and stable releases come from a `release/X.Y.Z`
branch, so `main` never waits for a beta.

The package starts at `0.0.0`. Release preparation rejects placeholder
identities. Verify the owner setup below before cutting the first beta.

Only the plugin at the repository root is released this way. The hosted service
under `service/` is deployed separately, by hand, on the owner's explicit
approval, and never by a workflow.

## Release identity

| Channel | EmDash Registry slug | npm package | Version format |
| --- | --- | --- | --- |
| **Beta** | `dinkus-inventory-beta` | `@dinkuskit/inventory` | `X.Y.Z-beta.N` |
| **Stable** | `dinkus-inventory` | `@dinkuskit/inventory` | `X.Y.Z` |

- `package.json` owns the version. `emdash-plugin.jsonc` carries none.
- `npm run build` validates and builds the sandbox bundle, then
  `scripts/check-registry-bundle.mjs` fails if it exceeds the Registry limit of
  128 KB (131,072 bytes).
- Inventory stays on 0.x until a separate 1.0.0 decision.
  `changeset-check.yml` rejects a `major` changeset, and Release runs
  `.github/scripts/check-no-major.mjs`.
- Every external `uses:` reference in the release workflows is pinned to a full
  commit SHA.
- All release buttons are on **Release** (`.github/workflows/release.yml`),
  pressed on `main`: `cut-beta`, `add-fix` and `promote`. A button run never
  publishes. It pushes a version tag, and that tag's run publishes to the
  Registry first and then to npm. `.github/workflows/emdash-release.yml` has no
  button of its own.

## How publishing is authorized

No npm token or Registry password is stored in this repository.

1. `.github/scripts/prepare-emdash-release.mjs` copies the built
   `dist/plugin.mjs` into an isolated temporary directory, with a manifest whose
   slug and display name are changed only for a beta, and runs the official
   `emdash-plugin release prepare`. The hosted service source never reaches the
   bundle.
2. `actions/attest-build-provenance` signs provenance for that bundle.
3. `scripts/registry-release-media.mjs` checks the prepared manifest's version
   and slug, and any listing images it names.
4. The pinned EmDash release action sends the bundle, provenance and images to
   `https://releases.emdashcms.com` using the run's GitHub OIDC identity.
5. `.github/scripts/verify-registry-release.mjs` is the gate. It reads the
   publisher's own release record and passes only when that record carries
   exactly the bundle prepared in the same run. The publish step itself uses
   `continue-on-error`, because the release service can report
   `RELEASE_CONFLICT` for a publish that worked
   ([emdash#4159](https://github.com/emdash-cms/emdash/issues/4159)). Remove
   that exception once the upstream issue is fixed.
6. The shared `npm-publish.yml` workflow in `dinkuskit/.github` then publishes
   the same tag to npm through trusted publishing.

## One-time setup (owner)

Check these prerequisites in order.

1. **Hosted endpoints.** Keep `emdash-plugin.jsonc` and `src/plugin.ts` aligned.
   Accounts use `dinkuskit.com` and Inventory uses `inventory.dinkuskit.com`.
   Release preparation checks for placeholders. Verify hosted Connect separately
   after deploying the service and registering the Registry callback and proof paths.
2. **Publisher.** The manifest uses the DinkusKit publisher DID
   `did:plc:ekk4pjmkh3k3ql2kfoex3qt4`. Use that identity for both Registry
   profiles. Cut beta reads existing releases from this publisher.
3. **npm.** Configure a trusted publisher for `@dinkuskit/inventory`: GitHub
   organization `dinkuskit`, repository `inventory`, workflow `release.yml`.
   npm configures this on an existing package, so the name may need one manual
   first publish by an organization owner.
4. **Release GitHub App.** Add `RELEASE_APP_ID` and `RELEASE_APP_PRIVATE_KEY` as
   repository secrets. Without them the Release run on every push to `main`
   fails at its first step; it cannot publish anything.
5. **Beta store journeys.** Make the `DINKUS_LIVE_JOURNEYS_TOKEN` organization
   secret available to this repository. It needs only **Actions: Read and
   write** on `dinkuskit/live-journeys`.
6. **Registry profiles.** Create the `dinkus-inventory-beta` and
   `dinkus-inventory` package profiles with the publisher's interactive login,
   from a directory made by `prepare-emdash-release.mjs`, using
   `emdash-plugin profile setup --dir <directory>`. Publishing a version never
   changes an existing profile's text.
7. **Registry approval.** In the
   [release service dashboard](https://releases.emdashcms.com/publisher),
   authorize publishing for both listings, then approve the
   `dinkuskit/inventory` `.github/workflows/release.yml` connection for version
   tags (`refs/tags/*`) while the first tag run is waiting for it, up to 30
   minutes.
8. **Repository ruleset.** Let only the release GitHub App push, create or
   delete `release/*` branches and `v*` tags.

## Step 1: every pull request includes a changeset

```bash
npm run changeset
```

Choose `patch` for fixes and `minor` for everything else. For documentation,
tests, CI or hosted-service-only changes, add an empty changeset with
`npm run changeset -- --empty`. `changeset-check.yml` rejects a pull request
with none, and any `major` bump.

## Step 2: cut a beta

Cut a beta when a batch is worth giving a store: a finished feature, or a fix a
store owner would notice. Press **Run workflow** on **Release** with
`action: cut-beta`. Leave `beta_version` blank to use the next number.

- `X.Y.Z` is what `main`'s pending changesets would release. `N` is one more
  than the highest beta found in the git tags or the publisher's release
  records. A failed lookup stops the run.
- It runs the tests, typecheck and build, creates `release/X.Y.Z` at `main`'s
  newest commit and tags `vX.Y.Z-beta.N` there.
- Pressing it again while a beta is on test re-cuts that beta from `main`. It
  stops with nothing pushed when nothing new has merged, or when the branch
  holds a commit that is neither on `main` nor an Add fix copy.
- The tag's run checks that the tag sits on its release branch, then publishes.

## Step 3: run the beta store journeys

The beta tag's run starts **Live journeys** in `dinkuskit/live-journeys` once
the Registry publish succeeds. When that run passes, Promote's `proof_ref` is
its address followed by the version, for example
`https://github.com/dinkuskit/live-journeys/actions/runs/<run id> (X.Y.Z-beta.N @running pass)`.
If the press fails, the beta is still published; start the journeys by hand with
the same `beta` input.

## Step 4: fix a problem found on the beta

Merge the fix to `main` through its normal reviewed pull request. Then press
**Run workflow** with `action: add-fix`, `release_version: X.Y.Z` and
`fix_commit` set to the merge commit. It copies that commit onto
`release/X.Y.Z` and tags the next beta. It refuses a commit that is not on
`main`, is already on the branch, or does not copy cleanly.

## Step 5: promote a verified beta

Press **Run workflow** with `action: promote`, `beta_version: X.Y.Z-beta.N` and
`proof_ref`. The gate checks that the beta is the tip of its release branch,
that `vX.Y.Z` is not released, that the beta is in the Registry, and that the
proof names that exact version. It then opens or updates one
`ci: release vX.Y.Z` pull request to `main` holding only the version, the
changelog section and the removal of the changesets that release used.

## Step 6: merge the release pull request

Merging the `ci: release vX.Y.Z` pull request is the approval to publish the
stable version. The push to `main` writes the same version files onto
`release/X.Y.Z`, refuses if anything else differs from the approved beta, and
tags `vX.Y.Z`. The tag's run creates the GitHub Release, publishes
`dinkus-inventory` to the Registry, checks the record, and publishes to npm.

If a tag run fails or its approval window runs out, press **Run workflow** with
**Use workflow from** set to the version tag and `action: retry-publish`.

## A bug in a released version

Merge the fix to `main`, then press **Run workflow** with `action: add-fix`,
`release_version` set to the next patch version and `fix_commit` set to the
merge commit. It makes the patch branch from the released tag and tags its first
beta. Then follow Steps 3, 5 and 6. A patch branch takes only patch changesets.

Never push a version tag by hand.
