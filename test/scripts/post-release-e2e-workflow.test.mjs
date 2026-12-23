import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { parse } from "yaml";
import { incompleteJobs } from "../../scripts/published-release-summary.mjs";

const REPO_ROOT = new URL("../../", import.meta.url);
const source = (path) => readFileSync(new URL(path, REPO_ROOT), "utf8");
const workflow = parse(source(".github/workflows/post-release-e2e.yml"));
const STABLE_EVENT = "github.event_name == 'workflow_dispatch' || (github.event.release.prerelease == false && github.event.release.draft == false)";
// The scripts and workflows this verification adds or changes.
const VERIFIER_FILES = [
  ".github/scripts/published-release-smoke.sh", ".github/scripts/release-rehearsal-smoke.sh",
  ".github/workflows/post-release-e2e.yml", "scripts/lib/published-updater-observation.mjs",
  "scripts/lib/release-rehearsal-smoke.mjs", "scripts/published-release-summary.mjs",
  "scripts/published-release-updater.mjs", "scripts/smoke-packaged-app.mjs",
  "scripts/smoke-windows-nsis-installer.mjs", "scripts/verify-published-release.mjs",
];

test("routes only published release and explicit replay with read permissions and no publisher graph", () => {
  assert.deepEqual(workflow.on.release, { types: ["published"] });
  assert.deepEqual(Object.keys(workflow.on).sort(), ["release", "workflow_dispatch"]);
  assert.equal(workflow.on.workflow_dispatch.inputs.tag.required, true);
  assert.deepEqual(workflow.permissions, { contents: "read", actions: "read" });
  assert.deepEqual(Object.keys(workflow.jobs).sort(), ["final", "gate", "install", "inventory"]);
  const actions = new Set(["actions/checkout", "actions/setup-node", "actions/download-artifact", "actions/upload-artifact",
    "./.github/actions/setup-bun", "./.github/actions/windows-nsis-smoke"]);
  for (const job of Object.values(workflow.jobs)) {
    assert.equal(job.environment, undefined);
    assert.equal(job.permissions, undefined);
    assert.equal(job["continue-on-error"], undefined);
    for (const step of job.steps) {
      assert.doesNotMatch(JSON.stringify(step), /secrets\.|aws cli|gh release|gh issue|git push|--publish|workflow_run|run-id|github-token/iu);
      if (!step.uses) continue;
      const [action, ref] = step.uses.split("@");
      assert.ok(actions.has(action), action);
      if (!action.startsWith("./")) assert.match(ref, /^[0-9a-f]{40}$/u);
      if (action === "actions/checkout") assert.equal(step.with["persist-credentials"], false);
      if (action === "actions/download-artifact") assert.equal(step.with.name, "published-inventory");
    }
  }
});

test("pins native OS jobs and keeps both NSIS passes ahead of the ZIP launch", () => {
  const { install } = workflow.jobs;
  assert.deepEqual(install.strategy.matrix.include, [
    { os: "macos-15", target: "mac", arch: "arm64" },
    { os: "ubuntu-24.04", target: "linux", arch: "x64" },
    { os: "windows-2025", target: "win", arch: "x64" },
  ]);
  assert.equal(install.strategy["fail-fast"], false);
  const current = install.steps.findIndex((step) => step.uses === "./.github/actions/windows-nsis-smoke");
  const prior = install.steps.findIndex((step) => step.run?.includes("published-release-updater.mjs win"));
  const zip = install.steps.findIndex((step) => step.run?.includes("zip-smoke.log"));
  assert.ok(current >= 0 && current < prior && prior < zip);
  const adapter = source(".github/scripts/published-release-smoke.sh");
  assert.match(adapter, /sudo apt-get install .*deb\[0\]/u);
  assert.match(adapter, /release-rehearsal-smoke\.sh/u);
  assert.match(source(".github/scripts/release-rehearsal-smoke.sh"), /hdiutil attach -readonly/u);
});

test("installs both Windows packages from PowerShell so that Git Bash cannot change the owner of the installed files", () => {
  const { steps } = workflow.jobs.install;
  const action = parse(source(".github/actions/windows-nsis-smoke/action.yml"));
  const current = action.runs.steps.find((step) => step.run?.includes("smoke-windows-nsis-installer.mjs"));
  const observing = steps.filter((step) => /published-release-updater\.mjs|published-release-smoke\.sh prior/u.test(step.run ?? ""));
  assert.equal(observing.length, 2);
  const [unix, windows] = observing;
  assert.equal(unix.if, "matrix.target != 'win'");
  assert.equal(windows.if, "matrix.target == 'win'");
  assert.deepEqual([current.shell, windows.shell], ["pwsh", "pwsh"]);
  assert.match(windows.run, /^node scripts\/published-release-updater\.mjs win 2>&1 \|/u);
  assert.match(windows.run, /exit \$LASTEXITCODE\s*$/u);
  assert.doesNotMatch(windows.run, /bash/u);
  assert.doesNotMatch(source(".github/scripts/published-release-smoke.sh"), /prior\/win/u);
});

