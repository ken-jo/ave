import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { releaseInventory } from "../../scripts/lib/release-inventory.mjs";
import { recordDraftRequests, requireRehearsalSource, verifyRehearsalAssets } from "../../scripts/release-rehearsal-ci.mjs";

const read = (path) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");
const workflow = parse(read(".github/workflows/build-installers.yml"));
const jobs = workflow.jobs;
const REHEARSAL = ["rehearsal-source", "rehearsal-installers", "rehearsal-smoke", "rehearsal-plan"];
const REPOSITORY = "ken-jo/ave";
const SHA = "1".repeat(40);
const VERSION = "42.0.0";

function evaluate(expression, context, successful = true) {
  if (expression === undefined) return successful;
  const tokens = expression.match(/&&|\|\||==|!=|!|[()]|'[^']*'|[\w.-]+/gu);
  assert.equal(tokens.join(""), expression.replace(/\s/gu, ""));
  let index = 0;
  let explicitStatus = false;
  function readValue() {
    const token = tokens[index++];
    if (token === "!") return !readValue();
    if (token === "(") {
      const result = disjunction();
      assert.equal(tokens[index++], ")");
      return result;
    }
    if (tokens[index] === "(") {
      assert.ok(["always", "cancelled"].includes(token));
      index += 1;
      assert.equal(tokens[index++], ")");
      explicitStatus = true;
      return token === "always" || context.cancelled;
    }
    if (token.startsWith("'")) return token.slice(1, -1);
    return token.split(".").reduce((value, key) => value?.[key], context) ?? "";
  }
  function comparison() {
    const value = readValue();
    const operator = tokens[index];
    if (operator !== "==" && operator !== "!=") return value;
    index += 1;
    const other = readValue();
    return operator === "==" ? value === other : value !== other;
  }
  function conjunction() {
    let value = comparison();
    while (tokens[index] === "&&") {
      index += 1;
      const other = comparison();
      value = value && other;
    }
    return value;
  }
  function disjunction() {
    let value = conjunction();
    while (tokens[index] === "||") {
      index += 1;
      const other = conjunction();
      value = value || other;
    }
    return value;
  }
  const value = disjunction();
  assert.equal(index, tokens.length);
  return Boolean(value && (successful || explicitStatus));
}

const sourceEnv = {
  GITHUB_REPOSITORY: REPOSITORY, GITHUB_EVENT_NAME: "workflow_dispatch",
  INSTALLER_SCOPE: "release-rehearsal", GITHUB_REF: "refs/heads/main",
  GITHUB_REF_PROTECTED: "true", GITHUB_SHA: SHA, SKIP_CODE_SIGN: "true", CANDIDATE_VERSION: VERSION,
};

function graph(event, ref, { scope, protectedRef = true, version = VERSION, sign = "true", devBuild = true,
  head = SHA, smoke = "success", profile = "success", devPlan = "success", installers = "success", cancelled = false } = {}) {
  const refType = ref.startsWith("refs/tags/") ? "tag" : "branch";
  if (!Object.hasOwn(workflow.on, event) || (event === "push" && refType !== "tag")) return {};
  const context = {
    github: { event_name: event, ref, ref_type: refType },
    inputs: event === "workflow_dispatch" ? { installer_scope: scope ?? workflow.on.workflow_dispatch.inputs.installer_scope.default } : {},
    cancelled, needs: {},
  };
  const outcomes = {};
  function visit(id) {
    if (Object.hasOwn(outcomes, id)) return outcomes[id];
    const job = jobs[id];
    const dependencies = [job.needs ?? []].flat();
    const needs = Object.fromEntries(dependencies.map((name) => [name, {
      result: visit(name), outputs: name === "dev-plan" && outcomes[name] === "success" ? { build: String(devBuild) } : {},
    }]));
    const active = evaluate(job.if, { ...context, needs }, Object.values(needs).every(({ result }) => result === "success") && !cancelled);
    let result = active ? "success" : "skipped";
    if (active && id === "release-profile") result = event === "push" && !protectedRef ? "failure" : profile;
    if (active && id === "dev-plan") result = devPlan;
    if (active && id === "installers") result = installers;
    if (active && id === "rehearsal-source") {
      try {
        requireRehearsalSource({ ...sourceEnv, GITHUB_EVENT_NAME: event, GITHUB_REF: ref, GITHUB_REF_PROTECTED: String(protectedRef),
          CANDIDATE_VERSION: version, SKIP_CODE_SIGN: sign }, head, "1.2.3");
      } catch {
        result = "failure";
      }
    }
    if (active && id === "rehearsal-smoke") result = smoke;
    if (active && id === "installer-gate") {
      const eligible = job.steps.filter((step) => evaluate(step.if, context));
      assert.equal(eligible.length, 1);
      const [step] = eligible;
      const env = { GITHUB_EVENT_NAME: event, INSTALLER_SCOPE: context.inputs.installer_scope ?? "" };
      for (const [key, expression] of Object.entries(step.env)) {
        const match = /^\$\{\{ needs\.([\w-]+)\.(result|outputs\.build) \}\}$/u.exec(expression);
        if (match) env[key] = match[2] === "result" ? needs[match[1]].result : needs[match[1]].outputs.build ?? "";
      }
      const check = spawnSync("bash", ["-c", step.run], { env: { ...process.env, ...env }, encoding: "utf8" });
      assert.ifError(check.error);
      result = check.status === 0 ? "success" : "failure";
    }
    outcomes[id] = result;
    return result;
  }
  for (const id of Object.keys(jobs)) visit(id);
  return outcomes;
}

