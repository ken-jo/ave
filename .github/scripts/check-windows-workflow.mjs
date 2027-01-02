import { isDeepStrictEqual } from "node:util";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parse } from "yaml";
import { WINDOWS_TEST_WORKERS, WINDOWS_TIER_TEST_SHARDS } from "../../scripts/run-windows-test-list.mjs";
import { collectedVitestFiles } from "../../scripts/lib/vitest-collection.mjs";
import { windowsPowerShellEnv, windowsPowerShellPath } from "../../scripts/lib/windows-powershell-env.mjs";

const TEST_PATH = String.raw`[\w./\\-]+\.(?:test|spec)\.[cm]?[jt]sx?`;
const BARE_TEST_PATH_RE = new RegExp(String.raw`^\s*${TEST_PATH}(?![\w./\\-])`);
const TEST_INVOCATION_RE = /\bbun[ \t]+run[ \t]+test(?::vitest)?(?=[ \t]|$)/;
const CONTAINED = String.raw`node[ \t]+\.github\/scripts\/run-in-job\.mjs[ \t]+`;
const TEST_COMMAND_RE = new RegExp(
  String.raw`^(?:${CONTAINED})?bun[ \t]+run[ \t]+(?:test[ \t]+--|test:vitest[ \t]+--(?:[ \t]+run)?)((?:[ \t]+${TEST_PATH})+)$`,
);
const REGRESSION_STEP = /^Run Windows (?:[\w ]+ )?regressions$/u;
const REGRESSION_STEP_NAME = "Run Windows regressions";
const REGRESSION_CONDITION = "steps.docs-impact.outputs.docs_only != 'true'";
// The shard runner takes its plan and shard ID from the environment only.
const SHARD_INVOCATION = "node .github/scripts/run-in-job.mjs bun run scripts/run-windows-test-list.mjs";
// Test commands in the job that owns the isolated job root run inside the containment launcher.
const CONTAINED_JOB = "windows-permission-tests";
// The tier job runs the plan's tier shards through the same contained regression step.
const TIER_JOB = "windows-tier-tests";
const TEST_JOBS = [CONTAINED_JOB, TIER_JOB];
const PREPARATION_JOB = "windows-native-preparation";
const ARM64_JOB = "windows-arm64-path-kind";
const PACKAGING_JOB = "windows-payload-packaging";
const SCRIPT_TEST_JOB = "windows-script-tests";
const DEV_BOOT_JOB = "windows-dev-boot";
const NATIVE_CAPTURE_JOB = "windows-native-capture-ui";
const VALIDATION_JOBS = {
  [PACKAGING_JOB]: { output: "windows_payload_packaging", selection: "WINDOWS_PACKAGING", result: "WINDOWS_PACKAGING_RESULT" },
  [SCRIPT_TEST_JOB]: { output: "windows_script_tests", selection: "WINDOWS_SCRIPTS", result: "WINDOWS_SCRIPTS_RESULT" },
  [DEV_BOOT_JOB]: { output: "windows_dev_boot", selection: "WINDOWS_DEV_BOOT", result: "WINDOWS_DEV_BOOT_RESULT" },
};
const PATH_KIND_TIMEOUT_MINUTES = 30;
// The condition each contained job's contained steps carry; arm64 steps carry only the job condition.
const CONTAINED_CONDITIONS = new Map([
  [PREPARATION_JOB, REGRESSION_CONDITION],
  [CONTAINED_JOB, REGRESSION_CONDITION],
  [TIER_JOB, REGRESSION_CONDITION],
  [ARM64_JOB, undefined],
  [PACKAGING_JOB, REGRESSION_CONDITION], // Contains both payload packaging commands and their child processes.
  [SCRIPT_TEST_JOB, REGRESSION_CONDITION], // Contains the script test suite and its child processes.
  [DEV_BOOT_JOB, REGRESSION_CONDITION], // Contains the development build and desktop boot smoke.
  [NATIVE_CAPTURE_JOB, REGRESSION_CONDITION], // Contains the development build and the native capture UI specs.
]);
const CONTAINED_JOBS = [...CONTAINED_CONDITIONS.keys()];
const WINDOWS_PLAN_PATH = "${{ runner.temp }}/windows-ci/windows-plan.json";
const PULL_REQUEST_PLAN_DOWNLOAD = "steps.docs-impact.outputs.docs_only != 'true' && github.event_name == 'pull_request' "
  + "&& needs.build.outputs.test_only != 'true'";
const TEST_LINE_RE = /\bbun[ \t]+run[ \t]+test(?::[\w-]+)?(?=[ \t]|$)|\bnode[ \t]+scripts\/test-|[ \t]--test(?:-native)?(?=[ \t]|$)|\brun-windows-test-list\b/u;
const CONTAINED_LINE_RE = new RegExp(String.raw`^[ \t]*${CONTAINED}\S`, "u");

export function windowsRunSteps(workflow) {
  const { jobs, defaults } = parse(workflow);
  return Object.entries(jobs).flatMap(([jobId, job]) => {
    const runners = [job["runs-on"] ?? []].flat();
    if (!runners.some((runner) => /^windows(?:-|$)/i.test(runner))) return [];
    return (job.steps ?? []).flatMap((step, index) => step.run === undefined ? [] : [{
      jobId,
      stepName: step.name,
      name: `${jobId}: ${step.name ?? `step ${index + 1}`}`,
      condition: step.if,
      shell: step.shell ?? job.defaults?.run?.shell ?? defaults?.run?.shell ?? "pwsh",
      run: step.run,
      lines: step.run.trimEnd().split("\n"),
    }]);
  });
}