test("checks the owner and access rights of the installed files for the current and the prior Windows package", () => {
  const smoke = source("scripts/smoke-windows-nsis-installer.mjs");
  const pass = smoke.slice(smoke.indexOf("async function runInstallerPass("), smoke.indexOf("async function main("));
  assert.match(pass, /if \(hostedProfile\) \{\s*assertHostedGitPlacement\(state\.machineInstall\);\s*await assertHostedInstallAcl\(state\.machineInstall\);\s*\}/u);
  // Only the helper extraction and the installed helper list depend on the version of the package.
  const users = smoke.split(/^(?=(?:export )?(?:async )?function )/mu)
    .filter((body) => /(?<!function )packagePredatesNativeHelpers\(/u.test(body))
    .map((body) => /function (\w+)/u.exec(body)[1]);
  assert.deepEqual(users, ["assertHelperExtraction", "assertHostedGitPlacement"]);
});

test("keeps read credentials scoped to metadata steps and uploads diagnostics on failure", () => {
  for (const [name, job] of Object.entries(workflow.jobs)) {
    for (const step of job.steps) {
      if (step.env?.GH_TOKEN) {
        assert.notEqual(name, "install");
        assert.match(step.run, /verify-published-release\.mjs (identify|verify|final)|published-release-summary\.mjs/u);
      }
    }
  }
  for (const job of [workflow.jobs.inventory, workflow.jobs.install, workflow.jobs.final]) {
    assert.equal(job.steps.find((step) => step.uses?.startsWith("actions/upload-artifact@")).if, "always()");
  }
  assert.match(workflow.jobs.final.if, /always\(\)/u);
});

test("requires success from every job and fails missing, cancelled, skipped or red results", () => {
  const { gate } = workflow.jobs;
  assert.equal(gate.if, `\${{ always() && (${STABLE_EVENT}) }}`);
  assert.deepEqual(gate.needs, ["inventory", "install", "final"]);
  const results = Object.fromEntries(gate.needs.map((job) => [job, { result: "success" }]));
  assert.deepEqual(incompleteJobs(results), []);
  for (const job of gate.needs) {
    for (const result of ["cancelled", "skipped", "failure", undefined]) {
      assert.deepEqual(incompleteJobs({ ...results, [job]: result && { result } }), [job]);
    }
  }
});

test("skips prerelease and draft publication events while replay keeps the stable-tag check", () => {
  const { inventory, install, final, gate } = workflow.jobs;
  assert.equal(inventory.if, `\${{ ${STABLE_EVENT} }}`);
  assert.deepEqual([install.needs, install.if], ["inventory", undefined]);
  assert.match(final.if, /needs\.inventory\.result == 'success'/u);
  assert.match(gate.if, /^\$\{\{ always\(\) && \(/u);
  assert.match(source("scripts/verify-published-release.mjs"), /"Release is a prerelease"/u);
});

test("selects the prior macOS package contract only after checking the embedded version", () => {
  const updater = source("scripts/published-release-updater.mjs");
  assert.match(updater, /observeUnix\(target, file, identity\.prior,/u);
  const checked = updater.indexOf('await verifyRehearsalAppVersion(join(app, "Contents", "Resources", "app.asar"), version)');
  const verified = updater.indexOf('["scripts/verify-macos-package-arch.mjs", app, "--skip-code-sign", "--package-contract", version]');
  assert.ok(checked >= 0 && verified > checked);
});

test("observes the prior client through a feed-only tunnel without any trust store change", () => {
  for (const path of VERIFIER_FILES) {
    assert.doesNotMatch(source(path), /certutil|add-trusted-cert|addstore|\bsecurity |openssl|libnss3-tools/u, path);
  }
  const updater = source("scripts/published-release-updater.mjs");
  assert.match(updater, /startFeedTunnel\(\{ host: upstream\.hostname, port: 443 \}\)/u);
  assert.match(updater, /AVE_EXTRA_ELECTRON_FLAGS: `--proxy-server=\$\{tunnel\.url\} --disable-quic`/u);
  assert.doesNotMatch(updater, /proxy-bypass-list|node:https|createSecureContext/u);
});