const MAIN = "refs/heads/main";
const TAG = "refs/tags/v1.2.3";
const BRANCH = "refs/heads/topic";
const REHEARSE = { scope: "release-rehearsal" };

test("a rejected rehearsal cannot replace a pending dev run or cancel a running legacy run", () => {
  const { group, "cancel-in-progress": cancelInProgress } = workflow.concurrency;
  function groupFor(event, ref, scope) {
    return group.replace(/\$\{\{ (.*?) \}\}/gu, (_match, expression) => {
      if (expression === "github.ref") return ref;
      const [, condition, suffix] = /^(.*?) && '([^']+)' \|\| ''$/u.exec(expression);
      return evaluate(condition, { github: { event_name: event }, inputs: { installer_scope: scope } }) ? suffix : "";
    }).toLowerCase();
  }

  const legacyMain = "build-installers-refs/heads/main";
  assert.equal(cancelInProgress, false);
  assert.equal(groupFor("push", TAG), `build-installers-${TAG}`);
  assert.equal(groupFor("schedule", MAIN), legacyMain);
  assert.equal(groupFor("workflow_dispatch", MAIN, "dev"), legacyMain);
  assert.equal(groupFor("workflow_dispatch", MAIN, "all"), legacyMain);
  assert.equal(groupFor("workflow_dispatch", MAIN, "windows-disposable"), legacyMain);

  const running = { event: "workflow_dispatch", scope: "all" };
  const pending = { event: "schedule" };
  const rejected = { event: "workflow_dispatch", scope: REHEARSE.scope };
  const groups = new Map();
  for (const run of [running, pending, rejected]) {
    const key = groupFor(run.event, MAIN, run.scope);
    const current = groups.get(key);
    groups.set(key, current ? { running: current.running, pending: run } : { running: run });
  }
  assert.deepEqual(groups.get(legacyMain), { running, pending });
  assert.notEqual(groupFor("workflow_dispatch", TAG, REHEARSE.scope), groupFor("push", TAG));
  assert.equal(graph(rejected.event, MAIN, { ...REHEARSE, version: "" })["rehearsal-source"], "failure");
});

