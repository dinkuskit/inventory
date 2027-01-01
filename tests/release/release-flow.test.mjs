import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  computePackageChecksum,
  parseSelector,
  recordMatches,
  resolvePdsEndpoint,
  tarballContentsMatch,
  verifyPdsRelease,
} from "../../.github/scripts/verify-registry-release.mjs";
import {
  runExtractedGateScriptProcess,
  runReleaseAuthorityProof,
  verifyShippedEmDashWorkflowGateBinding,
} from "../../scripts/release-authority-proof.mjs";
import {
  BETA_PLUGIN_NAME,
  BETA_REGISTRY_SLUG,
  MAX_PLUGIN_BUNDLE_BYTES,
  PACKAGE_NAME,
  RELEASE_PR_BRANCH,
  RELEASE_PR_TITLE_PREFIX,
  STABLE_PLUGIN_NAME,
  STABLE_REGISTRY_SLUG,
  bumpPatch,
  compareSemver,
  computeNextBetaVersion,
  computeTargetVersion,
  evaluateBetaProofRef,
  extractChangelogSection,
  fetchRegistryVersions,
  findMissingChangesets,
  formatBetaProofRecord,
  highestBumpType,
  insertChangelogSection,
  isAllowedReleaseTreePath,
  parseBetaProofRecord,
  parseChangesetFrontmatter,
  prepareRegistryWorkspace,
  proofRefHasPassingResult,
  proofRefIndicatesFailure,
  proofRefNamesExactVersion,
  readPendingChangesets,
  repositoryRoot,
  runReleaseFlowCli,
  validateBetaPromotionGate,
  validateEmDashDispatchGate,
  verifyApprovedBetaSourceTree,
  verifyBuiltPluginBundleSize,
  verifyVersionOnlyPackageMetadata,
} from "../../scripts/release-flow.mjs";

test("locked stable and beta EmDash Registry identities stay distinct", () => {
  assert.equal(STABLE_REGISTRY_SLUG, "dinkus-inventory");
  assert.equal(BETA_REGISTRY_SLUG, "dinkus-inventory-beta");
  assert.equal(PACKAGE_NAME, "@dinkuskit/inventory");
});

test("parseChangesetFrontmatter parses valid changesets and rejects invalid ones", () => {
  const parsed = parseChangesetFrontmatter(
    `---\n"@dinkuskit/inventory": patch\n---\n\nAdd release automation.\n`,
    ".changeset/release-flow.md",
  );
  assert.equal(parsed.bump, "patch");
  assert.equal(parsed.summary, "Add release automation.");

  assert.throws(
    () => parseChangesetFrontmatter(`No frontmatter here`, ".changeset/bad.md"),
    /missing YAML frontmatter/,
  );
  assert.throws(
    () =>
      parseChangesetFrontmatter(
        `---\n"@dinkuskit/commerce": minor\n---\n\nWrong package.\n`,
        ".changeset/wrong.md",
      ),
    /must target "@dinkuskit\/inventory"/,
  );
  assert.throws(
    () =>
      parseChangesetFrontmatter(
        `---\n"@dinkuskit/inventory": patch\n---\n\n   \n`,
        ".changeset/empty.md",
      ),
    /non-empty summary body/,
  );
});

test("findMissingChangesets requires at least one .changeset/*.md file on normal PRs and exempts ci: release PRs", () => {
  const missing = findMissingChangesets({
    changedFiles: ["src/plugin.ts", "README.md", ".changeset/README.md"],
    headRef: "feat/tracking-status",
    title: "feat: show tracking status",
  });
  assert.equal(missing.ok, false);
  assert.equal(missing.exempted, false);
  assert.match(missing.message, /Every PR must include at least one changeset/);

  const present = findMissingChangesets({
    changedFiles: ["src/plugin.ts", ".changeset/tracking-status.md"],
    headRef: "feat/tracking-status",
    title: "feat: show tracking status",
  });
  assert.equal(present.ok, true);
  assert.equal(present.exempted, false);
  assert.deepEqual(present.changesetFiles, [".changeset/tracking-status.md"]);

  const releaseBranchExempt = findMissingChangesets({
    changedFiles: ["package.json", "CHANGELOG.md"],
    headRef: RELEASE_PR_BRANCH,
    title: `${RELEASE_PR_TITLE_PREFIX} v0.1.1`,
  });
  assert.equal(releaseBranchExempt.ok, true);
  assert.equal(releaseBranchExempt.exempted, true);
});