const CONTAINED_PREFIX_RE = new RegExp(String.raw`^[ \t]*${CONTAINED}`, "u");
// The wrapper finds its step by its exact argv, so arguments must be plain single-spaced tokens.
const PLAIN_TOKEN = String.raw`[\w./:=+-]+`;
const PLAIN_TOKEN_RE = new RegExp(`^${PLAIN_TOKEN}$`, "u");
const PLAIN_INVOCATION_RE = new RegExp(`^${PLAIN_TOKEN}(?: ${PLAIN_TOKEN})*$`, "u");
const POWERSHELL_SHELL_RE = /^(?:pwsh|powershell)(?:\.exe)?(?:\s|$)/i;
const SETUP_COMMAND = "node ave/.github/scripts/isolate-job-home.mjs";
const WRAPPER = ["node", ".github/scripts/run-in-job.mjs"];
const ARM64_BUILD = "node scripts/build-windows-job.mjs --arch arm64 --fixtures";
const X64_JOB_BUILD = "node scripts/build-windows-job.mjs --arch x64 --fixtures";
const X64_RUST_INSTALL = "node .github/scripts/install-windows-path-kind-rust.mjs x64";
const X64_PATH_KIND_BUILD = "node scripts/build-windows-path-kind.mjs --arch x64 --fixture";
const ARM64_RUST_INSTALL = "node .github/scripts/install-windows-path-kind-rust.mjs arm64";
const ARM64_PATH_KIND_BUILD = "node scripts/build-windows-path-kind.mjs --arch arm64 --fixture";
const ARM64_INSTALL = "bun install --frozen-lockfile --ignore-scripts";
const PROBE_BUILD_NAME = "Build Windows job-root diagnostic probe";
const PROBE_BUILD_ID = "windows-job-root-probe-build";
const X64_PROBE_BUILD = "node scripts/build-windows-path-kind.mjs --arch x64 --job-root-probe";
const ARM64_PROBE_BUILD = "node scripts/build-windows-path-kind.mjs --arch arm64 --job-root-probe";
const PROBE_VERIFY = "node scripts/lib/windows-job-root-probe.mjs --verify";
const PROBE_ARTIFACT = "windows-job-root-probe";
const PROBE_ARTIFACT_PATH = "ave/build-evidence/job-root-probe/x64";
// The job-root diagnostic runs only the probe these digests pin: from this job's build, or from the preparation outputs.
const PROBE_BUILD_PINS = Object.freeze({
  AVE_CI_JOB_ROOT_PROBE_RECEIPT_SHA256: `\${{ steps.${PROBE_BUILD_ID}.outputs.receipt_sha256 }}`,
  AVE_CI_JOB_ROOT_PROBE_SHA256: `\${{ steps.${PROBE_BUILD_ID}.outputs.binary_sha256 }}`,
});
const PROBE_PREPARATION_PINS = Object.freeze({
  AVE_CI_JOB_ROOT_PROBE_RECEIPT_SHA256: "${{ needs.windows-native-preparation.outputs.job_root_probe_receipt_sha256 }}",
  AVE_CI_JOB_ROOT_PROBE_SHA256: "${{ needs.windows-native-preparation.outputs.job_root_probe_sha256 }}",
});
const ARM64_GIT_FIXTURE = "node node_modules/vitest/vitest.mjs run test/scripts/install-windows-git.test.ts test/scripts/windows-notification-cleanup.test.ts test/scripts/windows-uninstall-dialog-observer.test.ts --config config/vitest-installer.config.mjs --mode windows-arm64";
const ARM64_TEST = "node scripts/test-windows-path-kind.mjs";
const ARM64_JOB_TEST = "node scripts/test-windows-job.mjs";
const ARM64_SELECTION = "needs.build.outputs.windows_arm64_path_kind";
const ARM64_AGGREGATE = [
  'case "$WINDOWS_ARM64_PATH_KIND:$WINDOWS_ARM64_PATH_KIND_RESULT" in',
  "  true:success|false:skipped) ;;",
  "  *)",
  '    echo "::error::Windows arm64 folder classification selection=$WINDOWS_ARM64_PATH_KIND result=$WINDOWS_ARM64_PATH_KIND_RESULT"',
  "    exit 1",
  "    ;;",
  "esac",
].join("\n");
// After job-root setup every command is a contained manifest invocation or one of these.
const UNCONTAINED_COMMANDS = new Map([
  ["bun install --frozen-lockfile", "installs dependencies; runs no test code"],
  ["node .github/scripts/check-windows-workflow.mjs", "this guard"],
  ...["key", "restore", "seal", "verify-installed", "verify-publication"].map(operation => ["node .github/scripts/windows-preparation-cache.mjs " + operation, "inventories or verifies preparation bytes"]),
  ["node scripts/fetch-uv.mjs", "fetches a pinned tool"],
  ["node .github/scripts/python-archive-cache.mjs", "computes a cache key"],
  [X64_RUST_INSTALL, "installs the pinned compiler and target"],
  [X64_PATH_KIND_BUILD, "builds the classifier and its fixtures"],
  [X64_JOB_BUILD, "builds the containment launcher and its fixtures"],
  ["bun run check:plugin-host-protocol-schema", "regenerates and compares a schema"],
  ["node scripts/fetch-mxc.mjs --target win32-x64", "fetches pinned native payloads"],
  ["node .github/scripts/python-download-mirror.mjs", "downloads an interpreter archive"],
  ["node .github/scripts/restore-windows-ci-inputs.mjs", "restores the native helper artifacts and configures the mirror"],
  ["node ave/.github/scripts/isolate-job-home.mjs --cleanup", "removes the job root"],
]);

/**
 * The contained-step manifest that run-in-job.mjs registers against: one
 * receipt per contained invocation, named from its step and its position.
 */
export function containedSteps(workflow, job = CONTAINED_JOB) {
  if (!CONTAINED_JOBS.includes(job)) throw new Error(`Unknown contained Windows job: ${job}`);
  const expectedCondition = CONTAINED_CONDITIONS.get(job);
  const manifest = [];
  for (const { jobId, name, stepName, condition, lines } of windowsRunSteps(workflow)) {
    if (jobId !== job) continue;
    const slug = (stepName ?? "").toLowerCase().replace(/[^a-z0-9]+/gu, "-").replace(/^-|-$/gu, "");
    let position = 0;
    for (const line of lines) {
      if (!CONTAINED_LINE_RE.test(line)) continue;
      const invocation = line.replace(CONTAINED_PREFIX_RE, "").trim();
      if (!slug) throw new Error(`${name}: a contained step needs a name`);
      if (condition !== expectedCondition) {
        throw new Error(`${name}: a contained step needs ${expectedCondition ? `if: ${expectedCondition}` : "the job condition only"}`);
      }
      if (!PLAIN_INVOCATION_RE.test(invocation)) throw new Error(`${name}: contained invocation needs plain single-spaced arguments: ${invocation}`);
      const id = `${slug}-${++position}`;
      if (manifest.some(step => step.id === id || step.invocation === invocation)) {
        throw new Error(`${name}: duplicate contained invocation: ${invocation}`);
      }
      manifest.push({ id, receipt: `${id}.receipt`, invocation });
    }
  }
  if (manifest.length === 0) throw new Error(`${job}: no contained test steps`);
  return manifest;
}

function windowsRegressionSteps(steps) {
  const regressions = steps.filter(({ jobId, stepName }) =>
    TEST_JOBS.includes(jobId) && REGRESSION_STEP.test(stepName ?? ""));
  for (const { name, condition } of regressions) {
    if (condition !== REGRESSION_CONDITION) {
      throw new Error(`${name}: expected if: ${REGRESSION_CONDITION}; found ${JSON.stringify(condition) ?? "no if condition"}`);
    }
  }
  return regressions;
}

function hasOneRegressionStepPerTestJob(regressions) {
  return regressions.length === TEST_JOBS.length && TEST_JOBS.every(jobId => regressions.filter(step => step.jobId === jobId).length === 1)
    && regressions.every(step => step.stepName === REGRESSION_STEP_NAME && step.run.trim() === SHARD_INVOCATION);
}

/**
 * The suites the Windows regression steps run: every collected suite in the
 * checkout at root, split by the build job's plan across the default shards
 * and, for the selected tiers, the tier shards.
 */
export function windowsRegressionSuites(workflow, root) {
  if (!hasOneRegressionStepPerTestJob(windowsRegressionSteps(windowsRunSteps(workflow)))) {
    throw new Error(`Each Windows test job must run one ${REGRESSION_STEP_NAME} step: ${SHARD_INVOCATION}`);
  }
  return collectedVitestFiles(root);
}

