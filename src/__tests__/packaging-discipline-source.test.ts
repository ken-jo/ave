import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { ts } from "ts-morph";
import { describe, expect, it } from "vitest";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { windowsRegressionSuites } from "../../.github/scripts/check-windows-workflow.mjs";
import { spawnWorkflow } from "../../test/scripts/probes/workflow-process.mjs";
import { githubExpression, readRepoFile, useTempDirs } from "./test-helpers.js";
import {
  TRUSTED_EVENTS,
  PULL_REQUEST_TARGET_WORKFLOWS,
  pullRequestTargetAllowListViolations,
  pullRequestTargetExecutedFiles,
  workflowEvents,
  workflowRunnerViolations,
} from "./support/workflow-runner-policy.js";
import { assertReleaseSecretEnvironments } from "./support/workflow-secret-policy.js";
import { jobRunCommands, workflowJobs } from "./support/workflow-source.js";

/** A repository script module, loaded as the gate loads it. */
const requireFromRepo = (path: string): unknown => createRequire(import.meta.url)(`../../${path}`);

const root = process.cwd();

/** True when `marker` appears in `command` as a whole name rather than as the
 *  prefix or suffix of a longer one. `bun run test` runs the suite;
 *  `bun run test:knip-gate` is a hygiene gate, and `String.includes` reads the
 *  first inside the second. A name ends where a character outside the class
 *  below begins. `.` is outside it deliberately: the file spellings are written
 *  without an extension, so `check-knip-baseline` has to match inside
 *  `scripts/check-knip-baseline.mjs`. */
const NAME_CHARACTER = /[A-Za-z0-9_:-]/u;

function mentions(command: string, marker: string): boolean {
  for (let from = 0; ; from += 1) {
    const at = command.indexOf(marker, from);
    if (at < 0) return false;
    const before = at === 0 ? "" : (command[at - 1] as string);
    const after = command[at + marker.length] ?? "";
    if (!NAME_CHARACTER.test(before) && !NAME_CHARACTER.test(after)) return true;
    from = at;
  }
}

/** Every gate that inspects the repository's own bookkeeping — a manifest, a
 *  baseline ledger, or its unit coverage. A failure says a
 *  file is stale, never that the product is broken.
 *
 *  Both spellings for every gate: the package.json script name, and the base
 *  name of the script file that name resolves to. The asymmetry is the failure
 *  mode. A list holding `check:knip` but not `check-knip-baseline` waves
 *  through `node scripts/check-knip-baseline.mjs`, which is the same gate under
 *  a name package.json already contains — so "the list cannot see a name nobody
 *  has written yet" would understate it. "keeps each gate's two spellings in
 *  step with package.json" below fails when a rename leaves a pair stale.
 *
 *  A gate genuinely new to the repository still has to be added here by hand. */
const HYGIENE_GATES: ReadonlyArray<{ script: string; file: string }> = [
  { script: "check:knip", file: "check-knip-baseline" },
  { script: "test:knip-gate", file: "knip-baseline.test" },
  { script: "check:biome", file: "check-biome-baseline" },
  { script: "test:biome-gate", file: "biome-baseline.test" },
  { script: "check:test-duplicates", file: "check-test-duplicates" },
  { script: "check:sunset-inventory", file: "check-sunset-inventory" },
  { script: "check:sot-shapes", file: "check-sot-shapes" },
];

/** The composite both ci.yml and the pre-push hook call, so the two gate
 *  inventories cannot drift. Its members are pinned by "keeps check:gate-core
 *  in step with its callers" below; a workflow step that names the composite
 *  counts as naming every member. */
const HYGIENE_COMPOSITE = {
  script: "check:gate-core",
  members: ["check:knip", "check:biome", "check:test-duplicates", "check:sunset-inventory", "check:sot-shapes"],
} as const;

const REPOSITORY_HYGIENE = [
  ...HYGIENE_GATES.flatMap(({ script, file }) => [script, file]),
  HYGIENE_COMPOSITE.script,
];

const HYGIENE_SCRIPTS = new Set([
  ...HYGIENE_GATES.map(({ script }) => script),
  HYGIENE_COMPOSITE.script,
]);

const packageScripts = (
  JSON.parse(readRepoFile("package.json")) as {
    scripts: Record<string, string>;
  }
).scripts;

/** The shape of a package.json script that compiles, builds, or runs the
 *  product: `typecheck`, `build`, `test`, and anything under `build:` or
 *  `test:`. */
const VERIFICATION_SCRIPT_SHAPE = /^(?:typecheck|build|test)(?::|$)/u;

/** Scripts that verify but whose names do not carry that shape, each with the
 *  file its body resolves to. Both spellings, for the same reason
 *  HYGIENE_GATES keeps both, and "keeps the verification list in step with
 *  package.json" below checks the pair against package.json. */
const VERIFICATION_CHECKS: ReadonlyArray<{ script: string; file: string }> = [
  { script: "check:mxc-packaging", file: "check-mxc-packaging" },
  { script: "check:mxc-pins", file: "update-mxc-pins" },
  { script: "check:typecheck-tests", file: "check-test-typecheck-baseline" },
  { script: "check:test-coverage", file: "run-test-coverage-gate" },
];

/** Compile and test invocations that reach the tool without going through
 *  package.json. Unlike the two lists above this one is written by hand and
 *  has a gap that no test closes: a workflow that compiles by calling some
 *  other tool directly, under a spelling nobody has written here, is not
 *  recognised, and the ordering invariant would let a hygiene gate precede it.
 *  `tsc --noEmit` is `bun run typecheck`'s body and is listed so a workflow
 *  inlining it is still seen. No workflow calls `playwright test` today; it
 *  stays listed so a workflow that adds the Playwright suite back is still
 *  recognised as a verification step. */
const DIRECT_TOOL_INVOCATIONS = ["tsc --noEmit", "playwright test"];

/** Names that appear only in a step which compiles, builds, or executes the
 *  product. The ordering invariant below is "no hygiene gate before one of
 *  these", so a step this list cannot see is a step a hygiene gate may legally
 *  precede.
 *
 *  Exhaustive over package.json, not over every possible spelling. The first
 *  half is derived — every script matching VERIFICATION_SCRIPT_SHAPE that
 *  HYGIENE_GATES does not claim — so a new `build:*` or `test:*` script joins
 *  it with no edit here. That derivation replaced a hand list that package.json
 *  had already outgrown: the hand list held thirteen names, and of the
 *  twenty-six package.json scripts carrying this shape it left twenty
 *  unrecognised — `build:main` and `test:coverage` among them — so a workflow
 *  step calling one of those was a step a hygiene gate could legally precede.
 *  The remaining halves are hand-written; DIRECT_TOOL_INVOCATIONS states the
 *  gap that leaves. */
const VERIFIES_THE_CODE = [
  ...Object.keys(packageScripts)
    .filter(
      (name) =>
        VERIFICATION_SCRIPT_SHAPE.test(name) && !HYGIENE_SCRIPTS.has(name),
    )
    .map((name) => `bun run ${name}`),
  ...VERIFICATION_CHECKS.flatMap(({ script, file }) => [script, file]),
  ...DIRECT_TOOL_INVOCATIONS,
].sort();

function matched(commands: string[], markers: string[]): string[] {
  return markers.filter((marker) =>
    commands.some((command) => mentions(command, marker))
  );
}

function firstCommandIndex(commands: string[], markers: string[]): number {
  return commands.findIndex((command) =>
    markers.some((marker) => mentions(command, marker))
  );
}

function lastCommandIndex(commands: string[], markers: string[]): number {
  for (let index = commands.length - 1; index >= 0; index -= 1) {
    const command = commands[index] as string;
    if (markers.some((marker) => mentions(command, marker))) return index;
  }
  return -1;
}

function workflowFileNames(): string[] {
  return readdirSync(resolve(root, ".github/workflows"))
    .filter((entry) => /\.ya?ml$/u.test(entry))
    .sort();
}

/**
 * The workflow file is the single source of each reviewed pin (Dependabot
 * bumps it there); these guards assert only its shape: the action is used at
 * a full commit SHA with a version comment, never a floating tag.
 */
function expectPinnedAction(source: string, action: string): void {
  const escaped = action.replace(/[.*+?^${}()|[\]\\/]/gu, "\\$&");
  expect(source, `${action} must be used at a full commit SHA with a version comment`).toMatch(
    new RegExp(`uses:\\s+${escaped}@[0-9a-f]{40}\\s+#\\s+v\\d+(?:\\.\\d+)*\\s*$`, "mu"),
  );
}

