# `dinkus-inventory` CLI Specification

Status: locked v1 interface specification. An unpublished scaffold executable
implements part of it against the hosted API; see
[Implementation status](#implementation-status). Examples in this document are
contract transcripts, not runtime proof.

## Name and purpose

Executable: `dinkus-inventory`

Package: `@dinkuskit/inventory`

One-liner: inspect and administer canonical Dinkuskit Inventory through the
same authenticated API, permissions, commands, and receipts used by EmDash and
AICommerce.

`dinkus-inventory` is a first-class client, not a second inventory engine. It
never opens the Inventory database, changes a site-local balance, or
reimplements stock rules. A future umbrella `dinkus inventory ...` command may
delegate to the same client, but the `dinkus` executable is not claimed here.

## Planned implementation shape

```text
bin/dinkus-inventory.mjs  thin executable entrypoint
src/cli/                  parsing, formatting, confirmation, exit mapping
src/client/               shared authenticated Inventory API client
```

The first implementation should use strict `node:util.parseArgs` parsing and
keep the zero-dependency ESM posture while the surface is small. Parsing and
formatting live in importable modules with tests. Changing parser frameworks
later must not change the output or safety contract.

When an executable exists, the package manifest maps:

```json
{
  "bin": {
    "dinkus-inventory": "./bin/dinkus-inventory.mjs"
  }
}
```

The scaffold executable exists, so the manifest now carries this mapping. The
CLI ships in the `@dinkuskit/inventory` package, which is not published yet.

## Usage

```text
dinkus-inventory [global flags] <noun> <verb> [arguments]
dinkus-inventory status [flags]
```

`-h` and `--help` show help and ignore every other argument. `--version` prints
only the installed version to stdout. Both exit successfully.

## Command tree

```text
dinkus-inventory status

dinkus-inventory locations list
dinkus-inventory locations show <location-id>

dinkus-inventory skus list
dinkus-inventory skus show <sku-id>

dinkus-inventory stock list
dinkus-inventory stock show <sku-id>
dinkus-inventory stock set-initial <sku-id>
dinkus-inventory stock adjust <sku-id>
dinkus-inventory stock receive

dinkus-inventory transfers list
dinkus-inventory transfers show <transfer-id>
dinkus-inventory transfers create
dinkus-inventory transfers update <transfer-id>
dinkus-inventory transfers cancel <transfer-id>
dinkus-inventory transfers start <transfer-id>
dinkus-inventory transfers receive <transfer-id>

dinkus-inventory receipts list
dinkus-inventory receipts show <receipt-id>

dinkus-inventory commands show <command-id>
dinkus-inventory commands resolve <command-id>
```

### Read commands

- `status` reports client version, service compatibility, authenticated
  principal, and service health without claiming the database itself is healthy
  unless the service proved it.
- `locations list|show` reads the locations authorized for the resolved site and
  pool.
- `skus list|show` reads Inventory SKU identity. Catalog creation and product
  merchandising remain outside this CLI slice.
- `stock list|show` always includes resolved pool and location plus on-hand,
  reserved, available, expected/in-transit facts, and balance version. At an
  active location a registered SKU with no physical balance appears at zero
  in its registered unit (version `0`); this does not create stock history.
  An unknown or archived `--location` is an error, not an empty stock list.
- `transfers list|show` exposes the staged `Created -> In transit -> Received`
  workflow.
- `receipts list|show` reads the canonical receipt ledger. Filters may select
  adjustment, transfer, receiving, or fulfillment views, but never another
  ledger. A list explicitly selects one location or all locations within one
  pool; all locations is read-only and every returned receipt retains its
  affected location.
- `commands show` reads the stored result for one command identity.

### Mutation commands

- `stock set-initial` sets an opening balance only for a SKU-location with no
  committed stock history.
- `stock adjust` accepts one required signed `--delta`. It never accepts an
  absolute replacement count and commits only against the previewed balance
  version.
- `stock receive` records one or more item quantities at the location where
  they physically arrived. It may carry an external reference; it does not
  create a purchase order.
- `transfers create` saves a Created/Open draft with explicit origin,
  destination, expected dates, editable unique reference, optional note, and
  item vector. Zero quantities are valid in this state.
- `transfers update` fully replaces the editable fields of a Created transfer
  against its exact version and atomically rebalances its outgoing and expected
  quantities.
- `transfers cancel` records the Created transfer as Canceled/Done and releases
  its planning quantities. It never erases the transfer or receipts.
- `transfers start` submits `transfer.dispatch`, moving an exact-version
  positive-quantity `Created` transfer to `In transit`. Inventory records the
  actual dispatch timestamp automatically. A negative movable-stock warning is
  visible but does not block the command.
- `transfers reopen` submits `transfer.reopen`, moving an exact-version
  `In transit` transfer back to editable `Created`, with an optional free-text
  reason. It reverses the dispatch effects without editing prior receipts.
- `transfers receive` submits `transfer.receive` against the exact current
  `In transit` version. It atomically moves every full line from destination
  in-transit to destination on-hand, marks the transfer Received/Done, and
  records the signed-in receiver and actual timestamp automatically. It accepts
  no reason, actual-date, or partial-quantity flags. Any shortage or damage is a
  separate reasoned destination `stock adjust` command after full receipt.
- `commands resolve` looks up an unknown-outcome command and, only when needed,
  replays the exact locally retained envelope under the same command ID. It
  cannot edit the envelope or retry the action as new.

Routine AICommerce reservation, commit, release, expiry, and pack operations
use the shared client library rather than general-purpose CLI verbs in v1. The
CLI may inspect their receipts and command outcomes if its principal has audit
scope.

## Global flags

| Flag | Contract |
| --- | --- |
| `-h`, `--help` | Show context-appropriate help; ignore other arguments. |
| `--version` | Print only the installed version. |
| `--profile <name>` | Select non-secret endpoint/site metadata. |
| `--endpoint <url>` | Override the Inventory API endpoint; never includes credentials. |
| `--site <id>` | Explicit initiating site/operational context. |
| `--pool <id>` | Explicit canonical pool. Required as a flag for mutations. |
| `--location <id>` | Explicit location for one-location commands. Required as a flag for mutations. |
| `--json` | Emit exactly one stable JSON document to stdout. Mutually exclusive with `--plain`. |
| `--plain` | Emit stable line-oriented records with no decoration. Mutually exclusive with `--json`. |
| `--no-input` | Disable every prompt. Missing input or confirmation fails closed. |
| `--no-color` | Disable color. `NO_COLOR` and `TERM=dumb` do the same. |
| `--timeout <duration>` | Bound transport waiting; a mutation timeout produces an unknown outcome, never an assumed failure. |

Profiles may make reads convenient, but mutation commands require `--site` and
`--pool` on that invocation. A one-location mutation also requires
`--location`; a transfer requires both `--from-location` and `--to-location`.
The CLI never derives any of them from a hostname, SKU, current directory, or
last-used location. Every preview and result repeats the resolved context.

## Mutation flags

| Flag | Contract |
| --- | --- |
| `--reason <code>` | Stable machine reason for opening balances and future command types whose domain contract defines one. Ordinary stock adjustment does not accept this flag. |
| `--note <text>` | Required public-safe human-readable reason for opening balances and ordinary adjustments; not a place for customer or payment data. Only the interactive opening-balance surface starts it as `Set Initial Stock`; adjustment has no prefill. |
| `--transfer-reference <text>` | Complete editable human transfer reference. Create may omit it to accept Inventory's proposed `ST-...` value. |
| `--expected-dispatch <YYYY-MM-DD>` | Required expected dispatch date for a Created transfer. |
| `--expected-arrival <YYYY-MM-DD>` | Required expected arrival date for a Created transfer; cannot precede expected dispatch. |
| `--reference <type:id>` | Repeatable typed external reference. |
| `--dry-run` | Request server validation and preview, print the exact proposed effect and confirmation value, then stop without a command, receipt, or stock mutation. |
| `--confirm <value>` | Submit only when the opaque value matches a fresh preview of the exact normalized action and current versions. |
| `--no-input` | Never prompts. A real mutation additionally needs a valid `--confirm`. |

There is no generic `--force` in v1. Automated callers use the exact,
short-lived `--confirm` value returned by `--dry-run`; it proves which preview
they approved without bypassing authorization, versions, or business rules.

Human mode requests the same preview, prints it, and asks the operator to type
the displayed confirmation value. A refusal or end-of-input sends no command.

Command-specific quantity flags use exact strings:

- `--quantity <decimal> --unit <unit>` for opening balance and receiving;
- `--delta <non-zero-signed-decimal> --unit <unit>` for adjustment; and
- repeatable `--item <sku-id>=<decimal>:<unit>` for a transfer or multi-item
  receipt.

Negative opening balances and receiving quantities are rejected. An ordinary
adjustment may produce negative on-hand or available stock; preview must show
the exact resulting quantities and warn by how many units existing orders will
be oversold before confirmation.

## Preview and confirmation flow

The safe non-interactive pattern is two calls with the same business arguments:

1. run with `--dry-run --json`;
2. inspect the proposed context, effects, warnings, and versions;
3. run again with `--no-input --confirm <returned-value> --json` before the
   preview expires.

The confirmation value is bound to the normalized action and versions. It is
not an authentication credential and cannot approve a changed location,
quantity, SKU, reason, or transfer line. Opening-balance and ordinary-adjustment
confirmations may be used immediately and expire exactly five minutes after
preview. Their `expiresAt` lets an interactive client display the remaining
approval window.
An unconfirmed expired preview or changed action is blocked at the confirmation
gate; the caller must preview a genuinely new attempt.

Immediately before its first authoritative send, the CLI creates a command ID,
freezes the envelope, and writes both to its operator-local pending-command
store. It then awaits the terminal result. The local store is recovery
metadata, not inventory truth and contains no credential.

On a transport failure after send, the CLI:

- prints `outcome=unknown` and the command ID;
- keeps the frozen envelope;
- exits `3`; and
- directs the operator to `commands show` or `commands resolve`.

`commands resolve` reuses the exact frozen bytes and command ID. A terminal
receipt or rejection closes the local pending record. A missing local envelope
blocks replay, and the current scaffold has no service-side lookup endpoint.
The CLI never fabricates a replacement command.

If the first response is lost, exact recovery resends the same confirmation,
command ID, frozen contents, and principal context. Once the first valid
confirmation bound that command ID, this exact retry returns the original
terminal result even when the five-minute preview window has since elapsed. A
different command ID cannot reuse the consumed confirmation.

The pending store follows the platform state directory, for example
`$XDG_STATE_HOME/dinkuskit/inventory/commands/`, with user-only permissions.
It may retain IDs, envelope digests, frozen public-safe envelopes, and terminal
references. It never stores bearer credentials or becomes an offline balance
cache.

## Output contract

Default output is concise human-readable text. Progress, warnings, prompts, and
diagnostics go to stderr. Requested data goes to stdout. Piped stdin never
causes a prompt.

`--json` emits one versioned document and nothing else on stdout:

```json
{
  "schema": "dinkuskit.inventory.cli/v1",
  "command": "stock.set-initial",
  "outcome": "committed",
  "context": {
    "siteId": "site_demo",
    "poolId": "pool_demo",
    "locationId": "location_north"
  },
  "commandId": "cmd_01JEXAMPLE0000000000000000",
  "receipt": {
    "receiptId": "rcpt_01JEXAMPLE000000000000000"
  }
}
```

The envelope always contains `schema`, `command`, `outcome`, and resolved
`context`. A mutation result includes `commandId` and exactly one of:

- `receipt` when `outcome` is `committed`;
- `rejection` when `outcome` is `rejected`; or
- `unknown` when transport did not establish a terminal result.

A preview uses `outcome: "preview"`, includes proposed effects, versions,
expiry, and `confirmation`, and has no command ID or receipt. Read commands use
`outcome: "ok"` and `data`.

In the current implementation, `commands show` returns the local summary under
`data`, while `commands resolve` uses one shared terminal-result decoder for both
live settlements and offline closed-record resolution. On an already-closed
record, `commands resolve` verifies the record locally with zero credentials or
network requests and preserves the exact `outcome`, `receipt` (at `.receipt` as
well as `.data.terminal.receiptId`), `rejection`, stored error code, and exit
status (`0` for `committed`, `1` for `rejected` or HTTP `400` `refused`, `4` for
`blocked` or gate/auth `refused`).

`--plain` emits one record per line. Fields are ordered and documented per
command as tab-separated `key=value` pairs; tabs, newlines, and backslashes in
values are escaped. It contains no headings, color, spinner, prompt, or
diagnostic text. The first fields are always `schema`, `command`, and `outcome`.

JSON and plain field names are compatibility surfaces. New optional fields may
be added within v1; existing meaning or types require a schema version change.
Human prose is not a parsing interface.

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | Successful read, viable dry-run preview, committed command, or terminal command lookup. |
| `1` | Stable business rejection or ordinary command failure with no mutation. |
| `2` | Invalid usage, missing argument, invalid non-secret configuration, malformed input, or client-side validation error. |
| `3` | Service/dependency/network unavailable, or an authoritative mutation has an unknown transport outcome. |
| `4` | Authentication/authorization/confirmation/human gate blocked the action, including an endpoint from project config (`untrusted_endpoint`). |
| `5` | Service response violated the advertised contract or required behavior could not be verified safely. |

If Ctrl-C arrives before submission, the CLI sends no command and exits `4`.
If it arrives after submission began and the terminal result is not known, the
CLI preserves the command envelope, reports unknown, and exits `3`.

## Configuration and authentication

Non-secret configuration precedence is:

```text
flags > process environment > project config > user config > built-ins
```

Supported sources:

- flags: the global context and endpoint flags above;
- environment: `DINKUS_INVENTORY_PROFILE`,
  `DINKUS_INVENTORY_ENDPOINT`, and optional read-context values;
- project config: `.dinkuskit/inventory.json`, containing only intentional,
  non-secret shared metadata;
- user config: `$XDG_CONFIG_HOME/dinkuskit/inventory/config.json` or the
  platform-equivalent user config directory; and
- built-ins: output and timeout defaults only, never an inferred production
  endpoint, pool, or location.

The token is sent only to an endpoint from `--endpoint`,
`DINKUS_INVENTORY_ENDPOINT`, or user config, including a user-config profile.
Project config comes with the working directory (a cloned repository, for
example), so when it supplies the endpoint, directly or through a profile, the
command exits `4` with `untrusted_endpoint` before sending anything. Project
config may still supply the site and read context. Pending `commands resolve`
also requires runtime connection authorization (`resolveConnection`): it rejects
`project` endpoint sources, requires `DINKUS_INVENTORY_TOKEN` and
`--site`/profile site context, verifies exact equality with the pending
record's `endpoint` and `context.siteId`, derives the route statically from
`record.command`, and enforces `redirect: "manual"` with fail-closed `3xx` rejection on every HTTP request.
GrillTrack decision `inventory-cli-token-endpoint-001` added the project-config
rule to the locked v1 contract.

V1 service authentication uses a bearer credential supplied through the fixed
`DINKUS_INVENTORY_TOKEN` environment variable by the caller's secret manager or
attended shell integration. There is no `--token` flag, token-bearing URL,
checked-in token, plaintext profile credential, or debug print of an
authorization header. Error output may name the selector but never its value.

The service, not the CLI, maps the credential to actor identity and capabilities.
Possessing the executable grants no pool, location, or mutation permission.

## Contract transcripts

The following examples use fictional IDs. They show excerpts of the wired CLI's
JSON output; other fields are omitted.

### Read one balance before the first count

```sh
dinkus-inventory --site site_demo --pool pool_demo --location location_north \
  stock show sku_keychain --json
```

```json
{
  "schema": "dinkuskit.inventory.cli/v1",
  "command": "stock.show",
  "outcome": "ok",
  "context": {
    "siteId": "site_demo",
    "poolId": "pool_demo",
    "locationId": "location_north"
  },
  "data": {
    "outcome": "found",
    "balance": {
      "skuId": "sku_keychain",
      "onHand": { "value": "0", "unit": "each" },
      "reserved": { "value": "0", "unit": "each" },
      "outgoingTransferCommitted": { "value": "0", "unit": "each" },
      "available": { "value": "0", "unit": "each" },
      "expected": { "value": "0", "unit": "each" },
      "inTransit": { "value": "0", "unit": "each" },
      "version": "0",
      "hasStockHistory": false
    }
  }
}
```

Read `.data.balance.hasStockHistory` to distinguish an uncounted SKU-location
from a balance someone already counted at zero. The amount alone does not tell
these cases apart. This nesting is for a read with `--location`.

### Preview initial stock

```sh
dinkus-inventory --site site_demo --pool pool_demo --location location_north \
  stock set-initial sku_keychain --quantity 5 --unit each \
  --reason physical_count --note "Set Initial Stock" --dry-run --json
```

```json
{
  "schema": "dinkuskit.inventory.cli/v1",
  "command": "stock.set-initial",
  "outcome": "preview",
  "context": {
    "siteId": "site_demo",
    "poolId": "pool_demo",
    "locationId": "location_north"
  },
  "data": {
    "skuId": "sku_keychain",
    "locationId": "location_north",
    "balanceBefore": {
      "onHand": { "value": "0", "unit": "each" },
      "version": "0"
    },
    "balanceAfter": {
      "onHand": { "value": "5", "unit": "each" },
      "version": "1"
    }
  },
  "confirmation": {
    "value": "confirm_example",
    "expiresAt": "2026-01-01T12:05:00.000Z"
  },
  "warnings": [
    { "message": "This opening balance permanently starts stock history for this SKU-location." }
  ]
}
```

Review the context, before and after balances, and warnings. The preview does
not start stock history, create a receipt, or change on-hand stock.

### Commit the exact preview

Before running this command, replace `confirm_example` with the actual
`.confirmation.value` from the reviewed preview. Keep the same count, reason,
note and context; submit before `.confirmation.expiresAt`.

```sh
dinkus-inventory --site site_demo --pool pool_demo --location location_north \
  stock set-initial sku_keychain --quantity 5 --unit each \
  --reason physical_count --note "Set Initial Stock" \
  --no-input --confirm confirm_example --json
```

The successful JSON shape is the committed example in the output contract. Run
`stock show` again to verify the counted balance and `hasStockHistory: true`.
A new opening-balance dry run for the same SKU-location now exits `1` with
`outcome: "rejected"` and `.error.code` of `opening_balance_already_set`; it
never edits the first receipt.

### Resolve an unknown outcome

```sh
dinkus-inventory commands show cmd_01JEXAMPLE0000000000000000 --json
dinkus-inventory commands resolve cmd_01JEXAMPLE0000000000000000 --json
```

Neither command creates a new business attempt. `show` reads only the local
record. If `.data.state` is `pending`, `resolve` can replay the original frozen
envelope under the same command ID. If the service returns a commit, that call
exits `0` and returns the full receipt at `.receipt`.

If the local record is already closed, `resolve` decodes and returns the saved
terminal result offline without sending a request, even without an access token
or connection config (`0` for `committed`, `1` for `rejected` or HTTP `400`
`refused`, `4` for `blocked` or gate/auth `refused`). For a saved commit, both
`.receipt` and
`.data.terminal.receiptId` carry the receipt identity:

```json
{
  "schema": "dinkuskit.inventory.cli/v1",
  "command": "commands.resolve",
  "outcome": "committed",
  "commandId": "cmd_01JEXAMPLE0000000000000000",
  "receipt": {
    "receiptId": "rcpt_01JEXAMPLE000000000000000"
  },
  "data": {
    "command": "stock.adjust",
    "state": "closed",
    "terminal": {
      "outcome": "committed",
      "receiptId": "rcpt_01JEXAMPLE000000000000000"
    }
  }
}
```

`show` returns the saved summary with `outcome: "ok"`. If the local record
includes the full receipt, `resolve --json` returns it at `.receipt`. Older
records may have only the receipt ID.

`receipts list` shows up to 50 stock receipts, newest first, for the selected
location or across the pool. In `--json` output, a non-null `.data.next` means
there are older receipts. The CLI warns on stderr in all output modes. The hosted
route doesn't accept a continuation cursor yet, so the list can't rule out a
commit. For an unknown outcome, use `commands resolve` with the original ID
and connection. Don't submit a replacement because the receipt is missing.

## Acceptance checks for the executable slice

Before this specification may be described as implemented, tests must prove:

- help and version behavior at every command depth;
- byte-clean JSON and deterministic plain output;
- stdout/stderr separation and no credential disclosure;
- strict context requirements and no inferred mutation location;
- TTY-only prompting plus fail-closed `--no-input` behavior;
- preview/confirmation binding and stale-preview rejection;
- pending-envelope persistence before send and exact-ID recovery after timeout;
- stable exit-code translation for committed, rejected, unavailable, blocked,
  and malformed-response cases; and
- no database import, direct table access, hidden fallback, or duplicated
  inventory-rule implementation in CLI modules.

## Implementation status

The scaffold lives in `bin/dinkus-inventory.mjs`, `src/cli/` and `src/client/`
as dependency-free ESM so it runs without a build step. `src/cli/kernel.mjs` is
the shared DinkusKit CLI kernel (parsing, help, output modes, config precedence,
transport, exit codes); it is kept byte-identical with the Payments and Commerce
CLI kernels. Tests are in `tests/cli/` and run under `npm run test:node`.

| Command | State | Hosted API used |
| --- | --- | --- |
| `status` | Wired | `GET /v1/status` |
| `locations list`, `locations show` | Wired | `GET /v1/locations` |
| `skus list`, `skus show` | Wired | `GET /v1/skus` |
| `stock show`, `stock list` | Wired | `GET /v1/stock` (list reads each managed SKU); scoped reads verify `GET /v1/locations` and use `GET /v1/stock/opening/eligibility` if no balance is stored |
| `stock set-initial` | Wired | `POST /v1/stock/opening/preview`, `GET /v1/stock/opening/eligibility`, `POST /v1/stock/opening/confirm` |
| `stock adjust` | Wired | `POST /v1/stock/adjust/preview`, `GET /v1/stock`, `POST /v1/stock/adjust/confirm` |
| `receipts list` | Wired | `GET /v1/receipts` |
| `commands show`, `commands resolve` | Wired against the local pending store | `resolve` replays the frozen bytes to the original confirm route |
| `stock receive` | Planned | No receiving endpoint |
| `transfers ...` | Planned | `POST /v1/transfers` has no preview/confirm binding and there is no transfer read endpoint |
| `receipts show` | Planned | No receipt lookup endpoint |

Planned commands appear in help and exit `1` with `not_implemented` without
contacting the service.

Scaffold decisions that the locked contract leaves open:

- The hosted service derives the pool from the site's connection. Every command
  except `status` first reads `/v1/status`; a mutation's `--pool` must equal
  that bound pool or the CLI exits `4` before previewing.
- With `--confirm`, the CLI reads the current balance version (adjustment) or
  opening-balance eligibility (opening balance) to build `expectedVersions`. A
  version that moved since the preview is refused by the service (confirmation
  mismatch or `stale_version`), never retried as new.
- Requests send `Authorization: Bearer $DINKUS_INVENTORY_TOKEN` and
  `x-inventory-site: <site>`, which the service matches against the token.
  Every request sets `redirect: "manual"` inside `createHttp` (portable across
  Node.js and Cloudflare Workers) and rejects any `3xx` or `opaqueredirect`
  response without ever following redirects.
- **Pending envelope v2 & checksum boundary:** New pending records use
  `dinkuskit.inventory.cli-pending/v2` with a SHA-256 `digest` over the ordered
  tuple `[schema, commandId, command, endpoint, path, siteId, poolId, locationId, body]`.
  The `v2` digest detects corruption and accidental edits; it is not an
  authentication boundary. Credential protection is enforced by runtime
  `resolveConnection`, exact `endpoint`/`siteId` equality, static confirm path
  mapping (`stock.set-initial` -> `/v1/stock/opening/confirm`, `stock.adjust` ->
  `/v1/stock/adjust/confirm`), and `redirect: "manual"` with fail-closed `3xx` rejection.
- **Legacy `v1` continuity & shared-directory upgrades:** Existing
  `dinkuskit.inventory.cli-pending/v1` records remain readable after verifying
  their `body` SHA-256 digest and all structural, identity, routing, and
  connection checks, without mutating `v1` schema on replay. Upgrade CLI
  binaries together on hosts sharing `$XDG_STATE_HOME/dinkuskit/inventory/commands/`;
  older `v1` writers are treated by `v2` as potentially previously attempted
  (never eligible for uncontested noncommitted initial-attempt closure).
- **Cross-process locking & settlement:** Local read-check-write transitions are
  serialized per command with a crash-released OS advisory lock (`node:sqlite`
  `BEGIN EXCLUSIVE` on `<commandId>.lock`, backed by POSIX `fcntl` / Win32
  `LockFileEx`) with HTTP I/O strictly outside the lock and `0o600` `fsync`ed
  atomic renames. `replayStarted` is monotonic, and `committed` is absorbing.
  If a pending record mismatches the active profile, restore the trusted
  profile (`--profile`, `--endpoint`, `--site`, `DINKUS_INVENTORY_ENDPOINT`, or
  user config) rather than editing the record or creating a replacement
  mutation; on ambiguous outcomes, retry `commands resolve` and reconcile with
  `receipts list`.
- **Verified confirm status/code classification (`POST /v1/stock/opening/confirm`, `POST /v1/stock/adjust/confirm`):**

| HTTP status & payload | Service meaning | Initial uncontested `v2` send | Replay / contested / `v1` |
| --- | --- | --- | --- |
| `200` `{ outcome: "committed", commandId, receipt }` | Transaction + receipt committed | Close `committed`, exit `0` | Close `committed` (absorbing), exit `0`; `5` if contradicting prior noncommitted closure |
| `409` `{ outcome: "rejected", commandId, code }` | Authoritative business rejection | Close `rejected`, exit `1` | Close `rejected` unless already `committed`, exit `1` (or `0` if `committed`) |
| `409` `{ error: "confirmation_expired" \| "confirmation_already_used" }` | Confirmation expired or already bound (possibly to another command or overlapping attempt) | Keep `pending` (`outcome: "unknown"`), exit `4` | Return stored terminal if closed; else keep `pending` (`outcome: "unknown"`), exit `4` |
| `409` `{ error: "inventory_not_ready" }` | Site/account readiness check failed before command execution | Keep `pending` (`outcome: "unknown"`), exit `3` | Return stored terminal if closed; else keep `pending` (`outcome: "unknown"`), exit `3` |
| `409` `{ error: "confirmation_mismatch" \| "confirmation_not_found" }` | Confirmation missing/mismatched before binding | Close `blocked`, exit `4` | Keep `pending` (`outcome: "unknown"`), exit `4` |
| `403` `{ error: "unauthorized_context" }` | Token site/pool mismatch before pool execution | Close `blocked`, exit `4` | Keep `pending` (`outcome: "unknown"`), exit `4` |
| `401` `{ error: "unauthorized" }` | Bearer token rejected before pool execution | Close `refused`, exit `4` | Keep `pending` (`outcome: "unknown"`), exit `4` |
| `400` `{ error: "invalid_request" \| "confirmation_not_found" }` | Request/schema validation error before pool execution | Close `refused`, exit `1` | Keep `pending` (`outcome: "unknown"`), exit `1` |
| `3xx` redirect / timeout / `5xx` / malformed / unmatched `commandId` | Ambiguous transport or contract failure | Keep `pending` (`outcome: "unknown"`), exit `3` or `5` | Return stored terminal if closed; else keep `pending`, exit `3` or `5` |

- `commands show` reads only the local record. A service-side command lookup is
  not exposed by the hosted API yet.