const WORKFLOW_EXECUTABLES = [
  "bun", "node", "powershell.exe",
];
const TEST_COMMAND_NAME_RE = /\.(?:ts|tsx|mjs)$|\.test\./i;
const PARSER_OUTPUT_BYTES_PER_GROUP = 1024 * 1024;
const INSPECT_POWERSHELL_AST = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$inputData = ConvertFrom-Json -InputObject ([Console]::In.ReadToEnd())
function Get-ScopeChain($node) {
  for ($ancestor = $node.Parent; $null -ne $ancestor; $ancestor = $ancestor.Parent) {
    if ($ancestor -is [System.Management.Automation.Language.ScriptBlockAst]) { $ancestor.Extent.StartOffset }
  }
}
$steps = @(foreach ($source in $inputData.steps) {
  $tokens = $null
  $errors = $null
  $ast = [System.Management.Automation.Language.Parser]::ParseInput($source, [ref]$tokens, [ref]$errors)
  @{
    errors = @(foreach ($errorItem in $errors) { "line $($errorItem.Extent.StartLineNumber): $($errorItem.Message)" })
    functions = @($ast.FindAll({ param($node) $node -is [System.Management.Automation.Language.FunctionDefinitionAst] }, $true) |
      ForEach-Object { @{ name = $_.Name; scope = @(Get-ScopeChain $_)[0] } })
    commands = @($ast.FindAll({ param($node) $node -is [System.Management.Automation.Language.CommandAst] }, $true) |
      ForEach-Object { @{ name = $_.GetCommandName(); head = $_.CommandElements[0].Extent.Text
        line = $_.Extent.StartLineNumber; scopes = @(Get-ScopeChain $_)
        text = $_.Extent.Text; redirected = $_.Redirections.Count -gt 0; operator = [string]$_.InvocationOperator
        elements = @(foreach ($element in $_.CommandElements) { @{ text = $element.Extent.Text
          plain = ($element -is [System.Management.Automation.Language.StringConstantExpressionAst] -and
            $element.StringConstantType -eq 'BareWord') -or
            ($element -is [System.Management.Automation.Language.CommandParameterAst] -and $null -eq $element.Argument) } }) } })
  }
})
$offset = 0
$resolutions = @(foreach ($count in $inputData.groupSizes) {
  $seenNames = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
  $resolved = @{
    Cmdlet = [Collections.Generic.List[string]]::new()
    Alias = [Collections.Generic.List[string]]::new()
  }
  $end = $offset + $count
  for (; $offset -lt $end; $offset++) {
    foreach ($command in $steps[$offset].commands) {
      $name = $command.name
      if ($name -and $name -notmatch '[/\\:]' -and $inputData.executableNames -notcontains $name -and $seenNames.Add($name)) {
        # Look up literal names, including punctuation aliases, without enumerating installed commands.
        $info = $ExecutionContext.InvokeCommand.GetCommand($name, 'Cmdlet,Alias')
        if ($info -and $info.Name -eq $name) { $resolved[[string]$info.CommandType].Add($info.Name) }
      }
    }
  }
  @{ cmdlets = $resolved.Cmdlet.ToArray(); aliases = $resolved.Alias.ToArray() }
})
$result = @{ resolutions = $resolutions; steps = $steps }
ConvertTo-Json -InputObject $result -Depth 10 -Compress
`;

export function directCommandProblems(steps) {
  return steps.flatMap(({ jobId, name, lines }) => {
    const commands = lines.filter(line => TEST_INVOCATION_RE.test(line));
    const command = commands[0]?.trim() ?? "";
    const broken = commands.length > 0 && (commands.length !== 1 || !TEST_COMMAND_RE.test(command)
      || (!command.includes("test:vitest") && commands[0] !== lines.at(-1)));
    const problems = broken ? [`${name}: expected one complete direct test command`] : [];
    for (const line of lines) {
      const path = BARE_TEST_PATH_RE.exec(line)?.[0].trim();
      if (path !== undefined) problems.push(`${name}: bare test path ${path}`);
      if (CONTAINED_JOBS.includes(jobId) && TEST_LINE_RE.test(line) && !CONTAINED_LINE_RE.test(line)) {
        problems.push(`${name}: test command runs outside the job containment launcher: ${line.trim()}`);
      }
    }
    return problems;
  });
}

function inspectPowerShell(shell, steps, groupSizes) {
  const env = windowsPowerShellEnv();
  const executable = shell === "powershell" ? windowsPowerShellPath(env) : shell;
  const encoded = Buffer.from(INSPECT_POWERSHELL_AST, "utf16le").toString("base64");
  const maxBuffer = PARSER_OUTPUT_BYTES_PER_GROUP * groupSizes.length;
  const result = spawnSync(executable, ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded], {
    input: JSON.stringify({ steps, groupSizes, executableNames: WORKFLOW_EXECUTABLES }),
    encoding: "utf8", windowsHide: true, timeout: 15_000,
    maxBuffer, env,
  });
  if (result.error?.code === "ENOBUFS") {
    throw new Error(`${shell} parser output exceeded the ${maxBuffer}-byte buffer limit`, { cause: result.error });
  }
  if (result.error?.code === "ETIMEDOUT") {
    const cause = Object.assign(new Error(`Parser deadline elapsed for ${steps.length} steps across ${groupSizes.length} groups`), {
      code: result.error.code, errno: result.error.errno, stdoutBytes: Buffer.byteLength(result.stdout ?? ""),
      stderrBytes: Buffer.byteLength(result.stderr ?? ""),
    });
    throw new Error(`Cannot launch required ${shell} parser`, { cause });
  }
  if (result.error) throw new Error(`Cannot launch required ${shell} parser`, { cause: result.error });
  if (result.status !== 0) throw new Error(`${shell} parser failed: ${result.stderr}`);
  return JSON.parse(result.stdout);
}

function containedCommandProblems(commands, manifest, wrapped, jobId) {
  return commands.flatMap(({ text, line, elements, redirected, operator }) => {
    if (elements[0]?.text !== WRAPPER[0] || elements[1]?.text !== WRAPPER[1]) {
      const arm64Setup = jobId === ARM64_JOB && [ARM64_INSTALL, ARM64_BUILD, ARM64_PATH_KIND_BUILD].includes(text);
      return arm64Setup || UNCONTAINED_COMMANDS.has(text)
        ? [] : [`line ${line}: command runs outside the job containment launcher: ${text}`];
    }
    const invocation = elements.slice(2).map(element => element.text).join(" ");
    if (redirected || operator !== "Unknown" || !elements.every(element => element.plain && PLAIN_TOKEN_RE.test(element.text))
      || !manifest.some(step => step.invocation === invocation)) {
      return [`line ${line}: contained command is not a plain manifest invocation: ${text}`];
    }
    wrapped.push(invocation);
    return [];
  });
}

function inspectPowerShellGroups(groups, inspect = inspectPowerShell) {
  const batches = groups.map(() => []);
  for (const shell of ["pwsh", "powershell"]) {
    const editionGroups = groups.map((steps, index) => ({
      index, steps: steps.filter(step => step.shell.match(/^(pwsh|powershell)(?:\.exe)?(?:\s|$)/i)?.[1].toLowerCase() === shell),
    })).filter(group => group.steps.length > 0);
    const sources = editionGroups.flatMap(group => group.steps.map(step => step.run));
    if (sources.length === 0) continue;
    const { steps, resolutions } = inspect(shell, sources, editionGroups.map(group => group.steps.length));
    if (!Array.isArray(steps) || steps.length !== sources.length
      || !Array.isArray(resolutions) || resolutions.length !== editionGroups.length) {
      throw new Error(`Incomplete ${shell} parser result`);
    }
    let offset = 0;
    for (const [index, group] of editionGroups.entries()) {
      const { cmdlets, aliases } = resolutions[index];
      if (!Array.isArray(cmdlets) || !Array.isArray(aliases)) throw new Error(`Incomplete ${shell} parser result`);
      const knownCommands = new Set([...WORKFLOW_EXECUTABLES, ...cmdlets, ...aliases].map(name => name.toLowerCase()));
      const records = steps.slice(offset, offset + group.steps.length);
      offset += group.steps.length;
      batches[group.index].push({ steps: group.steps, records, knownCommands });
    }
  }
  return batches;
}

export function powerShellCommandProblems(steps, inspect, manifest = [], job = CONTAINED_JOB) {
  return inspectedCommandProblems(steps, inspectPowerShellGroups([steps], inspect)[0], manifest, job);
}

function inspectedCommandProblems(steps, batches, manifest = [], job = CONTAINED_JOB) {
  const failures = [];
  const wrapped = [];
  for (const { steps: editionSteps, records, knownCommands } of batches) {
    for (const [index, { errors, functions, commands }] of records.entries()) {
      const unknownCommands = commands.flatMap(({ name, head, line, scopes }) => {
        const command = name?.toLowerCase();
        if (command && !TEST_COMMAND_NAME_RE.test(command) && (knownCommands.has(command)
          || functions.some(fn => fn.name.toLowerCase() === command && scopes.includes(fn.scope)))) return [];
        return [`line ${line}: unrecognized command ${head}`];
      });
      const contained = editionSteps[index].contained ? containedCommandProblems(commands, manifest, wrapped, job) : [];
      failures.push(...[...errors, ...unknownCommands, ...contained].map(problem => `${editionSteps[index].name}: ${problem}`));
    }
  }
  if (steps.some(step => step.contained)) {
    for (const { id, invocation } of manifest) {
      if (wrapped.filter(entry => entry === invocation).length !== 1) {
        failures.push(`${job}: manifest step ${id} is not exactly one contained command after job-root setup`);
      }
    }
  }
  return failures;
}

// Every run step after job-root setup in the contained job is checked command by command.
function scopeContainedSteps(steps, job) {
  const setup = steps.findIndex(({ run }) => run.trim() === SETUP_COMMAND);
  if (setup < 0) throw new Error(`${job}: no job-root setup step`);
  return steps.map((step, index) => index > setup ? { ...step, contained: true } : step);
}

const PREPARATION_CACHE_PATH = "${{ runner.temp }}/windows-preparation-cache";
const PREPARATION_CACHE_KEY = "${{ steps.windows-preparation-key.outputs.key }}";
const PREPARATION_CACHE_COMMAND = "node .github/scripts/windows-preparation-cache.mjs";
const PREPARATION_CACHE_MAIN_SAVE = REGRESSION_CONDITION + " && github.ref == 'refs/heads/main' && github.event_name != 'pull_request' && env.AVE_WINDOWS_PREP_STORE != '' && env.AVE_WINDOWS_PREP_VERIFIED == 'false'";

function checkPreparationCache(job) {
  const steps = job.steps;
  const find = name => steps.find(step => step.name === name);
  const rust = find("Install the pinned path helper toolchain");
  const key = find("Generate the Windows preparation input manifest");
  const restore = find("Restore Windows preparation outputs");
  const verify = find("Verify Windows preparation outputs or rebuild");
  const build = find("Build Windows job launcher and fixtures");
  const pathKind = find("Build Windows path helper and fixture");
  const seal = find("Seal Windows preparation outputs");
  const cleanup = find("Remove isolated system-volume job directory");
  const publication = find("Verify sealed Windows preparation outputs");
  const save = find("Save Windows preparation outputs");
  const before = (first, second) => first && second && steps.indexOf(first) < steps.indexOf(second);
  const exact = (step, action) => step?.uses?.startsWith("actions/cache/" + action + "@")
    && step.with?.key === PREPARATION_CACHE_KEY && step.with?.path === PREPARATION_CACHE_PATH
    && Object.keys(step.with).length === 2;
  if (rust?.run !== X64_RUST_INSTALL || rust.if !== REGRESSION_CONDITION || rust["working-directory"] !== "ave" || !before(rust, key)) {
    throw new Error("Windows preparation must install its pinned compiler and target before computing the cache key");
  }
  if (key?.id !== "windows-preparation-key" || key.run !== PREPARATION_CACHE_COMMAND + " key"
    || key.if !== REGRESSION_CONDITION || key["working-directory"] !== "ave"
    || !exact(restore, "restore") || restore.id !== "windows-preparation-restore"
    || restore.if !== REGRESSION_CONDITION + " && steps.windows-preparation-key.outputs.key != '' && (github.ref == 'refs/heads/main' || github.event_name == 'pull_request')"
    || !before(key, restore)) {
    throw new Error("Windows preparation needs a generated input key and an exact scoped restore");
  }
  if (verify?.run !== PREPARATION_CACHE_COMMAND + " restore" || verify.if !== REGRESSION_CONDITION
    || verify["working-directory"] !== "ave" || verify.env?.AVE_WINDOWS_PREP_KEY !== PREPARATION_CACHE_KEY
    || verify.env?.AVE_WINDOWS_PREP_EXACT_HIT !== "${{ steps.windows-preparation-restore.outputs.cache-hit }}"
    || !before(restore, verify) || !before(verify, build)
    || build.if !== REGRESSION_CONDITION + " && env.AVE_WINDOWS_PREP_VERIFIED != 'true'") {
    throw new Error("Windows preparation cache must verify or rebuild before any output is used");
  }
  if (!before(build, pathKind) || pathKind.if !== REGRESSION_CONDITION || pathKind["working-directory"] !== "ave"
    || pathKind.shell !== "powershell"
    || pathKind.run?.trim() !== `${X64_PATH_KIND_BUILD}\nif ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }`) {
    throw new Error("Windows preparation must build the Windows path helper on every run");
  }
  const upload = find("Upload the checked Windows native helpers");
  const artifacts = upload?.with?.path?.split(/\r?\n/u).map(line => line.trim()) ?? [];
  for (const name of ["ave-owner-claim.exe", "ave_path_facts.dll", "ave-owner-claim-fixture.exe", "ave-git-arch.exe",
    "ave-notification-cleanup.exe", "ave-notification-cleanup-fixture.exe",
    "ave-uninstall-dialog-observer-fixture.exe", "ave-owner-flow-probe-fixture.exe",
    "ave-uninstall-dialog-probe-fixture.exe",
    "ave-native-test-fixture.exe", "ave-argv-echo-fixture.exe", "ave-mxc-kernel-objects-probe.exe",
    "ave-job-root-probe.exe", "ave-job-root-probe-fixture.exe"]) {
    if (!artifacts.includes(`ave/resources/windows-path-kind/x64/${name}`)) {
      throw new Error(`Windows native preparation must publish ${name} with the producing receipt`);
    }
  }
  for (const name of ["Verify native background process ownership",
    "Verify Windows folder classification"]) {
    const step = find(name);
    if (!before(pathKind, step) || step.if !== REGRESSION_CONDITION || !before(step, seal)) {
      throw new Error("Windows preparation must run its checks on both cold and warm paths: " + name);
    }
  }
  for (const env of [job.env, ...steps.map(step => step.env)]) {
    if (env && ["AVE_WINDOWS_PREP_VERIFIED", "AVE_WINDOWS_PREP_STORE", "AVE_WINDOWS_PREP_RESTORED_DIGEST"].some(name => Object.hasOwn(env, name))) {
      throw new Error("Only the Windows preparation verifier may set the cache state");
    }
  }
  const saveOnlyOnSuccess = "success() && " + PREPARATION_CACHE_MAIN_SAVE;
  // Publication depends on the declared preparation steps through the final digest check.
  const verifiedAfterCleanup = saveOnlyOnSuccess
    + " && steps.windows-preparation-seal.outcome == 'success' && steps.windows-job-cleanup.outcome == 'success'";
  if (seal?.id !== "windows-preparation-seal" || seal.run !== PREPARATION_CACHE_COMMAND + " seal" || seal.if !== PREPARATION_CACHE_MAIN_SAVE
    || seal["working-directory"] !== "ave" || seal.env?.AVE_WINDOWS_PREP_KEY !== PREPARATION_CACHE_KEY
    || cleanup?.id !== "windows-job-cleanup" || cleanup.run !== SETUP_COMMAND + " --cleanup"
    || cleanup.if !== REGRESSION_CONDITION + " && always() && env.AVE_CI_JOB_ROOT != ''"
    || publication?.id !== "windows-preparation-publication" || publication.run !== PREPARATION_CACHE_COMMAND + " verify-publication"
    || publication.if !== verifiedAfterCleanup || publication["working-directory"] !== "ave"
    || publication.env?.AVE_WINDOWS_PREP_KEY !== PREPARATION_CACHE_KEY
    || publication.env?.AVE_WINDOWS_PREP_SEAL_DIGEST !== "${{ steps.windows-preparation-seal.outputs.digest }}"
    || !before(seal, cleanup) || !before(cleanup, publication) || !before(publication, save) || save !== steps.at(-1)
    || !exact(save, "save") || save.if !== saveOnlyOnSuccess + " && steps.windows-preparation-publication.outcome == 'success'") {
    throw new Error("Saving Windows helpers on main requires successful preparation steps through containment cleanup and the final digest check");
  }
}

function checkFirstPreparationLaunch(steps) {
  const firstLaunch = steps.find(step => step.run?.split(/\r?\n/u).some(line => CONTAINED_LINE_RE.test(line)));
  if (firstLaunch?.name !== "Verify native background process ownership"
    || firstLaunch["working-directory"] !== "ave" || firstLaunch.env?.AVE_WINDOWS_PREP_KEY !== PREPARATION_CACHE_KEY
    || firstLaunch.run.trim() !== [
      PREPARATION_CACHE_COMMAND + " verify-installed",
      "if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }",
      "node .github/scripts/run-in-job.mjs node scripts/test-windows-job.mjs",
    ].join("\n")) {
    throw new Error("The first launcher step must rehash installed Windows helpers before executing the launcher");
  }
}

// The native launcher, fixtures and path classifier must come from checked inputs.
const HELPER_EXECUTABLE_RE = /(?:^|[^\w-])(?:ave-job(?:-failure|-query-failure|-policy-reader-test)?|ave-path-kind(?:-hold-fixture)?|ave-path-pin-test|ave-uninstall-dialog-observer-fixture|ave-owner-flow-probe-fixture|ave-uninstall-dialog-probe-fixture|ave-native-test-fixture|ave-argv-echo-fixture|ave-mxc-kernel-objects-probe|ave-job-root-probe(?:-fixture)?)\.exe(?![\w.-])/u;
const EXIT_ON_FAILURE = "if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }";
const HELPER_TRUST = {
  [PREPARATION_JOB]: {
    anchor: PREPARATION_CACHE_COMMAND + " verify-installed",
    what: "rehashing the installed helpers",
  },
  [CONTAINED_JOB]: {
    anchor: "node .github/scripts/restore-windows-ci-inputs.mjs",
    what: "installing the checked helper artifacts",
  },
};
for (const job of [TIER_JOB, PACKAGING_JOB, SCRIPT_TEST_JOB, DEV_BOOT_JOB]) {
  HELPER_TRUST[job] = HELPER_TRUST[CONTAINED_JOB];
}

function executesHelper(line) {
  return CONTAINED_LINE_RE.test(line) || HELPER_EXECUTABLE_RE.test(line);
}

export function checkHelperExecutionOrder(jobId, steps) {
  const trust = HELPER_TRUST[jobId];
  if (!trust) throw new Error(`Unknown contained Windows job: ${jobId}`);
  let anchored = false;
  for (const step of steps) {
    if (step.run === undefined) continue;
    const lines = step.run.trimEnd().split(/\r?\n/u).map(line => line.trim());
    for (const [index, line] of lines.entries()) {
      if (line === trust.anchor) {
        if (anchored) throw new Error(`${jobId}: ${trust.what} must happen once`);
        if (step["working-directory"] !== "ave" || step.if !== REGRESSION_CONDITION
          || (index + 1 < lines.length && lines[index + 1] !== EXIT_ON_FAILURE)) {
          throw new Error(`${jobId}: ${step.name}: ${trust.what} must stop the step when it fails`);
        }
        anchored = true;
      }
      if (executesHelper(line)) {
        if (!anchored) {
          throw new Error(`${jobId}: ${step.name}: executes a restored or cached binary before ${trust.what}: ${line}`);
        }
      }
    }
  }
  if (!anchored) throw new Error(`${jobId}: no step for ${trust.what}`);
}

const JOB_DIGEST_OUTPUTS = {
  job_sha256: "${{ steps.windows-native-verify.outputs.job_sha256 }}",
  job_receipt_sha256: "${{ steps.windows-native-verify.outputs.job_receipt_sha256 }}",
};

function hasJobDigests(step) {
  return step.env?.AVE_WINDOWS_JOB_SHA256 === "${{ needs.windows-native-preparation.outputs.job_sha256 }}"
    && step.env.AVE_WINDOWS_JOB_RECEIPT_SHA256 === "${{ needs.windows-native-preparation.outputs.job_receipt_sha256 }}";
}

// Shards restore the launcher and its fixtures only against the digests the preparation job verified,
// and build no launcher of their own.
function checkJobLauncherDigests(jobs) {
  const preparation = jobs[PREPARATION_JOB];
  const verify = preparation?.steps?.filter(step => step.id === "windows-native-verify");
  if (Object.entries(JOB_DIGEST_OUTPUTS).some(([name, value]) => preparation?.outputs?.[name] !== value)
    || verify?.length !== 1 || verify[0].name !== "Verify native background process ownership") {
    throw new Error(`${PREPARATION_JOB}: must return the launcher digests verified by the installed-helper check`);
  }
  for (const [id, job] of Object.entries(jobs)) {
    if (id === PREPARATION_JOB || id === ARM64_JOB) continue;
    for (const step of job.steps ?? []) {
      if (step.run?.trim() === "node .github/scripts/restore-windows-ci-inputs.mjs" && !hasJobDigests(step)) {
        throw new Error(`${id}: ${step.name}: restoring helpers needs the producing build's job launcher digests`);
      }
      if (/\bbuild-windows-job\b/u.test(step.run ?? "")) {
        throw new Error(`${id}: ${step.name}: only the preparation and arm64 jobs build the job launcher`);
      }
    }
  }
}

