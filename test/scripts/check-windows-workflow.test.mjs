import assert from "node:assert/strict";
import childProcess, { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { fileURLToPath } from "node:url";
import { parse, stringify } from "yaml";
import { redactNsisLog } from "../../.github/scripts/stage-windows-nsis-evidence.mjs";
import { collectedVitestFiles } from "../../scripts/lib/vitest-collection.mjs";
import { planCiJobs, windowsNativeCaptureUiSelected } from "../../scripts/plan-ci-jobs.mjs";
import { platformChecksRequired } from "../../scripts/run-ci-suite.mjs";
import {
  checkHelperExecutionOrder, checkWindowsWorkflow, directCommandProblems, powerShellCommandProblems, windowsRegressionSuites, windowsRunSteps,
} from "../../.github/scripts/check-windows-workflow.mjs";
import { installerArguments } from "./probes/installer-workflow.mjs";
import { spawnWorkflow } from "./probes/workflow-process.mjs";

// GitHub expression text as it appears in workflow YAML.
const ghExpr = (expression) => `\${{ ${expression} }}`;

const workflow = readFileSync(new URL("../../.github/workflows/ci.yml", import.meta.url), "utf8");
const WINDOWS_VALIDATION_JOBS = {
  "windows-payload-packaging": { output: "windows_payload_packaging", selection: "WINDOWS_PACKAGING", result: "WINDOWS_PACKAGING_RESULT" },
  "windows-script-tests": { output: "windows_script_tests", selection: "WINDOWS_SCRIPTS", result: "WINDOWS_SCRIPTS_RESULT" },
  "windows-dev-boot": { output: "windows_dev_boot", selection: "WINDOWS_DEV_BOOT", result: "WINDOWS_DEV_BOOT_RESULT" },
};
const WINDOWS_VALIDATION_RESULTS = Object.fromEntries(
  Object.entries(WINDOWS_VALIDATION_JOBS).map(([id, spec]) => [id, spec.result]),
);
const BASE_AGGREGATE_JOBS = [
  "build", "compile", "packaged-smoke-linux", "background-ui", "vitest", "vitest-tiers", "windows-native-preparation", "windows-permission-tests", "windows-tier-tests",
  "windows-arm64-path-kind", "macos-permission-tests", "linux-confinement-tests", "linux-confinement-x64", "gate-core", "mxc-pins",
  "windows-nsis-smoke",
];
const shardJobs = names => names.map(name => ({ name, status: "completed", conclusion: "success" }));
const shardEvidence = jobs => JSON.stringify([{ total_count: jobs.length, jobs }]);
const SHARD_JOBS = shardJobs(["Vitest shard 1", "Windows tests (1)", "Windows tests (2)", "macOS permission path tests (1)"]);
const SHARD_JOB_EVIDENCE = shardEvidence(SHARD_JOBS);

function runAggregate(step, env) {
  const command = `gh() { printf "%s" "$SHARD_JOB_EVIDENCE"; }\n${step.run}`;
  const defaultBackground = env.DOCS_ONLY === "true" ? "false" : "true";
  const defaultPlatform = env.PLATFORM_CHECKS === "true" ? "true" : "false";
  const defaultPrep = env.PLATFORM_CHECKS === "true" || env.WINDOWS_TIER_TESTS === "true" ? "true" : "false";
  return spawnWorkflow("bash", ["-e", "-c", command], { encoding: "utf8", windowsHide: true, env: {
    ...process.env,
    COMPILE_RESULT: "success",
    PACKAGED_SMOKE_LINUX: "false",
    PACKAGED_SMOKE_LINUX_RESULT: "skipped",
    BACKGROUND_UI: defaultBackground,
    BACKGROUND_UI_RESULT: defaultBackground === "true" ? "success" : "skipped",
    WINDOWS_PACKAGING: defaultPrep,
    WINDOWS_SCRIPTS: defaultPrep,
    WINDOWS_DEV_BOOT: defaultPrep,
    WINDOWS_NSIS_SMOKE: "false:skipped",
    LINUX_X64: defaultPlatform,
    VITEST_SHARDS: "[1]", VITEST_SHARD_COUNT: "1", WINDOWS_SHARDS: "[1,2]", MACOS_SHARDS: "[1]", SHARD_JOB_EVIDENCE, ...env,
  } });
}

it("gives a draft pull request the short run only, and never a green final job", () => {
  const { jobs, on } = parse(workflow);
  assert.deepEqual(on.pull_request.types, ["opened", "synchronize", "reopened", "ready_for_review"]);
  // Every job but these waits for a plan output that a draft turns off.
  const short = ["build", "compile", "vitest", "vitest-tiers", "gate-core", "mxc-pins", "build-and-test"];
  for (const [name, job] of Object.entries(jobs)) {
    const outputs = [...String(job.if ?? "").matchAll(/needs\.build\.outputs\.(\w+)/gu)].map(match => match[1]);
    const off = outputs.length > 0 && outputs.every(output => String(jobs.build.outputs[output]).includes("github.event.pull_request.draft"));
    assert.equal(off, !short.includes(name), name);
  }
  const refuse = jobs["build-and-test"].steps.at(-1);
  assert.equal(refuse.if, "always() && github.event.pull_request.draft");
  const result = spawnWorkflow("bash", ["-e", "-c", refuse.run], { encoding: "utf8", windowsHide: true });
  assert.equal(result.status, 1);
  assert.match(result.stdout, /This is a draft/u);
});

it("requires the hosted NSIS result exactly when selected", () => {
  const { jobs } = parse(workflow);
  assert.equal(jobs.build.outputs.windows_nsis_smoke.trim(),
    "${{ github.event_name != 'pull_request' || " +
    "(!github.event.pull_request.draft && steps.docs-impact.outputs.docs_only != 'true' && steps.jobs.outputs.windows_nsis_smoke != 'false') }}");
  const job = jobs["windows-nsis-smoke"];
  const step = jobs["build-and-test"].steps[0];
  assert.equal(job.if, "needs.build.outputs.windows_nsis_smoke == 'true'");
  assert.equal(job["runs-on"], "windows-2025");
  const smokeStep = job.steps.find(entry => entry.uses === "./.github/actions/windows-nsis-smoke");
  assert.equal(smokeStep?.name, "Smoke-test the installer");
  const action = parse(readFileSync(new URL("../../.github/actions/windows-nsis-smoke/action.yml", import.meta.url), "utf8"));
  const smokeBudget = action.runs.steps[0].run.match(/--hosted-timeout-ms (\d+)/u);
  assert.ok(smokeBudget);
  assert.ok(smokeStep["timeout-minutes"] * 60_000 - Number(smokeBudget[1]) >= 120_000);
  const stepBudgets = job.steps.map(entry => entry["timeout-minutes"]);
  assert.ok(stepBudgets.every(minutes => Number.isInteger(minutes) && minutes > 0));
  assert.ok(stepBudgets.reduce((total, minutes) => total + minutes, 0) < job["timeout-minutes"]);
  assert.equal(job.steps.find(entry => entry.name === "Clean isolated NSIS app data")?.if, "always()");
  assert.equal(job.steps.find(entry => entry.name === "Stage redacted NSIS smoke evidence")?.if, "always()");
  assert.equal(job.steps.find(entry => entry.name === "Upload NSIS smoke evidence")?.if, "always()");
  for (const [smoke, status] of [
    ["true:success", 0], ["true:skipped", 1], ["true:failure", 1], ["true:cancelled", 1],
    ["false:skipped", 0], ["false:success", 1], [":skipped", 1], ["unknown:skipped", 1],
  ]) {
    const result = runAggregate(step, {
      GATE_CORE_RESULT: "success", MXC_PINS_RESULT: "success", BUILD_RESULT: "success",
      VITEST_RESULT: "skipped", DOCS_ONLY: "true", PLATFORM_CHECKS: "false",
      WINDOWS_ARM64_PATH_KIND: "false", WINDOWS_ARM64_PATH_KIND_RESULT: "skipped",
      VITEST_TIER_JOB: "false", VITEST_TIERS_RESULT: "skipped",
      WINDOWS_TIER_TESTS: "false", WINDOWS_TIER_RESULT: "skipped",
      ...Object.fromEntries(Object.values(WINDOWS_VALIDATION_RESULTS).map(variable => [variable, "skipped"])),
      WINDOWS_PREPARATION_RESULT: "skipped", WINDOWS_RESULT: "skipped", MACOS_RESULT: "skipped",
      LINUX_RESULT: "skipped", LINUX_X64_RESULT: "skipped",
      WINDOWS_NSIS_SMOKE: smoke,
    });
    assert.ifError(result.error);
    assert.equal(result.status, status, result.stdout + result.stderr);
  }
});

it("checks hosted extraction leaf rights and retains ancestor checks", { skip: process.platform !== "win32" }, (t) => {
  const root = mkdtempSync(join(tmpdir(), "ave-nsis-extraction-acl-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const leaf = join(root, "leaf");
  mkdirSync(leaf);
  const hosted = "O:BAG:BAD:P(A;OICI;0x130041;;;WD)(A;OICI;FA;;;BA)";
  const filteredLeaf = "O:INSTALLER_SIDG:BAD:P(A;OICIID;FA;;;SY)(A;OICIID;FA;;;BA)(A;OICIID;FA;;;INSTALLER_SID)";
  const command = `
    $ErrorActionPreference = 'Stop'
    $installingUserSid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    function Get-Acl([string]$LiteralPath) {
      $sddl = if ($LiteralPath -eq $env:AVE_ACL_FIXTURE_ROOT) {
        $env:AVE_ACL_FIXTURE_LEAF
      } elseif ($LiteralPath -eq (Split-Path -Parent $env:AVE_ACL_FIXTURE_ROOT)) {
        $env:AVE_ACL_FIXTURE_PARENT
      } else { 'O:SYG:SYD:P(A;;FA;;;SY)' }
      $acl = [Security.AccessControl.DirectorySecurity]::new()
      $acl.SetSecurityDescriptorSddlForm($sddl.Replace('INSTALLER_SID', $installingUserSid))
      return $acl
    }
    if ($env:AVE_ACL_FIXTURE_OMIT_SID -eq '1') {
      & $env:AVE_ACL_FIXTURE_SCRIPT -ExtractionDirectory $env:AVE_ACL_FIXTURE_ROOT
    } elseif ($env:AVE_ACL_FIXTURE_ROUTE) {
      & $env:AVE_ACL_FIXTURE_SCRIPT -ExtractionDirectory $env:AVE_ACL_FIXTURE_ROOT -ExpectedInstallingUserSid $env:AVE_ACL_FIXTURE_EXPECTED_SID.Replace('INSTALLER_SID', $installingUserSid) -ExpectedRoute $env:AVE_ACL_FIXTURE_ROUTE
    } else {
      & $env:AVE_ACL_FIXTURE_SCRIPT -ExtractionDirectory $env:AVE_ACL_FIXTURE_ROOT -ExpectedInstallingUserSid $env:AVE_ACL_FIXTURE_EXPECTED_SID.Replace('INSTALLER_SID', $installingUserSid)
    }
  `;
  const protectedParent = "O:BAG:BAD:P(A;;FA;;;BA)";
  const mutationDiagnostic = /mutation or replacement rights/u;
  const untrustedTrusteeDiagnostic = /leaf ACE to untrusted trustee/u;
  const foreignUserSid = "S-1-5-21-111-222-333-1001";
  // This test process runs non-elevated locally (filtered token) or elevated on hosted runners;
  // check the current token so the live -ExtractionDirectory matrix asserts the real token behavior.
  const tokenCheck = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
    ". $env:AVE_ACL_FIXTURE_SCRIPT -FunctionsOnly; (Get-CurrentTokenState).IsElevated"], {
    encoding: "utf8", windowsHide: true, env: {
      ...process.env,
      AVE_ACL_FIXTURE_SCRIPT: fileURLToPath(new URL("../../scripts/lib/assert-windows-nsis-install-acl.ps1", import.meta.url)),
    },
  });
  assert.equal(tokenCheck.status, 0, tokenCheck.stderr);
  const runningElevated = tokenCheck.stdout.trim().toLowerCase() === "true";
  const actualRoute = runningElevated ? "elevated" : "filtered";
  const oppositeRoute = runningElevated ? "filtered" : "elevated";
  const liveLeaf = runningElevated ? hosted : filteredLeaf;
  for (const [sddl, diagnostic, parent = protectedParent, expectedSid = "INSTALLER_SID", route = actualRoute] of [
    [liveLeaf, null],
    ...(runningElevated
      ? [
        [`${hosted}(A;;0x40000;;;OW)`, null],
        [hosted.replace("O:BA", "O:INSTALLER_SID"), /untrusted owner/u],
        [`${hosted}(A;;0x2;;;WD)`, mutationDiagnostic],
        [`${hosted}(A;;0x40000;;;BU)`, mutationDiagnostic],
        [`${hosted}(A;;0x2;;;INSTALLER_SID)`, mutationDiagnostic],
      ]
      : [
        [hosted, untrustedTrusteeDiagnostic],
        [`${filteredLeaf}(A;;FR;;;WD)`, untrustedTrusteeDiagnostic],
        [`${filteredLeaf}(A;;FR;;;BU)`, untrustedTrusteeDiagnostic],
        [`${filteredLeaf}(A;;FR;;;AU)`, untrustedTrusteeDiagnostic],
      ]),
    [liveLeaf, /NSIS extraction route token mismatch/u, protectedParent, "INSTALLER_SID", oppositeRoute],
    [liveLeaf, null, `${protectedParent}(A;OICI;FA;;;INSTALLER_SID)`],
    [liveLeaf, null, "O:INSTALLER_SIDG:BAD:P(A;OICI;FA;;;INSTALLER_SID)(A;;FA;;;BA)", "INSTALLER_SID"],
    [liveLeaf, /untrusted owner/u, `O:${foreignUserSid}G:BAD:P(A;;FA;;;BA)`, "INSTALLER_SID"],
    [liveLeaf, /untrusted owner/u, "O:BUG:BAD:P(A;;FA;;;BA)", "INSTALLER_SID"],
    [liveLeaf, /untrusted owner/u, "O:AUG:BAD:P(A;;FA;;;BA)", "INSTALLER_SID"],
    [liveLeaf, /untrusted owner/u, "O:WDG:BAD:P(A;;FA;;;BA)", "INSTALLER_SID"],
    [liveLeaf, /probing user SID mismatch/u, "O:INSTALLER_SIDG:BAD:P(A;;FA;;;BA)", foreignUserSid],
    [liveLeaf, /probing user SID mismatch/u, "O:INSTALLER_SIDG:BAD:P(A;;FA;;;BA)", ""],
    [liveLeaf, /ExpectedInstallingUserSid/u, "O:INSTALLER_SIDG:BAD:P(A;;FA;;;BA)", null],
    [liveLeaf, mutationDiagnostic, `${protectedParent}(A;;FA;;;${foreignUserSid})`],
    ...["WD", "BU", "AU"].flatMap(sid => ["0x40", "0x10000", "0x40000"].map(mask =>
      [liveLeaf, mutationDiagnostic, `${protectedParent}(A;;${mask};;;${sid})`],
    )),
  ]) {
    const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand",
      Buffer.from(command, "utf16le").toString("base64")], {
      encoding: "utf8", windowsHide: true, env: {
        ...process.env,
        AVE_ACL_FIXTURE_ROOT: leaf,
        AVE_ACL_FIXTURE_LEAF: sddl,
        AVE_ACL_FIXTURE_PARENT: parent,
        AVE_ACL_FIXTURE_EXPECTED_SID: expectedSid ?? "",
        AVE_ACL_FIXTURE_OMIT_SID: expectedSid === null ? "1" : "",
        AVE_ACL_FIXTURE_ROUTE: route ?? "",
        AVE_ACL_FIXTURE_SCRIPT: fileURLToPath(new URL("../../scripts/lib/assert-windows-nsis-install-acl.ps1", import.meta.url)),
      },
    });
    assert.ifError(result.error);
    assert.equal(result.status, diagnostic ? 1 : 0, `${sddl}\n${parent}\n${expectedSid}\n${route}\n${result.stdout}${result.stderr}`);
    if (diagnostic) assert.match(result.stderr, diagnostic);
  }
});