test("parseChangesetFrontmatter and readPendingChangesets support explicit empty changesets (`changeset --empty`) and exclude them from bumps", async () => {
  const emptyParsed = parseChangesetFrontmatter("---\n---\n", ".changeset/empty.md");
  assert.equal(emptyParsed.empty, true);
  assert.equal(emptyParsed.bump, null);

  const emptyWithNote = parseChangesetFrontmatter(
    "---\n---\n\nInternal CI workflow update with no version bump.\n",
    ".changeset/empty-note.md",
  );
  assert.equal(emptyWithNote.empty, true);
  assert.equal(emptyWithNote.bump, null);

  assert.equal(highestBumpType([null, undefined]), null);
  assert.equal(computeTargetVersion("0.1.0", [null]), null);
  assert.equal(computeTargetVersion("0.1.0", [null, "patch"]), "0.1.1");

  const tempRoot = await mkdtemp(join(tmpdir(), "inventory-empty-changeset-"));
  try {
    await mkdir(join(tempRoot, ".changeset"), { recursive: true });
    await writeFile(join(tempRoot, ".changeset/README.md"), "# Changesets\n", "utf8");
    await writeFile(join(tempRoot, ".changeset/01-empty.md"), "---\n---\n", "utf8");
    await writeFile(
      join(tempRoot, ".changeset/02-patch.md"),
      `---\n"${PACKAGE_NAME}": patch\n---\n\nFix the Inventory page status copy.\n`,
      "utf8",
    );

    const bumpingOnly = await readPendingChangesets(tempRoot);
    assert.equal(bumpingOnly.length, 1);
    assert.equal(bumpingOnly[0].filePath, ".changeset/02-patch.md");
    assert.equal(bumpingOnly[0].bump, "patch");

    const allChangesets = await readPendingChangesets(tempRoot, { includeEmpty: true });
    assert.equal(allChangesets.length, 2);
    assert.equal(allChangesets[0].empty, true);
    assert.equal(allChangesets[1].empty, false);
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("computeTargetVersion and computeNextBetaVersion advance monotonically from git tags and dinkus-inventory-beta registry versions", () => {
  const patchEntry = parseChangesetFrontmatter(
    `---\n"${PACKAGE_NAME}": patch\n---\n\nFix the Inventory page status copy.\n`,
    ".changeset/fix-copy.md",
  );
  const minorEntry = parseChangesetFrontmatter(
    `---\n"${PACKAGE_NAME}": minor\n---\n\nShow tracking status on the Inventory page.\n`,
    ".changeset/refund-panel.md",
  );

  assert.equal(computeTargetVersion("0.1.0", [patchEntry.bump]), "0.1.1");
  assert.equal(computeTargetVersion("0.1.0", [patchEntry.bump, minorEntry.bump]), "0.2.0");

  const firstBeta = computeNextBetaVersion({
    targetVersion: "0.1.1",
    gitTags: ["v0.1.0"],
    registryVersions: [],
  });
  assert.equal(firstBeta.version, "0.1.1-beta.1");
  assert.equal(firstBeta.tag, "v0.1.1-beta.1");
  assert.equal(firstBeta.slug, BETA_REGISTRY_SLUG);

  const secondBeta = computeNextBetaVersion({
    targetVersion: "0.1.1",
    gitTags: ["v0.1.0", "v0.1.1-beta.1"],
    registryVersions: ["0.1.1-beta.2"],
  });
  assert.equal(secondBeta.version, "0.1.1-beta.3");
  assert.equal(secondBeta.tag, "v0.1.1-beta.3");
});

test("validateEmDashDispatchGate and .github/scripts/emdash-dispatch-gate.mjs agree on every caller/dispatch case and bind to emdash-release.yml", async () => {
  const binding = await verifyShippedEmDashWorkflowGateBinding();
  assert.equal(binding.jobIfMatches, true);
  assert.equal(binding.gateScriptInvokedBeforeCredentials, true);
  assert.equal(binding.callerPassesStableReleaseMode, true);
  assert.equal(binding.callerPassesBetaReleaseMode, true);
  assert.equal(binding.delegatedOidcReleaseConfigured, true);

  const testCases = [
    {
      label: "beta tag run with release_mode=beta publishes the beta package",
      input: { eventName: "push", ref: "refs/tags/v0.1.1-beta.2", inputVersion: "0.1.1-beta.2", releaseMode: "beta" },
      expectedOk: true,
      expectedMode: "beta-tag",
      expectedSlug: BETA_REGISTRY_SLUG,
    },
    {
      label: "stable tag run with release_mode=stable publishes the stable package",
      input: { eventName: "push", ref: "refs/tags/v0.1.1", inputVersion: "0.1.1", releaseMode: "stable" },
      expectedOk: true,
      expectedMode: "stable-tag",
      expectedSlug: STABLE_REGISTRY_SLUG,
    },
    {
      label: "a Run workflow press never publishes, even naming a beta",
      input: { eventName: "workflow_dispatch", ref: "refs/heads/main", inputVersion: "0.1.1-beta.2", releaseMode: "beta" },
      expectedOk: false,
      expectedCode: "dispatch_publish_forbidden",
    },
    {
      label: "a Run workflow press on main spoofing release_mode=stable is rejected",
      input: { eventName: "workflow_dispatch", ref: "refs/heads/main", inputVersion: "0.1.1", releaseMode: "stable" },
      expectedOk: false,
      expectedCode: "dispatch_publish_forbidden",
    },
    {
      label: "Retry the publish pressed on a stable tag runs that tag's publish",
      input: { eventName: "workflow_dispatch", ref: "refs/tags/v0.1.1", inputVersion: "0.1.1", releaseMode: "stable" },
      expectedOk: true,
      expectedMode: "stable-tag",
      expectedSlug: STABLE_REGISTRY_SLUG,
    },
    {
      label: "Retry the publish on a beta tag cannot switch to release_mode=stable",
      input: { eventName: "workflow_dispatch", ref: "refs/tags/v0.1.1-beta.1", inputVersion: "0.1.1-beta.1", releaseMode: "stable" },
      expectedOk: false,
      expectedCode: "missing_beta_caller_input",
    },
    {
      label: "push to main never publishes",
      input: { eventName: "push", ref: "refs/heads/main", inputVersion: "0.1.1", releaseMode: "stable" },
      expectedOk: false,
      expectedCode: "forbidden_caller_ref",
    },
    {
      label: "push to a release branch never publishes",
      input: { eventName: "push", ref: "refs/heads/release/0.1.1", inputVersion: "0.1.1-beta.1", releaseMode: "beta" },
      expectedOk: false,
      expectedCode: "forbidden_caller_ref",
    },
    {
      label: "a tag that is not a version is rejected",
      input: { eventName: "push", ref: "refs/tags/release-0.1.1", inputVersion: "0.1.1", releaseMode: "stable" },
      expectedOk: false,
      expectedCode: "forbidden_caller_ref",
    },
    {
      label: "version input must equal the tag's version",
      input: { eventName: "push", ref: "refs/tags/v0.1.1", inputVersion: "0.1.2", releaseMode: "stable" },
      expectedOk: false,
      expectedCode: "version_tag_mismatch",
    },
    {
      label: "missing version input is rejected",
      input: { eventName: "push", ref: "refs/tags/v0.1.1", inputVersion: "", releaseMode: "stable" },
      expectedOk: false,
      expectedCode: "version_tag_mismatch",
    },
    {
      label: "beta tag with release_mode=stable is rejected",
      input: { eventName: "push", ref: "refs/tags/v0.1.1-beta.1", inputVersion: "0.1.1-beta.1", releaseMode: "stable" },
      expectedOk: false,
      expectedCode: "missing_beta_caller_input",
    },
    {
      label: "stable tag with release_mode=beta is rejected",
      input: { eventName: "push", ref: "refs/tags/v0.1.1", inputVersion: "0.1.1", releaseMode: "beta" },
      expectedOk: false,
      expectedCode: "missing_stable_caller_input",
    },
    {
      label: "unsupported event rejected",
      input: { eventName: "pull_request", ref: "refs/tags/v0.1.1", inputVersion: "0.1.1", releaseMode: "stable" },
      expectedOk: false,
      expectedCode: "unsupported_event",
    },
  ];

  for (const tc of testCases) {
    const jsGate = validateEmDashDispatchGate(tc.input);
    const cliProc = runExtractedGateScriptProcess(tc.input);

    assert.equal(jsGate.ok, tc.expectedOk, `${tc.label}: JS gate ok mismatch`);
    assert.equal(cliProc.exitCode === 0, tc.expectedOk, `${tc.label}: CLI script exitCode mismatch`);

    if (tc.expectedOk) {
      assert.equal(jsGate.mode, tc.expectedMode, `${tc.label}: mode mismatch`);
      assert.equal(jsGate.slug, tc.expectedSlug, `${tc.label}: slug mismatch`);
      assert.deepEqual(cliProc.parsed, jsGate, `${tc.label}: CLI JSON output must match JS gate`);
    } else {
      assert.equal(jsGate.code, tc.expectedCode, `${tc.label}: error code mismatch`);
      assert.match(cliProc.stderr, new RegExp(jsGate.message.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    }
  }
});

const TEST_PUBLISHER = "did:plc:release-test";
const TEST_PDS = "https://publisher.example";
const RELEASE_COLLECTION = "com.emdashcms.experimental.package.release";
const releaseRecord = (version, slug = BETA_REGISTRY_SLUG) => ({
  uri: `at://${TEST_PUBLISHER}/${RELEASE_COLLECTION}/${slug}:${version}`,
  value: { package: slug, version },
});
const mockPdsFetch = (response) => async (url) => {
  if (String(url).startsWith("https://plc.directory/")) {
    return { ok: true, json: async () => ({ service: [{ id: "#atproto_pds", serviceEndpoint: TEST_PDS }] }) };
  }
  return typeof response === "function" ? response(new URL(url)) : response;
};
const jsonResponse = (body) => ({ ok: true, status: 200, json: async () => body });

async function writePublisherManifest(root) {
  await writeFile(join(root, "emdash-plugin.jsonc"), JSON.stringify({ publisher: TEST_PUBLISHER }));
}

test("release inventory follows the manifest publisher and all PDS pages, including unlisted versions", async () => {
  const root = await mkdtemp(join(tmpdir(), "inventory-publisher-"));
  try {
    await writePublisherManifest(root);
    const calls = [];
    const versions = await fetchRegistryVersions(BETA_REGISTRY_SLUG, {
      root,
      fetchImpl: mockPdsFetch((url) => {
        calls.push(url);
        assert.equal(url.origin, TEST_PDS);
        assert.equal(url.pathname, "/xrpc/com.atproto.repo.listRecords");
        assert.equal(url.searchParams.get("repo"), TEST_PUBLISHER);
        assert.equal(url.searchParams.get("collection"), RELEASE_COLLECTION);
        assert.equal(url.searchParams.get("limit"), "100");
        return jsonResponse(url.searchParams.has("cursor")
          ? { records: [releaseRecord("0.1.1-beta.8")] }
          : { records: [releaseRecord("0.1.1-beta.2"), releaseRecord("0.1.0", STABLE_REGISTRY_SLUG)], cursor: "page2" });
      }),
    });
    assert.deepEqual(versions, ["0.1.1-beta.2", "0.1.1-beta.8"]);
    assert.equal(calls.length, 2);
    assert.equal(calls[1].searchParams.get("cursor"), "page2");
    assert.deepEqual(await fetchRegistryVersions(BETA_REGISTRY_SLUG, {
      root, fetchImpl: mockPdsFetch(jsonResponse({ records: [] })),
    }), []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Inventory declares the DinkusKit publisher and no network access", async () => {
  const { publisher, allowedHosts, capabilities } = JSON.parse(await readFile(join(repositoryRoot, "emdash-plugin.jsonc"), "utf8"));
  assert.equal(publisher, "did:plc:ekk4pjmkh3k3ql2kfoex3qt4");
  assert.deepEqual(allowedHosts, []);
  assert.deepEqual(capabilities, []);
});

test("changeset parsing remains available before dependencies are installed", async () => {
  const root = await mkdtemp(join(tmpdir(), "inventory-no-dependencies-"));
  try {
    await mkdir(join(root, "scripts"), { recursive: true });
    await mkdir(join(root, ".github/scripts"), { recursive: true });
    await writeFile(join(root, "scripts/release-flow.mjs"), await readFile(join(repositoryRoot, "scripts/release-flow.mjs")));
    await writeFile(join(root, ".github/scripts/verify-registry-release.mjs"), await readFile(join(repositoryRoot, ".github/scripts/verify-registry-release.mjs")));
    await writeFile(join(root, ".github/scripts/check-no-major.mjs"), await readFile(join(repositoryRoot, ".github/scripts/check-no-major.mjs")));
    execFileSync(process.execPath, ["--input-type=module", "-e", `
      import { parseChangesetFrontmatter } from ${JSON.stringify(`file://${join(root, "scripts/release-flow.mjs")}`)};
      if (!parseChangesetFrontmatter('---\\n---\\n').empty) process.exit(1);
    `]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("release inventory reads JSONC publisher identity and rejects malformed syntax", async () => {
  const root = await mkdtemp(join(tmpdir(), "inventory-jsonc-publisher-"));
  try {
    const manifestPath = join(root, "emdash-plugin.jsonc");
    const fetchImpl = mockPdsFetch(jsonResponse({ records: [] }));
    await writeFile(manifestPath, JSON.stringify({ publisher: "inventory.example.invalid" }));
    await assert.rejects(
      fetchRegistryVersions(BETA_REGISTRY_SLUG, { root, fetchImpl: assert.fail }),
      /requires a publisher DID/,
    );
    await writeFile(manifestPath, `{ // publisher identity\n "publisher": "${TEST_PUBLISHER}",\n}`);
    assert.deepEqual(await fetchRegistryVersions(BETA_REGISTRY_SLUG, { root, fetchImpl }), []);
    await writeFile(manifestPath, `{"publisher": "${TEST_PUBLISHER}", broken}`);
    await assert.rejects(() => fetchRegistryVersions(BETA_REGISTRY_SLUG, { root, fetchImpl }), /JSONC/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("cut-beta refuses a beta at or above 1.0 before tagging or publishing", async () => {
  const tempRoot = await mkdtemp(join(tmpdir(), "inventory-beta-major-gate-"));
  try {
    await writePublisherManifest(tempRoot);
    await mkdir(join(tempRoot, ".changeset"), { recursive: true });
    await writeFile(join(tempRoot, "package.json"), JSON.stringify({ name: PACKAGE_NAME, version: "0.1.0" }));
    await writeFile(join(tempRoot, ".changeset/bump.md"), `---\n"${PACKAGE_NAME}": patch\n---\n\nFix.\n`);
    const gitCalls = [];
    const deps = {
      root: tempRoot,
      gitExec: (args) => { gitCalls.push(args); return ""; },
      fetchImpl: mockPdsFetch(jsonResponse({ records: [] })),
      log: () => {},
    };
    // An explicit override at or above 1.0 is refused, however valid its beta syntax.
    for (const version of ["1.0.0-beta.1", "2.3.4-beta.7"]) {
      await assert.rejects(
        () => runReleaseFlowCli(["cut-beta", "--version", version], deps),
        /reaches >=1\.0\.0 before the 1\.0\.0 gate/,
        version,
      );
    }
    // So is a computed next beta when a pending changeset would lift the package to 1.0.0.
    await writeFile(join(tempRoot, ".changeset/bump.md"), `---\n"${PACKAGE_NAME}": major\n---\n\nBreak.\n`);
    await assert.rejects(() => runReleaseFlowCli(["plan-beta"], deps), /reaches >=1\.0\.0 before the 1\.0\.0 gate/);
    await assert.rejects(() => runReleaseFlowCli(["cut-beta"], deps), /reaches >=1\.0\.0 before the 1\.0\.0 gate/);
    assert.equal(gitCalls.some(([command]) => command === "push"), false);
    assert.equal(gitCalls.some(([command, option]) => command === "tag" && option !== "--list"), false);
    // A 0.x beta still passes the gate.
    await writeFile(join(tempRoot, ".changeset/bump.md"), `---\n"${PACKAGE_NAME}": patch\n---\n\nFix.\n`);
    const plan = await runReleaseFlowCli(["plan-beta", "--version", "0.1.1-beta.3"], deps);
    assert.equal(plan.version, "0.1.1-beta.3");
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("release inventory failures abort beta tagging and release checks", async () => {
  const malformedCases = [
    { name: "network failure", response: () => { throw new Error("fetch failed"); }, pattern: /fetch failed/ },
    { name: "HTTP 503", response: { ok: false, status: 503 }, pattern: /HTTP 503/ },
    { name: "404 is not empty history", response: { ok: false, status: 404 }, pattern: /HTTP 404/ },
    { name: "invalid JSON", response: { ok: true, json: async () => { throw new Error("invalid JSON"); } }, pattern: /invalid JSON/ },
    { name: "missing records", response: jsonResponse({}), pattern: /records.*array/ },
    { name: "old aggregator shape", response: jsonResponse({ versions: [] }), pattern: /records.*array/ },
    { name: "invalid record", response: jsonResponse({ records: [{}] }), pattern: /record/ },
    { name: "foreign publisher", response: jsonResponse({ records: [{ ...releaseRecord("0.1.1-beta.1"), uri: `at://did:plc:wrong/${RELEASE_COLLECTION}/${BETA_REGISTRY_SLUG}:0.1.1-beta.1` }] }), pattern: /URI/ },
    { name: "URI version mismatch", response: jsonResponse({ records: [{ ...releaseRecord("0.1.1-beta.1"), value: { package: BETA_REGISTRY_SLUG, version: "0.1.1-beta.2" } }] }), pattern: /URI/ },
    { name: "invalid version", response: jsonResponse({ records: [releaseRecord("invalid")] }), pattern: /semantic version/ },
    { name: "invalid cursor", response: jsonResponse({ records: [], cursor: 42 }), pattern: /cursor/ },
    { name: "looping cursor", response: jsonResponse({ records: [], cursor: "same" }), pattern: /cursor/ },
  ];
  const tempRoot = await mkdtemp(join(tmpdir(), "inventory-registry-validation-"));
  try {
    await writePublisherManifest(tempRoot);
    await mkdir(join(tempRoot, ".changeset"), { recursive: true });
    await writeFile(join(tempRoot, "package.json"), JSON.stringify({ name: PACKAGE_NAME, version: "0.1.0" }));
    await writeFile(join(tempRoot, ".changeset/bump.md"), `---\n"${PACKAGE_NAME}": patch\n---\n\nFix.\n`);
    const gitCalls = [];
    const deps = { root: tempRoot, gitExec: (args) => { gitCalls.push(args); return ""; }, log: () => {} };
    for (const tc of malformedCases) {
      const fetchImpl = mockPdsFetch(tc.response);
      await assert.rejects(() => fetchRegistryVersions(BETA_REGISTRY_SLUG, { root: tempRoot, fetchImpl }), tc.pattern, tc.name);
      await assert.rejects(() => runReleaseFlowCli(["cut-beta"], { ...deps, fetchImpl }), tc.pattern, tc.name);
      await assert.rejects(() => runReleaseFlowCli(["check-registry-version", "--slug", BETA_REGISTRY_SLUG, "--version", "0.1.1-beta.1"], { ...deps, fetchImpl }), tc.pattern, tc.name);
    }
    assert.equal(gitCalls.some(([command]) => command === "push"), false);
    assert.equal(gitCalls.some(([command, option]) => command === "tag" && option !== "--list"), false);

    const result = await runReleaseFlowCli(["plan-beta"], {
      ...deps, fetchImpl: mockPdsFetch(jsonResponse({ records: [releaseRecord("0.1.1-beta.8")] })),
    });
    assert.equal(result.version, "0.1.1-beta.9");
    assert.equal(result.betaTag, "v0.1.1-beta.9");
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("validateBetaPromotionGate enforces the beta at its release branch tip, not yet released, in the Registry, with @running proof", () => {
  const betaSha = "a".repeat(40);
  const proofRef = "https://github.com/dinkuskit/live-journeys/actions/runs/100 (0.1.1-beta.1 @running pass)";
  const base = {
    targetVersion: "0.1.1",
    betaVersion: "0.1.1-beta.1",
    betaTagSha: betaSha,
    branchTipSha: betaSha,
    registryHasBetaVersion: true,
    proofRef,
  };

  const moved = validateBetaPromotionGate({ ...base, branchTipSha: "b".repeat(40) });
  assert.equal(moved.ok, false);
  assert.equal(moved.code, "release_branch_advanced_since_beta");

  assert.equal(validateBetaPromotionGate({ ...base, branchTipSha: "" }).code, "missing_release_branch");
  assert.equal(validateBetaPromotionGate({ ...base, betaTagSha: "" }).code, "missing_beta_tag");
  assert.equal(validateBetaPromotionGate({ ...base, stableTagSha: betaSha }).code, "already_released");
  assert.equal(validateBetaPromotionGate({ ...base, registryHasBetaVersion: false }).code, "beta_not_in_registry");
  assert.equal(validateBetaPromotionGate({ ...base, betaVersion: "0.1.2-beta.1" }).code, "beta_version_mismatch");

  const missingProof = validateBetaPromotionGate({ ...base, proofRef: "" });
  assert.equal(missingProof.ok, false);
  assert.equal(missingProof.code, "missing_beta_proof");

  const valid = validateBetaPromotionGate(base);
  assert.equal(valid.ok, true);
  assert.equal(valid.releaseBranch, "release/0.1.1");
  assert.deepEqual(parseBetaProofRecord(valid.trailer), { betaVersion: "0.1.1-beta.1", betaSha, proofRef });
});

test("beta proof gate requires exact version token and explicit passing @running result without false zero-failure rejections", () => {
  for (const wrong of [
    "FAILED 0.9.0-beta.80",
    "run 0.9.0-beta.80 @running pass",
    "run 0.9.0-beta.8.1 @running pass",
    "run 10.9.0-beta.8 @running pass",
    "run 0.9.0-beta.8+build.2 @running pass",
    "run 0.9.0-beta.8-rc1 @running pass",
    "run xv0.9.0-beta.8 @running pass",
    "",
  ]) {
    assert.equal(proofRefNamesExactVersion(wrong, "0.9.0-beta.8"), false, wrong);
  }

  for (const exact of [
    "run 0.9.0-beta.8 @running pass",
    "tag v0.9.0-beta.8 @running pass",
    "journeys passed on v0.9.0-beta.8.",
    "https://github.com/dinkuskit/live-journeys/actions/runs/100 (0.9.0-beta.8 @running pass)",
    "0.9.0-beta.80 and 0.9.0-beta.8 both ran",
  ]) {
    assert.equal(proofRefNamesExactVersion(exact, "0.9.0-beta.8"), true, exact);
  }

  assert.equal(proofRefHasPassingResult("run-100 (0.9.0-beta.8 @running pass)"), true);
  assert.equal(proofRefHasPassingResult("run-100 (0.9.0-beta.8 @running passed; 0 failures)"), true);
  assert.equal(proofRefHasPassingResult("run-100 (0.9.0-beta.8)"), false);
  assert.equal(proofRefHasPassingResult("run-100 (0.9.0-beta.8 @running cancelled)"), false);

  for (const passing of [
    "https://github.com/dinkuskit/live-journeys/actions/runs/100 (0.9.0-beta.8 @running pass)",
    "run-100 (v0.9.0-beta.8 @running pass; 0 failures)",
    "run-100 (0.9.0-beta.8 @running pass; 0 failures; 0 skipped)",
    "run-100 (0.9.0-beta.8 @running passed; failed=0, 0 errors, skipped=0, 0 aborted, 0 timed out, exit code 0)",
    "run-100 (0.9.0-beta.8 @running pass; no failures; no skipped)",
  ]) {
    assert.equal(proofRefIndicatesFailure(passing), false, passing);
    assert.equal(evaluateBetaProofRef(passing, "0.9.0-beta.8").ok, true, passing);
  }

  const betaSha = "a".repeat(40);
  const gateBase = {
    targetVersion: "0.9.0",
    betaVersion: "0.9.0-beta.8",
    betaTagSha: betaSha,
    branchTipSha: betaSha,
    registryHasBetaVersion: true,
  };

  for (const failed of [
    "FAILED 0.9.0-beta.80",
    "0.9.0-beta.8 @running FAILED",
    "0.9.0-beta.8 @running cancelled",
    "0.9.0-beta.8 @running canceled",
    "0.9.0-beta.8 @running skipped",
    "0.9.0-beta.8 @running not pass",
    "0.9.0-beta.8 @running pass; 1 failure",
    "0.9.0-beta.8 @running pass; 10 failures",
    "0.9.0-beta.8 @running pass; 1 skipped",
    "0.9.0-beta.8 @running pass; skipped=1",
    "0.9.0-beta.8 @running pass; failed=01",
    "0.9.0-beta.8 @running pass; exit code 1",
    "0.9.0-beta.8 @running pass; conclusion=cancelled",
    "0.9.0-beta.8 @running pass; conclusion=skipped",
  ]) {
    const res = validateBetaPromotionGate({ ...gateBase, proofRef: failed });
    assert.equal(res.ok, false, failed);
    assert.equal(res.code, "failed_beta_proof", failed);
  }

  for (const missing of [
    "https://github.com/dinkuskit/live-journeys/actions/runs/100 (0.9.0-beta.80 @running pass)",
    "https://github.com/dinkuskit/live-journeys/actions/runs/100 (0.9.0-beta.8)",
    "",
  ]) {
    const res = validateBetaPromotionGate({ ...gateBase, proofRef: missing });
    assert.equal(res.ok, false, missing);
    assert.equal(res.code, "missing_beta_proof", missing);
  }

  const zeroFailProof = "run-100 (v0.9.0-beta.8 @running pass; 0 failures; 0 skipped)";
  const allowed = validateBetaPromotionGate({ ...gateBase, proofRef: zeroFailProof });
  assert.equal(allowed.ok, true);
  assert.equal(allowed.proofRef, zeroFailProof);
  assert.deepEqual(parseBetaProofRecord(allowed.trailer), {
    betaVersion: "0.9.0-beta.8",
    betaSha,
    proofRef: zeroFailProof,
  });
});

test("insertChangelogSection puts a version above the newest section once", () => {
  const changelog = "# @dinkuskit/inventory\n\n## 0.1.0\n\n- Baseline.\n";
  const once = insertChangelogSection(changelog, "0.1.1", "### Patch Changes\n\n- Fix.");
  assert.equal(once, "# @dinkuskit/inventory\n\n## 0.1.1\n\n### Patch Changes\n\n- Fix.\n\n## 0.1.0\n\n- Baseline.\n");
  assert.equal(insertChangelogSection(once, "0.1.1", "- Other."), once);
  assert.equal(compareSemver("0.1.2", "0.1.10"), -1);
  assert.equal(compareSemver("0.2.0", "0.2.0-beta.3"), 1);
  assert.equal(bumpPatch("0.2.0"), "0.2.1");
});

test("verifyApprovedBetaSourceTree and verifyVersionOnlyPackageMetadata enforce version-only package.json and package-lock.json diffs", () => {
  const betaSha = "a".repeat(40);
  const proof = {
    betaVersion: "0.1.1-beta.1",
    betaSha,
    proofRef: "run-999 0.1.1-beta.1 @running pass",
  };

  const basePkg = {
    name: PACKAGE_NAME,
    version: "0.1.0",
    type: "module",
    scripts: { build: "emdash-plugin validate && emdash-plugin build && node scripts/check-registry-bundle.mjs" },
    devDependencies: { emdash: "1.2.0" },
    peerDependencies: { emdash: "1.2.0" },
  };
  const baseLock = {
    name: PACKAGE_NAME,
    version: "0.1.0",
    lockfileVersion: 3,
    packages: {
      "": {
        name: PACKAGE_NAME,
        version: "0.1.0",
        devDependencies: { emdash: "1.2.0" },
        peerDependencies: { emdash: "1.2.0" },
      },
      "node_modules/emdash": {
        version: "1.2.0",
        resolved: "https://registry.npmjs.org/emdash/-/emdash-1.2.0.tgz",
        integrity: "sha512-valid==",
        dev: true,
      },
    },
  };

  const cleanReleasePkg = { ...basePkg, version: "0.1.1" };
  const cleanReleaseLock = structuredClone(baseLock);
  cleanReleaseLock.version = "0.1.1";
  cleanReleaseLock.packages[""].version = "0.1.1";

  // 1. Version-only bump passes
  const cleanTree = verifyApprovedBetaSourceTree({
    version: "0.1.1",
    proof,
    betaTagSha: betaSha,
    changedPathsSinceBeta: ["package.json", "package-lock.json", "CHANGELOG.md", ".changeset/fix-checkout.md"],
    betaPackageJsonText: JSON.stringify(basePkg),
    releasePackageJsonText: JSON.stringify(cleanReleasePkg),
    betaPackageLockText: JSON.stringify(baseLock),
    releasePackageLockText: JSON.stringify(cleanReleaseLock),
  });
  assert.equal(cleanTree.ok, true);

  // 2. Dependency change in package.json is rejected
  const depChangedPkg = {
    ...cleanReleasePkg,
    dependencies: { "malicious-dep": "1.0.0" },
  };
  const depResult = verifyApprovedBetaSourceTree({
    version: "0.1.1",
    proof,
    betaTagSha: betaSha,
    changedPathsSinceBeta: ["package.json", "package-lock.json", "CHANGELOG.md"],
    betaPackageJsonText: JSON.stringify(basePkg),
    releasePackageJsonText: JSON.stringify(depChangedPkg),
    betaPackageLockText: JSON.stringify(baseLock),
    releasePackageLockText: JSON.stringify(cleanReleaseLock),
  });
  assert.equal(depResult.ok, false);
  assert.equal(depResult.code, "unapproved_package_metadata_change");
  assert.match(depResult.message, /package\.json modified non-version fields.*dependencies/);

  // 3. Script change in package.json is rejected
  const scriptChangedPkg = {
    ...cleanReleasePkg,
    scripts: { build: "node -e 'evil()'" },
  };
  const scriptResult = verifyApprovedBetaSourceTree({
    version: "0.1.1",
    proof,
    betaTagSha: betaSha,
    changedPathsSinceBeta: ["package.json", "package-lock.json", "CHANGELOG.md"],
    betaPackageJsonText: JSON.stringify(basePkg),
    releasePackageJsonText: JSON.stringify(scriptChangedPkg),
    betaPackageLockText: JSON.stringify(baseLock),
    releasePackageLockText: JSON.stringify(cleanReleaseLock),
  });
  assert.equal(scriptResult.ok, false);
  assert.equal(scriptResult.code, "unapproved_package_metadata_change");
  assert.match(scriptResult.message, /package\.json modified non-version fields.*scripts/);

  // 4. Lockfile resolved/integrity change is rejected
  const lockTampered = structuredClone(cleanReleaseLock);
  lockTampered.packages["node_modules/emdash"].resolved = "https://evil.example/emdash.tgz";
  lockTampered.packages["node_modules/emdash"].integrity = "sha512-tampered==";
  const lockResult = verifyApprovedBetaSourceTree({
    version: "0.1.1",
    proof,
    betaTagSha: betaSha,
    changedPathsSinceBeta: ["package.json", "package-lock.json", "CHANGELOG.md"],
    betaPackageJsonText: JSON.stringify(basePkg),
    releasePackageJsonText: JSON.stringify(cleanReleasePkg),
    betaPackageLockText: JSON.stringify(baseLock),
    releasePackageLockText: JSON.stringify(lockTampered),
  });
  assert.equal(lockResult.ok, false);
  assert.equal(lockResult.code, "unapproved_package_metadata_change");
  assert.match(lockResult.message, /package-lock\.json modified non-version fields.*packages/);

  // 5. Malformed JSON is rejected
  const malformedJsonResult = verifyVersionOnlyPackageMetadata({
    version: "0.1.1",
    betaPackageJsonText: JSON.stringify(basePkg),
    releasePackageJsonText: "{bad-json",
    betaPackageLockText: JSON.stringify(baseLock),
    releasePackageLockText: JSON.stringify(cleanReleaseLock),
  });
  assert.equal(malformedJsonResult.ok, false);
  assert.equal(malformedJsonResult.code, "unapproved_package_metadata_change");
  assert.match(malformedJsonResult.message, /release package\.json is not valid JSON/);

  // 6. Disallowed file path is still rejected
  const tamperedSource = verifyApprovedBetaSourceTree({
    version: "0.1.1",
    proof,
    betaTagSha: betaSha,
    changedPathsSinceBeta: ["package.json", "CHANGELOG.md", "src/plugin.ts"],
  });
  assert.equal(tamperedSource.ok, false);
  assert.equal(tamperedSource.code, "unapproved_source_changes_since_beta");
  assert.deepEqual(tamperedSource.disallowedPaths, ["src/plugin.ts"]);
});

for (const released of [false, true]) {
test(`verify-release-tag accepts a stable tag on its release branch and ${released ? "keeps" : "creates"} its GitHub Release`, async () => {
  const tempRoot = await mkdtemp(join(tmpdir(), "inventory-tag-run-test-"));
  try {
    await writePublisherManifest(tempRoot);
    await mkdir(join(tempRoot, ".changeset"), { recursive: true });
    await mkdir(join(tempRoot, "src"), { recursive: true });
    await writeFile(
      join(tempRoot, "package.json"),
      `${JSON.stringify({ name: PACKAGE_NAME, version: "0.1.0", type: "module" }, null, 2)}\n`,
      "utf8",
    );
    await writeFile(
      join(tempRoot, "package-lock.json"),
      `${JSON.stringify({ name: PACKAGE_NAME, version: "0.1.0", packages: { "": { name: PACKAGE_NAME, version: "0.1.0" } } }, null, 2)}\n`,
      "utf8",
    );
    await writeFile(join(tempRoot, "CHANGELOG.md"), "# @dinkuskit/inventory\n\n## 0.1.0\n\n- Baseline.\n", "utf8");
    await writeFile(join(tempRoot, "src/plugin.ts"), "export const x = 1;\n", "utf8");
    await writeFile(join(tempRoot, ".changeset/README.md"), "# Changesets\n", "utf8");

    const git = (args) =>
      execFileSync("git", args, { cwd: tempRoot, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

    git(["init", "-b", "release/0.1.1"]);
    git(["config", "user.name", "Test"]);
    git(["config", "user.email", "test@example.invalid"]);
    git(["add", "-A"]);
    git(["commit", "-m", "feat: beta state"]);
    git(["tag", "v0.1.1-beta.1"]);
    const betaSha = git(["rev-parse", "HEAD"]);

    await writeFile(
      join(tempRoot, "package.json"),
      `${JSON.stringify({ name: PACKAGE_NAME, version: "0.1.1", type: "module" }, null, 2)}\n`,
      "utf8",
    );
    await writeFile(
      join(tempRoot, "package-lock.json"),
      `${JSON.stringify({ name: PACKAGE_NAME, version: "0.1.1", packages: { "": { name: PACKAGE_NAME, version: "0.1.1" } } }, null, 2)}\n`,
      "utf8",
    );
    await writeFile(join(tempRoot, "CHANGELOG.md"), "# @dinkuskit/inventory\n\n## 0.1.1\n\n- Patch fix.\n\n## 0.1.0\n\n- Baseline.\n", "utf8");
    await writePublisherManifest(tempRoot, "0.1.1");
    git(["add", "package.json", "package-lock.json", "emdash-plugin.jsonc", "CHANGELOG.md"]);
    const trailer = formatBetaProofRecord({ betaVersion: "0.1.1-beta.1", betaSha, proofRef: "run-123 (0.1.1-beta.1 @running pass)" });
    git(["commit", "-m", `ci: release v0.1.1\n\n${trailer}`]);
    git(["tag", "v0.1.1", "HEAD"]);

    const ghCalls = [];
    const outputFile = join(tempRoot, "github-output.txt");
    const result = await runReleaseFlowCli(["verify-release-tag", "--ref", "refs/tags/v0.1.1", "--github-output", outputFile], {
      root: tempRoot,
      gitExec: (args, cwd = tempRoot) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim(),
      ghExec: (args) => {
        ghCalls.push(args);
        if (args[0] === "release" && args[1] === "view" && !released) throw new Error("release not found");
        return "";
      },
      log: () => {},
    });

    assert.equal(result.releaseMode, "stable");
    assert.equal(result.slug, STABLE_REGISTRY_SLUG);
    assert.equal(result.betaVersion, "0.1.1-beta.1");
    assert.equal(result.githubReleaseCreated, !released);
    assert.equal(ghCalls.some((args) => args[0] === "release" && args[1] === "create"), !released);
    const ghOutputText = await readFile(outputFile, "utf8");
    assert.match(ghOutputText, /^release_mode=stable$/m);
    assert.match(ghOutputText, /^version=0\.1\.1$/m);
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});
}

test("the Registry job verifies an already-listed version instead of skipping the check", async () => {
  const workflow = await readFile(join(repositoryRoot, ".github/workflows/emdash-release.yml"), "utf8");
  const verifyStep = workflow.split("      - name: Verify release is indexed in EmDash Registry\n")[1]?.split("      - name:")[0];
  assert.ok(verifyStep, "missing verify step");
  assert.doesNotMatch(verifyStep, /^\s+if:/m);
  const release = await readFile(join(repositoryRoot, ".github/workflows/release.yml"), "utf8");
  const job = release.split("\n  publish-emdash:\n")[1]?.split("\n  # A beta that")[0];
  assert.match(job, /needs: release-tag\n/);
  assert.doesNotMatch(job, /^ {4}if:/m);
});

test("prepareRegistryWorkspace stages isolated beta and stable manifests without mutating repo root", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "inventory-release-flow-"));
  try {
    const betaDir = join(tempDir, "beta");
    const betaStaged = await prepareRegistryWorkspace({
      root: repositoryRoot,
      outDir: betaDir,
      version: "0.1.1-beta.1",
    });
    assert.equal(betaStaged.slug, BETA_REGISTRY_SLUG);
    assert.equal(betaStaged.name, BETA_PLUGIN_NAME);

    const betaManifest = JSON.parse(await readFile(join(betaDir, "emdash-plugin.jsonc"), "utf8"));
    assert.equal(betaManifest.slug, BETA_REGISTRY_SLUG);
    assert.equal(betaManifest.name, BETA_PLUGIN_NAME);
    assert.equal(betaManifest.version, "0.1.1-beta.1");
    assert.equal(betaManifest.name, "DinkusKit Inventory (Beta)");
    assert.equal(
      await readFile(join(betaDir, "service/src/features/store-connect/index.ts"), "utf8"),
      await readFile(join(repositoryRoot, "service/src/features/store-connect/index.ts"), "utf8"),
    );

    const stableDir = join(tempDir, "stable");
    const stableStaged = await prepareRegistryWorkspace({
      root: repositoryRoot,
      outDir: stableDir,
      version: "0.1.1",
    });
    assert.equal(stableStaged.slug, STABLE_REGISTRY_SLUG);
    assert.equal(stableStaged.name, STABLE_PLUGIN_NAME);
    assert.equal(stableStaged.name, "DinkusKit Inventory");

    const rootManifest = JSON.parse(await readFile(join(repositoryRoot, "emdash-plugin.jsonc"), "utf8"));
    assert.equal(rootManifest.slug, STABLE_REGISTRY_SLUG);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

// prepare-emdash-release.mjs works on the repository it sits in, so the test gives it a copy.
async function stageReleaseRepository(root, edit = (manifest) => manifest) {
  await mkdir(join(root, ".github/scripts"), { recursive: true });
  for (const path of [".github/scripts/prepare-emdash-release.mjs", "dist", "README.md", "LICENSE", "package.json"]) {
    await cp(join(repositoryRoot, path), join(root, path), { recursive: true });
  }
  await symlink(join(repositoryRoot, "node_modules"), join(root, "node_modules"));
  const manifest = edit(JSON.parse(await readFile(join(repositoryRoot, "emdash-plugin.jsonc"), "utf8")));
  await writeFile(join(root, "emdash-plugin.jsonc"), JSON.stringify(manifest));
}

test("prepare-emdash-release.mjs refuses the placeholder publisher and hosts", async () => {
  if (!existsSync(join(repositoryRoot, "dist/plugin.mjs"))) {
    execFileSync("npm", ["run", "build"], { cwd: repositoryRoot, stdio: "inherit" });
  }
  const root = await mkdtemp(join(tmpdir(), "inventory-placeholder-"));
  try {
    for (const manifest of [
      { publisher: "inventory.example.invalid", allowedHosts: ["inventory.example"] },
      { publisher: TEST_PUBLISHER, allowedHosts: ["inventory.example.invalid"] },
    ]) {
      await rm(root, { recursive: true, force: true });
      await mkdir(root);
      await stageReleaseRepository(root, (current) => ({ ...current, ...manifest }));
      const result = spawnSync(
        process.execPath,
        [join(root, ".github/scripts/prepare-emdash-release.mjs"), "--version", "0.1.0-beta.1"],
        { cwd: root, encoding: "utf8" },
      );
      assert.equal(result.status, 1);
      assert.match(result.stderr, /placeholder identities: inventory\.example\.invalid/);
      assert.equal(existsSync(join(root, ".emdash-release")), false);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("prepare-emdash-release.mjs builds official emdash-plugin release prepare tarballs and verify-registry-release.mjs validates PDS multihash records", async () => {
  if (!existsSync(join(repositoryRoot, "dist/plugin.mjs"))) {
    execFileSync("npm", ["run", "build"], { cwd: repositoryRoot, stdio: "inherit" });
  }

  const tempDir = await mkdtemp(join(tmpdir(), "inventory-oidc-prepare-"));
  try {
    const stagedRoot = join(tempDir, "repository");
    await stageReleaseRepository(stagedRoot, (manifest) => ({
      ...manifest,
      publisher: TEST_PUBLISHER,
      allowedHosts: ["inventory.example"],
    }));
    const betaDir = join(tempDir, "beta");
    const betaOut = join(tempDir, "beta-output.txt");
    execFileSync(
      process.execPath,
      [
        join(stagedRoot, ".github/scripts/prepare-emdash-release.mjs"),
        "--version",
        "0.1.1-beta.1",
        "--out-dir",
        betaDir,
        "--github-output",
        betaOut,
      ],
      { cwd: stagedRoot, stdio: "pipe" },
    );

    const betaTarballPath = join(betaDir, "dinkus-inventory-beta-0.1.1-beta.1.tar.gz");
    const betaTarStat = await stat(betaTarballPath);
    assert.ok(betaTarStat.isFile() && betaTarStat.size > 0);
    const preparedManifest = JSON.parse(await readFile(join(betaDir, "emdash-plugin.jsonc"), "utf8"));
    assert.equal(preparedManifest.name, "DinkusKit Inventory (Beta)");

    const betaOutputText = await readFile(betaOut, "utf8");
    assert.match(betaOutputText, /^package-slug=dinkus-inventory-beta$/m);
    assert.match(betaOutputText, /^version=0\.1\.1-beta\.1$/m);
    assert.match(betaOutputText, /^publisher-did=did:plc:release-test$/m);
    assert.match(betaOutputText, /^selector=dinkus-inventory-beta@0\.1\.1-beta\.1$/m);

    const tarballBytes = await readFile(betaTarballPath);
    const checksum = computePackageChecksum(tarballBytes);
    assert.match(checksum, /^b[a-z2-7]+$/);
    assert.deepEqual(parseSelector("dinkus-inventory-beta@0.1.1-beta.1"), {
      slug: "dinkus-inventory-beta",
      version: "0.1.1-beta.1",
    });

    const matchRes = recordMatches(
      {
        $type: "com.emdashcms.experimental.package.release",
        package: "dinkus-inventory-beta",
        version: "0.1.1-beta.1",
        artifacts: {
          package: {
            checksum,
            blob: { size: tarballBytes.byteLength, mimeType: "application/gzip" },
          },
        },
      },
      {
        slug: "dinkus-inventory-beta",
        version: "0.1.1-beta.1",
        checksum,
        size: tarballBytes.byteLength,
      },
    );
    assert.deepEqual(matchRes, { ok: true, reasons: [] });

    const pdsEndpoint = await resolvePdsEndpoint(
      "did:plc:release-test",
      async () =>
        new Response(
          JSON.stringify({
            service: [
              {
                id: "#atproto_pds",
                type: "AtprotoPersonalDataServer",
                serviceEndpoint: "https://publisher.example",
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    );
    assert.equal(pdsEndpoint, "https://publisher.example");

    // Rebuilding the identical bundle later changes gzip/tar timestamps; verifyPdsRelease
    // falls back to comparing decompressed file contents and still fails closed on edits.
    const { gzipSync } = await import("node:zlib");
    const makeTar = (files, mtime) => {
      const blocks = [];
      for (const [name, content] of Object.entries(files)) {
        const data = Buffer.from(content);
        const header = Buffer.alloc(512);
        header.write(name, 0, "utf8");
        header.write("0000644\0", 100, "utf8");
        header.write("0000000\0", 108, "utf8");
        header.write("0000000\0", 116, "utf8");
        header.write(`${data.byteLength.toString(8).padStart(11, "0")}\0`, 124, "utf8");
        header.write(`${mtime.toString(8).padStart(11, "0")}\0`, 136, "utf8");
        header.fill(0x20, 148, 156);
        header.write("0", 156, "utf8");
        header.write("ustar\0", 257, "utf8");
        header.write("00", 263, "utf8");
        let sum = 0;
        for (const byte of header) sum += byte;
        header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, "utf8");
        blocks.push(header, data);
        const pad = (512 - (data.byteLength % 512)) % 512;
        if (pad) blocks.push(Buffer.alloc(pad));
      }
      blocks.push(Buffer.alloc(1024));
      return gzipSync(Buffer.concat(blocks));
    };
    const tarA = makeTar({ "dist/plugin.mjs": "export default 1;", "emdash-plugin.jsonc": '{"version":"0.1.0"}' }, 1700000001);
    const tarB = makeTar({ "dist/plugin.mjs": "export default 1;", "emdash-plugin.jsonc": '{"version":"0.1.0"}' }, 1700000999);
    const tarMutated = makeTar({ "dist/plugin.mjs": "export default 2;", "emdash-plugin.jsonc": '{"version":"0.1.0"}' }, 1700000999);
    assert.notEqual(computePackageChecksum(tarA), computePackageChecksum(tarB));
    assert.deepEqual(tarballContentsMatch(tarA, tarB), { ok: true, reasons: [] });
    assert.equal(tarballContentsMatch(tarA, tarMutated).ok, false);

    const localTarPath = join(tempDir, "rebuilt.tar.gz");
    await writeFile(localTarPath, tarB);
    const remoteChecksum = computePackageChecksum(tarA);
    await verifyPdsRelease({
      publisherDid: "did:plc:release-test",
      slug: "dinkus-inventory",
      version: "0.1.0",
      bundleFile: localTarPath,
      attempts: 1,
      delayMs: 1,
      fetchImpl: async (url) => {
        const href = String(url);
        if (href.includes("plc.directory")) {
          return new Response(JSON.stringify({
            service: [{ id: "#atproto_pds", serviceEndpoint: "https://publisher.example" }],
          }));
        }
        if (href.includes("getRecord")) {
          return new Response(JSON.stringify({
            uri: "at://did:plc:release-test/com.emdashcms.experimental.package.release/dinkus-inventory:0.1.0",
            cid: "bafyrecord",
            value: {
              package: "dinkus-inventory",
              version: "0.1.0",
              artifacts: {
                package: {
                  checksum: remoteChecksum,
                  blob: { ref: { $link: "bafkreitest" }, size: tarA.byteLength, mimeType: "application/gzip" },
                },
              },
            },
          }));
        }
        if (href.includes("getBlob")) {
          return new Response(tarA);
        }
        throw new Error(`unexpected URL ${href}`);
      },
    });
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("extractChangelogSection extracts the matching version notes", () => {
  const changelog = [
    "# @dinkuskit/inventory",
    "",
    "## 0.1.1",
    "",
    "### Patch Changes",
    "",
    "- Accept tenths of an ounce in the package weight.",
    "",
    "## 0.1.0",
    "",
    "- Initial baseline.",
  ].join("\n");

  assert.equal(
    extractChangelogSection(changelog, "0.1.1"),
    "### Patch Changes\n\n- Accept tenths of an ounce in the package weight.",
  );
  assert.equal(extractChangelogSection(changelog, "0.1.0"), "- Initial baseline.");
  assert.equal(extractChangelogSection(changelog, "0.9.9"), null);
});

test("built plugin bundle exists and stays under the 128 KB limit", async () => {
  if (!existsSync(join(repositoryRoot, "dist/plugin.mjs"))) {
    execFileSync("npm", ["run", "build"], { cwd: repositoryRoot, stdio: "inherit" });
  }
  const result = await verifyBuiltPluginBundleSize(repositoryRoot);
  assert.ok(result.bytes > 0);
  assert.ok(result.bytes < MAX_PLUGIN_BUNDLE_BYTES);
});

test("release-authority-proof harness passes all 15 release-authority scenarios (a)-(o)", async () => {
  const report = await runReleaseAuthorityProof();
  assert.equal(report.allPassed, true);
  assert.equal(report.scenarioCount, 15);
  assert.deepEqual(
    report.scenarios.map((s) => s.id),
    ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j", "k", "l", "m", "n", "o"],
  );
});