function checkArm64PathKindJob(jobs) {
  const arm64 = jobs[ARM64_JOB];
  if (arm64?.["runs-on"] !== "windows-11-arm" || !isDeepStrictEqual(arm64.needs, ["build", PREPARATION_JOB])
    || arm64.if !== "always() && needs.build.result == 'success' && needs.build.outputs.windows_arm64_path_kind == 'true'" || arm64["continue-on-error"] !== undefined
    || jobs.build?.outputs?.windows_arm64_path_kind !==
      "${{ (github.event_name == 'pull_request' && !github.event.pull_request.draft && steps.jobs.outputs.windows_arm64_path_kind == 'true') || " +
      "(github.event_name == 'push' && github.ref == 'refs/heads/main') || " +
      "github.event_name == 'schedule' || github.event_name == 'workflow_dispatch' }}") {
    throw new Error(`${ARM64_JOB}: expected the hosted arm64 runner and the path-kind selection`);
  }
  if (arm64["timeout-minutes"] !== PATH_KIND_TIMEOUT_MINUTES) {
    throw new Error(`${ARM64_JOB}: expected a 30-minute timeout`);
  }
  const [checkout, node, bun, rust, probe, isolate, install, launcher, artifact, test, cleanup] = arm64.steps ?? [];
  if (arm64.steps?.length !== 11
    || !checkout?.uses?.startsWith("actions/checkout@") || checkout.with?.path !== "ave"
    || checkout.with?.["persist-credentials"] !== false
    || !node?.uses?.startsWith("actions/setup-node@") || node.with?.["node-version"] !== "24"
    || node.with?.architecture !== "arm64" || node.with?.["package-manager-cache"] !== false
    || bun?.uses !== "./ave/.github/actions/setup-bun" || bun.with?.["bun-version-file"] !== "ave/.bun-version"
    || rust?.run !== ARM64_RUST_INSTALL
    || probe?.name !== PROBE_BUILD_NAME || probe.id !== PROBE_BUILD_ID
    || probe.run?.trimEnd() !== `${ARM64_PROBE_BUILD}\n${EXIT_ON_FAILURE}`
    || isolate?.run !== SETUP_COMMAND || isolate.shell !== "bash" || !isDeepStrictEqual(isolate.env, PROBE_BUILD_PINS)
    || install?.run !== ARM64_INSTALL || launcher?.run !== ARM64_BUILD
    || artifact?.if !== "needs.windows-native-preparation.result == 'success' && needs.windows-native-preparation.outputs.path_kind_receipt_sha256 != ''"
    || !artifact.uses?.startsWith("actions/download-artifact@")
    || artifact.with?.name !== "windows-native-helpers" || artifact.with?.path !== "ave/resources"
    || test?.env?.AVE_WINDOWS_PATH_KIND_SHA256 !== "${{ needs.windows-native-preparation.outputs.path_kind_sha256 }}"
    || test.env.AVE_WINDOWS_PATH_KIND_RECEIPT_SHA256 !== "${{ needs.windows-native-preparation.outputs.path_kind_receipt_sha256 }}"
    || test.env.AVE_WINDOWS_PATH_KIND_HOLD_FIXTURE_SHA256 !== "${{ needs.windows-native-preparation.outputs.path_kind_hold_fixture_sha256 }}"
    || test?.run?.trimEnd() !== [ARM64_PATH_KIND_BUILD,
      "if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }", `${WRAPPER.join(" ")} ${ARM64_TEST}`,
      "if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }", `${WRAPPER.join(" ")} ${ARM64_JOB_TEST}`,
      "if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }", `${WRAPPER.join(" ")} ${ARM64_GIT_FIXTURE}`].join("\n")
    || [rust, probe, install, launcher, test].some(step => step["working-directory"] !== "ave" || step.shell !== "powershell")
    || cleanup?.run !== `${SETUP_COMMAND} --cleanup` || cleanup.shell !== "powershell" || !isDeepStrictEqual(cleanup.env, PROBE_BUILD_PINS)
    || cleanup.if !== "always() && env.AVE_CI_JOB_ROOT != ''"
    || arm64.steps.some(step => step["continue-on-error"] !== undefined || (step !== cleanup && step !== artifact && step.if !== undefined))) {
    throw new Error(`${ARM64_JOB}: expected arm64 setup, contained path-kind test, job test and job-root cleanup`);
  }
  const aggregate = jobs["build-and-test"];
  const result = aggregate?.steps?.[0];
  const arm64Check = result?.run?.indexOf(ARM64_AGGREGATE) ?? -1;
  if (!Array.isArray(aggregate?.needs) || !aggregate.needs.includes(ARM64_JOB)
    || aggregate.if !== "always()" || aggregate["continue-on-error"] !== undefined || result?.if !== "always()"
    || result.env?.WINDOWS_ARM64_PATH_KIND !== `\${{ ${ARM64_SELECTION} }}`
    || result.env?.WINDOWS_ARM64_PATH_KIND_RESULT !== `\${{ needs.${ARM64_JOB}.result }}`
    || result["continue-on-error"] !== undefined || arm64Check < 0
    || arm64Check >= result.run.indexOf('if [ "$DOCS_ONLY" = "true" ]; then')) {
    throw new Error(`${ARM64_JOB}: expected build-and-test to require the selected arm64 result before the docs-only exit`);
  }
}