const rows = [
  ["protected tag push", "push", TAG, {}, ["release-profile", "installers", "publish-release", "publish-r2", "installer-gate"]],
  ["unprotected tag push", "push", TAG, { protectedRef: false }, [], ["release-profile", "installer-gate"]],
  ["invalid tag profile", "push", TAG, { profile: "failure" }, [], ["release-profile", "installer-gate"]],
  ["failed real installer", "push", TAG, { installers: "failure" }, ["release-profile"], ["installers", "installer-gate"]],
  ["branch push", "push", MAIN, {}, []],
  ["pull request", "pull_request", "refs/pull/12/merge", {}, []],
  ["main schedule with work", "schedule", MAIN, {}, ["release-profile", "dev-plan", "dev-installers", "publish-r2", "installer-gate"]],
  ["main schedule without work", "schedule", MAIN, { devBuild: false }, ["release-profile", "dev-plan", "installer-gate"]],
  ["schedule on a foreign ref", "schedule", BRANCH, {}, ["release-profile"], ["installer-gate"]],
  ["default dispatch", "workflow_dispatch", MAIN, {}, ["release-profile", "installers", "installer-gate"]],
  ["all on an unprotected branch", "workflow_dispatch", BRANCH, { scope: "all", protectedRef: false }, ["release-profile", "installers", "installer-gate"]],
  ["all on a tag dispatch", "workflow_dispatch", TAG, { scope: "all" }, ["release-profile", "installers", "installer-gate"]],
  ["disposable dispatch", "workflow_dispatch", MAIN, { scope: "windows-disposable" }, ["release-profile", "installers", "installer-gate"]],
  ["dev dispatch with work", "workflow_dispatch", MAIN, { scope: "dev" }, ["release-profile", "dev-plan", "dev-installers", "publish-r2", "installer-gate"]],
  ["dev dispatch without work", "workflow_dispatch", MAIN, { scope: "dev", devBuild: false }, ["release-profile", "dev-plan", "installer-gate"]],
  ["failed dev plan", "workflow_dispatch", MAIN, { scope: "dev", devPlan: "failure" }, ["release-profile"], ["dev-plan", "installer-gate"]],
  ["dev on a foreign branch", "workflow_dispatch", BRANCH, { scope: "dev" }, ["release-profile"], ["installer-gate"]],
  ["dev on a tag dispatch", "workflow_dispatch", TAG, { scope: "dev" }, ["release-profile"], ["installer-gate"]],
  ["unknown dispatch scope", "workflow_dispatch", MAIN, { scope: "unknown" }, ["release-profile"], ["installer-gate"]],
  ["valid protected-main rehearsal", "workflow_dispatch", MAIN, REHEARSE, [...REHEARSAL, "installer-gate"]],
  ["rehearsal on a tag dispatch", "workflow_dispatch", TAG, REHEARSE, [], ["rehearsal-source", "installer-gate"]],
  ["rehearsal on a foreign branch", "workflow_dispatch", BRANCH, REHEARSE, [], ["rehearsal-source", "installer-gate"]],
  ["rehearsal on unprotected main", "workflow_dispatch", MAIN, { ...REHEARSE, protectedRef: false }, [], ["rehearsal-source", "installer-gate"]],
  ["rehearsal missing a version", "workflow_dispatch", MAIN, { ...REHEARSE, version: "" }, [], ["rehearsal-source", "installer-gate"]],
  ["rehearsal with a non-increasing version", "workflow_dispatch", MAIN, { ...REHEARSE, version: "1.2.3" }, [], ["rehearsal-source", "installer-gate"]],
  ["rehearsal with a malformed version", "workflow_dispatch", MAIN, { ...REHEARSE, version: "42.0.0-rc.1" }, [], ["rehearsal-source", "installer-gate"]],
  ["rehearsal requesting signing", "workflow_dispatch", MAIN, { ...REHEARSE, sign: "false" }, [], ["rehearsal-source", "installer-gate"]],
  ["rehearsal with the wrong checkout", "workflow_dispatch", MAIN, { ...REHEARSE, head: "2".repeat(40) }, [], ["rehearsal-source", "installer-gate"]],
  ["rehearsal with a failed macOS launch", "workflow_dispatch", MAIN, { ...REHEARSE, smoke: "failure" },
    ["rehearsal-source", "rehearsal-installers"], ["rehearsal-smoke", "installer-gate"]],
  ["rehearsal with cancelled smoke", "workflow_dispatch", MAIN, { ...REHEARSE, smoke: "cancelled" },
    ["rehearsal-source", "rehearsal-installers"], ["installer-gate"], ["rehearsal-smoke"]],
  ["tag push ignores dispatch scope", "push", TAG, REHEARSE, ["release-profile", "installers", "publish-release", "publish-r2", "installer-gate"]],
  ["schedule ignores dispatch scope", "schedule", MAIN, REHEARSE, ["release-profile", "dev-plan", "dev-installers", "publish-r2", "installer-gate"]],
];

for (const [name, event, ref, opts, success, failure = [], cancelled = []] of rows) {
  test(name, () => {
    const result = graph(event, ref, opts);
    if (name === "pull request" || name === "branch push") assert.deepEqual(result, {});
    else {
      const expected = Object.fromEntries(Object.keys(jobs).map((id) => [id,
        success.includes(id) ? "success" : failure.includes(id) ? "failure" : cancelled.includes(id) ? "cancelled" : "skipped",
      ]));
      assert.deepEqual(result, expected);
    }
  });
}

test("keeps tag, dev and ordinary dispatch job definitions byte-equivalent within their routes", () => {
  // Digests of the pre-rehearsal parsed job bodies, including the exact command
  // strings, step predicates, environments, permissions, actions and matrices.
  // Job predicates and the aggregate's dependency list are exercised above.
  const baseline = {
    "release-profile": "fc19e94eba334ba144178e8f956bc3571f4dad715fa6e76151899005f33dd45d",
    "dev-plan": "ef437b7abffd0f9e1c34d2272d06cf76b44462e26840ff92149822cb6c05df3f",
    installers: "e0047bcaf323a20432722fc3e401004e8bbe760d180f3b860e7087dbe5bfc083",
    "dev-installers": "d684b894da81454720daede937535fb798a483a5b16001d3cef5ddd62205221b",
    "publish-release": "67a4d434ca276bf7d4580063ead2b39cac92b5864b805c1bbdfbbbcd25c05449",
    "publish-r2": "78c70bb9064f0c62144504a173f1735b1fae1dfe7e82603b22c571cb9121f6a0",
    "installer-gate": "e6144d6f505ddb0135ef070fba605a2e8703ec5f549fd7271c393a3c30d9db10",
  };
  for (const [id, digest] of Object.entries(baseline)) {
    const { if: _condition, needs: _needs, ...definition } = structuredClone(jobs[id]);
    if (id === "installer-gate") {
      const [step] = definition.steps;
      delete step.if;
      definition.steps = [step];
    }
    assert.equal(createHash("sha256").update(JSON.stringify(definition)).digest("hex"), digest, id);
  }
});

