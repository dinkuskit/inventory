# Standalone Stock Tracker · EmDash 1.8.0

The Registry build has one private `plugins:manage` page at `/inventory`.
Its [five private MCP tools](../README.md#inventory-mcp-tools) use the same local tracker.
It neither contacts an account service nor reads legacy connection settings.
It doesn't migrate existing hosted stock. **Do not start a new writer for a
pool that already has one.** Checkout holds, multi-store pools, in-transit
transfers and pack conversions belong to the separate SQLite Durable Object
integration. Standalone has no costing or COGS layers.

## Everyday use

Choose **Start standalone inventory** for a separate new dataset, then name
up to three locations. Units are permanent. Stock starts at logical zero.
Counts replace the on-hand amount; receiving adds a positive amount; signed
adjustments require a nonzero delta. Use up to 18 integer and 9 fractional
digits. Negative resulting stock is refused. Preview the exact location,
before/after and note, then confirm within five minutes. Reload if the data
changed. After an interruption, check **Movement log** before issuing a new
change. An archived SKU retains its ID and history; first count it down to
zero at every location. The low-stock filter matches any location at or
below the threshold. Stock and history pages show up to 20 entries.

## Backup and recovery

[EmDash site export omits plugin storage](https://github.com/emdash-cms/emdash/issues/5444).
Use **Backup & handoff → Export JSON backup** regularly and before uninstall.
Copy **every** numbered JSON part in order. Keep them private: exports include
actor IDs, names and notes. Do not enter credentials or customer data. No KV,
settings or plugin configuration are included. If the inventory changes
between parts, restart the export.

On a clean installation at the **same configured site origin**, first verify
that the pool has never been handed off. Paste the parts in order using
**Validate and restore backup**. Intermediate rows are unpublished. The last
part verifies the catalog and replays the immutable movements against the
exported balances before publishing via create-only root CAS. A restored
dataset advances its epoch, invalidating old forms. A populated installation
only accepts its own unchanged snapshot: no backward rollback, cross-dataset
replace, force option or import over a delegation marker. A checksum detects
corruption, not malicious forgery. Use only a trusted backup.

## One-way handoff

1. Verify the Store Worker is ready to import. **Prepare handoff to Store
   Worker Inventory** is irreversible. It seals any pending movement, freezes
   the dataset and advances its epoch in the same root revision change.
2. Copy the frozen handoff parts. They can be exported again while frozen.
   Import all parts together through the [Store Worker RPC](checkout-compatibility.md).
   The Host must wire and authorize that integration separately.
3. Paste the trusted Host receipt to switch to read-only status. Confirm the
   timestamp, generation and workbench. No local balance is shown as live.

Each v1 part has `kind` (`backup` or `handoff`), `version: 1`, `storeId`
(host-configured origin), `datasetId`, `epoch`, `bundleId`, `snapshot`
(opaque root revision), `locations`, `skuCount`, `factCount`, `part`, `parts`,
`skus`, `facts`, `onHand` and `checksum`. Parts carry up to 11 consecutive
records across the ordered SKU list followed by facts in sequence order.
`onHand` has one row per location and one column per SKU **in that part**;
`null` means no recorded count. IDs are one-based. The checksum is lowercase
SHA-256 hex over UTF-8 `JSON.stringify` of the ordered data without `checksum`.
Never splice parts across snapshots. A handoff is not a restorable backup.

Example receipt (replace identities with those of the frozen bundle):

```json
{
  "storeId": "https://shop.example.org",
  "datasetId": "d8b08037-a37f-4775-90d7-dd900e674f5d",
  "bundleId": "fbc6c919-bc75-4821-bda7-f6669aaf2867",
  "epoch": 2,
  "delegatedAt": "2026-12-31T18:00:00.000Z",
  "generation": 1,
  "workbench": "/_emdash/admin/inventory/live"
}
```

The receipt can only remove local authority. Its path permits simple admin
segments, never a supplied origin, redirects, escapes, query or fragment.
After reinstall, either surviving marker blocks new standalone writes. If
all three records disappear, EmDash has no local evidence of prior delegation.
**Import the Host receipt**, not a pre-handoff backup. A fresh start is a
separate dataset, not a recovery mechanism. The plugin cannot verify remote
Host state or sign receipts offline.

## Storage and verification

Compact Layout B uses one permanent `roots/current` row. A 256 KiB UTF-8
JSON guard reserves 2 KiB for the authority transition. The 4,000 SKU target
is conditional on serialized size. A single `getMany` reads published SKU
versions. Publishing a staged version and changing a balance both require
the same dataset, epoch and opaque root revision. The balance CAS includes
the pending fact. Create-only sealing and a second CAS clear that descriptor;
a crash replays only the seal. An unsuccessful edit may leave an unreachable
version. No background cleanup or second writer is required.

EmDash does not transact across storage and KV. The frozen root is the write
barrier. The plugin mirrors its identity into `fences/current` and
`state:inventory-fence` **before** releasing a bundle. Reopening repairs a
missing mirror; mismatch or an unavailable store fails closed. No mutation
rebases a failed CAS. Numbered restore checkpoints use `imports`, not the live
root. Each operation is bounded to 24 bridge calls including KV.

`bin/verify-inventory full` exercises the extracted backend with the EmDash
1.8.0 dispatcher and workerd, synthetic administrator and disposable SQLite.
The old `service/spec/handoff` tests assert the retired HTTP client's SKU
and transfer behavior. Use **root** `npm run test:handoff` for those 14
compatibility tests: `vitest.hosted-client.config.ts` imports the unchanged
service configuration and resolves the historical client to the hash-pinned
`tests/hosted-client.ts` from `95d35ce6`. The old service-local command alone
still imports the current Registry entry, which no longer implements those
HTTP actions. Hosted compatibility is not proof of a live Host handoff.