// Every contained job verifies the pinned job-root probe before isolation, and setup and cleanup carry the same pins.
function checkJobRootProbeProvisioning(jobs) {
  const preparation = jobs[PREPARATION_JOB];
  const steps = preparation?.steps ?? [];
  const setup = steps.findIndex(step => step.run === SETUP_COMMAND);
  const rust = steps.findIndex(step => step.run === X64_RUST_INSTALL);
  const build = steps.findIndex(step => step.name === PROBE_BUILD_NAME);
  const probe = steps[build];
  const helpers = steps.findIndex(step => step.name === "Upload the checked Windows native helpers");
  const upload = steps[helpers + 1];
  const cleanup = steps.find(step => step.run === `${SETUP_COMMAND} --cleanup`);
  if (preparation?.outputs?.job_root_probe_receipt_sha256 !== PROBE_BUILD_PINS.AVE_CI_JOB_ROOT_PROBE_RECEIPT_SHA256
    || preparation.outputs.job_root_probe_sha256 !== PROBE_BUILD_PINS.AVE_CI_JOB_ROOT_PROBE_SHA256
    || rust < 0 || build <= rust || setup <= build || steps.filter(step => step.name === PROBE_BUILD_NAME).length !== 1
    || probe.id !== PROBE_BUILD_ID || probe.if !== REGRESSION_CONDITION || probe["working-directory"] !== "ave"
    || probe.shell !== "powershell" || probe.run?.trimEnd() !== `${X64_PROBE_BUILD}\n${EXIT_ON_FAILURE}`
    || steps[setup].if !== REGRESSION_CONDITION || !isDeepStrictEqual(steps[setup].env, PROBE_BUILD_PINS)
    || !isDeepStrictEqual(cleanup?.env, PROBE_BUILD_PINS)
    || helpers < 0 || upload?.name !== "Upload the checked Windows job-root diagnostic probe"
    || upload.if !== REGRESSION_CONDITION || !upload.uses?.startsWith("actions/upload-artifact@")
    || !isDeepStrictEqual(upload.with, {
      name: PROBE_ARTIFACT,
      path: `${PROBE_ARTIFACT_PATH}/ave-job-root-probe.exe\n${PROBE_ARTIFACT_PATH}/job-root-probe.build.json\n`,
      "if-no-files-found": "error",
      "retention-days": 1,
    })) {
    throw new Error(`${PREPARATION_JOB}: must build the job-root probe before isolation, pin setup and cleanup to it and upload it`);
  }
  for (const id of [CONTAINED_JOB, TIER_JOB, PACKAGING_JOB, SCRIPT_TEST_JOB, DEV_BOOT_JOB]) {
    const jobSteps = jobs[id]?.steps ?? [];
    const home = jobSteps.findIndex(step => step.run === SETUP_COMMAND);
    const downloads = jobSteps.filter(step => step.with?.name === PROBE_ARTIFACT);
    const verifies = jobSteps.filter(step => step.run === PROBE_VERIFY);
    const [download, verify] = [downloads[0], verifies[0]];
    const last = jobSteps.at(-1);
    if (home < 0 || jobSteps.filter(step => step.run === SETUP_COMMAND).length !== 1
      || downloads.length !== 1 || verifies.length !== 1
      || jobSteps.indexOf(download) >= jobSteps.indexOf(verify) || jobSteps.indexOf(verify) >= home
      || download.if !== REGRESSION_CONDITION || !download.uses?.startsWith("actions/download-artifact@")
      || !isDeepStrictEqual(download.with, { name: PROBE_ARTIFACT, path: PROBE_ARTIFACT_PATH })
      || verify.name !== "Verify the Windows job-root diagnostic probe" || verify.if !== REGRESSION_CONDITION
      || verify["working-directory"] !== "ave" || verify.shell !== "bash" || verify.run !== PROBE_VERIFY
      || !isDeepStrictEqual(verify.env, PROBE_PREPARATION_PINS)
      || jobSteps[home].if !== REGRESSION_CONDITION || !isDeepStrictEqual(jobSteps[home].env, PROBE_PREPARATION_PINS)
      || last?.run !== `${SETUP_COMMAND} --cleanup` || !isDeepStrictEqual(last.env, PROBE_PREPARATION_PINS)) {
      throw new Error(`${id}: must verify the pinned job-root probe before isolation and pin setup and cleanup to it`);
    }
  }
  const scriptTest = jobs[SCRIPT_TEST_JOB].steps.find(step => step.name === "Run script tests");
  if (Object.entries(PROBE_PREPARATION_PINS).some(([name, value]) => scriptTest?.env?.[name] !== value)) {
    throw new Error(`${SCRIPT_TEST_JOB}: the contained script tests must run the pinned job-root probe`);
  }
}