describe("installer smoke and packaging discipline", () => {
  it("requires the audio and helper runtimes in Linux installer dependencies", () => {
    const packageJson = JSON.parse(readRepoFile("package.json")) as {
      build?: {
        deb?: { depends?: string[] };
        rpm?: { depends?: string[] };
      };
    };

    expect(packageJson.build?.deb?.depends).toEqual([
      "libgtk-3-0",
      "libnotify4",
      "libnss3",
      "libxss1",
      "libxtst6",
      "xdg-utils",
      "libatspi2.0-0",
      "libuuid1",
      "libsecret-1-0",
      "libasound2t64 | libasound2",
      "git",
    ]);
    expect(packageJson.build?.rpm?.depends).toEqual([
      "gtk3",
      "libnotify",
      "nss",
      "libXScrnSaver",
      "(libXtst or libXtst6)",
      "xdg-utils",
      "at-spi2-core",
      "(libuuid or libuuid1)",
      "alsa-lib",
      "git",
    ]);
  });

  it("keeps the unsigned-build input and the single pinned release publisher", () => {
    const workflow = readRepoFile(".github/workflows/build-installers.yml");

    expect(workflow).toContain("skip_code_sign:");
    expect(workflow).toContain("publish-release:");
    expectPinnedAction(workflow, "softprops/action-gh-release");
  });

  it("keeps the disposable installer scope on the static hosted matrix", () => {
    const workflow = readRepoFile(".github/workflows/build-installers.yml");
    const parsed = parseYaml(workflow) as {
      on: { workflow_dispatch: { inputs: { installer_scope: { default: string; options: string[] } } } };
    };
    expect(parsed.on.workflow_dispatch.inputs.installer_scope).toMatchObject({
      default: "all",
      options: ["all", "windows-disposable", "dev", "release-rehearsal"],
    });
    // Every installer entry already runs on a disposable hosted image
    // (workflow-runner-policy.ts needs a statically readable matrix), so the
    // scope does not compute the matrix: it only keeps the build unsigned and
    // unpublished, asserted in the next test.
    const jobs = workflowJobs(workflow);
    const installers = jobs.get("installers");
    const profile = jobs.get("release-profile");
    if (installers === undefined || profile === undefined) throw new Error("missing installers or release-profile job");
    expect(installers).not.toContain("needs.release-profile.outputs");
    expect(profile).toContain(`tag_object_id: ${githubExpression("steps.release-tag.outputs.tag_object_id")}`);
    expect(workflow).not.toContain("vars.AVE_");
  });

  it("keeps disposable Windows validation unsigned and outside release publication", () => {
    const jobs = workflowJobs(readRepoFile(".github/workflows/build-installers.yml"));
    const installers = jobs.get("installers");
    if (installers === undefined) throw new Error("missing installers job");
    expect(installers).toContain(`INSTALLER_TARGET: ${githubExpression("matrix.target")}`);
    expect(installers).toContain(`INSTALLER_SCOPE: ${githubExpression("inputs.installer_scope")}`);
    const build = jobRunCommands(installers).find((command) => command.includes('args=("--$INSTALLER_TARGET")'));
    if (build === undefined) throw new Error("missing installer build command");
    expect(build.split("elif")[0]).toContain('if [ "$INSTALLER_SCOPE" = "windows-disposable" ]; then');
    expect(build.split("elif")[0]).toContain('args+=("--skip-code-sign" "--publish" "never")');
    expect(build.split("elif")[0]).toContain('echo "skip_sign=true" >> "$GITHUB_OUTPUT"');
    expect(jobs.get("publish-release")).toContain("&& github.event_name == 'push'");
    expect(jobs.get("publish-r2")).toContain("github.event_name == 'push' && github.ref_type == 'tag'");
    expect(jobs.get("publish-r2")).toContain("needs.release-profile.result == 'success' && needs.installers.result == 'success'");
    expect(jobs.get("publish-r2")).toContain("github.ref == 'refs/heads/main' && needs.dev-plan.result == 'success' && needs.dev-installers.result == 'success'");
    expect(jobs.get("dev-plan")).toContain("github.event_name == 'schedule' || (github.event_name == 'workflow_dispatch' && inputs.installer_scope == 'dev')");
    const disposableWindows = "matrix.target == 'win' && github.event_name == 'workflow_dispatch' && inputs.installer_scope == 'windows-disposable'";
    const smokeGrant = githubExpression(`${disposableWindows} && '1' || ''`);
    expect(installers).toContain(`AVE_ALLOW_DISPOSABLE_WINDOWS_INSTALLER_SMOKE: ${smokeGrant}`);
    for (const probe of ["Verify native owner token flow", "Verify native uninstall dialog automation"]) {
      expect(installers).toContain(`name: ${probe}\n        if: ${disposableWindows}\n`);
    }
  });

  it("smoke-launches the packaged app before uploading installer artifacts", () => {
    const workflow = readRepoFile(".github/workflows/build-installers.yml");
    const linux = readRepoFile(".github/actions/package-linux/action.yml");
    const cache = readRepoFile(".github/actions/cache-installer-downloads/action.yml");
    const smokeScript = readRepoFile("scripts/smoke-packaged-app.mjs");

    expect(workflow).toContain("Smoke launch packaged app");
    expect(workflow).toContain("scripts/smoke-packaged-app.mjs --target");
    expect(readRepoFile("scripts/packaged-escape-gate.mjs")).toContain('if (process.platform === "darwin") args.push("--use-mock-keychain");');
    expect(linux).toContain('xvfb-run -a node "scripts/$1.mjs" --target linux');
    expect(linux).toContain("x86_64) tools+=(xvfb-run:xvfb dbus-run-session:dbus dbus-launch:dbus-x11 gnome-keyring-daemon:gnome-keyring) ;;");
    expect(linux).toContain(`sudo apt-get install -y --no-install-recommends --no-upgrade "\${missing[@]}"`);
    expect(linux).toContain("dbus-run-session -- bash -euo pipefail -c");
    expect(linux).toContain("gnome-keyring-daemon --unlock --components=secrets");
    expectPinnedAction(cache, "actions/cache");
    // Bun's package cache lives in the workspace, never the runner user's
    // ~/.bun (on a self-hosted runner, the owner's own cache).
    expect(workflow).toContain(`BUN_INSTALL_CACHE_DIR: ${githubExpression("github.workspace")}/.cache/bun`);
    expect(cache).toContain("          .cache/bun\n");
    expect(workflow).not.toContain("~/.bun");
    expect(workflow).toContain("ELECTRON_BUILDER_CACHE");
    expect(workflow).toContain("--skip-native-rebuild");
    expect(workflow.indexOf("Smoke launch packaged app")).toBeLessThan(workflow.indexOf("Upload installers"));

    expect(smokeScript).toContain("ERR_MODULE_NOT_FOUND");
    expect(smokeScript).toContain("Cannot find package");
    // Executable discovery is shared with the packaged escape gate, so both
    // launch the same binary.
    const selection = readRepoFile("scripts/lib/packaged-executable-selection.mjs");
    expect(smokeScript).toContain('import { findPackagedExecutable } from "./lib/packaged-executable-selection.mjs"');
    expect(selection).toContain("export function findPackagedExecutable(target, releaseDir)");
    expect(selection).toContain("linux-unpacked");
    expect(selection).toContain("/^linux-.+-unpacked$/u");
    expect(selection).toContain("linuxExecutablePreferenceSuffixes(process.arch, sep)");
    expect(selection).toContain("pickBestByExactSuffix");
    expect(selection).toContain("win-unpacked");
    expect(selection).toContain(".app");
    expect(smokeScript).toContain("AVE_HOME");
    expect(smokeScript).toContain('process.platform === "win32" ? tmpdir() : "/tmp"');
    expect(smokeScript).toContain("--password-store=gnome-libsecret");
    expect(smokeScript).toContain("snapshotProductionLogs(env.AVE_HOME)");
    expect(smokeScript).toContain("readProductionLogsSince(env.AVE_HOME, logSnapshot)");
    expect(smokeScript).toContain("launchSucceeded({ ready, timedOut, code, signal })");
    expect(smokeScript).toContain('runPackagedAppOnce(executable, timeoutMs, env, "first launch", macSignatureInfo, ownsProcessGroup, requireInterface)');
    expect(smokeScript).toContain('runPackagedAppOnce(executable, timeoutMs, env, "upgrade probe", macSignatureInfo, ownsProcessGroup, requireInterface)');
    expect(smokeScript).toContain("assertPackagedFirstLaunchSeed");
    expect(smokeScript).toContain("assertUpgradeProbe");
    expect(smokeScript).toContain("expectedSeededMarkdownFiles");
    expect(smokeScript).toContain('join(root, "resources", subdir)');
    expect(smokeScript).toContain('["agents", "skills", "prompts"]');
    expect(smokeScript).toContain("skills");
    expect(smokeScript).toContain("prompts");
  });

  it("runs the packaged escape gate on the built app before uploading installer artifacts", () => {
    const workflow = readRepoFile(".github/workflows/build-installers.yml");
    const gate = readRepoFile("scripts/packaged-escape-gate.mjs");

    expect(workflow).toContain("Packaged escape gate");
    expect(workflow).toContain(`INSTALLER_TARGET: ${githubExpression("matrix.target")}`);
    expect(workflow).toContain('node scripts/packaged-escape-gate.mjs --target "$INSTALLER_TARGET"');
    expect(workflow.indexOf("Smoke launch packaged app")).toBeLessThan(workflow.indexOf("Packaged escape gate"));
    expect(workflow.indexOf("Packaged escape gate")).toBeLessThan(workflow.indexOf("Upload installers"));

    // The probes run as the plugin child does; the control is the packaged
    // application's own main process, never the development helper.
    expect(gate).toContain('ELECTRON_RUN_AS_NODE: "1"');
    expect(gate).toContain("let executablePath = executable;");
    expect(gate).toContain("env.AVE_GATE_EXECUTABLE = executable;");
    expect(gate).toContain("electron.launch({ executablePath,");
    expect(gate).toContain("app.evaluate(");
    expect(gate).toContain("prepareElectronLaunchEnv(");
    expect(gate).toContain("--user-data-dir=");
    expect(gate).toContain("AVE_HOME");
    expect(gate).toContain('runGateFilesystem("discover", releaseDir, target,');
    const filesystemWorker = readRepoFile("scripts/lib/packaged-escape-gate-filesystem.mjs");
    expect(filesystemWorker).toContain('await import("./packaged-executable-selection.mjs")');
    // Named in its comment to say why; never a path it runs.
    expect(gate).not.toContain('"control-electron-main.cjs"');
    // Its environment is its own allow-list, not another harness's launcher.
    expect(gate).toContain('import { packagedEscapeGateEnvironment } from "./lib/packaged-escape-gate-environment.mjs"');
    expect(gate).not.toMatch(/a2a-p4-5|buildPackagedUiEnvironment|AVE_A2A_/);
  });

  it("hands the packaged executable only the gate's own environment allow-list", () => {
    const { packagedEscapeGateEnvironment } = requireFromRepo("scripts/lib/packaged-escape-gate-environment.mjs") as {
      packagedEscapeGateEnvironment: (source: NodeJS.ProcessEnv) => Record<string, string>;
    };
    // A source that answers every name: what comes back is the allow-list
    // itself, so a key added to it or dropped from it fails here.
    const everything = new Proxy({}, { get: (_, key) => (typeof key === "string" ? `value-of-${key}` : undefined) });
    expect(Object.keys(packagedEscapeGateEnvironment(everything as NodeJS.ProcessEnv))).toEqual([
      "PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "LC_ALL",
      "TMPDIR", "TEMP", "TMP", "USERPROFILE", "SystemRoot", "WINDIR",
      "ComSpec", "PATHEXT", "APPDATA", "LOCALAPPDATA",
      "DISPLAY", "WAYLAND_DISPLAY", "XAUTHORITY", "XDG_RUNTIME_DIR",
      "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME",
      "DBUS_SESSION_BUS_ADDRESS",
    ]);
    // Each half of the gate sets ELECTRON_RUN_AS_NODE itself; nothing of a
    // runner's credentials, evidence keys or Node options rides along, and a
    // variable the source does not carry is not invented.
    expect(
      packagedEscapeGateEnvironment({
        PATH: "/usr/bin",
        DISPLAY: ":99",
        ELECTRON_RUN_AS_NODE: "1",
        NODE_OPTIONS: "--require /tmp/x.js",
        GITHUB_TOKEN: "t",
        AVE_A2A_EVIDENCE_PUBLIC_KEY_FILE: "/k",
        AVE_A2A_EVIDENCE_SIGNER_SHA256: "s",
      }),
    ).toEqual({ PATH: "/usr/bin", DISPLAY: ":99" });
  });

  it("refuses to build or attach release assets from a repository package.json does not publish to", () => {
    const jobs = workflowJobs(readRepoFile(".github/workflows/build-installers.yml"));
    const gate = "node scripts/check-release-repository.mjs";

    /** The one step in `body` that runs the gate, held to an exact shape: the
     *  run block is the gate and nothing else, so `|| true`, `|| :`,
     *  `set +e` or any other way to swallow its exit status fails here. */
    function gateStep(id: string): string {
      const body = jobs.get(id);
      if (body === undefined) throw new Error(`build-installers.yml has no ${id} job`);
      expect(jobRunCommands(body).filter((command) => command.includes(gate)), id).toEqual([
        `set -euo pipefail\n${gate}`,
      ]);
      const at = body.indexOf(gate);
      const step = body.slice(body.lastIndexOf("\n      - ", at), body.indexOf("\n      - ", at));
      expect(step, id).toContain("\n        shell: bash\n");
      expect(step, id).not.toContain("continue-on-error");
      expect(body.indexOf("uses: actions/checkout@"), id).toBeLessThan(at);
      return step;
    }

    // Before the installer matrix: tag builds only, like the tag checks beside it.
    const profile = gateStep("release-profile");
    expect(profile.match(/^\s+if:.*$/gmu)).toEqual(["        if: github.event_name == 'push'"]);
    expect(jobs.get("installers")).toMatch(/^ {4}needs: \[release-profile, dev-plan\]$/mu);

    // Before anything is downloaded or attached: unconditional.
    const publishStep = gateStep("publish-release");
    expect(publishStep).not.toMatch(/^\s+if:/mu);
    const publish = jobs.get("publish-release") as string;
    expect(publish.indexOf(gate)).toBeLessThan(publish.indexOf("uses: actions/download-artifact@"));
    expect(publish.indexOf(gate)).toBeLessThan(publish.indexOf("uses: softprops/action-gh-release@"));

    const r2Step = gateStep("publish-r2");
    expect(r2Step).not.toMatch(/^\s+if:/mu);
    const r2 = jobs.get("publish-r2") as string;
    expect(r2.indexOf(gate)).toBeLessThan(r2.indexOf("uses: actions/download-artifact@"));
    expect(r2.indexOf(gate)).toBeLessThan(r2.indexOf("node scripts/upload-release-r2.mjs"));
  });

  it("publishes tag builds to the R2 release channel with every secret required", () => {
    const jobs = workflowJobs(readRepoFile(".github/workflows/build-installers.yml"));
    const r2 = jobs.get("publish-r2");
    if (r2 === undefined) throw new Error("build-installers.yml has no publish-r2 job");

    expect(r2).toMatch(/^ {4}needs: \[release-profile, dev-plan, installers, dev-installers\]$/mu);
    expect(r2).toContain("needs.installers.result == 'success'");
    expect(r2).toMatch(/^ {6}contents: read$/mu);
    expect(r2).not.toContain("continue-on-error");
    expectPinnedAction(r2, "actions/download-artifact");
    expect(r2).toContain("name: ave-mac-installers\n          path: release-staging");
    expect(r2).toContain("name: ave-linux-installers\n          path: release-staging");
    expect(r2).toContain("name: ave-win-installers\n          path: release-staging");

    // The plan is printed with no secret in scope, then the upload runs with
    // all four; the script refuses a missing one rather than skipping.
    const commands = jobRunCommands(r2)
      .filter((command) => command.includes("scripts/upload-release-r2.mjs --dir"))
      .map((command) => command.trimEnd());
    expect(commands).toHaveLength(2);
    for (const command of commands) {
      expect(command).toContain('if [ "$GITHUB_EVENT_NAME" = "push" ]; then\nargs=(--tag "$RELEASE_TAG")\nelse\nargs=(--dev-date "${DEV_BUILD_DATE:?missing dev date}")\nfi');
    }
    expect(commands[0]).toContain('node scripts/upload-release-r2.mjs --dir release-staging "${args[@]}" --dry-run');
    expect(commands[1]).toContain('node scripts/upload-release-r2.mjs --dir release-staging "${args[@]}"');
    const planAt = r2.indexOf("- name: Plan the R2 upload");
    const uploadAt = r2.indexOf("- name: Upload to R2");
    expect(planAt).toBeGreaterThanOrEqual(0);
    expect(uploadAt).toBeGreaterThan(planAt);
    const tagBinding = `RELEASE_TAG: ${githubExpression("github.ref_name")}`;
    expect(r2.slice(0, planAt)).toContain(tagBinding);
    for (const name of ["R2_ACCOUNT_ID", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY", "R2_BUCKET"]) {
      expect(r2.slice(uploadAt)).toContain(`${name}: \${{ secrets.${name} }}`);
    }
    expect(r2.slice(0, uploadAt)).not.toContain("secrets.");
  });

  it("confines every release-bucket secret reader to the release environment", () => {
    for (const name of workflowFileNames()) {
      assertReleaseSecretEnvironments(readRepoFile(`.github/workflows/${name}`), name);
    }
  });

  it("runs every workflow job on a hosted runner and keeps fork-triggered jobs away from write tokens", () => {
    const violations = workflowFileNames()
      .flatMap((name) => workflowRunnerViolations(readRepoFile(`.github/workflows/${name}`), name));
    expect(violations).toEqual([]);
    // The fork rules are read, not vacuous: these workflows are fork-reachable.
    const reachable = workflowFileNames().filter((name) => {
      const { on } = parseYaml(readRepoFile(`.github/workflows/${name}`)) as { on: unknown };
      return workflowEvents(on).some((event) => !TRUSTED_EVENTS.has(event));
    });
    expect(reachable).toEqual(["ci.yml", "codeql.yml", "naming-gate.yml", "post-release-e2e.yml", "web-ci.yml"]);
  });

  /** A repository file's content, or undefined when the path is no file. */
  const repoFile = (path: string): string | undefined => {
    const absolute = resolve(root, path);
    return existsSync(absolute) && statSync(absolute).isFile() ? readRepoFile(path) : undefined;
  };
  const allowListWhy = "pull_request_target runs with base-repo permissions; update the allow-list "
    + "(PULL_REQUEST_TARGET_WORKFLOWS in workflow-runner-policy.ts) only after a security review";

  it("pins every pull_request_target workflow, and every file it executes, to a reviewed allow-list entry", () => {
    const names = workflowFileNames();
    const violations = names.flatMap((name) =>
      pullRequestTargetAllowListViolations(readRepoFile(`.github/workflows/${name}`), name, repoFile));
    expect(violations).toEqual([]);
    // The list is exact: every entry is a workflow that exists and runs on
    // pull_request_target, so a removed or retriggered one leaves no stale pin.
    const targets = names.filter((name) => {
      const { on } = parseYaml(readRepoFile(`.github/workflows/${name}`)) as { on: unknown };
      return workflowEvents(on).includes("pull_request_target");
    });
    expect(Object.keys(PULL_REQUEST_TARGET_WORKFLOWS).sort()).toEqual(targets);
  });

  const fixtureWorkflow = [
    "on:", "  pull_request_target:", "permissions:", "  contents: read", "jobs:", "  check:",
    "    runs-on: ubuntu-latest", "    steps:",
    "      - uses: actions/checkout@0123456789012345678901234567890123456789",
    "        with:", "          path: .trusted-policy", "          ref: main", "          persist-credentials: false",
    "      - run: |", "          POLICY_LIMIT=3",
    "          RESULT=$(node .trusted-policy/scripts/policy-check.mjs \\", "            --limit 3)",
  ].join("\n") + "\n";
  const fixtureFiles: Record<string, string> = {
    ".github/workflows/trusted-policy.yml": fixtureWorkflow,
    "scripts/policy-check.mjs": 'import "./policy-helper.mjs";\nfunction request(endpoint) {\nconst args = ["api", "--method", "GET", endpoint];\nspawnSync("gh", args);\n}\n',
    "scripts/policy-helper.mjs": "export {};\n",
  };
  const fixtureFile = (path: string) => fixtureFiles[path];
  // Synthetic pins exercise the privileged-workflow guard without authorizing a real workflow.
  const fixtureViolations = (source: string, name: string, read: (path: string) => string | undefined) => {
    const pins = PULL_REQUEST_TARGET_WORKFLOWS as Record<string, Record<string, string>>;
    pins["trusted-policy.yml"] = Object.fromEntries(Object.entries(fixtureFiles)
      .map(([path, content]) => [path, createHash("sha256").update(content).digest("hex")]));
    try { return pullRequestTargetAllowListViolations(source, name, read); }
    finally { delete pins["trusted-policy.yml"]; }
  };

  it("refuses an edited or unlisted pull_request_target workflow until the allow-list is updated", () => {
    const fixture = fixtureWorkflow;
    const edited = fixture.replace("POLICY_LIMIT=3", "POLICY_LIMIT=4");
    expect(edited).not.toBe(fixture);
    const [changed, ...rest] = fixtureViolations(edited, "trusted-policy.yml", fixtureFile);
    expect(rest).toEqual([]);
    expect(changed).toMatch(/^\.github\/workflows\/trusted-policy\.yml changed since its pull_request_target review of trusted-policy\.yml \(sha256 [0-9a-f]{64}, allow-list [0-9a-f]{64}\): /u);
    expect(changed?.endsWith(allowListWhy)).toBe(true);
    // Line endings alone are not an edit: a Windows checkout reads CRLF.
    expect(fixtureViolations(fixture.replace(/\n/gu, "\r\n"), "trusted-policy.yml", fixtureFile))
      .toEqual([]);
    expect(fixtureViolations(fixture, "copy.yml", fixtureFile))
      .toEqual([`copy.yml is not on the pull_request_target allow-list: ${allowListWhy}`]);
    expect(fixtureViolations(fixture.replace("pull_request_target:", "pull_request:"), "copy.yml", fixtureFile))
      .toEqual([]);
  });

  describe("files a pull_request_target workflow executes", () => {
    const fixture = fixtureWorkflow;
    const withFile = (path: string, content: string) => (candidate: string): string | undefined =>
      (candidate === path ? content : fixtureFile(candidate));

    it.each([
      ["the scope script it runs", "scripts/policy-check.mjs"],
      ["the module that script imports", "scripts/policy-helper.mjs"],
    ])("refuses an edit to %s without a re-pin", (_label, path) => {
      const edited = `${fixtureFile(path) as string}\n// edited\n`;
      const violations = fixtureViolations(fixture, "trusted-policy.yml", withFile(path, edited));
      expect(violations).toHaveLength(1);
      expect(violations[0]).toMatch(new RegExp(`^${path.replace(/\./gu, "\\.")} changed since its pull_request_target review of trusted-policy\\.yml `, "u"));
      expect(violations[0]?.endsWith(allowListWhy)).toBe(true);
    });

    it("refuses a new import that the allow-list does not pin", () => {
      const path = "scripts/policy-helper.mjs";
      const edited = `import { errorMessage } from "./lib/error-message.mjs";\n${fixtureFile(path) as string}`;
      const read = (candidate: string) => (candidate === "scripts/lib/error-message.mjs" ? "export {};\n" : withFile(path, edited)(candidate));
      const violations = fixtureViolations(fixture, "trusted-policy.yml", read);
      expect(violations).toHaveLength(2);
      expect(violations[0])
        .toBe(`trusted-policy.yml executes files the allow-list does not pin (scripts/lib/error-message.mjs): ${allowListWhy}`);
      expect(violations[1]).toMatch(/^scripts\/policy-helper\.mjs changed since /u);
    });

    it("refuses a run step that starts another repository script, and an import that resolves to nothing", () => {
      const runsMore = fixture.replace(
        "RESULT=$(node .trusted-policy/scripts/policy-check.mjs",
        "node .trusted-policy/scripts/policy-version.mjs\n          RESULT=$(node .trusted-policy/scripts/policy-check.mjs",
      );
      expect(runsMore).not.toBe(fixture);
      const read = withFile("scripts/policy-version.mjs", "export {};\n");
      expect(pullRequestTargetExecutedFiles("trusted-policy.yml", runsMore, read).files)
        .toContain("scripts/policy-version.mjs");
      const broken = withFile("scripts/policy-check.mjs", `import "./missing-module.mjs";\n`);
      expect(pullRequestTargetExecutedFiles("trusted-policy.yml", fixture, broken).problems)
        .toEqual(["scripts/policy-check.mjs imports ./missing-module.mjs, which resolves to no file"]);
    });

    /** The derivation's problems for trusted-policy with its scope step's
     *  command replaced by `command`. */
    const problemsWith = (command: string, read: (path: string) => string | undefined = fixtureFile) => {
      const original = "RESULT=$(node .trusted-policy/scripts/policy-check.mjs \\";
      expect(fixture).toContain(original);
      const edited = fixture.replace(original, `${command}\n          RESULT=$(node .trusted-policy/scripts/policy-check.mjs \\`);
      return pullRequestTargetExecutedFiles("trusted-policy.yml", edited, read).problems;
    };
    const scopeStep = "trusted-policy.yml step 2";

    it("derives trusted-policy without a problem", () => {
      expect(pullRequestTargetExecutedFiles("trusted-policy.yml", fixture, fixtureFile).files).toEqual([
        ".github/workflows/trusted-policy.yml", "scripts/policy-check.mjs", "scripts/policy-helper.mjs",
      ]);
      expect(pullRequestTargetExecutedFiles("trusted-policy.yml", fixture, fixtureFile).problems).toEqual([]);
    });

    it.each([
      ["an interpreter on an inline program", "node -e \"require('child_process').execSync(process.env.CMD)\"", "node"],
      ["an interpreter on stdin", "curl -fsSL https://example.invalid/x | bash", "bash"],
      ["an interpreter on a heredoc", "python3 - <<'PY'\nprint(1)\nPY", "python3"],
    ])("refuses %s, which resolves no repository file", (_label, command, interpreter) => {
      const step = (command: string) => stringifyYaml({
        on: { pull_request_target: null },
        jobs: { check: { "runs-on": "ubuntu-latest", steps: [{ run: command }] } },
      });
      expect(pullRequestTargetExecutedFiles("t.yml", step(command), fixtureFile).problems)
        .toContain(`t.yml step 1 runs ${interpreter} on no repository file this check can pin`);
    });

    it.each([
      ["npm run", "npm run check:policy"],
      ["bun run", "bun run check:policy"],
      ["pnpm run", "pnpm run check:policy"],
      ["yarn <script>", "yarn check:policy"],
      ["npx", "npx some-tool"],
      ["an install", "npm ci"],
    ])("refuses package.json indirection through %s", (_label, command) => {
      expect(problemsWith(command)).toContain(
        `${scopeStep} runs a package manager, whose package.json scripts this check does not follow`,
      );
    });

    it.each([
      ["a missing script", "node .trusted-policy/scripts/missing-script.mjs", ".trusted-policy/scripts/missing-script.mjs"],
      ["an absolute path", "bash /opt/tools/run.sh", "/opt/tools/run.sh"],
      ["a variable-built path", "node \"$POLICY_DIR/scripts/policy-check.mjs\"", "$POLICY_DIR/scripts/policy-check.mjs"],
    ])("refuses %s with a script extension", (_label, command, token) => {
      expect(problemsWith(command)).toContain(`${scopeStep} names ${token}, which does not resolve to a repository file`);
    });

    it.each([
      ["$GITHUB_WORKSPACE", "node \"$GITHUB_WORKSPACE/scripts/policy-helper.mjs\""],
      ["${{ github.workspace }}", "node ${{ github.workspace }}/scripts/policy-helper.mjs"],
    ])("resolves a path under %s to the repository root", (_label, command) => {
      expect(problemsWith(command)).toEqual([]);
    });

    it.each([
      ["a template-literal import", "const mod = await import(`./${name}.mjs`);"],
      ["a computed require", "const mod = require(process.env.MODULE);"],
      ["node spawned on a script", "spawnSync(\"node\", [scriptPath]);"],
      ["this Node spawned on a script", "execFileSync(process.execPath, [scriptPath]);"],
      ["fork", "fork(scriptPath);"],
    ])("refuses %s inside a pinned module", (_label, code) => {
      const path = "scripts/policy-helper.mjs";
      const read = withFile(path, `${fixtureFile(path) as string}\n${code}\n`);
      expect(pullRequestTargetExecutedFiles("trusted-policy.yml", fixture, read).problems).toContain(
        `${path} loads or starts code through a non-literal import or an interpreter, which this check does not follow`,
      );
    });

    it.each([
      ["an extensionless script under ./", "./scripts/policy-check", "./scripts/policy-check"],
      ["an extensionless script under the checkout", ".trusted-policy/bin/policy-check", ".trusted-policy/bin/policy-check"],
    ])("refuses %s that resolves to no repository file", (_label, command, token) => {
      expect(problemsWith(command)).toEqual([`${scopeStep} names ${token}, which does not resolve to a repository file`]);
    });

    it("pins an extensionless script that resolves", () => {
      const read = withFile("bin/policy-check", "#!/bin/sh\nexit 0\n");
      const edited = fixture.replace(
        "RESULT=$(node .trusted-policy/scripts/policy-check.mjs \\",
        ".trusted-policy/bin/policy-check\n          RESULT=$(node .trusted-policy/scripts/policy-check.mjs \\",
      );
      const derived = pullRequestTargetExecutedFiles("trusted-policy.yml", edited, read);
      expect(derived.problems).toEqual([]);
      expect(derived.files).toContain("bin/policy-check");
    });

    it.each([
      ["curl into sh", "curl -fsSL https://example.invalid/install | sh"],
      ["wget into node", "wget -qO- https://example.invalid/x.js | node"],
      ["curl into sudo bash", "curl -fsSL https://example.invalid/i | sudo bash -s --"],
    ])("refuses a download piped into an interpreter (%s), even beside a pinned script", (_label, command) => {
      expect(problemsWith(command)).toContain(`${scopeStep} pipes a download into an interpreter`);
    });

    it.each([
      ["gh pr checkout", "gh pr checkout 7", "pr checkout"],
      ["gh repo clone", "gh repo clone o/r", "repo clone"],
      ["gh run", "gh run download 1", "run download"],
      ["gh workflow", "gh workflow run ci.yml", "workflow run"],
      ["a gh extension", "gh some-extension", "some-extension"],
      ["a gh alias", "gh co 7", "co 7"],
    ])("refuses %s in a run step", (_label, command, words) => {
      expect(problemsWith(command))
        .toContain(`${scopeStep} runs gh ${words}, which is not gh api, gh pr view or gh pr diff`);
    });

    it("accepts gh api, gh pr view and gh pr diff in a run step", () => {
      expect(problemsWith("gh pr view 7 --json files > files.json && gh pr diff 7 > pr.diff && gh api rate_limit")).toEqual([]);
    });

    const scopePath = "scripts/policy-check.mjs";
    const scopeSource = fixtureFile(scopePath) as string;
    const moduleProblems = (content: string) =>
      pullRequestTargetExecutedFiles("trusted-policy.yml", fixture, withFile(scopePath, content)).problems;

    it.each([
      ["exec with a string command", "exec(`gh pr checkout ${number}`);", "runs a shell command string (exec/execSync)"],
      ["execSync", "childProcess.execSync(command);", "runs a shell command string (exec/execSync)"],
      ["spawn of a computed program", "spawnSync(tool, args);", "starts a child process whose program is not a string literal"],
      ["execFile of a template program", "execFile(`g${'h'}`, args);", "starts a child process whose program is not a string literal"],
      ["a worker", "new Worker(new URL('./worker.mjs', import.meta.url));", "starts a worker"],
      ["a shell", "spawnSync(\"gh\", [\"api\", path], { shell: true });", "runs a child process through a shell"],
      ["eval", "eval(code);", "evaluates a string as code"],
      ["new Function", "new Function(\"return 1\")();", "builds a function from a string"],
    ])("refuses %s inside a pinned module", (_label, code, what) => {
      expect(moduleProblems(`${scopeSource}\n${code}\n`)).toContain(`${scopePath} ${what}, which this check does not follow`);
    });

    it.each([
      ["pr checkout", "spawnSync(\"gh\", [\"pr\", \"checkout\", number]);", "runs gh pr checkout"],
      ["repo clone", "spawnSync(\"gh\", [\"repo\", \"clone\", repo]);", "runs gh repo clone"],
      ["an extension", "spawnSync(\"gh\", [\"some-extension\"]);", "runs gh some-extension"],
      ["args from a parameter", "function run(args) {\n  return spawnSync(\"gh\", args);\n}", "runs gh with args"],
    ])("refuses gh %s inside a pinned module", (_label, code, what) => {
      expect(moduleProblems(`${scopeSource}\n${code}\n`))
        .toContain(`${scopePath} ${what}, which is not gh api, gh pr view or gh pr diff`);
    });

    it("reads createGhApiRequester's args literal, so changing its subcommand is refused", () => {
      expect(moduleProblems(scopeSource)).toEqual([]);
      const original = 'const args = ["api", "--method", "GET", endpoint];';
      expect(scopeSource).toContain(original);
      expect(moduleProblems(scopeSource.replace(original, 'const args = ["run", "--method", "GET", endpoint];')))
        .toEqual([`${scopePath} runs gh run --method, which is not gh api, gh pr view or gh pr diff`]);
      expect(moduleProblems(`${scopeSource}\nspawnSync("gh", ["pr", "view", "7"]);\nspawnSync("gh", ["pr", "diff", "7"]);\n`)).toEqual([]);
    });

    it("refuses a source include inside a pinned shell script", () => {
      const read = withFile("scripts/policy.sh", "set -e\nsource \"$HELPERS\"\n");
      expect(problemsWith("bash .trusted-policy/scripts/policy.sh", read))
        .toEqual(["scripts/policy.sh sources another file, which this check does not follow"]);
    });
  });

  describe("workflow runner policy mutations", () => {
    const base = (job: Record<string, unknown>, on: unknown = { pull_request: null, push: null }) =>
      stringifyYaml({ on, permissions: { contents: "read" }, jobs: { check: { steps: [{ run: "true" }], ...job } } });
    const matrix = (os: unknown[]) => ({ "runs-on": "${{ matrix.os }}", strategy: { matrix: { include: os.map((label) => ({ os: label })) } } });

    it("accepts a hosted label and a static matrix of hosted labels", () => {
      expect(workflowRunnerViolations(base({ "runs-on": "ubuntu-latest" }), "ok.yml")).toEqual([]);
      expect(workflowRunnerViolations(base(matrix(["macos-15", "windows-2025"]), { workflow_dispatch: null }), "ok.yml"))
        .toEqual([]);
    });

    it.each([
      ["a self-hosted literal", { "runs-on": "self-hosted" }],
      ["a label array", { "runs-on": ["self-hosted", "Linux"] }],
      ["a repository variable", { "runs-on": "${{ vars.AVE_LINUX_RUNNER && fromJSON(vars.AVE_LINUX_RUNNER) || 'ubuntu-latest' }}" }],
      ["a guarded repository variable", { "runs-on": "${{ github.event_name == 'push' && fromJSON(vars.AVE_LINUX_RUNNER) || 'ubuntu-latest' }}" }],
      ["a matrix entry that is not hosted", matrix(["macos-15", "self-hosted"])],
      ["a matrix entry from a variable", matrix(["${{ fromJSON(vars.AVE_MACOS_RUNNER) }}"])],
      ["a computed matrix", { "runs-on": "${{ matrix.os }}", strategy: { matrix: "${{ fromJSON(needs.plan.outputs.matrix) }}" } }],
    ])("rejects %s, on trusted and fork-reachable workflows alike", (_label, job) => {
      expect(workflowRunnerViolations(base(job), "bad.yml")).toHaveLength(1);
      expect(workflowRunnerViolations(base(job, { workflow_dispatch: null }), "bad.yml")).toHaveLength(1);
    });

    it.each(["issue_comment", "pull_request_review", "workflow_run", "discussion_comment", "a_future_event"])(
      "treats %s as fork-reachable",
      (event) => {
        const noPermissions = stringifyYaml({ on: { [event]: null }, jobs: { check: { "runs-on": "ubuntu-latest", steps: [{ run: "true" }] } } });
        expect(workflowRunnerViolations(noPermissions, "bad.yml")).toEqual(["bad.yml:check has no permissions block"]);
      },
    );

    it("requires a permissions block and refuses write-all", () => {
      const noPermissions = stringifyYaml({ on: "pull_request", jobs: { check: { "runs-on": "ubuntu-latest" } } });
      expect(workflowRunnerViolations(noPermissions, "bad.yml")).toEqual(["bad.yml:check has no permissions block"]);
      expect(workflowRunnerViolations(base({ "runs-on": "ubuntu-latest", permissions: "write-all" }), "bad.yml"))
        .toEqual(["bad.yml:check grants write-all"]);
    });

    it("refuses pull request code, write tokens and secrets under pull_request_target", () => {
      const target = (step: Record<string, unknown>, job: Record<string, unknown> = {}) =>
        workflowRunnerViolations(
          base({ "runs-on": "ubuntu-latest", steps: [step], ...job }, { pull_request_target: null }),
          "t.yml",
        );
      const checkout = "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1";
      const trusted = { ref: "${{ steps.pr-snapshot.outputs.base_sha }}", "persist-credentials": false };
      expect(target({ uses: checkout, with: trusted })).toEqual([]);
      expect(target({ uses: checkout, with: { ...trusted, ref: "${{ github.event.pull_request.head.sha }}" } }))
        .toHaveLength(1);
      expect(target({ uses: checkout, with: { ...trusted, repository: "${{ github.event.pull_request.head.repo.full_name }}" } }))
        .toHaveLength(1);
      expect(target({ uses: checkout, with: { ref: trusted.ref } })).toHaveLength(1);
      expect(target({ run: "true", env: { TOKEN: "${{ secrets.NPM_TOKEN }}" } })).toHaveLength(1);
      expect(target({ run: "true" }, { permissions: { "pull-requests": "write" } })).toHaveLength(1);
    });

    const underTarget = (step: Record<string, unknown>) => workflowRunnerViolations(
      base({ "runs-on": "ubuntu-latest", steps: [step] }, { pull_request_target: null }),
      "t.yml",
    );

    it.each([
      ["the whole context serialized", { run: "echo \"${{ toJSON(secrets) }}\"" }],
      ["the bare context", { run: "true", env: { ALL: "${{ secrets }}" } }],
      ["the context passed to a function", { run: "true", env: { ALL: "${{ format('{0}', secrets) }}" } }],
      ["a computed key", { run: "true", env: { ONE: "${{ secrets[inputs.name] }}" } }],
      ["a step condition", { run: "true", if: "secrets.NPM_TOKEN != ''" }],
    ])("refuses a secret read under pull_request_target through %s", (_label, step) => {
      expect(underTarget(step)).toEqual(["t.yml reads a secret under pull_request_target"]);
    });

    it.each([
      ["gh pr checkout", "gh pr checkout ${{ github.event.pull_request.number }}"],
      ["a pull/<n>/head refspec", "git fetch origin pull/${{ github.event.pull_request.number }}/head:pr && git switch pr"],
      ["a pull/<n>/merge refspec", "git fetch origin +pull/7/merge"],
      ["a refs/pull/ ref", "git fetch origin refs/pull/7/head"],
      ["the head sha from the payload", "git fetch origin && git checkout ${{ github.event.pull_request.head.sha }}"],
      ["the head branch", "git checkout \"${{ github.head_ref }}\""],
    ])("refuses a run step that fetches pull request code under pull_request_target through %s", (_label, run) => {
      expect(underTarget({ run })).toEqual(["t.yml:check fetches pull request code in a run step under pull_request_target"]);
    });

    const fetchesPullRequestCode = ["t.yml:check fetches pull request code in a run step under pull_request_target"];

    it.each([
      ["a head sha set on one line and checked out on a later one",
        "SHA='${{ github.event.pull_request.head.sha }}'\necho \"checking $SHA\"\ngit checkout \"$SHA\""],
      ["the head branch from the runner's environment", "git fetch origin \"$GITHUB_HEAD_REF\""],
      ["the head sha read from the event file",
        "H=$(jq -r .pull_request.head.sha \"$GITHUB_EVENT_PATH\")\ngit fetch origin \"$H\""],
    ])("refuses a multi-line run step that fetches pull request code through %s", (_label, run) => {
      expect(underTarget({ run })).toEqual(fetchesPullRequestCode);
    });

    it("refuses a run step that reaches the head commit through step or job env", () => {
      const head = "${{ github.event.pull_request.head.sha }}";
      expect(underTarget({ env: { H: head }, run: "git fetch origin \"$H\"" })).toEqual(fetchesPullRequestCode);
      expect(workflowRunnerViolations(
        base({ "runs-on": "ubuntu-latest", env: { H: head }, steps: [{ run: "set -e\ngit fetch origin $H" }] },
          { pull_request_target: null }),
        "t.yml",
      )).toEqual(fetchesPullRequestCode);
      const workflowEnv = stringifyYaml({
        on: { pull_request_target: null },
        permissions: { contents: "read" },
        env: { REF: "${{ github.head_ref }}" },
        jobs: { check: { "runs-on": "ubuntu-latest", steps: [{ run: "gh repo clone o/r -- --branch \"$REF\"" }] } },
      });
      expect(workflowRunnerViolations(workflowEnv, "t.yml")).toEqual(fetchesPullRequestCode);
      // The same reference with no git or gh in the step is not a checkout.
      expect(underTarget({ env: { H: head }, run: "echo \"$H\"" })).toEqual([]);
    });

    describe("pull request references passed between steps", () => {
      const head = "${{ github.event.pull_request.head.sha }}";
      const writeHead = { id: "a", run: `echo "sha=${head}" >> "$GITHUB_OUTPUT"` };
      const steps = (...list: Record<string, unknown>[]) => workflowRunnerViolations(
        base({ "runs-on": "ubuntu-latest", steps: list }, { pull_request_target: null }),
        "t.yml",
      );
      const job = (extra: Record<string, unknown>, ...list: Record<string, unknown>[]) => workflowRunnerViolations(
        base({ "runs-on": "ubuntu-latest", steps: list, ...extra }, { pull_request_target: null }),
        "t.yml",
      );
      const reason = (text: string) => [`t.yml:check ${text} under pull_request_target`];
      const fetches = reason("fetches pull request code in a run step");

      it.each<[string, Record<string, unknown>[], string[]]>([
        ["an output read in a later script", [writeHead, { run: "git fetch origin ${{ steps.a.outputs.sha }}" }], fetches],
        ["an output read through a later step's env", [
          { id: "a", env: { H: head }, run: "echo \"sha=$H\" >> $GITHUB_OUTPUT" },
          { env: { S: "${{ steps.a.outputs.sha }}" }, run: "set -e\ngit checkout \"$S\"" },
        ], fetches],
        ["an output relayed through a step that runs no git", [
          writeHead,
          { id: "b", run: "echo \"relay=${{ steps.a.outputs.sha }}\" >> \"$GITHUB_OUTPUT\"" },
          { run: "gh pr diff ${{ steps.b.outputs.relay }}" },
        ], fetches],
        ["the head the API returned, written by the step that fetched it", [
          { id: "a", run: "gh api repos/o/r/pulls/7 --jq .head.sha >> \"$GITHUB_OUTPUT\"" },
        ], fetches],
        ["$GITHUB_ENV", [{ run: `echo "PR_SHA=${head}" >> "$GITHUB_ENV"` }, { run: "git fetch origin \"$PR_SHA\"" }],
          reason("exports a pull request reference through $GITHUB_ENV or $GITHUB_PATH")],
        ["$GITHUB_PATH", [{ env: { REF: "${{ github.head_ref }}" }, run: "echo \"$RUNNER_TEMP/$REF\" >> $GITHUB_PATH" }],
          reason("exports a pull request reference through $GITHUB_ENV or $GITHUB_PATH")],
        ["an action input", [writeHead, {
          uses: "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1",
          with: { ref: "${{ steps.a.outputs.sha }}", "persist-credentials": false },
        }], reason("passes a pull request reference from an earlier step to an action")],
      ])("refuses a pull request reference handed on through %s", (_label, list, expected) => {
        expect(steps(...list)).toEqual(expected);
      });

      it.each<[string, string]>([
        ["the whole context serialized", "git fetch origin \"$(echo '${{ toJSON(steps) }}' | jq -r .a.outputs.sha)\""],
        ["a bracketed output name", "git fetch origin ${{ steps.a.outputs['sha'] }}"],
        ["a bracketed step id", "git fetch origin ${{ steps['a'].outputs.sha }}"],
        ["a wildcard step", "git fetch origin ${{ join(steps.*.outputs.sha, ' ') }}"],
        ["upper-case context and property names", "git fetch origin ${{ STEPS.A.OUTPUTS.sha }}"],
      ])("refuses a tainted step output read through %s", (_label, run) => {
        expect(steps(writeHead, { run })).toEqual(fetches);
      });

      it("lets an exact read of an untainted step through while another step is tainted", () => {
        expect(steps(
          { id: "clean", run: "echo \"base=abc\" >> \"$GITHUB_OUTPUT\"" },
          writeHead,
          { run: "git -C policy cat-file -e ${{ steps.clean.outputs.base }}" },
        )).toEqual([]);
      });

      it.each<[string, Record<string, unknown>]>([
        ["a github-script input", {
          uses: "actions/github-script@60a0d83039c74a4aee543508d2ffcb1c3799cdea",
          with: { script: "await exec.exec('git', ['fetch', 'origin', context.payload.pull_request.head.sha])" },
        }],
        ["an action's env", {
          uses: "some/action@60a0d83039c74a4aee543508d2ffcb1c3799cdea",
          env: { REF: "${{ github.event.pull_request.head.ref }}" },
        }],
      ])("refuses pull request code handed straight to an action through %s", (_label, step) => {
        expect(steps(step)).toEqual(reason("passes pull request code to an action"));
      });

      it.each([
        ["the head repository's clone URL", "url=$(gh api repos/o/r/pulls/7 --jq .head.repo.clone_url)\ngit clone \"$url\" pr"],
        ["the head repository's name", "gh repo clone \"$(gh api repos/o/r/pulls/7 --jq '.head.repo.full_name')\""],
        ["a jq pipe from .head", "sha=$(gh api repos/o/r/pulls/7 | jq -r '.head | .sha')\ngit fetch origin \"$sha\""],
      ])("refuses a run step that reaches %s", (_label, run) => {
        expect(steps({ run })).toEqual(fetches);
      });

      it("refuses a job output that maps a tainted step output", () => {
        expect(job({ outputs: { sha: "${{ steps.a.outputs.sha }}" } }, writeHead))
          .toEqual(reason("maps a pull request reference to a job output"));
      });

      it("lets a tainted output gate a later git step, and an untainted one feed it", () => {
        expect(steps(
          { id: "snapshot", run: "gh api repos/o/r/pulls/7 --jq .base.sha | sed 's/^/base_sha=/' >> \"$GITHUB_OUTPUT\"" },
          { id: "current", env: { H: head }, run: "echo \"superseded=$([ \"$H\" = x ] && echo true || echo false)\" >> \"$GITHUB_OUTPUT\"" },
          { if: "steps.current.outputs.superseded != 'true'", env: { B: "${{ steps.snapshot.outputs.base_sha }}" },
            run: "git -C policy rev-parse HEAD | grep -qx \"$B\"" },
        )).toEqual([]);
      });
    });

    it("reads secrets as an expression context, not as a word in a script", () => {
      expect(underTarget({ run: "cat secrets.txt && git log --oneline -1" })).toEqual([]);
    });
  });

  it.each([
    ["dot access", "${{ secrets.R2_BUCKET }}"],
    ["dot access with whitespace", "${{\n secrets \t . \n R2_ACCESS_KEY_ID \n}}"],
    ["single-quoted bracket access", "${{ secrets['R2_SECRET_ACCESS_KEY'] }}"],
    ["double-quoted bracket access", '${{ secrets["R2_ACCOUNT_ID"] }}'],
    ["single-quoted bracket access with whitespace", "${{\nsecrets \t [ \n 'R2_BUCKET' \t ]\n}}"],
    ["double-quoted bracket access with whitespace", '${{\tsecrets [\t "R2_BUCKET" \n ]\t}}'],
    ["context serialization", "${{ toJSON(secrets) }}"],
    ["context serialization with whitespace and mixed case", "${{ ToJson(\n SeCrEtS \t) }}"],
    ["the whole context", "${{ secrets }}"],
    ["the whole context passed to a function", "${{ format('{0}', secrets) }}"],
    ["a computed secret name", "${{ secrets[inputs.secret_name] }}"],
    ["a constructed secret name", "${{ secrets[format('R2_{0}', 'BUCKET')] }}"],
    ["a wildcard secret lookup", "${{ secrets.* }}"],
    ["access after a quoted expression terminator", "${{ format('}}{0}', secrets.R2_BUCKET) }}"],
    ["access after an unrelated expression", "${{ secrets.GITHUB_TOKEN }}:${{ secrets['R2_BUCKET'] }}"],
    ["an expression inside shell quotes", "echo '${{ secrets['R2_BUCKET'] }}'"],
  ])("rejects a release-secret mutation using %s", (_name, value) => {
    const workflow = parseYaml("jobs:\n  consumer:\n    runs-on: self-hosted\n    env:\n      VALUE: public\n    steps:\n      - run: 'true'\n") as {
      jobs: { consumer: { env: { VALUE: string }; environment?: string | { name: string } } };
    };
    const check = () => assertReleaseSecretEnvironments(stringifyYaml(workflow), "mutation.yml");
    expect(check).not.toThrow();
    workflow.jobs.consumer.env.VALUE = value;
    expect(check).toThrow("mutation.yml:consumer reads release secrets without environment: release");
    workflow.jobs.consumer.environment = "staging";
    expect(check).toThrow("mutation.yml:consumer reads release secrets without environment: release");
    workflow.jobs.consumer.environment = "release";
    expect(check).not.toThrow();
    workflow.jobs.consumer.environment = { name: "release" };
    expect(check).not.toThrow();
  });

  it.each<[string, Record<string, unknown>]>([
    ["inherited secrets", { uses: "./.github/workflows/publish.yml", secrets: "inherit" }],
    ["an R2-named reusable-workflow secret", {
      uses: "./.github/workflows/publish.yml",
      secrets: { R2_BUCKET: "${{ inputs.bucket }}" },
    }],
    ["an R2-named secret sourced from another credential", {
      uses: "./.github/workflows/publish.yml",
      secrets: { R2_SECRET_ACCESS_KEY: "${{ secrets.RELEASE_ACCESS_KEY }}" },
    }],
    ["a renamed reusable-workflow secret", {
      uses: "./.github/workflows/publish.yml",
      secrets: { credential: "${{ secrets.R2_SECRET_ACCESS_KEY }}" },
    }],
    ["a single-quoted reusable-workflow secret", {
      uses: "./.github/workflows/publish.yml",
      secrets: { credential: "${{ secrets [ 'R2_BUCKET' ] }}" },
    }],
    ["a double-quoted reusable-workflow secret", {
      uses: "./.github/workflows/publish.yml",
      secrets: { credential: '${{ secrets [ "R2_ACCOUNT_ID" ] }}' },
    }],
    ["the whole context passed to a reusable workflow", {
      uses: "./.github/workflows/publish.yml",
      with: { credentials: "${{ secrets }}" },
    }],
    ["a serialized context passed to a reusable workflow", {
      uses: "./.github/workflows/publish.yml",
      with: { credentials: "${{ toJSON(secrets) }}" },
    }],
    ["an implicit conditional expression", {
      "runs-on": "self-hosted", if: "contains(toJSON(secrets), 'R2_')", steps: [{ run: "true" }],
    }],
    ["an implicit step condition", {
      "runs-on": "self-hosted", steps: [{ if: "contains(toJSON(secrets), 'R2_')", run: "true" }],
    }],
  ])("rejects a release-secret mutation using %s", (_name, job) => {
    const workflow = { jobs: { consumer: { "runs-on": "self-hosted", steps: [{ run: "true" }] } as Record<string, unknown> } };
    const check = () => assertReleaseSecretEnvironments(stringifyYaml(workflow), "mutation.yml");
    expect(check).not.toThrow();
    workflow.jobs.consumer = job;
    expect(check).toThrow("mutation.yml:consumer reads release secrets without environment: release");
  });

  it("rejects workflow-level secret mutations inherited by an unprotected job", () => {
    const workflow = {
      env: { VALUE: "public" },
      jobs: { consumer: { "runs-on": "self-hosted", steps: [{ run: "true" }] } },
    };
    const check = () => assertReleaseSecretEnvironments(stringifyYaml(workflow), "mutation.yml");
    expect(check).not.toThrow();
    workflow.env.VALUE = '${{ secrets [ "R2_BUCKET" ] }}';
    expect(check).toThrow("mutation.yml:consumer reads release secrets without environment: release");
  });

  it.each([
    "${{ secrets.GITHUB_TOKEN }}",
    "${{ secrets [ 'GITHUB_TOKEN' ] }}",
    '${{ secrets [ "GITHUB_TOKEN" ] }}',
    "${{ inputs.secrets }}",
    "${{ toJSON(inputs.secrets) }}",
    "${{ format('{0}', 'secrets.R2_BUCKET') }}",
    "${{ 'escaped '' secrets.R2_BUCKET' }}",
    '${{ "secrets.R2_BUCKET" }}',
    "secrets.R2_BUCKET is an example outside an expression",
  ])("allows unrelated or literal secret text: %s", (value) => {
    const workflow = { jobs: { consumer: { "runs-on": "self-hosted", env: { VALUE: value }, steps: [{ run: "true" }] } } };
    expect(() => assertReleaseSecretEnvironments(stringifyYaml(workflow), "allowed.yml")).not.toThrow();
  });

  it("allows a reusable workflow to receive an unrelated secret", () => {
    const workflow = {
      jobs: { consumer: { uses: "./.github/workflows/publish.yml", secrets: { token: "${{ secrets.GITHUB_TOKEN }}" } } },
    };
    expect(() => assertReleaseSecretEnvironments(stringifyYaml(workflow), "allowed.yml")).not.toThrow();
  });

  it("allows literal if fields in environment values and action inputs", () => {
    const workflow = {
      jobs: {
        consumer: {
          "runs-on": "self-hosted",
          env: { if: "secrets.R2_BUCKET" },
          steps: [{ uses: "./.github/actions/check", with: { if: "secrets.R2_BUCKET" } }],
        },
      },
    };
    expect(() => assertReleaseSecretEnvironments(stringifyYaml(workflow), "allowed.yml")).not.toThrow();
  });

  it("runs the R2 credential probe only by manual dispatch from main and only under _ci-probe/", () => {
    const workflow = readRepoFile(".github/workflows/r2-probe.yml");
    const trigger = workflow.slice(workflow.indexOf("\non:"), workflow.indexOf("\npermissions:"));
    // The probe writes to the live release bucket, so no repository event may
    // start it: only an operator's dispatch.
    expect(trigger.trim()).toBe("on:\n  workflow_dispatch:");
    expect(workflowJobs(workflow).get("probe")).toMatch(/^ {4}if: github\.ref == 'refs\/heads\/main'$/mu);
    expect(workflow).toMatch(/^ {2}contents: read$/mu);
    expect(workflow).not.toContain("continue-on-error");
    expect(workflow).not.toMatch(/set -[a-z]*x/u);
    for (const name of ["R2_ACCOUNT_ID", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY", "R2_BUCKET"]) {
      expect(workflow).toContain(`${name}: \${{ secrets.${name} }}`);
    }
    expect(workflow.match(/secrets\.[A-Z0-9_]+/gu)?.sort()).toEqual(
      ["secrets.R2_ACCESS_KEY_ID", "secrets.R2_ACCOUNT_ID", "secrets.R2_BUCKET", "secrets.R2_SECRET_ACCESS_KEY"],
    );
    expect(workflow).toContain("PROBE_KEY: _ci-probe/${{ github.run_id }}-${{ github.run_attempt }}.txt");
    for (const operation of ["put-object", "list-objects-v2", "delete-object"]) {
      expect(workflow).toContain(`r2 ${operation} `);
    }
  });

  it("pins release coordination and tag Linux builds to hosted ARM64", () => {
    const linuxRunner = "runs-on: ubuntu-24.04-arm";
    const installers = workflowJobs(readRepoFile(".github/workflows/build-installers.yml"));
    for (const id of ["release-profile", "dev-plan", "publish-release", "publish-r2", "installer-gate"]) {
      const body = installers.get(id);
      if (body === undefined) throw new Error(`build-installers.yml has no ${id} job`);
      expect(body.match(/^ {4}runs-on: .*$/gmu), id).toEqual([`    ${linuxRunner}`]);
    }
    expect(installers.get("installers")).toMatch(/^ {12}os: ubuntu-24\.04-arm\n {12}target: linux$/mu);
    expect(installers.get("dev-installers")).toMatch(/^ {12}os: ubuntu-24\.04\n {12}target: linux$/mu);
    const probe = workflowJobs(readRepoFile(".github/workflows/r2-probe.yml")).get("probe");
    if (probe === undefined) throw new Error("r2-probe.yml has no probe job");
    expect(probe.match(/^ {4}runs-on: .*$/gmu)).toEqual([`    ${linuxRunner}`]);
    // No workflow reads a runner from a repository variable any more, so the
    // AVE_*_RUNNER variables can be deleted without changing any run.
    for (const name of workflowFileNames()) {
      expect(readRepoFile(`.github/workflows/${name}`), name).not.toMatch(/vars\.AVE_[A-Z]+_RUNNER/u);
    }
    expect(existsSync(resolve(root, ".github/scripts/require-runner-vars.sh"))).toBe(false);
  });

  it("ships x64 Linux installers from any runner arch and refuses a foreign-arch binary", () => {
    const release = parseYaml(readRepoFile(".github/workflows/build-installers.yml")).jobs.installers;
    const ci = parseYaml(readRepoFile(".github/workflows/ci.yml")).jobs["packaged-smoke-linux"];
    const actionPath = "./.github/actions/package-linux";
    const action = parseYaml(readRepoFile(".github/actions/package-linux/action.yml"));
    const buildInstallers = readRepoFile("scripts/build-installers.mjs");
    const afterPack = readRepoFile("scripts/electron-after-pack.cjs");

    const releaseSteps = release.steps as Array<{ uses?: string; name?: string }>;
    const releaseBuild = releaseSteps.findIndex(step => step.uses === actionPath);
    expect(releaseBuild).toBeGreaterThan(-1);
    expect(release.steps[releaseBuild]).toMatchObject({
      if: "matrix.target == 'linux'",
      with: { "allow-cross-build": "true" },
    });
    expect(releaseBuild).toBeLessThan(releaseSteps.findIndex(step => step.name === "Upload installers"));
    expect(ci.steps).toContainEqual({ uses: actionPath });
    expect(ci["continue-on-error"]).toBeUndefined();
    expect(action.inputs["allow-cross-build"].default).toBe("false");

    const steps = action.runs.steps as Array<{ id?: string; run?: string; if?: string; "continue-on-error"?: boolean }>;
    const build = steps.findIndex(step => step.run?.includes("node scripts/build-installers.mjs"));
    const audit = steps.findIndex(step => step.run?.startsWith("node scripts/verify-linux-package-arch.mjs"));
    const smoke = steps.findIndex(step => step.run?.includes("xvfb-run -a node"));
    expect(build).toBeGreaterThan(-1);
    expect(audit).toBeGreaterThan(build);
    expect(smoke).toBeGreaterThan(audit);
    expect(steps[audit].run).toBe("node scripts/verify-linux-package-arch.mjs --release-dir release --arch x64 --require-installers");
    expect(steps[audit].if).toBeUndefined();
    expect(steps[smoke].if).toBe("steps.host.outputs.arch == 'x86_64' && inputs.launch-checks == 'true'");
    expect(action.inputs["launch-checks"].default).toBe("true");
    expect(steps[smoke].run).toContain("for check in smoke-packaged-app packaged-escape-gate; do");
    expect(steps.every(step => step["continue-on-error"] === undefined)).toBe(true);

    // Cross mode: target-arch node_modules from the frozen lockfile with no
    // install script, node-pty compiled by the cross toolchain, and no
    // electron-builder rebuild with the host compiler.
    expect(buildInstallers).toContain('"--frozen-lockfile", "--ignore-scripts", `--cpu=${arch}`, "--os=linux"');
    expect(buildInstallers).toContain('"arm64->x64": { triple: "x86_64-linux-gnu", gypArch: "x64" }');
    expect(buildInstallers).toContain("requires --skip-native-rebuild");
    expect(buildInstallers).toContain("cross-build: node-pty compiled as");
    // The node-pty prebuild and shell filter use the package architecture.
    expect(afterPack).toContain("pruneForeignNodePtyPrebuilds(context);");
    expect(afterPack).toContain("stagePackagedLinuxShellFilter(resources, arch);");
  });

  it("builds macOS and Windows installers on pinned hosted images", () => {
    const installers = workflowJobs(readRepoFile(".github/workflows/build-installers.yml")).get("installers");
    if (installers === undefined) throw new Error("build-installers.yml has no installers job");

    // Each matrix entry names a pinned hosted image.
    expect(installers.match(/^ {12}os: .*$/gmu)).toEqual([
      "            os: macos-15",
      "            os: ubuntu-24.04-arm",
      "            os: windows-2025",
    ]);
    expect(installers.match(/^ {4}runs-on: .*$/gmu)).toEqual(["    runs-on: ${{ matrix.os }}"]);

    // Every step runs in one shell that exists on all three hosts.
    expect(installers).toMatch(/^ {4}defaults: &installer-defaults\n {6}run:\n {8}shell: bash$/mu);

    // The checkout keeps no token, and Node is the pinned 24 rather than the
    // image's own. Nothing is left over from a self-hosted runner: no clean
    // or build-output removal for a persistent workspace, and no branch on
    // the runner's environment, since every job runs on a hosted image.
    expect(installers).toMatch(/^ {10}persist-credentials: false$/mu);
    expect(installers).not.toContain("Remove build output");
    for (const name of workflowFileNames()) {
      expect(readRepoFile(`.github/workflows/${name}`), name).not.toContain("runner.environment");
    }
    expectPinnedAction(installers, "actions/setup-node");
    expect(installers).toContain('node-version: "24"');
    const setupNode = installers.indexOf("uses: actions/setup-node@");
    expect(setupNode).toBeGreaterThan(installers.indexOf("uses: actions/checkout@"));
    expect(setupNode).toBeLessThan(installers.indexOf("node scripts/build-installers.mjs"));

    // Every workflow gets bun from the shared setup-bun action, with the
    // version from .bun-version (ci.yml checks the repository out under ave/).
    // The action installs under RUNNER_TEMP, so it never replaces the owner's
    // bun, and its last step proves the job-local pinned bun is on PATH.
    expect(installers).toContain(
      "        uses: ./.github/actions/setup-bun\n"
        + "        env:\n"
        + `          GITHUB_TOKEN: ${githubExpression("github.token")}\n`
        + "        with:\n"
        + "          bun-version-file: .bun-version\n",
    );
    expect(installers.indexOf("uses: ./.github/actions/setup-bun")).toBeLessThan(
      installers.indexOf("bun install --frozen-lockfile"),
    );
    expect(readRepoFile(".bun-version")).toMatch(/^\d+\.\d+\.\d+\n$/u);
    const ci = readRepoFile(".github/workflows/ci.yml");
    const dependencies = readRepoFile(".github/actions/setup-linux-ci-dependencies/action.yml");
    const ciSetupSource = ci + dependencies;
    const ciSetups = ciSetupSource.match(/uses: \.\/ave\/\.github\/actions\/setup-bun\n/gu)?.length ?? 0;
    expect(ciSetups).toBeGreaterThan(0);
    expect(ciSetupSource.match(/bun-version-file: ave\/\.bun-version\n/gu)?.length).toBe(ciSetups);
    for (const name of readdirSync(resolve(root, ".github/workflows")).filter((entry) => /\.ya?ml$/u.test(entry))) {
      expect(
        readRepoFile(`.github/workflows/${name}`),
        `${name}: install bun through .github/actions/setup-bun, not oven-sh/setup-bun directly`,
      ).not.toContain("oven-sh/setup-bun");
    }

    // oven-sh/setup-bun checks no digest on a download or a cache hit, and on
    // Windows it symlinks bunx.exe to bun.exe, which a runner service account
    // lacks the privilege for (EPERM). The action installs the release
    // archive itself on every OS, only after its SHA-256 matches the pin and
    // the release's SHASUMS256.txt.
    const setupBun = readRepoFile(".github/actions/setup-bun/action.yml");
    expect(setupBun).not.toContain("oven-sh/setup-bun");
    expect(setupBun).toContain("    - if: runner.os == 'Windows'\n");
    const archiveScript = readRepoFile(".github/actions/setup-bun/bun-archive.sh");
    expect(archiveScript).toContain('base="https://github.com/oven-sh/bun/releases/download/bun-v${VERSION}"');
    expect(archiveScript).toContain('for file in "$ASSET.zip" SHASUMS256.txt; do');
    // Each install step on its own: a string the Verify step also holds (its
    // own version compare) must not satisfy a check meant for these.
    const stepBetween = (from: string, to: string): string => {
      const start = setupBun.indexOf(from);
      const end = setupBun.indexOf(to, start);
      expect(start, `${from} is missing`).toBeGreaterThan(-1);
      expect(end, `${to} does not follow ${from}`).toBeGreaterThan(start);
      return setupBun.slice(start, end);
    };
    const posixStep = stepBetween(
      "name: Install the pinned bun release\n",
      "name: Install the pinned bun release (Windows)",
    );
    const bunStep = stepBetween(
      "name: Install the pinned bun release (Windows)",
      "name: Provide Python for node-gyp (Windows)",
    );
    const pythonStep = stepBetween(
      "name: Provide Python for node-gyp (Windows)",
      "name: Verify bun is the job-local pinned build",
    );
    for (const step of [posixStep, bunStep, pythonStep]) {
      expect(step).toMatch(/\n {6}run: \|\n {8}set -euo pipefail\n/u);
    }
    // Every .bun-version release asset has its own reviewed pin row, and any
    // other version or asset falls through to a refusal. A .bun-version bump
    // without new pin rows fails here, and the script refuses it too.
    const bunVersion = readRepoFile(".bun-version").trim();
    for (const asset of ["linux-x64", "linux-aarch64", "darwin-aarch64", "windows-x64", "windows-aarch64"]) {
      expect(archiveScript).toMatch(new RegExp(
        `\\n {6}${bunVersion.replace(/\./gu, "\\.")}:bun-${asset}\\) pinned=[0-9a-f]{64} ;;\\n`,
        "u",
      ));
    }
    expect(archiveScript).not.toContain(":bun-darwin-x64)");
    expect(archiveScript).toContain(
      '      *) echo "no pinned SHA-256 for $asset.zip of v$version" >&2; exit 1 ;;\n',
    );
    // Hit and miss share one verification: the miss-only block fetches and
    // closes before the digest is taken, and the zip must then match both the
    // pin and the release's SHASUMS256.txt. The script never extracts or
    // exits early, so nothing reaches an install step unverified.
    const fetchStart = archiveScript.indexOf(`    if [ "\${CACHE_HIT:-}" != true ]; then\n`);
    const fetchEnd = archiveScript.indexOf("    fi\n", fetchStart);
    const digest = archiveScript.indexOf('    actual="$(sha256sum < "$work/$ASSET.zip" | awk \'{ print $1 }\')"\n');
    const pinCompare = archiveScript.indexOf(
      '    if ! [[ "$PINNED" =~ ^[0-9a-f]{64}$ ]] || [ "$actual" != "$PINNED" ]; then\n'
        + '      echo "$ASSET.zip SHA-256 $actual does not match the pinned $PINNED" >&2\n'
        + "      exit 1\n",
    );
    const sumsCompare = archiveScript.indexOf(
      '    if ! [[ "$expected" =~ ^[0-9a-f]{64}$ ]] || [ "$actual" != "$expected" ]; then\n'
        + '      echo "$ASSET.zip SHA-256 $actual does not match the release\'s $expected" >&2\n'
        + "      exit 1\n",
    );
    expect(fetchStart).toBeGreaterThan(-1);
    expect(fetchEnd).toBeGreaterThan(fetchStart);
    expect(digest, "the digest is taken after the miss-only fetch").toBeGreaterThan(fetchEnd);
    expect(pinCompare).toBeGreaterThan(digest);
    expect(sumsCompare).toBeGreaterThan(pinCompare);
    expect(archiveScript.slice(fetchStart, fetchEnd)).not.toMatch(/sha256sum|exit|unzip|Expand-Archive/u);
    expect(archiveScript).not.toMatch(/\bunzip\b|Expand-Archive|\bcp |GITHUB_PATH|exit 0/u);
    // Each install step verifies first, with the hit flag of the cache step,
    // before it extracts, copies or puts anything on PATH.
    const verifyFirst = '      run: |\n        set -euo pipefail\n        bash "$ACTION_PATH/bun-archive.sh" verify\n';
    const cacheHitEnv = `        CACHE_HIT: ${githubExpression("steps.bun-archive-cache.outputs.cache-hit || steps.bun-archive-restore.outputs.cache-hit")}\n`;
    for (const [step, installs] of [
      [posixStep, ['unzip -q "$work/$ASSET.zip"', 'cp "$work/out/$ASSET/bun" "$bin/bun"', 'cp "$work/out/$ASSET/bun" "$bin/bunx"', 'echo "$bin" >> "$GITHUB_PATH"']],
      [bunStep, ['System32/tar.exe" -xf', 'cp "$work/out/$ASSET/bun.exe" "$bin/bun.exe"', 'cp "$work/out/$ASSET/bun.exe" "$bin/bunx.exe"', '>> "$GITHUB_PATH"']],
    ] as const) {
      expect(step).toContain(cacheHitEnv);
      const verify = step.indexOf(verifyFirst);
      expect(verify).toBeGreaterThan(-1);
      for (const install of installs) {
        const at = step.indexOf(install);
        expect(at, `${install} is missing`).toBeGreaterThan(-1);
        expect(at, `${install} runs before the zip is verified`).toBeGreaterThan(verify + verifyFirst.length);
      }
      expect(step).toContain('rm -rf "$work/out"');
      expect(step).not.toContain('rm -rf "$work"\n');
    }
    expect(setupBun).toContain("    - if: runner.os != 'Windows'\n      name: Install the pinned bun release\n");
    const setup = parseYaml(setupBun);
    const setupSteps: Record<string, unknown>[] = setup.runs.steps;
    const archiveCache = setupSteps.find((step) => step.id === "bun-archive-cache");
    const archiveMetadata = setupSteps.find((step) => step.id === "bun-archive");
    if (!archiveCache || !archiveMetadata) throw new Error("setup-bun lost its archive metadata or cache step");
    // Both cache modes use the same archive key and verification.
    expect(archiveMetadata.if).toBeUndefined();
    expect(archiveCache.if).toBe("inputs.cache-mode != 'restore-only'");
    expect(archiveCache.uses).toBe("actions/cache@55cc8345863c7cc4c66a329aec7e433d2d1c52a9");
    expect(archiveCache.with).toEqual({ path: `${githubExpression("runner.temp")}/bun-download`, key: githubExpression("steps.bun-archive.outputs.key") });
    expect(setupSteps.indexOf(archiveCache)).toBeGreaterThan(setupSteps.indexOf(archiveMetadata));
    const archiveRestore = setupSteps.find((step) => step.id === "bun-archive-restore");
    expect(archiveRestore?.if).toBe("inputs.cache-mode == 'restore-only'");
    expect(archiveRestore?.uses).toBe("actions/cache/restore@55cc8345863c7cc4c66a329aec7e433d2d1c52a9");
    expect(archiveRestore?.with).toEqual(archiveCache.with);
    const pythonCache = setupSteps.find((step) => step.id === "python-archive-cache");
    const pythonRestore = setupSteps.find((step) => step.id === "python-archive-restore");
    expect(pythonCache?.if).toBe("runner.os == 'Windows' && inputs.cache-mode != 'restore-only'");
    expect(pythonRestore?.if).toBe("runner.os == 'Windows' && inputs.cache-mode == 'restore-only'");
    expect(pythonRestore?.uses).toBe(archiveRestore?.uses);
    expect(pythonRestore?.with).toEqual(pythonCache?.with);
    const pythonCompare = pythonStep.indexOf(
      '        if [ "$actual" != "$PYTHON_NUPKG_SHA256" ]; then\n'
        + "          echo \"python.$PYTHON_VERSION.nupkg SHA-256 '$actual' does not match the pinned $PYTHON_NUPKG_SHA256\" >&2\n"
        + "          exit 1\n",
    );
    expect(pythonCompare).toBeGreaterThan(-1);
    for (const install of ['System32/tar.exe" -xf', 'mv "$work/out/tools" "$dest"', '>> "$GITHUB_ENV"']) {
      const at = pythonStep.indexOf(install);
      expect(at, `${install} is missing`).toBeGreaterThan(-1);
      expect(pythonCompare, `${install} runs before the package is verified`).toBeLessThan(at);
    }
    // A Windows path holds backslashes, and sha256sum given one escapes its
    // output with a leading "\\": the digest is read from stdin instead.
    expect(archiveScript).toContain('actual="$(sha256sum < "$work/$ASSET.zip" | awk');
    expect(setupBun).not.toMatch(/sha256sum "/u);

    // node-gyp needs Python during bun install. On Windows the action unpacks
    // the PSF NuGet package under RUNNER_TEMP against a pinned SHA-256 and
    // points only PYTHON at it, before the action returns to bun install;
    // actions/setup-python would run a machine-wide installer and rewrite
    // uninstall registry entries on the owner's machine.
    expect(setupBun).toContain(
      "    - if: runner.os == 'Windows'\n"
        + "      name: Provide Python for node-gyp (Windows)\n",
    );
    expect(setupBun).toMatch(/^ {8}PYTHON_VERSION: 3\.12\.\d+\n {8}PYTHON_NUPKG_SHA256: [0-9a-f]{64}\n/mu);
    expect(setupBun).toContain('"https://api.nuget.org/v3-flatcontainer/python/$PYTHON_VERSION/python.$PYTHON_VERSION.nupkg"');
    expect(setupBun).toContain('if [ "$actual" != "$PYTHON_NUPKG_SHA256" ]; then');
    expect(setupBun).toContain('dest="$RUNNER_TEMP/python-$PYTHON_VERSION"');
    expect(setupBun).toContain('echo "PYTHON=$(cygpath -w "$dest/python.exe")" >> "$GITHUB_ENV"');
    expect(setupBun).not.toMatch(/uses: actions\/setup-python@/u);
    expect(setupBun.indexOf("name: Provide Python for node-gyp (Windows)")).toBeLessThan(
      setupBun.indexOf("name: Verify bun is the job-local pinned build"),
    );
    expect(setupBun).toContain('cp "$work/out/$ASSET/bun.exe" "$bin/bunx.exe"');
    expect(setupBun).not.toMatch(/\bln -s|ItemType SymbolicLink|mklink/u);
    expect(setupBun).toContain("    - name: Verify bun is the job-local pinned build\n");
    expect(setupBun).toContain("for tool in bun bunx; do");

    expect(installers).toContain("uses: ./.github/actions/cache-installer-downloads");
    expect(installers).toContain("uses: ./.github/actions/cache-runtime-tools");
  });

  it("authorizes machine installation only on the hosted Windows installer job", () => {
    // These steps claim HKCU ave://, install machine-wide and uninstall, so
    // they need a disposable machine. Only the dedicated Windows dispatch
    // authorizes these operations.
    const workflows = readdirSync(resolve(root, ".github/workflows")).filter((name) => /\.ya?ml$/u.test(name));
    let authorizations = 0;
    for (const name of workflows) {
      for (const line of readRepoFile(`.github/workflows/${name}`).split("\n")) {
        if (!/AVE_ALLOW_[A-Z_]*(DISPOSABLE|DESTRUCTIVE)[A-Z_]*:/u.test(line)) continue;
        authorizations += 1;
        expect(name).toBe("build-installers.yml");
        expect(line, `${name}: ${line.trim()}`).toMatch(/: \$\{\{ matrix\.target == 'win' && github\.event_name == 'workflow_dispatch' && inputs\.installer_scope == 'windows-disposable' && '1' \|\| '' \}\}$/u);
      }
    }
    // Data preservation needs no separate data-deletion authorization.
    expect(authorizations).toBe(1);

    const installers = workflowJobs(readRepoFile(".github/workflows/build-installers.yml")).get("installers");
    if (installers === undefined) throw new Error("build-installers.yml has no installers job");
    expect(installers).toMatch(/^ {12}os: windows-2025\n {12}target: win$/mu);
    expect(readRepoFile("scripts/smoke-packaged-app.mjs")).toContain('target === "win" && installerSmokeEnabled');
  });

  it("provides the AWS CLI from a signature-checked official build before any aws call", () => {
    const install = "bash .github/scripts/install-aws-cli.sh";
    const jobs = [
      ["publish-r2", workflowJobs(readRepoFile(".github/workflows/build-installers.yml")).get("publish-r2")],
      ["probe", workflowJobs(readRepoFile(".github/workflows/r2-probe.yml")).get("probe")],
    ] as const;
    for (const [id, body] of jobs) {
      if (body === undefined) throw new Error(`no ${id} job`);
      expect(jobRunCommands(body).filter((command) => command.includes("install-aws-cli")), id).toEqual([install]);
      const at = body.indexOf(install);
      const step = body.slice(body.lastIndexOf("\n      - ", at), body.indexOf("\n      - ", at));
      // No secret is in scope while a downloaded installer runs.
      expect(step, id).not.toContain("secrets.");
      expect(step, id).not.toContain("continue-on-error");
      expect(body.indexOf("uses: actions/checkout@"), id).toBeLessThan(at);
      expect(at, id).toBeLessThan(body.indexOf("aws --version"));
      expect(at, id).toBeLessThan(body.indexOf("secrets."));
    }

    const script = readRepoFile(".github/scripts/install-aws-cli.sh");
    const fingerprint = "FB5DB77FD5C118B80511ADA8A6310ACC4672475C";
    expect(script).toContain(`AWS_CLI_KEY_FINGERPRINT="${fingerprint}"`);
    expect(script).toMatch(/^AWS_CLI_VERSION="2\.\d+\.\d+"$/mu);
    expect(script).toContain('url="https://awscli.amazonaws.com/awscli-exe-linux-${arch}-${AWS_CLI_VERSION}.zip"');
    expect(script).toContain('--output "$work/awscliv2.sig" "$url.sig"');
    expect(script).toContain('gpg --batch --status-fd 1 --verify "$work/awscliv2.sig" "$work/awscliv2.zip"');
    expect(script).toContain("GOODSIG");
    expect(script).toContain("VALIDSIG");
    expect(script).toContain("GNUPGHOME");
    expect(script).toContain('"$work/aws/install" --install-dir "$prefix" --bin-dir "$bin_dir"');
    expect(script).toContain('echo "$bin_dir" >> "$GITHUB_PATH"');
    expect(script.indexOf("--verify")).toBeLessThan(script.indexOf("unzip -q"));
    expect(script).not.toMatch(/\bsudo\b|set -[a-z]*x|\|\s*(ba)?sh\b/u);

    const key = readRepoFile(".github/scripts/aws-cli-team-public-key.asc");
    expect(key.startsWith("-----BEGIN PGP PUBLIC KEY BLOCK-----\n")).toBe(true);
    expect(key.trimEnd().endsWith("-----END PGP PUBLIC KEY BLOCK-----")).toBe(true);
  });

  it("keeps privileged workflows on trusted default-branch events", () => {
    const deploy = readRepoFile(".github/workflows/web-deploy.yml");
    expect(deploy).toContain("repository_dispatch:");
    expect(deploy).not.toContain("workflow_dispatch:");
    expect(deploy).not.toContain("pull_request:");

    const webCi = readRepoFile(".github/workflows/web-ci.yml");
    expect(webCi).not.toContain("CLOUDFLARE_API_TOKEN");
  });

  it("keeps every workflow self-contained: no cross-repository read token", () => {
    // The retired nightly E2E workflow checked out other (since archived)
    // repositories with this token. Verification is app-complete now; a
    // workflow that needs another repository's source is a regression.
    const workflows = readdirSync(resolve(root, ".github/workflows"))
      .filter((name) => /\.ya?ml$/u.test(name));
    expect(workflows.length).toBeGreaterThan(0);
    for (const name of workflows) {
      expect(
        readRepoFile(`.github/workflows/${name}`),
        `${name} reads another repository through AVE_REPO_READ_TOKEN`,
      ).not.toContain("AVE_REPO_READ_TOKEN");
    }
  });

  it("deploys only a digest-bound web export on the protected runner", () => {
    const workflow = readRepoFile(".github/workflows/web-deploy.yml");
    const build = workflow.slice(
      workflow.indexOf("  build:"),
      workflow.indexOf("  deploy:"),
    );
    const deploy = workflow.slice(workflow.indexOf("  deploy:"));

    expect(build).toContain("bun install --frozen-lockfile");
    expect(build).toContain("bun run build");
    expect(build).toContain("bundle.sha256");
    expect(build).toContain("artifact-digest");
    expect(build).not.toContain("environment: web-production");
    expect(build).not.toContain("CLOUDFLARE_API_TOKEN");

    expect(deploy).toContain("environment: web-production");
    expect(deploy).toContain("EXPECTED_BUNDLE_SHA256");
    expect(deploy).toContain("sha256sum -c bundle.sha256");
    expectPinnedAction(deploy, "cloudflare/wrangler-action");
    expect(deploy).toContain('wranglerVersion: "4.114.0"');
    // Ave's site is the static-assets Worker `ave-web` (ave.agent-connector.ai),
    // configured by web/wrangler.jsonc, which travels inside the verified bundle.
    expect(build).toContain("cp web/wrangler.jsonc staged-web/wrangler.jsonc");
    expect(deploy).toContain("EXPECTED_CONFIG_SHA256");
    expect(deploy).toContain("command: deploy --config wrangler.jsonc");
    expect(deploy).not.toContain("pages deploy");
    expect(deploy).not.toContain("actions/checkout");
    expect(deploy).not.toContain("setup-bun");
    expect(deploy).not.toContain("bun install");
    expect(deploy).not.toContain("bun run build");
  });

  it("pins every external workflow action to a reviewed commit SHA", () => {
    const workflowDirectory = resolve(root, ".github/workflows");
    const pins = new Map<string, { revision: string; at: string }>();
    // The repository's own composite actions call external actions too.
    const actionFiles = readdirSync(resolve(root, ".github/actions"))
      .map((entry) => `.github/actions/${entry}/action.yml`);
    expect(actionFiles.length).toBeGreaterThan(0);
    for (const name of [
      ...readdirSync(workflowDirectory).filter((entry) => /\.ya?ml$/u.test(entry))
        .map((entry) => `.github/workflows/${entry}`),
      ...actionFiles,
    ]) {
      const source = readRepoFile(name);
      for (const match of source.matchAll(/uses:\s+([^@\s]+)@([^\s#]+)([^\n]*)/gu)) {
        const [, action, revision, rest] = match;
        if (action.startsWith("./")) continue;
        expect(
          revision,
          `${name}: ${action} must be pinned to an immutable commit`,
        ).toMatch(/^[0-9a-f]{40}$/u);
        expect(
          rest,
          `${name}: ${action}@${revision} must name the version it was reviewed as`,
        ).toMatch(/^\s+#\s+v\d+(?:\.\d+)*\s*$/u);
        // One reviewed commit per action across every workflow, so a bump
        // cannot leave a stale or divergent pin behind.
        const seen = pins.get(action);
        if (seen === undefined) pins.set(action, { revision, at: name });
        else {
          expect(
            revision,
            `${name}: ${action} is pinned differently than in ${seen.at}`,
          ).toBe(seen.revision);
        }
      }
    }
    expect(pins.size).toBeGreaterThan(0);
  });

  it("runs no repository-hygiene gate ahead of a compile or test step", () => {
    const names = workflowFileNames();
    expect(names.length).toBeGreaterThan(0);

    let jobsCarryingGates = 0;
    for (const name of names) {
      const jobs = workflowJobs(readRepoFile(`.github/workflows/${name}`));
      expect(jobs.size, `${name}: no jobs parsed`).toBeGreaterThan(0);
      for (const [id, body] of jobs) {
        // Guard on the split itself. `workflowJobs` recognises a job by a
        // two-space-indented key, which a shell line inside a `run: |` block
        // could in principle imitate; the resulting fragment would carry no
        // steps and the scan below would quietly find nothing in it. Every real
        // job in this directory declares `steps:` or `uses:` at four spaces.
        expect(
          / {4}(steps|uses):/u.test(body),
          `${name}: "${id}" was parsed as a job but declares no steps — ` +
            "the job splitter mis-read this file",
        ).toBe(true);
        const commands = jobRunCommands(body);
        const firstHygiene = firstCommandIndex(commands, REPOSITORY_HYGIENE);
        if (firstHygiene < 0) continue;
        jobsCarryingGates += 1;
        const lastVerification = lastCommandIndex(commands, VERIFIES_THE_CODE);
        if (lastVerification < 0) continue;
        expect(
          firstHygiene,
          `${name}: job "${id}" runs the hygiene gate(s) ` +
            `${matched(commands, REPOSITORY_HYGIENE).join(", ")} before the ` +
            `step \`${commands[lastVerification] as string}\`. A job stops at ` +
            "its first failed step, so a stale manifest there skips the steps " +
            "that verify the code and leaves a red check meaning \"nothing " +
            "was verified\", which is indistinguishable from \"something was " +
            "verified and failed\". Put every hygiene gate after the last " +
            "compile or test step in its job, or in a job of its own — and if " +
            "it moves to a job of its own, read the note on the " +
            "build-and-test test below first.",
        ).toBeGreaterThan(lastVerification);
      }
    }
    // One today: ci.yml's build-and-test. A scan that stopped recognising the
    // gates would otherwise pass by finding nothing to check.
    expect(jobsCarryingGates).toBeGreaterThanOrEqual(1);
  });

  it("supersedes only complete platform checks on successive main pushes", () => {
    const workflow = parseYaml(readRepoFile(".github/workflows/ci.yml")) as {
      concurrency: Record<string, string>;
      jobs: Record<string, { concurrency?: { group: string; "cancel-in-progress": string } }>;
    };
    // One group for each event and ref: pushes to main wait for the run in progress, and GitHub keeps only the newest
    // waiting one. A tag and the nightly run have their own group. Dropping a waiting push is safe only while every
    // push runs the full suite (planCiSuite).
    expect(workflow.concurrency).toEqual({
      group: `ci-${githubExpression("github.workflow")}-${githubExpression("github.event_name")}-${githubExpression("github.ref")}`,
      "cancel-in-progress": githubExpression("github.event_name != 'push'"),
    });
    for (const job of ["build", "background-ui", "vitest", "build-and-test"]) {
      expect(workflow.jobs[job]!.concurrency).toBeUndefined();
    }
    const scopes = [
      ["macos-permission-tests", "macos", `-${githubExpression("matrix.shard")}`],
      ["linux-confinement-tests", "linux", ""],
      ["linux-confinement-x64", "linux-x64", ""],
    ];
    for (const [job, platform, suffix] of scopes) {
      const concurrency = workflow.jobs[job!]!.concurrency!;
      expect(concurrency.group).toBe("ci-platform-${{ github.workflow }}-" + platform + "-${{ github.event_name }}-${{ github.ref }}-${{ github.event_name == 'push' && github.ref == 'refs/heads/main' && 'latest' || github.run_id }}" + suffix);
      expect(concurrency["cancel-in-progress"]).toBe("${{ github.event_name == 'push' && github.ref == 'refs/heads/main' }}");
    }
  });

  it("keeps one Windows run per main push and replaces only superseded PR runs", () => {
    const { jobs } = parseYaml(readRepoFile(".github/workflows/ci.yml"));
    const prefix = `ci-platform-${githubExpression("github.workflow")}-windows`;
    const scope = `${githubExpression("github.event_name")}-${githubExpression("github.event_name == 'pull_request' && github.ref || github.run_id")}`;
    const cancel = githubExpression("github.event_name == 'pull_request'");
    expect(jobs["windows-native-preparation"].concurrency).toEqual({
      group: `${prefix}-prepare-${scope}`, "cancel-in-progress": cancel,
    });
    expect(jobs["windows-permission-tests"].concurrency).toEqual({
      group: `${prefix}-${scope}-${githubExpression("matrix.shard")}`, "cancel-in-progress": cancel,
    });
  });

  const mockShardJobs = 'gh() { printf "%s" "$SHARD_JOB_EVIDENCE"; return "$SHARD_JOB_EXIT"; }\n';
  function runAggregate(env: Record<string, string>) {
    const workflow = parseYaml(readRepoFile(".github/workflows/ci.yml"));
    const command = workflow.jobs["build-and-test"].steps[0].run as string;
    return spawnWorkflow("bash", ["-e", "-c", mockShardJobs + command], {
      encoding: "utf8",
      env: { ...process.env, WINDOWS_SHARDS: "[1,2]", MACOS_SHARDS: "[1]", ...env },
    });
  }

  const completedShard = (shard: number, conclusion = "success") => ({
    name: `Vitest shard ${shard}`, status: "completed", conclusion,
  });
  const nativeShards = [["Windows tests", 1], ["Windows tests", 2], ["macOS permission path tests", 1]]
    .map(([name, shard]) => ({ name: `${name} (${shard})`, status: "completed", conclusion: "success" }));
  const jobEvidence = (vitest: ReturnType<typeof completedShard>[], native = nativeShards) => {
    const jobs = [...vitest, ...native];
    return JSON.stringify([{ total_count: jobs.length, jobs }]);
  };

  it("requires individual Linux shard conclusions in the aggregate", () => {
    const { jobs } = parseYaml(readRepoFile(".github/workflows/ci.yml"));
    const step = jobs["build-and-test"].steps[0];
    expect(jobs.vitest.name).toBe(`Vitest shard ${githubExpression("matrix.shard")}`);
    expect(step.env.GH_TOKEN).toBe(githubExpression("github.token"));
    expect(step.run).toContain('gh api --paginate --slurp "repos/$GITHUB_REPOSITORY/actions/runs/$GITHUB_RUN_ID/jobs?filter=latest&per_page=100"');
  });

  it.runIf(process.platform !== "win32").each([
    { label: "selected success", selected: "true", native: "success", build: "success", vitest: "success", docs: "false", status: 0 },
    { label: "renderer-only platform skip", selected: "false", native: "skipped", build: "success", vitest: "success", docs: "false", status: 0 },
    { label: "selected skip", selected: "true", native: "skipped", build: "success", vitest: "success", docs: "false", status: 1 },
    { label: "selected failure", selected: "true", native: "failure", build: "success", vitest: "success", docs: "false", status: 1 },
    { label: "selected cancellation", selected: "true", native: "cancelled", build: "success", vitest: "success", docs: "false", status: 1 },
    { label: "unresolved impact", selected: "unknown", native: "skipped", build: "success", vitest: "success", docs: "false", status: 1 },
    { label: "missing impact", selected: "", native: "skipped", build: "success", vitest: "success", docs: "false", status: 1 },
    { label: "skipped background authority", selected: "false", native: "skipped", build: "success", vitest: "success", docs: "false", background: "skipped", status: 1 },
    { label: "failed background authority", selected: "false", native: "skipped", build: "success", vitest: "success", docs: "false", background: "failure", status: 1 },
    { label: "cancelled background authority", selected: "false", native: "skipped", build: "success", vitest: "success", docs: "false", background: "cancelled", status: 1 },
    { label: "missing background authority result", selected: "false", native: "skipped", build: "success", vitest: "success", docs: "false", background: "", status: 1 },
    { label: "background authority ran on a documentation change", selected: "false", native: "skipped", build: "success", vitest: "skipped", docs: "true", background: "success", status: 1 },
    { label: "failed build", selected: "false", native: "skipped", build: "failure", vitest: "skipped", docs: "false", status: 1 },
    { label: "failed tests", selected: "false", native: "skipped", build: "success", vitest: "failure", docs: "false", status: 1 },
    { label: "cancelled tests", selected: "false", native: "skipped", build: "success", vitest: "cancelled", docs: "false", status: 1 },
    { label: "documentation path", selected: "false", native: "skipped", build: "success", vitest: "skipped", docs: "true", status: 0 },
    { label: "missing documentation impact", selected: "false", native: "skipped", build: "success", vitest: "success", docs: "", status: 1 },
    { label: "complete matrix", selected: "true", native: "success", build: "success", vitest: "success", docs: "false", count: "2", matrix: "[1,2]", status: 0 },
    { label: "missing matrix", selected: "true", native: "success", build: "success", vitest: "success", docs: "false", count: "2", matrix: "", status: 1 },
    { label: "one-shard fallback", selected: "true", native: "success", build: "success", vitest: "success", docs: "false", count: "2", matrix: "[1]", status: 1 },
    { label: "duplicate shard", selected: "true", native: "success", build: "success", vitest: "success", docs: "false", count: "2", matrix: "[1,1]", status: 1 },
    { label: "missing shard count", selected: "true", native: "success", build: "success", vitest: "success", docs: "false", count: "", matrix: "[1,2]", status: 1 },
    ...[
      { label: "missing completion", jobs: [completedShard(1)], status: 1 },
      { label: "duplicate completion", jobs: [completedShard(1), completedShard(2), completedShard(2)], status: 1 },
      { label: "skipped leg", jobs: [completedShard(1), completedShard(2, "skipped")], status: 1 },
      { label: "cancelled leg", jobs: [completedShard(1), completedShard(2, "cancelled")], status: 1 },
      { label: "empty job response", jobs: [], status: 1 },
      { label: "job API failure", jobExit: "1", status: 1 },
      { label: "out-of-order completions", jobs: [completedShard(2), completedShard(1)], status: 0 },
    ].map((test) => ({ selected: "true", native: "success", build: "success", vitest: "success",
      docs: "false", count: "2", matrix: "[1,2]", ...test })),
  ].map((test) => ({ background: undefined, jobs: undefined, jobExit: "0", ...test })))("evaluates the actual aggregate shell for $label", ({
    selected, native, build, vitest, docs, background = docs === "true" ? "skipped" : "success", status,
    count = "1", matrix = "[1]", jobs, jobExit,
  }) => {
    const result = runAggregate({
      COMPILE_RESULT: "success", GATE_CORE_RESULT: "success", MXC_PINS_RESULT: "success", BUILD_RESULT: build,
      BACKGROUND_UI: docs === "true" ? "false" : "true",
      BACKGROUND_UI_RESULT: background, VITEST_RESULT: vitest, DOCS_ONLY: docs,
      PACKAGED_SMOKE_LINUX: docs === "true" ? "false" : "true",
      PACKAGED_SMOKE_LINUX_RESULT: docs === "true" ? "skipped" : "success",
      VITEST_SHARD_COUNT: count, VITEST_SHARDS: matrix,
      SHARD_JOB_EVIDENCE: jobEvidence(jobs ?? Array.from({ length: Number(count) }, (_, index) => completedShard(index + 1))),
      SHARD_JOB_EXIT: jobExit,
      PLATFORM_CHECKS: selected, WINDOWS_PREPARATION_RESULT: native,
      WINDOWS_PACKAGING: selected, WINDOWS_PACKAGING_RESULT: native,
      WINDOWS_SCRIPTS: selected, WINDOWS_SCRIPTS_RESULT: native,
      WINDOWS_DEV_BOOT: selected, WINDOWS_DEV_BOOT_RESULT: native,
      WINDOWS_RESULT: native, MACOS_RESULT: native, LINUX_RESULT: native,
      LINUX_X64: selected, LINUX_X64_RESULT: native,
      WINDOWS_ARM64_PATH_KIND: "false", WINDOWS_ARM64_PATH_KIND_RESULT: "skipped",
      VITEST_TIER_JOB: "false", VITEST_TIERS_RESULT: "skipped", WINDOWS_TIER_TESTS: "false", WINDOWS_TIER_RESULT: "skipped",
      WINDOWS_NSIS_SMOKE: "false:skipped",
    });
    expect(result.status, result.stderr + result.stdout).toBe(status);
  });

  it.runIf(process.platform !== "win32").each([
    { preparation: "success", shards: "success", status: 0 },
    { preparation: "failure", shards: "skipped", status: 1 },
    { preparation: "cancelled", shards: "skipped", status: 1 },
    { preparation: "success", shards: "failure", status: 1 },
    { preparation: "success", shards: "cancelled", status: 1 },
    { preparation: "success", shards: "skipped", status: 1 },
  ])("gates Windows preparation ($preparation) and shard results ($shards) independently", ({ preparation, shards, status }) => {
    const result = runAggregate({
      COMPILE_RESULT: "success", GATE_CORE_RESULT: "success", MXC_PINS_RESULT: "success", BUILD_RESULT: "success",
      BACKGROUND_UI: "true", BACKGROUND_UI_RESULT: "success", VITEST_RESULT: "success",
      PACKAGED_SMOKE_LINUX: "true", PACKAGED_SMOKE_LINUX_RESULT: "success",
      VITEST_SHARD_COUNT: "1", VITEST_SHARDS: "[1]",
      SHARD_JOB_EVIDENCE: jobEvidence([completedShard(1)]), SHARD_JOB_EXIT: "0",
      DOCS_ONLY: "false", PLATFORM_CHECKS: "true", WINDOWS_PREPARATION_RESULT: preparation,
      WINDOWS_PACKAGING: "true", WINDOWS_PACKAGING_RESULT: "success",
      WINDOWS_SCRIPTS: "true", WINDOWS_SCRIPTS_RESULT: "success",
      WINDOWS_DEV_BOOT: "true", WINDOWS_DEV_BOOT_RESULT: "success",
      WINDOWS_RESULT: shards, MACOS_RESULT: "success", LINUX_RESULT: "success",
      LINUX_X64: "true", LINUX_X64_RESULT: "success",
      WINDOWS_ARM64_PATH_KIND: "true", WINDOWS_ARM64_PATH_KIND_RESULT: "success",
      VITEST_TIER_JOB: "false", VITEST_TIERS_RESULT: "skipped", WINDOWS_TIER_TESTS: "false", WINDOWS_TIER_RESULT: "skipped",
      WINDOWS_NSIS_SMOKE: "false:skipped",
    });
    expect(result.status, result.stderr + result.stdout).toBe(status);
  });

  it.runIf(process.platform !== "win32").each([
    { smoke: "true:success", status: 0 },
    { smoke: "false:skipped", status: 0 },
    { smoke: "true:failure", status: 1 },
    { smoke: "true:cancelled", status: 1 },
    { smoke: "true:skipped", status: 1 },
    { smoke: "false:success", status: 1 },
    { smoke: ":skipped", status: 1 },
  ])("gates the Windows NSIS smoke selection and result ($smoke)", ({ smoke, status }) => {
    const result = runAggregate({
      COMPILE_RESULT: "success", GATE_CORE_RESULT: "success", MXC_PINS_RESULT: "success", BUILD_RESULT: "success",
      BACKGROUND_UI: "true", BACKGROUND_UI_RESULT: "success", VITEST_RESULT: "success",
      VITEST_SHARD_COUNT: "1", VITEST_SHARDS: "[1]",
      SHARD_JOB_EVIDENCE: jobEvidence([completedShard(1)]), SHARD_JOB_EXIT: "0",
      DOCS_ONLY: "false", PLATFORM_CHECKS: "true", WINDOWS_PREPARATION_RESULT: "success",
      WINDOWS_PACKAGING: "true", WINDOWS_PACKAGING_RESULT: "success",
      WINDOWS_SCRIPTS: "true", WINDOWS_SCRIPTS_RESULT: "success",
      WINDOWS_DEV_BOOT: "true", WINDOWS_DEV_BOOT_RESULT: "success",
      WINDOWS_RESULT: "success", MACOS_RESULT: "success", LINUX_RESULT: "success",
      LINUX_X64: "true", LINUX_X64_RESULT: "success",
      WINDOWS_ARM64_PATH_KIND: "true", WINDOWS_ARM64_PATH_KIND_RESULT: "success",
      VITEST_TIER_JOB: "false", VITEST_TIERS_RESULT: "skipped", WINDOWS_TIER_TESTS: "false", WINDOWS_TIER_RESULT: "skipped",
      PACKAGED_SMOKE_LINUX: "true", PACKAGED_SMOKE_LINUX_RESULT: "success",
      WINDOWS_NSIS_SMOKE: smoke,
    });
    expect(result.status, result.stderr + result.stdout).toBe(status);
  });

  // gate-core and mxc-pins are not required status checks (gh api repos/ken-jo/ave/branches/main/protection --jq
  // .required_status_checks.contexts lists build-and-test, naming-gate and Linux confinement path tests), so the aggregate must reject any result but success.
  it.each(["GATE_CORE_RESULT", "MXC_PINS_RESULT"])("requires %s success before the docs-only exit", (variable) => {
    for (const docs of ["true", "false"]) {
      for (const result of ["failure", "cancelled", "skipped", ""]) {
        const run = runAggregate({
          COMPILE_RESULT: "success", BUILD_RESULT: "success", VITEST_RESULT: docs === "true" ? "skipped" : "success",
          BACKGROUND_UI: docs === "true" ? "false" : "true",
          BACKGROUND_UI_RESULT: docs === "true" ? "skipped" : "success",
          PACKAGED_SMOKE_LINUX: "false", PACKAGED_SMOKE_LINUX_RESULT: "skipped",
          WINDOWS_NSIS_SMOKE: "false:skipped",
          VITEST_SHARD_COUNT: "1", VITEST_SHARDS: "[1]",
          SHARD_JOB_EVIDENCE: jobEvidence([completedShard(1)]), SHARD_JOB_EXIT: "0",
          DOCS_ONLY: docs, PLATFORM_CHECKS: "false", WINDOWS_PREPARATION_RESULT: "skipped",
          WINDOWS_PACKAGING: "false", WINDOWS_PACKAGING_RESULT: "skipped",
          WINDOWS_SCRIPTS: "false", WINDOWS_SCRIPTS_RESULT: "skipped",
          WINDOWS_DEV_BOOT: "false", WINDOWS_DEV_BOOT_RESULT: "skipped",
          WINDOWS_RESULT: "skipped", MACOS_RESULT: "skipped", LINUX_RESULT: "skipped",
          LINUX_X64: "false", LINUX_X64_RESULT: "skipped",
          GATE_CORE_RESULT: "success", MXC_PINS_RESULT: "success", [variable]: result,
        });
        expect(run.status, run.stderr + run.stdout).toBe(1);
      }
    }
  });

  it.each(["gate-core", "mxc-pins"])("runs %s independently on every event", (name) => {
    const workflow = parseYaml(readRepoFile(".github/workflows/ci.yml"));
    const job = workflow.jobs[name];
    expect(job.needs).toBeUndefined();
    expect(job.if).toBeUndefined();
    expect(job["continue-on-error"]).not.toBe(true);
    expect(job.steps.some((step: Record<string, unknown>) => String(step.uses).startsWith("actions/checkout@"))).toBe(true);
    const setup = job.steps.find((step: Record<string, unknown>) => step.uses === "./ave/.github/actions/setup-linux-ci-dependencies");
    expect(Boolean(setup)).toBe(name === "gate-core");
    expect(setup?.if).toBeUndefined();
    const steps = setup
      ? parseYaml(readRepoFile(".github/actions/setup-linux-ci-dependencies/action.yml")).runs.steps
      : job.steps;
    expect(steps.some((step: Record<string, unknown>) => step.uses === "./ave/.github/actions/setup-bun")).toBe(true);
    expect(steps.some((step: Record<string, unknown>) => step.run === "bun install --frozen-lockfile")).toBe(true);
    for (const step of [...job.steps, ...steps]) {
      expect(step.if === undefined || (String(step.uses).startsWith("actions/cache@") &&
        step.if === "steps.node-modules-cache.outputs.cache-hit != 'true'")).toBe(true);
    }
    const aggregate = workflow.jobs["build-and-test"];
    expect(aggregate.needs).toContain(name);
    expect(aggregate.steps[0].env[name === "gate-core" ? "GATE_CORE_RESULT" : "MXC_PINS_RESULT"])
      .toBe("${{ needs." + name + ".result }}");
  });

  it("runs the native control boundaries in both platform regression jobs", () => {
    const jobs = workflowJobs(readRepoFile(".github/workflows/ci.yml"));
    for (const [job, sockets] of [
      ["macos-permission-tests", "mxc-macos-boundary.native.test.ts"],
      ["linux-confinement-tests", "mxc-linux-boundary.native.test.ts"],
    ] as const) {
      const commands = jobRunCommands(jobs.get(job) as string);
      const tests = commands.find((command) => command.includes("bun run test --"));
      expect(tests, `${job} has no native regression invocation`).toBeDefined();
      expect(commands.join("\n")).toContain(`src/permissions/__tests__/${sockets}`);
      for (const suite of [
        "sandbox-control-writes.integration.test.ts",
        "sandbox-git-controls.integration.test.ts",
      ]) {
        expect(tests, `${job} omits ${suite}`).toContain(`src/permissions/__tests__/${suite}`);
      }
    }
  });

  it("runs every native suite gated on macOS in the macOS permission job", () => {
    const jobs = workflowJobs(readRepoFile(".github/workflows/ci.yml"));
    const tests = jobRunCommands(jobs.get("macos-permission-tests") as string).find((command) => command.includes("bun run test --"));
    const gated = spawnSync("git", ["ls-files", "*.native.test.ts"], { encoding: "utf8" }).stdout.split("\n").filter(Boolean)
      // Any mention of darwin counts, so a suite gated through a constant or helper is not missed.
      .filter((file) => /\bdarwin\b/u.test(readRepoFile(file)));
    expect(gated.length).toBeGreaterThan(0);
    for (const file of gated) expect(tests, `macos-permission-tests omits ${file}`).toContain(file);
    // A listed suite must run, not skip: the job is on an arm64 image and requires the sandbox cases, so a native
    // suite that cannot run there fails the job.
    const workflow = parseYaml(readRepoFile(".github/workflows/ci.yml")) as {
      jobs: Record<string, { "runs-on": string; steps: { run?: string; env?: Record<string, string> }[] }>;
    };
    const job = workflow.jobs["macos-permission-tests"];
    // GitHub's macos-14 and later images are Apple silicon; macos-13 and the -intel images are not.
    expect(job?.["runs-on"]).toMatch(/^macos-(?:1[4-9]|[2-9]\d)$/u);
    const step = job?.steps.find((candidate) => candidate.run?.includes("bun run test --") === true);
    expect(step?.env?.AVE_REQUIRE_SANDBOX_CASES).toBe("1");
    for (const file of gated) expect(readRepoFile(file)).toMatch(/process\.env\.AVE_REQUIRE_SANDBOX_CASES === "1"/u);
  });

  it("requires both Windows and Linux packaging targets in the cached CI check", () => {
    const workflow = parseYaml(readRepoFile(".github/workflows/ci.yml")) as {
      jobs: Record<string, { "runs-on": string; env: Record<string, string>; steps: Record<string, unknown>[]; "continue-on-error"?: boolean }>;
    };
    const job = workflow.jobs["mxc-pins"];
    if (!job) throw new Error("Expected mxc-pins CI job");
    expect(job["runs-on"]).toBe("ubuntu-24.04-arm");
    expect(job["continue-on-error"]).not.toBe(true);
    const step = job.steps.find((entry) => entry.name === "Verify SDK pins and package both Windows targets");
    const linux = job.steps.find((entry) => entry.name === "Verify Linux launcher packaging on both architectures");
    const cache = job.steps.find((entry) => entry.name === "Cache launcher packaging runtime archives");
    if (!step || !linux || !cache) throw new Error("Expected both packaging steps and their runtime cache");
    expect(step["continue-on-error"]).not.toBe(true);
    expect(step.if).toBeUndefined();
    expect(step["working-directory"]).toBe("ave");
    expect(step.run).toBe("bun run check:mxc-pins\nbun run check:mxc-packaging --target win32-x64\nbun run check:mxc-packaging --target win32-arm64\n");
    expect(linux.run).toBe("bun run check:mxc-packaging --target linux-arm64\nbun run check:mxc-packaging --target linux-x64\n");
    expect(job.env.ELECTRON_CACHE).toBe("${{ github.workspace }}/.cache/electron-mxc");
    expect(cache.uses).toMatch(/^actions\/cache@/);
    expect(cache.with).toMatchObject({ path: ".cache/electron-mxc", key: "ci-mxc-electron-${{ hashFiles('ave/bun.lock') }}" });
    expect(job.steps.indexOf(cache)).toBeLessThan(job.steps.indexOf(step));
    expect(job.steps.indexOf(cache)).toBeLessThan(job.steps.indexOf(linux));

    const mac = workflow.jobs["macos-permission-tests"];
    expect(mac?.["runs-on"]).toBe("macos-15");
    const macStep = mac?.steps.find((entry) => entry.name === "Verify SDK pins and package the macOS launcher");
    expect(macStep?.run).toBe("bun run check:mxc-pins\nbun run check:mxc-packaging\n");
    const regressions = mac?.steps.find((entry) => entry.name === "Run macOS permission regressions");
    for (const name of ["container-platform", "container-route-unswitched", "host-shell-execution-plan", "mxc-launcher", "mxc-posix-ranking"]) {
      expect(regressions?.run).toContain(`/${name}.test.ts`);
    }
  });

  it("also verifies both payload targets with the production collector on the native host", () => {
    const workflow = parseYaml(readRepoFile(".github/workflows/ci.yml")) as {
      jobs: Record<string, { "runs-on": string; env: Record<string, string>; steps: Record<string, unknown>[] }>;
    };
    const job = workflow.jobs["windows-payload-packaging"]!;
    expect(job["runs-on"]).toBe("windows-2025");
    const step = job.steps.find((entry) => entry.name === "Verify both Windows native payload packages")!;
    expect(step).toBeDefined();
    expect(step["continue-on-error"]).not.toBe(true);
    expect(step.if).toBe("steps.docs-impact.outputs.docs_only != 'true'");
    expect(step.shell).toBe("powershell");
    expect(step["working-directory"]).toBe("ave");
    const contained = "node .github/scripts/run-in-job.mjs bun run";
    expect(step.run).toBe(`${contained} check:mxc-pins\nif ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }\n${contained} check:mxc-packaging\nif ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }\n`);
    const launcher = job.steps.findIndex((entry) => entry.run === "node .github/scripts/restore-windows-ci-inputs.mjs");
    expect(launcher).toBeGreaterThanOrEqual(0);
    expect(launcher).toBeLessThan(job.steps.indexOf(step));
    const cache = job.steps.find((entry) => entry.name === "Cache Windows packaging runtime archives")!;
    expect(cache.with).toMatchObject({ path: ".cache/electron", key: "windows-mxc-electron-${{ hashFiles('ave/bun.lock') }}" });
    expect(job.env.ELECTRON_CACHE).toBe("${{ github.workspace }}/.cache/electron");
    expect(job.steps.indexOf(cache)).toBeLessThan(job.steps.indexOf(step));
  });

  const makePlanDir = useTempDirs("linux-vitest-plan-");

  it("publishes four Linux matrix entries alongside native jobs for a full run without coverage", () => {
    const planDir = makePlanDir();
    const plan = resolve(planDir, "ci-plan.json");
    const output = resolve(planDir, "output");
    const result = spawnSync(process.execPath, ["scripts/run-ci-suite.mjs", "--write-plan", plan], {
      cwd: root,
      encoding: "utf8",
      env: {
        ...process.env,
        GITHUB_EVENT_NAME: "push",
        GITHUB_REF: "refs/tags/v1.0.0",
        AVE_CI_DIFF_BASE: "",
        GITHUB_OUTPUT: output,
        GITHUB_STEP_SUMMARY: "",
      },
    });
    expect(result.status, result.error?.message ?? result.stderr).toBe(0);
    expect(readFileSync(output, "utf8")).toBe("shards=[1,2,3,4]\nshard_count=4\nplatform_checks=true\n");
    expect(JSON.parse(readFileSync(plan, "utf8"))).toEqual({
      mode: "full", reason: "push runs the full suite", tests: [],
    });
  });

  it("requires an explicit Linux shard matrix and passes the planned count to the aggregate", () => {
    const { jobs } = parseYaml(readRepoFile(".github/workflows/ci.yml"));
    expect(jobs.build.outputs.shards).toBe(githubExpression("steps.plan.outputs.shards"));
    expect(jobs.build.outputs.shard_count).toBe(githubExpression("steps.plan.outputs.shard_count"));
    expect(jobs.vitest.strategy.matrix.shard).toBe(githubExpression("fromJSON(needs.build.outputs.shards)"));
    expect(jobs["build-and-test"].steps[0].env).toMatchObject({
      VITEST_SHARDS: githubExpression("needs.build.outputs.shards"),
      VITEST_SHARD_COUNT: githubExpression("needs.build.outputs.shard_count"),
    });
  });

  it("runs Linux script tests only on the first planned shard", () => {
    const { jobs } = parseYaml(readRepoFile(".github/workflows/ci.yml"));
    const steps = jobs.vitest.steps.filter((step: { run?: string }) => step.run === "bun run test:scripts");
    expect(steps).toHaveLength(1);
    expect(steps[0].if).toBe("matrix.shard == 1");
  });

  it("recomputes the Linux shard count from the uploaded CI plan", () => {
    const { jobs } = parseYaml(readRepoFile(".github/workflows/ci.yml"));
    const steps = jobs["build-and-test"].steps as { if?: string; run?: string; with?: { name?: string } }[];
    const downloadIndex = steps.findIndex((step) => step.with?.name === "ci-plan");
    const verifyIndex = steps.findIndex((step) => step.run === "node scripts/verify-ci-shard-count.mjs");
    const download = steps[downloadIndex];
    const temp = githubExpression("runner.temp");
    expect(download).toMatchObject({
      if: "needs.build.outputs.docs_only != 'true'",
      uses: expect.stringMatching(/^actions\/download-artifact@/u),
      with: { name: "ci-plan", path: `${temp}/ci-plan` },
    });
    expect(steps[verifyIndex]).toMatchObject({
      if: download?.if,
      "working-directory": "ave",
      env: {
        AVE_CI_PLAN_FILE: `${temp}/ci-plan/ci-plan.json`,
        PLATFORM_CHECKS: githubExpression("needs.build.outputs.platform_checks"),
        VITEST_SHARD_COUNT: githubExpression("needs.build.outputs.shard_count"),
      },
    });
    expect(verifyIndex).toBeGreaterThan(downloadIndex);
  });

  it("requires independent gates through the build-and-test aggregate", () => {
    const jobs = workflowJobs(readRepoFile(".github/workflows/ci.yml"));
    const verification = jobs.get("build-and-test");
    expect(verification, "ci.yml lost its build-and-test job").toBeDefined();
    const commands = jobRunCommands(verification as string);
    const build = jobs.get("compile");
    const shards = jobs.get("vitest");
    expect(build, "ci.yml lost its build job").toBeDefined();
    expect(shards, "ci.yml lost its vitest shard job").toBeDefined();

    // build-and-test reports the build job and every Vitest shard: it needs
    // both, still runs when one failed or the run was cancelled (a skipped
    // job reports success to branch protection), and its first step, which
    // a cancellation cannot skip either, fails unless both succeeded.
    // Independent gates must report success through the required aggregate.
    const body = verification as string;
    expect(body).toMatch(/^ {4}needs: \[build, compile, packaged-smoke-linux, background-ui, vitest, vitest-tiers, windows-native-preparation, windows-payload-packaging, windows-script-tests, windows-dev-boot, windows-permission-tests, windows-tier-tests, windows-arm64-path-kind, macos-permission-tests, linux-confinement-tests, linux-confinement-x64, gate-core, mxc-pins, windows-nsis-smoke\]$/mu);
    expect(body).toMatch(/^ {4}if: always\(\)$/mu);
    expect(body).not.toContain("cancelled()");
    expect(body).toContain("      - name: Require the build and every Vitest shard\n        if: always()\n");
    const results = commands[0] as string;
    expect(results).toContain('if [ "$BUILD_RESULT" != "success" ] || [ "$COMPILE_RESULT" != "success" ]; then');
    expect(results).toContain('if [ "$VITEST_RESULT" != "success" ]; then');
    expect(results).toContain('if [ "$VITEST_RESULT" != "skipped" ]; then');
    expect(body).toContain("BUILD_RESULT: ${{ needs.build.result }}");
    expect(body).toContain(`COMPILE_RESULT: ${githubExpression("needs.compile.result")}`);
    expect(body).toContain("BACKGROUND_UI: ${{ needs.build.outputs.background_ui }}");
    expect(body).toContain("BACKGROUND_UI_RESULT: ${{ needs.background-ui.result }}");
    expect(results).toContain('case "$BACKGROUND_UI:$BACKGROUND_UI_RESULT" in\ntrue:success|false:skipped) ;;');
    expect(body).toContain("VITEST_RESULT: ${{ needs.vitest.result }}");
    expect(results).toContain('if [ "$PLATFORM_CHECKS" != "true" ] && [ "$PLATFORM_CHECKS" != "false" ]; then');
    expect(results).toContain('if [ "$PLATFORM_CHECKS" = "true" ]; then expected=success; fi');
    expect(results).toContain('if [ "$result" != "$expected" ]; then');
    for (const platform of ["macos-permission-tests", "linux-confinement-tests"]) {
      const native = jobs.get(platform)!;
      expect(native).toContain("needs: build");
      expect(native).toContain("if: needs.build.outputs.platform_checks == 'true'");
    }
    const windowsPreparation = jobs.get("windows-native-preparation") ?? "";
    expect(windowsPreparation).toContain("needs: build");
    expect(windowsPreparation).not.toContain("needs.compile");
    expect(windowsPreparation).toContain("if: needs.build.outputs.platform_checks == 'true' || needs.build.outputs.windows_tier_tests == 'true'");
    const windows = jobs.get("windows-permission-tests") ?? "";
    expect(windows).toContain("needs: [build, windows-native-preparation]");
    expect(windows).toContain("if: needs.build.outputs.platform_checks == 'true' && needs.windows-native-preparation.result == 'success'");
    expect(body).toContain("WINDOWS_PREPARATION_RESULT: ${{ needs.windows-native-preparation.result }}");
    expect(body).toContain("WINDOWS_RESULT: ${{ needs.windows-permission-tests.result }}");
    expect(matched(commands, VERIFIES_THE_CODE)).toEqual([]);
    expect(shards).toMatch(/^ {4}needs: \[build, compile\]$/mu);
    // Keep finished shard results available when another shard fails.
    expect(shards).toContain("      fail-fast: false\n");
    expect(shards).toContain(`          AVE_CI_PLAN_FILE: ${githubExpression("runner.temp")}/ci-plan/ci-plan.json`);
    expect(shards).toContain("          AVE_CI_SHARD: ${{ matrix.shard }}/${{ strategy.job-total }}");

    // Sorted, because VERIFIES_THE_CODE is sorted and `matched` returns marker
    // order — this pins the set, not the step order. The step order is pinned
    // by the ordering scan above. A2A verification is part of the vitest suite
    // that `test:ci` runs; there is no separate evidence step. `test:ci`
    // (scripts/run-ci-suite.mjs) runs `check:test-coverage`'s gate on every
    // full run and the affected tests on a traceable pull request.
    expect(matched(jobRunCommands(build as string), VERIFIES_THE_CODE)).toEqual([
      "bun run build",
      "bun run typecheck",
      "check:typecheck-tests",
    ]);
    const background = jobs.get("background-ui");
    expect(background, "ci.yml lost its background-ui job").toBeDefined();
    expect(matched(jobRunCommands(background as string), VERIFIES_THE_CODE)).toEqual([
      "bun run build:icons",
      "bun run test:ui-e2e",
    ]);
    expect(matched(jobRunCommands(shards as string), VERIFIES_THE_CODE)).toEqual(["bun run test:ci", "bun run test:scripts"]);
    expect(packageScripts["test:ci"]).toBe("node scripts/run-ci-suite.mjs");
    expect(readRepoFile("scripts/run-ci-suite.mjs")).toContain('join("scripts", "run-test-coverage-gate.mjs")');
  });

  // The Vitest shards gate on the build job's docs_only output at job level,
  // so their steps carry no condition of their own; the confinement job
  // classifies the change itself and conditions each step.
  const SHARD_GATE = undefined;
  const DOCS_GATE = "steps.docs-impact.outputs.docs_only != 'true'";

  it.each([
    ["vitest", SHARD_GATE, "bubblewrap socat ripgrep zsh", "bwrap socat rg zsh"],
    ["linux-confinement-tests", DOCS_GATE, "bubblewrap slirp4netns iptables iproute2 openssl python3 curl git socat ripgrep xvfb bash zsh",
      "bwrap slirp4netns iptables ip socat rg xvfb-run bash zsh"],
  ])("uses cached packages and proves the sandbox in %s", (jobId, gate, packages, commands) => {
    const source = readRepoFile(".github/workflows/ci.yml");
    const workflow = parseYaml(source);
    const steps = workflow.jobs[jobId].steps;
    const sandbox = steps.find((step: { uses?: string }) => step.uses === "./ave/.github/actions/prepare-vitest-sandbox");
    expect(Boolean(sandbox)).toBe(jobId === "vitest");
    expect(sandbox?.if).toBeUndefined();
    const preparation = sandbox
      ? parseYaml(readRepoFile(".github/actions/prepare-vitest-sandbox/action.yml")).runs.steps
      : steps;
    const install = preparation.find((step: { uses?: string }) => step.uses === "./ave/.github/actions/linux-packages");
    expect(install).toMatchObject({ with: { packages, commands } });
    expect(install.if).toBe(gate);
    const runtime = preparation.filter((step: { name?: string }) => [
      "Allow unprivileged user namespaces", "Prove the sandbox backend",
    ].includes(step.name ?? ""));
    expect(runtime).toHaveLength(2);
    for (const step of runtime) {
      expect(step.if).toBe(gate);
      expect(preparation.indexOf(step)).toBeGreaterThan(preparation.indexOf(install));
    }
    expect(runtime[0].run).toContain("sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0");
    expect(runtime[1].run).toContain("bwrap --unshare-all --ro-bind / / --dev /dev --proc /proc /bin/true");
    const job = workflowJobs(source).get(jobId) as string;
    expect(jobRunCommands(job).join("\n")).not.toMatch(/apt-get\s+install/u);
    // Native confinement cases run in both lanes, so a lane whose backend
    // cannot start fails instead of skipping them.
    const tests = steps.findIndex((step: { run?: string }) =>
      step.run?.includes(jobId === "vitest" ? "bun run test:ci" : "bun run test --"));
    expect(tests).toBeGreaterThan(steps.indexOf(sandbox ?? runtime[1]));
    expect(steps[tests].env?.AVE_REQUIRE_SANDBOX_CASES).toBe("1");
    const mustRun = JSON.parse(readRepoFile("config/ci-must-run-tests.json")) as { groups: Record<string, string[]> };
    expect(mustRun.groups.permissions).toContain("src/permissions/");
  });

  it("pins the live office fixture in both Linux boundary jobs", () => {
    const { jobs } = parseYaml(readRepoFile(".github/workflows/ci.yml"));
    const version = "4:24.2.7-0ubuntu0.24.04.7";
    for (const job of [jobs["linux-confinement-tests"], jobs["linux-confinement-x64"]]) {
      const steps = job.steps;
      const boundary = steps.find((step: { name?: string }) => step.name === "Run the Linux shell container boundary suite");
      const fixture = steps.find((step: { name?: string }) => step.name === "Install the pinned office fixture for Linux boundary tests");
      expect(boundary?.env.AVE_REQUIRE_SANDBOX_CASES).toBe("1");
      expect(fixture).toMatchObject({ uses: "./ave/.github/actions/linux-packages",
        with: { packages: ["core", "writer", "calc"].map(name => `libreoffice-${name}=${version}`).join(" ") } });
      expect(steps.indexOf(fixture)).toBeLessThan(steps.indexOf(boundary));
    }
  });

  it("gates the Vitest shards on the build job's documentation classification and matrix output", () => {
    const workflow = parseYaml(readRepoFile(".github/workflows/ci.yml"));
    expect(workflow.jobs.vitest.if).toBe("needs.build.outputs.docs_only != 'true' && needs.build.outputs.shards != ''");
  });

  it.each(["vitest", "linux-confinement-tests"])("installs and saves packages before dependency code in %s", (jobId) => {
    const workflow = parseYaml(readRepoFile(".github/workflows/ci.yml"));
    const steps = workflow.jobs[jobId].steps.flatMap((step: { uses?: string }) =>
      /\/(?:prepare-vitest-sandbox|setup-linux-ci-dependencies)$/u.test(step.uses ?? "")
        ? parseYaml(readRepoFile(`${step.uses?.slice("./ave/".length)}/action.yml`)).runs.steps
        : [step]);
    const install = steps.find((step: { uses?: string }) => step.uses === "./ave/.github/actions/linux-packages");
    expect(install).toBeDefined();
    const dependencySteps = steps.filter((step: { run?: string }) => /\bbun\s+(?:install|run)\b/u.test(step.run ?? ""));
    expect(dependencySteps.length).toBeGreaterThan(0);
    for (const step of dependencySteps) {
      expect(steps.indexOf(step)).toBeGreaterThan(steps.indexOf(install));
    }
  });

  it("caches image-specific package archives and recovers an incomplete cache", () => {
    const action = parseYaml(readRepoFile(".github/actions/linux-packages/action.yml"));
    expect(action.runs.using).toBe("composite");
    const steps = action.runs.steps;
    const prepare = steps.find((step: { id?: string }) => step.id === "prepare");
    expect(prepare.run).toContain('sort -u');
    expect(prepare.run).toContain('sha256sum');
    expect(prepare.run).toContain('${ImageOS:-');
    expect(prepare.run).toContain('${ImageVersion:-');
    expect(prepare.run).toContain('sudo -n true');
    expect(prepare.run).toContain('command -v');
    // apt creates partial/ only under Dir::Cache, so a RUNNER_TEMP archive dir needs it made.
    expect(prepare.run).toContain('mkdir -p "$archives/partial"');
    expect(prepare.run).toContain('archives="$RUNNER_TEMP/linux-packages-$packages_hash"');
    expect(prepare.run).not.toContain("mktemp");
    const cache = steps.find((step: { id?: string }) => step.id === "cache");
    expect(cache.uses).toBe("actions/cache/restore@55cc8345863c7cc4c66a329aec7e433d2d1c52a9");
    expect(cache.if).toBe("steps.prepare.outputs.install == 'true'");
    expect(cache.with.path).toBe("${{ steps.prepare.outputs.archives }}/*.deb");
    for (const field of ["runner.os", "runner.arch", "steps.prepare.outputs.image-os", "steps.prepare.outputs.image-version", "steps.prepare.outputs.packages-hash"]) {
      expect(cache.with.key).toContain(`\${{ ${field} }}`);
    }
    expect(cache.with["restore-keys"]).toBeUndefined();
    const hit = steps.find((step: { id?: string }) => step.id === "install-cache");
    expect(hit.if).toContain("steps.cache.outputs.cache-hit == 'true'");
    expect(hit.run).toContain('sudo dpkg -i');
    // A healthy cache hit may check local dependencies. APT transactions belong to the recovery step.
    expect(hit.run.match(/\bapt-get\b[^;\n&|]*/gu)).toEqual(["apt-get check"]);
    expect(hit.run).toContain('installed=true');
    const miss = steps.find((step: { id?: string }) => step.id === "download-install");
    expect(miss.if).toContain("steps.install-cache.outputs.installed != 'true'");
    expect(miss.run.match(/apt-get update/gu)).toHaveLength(1);
    expect(miss.run).toContain("--download-only");
    expect(miss.run).toContain("--fix-broken");
    expect(miss.run).toContain('Dir::Cache::archives=');
    expect(miss.run).toContain('sudo dpkg -i');
    expect(miss.env.ARCHIVES).toBe("${{ steps.prepare.outputs.archives }}");
  });

  it("saves package archives immediately after installation before returning to the caller", () => {
    const action = parseYaml(readRepoFile(".github/actions/linux-packages/action.yml"));
    const steps = action.runs.steps;
    const cacheSteps = steps.filter((step: { uses?: string }) => step.uses?.startsWith("actions/cache"));
    expect(cacheSteps.map((step: { uses: string }) => step.uses)).toEqual([
      "actions/cache/restore@55cc8345863c7cc4c66a329aec7e433d2d1c52a9",
      "actions/cache/save@55cc8345863c7cc4c66a329aec7e433d2d1c52a9",
    ]);
    expect(steps.some((step: { uses?: string }) => step.uses?.startsWith("actions/cache@"))).toBe(false);
    const installIndex = steps.findIndex((step: { id?: string }) => step.id === "download-install");
    expect(installIndex).toBeGreaterThanOrEqual(0);
    expect(steps[installIndex].run).toContain('sudo dpkg -i "${archives[@]}"');
    const save = steps[installIndex + 1];
    expect(save.uses).toBe(cacheSteps[1].uses);
    expect(save.if).toBe("steps.prepare.outputs.install == 'true' && steps.cache.outputs.cache-hit != 'true'");
    expect(save["continue-on-error"]).toBe(true);
    expect(save.with.key).toBe(cacheSteps[0].with.key);
    expect(save.with.path).toBe(cacheSteps[0].with.path);
  });

  it("clears stale package archives before downloading replacements", () => {
    const action = parseYaml(readRepoFile(".github/actions/linux-packages/action.yml"));
    const miss = action.runs.steps.find((step: { id?: string }) => step.id === "download-install");
    const cleanup = 'find "$ARCHIVES" -maxdepth 1 -type f -name \'*.deb\' -delete';
    expect(miss.run.trimStart().startsWith(cleanup)).toBe(true);
    expect(miss.run.indexOf(cleanup)).toBeLessThan(miss.run.indexOf("sudo apt-get install"));
  });

  it("derives missing image identity from the operating system and installed package set", () => {
    const source = readRepoFile(".github/actions/linux-packages/action.yml");
    const action = parseYaml(source);
    const prepare = action.runs.steps.find((step: { id?: string }) => step.id === "prepare");
    expect(source).not.toContain("unknown");
    expect(prepare.run).toContain('image_os=${ImageOS:-}');
    expect(prepare.run).toContain('image_version=${ImageVersion:-}');
    expect(prepare.run).toContain('if [ -z "$image_os" ] || [ -z "$image_version" ]; then');
    expect(prepare.run).toContain('image_os=installed');
    expect(prepare.run).toContain('image_version=$({ cat /etc/os-release; LC_ALL=C dpkg-query -W; } | sha256sum | cut -d \' \' -f 1)');
    expect(prepare.run).toContain('echo "image-os=$image_os"');
    expect(prepare.run).toContain('echo "image-version=$image_version"');
  });

  it("requires shared temporary write regressions in the Linux confinement job", () => {
    const job = workflowJobs(readRepoFile(".github/workflows/ci.yml")).get("linux-confinement-tests");
    const step = job?.split(/^ {6}- /mu).find((body) => body.startsWith("name: Run Linux confinement regressions\n"));
    expect(step).toBeDefined();
    expect(step).toMatch(/^ {10}AVE_REQUIRE_SANDBOX_CASES: "1"$/mu);
    const commands = jobRunCommands(step as string);
    expect(commands).toHaveLength(1);
    expect(commands[0]).toMatch(/^bun run test --\s/u);
    expect(commands[0]?.split(/\s+/u)).toEqual(expect.arrayContaining([
    ]));
  });

  it("keeps check:gate-core in step with its callers", () => {
    const body = packageScripts[HYGIENE_COMPOSITE.script];
    expect(body, `package.json has no "${HYGIENE_COMPOSITE.script}" script`).toBeDefined();
    for (const member of HYGIENE_COMPOSITE.members) {
      expect(
        mentions(body as string, member),
        `${HYGIENE_COMPOSITE.script} no longer runs ${member}`,
      ).toBe(true);
      expect(HYGIENE_SCRIPTS.has(member), `${member} is not a listed hygiene gate`).toBe(true);
    }
    // The manual and CI callers, by name: a caller that re-lists the members instead is
    // the drift the composite exists to end.
    expect(readRepoFile("scripts/hooks/run-local-checks.mjs")).toContain(
      `["${HYGIENE_COMPOSITE.script}"]`,
    );
    const ci = jobRunCommands(
      workflowJobs(readRepoFile(".github/workflows/ci.yml")).get("gate-core") as string,
    );
    expect(matched(ci, [HYGIENE_COMPOSITE.script])).toEqual([HYGIENE_COMPOSITE.script]);
    expect(matched(ci, [...HYGIENE_COMPOSITE.members])).toEqual([]);
  });

  it("keeps each hygiene gate's two spellings in step with package.json", () => {
    for (const { script, file } of HYGIENE_GATES) {
      const body = packageScripts[script];
      expect(body, `package.json has no "${script}" script`).toBeDefined();
      expect(
        mentions(body as string, file),
        `"${script}" no longer runs ${file}; the workflow scan would stop ` +
          "recognising this gate under its file-name spelling",
      ).toBe(true);
    }
  });

  it("keeps the verification list in step with package.json", () => {
    // The same cross-check the hygiene list gets, on the other side of the
    // ordering invariant. Both sides are load-bearing: a gate the scan cannot
    // see is a gate it will not police, and a verification step the scan
    // cannot see is a step a gate may legally precede.
    for (const { script, file } of VERIFICATION_CHECKS) {
      const body = packageScripts[script];
      expect(body, `package.json has no "${script}" script`).toBeDefined();
      expect(
        mentions(body as string, file),
        `"${script}" no longer runs ${file}; the workflow scan would stop ` +
          "recognising this step under its file-name spelling",
      ).toBe(true);
    }

    // Totality over package.json for the derived half. This is what a hand
    // list could not give: before the derivation, thirteen names stood against
    // twenty-six scripts of this shape and left twenty of them unseen.
    // The floor guards the derivation itself — a shape regex that stopped
    // matching would otherwise make the loop below pass vacuously.
    const shaped = Object.keys(packageScripts).filter((name) =>
      VERIFICATION_SCRIPT_SHAPE.test(name)
    );
    expect(shaped.length).toBeGreaterThan(20);
    for (const name of shaped) {
      if (HYGIENE_SCRIPTS.has(name)) continue;
      expect(
        matched([`bun run ${name}`], VERIFIES_THE_CODE),
        `package.json defines "${name}", which compiles or tests, and the ` +
          "workflow scan does not recognise it",
      ).not.toEqual([]);
    }

    // The two spellings a certification run used to walk a verification step
    // past a hygiene gate while this file still reported 23 passing tests.
    // Subsumed by the loop above; kept because they are the reproduction.
    for (const command of ["bun run test:coverage", "bun run build:main"]) {
      expect(matched([command], VERIFIES_THE_CODE), command).not.toEqual([]);
    }
  });

  it("keeps every core hygiene gate out of the `build` composite", () => {
    // `bun run build` is one workflow step and many commands, so the
    // workflow scan above — which reads steps — cannot see inside it. A gate
    // placed there fails ci.yml's build step and skips every step after it,
    // the whole suite included: the defect this file exists to keep out of
    // workflows, one layer down. `check:sunset-inventory` was the first
    // command of this composite until the change that added this assertion.
    const build = packageScripts["build"];
    expect(build, "package.json has no build script").toBeDefined();
    const commands = (build as string).split("&&").map((part) => part.trim());
    const inside = HYGIENE_GATES.filter(({ script, file }) =>
      commands.some(
        (command) => mentions(command, script) || mentions(command, file),
      )
    ).map(({ script }) => script);
    expect(
      inside,
      "package.json's `build` script runs a hygiene gate. A job's build step " +
        "stops at that gate, so a stale ledger skips the steps that verify " +
        "the code. Run it as its own step, after the last compile or test " +
        "step in the job.",
    ).toEqual([]);
  });

  it("pins the checks that remain inside the `build` composite", () => {
    // The residual, recorded rather than claimed away. These are not hygiene
    // gates by the list above, but each can still fail ci.yml's build step and
    // skip the suite behind it. They stay because each reads either the
    // sources being compiled or the bytes the build itself just wrote, and a
    // local `bun run build` is where that drift has to surface. The protocol
    // schema check is the first kind: it regenerates from the contract and
    // wire sources the build compiles, and compares against the copy
    // committed beside them. The core protocol schema check is the same kind:
    // it regenerates from the core protocol method table and compares against
    // its committed copy. The boot-splash check is the same kind: it
    // regenerates the inline splash from its source and compares it with the
    // committed copy in index.html. The app API docs check is the same kind:
    // it regenerates the guide and skill docs from the command table and
    // compares them with the committed copies. Pinned as an exact list so a check added to
    // `build` fails here and has to be argued for, and so the count in
    // ci.yml's comment beside the trailing gates cannot drift away from the
    // composite it describes.
    const commands = (packageScripts["build"] as string)
      .split("&&")
      .map((part) => part.trim());
    const assertions = commands.filter((command) =>
      /(?:^|[\s/])check[-:]/u.test(command)
    );
    expect(assertions).toEqual([
      "bun run check:import-cycles",
      "node scripts/check-generated-assets.mjs",
      "bun run check:plugin-host-protocol-schema",
      "bun run check:core-protocol-schema",
      "bun run check:app-api-docs",
      "bun run check:i18n-catalog",
      "bun run check:boot-splash",
      "node scripts/check-no-tls-bypass.mjs",
      "node scripts/check-color-tokens.mjs",
      "node scripts/check-control-tokens.mjs",
      "node scripts/check-type-tokens.mjs",
      "node scripts/check-shape-tokens.mjs",
      "node scripts/check-motion-tokens.mjs",
      "node scripts/check-depth-roles.mjs",
      "node scripts/check-shell-geometry-tokens.mjs",
      "node scripts/check-no-inline-channels.mjs",
      "node scripts/check-sandboxed-preloads.mjs",
      "bun run check:source-text-safe",
    ]);

    // Of those eighteen, the seven that a later command in the same composite
    // compiles behind. ci.yml's comment states this number; this is where it
    // comes from.
    const lastCompile = commands.reduce(
      (found, command, index) =>
        /bun run build:/u.test(command) ? index : found,
      -1,
    );
    expect(lastCompile).toBeGreaterThan(0);
    expect(
      assertions.filter((command) => commands.indexOf(command) < lastCompile),
    ).toEqual([
      "bun run check:import-cycles",
      "node scripts/check-generated-assets.mjs",
      "bun run check:plugin-host-protocol-schema",
      "bun run check:core-protocol-schema",
      "bun run check:app-api-docs",
      "bun run check:i18n-catalog",
      "bun run check:boot-splash",
    ]);
  });

  it("keeps the composite that orders a hygiene scan first out of CI", () => {
    // `check:test-quality` runs `check:test-duplicates` before
    // `check:test-coverage`, so a duplicated helper ends the step before a test
    // executes — the same masking defect one layer down, in an npm script
    // instead of a workflow. The workflow scan above reads workflow step order
    // and cannot see inside a script, so the composite is named here directly.
    const composite = packageScripts["check:test-quality"];
    expect(composite, "package.json has no check:test-quality").toBeDefined();
    expect(composite as string).toContain("check:test-duplicates");
    expect(composite as string).toContain("check:test-coverage");
    // The order is the reason, not the membership: a composite that ran the
    // suite first and scanned afterwards would be safe to call from a job.
    expect(
      (composite as string).indexOf("check:test-duplicates"),
    ).toBeLessThan((composite as string).indexOf("check:test-coverage"));
    for (const name of workflowFileNames()) {
      for (const [id, body] of workflowJobs(
        readRepoFile(`.github/workflows/${name}`),
      )) {
        expect(
          jobRunCommands(body).some((command) =>
            mentions(command, "check:test-quality")
          ),
          `${name}: job "${id}" calls the check:test-quality composite, which ` +
            "runs the duplicate scan before the suite. Call its halves.",
        ).toBe(false);
      }
    }
  });

  it("runs the NSIS smoke before win-unpacked and proves HKCU unclaimed afterward", () => {
    const smoke = readRepoFile("scripts/smoke-packaged-app.mjs");
    const installerSmoke = smoke.indexOf(
      "await runWindowsInstallerSmoke(releaseDir, timeoutMs)",
    );
    const unpackedSmoke = smoke.indexOf(
      "await launchSmoke(appImage ?? executable, timeoutMs, ownsProcessGroup)",
    );

    expect(installerSmoke).toBeGreaterThanOrEqual(0);
    expect(unpackedSmoke).toBeGreaterThan(installerSmoke);
    expect(
      smoke.lastIndexOf("assertNoWindowsProtocolClaim(executable)"),
    ).toBeGreaterThan(smoke.indexOf("} finally {"));
    const launchBody = smoke.slice(
      smoke.indexOf("async function launchSmoke"),
      smoke.indexOf("async function runWindowsInstallerSmoke"),
    );
    expect(launchBody.indexOf(
      "assertWindowsPerMachineMarkerAbsent(executable)",
    )).toBeLessThan(launchBody.indexOf("runPackagedAppOnce"));
    expect(smoke).toContain(".ave-nsis-per-machine-v1");
    expect(smoke).toContain(
      "lstatSync(markerPath, { throwIfNoEntry: false })",
    );
    expect(readRepoFile("src/main/ave-protocol-registration.ts"))
      .toContain(".ave-nsis-per-machine-v1");

    // The no-claim check is shared: the launch smoke and the packaged escape
    // gate both launch the full application from win-unpacked with an
    // isolated AVE_HOME and --user-data-dir, so the app must skip
    // self-registration; a claim naming that executable is removed and fails.
    const cleanupImport =
      'import { assertNoWindowsProtocolClaim } from "./lib/windows-protocol-cleanup.mjs";';
    expect(smoke).toContain(cleanupImport);
    const gate = readRepoFile("scripts/packaged-escape-gate.mjs");
    expect(gate).toContain(cleanupImport);
    const gateSource = ts.createSourceFile("packaged-escape-gate.mjs", gate, ts.ScriptTarget.Latest, true);
    const control = gateSource.statements.find(
      (statement): statement is ts.FunctionDeclaration =>
        ts.isFunctionDeclaration(statement) && statement.name?.text === "measureControl",
    );
    const controlTry = control?.body?.statements.find(ts.isTryStatement);
    expect(controlTry?.finallyBlock).toBeDefined();
    const cleanupStatements = controlTry?.finallyBlock?.statements.map((statement) => statement.getText(gateSource)) ?? [];
    const controlClose = cleanupStatements.findIndex((statement) => statement.includes("await app.close();"));
    expect(controlClose).toBeGreaterThanOrEqual(0);
    expect(cleanupStatements.indexOf("assertNoWindowsProtocolClaim(executable);")).toBeGreaterThan(controlClose);

    const cleanup = readRepoFile("scripts/lib/windows-protocol-cleanup.mjs");
    expect(cleanup).toContain("{ platform = process.platform, run = spawnSync } = {},");
    expect(cleanup).toContain('if (platform !== "win32") return;');
    const cleanupScript = cleanup.slice(
      cleanup.indexOf("const WINDOWS_PROTOCOL_CLEANUP_SCRIPT"),
      cleanup.indexOf('].join("\\n");') + '].join("\\n");'.length,
    );
    expect(cleanupScript.length).toBeGreaterThan(0);
    expect(cleanupScript).toContain("$expectedCommand");
    expect(cleanupScript).toContain(
      "$expectedCommand = '\\\"' + $env:AVE_PROTOCOL_OWNER_EXE + '\\\" \\\"%1\\\"'",
    );
    expect(cleanupScript).not.toContain("$launchExecutable");
    expect(cleanupScript).not.toContain("-match '\\s'");
    expect(cleanupScript).not.toContain(
      "owned ave protocol cleanup left registry residue",
    );
    expect(cleanupScript).toContain("$expectedIcon");
    expect(cleanupScript).toContain("function Remove-RegistryValueIfEquals");
    expect(cleanupScript).toContain("$key.GetValueKind($name)");
    expect(cleanupScript).toContain("$commandKind = $commandKey.GetValueKind('')");
    expect(cleanupScript).toContain(
      "if ($null -eq $rootKey) { Write-Output 'absent'; exit 0 }",
    );
    expect(cleanupScript).not.toContain(
      "expected win-unpacked HKCU ave protocol root is missing",
    );
    expect(cleanupScript.trimEnd().endsWith('"Write-Output \'removed\'",\n].join("\\n");')).toBe(true);
    expect(cleanup).toContain('if (outcome === "absent" || outcome === "foreign") return;');
    expect(cleanup).toContain('if (outcome === "removed") {');

    expect(cleanupScript).toContain(
      "[Microsoft.Win32.RegistryValueKind]::String",
    );
    expect(cleanupScript).toContain(
      "Remove-RegistryValueIfEquals $commandPath '' $expectedCommand",
    );
    expect(cleanupScript).toContain("DefaultIcon' '' $expectedIcon");
    expect(cleanupScript).toContain(
      "Remove-RegistryValueIfEquals $rootPath 'URL Protocol' ''",
    );
    expect(cleanupScript).toContain(
      "Remove-RegistryValueIfEquals $rootPath '' 'URL:ave'",
    );
    expect(cleanupScript).toContain(
      "[System.StringComparison]::OrdinalIgnoreCase",
    );
    expect(cleanupScript).toContain("$key.DeleteValue($name, $false)");
    expect(cleanupScript).toContain("Remove-EmptyRegistryKey");
    expect(cleanupScript).not.toContain("$expectedQuoted");
    expect(cleanupScript).not.toContain("$expectedUnquoted");
    expect(cleanupScript).not.toContain("StartsWith");
  });
  it("documents runtime package imports as dependencies, not devDependencies", () => {
    const agents = readRepoFile("AGENTS.md");

    expect(agents).toContain("unbundled runtime code");
    expect(agents).toContain("Renderer/UI-only");
    expect(agents).toContain("webpack/esbuild");
    expect(agents).toContain("`dependencies`");
    expect(agents).toContain("`devDependencies`");
    expect(agents).toContain("packaged-app smoke");
  });

  it("keeps cross-cutting review advisory", () => {
    const agents = readRepoFile("AGENTS.md");
    const claude = readRepoFile("CLAUDE.md");
    const contributing = readRepoFile(".github/CONTRIBUTING.md");
    const pullRequestTemplate = readRepoFile(".github/pull_request_template.md");
    const clusterStatusOwners = readdirSync(resolve(root, ".github/workflows"))
      .filter((name) => /\.ya?ml$/.test(name))
      .filter((name) => {
        const source = readRepoFile(`.github/workflows/${name}`);
        return /statuses:\s*write|\/statuses\//.test(source);
      })
      .sort();
    expect(agents).toContain("## Cross-Cutting Change Advisory");
    expect(agents).toMatch(/never\s+requires an external reviewer, collaborator/u);
    expect(agents).toContain("Owner self-review and automated review are valid evidence.");
    expect(agents).not.toContain("## Cross-Cutting Review Gate");
    expect(agents).not.toContain("cluster-review-passed");
    expect(agents).not.toContain("visible role row and hidden marker");

    expect(pullRequestTemplate).toContain("## Sensitive-Area Advisory");
    expect(pullRequestTemplate).toContain("This is not a merge gate");
    expect(pullRequestTemplate).toContain("external reviewer");
    expect(pullRequestTemplate).not.toContain("## Cross-Cutting Review Gate");
    expect(pullRequestTemplate).not.toContain("cluster-review:");
    expect(pullRequestTemplate).not.toContain("cluster-review-passed");

    expect(clusterStatusOwners).toEqual([]);
    expect(claude).toContain("[`AGENTS.md`](./AGENTS.md)");
    expect(claude).toContain("duplicates no");

    for (const guidance of [agents, contributing, pullRequestTemplate]) {
      expect(guidance).toMatch(/documentation/i);
      expect(guidance).toMatch(/consum/i);
      expect(guidance).toMatch(/pre-push/i);
    }

    expect(agents).toContain("openFeatureNamespace");
    expect(agents).toContain("never hand-roll `mkdir`");
    expect(agents).toContain("`0o700` directory / `0o600`");
    expect(agents).toContain("mode bits alone are not encryption");
    expect(agents).toContain("src/shared/tool-timeout-policy.ts");
    expect(agents).toContain("TOOL_TIMEOUT_POLICY");
    expect(agents).toContain("runWithCeiling");
    expect(agents).toContain("AbortController");
    expect(agents).toContain("plus `Tool Governance` and `Security And Audit`");
    expect(agents).not.toContain("architecture section 6.3");
    expect(agents).toContain("OS tool sandbox defaults on for macOS/Linux/Windows");
    expect(agents).toContain("per `osToolSandbox`");
    expect(agents).toContain("src/data/settings-defaults.ts");
    expect(agents).toContain("On `darwin`/`linux`, explicit `AVE_SANDBOX_ENABLED=1` or\n  `AVE_PLUGIN_WORKER_CONFINEMENT=1` activation failure");
    // The two sandbox scopes stay separate in the contract: neither setting or
    // variable decides the other.
    expect(agents).toContain("`osToolSandbox` confines host shells only");
    expect(agents).toContain("`pluginWorkerConfinement` confines plugin workers");
    expect(agents).toContain("`AVE_SANDBOX_ENABLED=1` forces the shell scope only");
    expect(agents).toContain("on `assertExtensionStartAllowed`, never the raw `isOsSandboxActive`");
    expect(agents).toContain("aborts startup; settings activation warns and continues without OS isolation");
    expect(agents).toContain("Windows always warns and continues when unavailable");
    expect(agents).toContain("Keep plugin read relaxation conditional on active filesystem confinement");
    expect(agents).toContain("preserve effect-boundary enforcement");
    expect(agents).toContain("No Fallback Code");
    expect(agents).toContain("plugin manifest field updates its host schema and public");
    expect(agents).toContain("HostApi change updates the host protocol and all");
    expect(agents).toContain("UI edits start with `grep` before editing");
    expect(agents).toContain("app shells `*Window`");
    expect(agents).toContain("bodies `*Content`, and modals `*Dialog`");
    expect(agents).toContain("use the installed marketplace sources, `gh`, or");
    expect(agents).toContain("not WebSearch. After three identical failures, change approach");
    expect(agents).toContain("sender/frame/origin checks");
    expect(agents).toContain("DLP handling");
    expect(agents).toContain("fail-closed defaults");
    expect(agents).toContain("active recipient's own permission and approval");
    expect(agents).toContain("Do not bypass hooks");
    expect(agents).toContain("Never push directly to `main`");
    expect(agents).toContain("same-PR field-addition");
    expect(agents).toContain("A new IPC channel is one coherent change");
    expect(agents).toContain("gh pr merge --merge");
    expect(agents).toContain("squash merge is not allowed");
    expect(agents).not.toContain("Markdown-only pushes");
    expect(contributing).not.toContain("Markdown-only pushes");
  });

  it("declares sonic-boom as a runtime dependency of the unbundled log destination", () => {
    // src/lib/async-log-destination.ts has a top-level import from "sonic-boom" that
    // the packaged main process resolves directly from app.asar (unbundled
    // runtime code). The repository AGENTS.md contract requires it in
    // `dependencies`, NOT `devDependencies` — otherwise electron-builder prunes
    // it and the installed app crashes on first log write with
    // ERR_MODULE_NOT_FOUND (the PR #684 regression class). Assert the dependency
    // declaration so a future prune-to-devDep is caught here.
    const packageJson = JSON.parse(readRepoFile("package.json")) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    expect(packageJson.dependencies?.["sonic-boom"]).toBeDefined();
    expect(packageJson.devDependencies?.["sonic-boom"]).toBeUndefined();

    // And the import is actually present in the unbundled runtime source, so
    // this guard tracks a real import rather than an orphaned dependency.
    const destinationSource = readRepoFile("src/lib/async-log-destination.ts");
    expect(destinationSource).toContain('from "sonic-boom"');
  });

  it("keeps fast preview installer mode separate from size-optimized release artifacts", () => {
    const packageJson = readRepoFile("package.json");
    const buildInstallers = readRepoFile("scripts/build-installers.mjs");
    const releaseChecklist = readRepoFile("docs/references/production-release-checklist.md");

    expect(packageJson).toContain('"dist:fast"');
    expect(packageJson).toContain('"dist:mac:fast"');
    expect(packageJson).toContain('"dist:win:fast"');

    expect(buildInstallers).toContain("--fast");
    expect(buildInstallers).toContain("release-fast");
    expect(buildInstallers).toContain("-c.compression=store");
    expect(buildInstallers).toContain("-c.npmRebuild=false");
    expect(buildInstallers).toContain("cannot be combined with --publish");

    expect(releaseChecklist).toContain("Fast preview mode is only for quick QA links");
    expect(releaseChecklist).toContain("Keep normal `dist:*` / `release`");
    expect(releaseChecklist).toContain("public release assets");
    expect(releaseChecklist).toContain("DMG 106M / ZIP 103M");
    expect(releaseChecklist).toContain("DMG 227M / ZIP 226M");
  });

  it("fails packaging when the platform uv payload or uv license notice is missing", () => {
    const buildInstallers = readRepoFile("scripts/build-installers.mjs");
    const afterPack = readRepoFile("scripts/electron-after-pack.cjs");
    const packageFootprint = readRepoFile("scripts/check-package-footprint.mjs");
    const runtimeAssets = readRepoFile("scripts/packaged-runtime-assets.mjs");

    expect(runtimeAssets).toContain("HOST_PACKAGED_RUNTIME_ASSETS");
    expect(runtimeAssets).toContain("PLUGIN_MANAGED_RUNTIME_ASSETS");
    expect(runtimeAssets).toContain("better-sqlite3-native-binding");
    expect(runtimeAssets).toContain("python-wheelhouse");
    expect(buildInstallers).toContain("hostRuntimeAssetSummary(target, arch)");
    expect(buildInstallers).toContain("required runtime assets");
    expect(buildInstallers).toContain("checkPackageFootprint(target, fast)");
    expect(buildInstallers).toContain("expected exactly one packaged app.asar");
    expect(buildInstallers).toContain("assertUvRuntimePayload(target, arch)");
    expect(buildInstallers).toContain("staged uv runtime must contain only");
    expect(buildInstallers).toContain("staged uv binary layout is invalid");
    expect(buildInstallers).toContain("staged uv binary SHA mismatch");
    expect(afterPack).toContain("assertPackagedUv(electronResourcesDir(context), packagedUvTarget(context))");
    expect(afterPack).toContain("packaged uv: unsupported arch enum");
    expect(packageFootprint).toContain("assertPackagedUv(resourcesDir)");
    const packagedUv = readRepoFile("scripts/lib/packaged-uv.cjs");
    expect(packagedUv).toContain("packaged uv resource must contain exactly one target");
    expect(packagedUv).toContain("packaged uv binary SHA mismatch");
    expect(packagedUv).toContain("uv license notice missing");
  });

  it("keeps packaged Windows smoke launch flags on the same launcher SOT", () => {
    const smokePackagedApp = readRepoFile("scripts/smoke-packaged-app.mjs");
    const smokeWindowsNsis = readRepoFile("scripts/smoke-windows-nsis-installer.mjs");
    const electronLaunchOptions = readRepoFile("scripts/lib/electron-launch-options.mjs");

    expect(smokePackagedApp).toContain("prepareElectronLaunchEnv");
    expect(smokePackagedApp).toContain("prepareElectronLaunchArgs");
    expect(smokePackagedApp).not.toContain('from "./electron-flags.mjs";');
    expect(smokeWindowsNsis).toContain("prepareElectronLaunchEnv");
    expect(smokeWindowsNsis).toContain("prepareElectronLaunchArgs");
    expect(smokeWindowsNsis).not.toContain("const WINDOWS_SAFE_GPU_FLAGS = [");
    expect(smokeWindowsNsis).not.toContain('const SANDBOX_BYPASS_FLAG = "--no-sandbox";');
    expect(electronLaunchOptions).toContain("prepareElectronLaunchEnv");
    expect(electronLaunchOptions).toContain("prepareElectronLaunchArgs");
    expect(electronLaunchOptions).toContain("SANDBOX_BYPASS_FLAG");
  });

  it("keeps #1444/#1446 packaged smoke gates wired", () => {
    const afterPack = readRepoFile("scripts/electron-after-pack.cjs");
    const smokePackagedApp = readRepoFile("scripts/smoke-packaged-app.mjs");
    const packageFootprint = readRepoFile("scripts/check-package-footprint.mjs");

    expect(afterPack).toContain("assertNodePtyBinary(context)");
    expect(afterPack).toContain("conpty.node");
    expect(afterPack).toContain("conpty_console_list.node");
    expect(afterPack).toContain("winpty.dll");
    expect(afterPack).toContain("winpty-agent.exe");
    // node-pty builds `spawn-helper` only on macOS (binding.gyp `OS=="mac"`), and
    // only macOS uses it at runtime (`pty.cc` gates helperPath on `__APPLE__`).
    // Scoping this assertion to any non-Windows platform fails every Linux
    // installer build at afterPack — it broke the v0.4.5/v0.4.6 tag builds.
    expect(afterPack).toContain('if (platform === "darwin") {');
    expect(afterPack).toContain("spawn-helper");
    expect(smokePackagedApp).toContain("assertPackagedFootprint(target, executable);");
    expect(smokePackagedApp).toContain("check-package-footprint.mjs");
    expect(smokePackagedApp).toContain("app.asar footprint passed");
    expect(packageFootprint).toContain("mermaid\\.[0-9a-f]{8}\\.js");
    expect(packageFootprint).toContain("required lazy renderer chunks missing from app.asar");
  });

  it("asserts the packaged node-pty binding where node-pty's loader resolves it", () => {
    const packageJson = JSON.parse(readRepoFile("package.json")) as {
      scripts?: Record<string, string>;
    };
    const afterPack = readRepoFile("scripts/electron-after-pack.cjs");
    const buildInstallers = readRepoFile("scripts/build-installers.mjs");
    const localChecks = readRepoFile("scripts/hooks/run-local-checks.mjs");

    // Release installers disable electron-builder's own native rebuild, so
    // `build/Release` is not an artifact any packaging step produces on
    // Windows/macOS — only an install-time `electron-rebuild` ever did.
    expect(buildInstallers).toContain('args.push("-c.npmRebuild=false")');
    // node-pty is N-API and ships per-platform prebuilds; postinstall must not
    // compile a per-Electron-ABI copy (it needs a C++ toolchain, `node-gyp
    // rebuild` deletes the working binding before it fails, and the `&&` chain
    // then skips uv fetch + hook install).
    expect(packageJson.scripts?.postinstall).not.toContain("electron-rebuild");
    // The prebuilt spawn-helper ships mode 0644; the installed copy the dev
    // app loads gets its execute bit back before anything else runs.
    expect(packageJson.scripts?.postinstall).toBe(
      "node scripts/restore-node-pty-exec-bit.mjs && node scripts/fetch-uv.mjs && node scripts/fetch-mxc.mjs --current && node scripts/hooks/install.mjs",
    );
    // afterPack follows node-pty's loader order instead of hardcoding the
    // per-ABI gyp output directory.
    expect(afterPack).toContain("function resolveNodePtyBindingDir(context) {");
    expect(afterPack).toContain("const ptyRoot = resolveNodePtyBindingDir(context);");
    expect(afterPack).toContain('join(ptyModuleRoot, "build", "Release")');
    expect(afterPack).toContain("join(ptyModuleRoot, \"prebuilds\", `${platform}-${arch}`)");
    // One arch-enum table for every packaged-native assert.
    expect(afterPack.match(/const ARCH_DIR_BY_ENUM = /gu)).toHaveLength(1);
    // ABI-drift repair still exists — it just lives only in the pre-push hook,
    // which probes first and rebuilds only when better-sqlite3 actually drifted.
    expect(localChecks).toContain('"electron-rebuild"');
    expect(localChecks).toContain("rebuildBetterSqlite3ForElectron(dir)");
  });

  it("packages only the default Electron locale in the desktop shell", () => {
    const packageJson = JSON.parse(readRepoFile("package.json")) as {
      build?: { electronLanguages?: string[] };
    };
    const packageFootprint = readRepoFile("scripts/check-package-footprint.mjs");

    expect(packageJson.build?.electronLanguages).toEqual(["en-US"]);
    expect(packageFootprint).toContain('DEFAULT_PACKAGED_ELECTRON_LANGUAGES = Object.freeze(["en-US"])');
    expect(packageFootprint).toContain("desktop app must package only the default shell language");
    expect(packageFootprint).toContain("UI catalogs are independent of browser locale files");
    expect(packageFootprint).not.toContain('["en-US", "ko"]');
    expect(packageFootprint).not.toContain('"ko.pak"');
    expect(packageFootprint).not.toContain('"ko.lproj"');
  });

  it("derives packaged runtime script footprint from the build asset SOT", () => {
    const packageFootprint = readRepoFile("scripts/check-package-footprint.mjs");

    expect(packageFootprint).toContain('import { resolveBuildAssets } from "./lib/build-assets.mjs";');
    expect(packageFootprint).toContain('resolveBuildAssets(root, "runtime-script")');
    expect(packageFootprint).not.toContain('"/dist/scripts/electron-flags.mjs",');
    expect(packageFootprint).not.toContain('"/dist/scripts/uv-targets.mjs",');
  });

  it("packages the host runtime assets from package.json alone", () => {
    const packageJson = JSON.parse(readRepoFile("package.json")) as {
      build: { extraResources: Array<{ from: string; to: string }>; asarUnpack: string[] };
    };
    const extraResources = packageJson.build.extraResources;
    expect(new Set(extraResources.map(({ to }) => to)).size).toBe(extraResources.length);
    expect(extraResources).toContainEqual({ from: "resources/uv-runtime", to: "uv" });
    expect(extraResources).toContainEqual({ from: "resources/licenses/uv", to: "licenses/uv" });
    expect(readRepoFile("resources/licenses/uv/LICENSE-MIT").trim()).not.toBe("");
    // The better-sqlite3 N-API prebuild is unpacked from the archive, not copied as a resource.
    expect(packageJson.build.asarUnpack.filter((pattern) =>
      pattern.endsWith("/**") && "node_modules/better-sqlite3/prebuilds/".startsWith(pattern.slice(0, -2)),
    )).toHaveLength(1);
  });

  it("ships the third-party notices with the referenced sandbox license", () => {
    const { build: { extraResources } } = JSON.parse(readRepoFile("package.json"));
    expect(extraResources).toContainEqual({ from: "THIRD-PARTY-NOTICES.md", to: "THIRD-PARTY-NOTICES.md" });
    expect(extraResources).toContainEqual({
      from: "resources/licenses/sandbox-runtime/LICENSE",
      to: "resources/licenses/sandbox-runtime/LICENSE",
    });
  });

  it("ships the palette and color-derivation license notices as resources", () => {
    const packageJson = JSON.parse(readRepoFile("package.json"));
    expect(packageJson.build.extraResources).toContainEqual({
      from: "resources/licenses/appearance",
      to: "licenses/appearance",
    });
    const notice = readRepoFile("resources/licenses/appearance/NOTICE");
    expect(notice).toContain("Dure");
    expect(notice).toContain("bundledThemes.ts at 4d4fbfd");
    expect(notice).toContain("Apache License, Version 2.0");
    expect(notice).toContain("iTerm2-Color-Schemes");
    expect(notice).toContain("MIT License");
    expect(readRepoFile("resources/licenses/appearance/LICENSE-APACHE")).toContain("Apache License");
    expect(readRepoFile("resources/licenses/appearance/LICENSE-MIT")).toContain("Permission is hereby granted");
  });
});

it("builds the native path classifier before the Windows permission boundaries", () => {
  const workflow = parseYaml(readRepoFile(".github/workflows/ci.yml")) as {
    jobs: Record<string, { steps: { name?: string; run?: string; with?: { path?: string } }[] }>;
  };
  const steps = workflow.jobs["windows-permission-tests"]?.steps;
  if (steps === undefined) throw new Error("Windows permission path job is missing");
  const preparation = workflow.jobs["windows-native-preparation"]?.steps;
  expect(preparation?.some(step => step.run?.includes("node scripts/build-windows-path-kind.mjs --arch x64 --fixture"))).toBe(true);
  const artifact = preparation?.find(step => step.name === "Upload the checked Windows native helpers");
  expect(artifact?.with?.path?.split("\n")).toEqual(expect.arrayContaining([
    "ave/resources/windows-job/x64/ave-job-query-failure.exe",
    "ave/resources/windows-job/x64/ave-job-policy-reader-test.exe",
    "ave/resources/windows-path-kind/x64/ave-path-kind.exe.build.json",
    "ave/resources/windows-path-kind/x64/ave-path-kind-hold-fixture.exe",
    "ave/resources/windows-path-kind/x64/ave-owner-claim.exe",
    "ave/resources/windows-path-kind/x64/ave_path_facts.dll",
    "ave/resources/windows-path-kind/x64/ave-owner-claim-fixture.exe",
    "ave/resources/windows-path-kind/x64/ave-uninstall-dialog-observer-fixture.exe",
    "ave/resources/windows-path-kind/x64/ave-owner-flow-probe-fixture.exe",
    "ave/resources/windows-path-kind/x64/ave-uninstall-dialog-probe-fixture.exe",
    "ave/resources/windows-path-kind/x64/ave-native-test-fixture.exe",
    "ave/resources/windows-path-kind/x64/ave-argv-echo-fixture.exe",
    "ave/resources/windows-path-kind/x64/ave-mxc-kernel-objects-probe.exe",
    "ave/resources/windows-path-kind/x64/ave-job-root-probe.exe",
    "ave/resources/windows-path-kind/x64/ave-job-root-probe-fixture.exe",
  ]));
  const probeArtifact = preparation?.find(step => step.name === "Upload the checked Windows job-root diagnostic probe");
  expect(probeArtifact?.with?.path?.trimEnd().split("\n")).toEqual([
    "ave/build-evidence/job-root-probe/x64/ave-job-root-probe.exe",
    "ave/build-evidence/job-root-probe/x64/job-root-probe.build.json",
  ]);
  const classifier = steps.findIndex(step => step.name === "Verify and configure the shared test inputs");
  const regressions = steps.findIndex(step => step.name === "Run Windows regressions");
  expect(classifier).toBeGreaterThan(-1);
  expect(regressions).toBeGreaterThan(classifier);
  const selection = windowsRegressionSuites(readRepoFile(".github/workflows/ci.yml"), resolve(import.meta.dirname, "../.."));
  for (const suite of [
    "src/tools/__tests__/powershell-exfiltration-gate.test.ts",
    "src/permissions/__tests__/powershell-unc-write-boundary.test.ts",
    "src/__tests__/support/fixture-owner.test.ts",
    "src/permissions/__tests__/sandbox-control-writes-mxc.integration.test.ts",
    "src/boot/__tests__/sandbox-init-windows-mxc.test.ts",
  ]) {
    expect(selection).toContain(suite);
  }
});