test("keeps reachable rehearsal actions and artifacts scoped to read-only and this run", () => {
  const allowed = new Set([
    "actions/checkout", "actions/setup-node", "actions/upload-artifact", "actions/download-artifact",
    "actions/cache/restore", "actions/cache", "./.github/actions/setup-bun", "./.github/actions/package-linux",
    "./.github/actions/windows-nsis-smoke", "./.github/actions/scope-builder-cache",
  ]);
  const seenRoutes = new Set();
  function inspect(steps, context) {
    for (const step of steps.filter((item) => evaluate(item.if, context))) {
      assert.equal(step["continue-on-error"], undefined);
      assert.equal(step["timeout-minutes"], undefined);
      assert.doesNotMatch(JSON.stringify(step), /secrets\.|aws-cli|--prune-dev|--check-dev|git (?:push|tag)|action-gh-release/iu);
      if (step.run?.includes("scripts/upload-release-r2.mjs")) {
        const invocation = step.run.split("\n").filter((line) => line.includes("scripts/upload-release-r2.mjs"));
        assert.deepEqual(invocation, ['node scripts/upload-release-r2.mjs --dir release-staging --tag "$virtualTag" --dry-run > rehearsal-plan/r2-dry-run.json']);
      }
      if (step.run?.includes("scripts/build-installers.mjs")) {
        const installArch = context.matrix.arch;
        const command = spawnSync("bash", ["-c", `
          node() {
            if [ "$1" = -p ]; then printf '%s' "$INSTALLER_ARCH"
            else printf '%s\\n' "$@"; fi
          }
          ${step.run}
        `], { encoding: "utf8", env: { ...process.env,
          GITHUB_EVENT_NAME: "workflow_dispatch", INSTALLER_ARCH: installArch,
          INSTALLER_TARGET: context.matrix.target, DEV_VERSION: context.inputs?.["dev-version"] ?? "",
          SKIP_CODE_SIGN: context.inputs?.["skip-code-sign"] ?? "",
        } });
        assert.equal(command.status, 0, command.stderr);
        const args = command.stdout.trim().split(/\r?\n/u);
        assert.ok(args.includes("--skip-code-sign"));
        assert.equal(args[args.indexOf("--publish") + 1], "never");
        assert.ok(!args.some((arg) => ["--dev-version", "--fast"].includes(arg)));
      }
      if (!step.uses) continue;
      const action = step.uses.split("@")[0];
      seenRoutes.add(action);
      assert.ok(allowed.has(action), action);
      assert.notEqual(action, "actions/cache");
      if (action === "actions/checkout") {
        assert.equal(step.with["persist-credentials"], false);
        assert.equal(step.with.ref, `\${{ github.sha }}`);
      }
      if (action === "actions/setup-node") assert.equal(step.with["package-manager-cache"], false);
      if (action === "actions/download-artifact" || action === "actions/upload-artifact") {
        assert.match(step.with.name, /^ave-rehearsal-/u);
        assert.ok(Object.keys(step.with).every((key) => ["name", "path", "if-no-files-found", "retention-days"].includes(key)));
      }
      if (step.uses.startsWith("./")) {
        const composite = parse(read(`${step.uses.slice(2)}/action.yml`));
        assert.equal(composite.runs.using, "composite");
        inspect(composite.runs.steps, { ...context, inputs: step.with ?? {} });
      }
    }
  }
  for (const id of REHEARSAL) {
    const job = jobs[id];
    assert.equal(job["timeout-minutes"], undefined);
    assert.deepEqual(job.permissions, { contents: "read" });
    assert.equal(job.environment, undefined);
    assert.doesNotMatch(JSON.stringify(job), /secrets\.|AWS_|R2_ACCESS_KEY/iu);
    for (const matrix of job.strategy?.matrix.include ?? [{ target: "linux" }]) {
      inspect(job.steps, { matrix, github: { event_name: "workflow_dispatch" },
        runner: { os: matrix.target === "win" ? "Windows" : "Linux" },
        steps: { payload: { outcome: "success" }, host: { outputs: { arch: "aarch64" } } },
        cancelled: false,
      });
    }
  }
  assert.deepEqual(jobs["rehearsal-installers"].strategy.matrix, jobs.installers.strategy.matrix);
  assert.deepEqual([...seenRoutes].sort(), [...allowed].filter((action) => action !== "actions/cache").sort());
  assert.deepEqual(jobs["rehearsal-plan"].needs, ["rehearsal-source", "rehearsal-installers", "rehearsal-smoke"]);
  assert.deepEqual(graph("workflow_dispatch", MAIN, { ...REHEARSE, cancelled: true })["installer-gate"], "failure");
});