const TIER_SELECTION = "needs.build.outputs.windows_tier_tests == 'true'";
// The native capture UI job restores the prepared helpers, so its selection (which covers renderer-only browser UI changes) also prepares.
const NATIVE_CAPTURE_SELECTION = "needs.build.outputs.windows_native_capture_ui == 'true'";
const TIER_SELECTION_OUTPUT = "${{ !github.event.pull_request.draft && steps.docs-impact.outputs.docs_only != 'true' && steps.tiers.outputs.windows_tiers != '' }}";
const PLAN_UPLOAD_CONDITION = "steps.docs-impact.outputs.docs_only != 'true' && "
  + "(steps.plan.outputs.platform_checks == 'true' || steps.tiers.outputs.windows_tiers != '')";
const TIER_AGGREGATE = 'case "$WINDOWS_TIER_TESTS:$WINDOWS_TIER_RESULT" in\n  true:success|false:skipped) ;;';
const PREPARATION_AGGREGATE = [
  "preparation=$expected",
  'if [ "$WINDOWS_TIER_TESTS" = "true" ]; then preparation=success; fi',
  'if [ "$WINDOWS_NATIVE_CAPTURE_UI" = "true" ]; then preparation=success; fi',
  'if [ "$WINDOWS_PREPARATION_RESULT" != "$preparation" ]; then',
].join("\n");

