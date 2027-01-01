# Standalone inventory MCP · #135

Decision `inventory-standalone-mcp-001`, dependent on
`inventory-alt2-standalone-and-do-001`. Verified source:
`ed1a16ee54748728038c5d6ec5b71116e7ae25bb`, including #125 and #137.

`bin/verify-inventory full` passed on Node 24.22.0 (534 test executions,
including repeated architecture and deployment checks). This includes all
three typechecks, package dry run, Worker dry runs and Registry bundle check.
`git diff --check origin/main...HEAD` passed. The extracted `backend.js` is
59,738 bytes, SHA-256 `395ce6433e0c3144e54638ddf58bb19c492f37d723dd771da1ee2133bf9d961d`.

- `tests/store-connect/plugin-site-identity.test.mjs`: EmDash 1.8.0 tool
  discovery, schema parsing and HTTP dispatch into the extracted workerd
  backend with disposable SQLite, 4,000 SKUs and three locations. Each read
  and proposal used four bridge calls. Apply used one with no key, eight
  for commit and five for replay, counting settings. Editor apply was HTTP
  403. No network calls. This is local dispatch, not deployed OAuth proof.
- `tests/store-connect/plugin-mcp.test.mjs`: deterministic tracker fixtures
  exercise fencing, CAS races, interrupted seals, independent signatures,
  exact quantities, restores and acceptance by the frozen handoff validator.
  No live Store Worker transition or production signer was exercised.

## Source review

Local self-review of the verified commit, not independent release approval.
Standards: no new public route, network grant, hosted client or React/Kumo
in the Registry backend. The portable admin and checkout code match the
merged baseline. Intent: snapshots skip repair, logical zero is distinguished
from a recorded count, and signed corrections share the tracker publication
and sealing path. Replays do not rebase; frozen and delegated datasets return
status only. No required fixes identified. Provisioning a separate human
signer, deployment and release remain outside this change.