it("checks extraction descriptors through Assert-ExtractionEntryDescriptor without touching files", { skip: process.platform !== "win32" }, () => {
  const installingSid = "S-1-5-21-10-20-30-1001";
  const foreignSid = "S-1-5-21-111-222-333-1002";
  const capabilitySid = "S-1-15-3-65536-599108337-2355189375-1353122160-3480128286-3345335107-485756383-4087318168-230526575";
  const filteredLeafSddl = `O:${installingSid}G:BAD:P(A;OICIID;FA;;;SY)(A;OICIID;FA;;;BA)(A;OICIID;FA;;;${installingSid})`;
  const cases = [
    { name: "ancestor owned by foreign standard user", sddl: `O:${foreignSid}G:BAD:P(A;;FA;;;BA)`, isLeaf: false, tokenIsElevated: true, expectedSid: installingSid, expected: /untrusted owner/u },
    { name: "ancestor owned by BU", sddl: "O:BUG:BAD:P(A;;FA;;;BA)", isLeaf: false, tokenIsElevated: true, expectedSid: installingSid, expected: /untrusted owner/u },
    { name: "ancestor owned by AU", sddl: "O:AUG:BAD:P(A;;FA;;;BA)", isLeaf: false, tokenIsElevated: true, expectedSid: installingSid, expected: /untrusted owner/u },
    { name: "ancestor owned by Everyone (WD)", sddl: "O:WDG:BAD:P(A;;FA;;;BA)", isLeaf: false, tokenIsElevated: true, expectedSid: installingSid, expected: /untrusted owner/u },
    { name: "ancestor owned by installing user (elevated)", sddl: `O:${installingSid}G:BAD:P(A;;FA;;;${installingSid})(A;;FA;;;BA)`, isLeaf: false, tokenIsElevated: true, expectedSid: installingSid, expected: null },
    { name: "ancestor owned by installing user (filtered)", sddl: `O:${installingSid}G:BAD:P(A;;FA;;;${installingSid})(A;;FA;;;BA)`, isLeaf: false, tokenIsElevated: false, expectedSid: installingSid, expected: null },
    { name: "elevated token with user-owned leaf", sddl: filteredLeafSddl, isLeaf: true, tokenIsElevated: true, expectedSid: installingSid, expected: /untrusted owner/u },
    { name: "elevated token with BA-owned hosted leaf", sddl: "O:BAG:BAD:P(A;OICI;0x130041;;;WD)(A;OICI;FA;;;BA)", isLeaf: true, tokenIsElevated: true, expectedSid: installingSid, expected: null },
    { name: "elevated token with user write ACE on leaf", sddl: `O:BAG:BAD:P(A;OICI;0x130041;;;WD)(A;OICI;FA;;;BA)(A;;0x2;;;${installingSid})`, isLeaf: true, tokenIsElevated: true, expectedSid: installingSid, expected: /mutation or replacement rights/u },
    { name: "filtered route with SY/BA/user-only leaf", sddl: filteredLeafSddl, isLeaf: true, tokenIsElevated: false, expectedSid: installingSid, expectedRoute: "filtered", expected: null },
    { name: "filtered route with WD ACE on leaf", sddl: `${filteredLeafSddl}(A;OICI;0x130041;;;WD)`, isLeaf: true, tokenIsElevated: false, expectedSid: installingSid, expectedRoute: "filtered", expected: /leaf ACE to untrusted trustee S-1-1-0/u },
    { name: "filtered route with BU ACE on leaf", sddl: `${filteredLeafSddl}(A;;FR;;;BU)`, isLeaf: true, tokenIsElevated: false, expectedSid: installingSid, expectedRoute: "filtered", expected: /leaf ACE to untrusted trustee S-1-5-32-545/u },
    { name: "filtered route with AU ACE on leaf", sddl: `${filteredLeafSddl}(A;;FR;;;AU)`, isLeaf: true, tokenIsElevated: false, expectedSid: installingSid, expectedRoute: "filtered", expected: /leaf ACE to untrusted trustee S-1-5-11/u },
    { name: "filtered route with capability SID ACE on leaf", sddl: `${filteredLeafSddl}(A;;0x100020;;;${capabilitySid})`, isLeaf: true, tokenIsElevated: false, expectedSid: installingSid, expectedRoute: "filtered", expected: /leaf ACE to untrusted trustee S-1-15-3-/u },
    { name: "filtered route with foreign-user owner on leaf", sddl: `O:${foreignSid}G:BAD:P(A;;FA;;;SY)(A;;FA;;;BA)`, isLeaf: true, tokenIsElevated: false, expectedSid: installingSid, expectedRoute: "filtered", expected: /untrusted owner/u },
    { name: "filtered route with foreign-user ACE on leaf", sddl: `${filteredLeafSddl}(A;;FR;;;${foreignSid})`, isLeaf: true, tokenIsElevated: false, expectedSid: installingSid, expectedRoute: "filtered", expected: /leaf ACE to untrusted trustee S-1-5-21-111-222-333-1002/u },
    { name: "route switch filtered disagrees with elevated token", sddl: filteredLeafSddl, isLeaf: true, tokenIsElevated: true, expectedSid: installingSid, expectedRoute: "filtered", expected: /NSIS extraction route token mismatch: expected filtered, got elevated/u },
    { name: "route switch elevated disagrees with filtered token", sddl: filteredLeafSddl, isLeaf: true, tokenIsElevated: false, expectedSid: installingSid, expectedRoute: "elevated", expected: /NSIS extraction route token mismatch: expected elevated, got filtered/u },
    { name: "expected SID mismatch", sddl: `O:${installingSid}G:BAD:P(A;;FA;;;BA)`, isLeaf: false, tokenIsElevated: true, expectedSid: foreignSid, expected: /NSIS extraction probing user SID mismatch/u },
    { name: "empty expected SID", sddl: `O:${installingSid}G:BAD:P(A;;FA;;;BA)`, isLeaf: false, tokenIsElevated: true, expectedSid: "", expected: /NSIS extraction probing user SID mismatch/u },
    { name: "no expected SID supplied", sddl: `O:${installingSid}G:BAD:P(A;;FA;;;${installingSid})(A;;FA;;;BA)`, isLeaf: false, tokenIsElevated: false, expectedSid: null, expected: /NSIS extraction probing user SID mismatch/u },
  ];
  const command = `
    $ErrorActionPreference = 'Stop'
    . $env:AVE_ACL_FIXTURE_SCRIPT -FunctionsOnly
    $cases = $env:AVE_ACL_CASES | ConvertFrom-Json
    $results = foreach ($c in $cases) {
      $descriptor = [System.Security.AccessControl.RawSecurityDescriptor]::new($c.sddl)
      $err = $null
      try {
        $params = @{
          Path = 'C:\\synthetic\\entry'
          Descriptor = $descriptor
          IsLeaf = [bool]$c.isLeaf
          InstallingUserSid = '${installingSid}'
          TokenIsElevated = [bool]$c.tokenIsElevated
        }
        if ($null -ne $c.expectedSid) { $params.ExpectedInstallingUserSid = [string]$c.expectedSid }
        if ($c.expectedRoute) { $params.ExpectedRoute = [string]$c.expectedRoute }
        Assert-ExtractionEntryDescriptor @params
      } catch {
        $err = $_.Exception.Message
      }
      [pscustomobject]@{ name = $c.name; error = $err }
    }
    $results | ConvertTo-Json -Compress
  `;
  const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand",
    Buffer.from(command, "utf16le").toString("base64")], {
    encoding: "utf8", windowsHide: true, env: {
      ...process.env,
      AVE_ACL_FIXTURE_SCRIPT: fileURLToPath(new URL("../../scripts/lib/assert-windows-nsis-install-acl.ps1", import.meta.url)),
      AVE_ACL_CASES: JSON.stringify(cases.map(({ name, sddl, isLeaf, tokenIsElevated, expectedSid, expectedRoute = "" }) => ({
        name, sddl, isLeaf, tokenIsElevated, expectedSid, expectedRoute,
      }))),
    },
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const outcomes = JSON.parse(result.stdout.trim());
  for (let i = 0; i < cases.length; i += 1) {
    const { name, expected } = cases[i];
    const { error } = outcomes[i];
    if (expected === null) assert.equal(error, null, `${name}: unexpected error: ${error}`);
    else assert.match(error ?? "", expected, `${name}: expected ${expected}, got ${error}`);
  }
});