// A selected Windows tier is prepared, uploaded, run and required even when the platform matrix is skipped.
function checkTierSelection(jobs, tierCondition) {
  const upload = jobs.build?.steps?.filter(step => step.name === "Upload the Windows regression plan");
  const tierJob = jobs[TIER_JOB];
  const aggregate = jobs["build-and-test"];
  const result = aggregate?.steps?.[0];
  if (jobs.build?.outputs?.windows_tier_tests !== TIER_SELECTION_OUTPUT
    || upload?.length !== 1 || upload[0].if !== PLAN_UPLOAD_CONDITION
    || tierJob?.if !== tierCondition || JSON.stringify(tierJob?.needs) !== JSON.stringify(["build", PREPARATION_JOB])
    || !Array.isArray(aggregate?.needs) || !aggregate.needs.includes(TIER_JOB) || !aggregate.needs.includes(PREPARATION_JOB)
    || result?.env?.WINDOWS_TIER_TESTS !== "${{ needs.build.outputs.windows_tier_tests }}"
    || result?.env?.WINDOWS_NATIVE_CAPTURE_UI !== "${{ needs.build.outputs.windows_native_capture_ui }}"
    || result.env.WINDOWS_TIER_RESULT !== `\${{ needs.${TIER_JOB}.result }}`
    || result.env.WINDOWS_PREPARATION_RESULT !== `\${{ needs.${PREPARATION_JOB}.result }}`
    || typeof result.run !== "string" || !result.run.includes(TIER_AGGREGATE) || !result.run.includes(PREPARATION_AGGREGATE)
    || result.run.includes('"$WINDOWS_PREPARATION_RESULT" "$WINDOWS_RESULT"')) {
    throw new Error("The Windows tier shards must follow tier selection through preparation, plan upload and the aggregate");
  }
}

function checkValidationJobs(jobs, prepared) {
  const aggregate = jobs["build-and-test"];
  for (const [id, { output, selection, result }] of Object.entries(VALIDATION_JOBS)) {
    const job = jobs[id];
    const expectedIf = `needs.build.outputs.${output} == 'true' && ${prepared}`;
    if (job?.["runs-on"] !== "windows-2025" || job.if !== expectedIf
      || JSON.stringify(job.needs) !== JSON.stringify(["build", PREPARATION_JOB])
      || !aggregate?.needs?.includes(id)
      || aggregate.steps?.[0]?.env?.[selection] !== `\${{ needs.build.outputs.${output} }}`
      || aggregate.steps?.[0]?.env?.[result] !== `\${{ needs.${id}.result }}`) {
      throw new Error(`${id}: Windows validation must follow job selection and preparation and feed build-and-test`);
    }
    const cleanup = job.steps?.at(-1);
    if (cleanup?.run !== SETUP_COMMAND + " --cleanup"
      || cleanup.if !== REGRESSION_CONDITION + " && always() && env.AVE_CI_JOB_ROOT != ''") {
      throw new Error(`${id}: Windows validation must finish with containment cleanup`);
    }
  }
  const steps = jobs[DEV_BOOT_JOB].steps;
  const install = steps.findIndex(step => step.run === X64_RUST_INSTALL);
  const build = steps.findIndex(step => step.run === "node .github/scripts/run-in-job.mjs bun run build");
  if (install < 0 || build <= install || steps[install].if !== REGRESSION_CONDITION
    || steps[install]["working-directory"] !== "ave") {
    throw new Error(`${DEV_BOOT_JOB}: must install the pinned path helper toolchain before building`);
  }
}