test("keeps exact-payload smoke required and preserves its failure evidence", () => {
  const job = jobs["rehearsal-smoke"];
  const steps = job.steps;
  assert.equal(job.strategy.matrix.include.find(({ target }) => target === "linux").os, "ubuntu-24.04");
  const download = steps.findIndex((item) => item.with?.path === "rehearsal-assets");
  const verify = steps.findIndex((item) => item.run?.includes("verify-assets"));
  const payload = steps.findIndex((item) => item.id === "payload");
  const smoke = steps.findIndex((item) => item.run?.includes("smoke \"$INSTALLER_TARGET\""));
  const escapeGate = steps.findIndex((item) => item.run?.includes("escape \"$INSTALLER_TARGET\""));
  const nsis = steps.findIndex((item) => item.uses === "./.github/actions/windows-nsis-smoke");
  const pass = steps.findIndex((item) => item.run?.includes("pass \"$INSTALLER_TARGET\""));
  assert.ok(
    download >= 0 && download < verify && verify < payload && payload < nsis
      && nsis < smoke && smoke < escapeGate && escapeGate < pass,
    "verify the installer and run NSIS before either packaged launch",
  );
  assert.equal(steps[smoke].if, undefined);
  assert.equal(steps[pass].if, undefined);
  assert.match(steps[nsis].env.AVE_REHEARSAL_INSTALLER, /^rehearsal-assets\/files\//u);
  assert.equal(steps.find((item) => item.with?.name?.endsWith("-diagnostics")).if, "always()");
  const launcher = read(".github/scripts/release-rehearsal-smoke.sh");
  assert.match(launcher, /hdiutil attach -readonly/u);
  assert.match(launcher, /ditto "\$layout\/dmg\/Ave\.app" "\$mac_app"/u);
  assert.doesNotMatch(launcher, /codesign.*(?:--sign|-s)\s|continue-on-error/u);
  assert.match(launcher, /--release-dir "\$layout\/deb"/u);
  assert.match(launcher, /--appimage "\$image"/u);
  assert.match(launcher, /unset GH_TOKEN GITHUB_TOKEN/u);
  assert.match(launcher, /unshare --net/u);
  const source = jobs["rehearsal-source"].steps;
  const input = source.findIndex((step) => step.id === "source");
  const collision = source.findIndex((step) => step.run?.includes("/git/ref/tags/"));
  const install = source.findIndex((step) => step.run?.includes("bun install"));
  assert.ok(input < collision && collision < install);
  assert.match(source[collision].run, /--request GET/u);
  assert.equal(source[collision].env.GH_TOKEN, `\${{ github.token }}`);
  assert.match(source[collision].run, /status "\/releases\/tags\/\$tag"/u);
  assert.doesNotMatch(source[collision].run, /--(?:max-time|retry-max-time|connect-timeout)\b/u);
  const summary = jobs["rehearsal-plan"].steps.find((step) => step.run?.includes("GITHUB_STEP_SUMMARY"));
  assert.match(summary.run, /jq .*\.collisions\.draftVisibility.*publication\.json >> "\$GITHUB_STEP_SUMMARY"/u);
});

test("requires successful NSIS validation before running the Windows escapeGate gate", () => {
  const steps = jobs["rehearsal-smoke"].steps;
  const nsis = steps.find((step) => step.uses === "./.github/actions/windows-nsis-smoke");
  const escapeGate = steps.find((step) => step.run?.includes('escape "$INSTALLER_TARGET"'));
  const context = {
    matrix: { target: "win" },
    steps: { payload: { outcome: "success" }, [nsis.id]: { outcome: "failure" } },
    cancelled: false,
  };
  assert.equal(evaluate(nsis.if, context), true);
  context.steps.payload.outcome = "failure";
  assert.equal(evaluate(nsis.if, context), false);
  context.steps.payload.outcome = "success";
  assert.equal(evaluate(escapeGate.if, context, false), false);
  context.steps[nsis.id].outcome = "success";
  assert.equal(evaluate(escapeGate.if, context, false), true);
  for (const target of ["mac", "linux"]) {
    context.matrix.target = target;
    context.steps[nsis.id].outcome = "skipped";
    assert.equal(evaluate(nsis.if, context), false);
    assert.equal(evaluate(escapeGate.if, context, false), true);
  }
});

test("uses the hosted NSIS composite without changing Windows networking", () => {
  const steps = jobs["rehearsal-smoke"].steps;
  const ci = parse(read(".github/workflows/ci.yml"));
  const action = "./.github/actions/windows-nsis-smoke";
  const nsis = steps.find((step) => step.uses === action);
  const hosted = ci.jobs["windows-nsis-smoke"].steps.find((step) => step.uses === action);
  assert.ok(nsis && hosted);
  assert.deepEqual(nsis.with, hosted.with);
  assert.match(nsis.env.AVE_REHEARSAL_INSTALLER, /^rehearsal-assets\/files\//u);
  assert.equal(nsis.env.AVE_TELEMETRY, "off");
  assert.equal(nsis.env.AVE_MARKETPLACE_UPDATE_CHECK, "false");
  for (const source of [
    ...REHEARSAL.map((id) => JSON.stringify(jobs[id].steps)),
    read(".github/actions/windows-nsis-smoke/action.yml"),
    read(".github/scripts/release-rehearsal-smoke.sh"),
    read("scripts/smoke-windows-nsis-installer.mjs"),
  ]) {
    assert.doesNotMatch(source, /\b(?:New-NetFirewallRule|netsh|windows-network)\b/iu);
  }
  assert.equal(existsSync(new URL("../../.github/scripts/release-rehearsal-windows-network.ps1", import.meta.url)), false);
});

test("preserves rehearsal NSIS uninstall diagnostics", () => {
  const installer = read("scripts/smoke-windows-nsis-installer.mjs");
  assert.match(installer, /pass failed before cleanup: \$\{error\.message\}/u);
  assert.match(installer, /reportRehearsalUninstall\("uninstall-before"\)/u);
  assert.match(installer, /reportRehearsalUninstall\("uninstall-after"\)/u);
  assert.match(installer, /Get-Process -Name Runner\.Listener, Runner\.Worker/u);
  assert.match(installer, /const time = new Date\(\)\.toISOString\(\)/u);
  assert.match(installer, /\$\{time\} \$\{phase\}:/u);
});

test("selects the matrix architecture for the audited DMG bundle", () => {
  const job = jobs["rehearsal-smoke"];
  assert.equal(job.strategy.matrix.include.find(({ target }) => target === "mac").arch, "arm64");
  assert.equal(job.env.INSTALLER_ARCH, `\${{ matrix.arch }}`);
  const launcher = read(".github/scripts/release-rehearsal-smoke.sh");
  assert.match(launcher, /mac_app="\$layout\/mac-\$INSTALLER_ARCH\/Ave\.app"/u);
  assert.match(launcher, /verify-macos-package-arch\.mjs "\$mac_app" --skip-code-sign/u);
});

test("downloads the Windows producer receipt without rebuilding helpers", () => {
  const name = "ave-rehearsal-win-helper-receipt";
  const upload = jobs["rehearsal-installers"].steps.find((step) => step.with?.name === name);
  const download = jobs["rehearsal-smoke"].steps.find((step) => step.with?.name === name);
  assert.equal(upload?.if, "matrix.target == 'win'");
  assert.equal(download?.if, "matrix.target == 'win'");
  assert.equal(upload.with.path, "resources/windows-path-kind/x64/ave-path-kind.exe.build.json");
  assert.equal(download.with.path, "rehearsal-helper-receipt");
  const recovery = "ave-rehearsal-win-notification-recovery";
  const recoveryUpload = jobs["rehearsal-installers"].steps.find((step) => step.with?.name === recovery);
  const recoveryDownload = jobs["rehearsal-smoke"].steps.find((step) => step.with?.name === recovery);
  assert.equal(recoveryUpload?.if, "matrix.target == 'win'");
  assert.equal(recoveryUpload.with.path, "build-evidence/notification-recovery/x64");
  assert.equal(recoveryDownload?.if, "matrix.target == 'win'");
  const nsis = jobs["rehearsal-smoke"].steps.find((step) => step.uses === "./.github/actions/windows-nsis-smoke");
  assert.equal(nsis.env.AVE_REHEARSAL_WINDOWS_HELPER_RECEIPT, "rehearsal-helper-receipt/ave-path-kind.exe.build.json");
  assert.equal(nsis.env.AVE_REHEARSAL_WINDOWS_NOTIFICATION_RECOVERY, recoveryDownload.with.path);
  assert.match(read(".github/scripts/release-rehearsal-smoke.sh"), /export AVE_REHEARSAL_WINDOWS_HELPER_RECEIPT="\$PWD\/rehearsal-helper-receipt\/ave-path-kind\.exe\.build\.json"/u);
});

test("macOS rehearsal launches both checks directly with the tag arguments", (t) => {
  if (process.platform === "win32") return t.skip("requires a POSIX shell");
  const fixture = realpathSync(mkdtempSync(join(tmpdir(), "rehearsal-mac-")));
  t.after(() => rmSync(fixture, { recursive: true, force: true }));
  const wrapperTrace = join(fixture, "wrappers");
  for (const wrapper of ["sudo", "pfctl", "sandbox-exec"]) {
    writeFileSync(join(fixture, wrapper), '#!/bin/bash\nprintf "%s\\n" "$0" >> "$WRAPPER_TRACE"\nexit 99\n', { mode: 0o700 });
  }
  writeFileSync(join(fixture, "node"), '#!/bin/bash\nprintf "%s\\n" "$@"\nexit 7\n', { mode: 0o700 });
  const launcher = fileURLToPath(new URL("../../.github/scripts/release-rehearsal-smoke.sh", import.meta.url));
  const tagSteps = jobs.installers.steps;
  const env = { PATH: `${fixture}:/usr/bin:/bin`, BASH_ENV: "/dev/null", HOME: fixture, WRAPPER_TRACE: wrapperTrace };
  for (const [phase, stepName] of [["smoke", "Smoke launch packaged app"], ["escape", "Packaged escape gate"]]) {
    const tag = spawnSync("/bin/bash", ["--noprofile", "--norc", "-c", tagSteps.find(({ name }) => name === stepName).run], {
      cwd: fixture,
      encoding: "utf8",
      env: { ...env, INSTALLER_TARGET: "mac" },
    });
    const rehearsal = spawnSync("/bin/bash", [launcher, phase, "mac"], {
      cwd: fixture,
      encoding: "utf8",
      env: { ...env, RUNNER_ENVIRONMENT: "github-hosted" },
    });
    assert.equal(tag.status, 7, tag.stderr);
    assert.equal(rehearsal.status, tag.status, rehearsal.stderr);
    assert.deepEqual(rehearsal.stdout.trimEnd().split("\n"), [
      ...tag.stdout.trimEnd().split("\n"),
      "--release-dir", join(fixture, "rehearsal-layout"),
    ]);
  }
  assert.equal(existsSync(wrapperTrace), false);
  assert.doesNotMatch(read(".github/scripts/release-rehearsal-smoke.sh"), /\b(?:sandbox-exec|pfctl)\b/u);
});

test("rejects malformed source identity and binds artifacts and gate evidence to the patch", async (t) => {
  assert.equal(requireRehearsalSource(sourceEnv, SHA, "1.2.3"), VERSION);
  for (const field of ["GITHUB_EVENT_NAME", "GITHUB_REPOSITORY", "INSTALLER_SCOPE", "GITHUB_SHA", "SKIP_CODE_SIGN"]) {
    assert.throws(() => requireRehearsalSource({ ...sourceEnv, [field]: "invalid" }, SHA, "1.2.3"));
  }
  assert.throws(() => requireRehearsalSource({ ...sourceEnv, CANDIDATE_VERSION: "42.0.0\n" }, SHA, "1.2.3"));
  const root = mkdtempSync(join(tmpdir(), "rehearsal-receipts-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, "assets");
  const gate = join(root, "passed.json");
  mkdirSync(join(dir, "files"), { recursive: true });
  const pkg = JSON.parse(read("package.json"));
  const inventory = releaseInventory({ packageJson: pkg, workflow, profile: "public/unsigned", version: VERSION });
  const patchSha256 = createHash("sha256").update("patch").digest("hex");
  const plan = { inventory, bump: { receipt: { baseSha: SHA, patchSha256, candidate: VERSION } } };
  const { installers, blockmaps, feed } = inventory.byPlatform.mac;
  const assets = [...installers, ...blockmaps, feed].map((name) => {
    writeFileSync(join(dir, "files", name), name);
    return { name, size: Buffer.byteLength(name), sha256: createHash("sha256").update(name).digest("hex") };
  });
  const manifest = { platform: "mac", baseSha: SHA, patchSha256, version: VERSION, assets };
  writeFileSync(join(dir, "manifest.json"), JSON.stringify(manifest));
  writeFileSync(gate, JSON.stringify(manifest));
  assert.deepEqual(await verifyRehearsalAssets(plan, "mac", dir, gate), manifest);
  writeFileSync(gate, JSON.stringify({ ...manifest, patchSha256: createHash("sha256").update("another patch").digest("hex") }));
  await assert.rejects(verifyRehearsalAssets(plan, "mac", dir, gate));
  writeFileSync(gate, JSON.stringify(manifest));
  writeFileSync(join(dir, "files", feed), "changed");
  await assert.rejects(verifyRehearsalAssets(plan, "mac", dir, gate));
  writeFileSync(join(dir, "files", "unexpected"), "extra");
  await assert.rejects(verifyRehearsalAssets(plan, "mac", dir, gate));
});

test("uploads the exact staged bodies to URLs expanded from the recorded draft response", async (t) => {
  const staging = mkdtempSync(join(tmpdir(), "rehearsal-draft-"));
  t.after(() => rmSync(staging, { recursive: true, force: true }));
  const pkg = JSON.parse(read("package.json"));
  const inventory = releaseInventory({ packageJson: pkg, workflow, profile: "public/unsigned", version: VERSION });
  const target = { baseSha: SHA, patchSha256: createHash("sha256").update("patch").digest("hex") };
  const payloads = new Map(inventory.files.map((name, index) => [name, Buffer.concat([Buffer.from([0, 255, index]), Buffer.from(name)])]));
  const assets = [...payloads].map(([name, bytes]) => {
    writeFileSync(join(staging, name), bytes);
    return { name, sha256: createHash("sha256").update(bytes).digest("hex"), size: bytes.length };
  });
  const body = read(".github/release-bodies/public-unsigned.md");
  const draft = { repository: REPOSITORY, draft: true, tag: inventory.tag, target, body, assets };
  const requests = [];
  const uploadEndpoint = `https://uploads.example.invalid/repos/${REPOSITORY}/releases/742/assets`;
  await recordDraftRequests(draft, staging, async (request) => {
    if (requests.length === 0) {
      requests.push(request);
      return { upload_url: `${uploadEndpoint}{?name,label}` };
    }
    const { name, size, sha256 } = assets[requests.length - 1];
    assert.equal(request.method, "POST");
    assert.equal(request.url, `${uploadEndpoint}?name=${encodeURIComponent(name)}`);
    const chunks = [];
    for await (const chunk of request.body) chunks.push(chunk);
    const bytes = Buffer.concat(chunks);
    assert.deepEqual(bytes, payloads.get(name));
    assert.equal(bytes.length, size);
    assert.equal(createHash("sha256").update(bytes).digest("hex"), sha256);
    requests.push(request);
  });
  assert.equal(requests.length, 14);
  assert.deepEqual(requests[0], {
    method: "POST", path: `/repos/${REPOSITORY}/releases`,
    body: { tag_name: inventory.tag, target_commitish: SHA, draft: true, body, generate_release_notes: false },
    proposedPatchSha256: target.patchSha256,
  });
  await assert.rejects(recordDraftRequests({ ...draft, assets: [...assets.slice(1), assets[1]] }, staging, assert.fail));
});

test("runs the actual object uploader dry-run with no credentials or AWS effects", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "rehearsal-dry-run-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const stage = join(dir, "release-staging");
  const pkg = JSON.parse(read("package.json"));
  const inventory = releaseInventory({ packageJson: pkg, workflow, profile: "public/unsigned", version: VERSION });
  mkdirSync(stage);
  for (const name of inventory.files) {
    const feed = inventory.feeds[name];
    writeFileSync(join(stage, name), feed ? `version: ${VERSION}\npath: ${feed.primary}\n` : name);
  }
  for (const path of ["scripts/upload-release-r2.mjs", "scripts/lib/r2-objects.mjs", "scripts/lib/release-channel.mjs", "scripts/lib/dev-release.mjs"]) {
    const target = join(dir, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, read(path));
  }
  writeFileSync(join(dir, "package.json"), JSON.stringify({ ...pkg, version: VERSION }));
  const marker = join(dir, "unexpected-aws");
  writeFileSync(join(dir, "aws"), '#!/bin/sh\nprintf called > "$0.called"\nexit 99\n', { mode: 0o700 });
  writeFileSync(join(dir, "aws.cmd"), `@echo called>"${marker}"\r\n@exit /b 99\r\n`);
  const snapshot = () => Object.fromEntries(readdirSync(stage).map((name) => [name, createHash("sha256").update(readFileSync(join(stage, name))).digest("hex")]));
  const before = snapshot();
  const out = spawnSync(process.execPath, [join(dir, "scripts/upload-release-r2.mjs"), "--dir", stage, "--tag", inventory.tag, "--dry-run"], {
    cwd: dir, encoding: "utf8", env: { PATH: dir, SystemRoot: process.env.SystemRoot },
  });
  assert.equal(out.status, 0, out.stderr);
  assert.equal(existsSync(marker) || existsSync(join(dir, "aws.called")), false);
  assert.deepEqual(snapshot(), before);
  assert.deepEqual(JSON.parse(out.stdout).operations, inventory.r2.operations);
});

test("scopes the rehearsal builder cache as CommonJS before building installers", () => {
  const steps = jobs["rehearsal-installers"].steps;
  const scope = steps.findIndex((step) => step.uses === "./.github/actions/scope-builder-cache");
  const build = steps.findIndex((step) => step.name === "Build unsigned installers");
  assert.ok(scope >= 0 && scope < build, "the restore-only rehearsal build must scope the icon helper cache");
  assert.equal(steps[scope].if, steps[build].if);
  assert.match(jobs.installers.env.ELECTRON_BUILDER_CACHE, /\/\.cache\/electron-builder$/u);
  assert.equal(jobs["rehearsal-installers"].env.ELECTRON_BUILDER_CACHE, jobs.installers.env.ELECTRON_BUILDER_CACHE);
  const [marker] = parse(read(".github/actions/scope-builder-cache/action.yml")).runs.steps;
  assert.match(marker.run, /mkdir -p "\$ELECTRON_BUILDER_CACHE"/u);
  assert.match(marker.run, /printf '\{ "type": "commonjs" \}\\n' > "\$ELECTRON_BUILDER_CACHE\/package\.json"/u);
  const cache = parse(read(".github/actions/cache-installer-downloads/action.yml"));
  assert.ok(cache.runs.steps.some((step) => step.uses === "./.github/actions/scope-builder-cache"));
});