it("classifies NSIS extraction identity mismatch distinctly from ACL refusal and incomplete capture", () => {
  const smoke = readFileSync(new URL("../../scripts/smoke-windows-nsis-installer.mjs", import.meta.url), "utf8");
  const acl = readFileSync(new URL("../../scripts/lib/assert-windows-nsis-install-acl.ps1", import.meta.url), "utf8");
  const observer = smoke.slice(
    smoke.indexOf("function observeHostedHelperExtraction("),
    smoke.indexOf("function assertHostedGitPlacement("),
  );
  assert.ok(observer.includes('"-ExpectedInstallingUserSid", expectedInstallingUserSid'));
  assert.match(
    observer,
    /EXTRACTION_ROUTE_MISMATCH\.test\(String\(error\.message\)\)\) \{\s*throw new Error\(`NSIS \$\{label\} extraction route token mismatch: \$\{directory\}: \$\{error\.message\}`[\s\S]*EXTRACTION_IDENTITY_MISMATCH\.test\(String\(error\.message\)\)\) \{\s*throw new Error\(`NSIS \$\{label\} extraction installing-user identity mismatch: \$\{directory\}: \$\{error\.message\}`[\s\S]*EXTRACTION_ACL_REFUSAL\.test\(String\(error\.message\)\)\) \{\s*throw new Error\(`NSIS \$\{label\} extraction ACL refused: \$\{directory\}: \$\{error\.message\}`[\s\S]*capture incomplete[\s\S]*assertHelperExtraction\(label, observedHelpers\.has\(directory\)\)/u,
  );
  const routeLiteral = smoke.match(/const EXTRACTION_ROUTE_MISMATCH = (\/.*\/u);/)?.[1];
  const identityLiteral = smoke.match(/const EXTRACTION_IDENTITY_MISMATCH = (\/.*\/u);/)?.[1];
  const refusalLiteral = smoke.match(/const EXTRACTION_ACL_REFUSAL = (\/.*\/u);/)?.[1];
  assert.ok(routeLiteral);
  assert.ok(identityLiteral);
  assert.ok(refusalLiteral);
  const routePattern = new RegExp(routeLiteral.slice(1, -2), "u");
  const identityPattern = new RegExp(identityLiteral.slice(1, -2), "u");
  const refusalPattern = new RegExp(refusalLiteral.slice(1, -2), "u");
  let routeThrows = 0;
  let identityThrows = 0;
  let refusalThrows = 0;
  for (const [, text] of acl.matchAll(/throw ["']([^"']+)["']/gu)) {
    const isRoute = routePattern.test(text);
    const isIdentity = identityPattern.test(text);
    const isRefusal = refusalPattern.test(text);
    assert.equal([isRoute, isIdentity, isRefusal].filter(Boolean).length, 1, `throw must belong to exactly one outcome: ${text}`);
    if (isRoute) routeThrows += 1;
    else if (isIdentity) identityThrows += 1;
    else refusalThrows += 1;
  }
  assert.ok(routeThrows >= 2, "expected route mismatch throws");
  assert.ok(identityThrows >= 2, "expected SID mismatch throws");
  assert.ok(refusalThrows >= 9, "expected ACL refusal throws");
  assert.equal(routePattern.test("Cannot find path because it does not exist."), false);
  assert.equal(identityPattern.test("Cannot find path because it does not exist."), false);
  assert.equal(refusalPattern.test("Cannot find path because it does not exist."), false);
});

it("walks an NSIS ACL fixture under Windows PowerShell 5.1", { skip: process.platform !== "win32" }, (t) => {
  const root = mkdtempSync(join(tmpdir(), "ave-nsis-acl-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const files = [
    "Ave.exe", "Uninstall.exe", ".ave-nsis-per-machine-v1", "resources/app.asar",
    "resources/mxc/x64/wxc-exec.exe", "resources/native.dll", "resources/native.node",
  ];
  mkdirSync(join(root, "resources/mxc/x64"), { recursive: true });
  for (const file of files) writeFileSync(join(root, file), "");

  // Supply a known descriptor in memory so the fixture needs no ACL changes
  // and works under an ordinary account. File enumeration uses the real tree.
  const command = `
    $ErrorActionPreference = 'Stop'
    if ($PSVersionTable.PSVersion.Major -ne 5 -or $PSVersionTable.PSVersion.Minor -ne 1) {
      throw 'Expected Windows PowerShell 5.1'
    }
    function Get-Acl([string]$LiteralPath) {
      $acl = [System.Security.AccessControl.FileSecurity]::new()
      $acl.SetSecurityDescriptorSddlForm('O:SYG:SYD:P(A;;FA;;;SY)(A;;FA;;;BA)(A;;FR;;;BU)')
      return $acl
    }
    $params = @{
      InstallDirectory = $env:AVE_ACL_FIXTURE_ROOT
      Uninstaller = Join-Path $env:AVE_ACL_FIXTURE_ROOT 'Uninstall.exe'
      Architecture = 'x64'
    }
    try {
      & $env:AVE_ACL_FIXTURE_SCRIPT @params
    } catch {
      [Console]::Error.WriteLine($_.ScriptStackTrace)
      throw
    }
  `;
  const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand",
    Buffer.from(command, "utf16le").toString("base64")], {
    encoding: "utf8", windowsHide: true, env: {
      ...process.env,
      AVE_ACL_FIXTURE_ROOT: root,
      AVE_ACL_FIXTURE_SCRIPT: fileURLToPath(new URL("../../scripts/lib/assert-windows-nsis-install-acl.ps1", import.meta.url)),
    },
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const lines = result.stdout.trim().split(/\r?\n/u);
  assert.equal(lines.pop(), "[windows-installer-smoke] protected install ACLs verified");
  const visited = new Set(lines.map(line => JSON.parse(line).relativePath.replaceAll("\\", "/")));
  for (const path of [".", "resources", "resources/mxc", "resources/mxc/x64", ...files]) {
    assert.ok(visited.has(path), `Missing ACL check for ${path}`);
  }
});

it("redacts Windows runner paths and account names before staging logs", () => {
  const log = [
    String.raw`install: D:\a\_temp\ave-nsis-profile-secret\ave-home`,
    String.raw`{"path":"C:\\Users\\TestUser\\profile"}`,
    "workspace: /d/a/private/project",
    String.raw`share: \\host\profiles\testuser`,
    "forward share: //host/profiles/private",
    String.raw`mixed share: \/host/profiles\private`,
    String.raw`quoted drive: "C:/runner\private folder\app.exe"`,
    'quoted share: "//host/profiles/private folder/app.exe"',
    "runner: E:/agent/private\rnext: ready",
    "account: TESTUSER",
    "boot: ready (3 tools, 2 plugins, 1 mcp)",
  ].join("\n");
  assert.equal(redactNsisLog(log, ["TestUser"]), [
    "install: [path]",
    '{"path":"[path]',
    "workspace: [path]",
    "share: [path]",
    "forward share: [path]",
    "mixed share: [path]",
    'quoted drive: "[path]',
    'quoted share: "[path]',
    "runner: [path]",
    "next: ready",
    "account: [account]",
    "boot: ready (3 tools, 2 plugins, 1 mcp)",
  ].join("\n"));
});

it("verifies the aggregate shard count with only built-in and local modules", (t) => {
  const step = parse(workflow).jobs["build-and-test"].steps.find((entry) => entry.name === "Verify the planned shard count");
  assert.ok(step);
  const [command, script, ...args] = step.run.split(" ");
  assert.equal(command, "node");
  const entry = fileURLToPath(new URL(`../../${script}`, import.meta.url));
  const importGuard = `
    import { isBuiltin, registerHooks } from "node:module";
    registerHooks({ resolve(specifier, context, nextResolve) {
      if (!isBuiltin(specifier) && !/^(file:|\\.\\.?\\/)/u.test(specifier)) {
        throw new Error("Non-local module in shard verifier: " + specifier);
      }
      return nextResolve(specifier, context);
    } });`;
  const dir = mkdtempSync(join(tmpdir(), "ave-ci-shard-count-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const plan = join(dir, "ci-plan.json");
  writeFileSync(plan, JSON.stringify({ mode: "full", reason: "sample plan", tests: [] }));

  for (const [overrides, expectedError] of [
    [{}, null],
    [{ PLATFORM_CHECKS: "false", VITEST_SHARD_COUNT: "4" }, null],
    [{ GITHUB_EVENT_NAME: "schedule", VITEST_SHARD_COUNT: "1" }, null],
    [{ AVE_CI_PLAN_FILE: "" }, /requires AVE_CI_PLAN_FILE/u],
    [{ AVE_CI_PLAN_FILE: join(dir, "missing.json") }, /ENOENT/u],
    [{ PLATFORM_CHECKS: "" }, /native platform selection was not resolved/u],
    [{ PLATFORM_CHECKS: "unknown" }, /native platform selection was not resolved/u],
    [{ VITEST_SHARD_COUNT: "2" }, /expected 4 Vitest shard\(s\)/u],
  ]) {
    const result = spawnWorkflow(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(importGuard)}`, entry, ...args], {
      cwd: dir,
      encoding: "utf8",
      env: {
        ...process.env,
        NODE_OPTIONS: "",
        NODE_PATH: "",
        GITHUB_EVENT_NAME: "pull_request",
        AVE_CI_PLAN_FILE: plan,
        PLATFORM_CHECKS: "true",
        VITEST_SHARD_COUNT: "4",
        ...overrides,
      },
    });
    assert.ifError(result.error);
    assert.equal(result.status, expectedError ? 1 : 0, result.stderr);
    if (expectedError) assert.match(result.stderr, expectedError);
  }
});

it("runs Linux packaged smoke alongside tests and requires the planned result", () => {
  const { jobs, on } = parse(workflow);
  const job = jobs["packaged-smoke-linux"];
  const step = jobs["build-and-test"].steps[0];
  assert.equal(job["runs-on"], "ubuntu-24.04");
  assert.equal(job.needs, "build");
  assert.equal(job.if, "needs.build.outputs.packaged_smoke_linux == 'true'");
  assert.ok(!jobs.vitest.needs.includes("packaged-smoke-linux"));
  assert.ok(on.pull_request && on.push.branches.includes("main") && on.schedule.length > 0);
  assert.match(jobs.build.outputs.packaged_smoke_linux, /github\.event_name == 'pull_request' && !github\.event\.pull_request\.draft && steps\.docs-impact\.outputs\.docs_only != 'true' && steps\.jobs\.outputs\.packaged_smoke_linux != 'false'/u);
  assert.match(jobs.build.outputs.packaged_smoke_linux, /github\.event_name == 'push' && github\.ref == 'refs\/heads\/main'\) \|\| github\.event_name == 'schedule'/u);
  assert.equal(step.env.PACKAGED_SMOKE_LINUX, ghExpr("needs.build.outputs.packaged_smoke_linux"));
  assert.equal(step.env.PACKAGED_SMOKE_LINUX_RESULT, ghExpr("needs.packaged-smoke-linux.result"));
  for (const [docs, selected, result, status] of [
    ["false", "true", "success", 0], ["true", "true", "success", 0],
    ["true", "false", "skipped", 0], ["false", "false", "skipped", 0],
    ["false", "true", "skipped", 1], ["false", "true", "failure", 1], ["false", "true", "cancelled", 1],
    ["false", "false", "failure", 1], ["false", "false", "cancelled", 1], ["false", "", "skipped", 1],
  ]) {
    const run = runAggregate(step, {
      GATE_CORE_RESULT: "success", MXC_PINS_RESULT: "success", BUILD_RESULT: "success",
      DOCS_ONLY: docs, VITEST_RESULT: docs === "true" ? "skipped" : "success", PLATFORM_CHECKS: "false",
      WINDOWS_PREPARATION_RESULT: "skipped", WINDOWS_RESULT: "skipped", MACOS_RESULT: "skipped", LINUX_RESULT: "skipped", LINUX_X64_RESULT: "skipped",
      WINDOWS_ARM64_PATH_KIND: "false", WINDOWS_ARM64_PATH_KIND_RESULT: "skipped",
      VITEST_TIER_JOB: "false", VITEST_TIERS_RESULT: "skipped", WINDOWS_TIER_TESTS: "false", WINDOWS_TIER_RESULT: "skipped",
      ...Object.fromEntries(Object.values(WINDOWS_VALIDATION_RESULTS).map(key => [key, "skipped"])),
      PACKAGED_SMOKE_LINUX: selected, PACKAGED_SMOKE_LINUX_RESULT: result,
    });
    assert.ifError(run.error);
    assert.equal(run.status, status, JSON.stringify({ docs, selected, result, output: run.stdout + run.stderr }));
    if (status) assert.match(run.stdout, /Linux packaged smoke selection=/u);
  }
});

it("preserves manual Linux signing and keeps tags and CI unsigned", () => {
  const actionPath = "./.github/actions/package-linux";
  const release = parse(readFileSync(new URL("../../.github/workflows/build-installers.yml", import.meta.url), "utf8"));
  const action = parse(readFileSync(new URL("../../.github/actions/package-linux/action.yml", import.meta.url), "utf8"));
  const releaseStep = release.jobs.installers.steps.find(step => step.uses === actionPath);
  const ciStep = parse(workflow).jobs["packaged-smoke-linux"].steps.find(step => step.uses === actionPath);
  const build = action.runs.steps.find(step => step.name === "Build Linux installers");
  assert.equal(releaseStep.with["skip-code-sign"], ghExpr("inputs.skip_code_sign"));
  assert.equal(releaseStep.with.arch, ghExpr("matrix.arch"));
  assert.equal(release.on.workflow_dispatch.inputs.skip_code_sign.default, "true");
  assert.equal(ciStep.with?.["skip-code-sign"], undefined);
  assert.equal(action.inputs["skip-code-sign"].default, "true");
  assert.equal(build.env.SKIP_CODE_SIGN, ghExpr("inputs.skip-code-sign"));

  for (const [event, input, skipSigning] of [
    ["workflow_dispatch", "false", false],
    ["workflow_dispatch", "true", true],
    ["push", "", true],
    ["pull_request", action.inputs["skip-code-sign"].default, true],
  ]) {
    const args = installerArguments(build.run, {
      GITHUB_EVENT_NAME: event, SKIP_CODE_SIGN: input,
      INSTALLER_TARGET: "linux", INSTALLER_ARCH: action.inputs.arch.default,
    });
    assert.deepEqual(args, [
      "scripts/build-installers.mjs", "--linux", "--skip-native-rebuild", "--arch", "x64", "--publish", "never",
      ...(skipSigning ? ["--skip-code-sign"] : []),
    ], `${event} with skip-code-sign=${input}`);
  }
});

it("keeps every aggregate dependency and adds the three Windows validations", () => {
  const { jobs } = parse(workflow);
  const aggregate = jobs["build-and-test"];
  assert.deepEqual([...aggregate.needs].sort(), [...BASE_AGGREGATE_JOBS, ...Object.keys(WINDOWS_VALIDATION_RESULTS)].sort());
  assert.equal(aggregate.steps[0].env.BACKGROUND_UI_RESULT, `\${{ needs.background-ui.result }}`);

  for (const [id, { output, selection, result }] of Object.entries(WINDOWS_VALIDATION_JOBS)) {
    const job = jobs[id];
    assert.equal(job["runs-on"], "windows-2025");
    assert.deepEqual(job.needs, ["build", "windows-native-preparation"]);
    assert.equal(job.if, `needs.build.outputs.${output} == 'true' && needs.windows-native-preparation.result == 'success'`);
    assert.equal(aggregate.steps[0].env[selection], `\${{ needs.build.outputs.${output} }}`);
    assert.equal(aggregate.steps[0].env[result], `\${{ needs.${id}.result }}`);
  }
  for (const id of ["windows-permission-tests", "windows-tier-tests"]) {
    assert.deepEqual(jobs[id].needs, ["build", "windows-native-preparation"]);
  }
});

it("requires every extracted Windows validation whenever preparation is selected", () => {
  const step = parse(workflow).jobs["build-and-test"].steps[0];
  for (const [platform, tiers, expected] of [[true, false, "success"], [false, true, "success"], [false, false, "skipped"]]) {
    const values = Object.values(WINDOWS_VALIDATION_RESULTS);
    for (const variable of values) {
      for (const result of ["success", "skipped", "failure", "cancelled", ""]) {
        const run = runAggregate(step, {
          GATE_CORE_RESULT: "success", MXC_PINS_RESULT: "success", BUILD_RESULT: "success",
          VITEST_RESULT: "success", DOCS_ONLY: "false", PLATFORM_CHECKS: String(platform),
          WINDOWS_PREPARATION_RESULT: expected,
          WINDOWS_RESULT: platform ? "success" : "skipped", MACOS_RESULT: platform ? "success" : "skipped",
          LINUX_RESULT: platform ? "success" : "skipped", LINUX_X64_RESULT: platform ? "success" : "skipped", WINDOWS_ARM64_PATH_KIND: "false", WINDOWS_ARM64_PATH_KIND_RESULT: "skipped",
          VITEST_TIER_JOB: "false", VITEST_TIERS_RESULT: "skipped", WINDOWS_TIER_TESTS: String(tiers),
          WINDOWS_TIER_RESULT: tiers ? "success" : "skipped",
          ...Object.fromEntries(values.map(key => [key, expected])), [variable]: result,
        });
        assert.ifError(run.error);
        assert.equal(run.status, result === expected ? 0 : 1, `${variable}=${result} with platform=${platform}, tiers=${tiers}`);
      }
    }
  }
});

it("runs the workflow guard before any Windows test commands", () => {
  for (const job of ["windows-native-preparation", "windows-permission-tests"]) {
    const steps = parse(workflow).jobs[job].steps;
    const guard = steps.findIndex(step => step.name === "Validate Windows workflow commands");
    const firstTest = steps.findIndex(step => /(?:\bbun run test|\bnode scripts\/test-|\s--test\s|run-windows-test-list)/u.test(step.run ?? ""));
    assert.ok(firstTest >= 0);
    assert.ok(guard >= 0 && guard < firstTest);
    assert.equal(steps[guard].if, steps[firstTest].if);
    assert.equal(steps[guard]["continue-on-error"], undefined);
    assert.equal(steps[guard].run, "node .github/scripts/check-windows-workflow.mjs");
  }
});

it("keeps the Windows direct test commands together and off bare path lines", () => {
  assert.deepEqual(directCommandProblems(windowsRunSteps(workflow)), []);
});

it("rejects the historically broken permission scalar as parsed YAML", () => {
  const historic = parse(readFileSync(new URL("../fixtures/windows-permission-command.yml", import.meta.url), "utf8"));
  const brokenWorkflow = stringify({ jobs: { "windows-permission-tests": { "runs-on": "windows-latest", steps: historic } } });
  const [step] = windowsRunSteps(brokenWorkflow);
  assert.equal(step.run, historic[0].run);
  const [command, containment, bare, ...rest] = directCommandProblems([step]);
  assert.deepEqual([command, bare, rest], [
    "windows-permission-tests: Run Windows permission regressions: expected one complete direct test command",
    "windows-permission-tests: Run Windows permission regressions: bare test path src/__tests__/packaging-discipline-source.test.ts",
    [],
  ]);
  assert.ok(containment.startsWith("windows-permission-tests: Run Windows permission regressions: test command runs outside the job containment launcher: bun run test -- "), containment);
});

it("rejects job-root test commands that run outside the containment launcher", () => {
  const commands = [
    "bun run test:scripts",
    "bun run test:vitest -- src/example.test.ts",
    "bun run scripts/run-windows-test-list.mjs",
    "node scripts/test-windows-job.mjs",
    "node --import ./scripts/lib/document-consumer-guard.mjs --test test/scripts/example.test.mjs",
  ];
  const steps = commands.flatMap(run => windowsRunSteps(stringify({ jobs: { "windows-permission-tests": {
    "runs-on": "windows-2025",
    steps: [{ name: "example", run }, { name: "contained", run: `node .github/scripts/run-in-job.mjs ${run}` }],
  } } })));
  assert.deepEqual(directCommandProblems(steps), commands.map(run =>
    `windows-permission-tests: example: test command runs outside the job containment launcher: ${run}`));
});

it("fails when a required PowerShell parser cannot launch", () => {
  assert.throws(() => checkWindowsWorkflow(workflow, shell => {
    throw new Error(`Missing parser: ${shell}`);
  }), /Missing parser: pwsh/);
});

for (const [name, result, expected] of [
  ["output overflow", { error: Object.assign(new Error("overflow"), { code: "ENOBUFS" }) }, /pwsh parser output exceeded the 1048576-byte buffer limit/],
  ["timeout", { error: Object.assign(new Error("timeout"), { code: "ETIMEDOUT", spawnargs: ["large script"] }), stdout: "part" }, error => {
    assert.equal(error.message, "Cannot launch required pwsh parser");
    assert.equal(error.cause.code, "ETIMEDOUT");
    assert.match(error.cause.message, /1 steps across 1 groups/);
    assert.equal(error.cause.stdoutBytes, 4);
    assert.equal(error.cause.stderrBytes, 0);
    assert.equal(error.cause.spawnargs, undefined);
    return true;
  }],
  ["truncated JSON", { status: 0, stdout: '{"steps":[' }, SyntaxError],
  ["missing records", { status: 0, stdout: '{"steps":[],"resolutions":[]}' }, /Incomplete pwsh parser result/],
]) {
  it(`rejects parser ${name}`, t => {
    const launch = t.mock.method(childProcess, "spawnSync", () => result);
    syncBuiltinESMExports();
    try {
      const steps = [{ name: "example", shell: "pwsh", run: "Write-Output 'example'" }];
      assert.throws(() => powerShellCommandProblems(steps), expected);
      assert.equal(launch.mock.calls[0].arguments[2].timeout, 15_000);
    } finally {
      launch.mock.restore();
      syncBuiltinESMExports();
    }
  });
}

for (const systemRootName of ["SystemRoot", "SYSTEMROOT"]) {
  it(`launches the system parser with literal command lookup and an edition-specific environment (${systemRootName})`, t => {
    const originalEnv = process.env;
    const launch = t.mock.method(childProcess, "spawnSync", () => ({
      status: 0, stdout: JSON.stringify({ resolutions: [{ cmdlets: [], aliases: [] }], steps: [{ errors: [], functions: [], commands: [] }] }),
    }));
    syncBuiltinESMExports();
    const env = Object.fromEntries(Object.entries(originalEnv).filter(([key]) => !/^systemroot$/i.test(key)));
    process.env = { ...env, [systemRootName]: "D:\\Windows", PSModulePath: "D:\\example" };
    const steps = [{ name: "example", shell: "powershell", run: "Write-Output 'example'" }];
    try {
      assert.deepEqual(powerShellCommandProblems(steps), []);
      assert.equal(launch.mock.callCount(), 1);
      const [executable, args, options] = launch.mock.calls[0].arguments;
      const script = Buffer.from(args[args.indexOf("-EncodedCommand") + 1], "base64").toString("utf16le");
      assert.doesNotMatch(script, /\bGet-Command\b(?![^\r\n)]*\s-Name\b)/iu);
      assert.equal(executable, "D:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
      assert.equal(options.env[systemRootName], process.env[systemRootName]);
      assert.equal(Object.keys(options.env).some(key => /^psmodulepath$/i.test(key)), false);

      process.env[systemRootName] = "Windows";
      assert.throws(() => powerShellCommandProblems(steps), /absolute system directory/);
      assert.equal(launch.mock.callCount(), 1);
    } finally {
      process.env = originalEnv;
      launch.mock.restore();
      syncBuiltinESMExports();
    }
  });
}

it("keeps every Windows run scalar within the workflow limit", () => {
  const oversized = windowsRunSteps(workflow).filter(({ run }) => run.length > 21_000)
    .map(({ name, run }) => [name, run.length]);
  assert.deepEqual(oversized, []);
});

it("routes every collected suite through one bounded shard step", () => {
  const { steps } = parse(workflow).jobs["windows-permission-tests"];
  const regressions = steps.filter(entry => /^Run Windows .*regressions$/u.test(entry.name ?? ""));
  assert.deepEqual(regressions.map(step => step.name), ["Run Windows regressions"]);
  const [step] = regressions;
  assert.equal(step.run, "node .github/scripts/run-in-job.mjs bun run scripts/run-windows-test-list.mjs");
  assert.equal(step.env.AVE_WINDOWS_TEST_PLAN, `\${{ runner.temp }}/windows-ci/windows-plan.json`);
  assert.equal(step.env.UV_PYTHON_CACHE_DIR, `\${{ runner.temp }}/python-archives`);
  const root = fileURLToPath(new URL("../..", import.meta.url));
  const suites = windowsRegressionSuites(workflow, root);
  assert.deepEqual(suites, collectedVitestFiles(root));
});

for (const [name, change] of [
  ["a committed list argument", (_steps, get) => { get("Run Windows regressions").run += " config/windows-native-tests.txt"; }],
  ["a second regression step", (steps, get) => {
    const step = get("Run Windows regressions");
    steps.splice(steps.indexOf(step), 0, { ...step, name: "Run Windows native import regressions" });
  }],
  ["a renamed regression step", (_steps, get) => { get("Run Windows regressions").name = "Run Windows permission regressions"; }],
]) {
  it(`rejects ${name} in place of the all-suites shard step`, () => {
    const changed = changedWorkflow(change, "windows-permission-tests");
    assert.throws(() => checkWindowsWorkflow(changed, parsedLines), /must run every collected suite through one Run Windows regressions step/);
  });
}

it("uses the configured edition, its aliases, and the enclosing function scopes", () => {
  const steps = [
    { name: "core", shell: "pwsh", run: "example" },
    { name: "desktop", shell: "powershell", run: "bob" },
  ];
  const calls = [];
  const command = (name, line, scopes) => ({ name, head: name, line, scopes });
  const problems = powerShellCommandProblems(steps, (edition, sources) => {
    calls.push([edition, sources]);
    return edition === "pwsh" ? {
      resolutions: [{ cmdlets: [], aliases: ["alice"] }],
      steps: [{
        errors: [],
        functions: [{ name: "shared", scope: 0 }, { name: "example", scope: 10 }],
        commands: [
          command("alice", 1, [0]), command("shared", 2, [10, 0]), command("example", 3, [10, 0]),
          command("example", 4, [15, 0]), command("example", 5, [0]), command("bob", 6, [0]),
        ],
      }],
    } : {
      resolutions: [{ cmdlets: [], aliases: ["bob"] }],
      steps: [{ errors: [], functions: [], commands: [command("alice", 1, [0]), command("bob", 2, [0])] }],
    };
  });
  assert.deepEqual(calls, [["pwsh", ["example"]], ["powershell", ["bob"]]]);
  assert.deepEqual(problems, [
    "core: line 4: unrecognized command example",
    "core: line 5: unrecognized command example",
    "core: line 6: unrecognized command bob",
    "desktop: line 1: unrecognized command alice",
  ]);
});

async function containedManifest(steps) {
  const { containedSteps } = await import("../../.github/scripts/check-windows-workflow.mjs");
  return containedSteps(stringify({ jobs: { "windows-permission-tests": { "runs-on": "windows-2025", steps } } }));
}
const CONDITION = "steps.docs-impact.outputs.docs_only != 'true'";

it("derives independent receipts for preparation, validation and shard jobs", async () => {
  const { containedSteps } = await import("../../.github/scripts/check-windows-workflow.mjs");
  const expected = {
    "windows-native-preparation": [
      "verify-native-background-process-ownership-1",
      "verify-windows-folder-classification-1",
      "compare-windows-owner-claim-implementations-1",
    ],
    "windows-payload-packaging": ["verify-both-windows-native-payload-packages-1", "verify-both-windows-native-payload-packages-2"],
    "windows-script-tests": ["run-script-tests-1"],
    "windows-dev-boot": [
      "build-windows-development-desktop-1",
      "build-windows-core-tests-1",
      "test-windows-core-modules-1",
      "verify-windows-core-queries-1",
      "compare-shared-windows-core-decisions-1",
      "verify-windows-core-session-recovery-1",
      "smoke-test-windows-development-boot-1",
    ],
    "windows-permission-tests": ["run-windows-regressions-1"],
    "windows-tier-tests": ["run-windows-regressions-1"],
  };
  for (const [job, ids] of Object.entries(expected)) {
    const manifest = containedSteps(workflow, job);
    assert.deepEqual(manifest.map(({ id }) => id), ids);
    if (job === "windows-dev-boot") {
      const probe = "node --import tsx scripts/check-core-stdio.ts build-evidence/windows-core/x64/x86_64-pc-windows-msvc/release/ave-core.exe";
      assert.deepEqual(manifest.filter(({ invocation }) => invocation.startsWith(probe)).map(({ invocation }) => invocation),
        [probe, `${probe} --windows-sharing`, `${probe} --windows-recovery`]);
    }
    const lines = windowsRunSteps(workflow).filter(({ jobId }) => jobId === job)
      .flatMap(({ lines }) => lines).filter(line => line.includes("run-in-job.mjs"))
      .map(line => line.trim().replace("node .github/scripts/run-in-job.mjs ", ""));
    assert.deepEqual(manifest.map(({ invocation }) => invocation), lines);
    for (const { id, receipt } of manifest) assert.equal(receipt, `${id}.receipt`);
  }
});

it("opts into the owner claim differential only in its hosted preparation step", () => {
  const { jobs } = parse(workflow);
  const optedIn = Object.entries(jobs).flatMap(([job, config]) =>
    (config.steps ?? []).filter(step => step.env?.AVE_CI_OWNER_CLAIM_DIFFERENTIAL === "1")
      .map(step => ({ job, runner: config["runs-on"], run: step.run })));
  assert.equal(optedIn.length, 1);
  assert.equal(optedIn[0].job, "windows-native-preparation");
  assert.equal(optedIn[0].runner, "windows-2025");
  assert.match(optedIn[0].run, /^node \.github\/scripts\/run-in-job\.mjs powershell\.exe .* -File scripts\/test-windows-owner-claim-differential\.ps1 /u);
  assert.match(optedIn[0].run, / -HostedRunner$/u);
});

for (const [name, steps, expected] of [
  ["a repeated invocation", [
    { name: "alice", if: CONDITION, run: "node .github/scripts/run-in-job.mjs node example.mjs" },
    { name: "bob", if: CONDITION, run: "node .github/scripts/run-in-job.mjs node example.mjs" },
  ], /duplicate contained invocation: node example\.mjs/],
  ["a quoted argument", [{ name: "alice", if: CONDITION, run: "node .github/scripts/run-in-job.mjs node -e \"example\"" }],
    /plain single-spaced arguments/],
  ["a doubled space", [{ name: "alice", if: CONDITION, run: "node .github/scripts/run-in-job.mjs node  example.mjs" }],
    /plain single-spaced arguments/],
  ["a step without the regression condition", [{ name: "alice", run: "node .github/scripts/run-in-job.mjs node example.mjs" }],
    /a contained step needs if:/],
  ["no contained step", [{ name: "alice", if: CONDITION, run: "node example.mjs" }], /no contained test steps/],
]) {
  it(`rejects a contained-step manifest with ${name}`, async () => {
    await assert.rejects(containedManifest(steps), expected);
  });
}

function changedWorkflow(change, job = "windows-native-preparation") {
  const parsed = parse(workflow);
  const { steps } = parsed.jobs[job];
  change(steps, name => steps.find(entry => entry.name === name));
  return stringify(parsed);
}

// The workflow's own parser is Windows PowerShell; other hosts check the same rules on injected parser output.
const realParser = { skip: process.platform !== "win32" && "needs the Windows PowerShell parser" };
const WRAPPER = "node .github/scripts/run-in-job.mjs";

function parsedCommand(source, line, { text = source, redirected = false, operator = "Unknown", plain = true, scopes = [0] } = {}) {
  const elements = source.match(/'[^']*'|\S+/gu).map(word => ({ text: word, plain: plain && !word.startsWith("'") }));
  return { name: elements[0].text.replace(/^'(.*)'$/u, "$1"), head: elements[0].text, line, scopes, text, redirected, operator, elements };
}

const KEYWORD_RE = /^(?:if|elseif|else|foreach|for|while|switch|try|catch|finally|throw|exit|return)\b/iu;
// Reports what the parser reports for this workflow's simple lines: statements split at braces, one command per
// pipeline element, and none for keywords, comments or expressions.
function parsedLines(_shell, sources, groupSizes = [sources.length]) {
  return { resolutions: groupSizes.map(() => ({ cmdlets: ["ConvertFrom-Json"], aliases: [] })), steps: sources.map(source => ({ errors: [], functions: [],
    commands: source.split("\n").flatMap((line, index) => line.split(/[{}]/u).flatMap(statement => {
      const pipeline = statement.trim().replace(/^\$\w+\s*=\s*/u, "");
      if (!pipeline || /^[#$[('"]/u.test(pipeline) || KEYWORD_RE.test(pipeline)) return [];
      return pipeline.split(" | ").map(text => text.startsWith("& ")
        ? parsedCommand(text.slice(2), index + 1, { text, operator: "Ampersand" }) : parsedCommand(text, index + 1));
    })) })) };
}

it("accepts the workflow's contained commands and stated exemptions", realParser, () => {
  checkWindowsWorkflow(workflow);
});

it("reports invalid PowerShell syntax with its job and step", realParser, () => {
  const changed = changedWorkflow(steps => {
    steps.unshift({ name: "Invalid example", shell: "pwsh", run: "if (" });
  }, "windows-dev-boot");
  assert.throws(() => checkWindowsWorkflow(changed), /windows-dev-boot: Invalid example: line 1:/);
});

it("accepts an edition batch whose parser output exceeds one MiB", realParser, t => {
  const parsed = parse(workflow);
  for (const id of ["windows-permission-tests", "windows-tier-tests", "windows-dev-boot", "windows-script-tests", "windows-payload-packaging"]) {
    const { steps } = parsed.jobs[id];
    const setup = steps.findIndex(step => step.run === "node ave/.github/scripts/isolate-job-home.mjs");
    assert.ok(setup >= 0);
    steps.splice(setup, 0, ...Array.from({ length: 6 }, (_, index) => ({
      name: `Write example ${index + 1}`, shell: "pwsh", run: `Write-Output '${"x".repeat(18_000)}'`,
    })));
  }
  const launch = t.mock.method(childProcess, "spawnSync");
  syncBuiltinESMExports();
  try {
    checkWindowsWorkflow(stringify(parsed));
    assert.equal(launch.mock.callCount(), 2);
    const [pwsh] = launch.mock.calls;
    assert.equal(pwsh.arguments[0], "pwsh");
    const previousLimit = 1024 * 1024;
    assert.ok(Buffer.byteLength(pwsh.result.stdout) > previousLimit);
    const { groupSizes } = JSON.parse(pwsh.arguments[2].input);
    const { steps, resolutions } = JSON.parse(pwsh.result.stdout);
    let offset = 0;
    for (const [index, size] of groupSizes.entries()) {
      const group = { steps: steps.slice(offset, offset + size), resolutions: [resolutions[index]] };
      assert.ok(Buffer.byteLength(JSON.stringify(group)) <= previousLimit);
      offset += size;
    }
  } finally {
    launch.mock.restore();
    syncBuiltinESMExports();
  }
});

it("accepts the workflow's contained commands and stated exemptions from parsed lines", () => {
  checkWindowsWorkflow(workflow, parsedLines);
});

it("inspects every workflow source in one launch per edition and keeps later job diagnostics", () => {
  function runGuard(source) {
    const calls = new Map();
    checkWindowsWorkflow(source, (edition, sources, groupSizes) => {
      if (calls.has(edition)) throw Object.assign(new Error("Second parser launch"), { code: "ETIMEDOUT" });
      calls.set(edition, sources);
      const inspection = parsedLines(edition, sources, groupSizes);
      return { ...inspection.resolutions[0], ...inspection };
    });
    const steps = windowsRunSteps(source);
    for (const edition of ["pwsh", "powershell"]) {
      const expected = steps.filter(step => step.shell.split(/[ .]/u)[0].toLowerCase() === edition).map(step => step.run);
      assert.ok(expected.length > 0);
      assert.deepEqual(calls.get(edition).toSorted(), expected.toSorted());
    }
  }
  runGuard(workflow);
  const changed = changedWorkflow(steps => {
    steps.splice(-1, 0, { name: "Malformed command", run: "unknown-example-command" });
  }, "windows-dev-boot");
  assert.throws(() => runGuard(changed), /windows-dev-boot: Malformed command: line 1: unrecognized command unknown-example-command/);
});

// Every command after job-root setup is a manifest invocation or one of the guard's stated exemptions.
const EXEMPTIONS = [
  "bun install --frozen-lockfile",
  "node .github/scripts/check-windows-workflow.mjs",
  ...["key", "restore", "seal", "verify-installed", "verify-publication"].map(operation => `node .github/scripts/windows-preparation-cache.mjs ${operation}`),
  "node scripts/fetch-uv.mjs",
  "node .github/scripts/python-archive-cache.mjs",
  "node .github/scripts/install-windows-path-kind-rust.mjs x64",
  "node scripts/build-windows-path-kind.mjs --arch x64 --fixture",
  "node scripts/build-windows-job.mjs --arch x64 --fixtures",
  "bun run check:plugin-host-protocol-schema",
  "node scripts/fetch-mxc.mjs --target win32-x64",
  "node .github/scripts/python-download-mirror.mjs",
  "node .github/scripts/restore-windows-ci-inputs.mjs",
  "node ave/.github/scripts/isolate-job-home.mjs --cleanup",
];
const containedStep = run => [{ name: "example", shell: "powershell", run, contained: true }];
for (const exemption of EXEMPTIONS) {
  it(`accepts the stated exemption after job-root setup: ${exemption}`, () => {
    assert.deepEqual(parsedLines("powershell", [exemption]).steps[0].commands.map(({ text }) => text), [exemption]);
    assert.deepEqual(powerShellCommandProblems(containedStep(exemption), parsedLines, []), []);
  });
}

it("rejects the bare packaging check after job-root setup", () => {
  assert.deepEqual(powerShellCommandProblems(containedStep("bun run check:mxc-packaging"), parsedLines, []),
    ["example: line 1: command runs outside the job containment launcher: bun run check:mxc-packaging"]);
});

for (const [name, job, change, expected] of [
  ["a bare bun test line", "windows-script-tests", (_steps, step) => { step("Run script tests").run += "\nbun test"; },
    "Run script tests: line 2: command runs outside the job containment launcher: bun test"],
  ["a test runner hidden in a script block", "windows-script-tests", (_steps, step) => { step("Run script tests").run += "\nif ($true) { bun x vitest run }"; },
    "Run script tests: line 2: command runs outside the job containment launcher: bun x vitest run"],
  ["an uncontained packaging check", "windows-payload-packaging", (_steps, step) => {
    const packaging = step("Verify both Windows native payload packages");
    packaging.run = packaging.run.replace("node .github/scripts/run-in-job.mjs bun run check:mxc-packaging", "bun run check:mxc-packaging");
  }, "Verify both Windows native payload packages: line 3: command runs outside the job containment launcher: bun run check:mxc-packaging"],
  ["a non-PowerShell step after setup", "windows-native-preparation", (_steps, step) => { step("Ensure uv toolchain").shell = "bash"; },
    "Ensure uv toolchain: steps after job-root setup need a PowerShell shell"],
  ["a contained command before setup", "windows-native-preparation", steps => {
    steps.unshift({ name: "Early", if: CONDITION, run: "node .github/scripts/run-in-job.mjs node scripts/test-windows-job.mjs --early" });
  }, "manifest step early-1 is not exactly one contained command after job-root setup"],
]) {
  const rejects = inspect => () => assert.throws(() => checkWindowsWorkflow(changedWorkflow(change, job), inspect),
    error => error.message.split("\n").includes(`${job}: ${expected}`) || assert.fail(error.message));
  it(`rejects ${name} in the contained job`, realParser, rejects());
  it(`rejects ${name} in the contained job from parsed lines`, rejects(parsedLines));
}

const EXAMPLE_MANIFEST = [{ id: "example-1", invocation: "bun run test:scripts" }];
const WRAPPED = `${WRAPPER} bun run test:scripts`;
const notPlain = (line, text = WRAPPED) => `example: line ${line}: contained command is not a plain manifest invocation: ${text}`;
const unwrapped = "windows-permission-tests: manifest step example-1 is not exactly one contained command after job-root setup";
for (const [name, commands, expected] of [
  ["a wrapped manifest step and a stated exemption",
    [parsedCommand("bun install --frozen-lockfile", 1), parsedCommand(WRAPPED, 2)], []],
  ["a bare test command", [parsedCommand(WRAPPED, 1), parsedCommand("bun test", 2)],
    ["example: line 2: command runs outside the job containment launcher: bun test"]],
  ["a test runner in a script block", [parsedCommand(WRAPPED, 1), parsedCommand("bun x vitest run", 2, { scopes: [12, 0] })],
    ["example: line 2: command runs outside the job containment launcher: bun x vitest run"]],
  ["a redirected wrapper", [parsedCommand(WRAPPED, 1, { text: `${WRAPPED} > example.log`, redirected: true })],
    [notPlain(1, `${WRAPPED} > example.log`), unwrapped]],
  ["an invocation operator", [parsedCommand(WRAPPED, 1, { text: `& ${WRAPPED}`, operator: "Ampersand" })],
    [notPlain(1, `& ${WRAPPED}`), unwrapped]],
  ["a quoted wrapper argument", [parsedCommand(WRAPPED, 1, { plain: false })], [notPlain(1), unwrapped]],
  ["an invocation outside the manifest", [parsedCommand(`${WRAPPER} bun run other`, 1)],
    [notPlain(1, `${WRAPPER} bun run other`), unwrapped]],
  ["a manifest step wrapped twice", [parsedCommand(WRAPPED, 1), parsedCommand(WRAPPED, 2)], [unwrapped]],
]) {
  it(`checks parsed contained commands: ${name}`, () => {
    const steps = [{ name: "example", shell: "pwsh", run: "example", contained: true }];
    const inspect = () => ({ resolutions: [{ cmdlets: [], aliases: [] }], steps: [{ errors: [], functions: [], commands }] });
    assert.deepEqual(powerShellCommandProblems(steps, inspect, EXAMPLE_MANIFEST), expected);
  });
}

it("rejects a second bare test command on a contained line", () => {
  assert.throws(() => checkWindowsWorkflow(changedWorkflow((_steps, step) => {
    step("Run script tests").run = "node .github/scripts/run-in-job.mjs bun run test:scripts; bun run test:scripts";
  }, "windows-script-tests"), parsedLines), /contained invocation needs plain single-spaced arguments: bun run test:scripts; bun run test:scripts/);
});

const ARM64_JOB = "windows-arm64-path-kind";
const ARM64_RESULT_STEP = "Require the build and every Vitest shard";

it("installs the pinned path helper toolchain in the account store under job home isolation", async t => {
  const originalEnv = process.env;
  const originalArgv = process.argv;
  const install = t.mock.method(childProcess, "execFileSync", () => {});
  syncBuiltinESMExports();
  const home = "C:\\ave-ci-a1b2c3\\home";
  process.env = { ...originalEnv, HOME: home, USERPROFILE: home, RUSTUP_HOME: `${home}\\.rustup` };
  process.argv = [process.execPath, "install-windows-path-kind-rust.mjs", "x64"];
  try {
    await import("../../.github/scripts/install-windows-path-kind-rust.mjs");
    assert.equal(install.mock.callCount(), 1);
    const [command, , options] = install.mock.calls[0].arguments;
    assert.equal(command, "rustup");
    assert.equal(options.env?.RUSTUP_HOME, join(userInfo().homedir, ".rustup"));
    assert.equal(options.env?.USERPROFILE, home);
  } finally {
    process.argv = originalArgv;
    process.env = originalEnv;
    install.mock.restore();
    syncBuiltinESMExports();
  }
});

it("runs path classification with the arm64 runtime and native job launcher", () => {
  const { jobs } = parse(workflow);
  const arm64 = jobs[ARM64_JOB];
  assert.ok(arm64, "missing Windows arm64 path-kind job");
  assert.equal(arm64["runs-on"], "windows-11-arm");
  assert.equal(arm64["timeout-minutes"], 30);
  assert.deepEqual(arm64.needs, ["build", "windows-native-preparation"]);
  assert.equal(arm64.if, "always() && needs.build.result == 'success' && needs.build.outputs.windows_arm64_path_kind == 'true'");

  const [, node, , rust, probe, isolate, install, build, artifact, test, cleanup] = arm64.steps;
  assert.equal(arm64.steps.length, 11);
  assert.equal(node.with.architecture, "arm64");
  assert.equal(probe.id, "windows-job-root-probe-build");
  assert.deepEqual(probe.run.trimEnd().split("\n"), [
    "node scripts/build-windows-path-kind.mjs --arch arm64 --job-root-probe",
    "if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }",
  ]);
  for (const step of [isolate, cleanup]) assert.deepEqual(step.env, PROBE_BUILD_PINS);
  assert.equal(artifact.with.name, "windows-native-helpers");
  assert.equal(artifact.with.path, "ave/resources");
  assert.equal(isolate.run, "node ave/.github/scripts/isolate-job-home.mjs");
  assert.equal(install.run, "bun install --frozen-lockfile --ignore-scripts");
  assert.equal(rust.run, "node .github/scripts/install-windows-path-kind-rust.mjs arm64");
  assert.equal(build.run, "node scripts/build-windows-job.mjs --arch arm64 --fixtures");
  assert.deepEqual(test.run.trimEnd().split("\n"), [
    "node scripts/build-windows-path-kind.mjs --arch arm64 --fixture",
    "if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }",
    "node .github/scripts/run-in-job.mjs node scripts/test-windows-path-kind.mjs",
    "if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }",
    "node .github/scripts/run-in-job.mjs node scripts/test-windows-job.mjs",
    "if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }",
    "node .github/scripts/run-in-job.mjs node node_modules/vitest/vitest.mjs run test/scripts/install-windows-git.test.ts test/scripts/windows-notification-cleanup.test.ts test/scripts/windows-uninstall-dialog-observer.test.ts --config config/vitest-installer.config.mjs --mode windows-arm64",
  ]);
  assert.equal(cleanup.if, "always() && env.AVE_CI_JOB_ROOT != ''");
  assert.equal(cleanup.run, "node ave/.github/scripts/isolate-job-home.mjs --cleanup");
});

it("reads the contained-step manifest without development-only packages", () => {
  const { dependencies = {}, devDependencies = {} } = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
  const devOnly = Object.keys(devDependencies).filter(name => !Object.hasOwn(dependencies, name));
  const guard = `
    import { registerHooks } from "node:module";
    const devOnly = new Set(${JSON.stringify(devOnly)});
    registerHooks({ resolve(specifier, context, nextResolve) {
      const name = specifier.startsWith("@") ? specifier.split("/").slice(0, 2).join("/") : specifier.split("/")[0];
      if (devOnly.has(name)) throw new Error("Development-only package " + specifier + " imported from " + context.parentURL);
      return nextResolve(specifier, context);
    } });`;
  const launcher = new URL("../../.github/scripts/run-in-job.mjs", import.meta.url).href;
  const result = spawnSync(process.execPath, [
    "--import", `data:text/javascript,${encodeURIComponent(guard)}`, "--input-type=module", "-e", `await (await import(${JSON.stringify(launcher)})).containedStepManifest(${JSON.stringify(ARM64_JOB)});`,
  ], { encoding: "utf8", env: { ...process.env, NODE_OPTIONS: "" } });
  assert.equal(result.status, 0, result.stderr);
});

it("registers every ARM64 disk test receipt in the manifest", async () => {
  const { containedStepManifest } = await import("../../.github/scripts/run-in-job.mjs");
  const manifest = await containedStepManifest(ARM64_JOB);
  assert.deepEqual(manifest, [{
    id: "verify-windows-folder-classification-1",
    receipt: "verify-windows-folder-classification-1.receipt",
    invocation: "node scripts/test-windows-path-kind.mjs",
  }, {
    id: "verify-windows-folder-classification-2",
    receipt: "verify-windows-folder-classification-2.receipt",
    invocation: "node scripts/test-windows-job.mjs",
  }, {
    id: "verify-windows-folder-classification-3",
    receipt: "verify-windows-folder-classification-3.receipt",
    invocation: "node node_modules/vitest/vitest.mjs run test/scripts/install-windows-git.test.ts test/scripts/windows-notification-cleanup.test.ts test/scripts/windows-uninstall-dialog-observer.test.ts --config config/vitest-installer.config.mjs --mode windows-arm64",
  }]);
  await assert.rejects(containedStepManifest("example"), /Unknown contained Windows job/u);
});

it("requires the arm64 result for selected runs, including docs-only main pushes", () => {
  const { jobs } = parse(workflow);
  const aggregate = jobs["build-and-test"];
  const step = aggregate.steps.find(entry => entry.name === ARM64_RESULT_STEP);
  assert.ok(aggregate.needs.includes(ARM64_JOB));
  assert.equal(step.env.WINDOWS_ARM64_PATH_KIND_RESULT, `\${{ needs.${ARM64_JOB}.result }}`);
  assert.equal(step.env.WINDOWS_ARM64_PATH_KIND, `\${{ needs.build.outputs.windows_arm64_path_kind }}`);

  for (const docs of ["true", "false"]) {
    for (const [selected, arm64, status] of [
      ["true", "success", 0], ["true", "failure", 1], ["true", "cancelled", 1], ["true", "skipped", 1],
      ["false", "skipped", 0], ["false", "failure", 1], ["false", "cancelled", 1], ["", "skipped", 1],
    ]) {
      const result = runAggregate(step, {
        GATE_CORE_RESULT: "success", MXC_PINS_RESULT: "success", BUILD_RESULT: "success",
        VITEST_RESULT: docs === "true" ? "skipped" : "success", DOCS_ONLY: docs, PLATFORM_CHECKS: "false",
        ...Object.fromEntries(Object.values(WINDOWS_VALIDATION_RESULTS).map(variable => [variable, "skipped"])),
        WINDOWS_PREPARATION_RESULT: "skipped", WINDOWS_RESULT: "skipped", MACOS_RESULT: "skipped", LINUX_RESULT: "skipped", LINUX_X64_RESULT: "skipped",
        WINDOWS_ARM64_PATH_KIND: selected, WINDOWS_ARM64_PATH_KIND_RESULT: arm64,
        VITEST_TIER_JOB: "false", VITEST_TIERS_RESULT: "skipped", WINDOWS_TIER_TESTS: "false", WINDOWS_TIER_RESULT: "skipped",
      });
      assert.ifError(result.error);
      assert.equal(result.status, status, JSON.stringify({ docs, selected, arm64, output: result.stdout + result.stderr }));
    }
  }
});

const PROBE_BUILD_PINS = {
  AVE_CI_JOB_ROOT_PROBE_RECEIPT_SHA256: ghExpr("steps.windows-job-root-probe-build.outputs.receipt_sha256"),
  AVE_CI_JOB_ROOT_PROBE_SHA256: ghExpr("steps.windows-job-root-probe-build.outputs.binary_sha256"),
};
const PROBE_PREPARATION_PINS = {
  AVE_CI_JOB_ROOT_PROBE_RECEIPT_SHA256: ghExpr("needs.windows-native-preparation.outputs.job_root_probe_receipt_sha256"),
  AVE_CI_JOB_ROOT_PROBE_SHA256: ghExpr("needs.windows-native-preparation.outputs.job_root_probe_sha256"),
};
const PROBE_DOWNSTREAM_JOBS = ["windows-permission-tests", "windows-tier-tests", "windows-payload-packaging", "windows-script-tests", "windows-dev-boot"];
const SETUP = "node ave/.github/scripts/isolate-job-home.mjs";
// Aliased steps parse as shared objects; a change to one job copies its steps first.
const ownSteps = (jobs, id) => (jobs[id].steps = structuredClone(jobs[id].steps));
const moveStep = (steps, from, to) => steps.splice(to, 0, ...steps.splice(from, 1));

it("builds or verifies the pinned job-root probe before every Windows job root", () => {
  const { jobs } = parse(workflow);
  const preparation = jobs["windows-native-preparation"];
  assert.deepEqual({
    receipt: preparation.outputs.job_root_probe_receipt_sha256, binary: preparation.outputs.job_root_probe_sha256,
  }, { receipt: PROBE_BUILD_PINS.AVE_CI_JOB_ROOT_PROBE_RECEIPT_SHA256, binary: PROBE_BUILD_PINS.AVE_CI_JOB_ROOT_PROBE_SHA256 });
  const steps = preparation.steps;
  const setup = steps.findIndex(step => step.run === SETUP);
  assert.ok(steps.findIndex(step => step.run === "node .github/scripts/install-windows-path-kind-rust.mjs x64") < setup);
  assert.ok(steps.findIndex(step => step.id === "windows-job-root-probe-build") < setup);
  assert.deepEqual(steps[setup].env, PROBE_BUILD_PINS);
  for (const id of PROBE_DOWNSTREAM_JOBS) {
    const jobSteps = jobs[id].steps;
    const home = jobSteps.findIndex(step => step.run === SETUP);
    assert.equal(jobSteps[home - 2].with.name, "windows-job-root-probe", id);
    assert.equal(jobSteps[home - 1].run, "node scripts/lib/windows-job-root-probe.mjs --verify", id);
    for (const step of [jobSteps[home - 1], jobSteps[home], jobSteps.at(-1)]) assert.deepEqual(step.env, PROBE_PREPARATION_PINS, id);
  }
});

for (const [name, change, expected] of [
  ["a missing probe output", jobs => { delete jobs["windows-native-preparation"].outputs.job_root_probe_sha256; }, /must build the job-root probe/u],
  ["a probe built after isolation", jobs => {
    const steps = jobs["windows-native-preparation"].steps;
    moveStep(steps, steps.findIndex(step => step.id === "windows-job-root-probe-build"), steps.findIndex(step => step.run === SETUP));
  }, /must build the job-root probe/u],
  ["an unpinned preparation setup", jobs => {
    const steps = ownSteps(jobs, "windows-native-preparation");
    steps.find(step => step.run === SETUP).env.AVE_CI_JOB_ROOT_PROBE_SHA256 = "";
  }, /must build the job-root probe/u],
  ["an unpinned preparation cleanup", jobs => {
    const steps = ownSteps(jobs, "windows-native-preparation");
    delete steps.find(step => step.run === `${SETUP} --cleanup`).env;
  }, /must build the job-root probe/u],
  ["a missing probe upload", jobs => {
    const steps = jobs["windows-native-preparation"].steps;
    steps.splice(steps.findIndex(step => step.name === "Upload the checked Windows job-root diagnostic probe"), 1);
  }, /must build the job-root probe/u],
  ...PROBE_DOWNSTREAM_JOBS.flatMap(id => [
    [`${id} without the probe check`, jobs => {
      const steps = ownSteps(jobs, id);
      steps.splice(steps.findIndex(step => step.name === "Verify the Windows job-root diagnostic probe"), 1);
    }, new RegExp(`${id}: must verify the pinned job-root probe`, "u")],
    [`${id} checking the probe after isolation`, jobs => {
      const steps = ownSteps(jobs, id);
      moveStep(steps, steps.findIndex(step => step.name === "Verify the Windows job-root diagnostic probe"), steps.findIndex(step => step.run === SETUP));
    }, new RegExp(`${id}: must verify the pinned job-root probe`, "u")],
    [`${id} pinning setup to its own step`, jobs => {
      ownSteps(jobs, id).find(step => step.run === SETUP).env = PROBE_BUILD_PINS;
    }, new RegExp(`${id}: must verify the pinned job-root probe`, "u")],
    [`${id} cleanup without the pins`, jobs => {
      delete ownSteps(jobs, id).at(-1).env.AVE_CI_JOB_ROOT_PROBE_RECEIPT_SHA256;
    }, new RegExp(`${id}: must verify the pinned job-root probe`, "u")],
  ]),
  ["script tests without the probe pins", jobs => {
    delete ownSteps(jobs, "windows-script-tests").find(step => step.name === "Run script tests").env.AVE_CI_JOB_ROOT_PROBE_SHA256;
  }, /contained script tests must run the pinned job-root probe/u],
]) {
  it(`rejects ${name}`, () => {
    const parsed = parse(workflow);
    change(parsed.jobs);
    assert.throws(() => checkWindowsWorkflow(stringify(parsed), parsedLines), expected);
  });
}

const x64PathKind = (jobs) => jobs["windows-native-preparation"].steps.find(step => step.name === "Verify Windows folder classification");

it("caps the x64 path-kind step at 30 minutes", () => {
  assert.equal(x64PathKind(parse(workflow).jobs)["timeout-minutes"], 30);
});

for (const arch of ["arm64", "x64"]) {
  for (const timeout of [undefined, 31]) {
    it(`rejects a ${arch} path-kind timeout of ${timeout}`, () => {
      const parsed = parse(workflow);
      const item = arch === "arm64" ? parsed.jobs[ARM64_JOB] : x64PathKind(parsed.jobs);
      item["timeout-minutes"] = timeout;
      assert.throws(() => checkWindowsWorkflow(stringify(parsed), parsedLines), /expected a 30-minute timeout/u);
    });
  }
}

for (const [name, change, expected] of [
  ["a different runner", jobs => { jobs[ARM64_JOB]["runs-on"] = "windows-2025"; }, /hosted arm64 runner/u],
  ["a narrower selection", jobs => {
    jobs.build.outputs.windows_arm64_path_kind = jobs.build.outputs.platform_checks;
  }, /path-kind selection/u],
  ["an emulated runtime", jobs => { jobs[ARM64_JOB].steps[1].with.architecture = "x64"; }, /expected arm64 setup/u],
  ["a probe built after isolation", jobs => { moveStep(jobs[ARM64_JOB].steps, 4, 5); }, /expected arm64 setup/u],
  ["the toolchain installed after isolation", jobs => { moveStep(jobs[ARM64_JOB].steps, 3, 5); }, /expected arm64 setup/u],
  ["an unpinned isolation", jobs => { delete jobs[ARM64_JOB].steps[5].env; }, /expected arm64 setup/u],
  ["cleanup pinned to the preparation probe", jobs => {
    jobs[ARM64_JOB].steps.at(-1).env = PROBE_PREPARATION_PINS;
  }, /job-root cleanup/u],
  ["a test outside the launcher", jobs => {
    const step = jobs[ARM64_JOB].steps.find(step => step.name === "Verify Windows folder classification");
    step.run = step.run.replace(`${WRAPPER} `, "");
  }, /contained path-kind test/u],
  ["a missing job launcher test", jobs => {
    const step = jobs[ARM64_JOB].steps.find(step => step.name === "Verify Windows folder classification");
    step.run = step.run.replace(`${WRAPPER} node scripts/test-windows-job.mjs\nif ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }\n`, "");
  }, /job test/u],
  ["a launcher build without its fixtures", jobs => {
    jobs[ARM64_JOB].steps.find(step => step.name === "Build the native job launcher").run
      = "node scripts/build-windows-job.mjs --arch arm64";
  }, /expected arm64 setup/u],
  ["cleanup without the job-root guard", jobs => {
    jobs[ARM64_JOB].steps.find(step => step.name === "Remove isolated system-volume job directory").if = "always()";
  }, /job-root cleanup/u],
  ["an unbound emulation artifact", jobs => {
    const step = jobs[ARM64_JOB].steps.find(step => step.name === "Verify Windows folder classification");
    delete step.env.AVE_WINDOWS_PATH_KIND_RECEIPT_SHA256;
  }, /contained path-kind test/u],
  ["a missing aggregate dependency", jobs => {
    const aggregate = jobs["build-and-test"];
    aggregate.needs = aggregate.needs.filter(jobId => jobId !== ARM64_JOB);
  }, /expected build-and-test/u],
  ["a bypassed failure result", jobs => {
    const step = jobs["build-and-test"].steps[0];
    step.run = step.run.replace(
      'case "$WINDOWS_ARM64_PATH_KIND:$WINDOWS_ARM64_PATH_KIND_RESULT" in\n  true:success|false:skipped',
      'case "$WINDOWS_ARM64_PATH_KIND:$WINDOWS_ARM64_PATH_KIND_RESULT" in\n  true:*|false:skipped',
    );
  }, /require the selected arm64 result/u],
]) {
  it(`rejects ${name} for the arm64 path-kind job`, () => {
    const parsed = parse(workflow);
    change(parsed.jobs);
    assert.throws(() => checkWindowsWorkflow(stringify(parsed), parsedLines), expected);
  });
}

it("rejects dropping a shard or its shard ID", () => {
  const parsed = parse(workflow);
  const job = parsed.jobs["windows-permission-tests"];
  const planned = job.strategy.matrix.shard;
  job.strategy.matrix.shard = [1];
  assert.throws(() => checkWindowsWorkflow(stringify(parsed), parsedLines), /must run every contained shard/);
  job.strategy.matrix.shard = planned;
  delete job.env.AVE_WINDOWS_TEST_SHARD;
  assert.throws(() => checkWindowsWorkflow(stringify(parsed), parsedLines), /must run every contained shard/);
});

it("rejects a Windows matrix that is not the plan's, or a shard that does not check its size", () => {
  for (const change of [
    jobs => { jobs.build.outputs.windows_shards = "[1]"; },
    jobs => { delete jobs.build.steps.find(step => step.id === "windows-plan").id; },
    jobs => { delete jobs["windows-permission-tests"].env.AVE_WINDOWS_TEST_SHARDS; },
  ]) {
    const parsed = parse(workflow);
    change(parsed.jobs);
    assert.throws(() => checkWindowsWorkflow(stringify(parsed), parsedLines), /matrix must be the plan's/);
  }
});

it("never reads a missing, skipped or unplanned native shard as passed", { skip: process.platform === "win32" }, () => {
  const step = parse(workflow).jobs["build-and-test"].steps[0];
  const green = {
    DOCS_ONLY: "false", PLATFORM_CHECKS: "true", WINDOWS_TIER_TESTS: "false", WINDOWS_NATIVE_CAPTURE_UI: "false", WINDOWS_ARM64_PATH_KIND: "true", VITEST_TIER_JOB: "false",
    ...Object.fromEntries(Object.keys(step.env).filter(name => name.endsWith("_RESULT")).map(name => [name, "success"])),
    VITEST_TIERS_RESULT: "skipped", WINDOWS_TIER_RESULT: "skipped", PACKAGED_SMOKE_LINUX_RESULT: "skipped",
  };
  const run = env => runAggregate(step, { ...green, ...env });
  const passed = run({});
  assert.equal(passed.status, 0, passed.stdout + passed.stderr);
  const changed = (name, change) => ({ SHARD_JOB_EVIDENCE: shardEvidence(SHARD_JOBS.flatMap(job => job.name === name ? change(job) : [job])) });
  for (const env of [
    changed("Windows tests (2)", () => []),
    changed("Windows tests (2)", job => [{ ...job, conclusion: "skipped" }]),
    changed("Windows tests (2)", job => [{ ...job, status: "in_progress", conclusion: null }]),
    changed("Windows tests (2)", job => [job, { ...job, name: "Windows tests (3)" }]),
    changed("macOS permission path tests (1)", () => []),
    { WINDOWS_SHARDS: "[1]" }, { WINDOWS_SHARDS: "[2]" }, { WINDOWS_SHARDS: "[]" }, { WINDOWS_SHARDS: "" }, { MACOS_SHARDS: "[1,2]" },
  ]) {
    const refused = run(env);
    assert.equal(refused.status, 1, JSON.stringify(env));
    assert.match(refused.stdout, /lack exactly one successful job each/u);
  }
});

it("rejects tier shards that skip tier selection, drop a shard or lose the tier", () => {
  for (const change of [
    job => { job.if = "needs.windows-native-preparation.result == 'success'"; },
    job => { job.strategy.matrix.shard.pop(); },
    job => { delete job.env.AVE_WINDOWS_TEST_TIER; },
  ]) {
    const parsed = parse(workflow);
    change(parsed.jobs["windows-tier-tests"]);
    assert.throws(() => checkWindowsWorkflow(stringify(parsed), parsedLines), /tier shards must follow|must run every contained shard/);
  }
  const parsed = parse(workflow);
  parsed.jobs["windows-permission-tests"].env.AVE_WINDOWS_TEST_TIER = "tiers";
  assert.throws(() => checkWindowsWorkflow(stringify(parsed), parsedLines), /must run every contained shard/);
});

it("requires selected Windows tiers when the platform matrix is skipped", () => {
  const step = parse(workflow).jobs["build-and-test"].steps[0];
  for (const [tiers, preparation, tierResult, status] of [
    ["true", "success", "success", 0], ["true", "skipped", "skipped", 1], ["true", "success", "skipped", 1],
    ["true", "failure", "skipped", 1], ["false", "skipped", "skipped", 0], ["false", "success", "skipped", 1],
  ]) {
    const result = runAggregate(step, {
      GATE_CORE_RESULT: "success", MXC_PINS_RESULT: "success", BUILD_RESULT: "success",
      VITEST_RESULT: "success", DOCS_ONLY: "false", PLATFORM_CHECKS: "false",
      ...Object.fromEntries(Object.values(WINDOWS_VALIDATION_RESULTS).map(variable => [variable, tiers === "true" ? "success" : "skipped"])),
      WINDOWS_PREPARATION_RESULT: preparation, WINDOWS_RESULT: "skipped", MACOS_RESULT: "skipped", LINUX_RESULT: "skipped", LINUX_X64_RESULT: "skipped",
      WINDOWS_ARM64_PATH_KIND: "false", WINDOWS_ARM64_PATH_KIND_RESULT: "skipped",
      VITEST_TIER_JOB: "false", VITEST_TIERS_RESULT: "skipped", WINDOWS_TIER_TESTS: tiers, WINDOWS_TIER_RESULT: tierResult,
    });
    assert.ifError(result.error);
    assert.equal(result.status, status, JSON.stringify({ tiers, preparation, tierResult, output: result.stdout + result.stderr }));
  }
});

for (const [name, change, expected] of [
  ["a platform-gated tier selection", jobs => {
    jobs.build.outputs.windows_tier_tests = `\${{ steps.plan.outputs.platform_checks == 'true' && steps.tiers.outputs.windows_tiers != '' }}`;
  }, /tier selection through preparation/u],
  ["a missing Windows build tier declaration", jobs => {
    delete jobs.build.outputs.windows_tiers;
  }, /must validate against the build's selected tiers/u],
  ["a Windows shard without the build tier declaration", jobs => {
    delete jobs["windows-permission-tests"].env.AVE_WINDOWS_TEST_TIERS;
  }, /must validate against the build's selected tiers/u],
  ["a platform-gated plan upload", jobs => {
    jobs.build.steps.find(step => step.name === "Upload the Windows regression plan").if =
      "steps.docs-impact.outputs.docs_only != 'true' && steps.plan.outputs.platform_checks == 'true'";
  }, /tier selection through preparation/u],
  ["a platform-gated preparation", jobs => {
    jobs["windows-native-preparation"].if = "needs.build.outputs.platform_checks == 'true'";
  }, /follow native platform selection/u],
  ["an aggregate that expects no preparation for a native capture selection", jobs => {
    const step = jobs["build-and-test"].steps[0];
    step.run = step.run.replace('if [ "$WINDOWS_NATIVE_CAPTURE_UI" = "true" ]; then preparation=success; fi\n', "");
  }, /tier selection through preparation/u],
  ["an aggregate without the native capture selection", jobs => {
    delete jobs["build-and-test"].steps[0].env.WINDOWS_NATIVE_CAPTURE_UI;
  }, /tier selection through preparation/u],
  ["a preparation that skips renderer-only native capture selections", jobs => {
    jobs["windows-native-preparation"].if = "needs.build.outputs.platform_checks == 'true' || needs.build.outputs.windows_tier_tests == 'true'";
  }, /follow native platform selection/u],
  ["a native capture job without the prepared helpers", jobs => {
    jobs["windows-native-capture-ui"].if = "needs.build.outputs.windows_native_capture_ui == 'true'";
  }, /windows-native-capture-ui: must follow its own selection and the prepared helpers/u],
  ["a platform-gated native capture job", jobs => {
    jobs["windows-native-capture-ui"].if = "needs.build.outputs.platform_checks == 'true' && needs.windows-native-preparation.result == 'success'";
  }, /windows-native-capture-ui: must follow its own selection and the prepared helpers/u],
  ["platform-gated tier shards", jobs => {
    const job = jobs["windows-tier-tests"];
    job.if = `needs.build.outputs.platform_checks == 'true' && ${job.if}`;
  }, /tier selection through preparation/u],
  ["a platform-only preparation result", jobs => {
    const step = jobs["build-and-test"].steps[0];
    step.run = step.run.replace('for result in "$WINDOWS_RESULT"', 'for result in "$WINDOWS_PREPARATION_RESULT" "$WINDOWS_RESULT"');
  }, /tier selection through preparation/u],
]) {
  it(`rejects ${name}`, () => {
    const parsed = parse(workflow);
    change(parsed.jobs);
    assert.throws(() => checkWindowsWorkflow(stringify(parsed), parsedLines), expected);
  });
}

it("rejects reusing shard one for every regression step", () => {
  const changed = changedWorkflow(steps => {
    for (const step of steps.filter(step => step.run?.includes("run-windows-test-list.mjs"))) {
      step.env.AVE_WINDOWS_TEST_SHARD = "1";
    }
  }, "windows-permission-tests");
  assert.throws(() => checkWindowsWorkflow(changed, parsedLines), /must inherit the matrix shard ID/);
});

for (const plan of [undefined, "config/alternate.json"]) {
  it(`rejects a regression step with a changed plan binding (${plan})`, () => {
    const changed = changedWorkflow((_steps, get) => {
      const { env } = get("Run Windows regressions");
      if (plan === undefined) delete env.AVE_WINDOWS_TEST_PLAN;
      else env.AVE_WINDOWS_TEST_PLAN = plan;
    }, "windows-permission-tests");
    assert.throws(() => checkWindowsWorkflow(changed, parsedLines), /must use the matrix plan artifact/);
  });
}

for (const job of ["windows-permission-tests", "windows-tier-tests"]) {
  it(`${job} binds the pull request suite plan its shards re-derive the selection from`, () => {
    const unbound = changedWorkflow((_steps, get) => { delete get("Run Windows regressions").env.AVE_WINDOWS_CI_SUITE_PLAN; }, job);
    assert.throws(() => checkWindowsWorkflow(unbound, parsedLines), /must use the matrix plan artifact/);
    const missing = changedWorkflow(steps => {
      steps.splice(steps.findIndex(step => step.name === "Download the pull request suite plan"), 1);
    }, job);
    assert.throws(() => checkWindowsWorkflow(missing, parsedLines), /needs the suite plan before its regressions/);
    const narrowed = changedWorkflow((_steps, get) => {
      get("Download the pull request suite plan").if = "steps.docs-impact.outputs.docs_only != 'true' && needs.build.outputs.test_only == 'true'";
    }, job);
    assert.throws(() => checkWindowsWorkflow(narrowed, parsedLines), /needs the suite plan before its regressions/);
  });

  it(`${job} requires the path helper and hold fixture digests from the producing job`, () => {
    for (const variable of ["AVE_WINDOWS_PATH_KIND_SHA256", "AVE_WINDOWS_PATH_KIND_RECEIPT_SHA256", "AVE_WINDOWS_PATH_KIND_HOLD_FIXTURE_SHA256"]) {
      const changed = changedWorkflow((_steps, get) => {
        get("Run Windows regressions").env[variable] = "independent digest required";
      }, job);
      assert.throws(() => checkWindowsWorkflow(changed, parsedLines), /must use the producing build's path helper digests/);
    }
  });

  it(`${job} restores and runs the job launcher only against the producing job's digests`, () => {
    for (const variable of ["AVE_WINDOWS_JOB_SHA256", "AVE_WINDOWS_JOB_RECEIPT_SHA256"]) {
      const regressions = changedWorkflow((_steps, get) => {
        delete get("Run Windows regressions").env[variable];
      }, job);
      assert.throws(() => checkWindowsWorkflow(regressions, parsedLines), /must use the producing build's job launcher digests/);
      const restore = changedWorkflow(steps => {
        delete steps.find(step => step.run?.trim() === "node .github/scripts/restore-windows-ci-inputs.mjs").env[variable];
      }, job);
      assert.throws(() => checkWindowsWorkflow(restore, parsedLines), /restoring helpers needs the producing build's job launcher digests/);
    }
  });
}

it("returns the launcher digests from the installed-helper check that runs on every preparation", () => {
  for (const change of [
    jobs => { jobs["windows-native-preparation"].outputs.job_sha256 = jobs["windows-native-preparation"].outputs.path_kind_sha256; },
    jobs => { delete jobs["windows-native-preparation"].outputs.job_receipt_sha256; },
    jobs => { delete jobs["windows-native-preparation"].steps.find(step => step.id === "windows-native-verify").id; },
  ]) {
    const parsed = parse(workflow);
    change(parsed.jobs);
    assert.throws(() => checkWindowsWorkflow(stringify(parsed), parsedLines), /must return the launcher digests verified by the installed-helper check/);
  }
});

it("keeps job launcher builds out of the shards that restore the verified launcher", () => {
  const changed = changedWorkflow((steps, get) => {
    steps.splice(steps.indexOf(get("Run script tests")), 0, {
      name: "Build the launcher query-failure fixture", if: CONDITION, "working-directory": "ave", shell: "powershell",
      run: "node scripts/build-windows-job.mjs --arch x64 --fixtures",
    });
  }, "windows-script-tests");
  assert.throws(() => checkWindowsWorkflow(changed, parsedLines), /windows-script-tests: Build the launcher query-failure fixture: only the preparation and arm64 jobs build the job launcher/);
});

it("requires the pinned path helper toolchain before building the Windows development desktop", () => {
  const changed = changedWorkflow((steps, get) => {
    const build = get("Build Windows development desktop");
    const install = steps.findIndex(step => step.run === "node .github/scripts/install-windows-path-kind-rust.mjs x64");
    if (install !== -1) steps.splice(install, 1);
    steps.splice(steps.indexOf(build) + 1, 0, {
      run: "node .github/scripts/install-windows-path-kind-rust.mjs x64",
      if: CONDITION,
      "working-directory": "ave",
    });
  }, "windows-dev-boot");
  assert.throws(() => checkWindowsWorkflow(changed, parsedLines), /must install the pinned path helper toolchain before building/);
});

it("requires the pinned path helper toolchain before running the Windows script tests", () => {
  const changed = changedWorkflow((steps, get) => {
    const install = steps.findIndex(step => step.run === "node .github/scripts/install-windows-path-kind-rust.mjs x64");
    if (install !== -1) steps.splice(install, 1);
    steps.splice(steps.indexOf(get("Run script tests")) + 1, 0, {
      run: "node .github/scripts/install-windows-path-kind-rust.mjs x64",
      if: CONDITION,
      "working-directory": "ave",
    });
  }, "windows-script-tests");
  assert.throws(() => checkWindowsWorkflow(changed, parsedLines), /must install the pinned path helper toolchain before running/);
});

it("rejects a contained test step allowed to fail", () => {
  const changed = changedWorkflow((_steps, get) => {
    get("Run Windows regressions")["continue-on-error"] = true;
  }, "windows-permission-tests");
  assert.throws(() => checkWindowsWorkflow(changed, parsedLines), /contained Windows failures must fail the job/);
});

it("rejects a matrix test after the launcher wrapper is removed", () => {
  const changed = changedWorkflow((_steps, get) => {
    const step = get("Run Windows regressions");
    step.run = step.run.replace(`${WRAPPER} `, "");
  }, "windows-permission-tests");
  assert.throws(() => checkWindowsWorkflow(changed, parsedLines), /must run every collected suite through one Run Windows regressions step/);
});

it("restores shared native inputs and fetches the container runtime in the test jobs", () => {
  const { jobs } = parse(workflow);
  const before = jobs["windows-native-preparation"].steps;
  const after = jobs["windows-permission-tests"].steps;
  const mirror = "Prepare authenticated interpreter mirror";
  assert.equal(before.filter(step => step.name === mirror).length, 1);
  assert.equal(after.some(step => step.name === mirror), false);
  const initialize = after.findIndex(step => step.name === "Verify and configure the shared test inputs");
  const fetch = after.findIndex(step => step.name === "Fetch the container runtime for native permission tests");
  assert.ok(initialize >= 0 && initialize < fetch);
  assert.match(after[fetch].run, /node scripts\/fetch-mxc\.mjs --target win32-x64/u);
  for (const name of ["windows-native-helpers", "windows-interpreter-mirror"]) {
    const upload = before.find(step => step.with?.name === name);
    const download = after.find(step => step.with?.name === name);
    assert.match(upload.uses, /^actions\/upload-artifact@/);
    assert.equal(upload.with["if-no-files-found"], "error");
    assert.match(download.uses, /^actions\/download-artifact@/);
    assert.ok(after.indexOf(download) < initialize);
  }
});

it("rejects either Windows job bypassing the native platform gate", () => {
  for (const job of ["windows-native-preparation", "windows-permission-tests"]) {
    const parsed = parse(workflow);
    parsed.jobs[job].if = "needs.build.outputs.docs_only == 'false'";
    assert.throws(() => checkWindowsWorkflow(stringify(parsed), parsedLines), /must follow native platform selection/);
  }
});

it("rehashes the installed helpers before the first launcher command", () => {
  const steps = parse(workflow).jobs["windows-native-preparation"].steps;
  const first = steps.find(step => step.run?.includes("node .github/scripts/run-in-job.mjs "));
  assert.equal(first.run.trim().split("\n")[0], "node .github/scripts/windows-preparation-cache.mjs verify-installed");
  for (const mutate of [
    run => run.split("\n").slice(1).join("\n"),
    run => `node scripts/fetch-uv.mjs\n${run}`,
    run => run.replace("if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }\n", ""),
  ]) {
    assert.throws(() => checkWindowsWorkflow(changedWorkflow((_steps, get) => {
      const step = get("Verify native background process ownership");
      step.run = mutate(step.run);
    }), parsedLines), /first launcher step must rehash/);
  }
});

it("builds the Windows path helper even after a preparation cache hit", () => {
  const name = "Build Windows path helper and fixture";
  const steps = parse(workflow).jobs["windows-native-preparation"].steps;
  assert.ok(steps.find(step => step.name === name), "missing fresh build step");
  assert.throws(() => checkWindowsWorkflow(changedWorkflow((_steps, get) => {
    get(name).if += " && env.AVE_WINDOWS_PREP_VERIFIED != 'true'";
  }), parsedLines), /must build the Windows path helper on every run/);
});

it("runs every restored or cached binary after the job's trust point", () => {
  const { jobs } = parse(workflow);
  for (const job of ["windows-native-preparation", "windows-permission-tests"]) checkHelperExecutionOrder(job, jobs[job].steps);
  const preparation = jobs["windows-native-preparation"].steps;
  const rehash = preparation.findIndex(step => step.run?.trim().startsWith("node .github/scripts/windows-preparation-cache.mjs verify-installed"));
  const fetch = preparation.findIndex(step => step.name === "Fetch the container runtime for native permission tests");
  assert.ok(rehash >= 0 && rehash < fetch);
});

for (const [name, job, change, expected, workflowExpected] of [
  ["a launcher fixture run before the rehash", "windows-native-preparation", (_steps, get) => {
    const build = get("Build Windows job launcher and fixtures");
    build.run += "& './resources/windows-job/x64/ave-job-failure.exe' --probe\n";
  }, /Build Windows job launcher and fixtures: executes a restored or cached binary before rehashing/,
  // The command allowlist also refuses this uncontained helper call.
  /command runs outside the job containment launcher: & '\.\/resources\/windows-job\/x64\/ave-job-failure\.exe' --probe/],
  ["a native test fixture run before the rehash", "windows-native-preparation", (_steps, get) => {
    const build = get("Build Windows job launcher and fixtures");
    build.run += "& './resources/windows-path-kind/x64/ave-native-test-fixture.exe' short-path C:\\\n";
  }, /Build Windows job launcher and fixtures: executes a restored or cached binary before rehashing/,
  /command runs outside the job containment launcher: & '\.\/resources\/windows-path-kind\/x64\/ave-native-test-fixture\.exe' short-path C:\\/],
  ["an MXC kernel-objects probe run before the rehash", "windows-native-preparation", (_steps, get) => {
    const build = get("Build Windows job launcher and fixtures");
    build.run += "& './resources/windows-path-kind/x64/ave-mxc-kernel-objects-probe.exe' serve ave-mxc-probe-1 100\n";
  }, /Build Windows job launcher and fixtures: executes a restored or cached binary before rehashing/,
  /command runs outside the job containment launcher: & '\.\/resources\/windows-path-kind\/x64\/ave-mxc-kernel-objects-probe\.exe' serve ave-mxc-probe-1 100/],
]) {
  it(`rejects ${name}`, () => {
    const changed = parse(changedWorkflow(change, job));
    assert.throws(() => checkHelperExecutionOrder(job, changed.jobs[job].steps), expected);
    assert.throws(() => checkWindowsWorkflow(stringify(changed), parsedLines), workflowExpected ?? expected);
  });
}

const PUBLICATION_GATE = /requires successful preparation steps through containment cleanup and the final digest check/;

it("publishes only after the preparation steps through cleanup and digest verification succeed", () => {
  const steps = parse(workflow).jobs["windows-native-preparation"].steps;
  const seal = steps.findIndex(step => step.name === "Seal Windows preparation outputs");
  const cleanup = steps.findIndex(step => step.name === "Remove isolated system-volume job directory");
  const verified = steps.findIndex(step => step.name === "Verify sealed Windows preparation outputs");
  const save = steps.findIndex(step => step.name === "Save Windows preparation outputs");
  assert.ok(seal >= 0 && seal < cleanup && cleanup < verified && verified < save);
  assert.equal(save, steps.length - 1);
  assert.match(steps[save].if, /^success\(\) && /);
  assert.ok(steps[verified].if.includes(`steps.${steps[cleanup].id}.outcome == 'success'`));
  assert.ok(steps[save].if.includes(`steps.${steps[verified].id}.outcome == 'success'`));
  const publishedDespiteFailure = changedWorkflow((_steps, get) => {
    const step = get("Verify sealed Windows preparation outputs");
    step.if = step.if
      .replace("success() && ", "always() && ")
      .replace(" && steps.windows-job-cleanup.outcome == 'success'", "");
  });
  assert.throws(() => checkWindowsWorkflow(publishedDespiteFailure, parsedLines), PUBLICATION_GATE);
});

for (const [name, change, expected] of [
  ["a cache key without the generated manifest", (_steps, get) => {
    get("Restore Windows preparation outputs").with.key = "windows-preparation";
  }, /needs a generated input key/],
  ["a partial fallback cache key", (_steps, get) => {
    get("Restore Windows preparation outputs").with["restore-keys"] = "ave-windows-preparation-";
  }, /needs a generated input key/],
  ["using the output before verification", (steps, get) => {
    const step = get("Verify Windows preparation outputs or rebuild");
    steps.splice(steps.indexOf(step), 1);
    steps.splice(steps.indexOf(get("Verify native background process ownership")) + 1, 0, step);
  }, /must verify or rebuild before any output is used/],
  ["skipping a native test on a cache hit", (_steps, get) => {
    get("Verify Windows folder classification").if += " && env.AVE_WINDOWS_PREP_VERIFIED == 'false'";
  }, /must run its checks on both cold and warm paths/],
  ["forcing a hit without verification", (_steps, get) => {
    get("Verify native background process ownership").env = { AVE_WINDOWS_PREP_VERIFIED: "true" };
  }, /only the Windows preparation verifier/i],
  ["saving prep outputs from an untrusted ref", (_steps, get) => {
    get("Save Windows preparation outputs").if = CONDITION;
  }, PUBLICATION_GATE],
  ["running more preparation after publishing", steps => {
    steps.push({ name: "Later check", run: "node late-check.mjs" });
  }, PUBLICATION_GATE],
  ["publishing before cleanup completes", (steps, get) => {
    const save = steps.pop();
    steps.splice(steps.indexOf(get("Remove isolated system-volume job directory")), 0, save);
  }, PUBLICATION_GATE],
  ["publishing without a seal tied to the preparation checks", (_steps, get) => {
    delete get("Verify sealed Windows preparation outputs").env.AVE_WINDOWS_PREP_SEAL_DIGEST;
  }, PUBLICATION_GATE],
  ["binding cache publication to a terminal job result", (_steps, get) => {
    get("Save Windows preparation outputs").if += " && needs.windows-native-preparation.result == 'success'";
  }, PUBLICATION_GATE],
]) {
  it(`rejects ${name}`, () => {
    assert.throws(() => checkWindowsWorkflow(changedWorkflow(change), parsedLines), expected);
  });
}

it("requires native preparation in build-and-test for a renderer-only browser UI pull request", () => {
  const step = parse(workflow).jobs["build-and-test"].steps[0];
  const path = "src/ui/renderer/components/BrowserWorkspacePanel.tsx";
  const plan = { mode: "affected", reason: "traced", tests: ["src/engine/__tests__/auto-compact.test.ts"], tracedEvent: "pull_request" };
  const platformChecks = platformChecksRequired("pull_request", plan, [{ path, status: "M" }], "main");
  assert.equal(platformChecks, false);
  const jobs = planCiJobs({ eventName: "pull_request", baseRef: "main", plan, changedPaths: [path], platformChecks, windowsTierTests: false });
  const capture = windowsNativeCaptureUiSelected({ eventName: "pull_request", changedPaths: [path] });
  assert.equal(capture, true);
  const aggregate = (run, preparation) => runAggregate({ run }, {
    GATE_CORE_RESULT: "success", MXC_PINS_RESULT: "success", BUILD_RESULT: "success",
    VITEST_RESULT: "success", DOCS_ONLY: "false", PLATFORM_CHECKS: String(platformChecks),
    WINDOWS_TIER_TESTS: "false", WINDOWS_TIER_RESULT: "skipped", VITEST_TIER_JOB: "false", VITEST_TIERS_RESULT: "skipped",
    WINDOWS_NATIVE_CAPTURE_UI: String(capture), WINDOWS_PREPARATION_RESULT: preparation,
    WINDOWS_ARM64_PATH_KIND: String(jobs.windows_arm64_path_kind), WINDOWS_ARM64_PATH_KIND_RESULT: "skipped",
    WINDOWS_PACKAGING: String(jobs.windows_payload_packaging), WINDOWS_SCRIPTS: String(jobs.windows_script_tests),
    WINDOWS_DEV_BOOT: String(jobs.windows_dev_boot), LINUX_X64: String(jobs.linux_confinement_x64),
    BACKGROUND_UI: String(jobs.background_ui), BACKGROUND_UI_RESULT: jobs.background_ui ? "success" : "skipped",
    ...Object.fromEntries(Object.values(WINDOWS_VALIDATION_RESULTS).map(variable => [variable, "skipped"])),
    WINDOWS_RESULT: "skipped", MACOS_RESULT: "skipped", LINUX_RESULT: "skipped", LINUX_X64_RESULT: "skipped",
  });
  const passed = aggregate(step.run, "success");
  assert.equal(passed.status, 0, passed.stdout + passed.stderr);
  assert.equal(aggregate(step.run, "skipped").status, 1);
  const withoutCapture = step.run.replace('if [ "$WINDOWS_NATIVE_CAPTURE_UI" = "true" ]; then preparation=success; fi\n', "");
  assert.notEqual(withoutCapture, step.run);
  assert.equal(aggregate(withoutCapture, "success").status, 1);
});