export function checkWindowsWorkflow(workflow, inspect) {
  const { jobs } = parse(workflow);
  checkArm64PathKindJob(jobs);
  const x64 = jobs[PREPARATION_JOB]?.steps?.filter(step => step.name === "Verify Windows folder classification");
  if (x64?.length !== 1 || x64[0]["timeout-minutes"] !== PATH_KIND_TIMEOUT_MINUTES) {
    throw new Error(`${PREPARATION_JOB}: path-kind step expected a 30-minute timeout`);
  }
  const job = jobs[CONTAINED_JOB];
  const platform = "needs.build.outputs.platform_checks == 'true'";
  const prepared = "needs.windows-native-preparation.result == 'success'";
  if (jobs[PREPARATION_JOB]?.if !== `${platform} || ${TIER_SELECTION} || ${NATIVE_CAPTURE_SELECTION}` || jobs[PREPARATION_JOB]?.needs !== "build"
    || job?.if !== `${platform} && ${prepared}`
    || JSON.stringify(job?.needs) !== JSON.stringify(["build", PREPARATION_JOB])) {
    throw new Error("Windows preparation and every shard must follow native platform selection");
  }
  if (jobs[NATIVE_CAPTURE_JOB]?.if !== `${NATIVE_CAPTURE_SELECTION} && ${prepared}`
    || JSON.stringify(jobs[NATIVE_CAPTURE_JOB]?.needs) !== JSON.stringify(["build", PREPARATION_JOB])) {
    throw new Error(`${NATIVE_CAPTURE_JOB}: must follow its own selection and the prepared helpers`);
  }
  const tierJob = jobs[TIER_JOB];
  checkTierSelection(jobs, `${TIER_SELECTION} && ${prepared}`);
  if (jobs.build.outputs.windows_tiers !== "${{ steps.tiers.outputs.windows_tiers }}"
    || [job, tierJob].some(testJob => testJob.env?.AVE_WINDOWS_TEST_TIERS !== "${{ needs.build.outputs.windows_tiers }}")) {
    throw new Error("Windows shards must validate against the build's selected tiers");
  }
  checkValidationJobs(jobs, prepared);
  if (job.env?.AVE_VITEST_MAX_WORKERS !== String(WINDOWS_TEST_WORKERS)) {
    throw new Error(`${CONTAINED_JOB}: worker count must match the Windows planner`);
  }
  // The planner writes the default matrix; each shard refuses a job count other than its plan's.
  const planStep = jobs.build.steps.find(step => step.id === "windows-plan");
  if (jobs.build.outputs.windows_shards !== "${{ steps.windows-plan.outputs.shards }}"
    || !planStep?.run?.startsWith("bun run scripts/plan-windows-tests.ts ")
    || job.env?.AVE_WINDOWS_TEST_SHARDS !== "${{ strategy.job-total }}") {
    throw new Error("The Windows matrix must be the plan's and every shard must check its size");
  }
  for (const [testJob, shards, tier] of [
    [job, "${{ fromJSON(needs.build.outputs.windows_shards) }}", undefined], [tierJob, WINDOWS_TIER_TEST_SHARDS, "tiers"],
  ]) {
    const strategy = testJob?.strategy;
    if (strategy?.["fail-fast"] !== false || Object.keys(strategy.matrix ?? {}).length !== 1
      || JSON.stringify(strategy.matrix.shard) !== JSON.stringify(shards)
      || testJob.env?.AVE_WINDOWS_TEST_SHARD !== "${{ matrix.shard }}" || testJob.env?.AVE_WINDOWS_TEST_TIER !== tier) {
      throw new Error("The Windows test job must run every contained shard");
    }
  }
  for (const id of CONTAINED_JOBS) {
    const contained = jobs[id];
    if (contained?.["continue-on-error"] !== undefined || contained?.steps?.some(step => step["continue-on-error"] !== undefined)) {
      throw new Error(`${id}: contained Windows failures must fail the job`);
    }
  }
  checkPreparationCache(jobs[PREPARATION_JOB]);
  checkJobRootProbeProvisioning(jobs);
  const steps = windowsRunSteps(workflow);
  const regressions = windowsRegressionSteps(steps);
  if (!hasOneRegressionStepPerTestJob(regressions)) {
    throw new Error(`The Windows shard must run every collected suite through one ${REGRESSION_STEP_NAME} step: ${SHARD_INVOCATION}`);
  }
  for (const id of TEST_JOBS) {
    const steps = jobs[id].steps ?? [];
    const download = steps.findIndex(step => step.name === "Download the pull request suite plan"
      && step.if === PULL_REQUEST_PLAN_DOWNLOAD && step.with?.name === "ci-plan" && step.with?.path === "${{ runner.temp }}/ci-plan");
    if (download < 0 || download > steps.findIndex(step => REGRESSION_STEP.test(step.name ?? ""))) {
      throw new Error(`${id}: Windows pull request selection needs the suite plan before its regressions`);
    }
  }
  for (const step of TEST_JOBS.flatMap(id => jobs[id].steps ?? [])) {
    if (!REGRESSION_STEP.test(step.name ?? "")) continue;
    if (Object.hasOwn(step.env ?? {}, "AVE_WINDOWS_TEST_SHARD")) {
      throw new Error(`${step.name}: Windows regression steps must inherit the matrix shard ID`);
    }
    if (step.env?.AVE_WINDOWS_TEST_PLAN !== WINDOWS_PLAN_PATH
      || step.env.AVE_WINDOWS_CI_SUITE_PLAN !== "${{ runner.temp }}/ci-plan/ci-plan.json") {
      throw new Error(`${step.name}: Windows regression steps must use the matrix plan artifact`);
    }
    if (step.env.AVE_WINDOWS_PATH_KIND_SHA256 !== "${{ needs.windows-native-preparation.outputs.path_kind_sha256 }}"
      || step.env.AVE_WINDOWS_PATH_KIND_RECEIPT_SHA256 !== "${{ needs.windows-native-preparation.outputs.path_kind_receipt_sha256 }}"
      || step.env.AVE_WINDOWS_PATH_KIND_HOLD_FIXTURE_SHA256 !== "${{ needs.windows-native-preparation.outputs.path_kind_hold_fixture_sha256 }}") {
      throw new Error(`${step.name}: Windows regression steps must use the producing build's path helper digests`);
    }
    if (!hasJobDigests(step)) {
      throw new Error(`${step.name}: Windows regression steps must use the producing build's job launcher digests`);
    }
  }
  // Matrix copies share this exact template and receive distinct shard IDs.
  const scopes = CONTAINED_JOBS.map(jobId => scopeContainedSteps(steps.filter(step => step.jobId === jobId), jobId));
  const otherSteps = steps.filter(step => !CONTAINED_JOBS.includes(step.jobId));
  const batches = inspectPowerShellGroups([...scopes, otherSteps], inspect);
  const failures = [
    ...directCommandProblems(steps),
    ...CONTAINED_JOBS.flatMap((jobId, index) => [
      ...scopes[index].filter(step => step.contained && !POWERSHELL_SHELL_RE.test(step.shell))
        .map(({ name }) => `${name}: steps after job-root setup need a PowerShell shell`),
      ...inspectedCommandProblems(scopes[index], batches[index], containedSteps(workflow, jobId), jobId),
    ]),
    ...inspectedCommandProblems(otherSteps, batches.at(-1)),
  ];
  if (failures.length) throw new Error(failures.join("\n"));
  checkJobLauncherDigests(jobs);
  const scriptSteps = jobs[SCRIPT_TEST_JOB].steps;
  const scriptInstall = scriptSteps.findIndex(step => step.run === X64_RUST_INSTALL);
  const scriptTest = scriptSteps.findIndex(step => step.name === "Run script tests");
  if (scriptInstall < 0 || scriptTest <= scriptInstall
    || scriptSteps[scriptInstall].if !== REGRESSION_CONDITION || scriptSteps[scriptInstall]["working-directory"] !== "ave"
    || scriptSteps[scriptTest].if !== REGRESSION_CONDITION
    || scriptSteps[scriptTest].run !== [...WRAPPER, "bun", "run", "test:scripts"].join(" ")) {
    throw new Error(`${SCRIPT_TEST_JOB}: must install the pinned path helper toolchain before running the contained script tests`);
  }
  checkFirstPreparationLaunch(jobs[PREPARATION_JOB].steps);
  for (const id of Object.keys(HELPER_TRUST)) checkHelperExecutionOrder(id, jobs[id].steps);
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  checkWindowsWorkflow(readFileSync(new URL("../workflows/ci.yml", import.meta.url), "utf8"));
}
