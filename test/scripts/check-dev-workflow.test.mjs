import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { GenericProvider } from "electron-updater/out/providers/GenericProvider.js";
import { parse } from "yaml";
import { parseArgs } from "../../scripts/build-installers.mjs";
import { devBuild, pruneDevBuilds } from "../../scripts/lib/dev-release.mjs";
import { installerArguments } from "./probes/installer-workflow.mjs";
import { spawnWorkflow } from "./probes/workflow-process.mjs";

const WORKFLOW = parse(readFileSync(".github/workflows/build-installers.yml", "utf8"));
const PACKAGE = JSON.parse(readFileSync("package.json", "utf8"));
const DATE = "20261218";
const SHA = "0123456789".repeat(4);
const BUILD = devBuild({ version: PACKAGE.version, date: DATE, sha: SHA, run: 8 });
const ASSETS = [
  "mac-arm64.dmg", "mac-arm64.dmg.blockmap", "mac-arm64.zip", "mac-arm64.zip.blockmap",
  "windows-x64-setup.exe", "windows-x64-setup.exe.blockmap", "win-x64.zip",
  "linux-x86_64.AppImage", "linux-amd64.deb", "linux-x86_64.rpm",
].map((suffix) => `Ave-${BUILD.version}-${suffix}`);

function step(job, name) {
  const result = WORKFLOW.jobs[job].steps.find((entry) => entry.name === name);
  assert.ok(result, name);
  return result;
}

test("the daily schedule and main-only dispatch run the same matrix and gate", () => {
  const jobs = WORKFLOW.jobs;
  assert.deepEqual(WORKFLOW.on.schedule, [{ cron: "23 18 * * *" }]);
  assert.ok(WORKFLOW.on.workflow_dispatch.inputs.installer_scope.options.includes("dev"));
  assert.match(jobs["dev-plan"].if, /^github.ref == 'refs\/heads\/main'/);
  assert.match(step("dev-plan", "Compare main with dev/latest").run, /--check-dev/);
  assert.equal(jobs["dev-installers"].if, "needs.dev-plan.outputs.build == 'true'");
  assert.deepEqual(jobs["dev-installers"].strategy.matrix.include.map(({ target }) => target).sort(), ["linux", "mac", "win"]);
  assert.equal(jobs["dev-installers"].strategy.matrix.include.find(({ target }) => target === "linux").os, "ubuntu-24.04");
  assert.match(jobs["publish-r2"].if, /needs\.dev-installers\.result == 'success'/);
  assert.match(step("dev-installers", "Build installer").run, /--skip-code-sign --publish never/);
  assert.match(step("dev-installers", "Build installer").run, /--dev-version "\$\{DEV_VERSION:\?missing dev version\}"/);
  for (const name of ["Smoke launch packaged app", "Packaged escape gate"]) {
    assert.equal(step("dev-installers", name).if, "matrix.target != 'linux'");
  }
  assert.match(jobs["publish-release"].if, /&& github\.event_name == 'push'/);
  assert.equal(step("publish-r2", "Recheck the annotated tag object").if, "github.event_name == 'push'");
  for (const name of ["Plan the R2 upload", "Upload to R2"]) {
    assert.match(step("publish-r2", name).run, /if \[ "\$GITHUB_EVENT_NAME" = "push" \]; then\n {2}args=\(--tag [^\n]+\nelse\n {2}args=\(--dev-date /);
  }
  assert.equal(step("publish-r2", "Prune older dev builds").if, "github.event_name != 'push'");
  assert.deepEqual(jobs["installer-gate"].needs.sort(), Object.keys(jobs).filter((id) => id !== "installer-gate").sort());
});

test("dev Linux uses the native shared action and packages the prerelease unsigned", () => {
  const linux = step("dev-installers", "Build and verify Linux installers");
  assert.deepEqual(linux, {
    name: "Build and verify Linux installers",
    if: "matrix.target == 'linux'",
    uses: "./.github/actions/package-linux",
    with: { "dev-version": `\${{ needs.dev-plan.outputs.version }}` },
  });
  const action = parse(readFileSync(".github/actions/package-linux/action.yml", "utf8"));
  assert.equal(action.inputs["allow-cross-build"].default, "false");
  assert.equal(action.inputs.arch.default, "x64");
  const build = action.runs.steps.find(({ name }) => name === "Build Linux installers");
  assert.equal(build.env.DEV_VERSION, `\${{ inputs.dev-version }}`);
  for (const event of ["schedule", "workflow_dispatch"]) {
    const args = installerArguments(build.run, {
      GITHUB_EVENT_NAME: event, SKIP_CODE_SIGN: "false", DEV_VERSION: BUILD.version,
      INSTALLER_TARGET: "linux", INSTALLER_ARCH: action.inputs.arch.default,
    });
    assert.deepEqual(args, [
      "scripts/build-installers.mjs", "--linux", "--skip-native-rebuild", "--arch", "x64", "--publish", "never",
      "--skip-code-sign", "--dev-version", BUILD.version,
    ]);
  }
});

test("workflow Bash ignores parent startup files and uses a private home", (t) => {
  const home = mkdtempSync(join(tmpdir(), "workflow-parent-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  for (const name of [".bashrc", ".bash_profile", "startup.sh"]) {
    writeFileSync(join(home, name), `echo "sourced ${name}" >&2\n`);
  }
  const startup = join(home, "startup.sh");
  const run = spawnWorkflow("bash", ["-e", "-c", `
    [[ -d "$HOME" && ! "$HOME" -ef "$1" ]]
    [[ -z \${BASH_ENV+x} && -z \${ENV+x} ]]
    echo isolated
  `, "workflow", home], {
    encoding: "utf8",
    env: { ...process.env, HOME: home, BASH_ENV: startup, ENV: startup },
  });
  assert.equal(run.stderr, "");
  assert.equal(run.status, 0);
  assert.equal(run.stdout.trim(), "isolated");
});

test("command rustup in the installer step reaches the fixture executable", () => {
  const action = parse(readFileSync(".github/actions/package-linux/action.yml", "utf8"));
  const build = action.runs.steps.find(({ name }) => name === "Build Linux installers");
  const script = build.run.replace(/^(?:command )?rustup /mu, "command rustup ");
  assert.match(script, /^command rustup /mu);
  const args = installerArguments(script, { INSTALLER_TARGET: "linux", INSTALLER_ARCH: "x64" });
  assert.equal(args[0], "scripts/build-installers.mjs");
});

test("the tag installer job matches main's Linux packaging baseline", () => {
  const { if: condition, ...installers } = structuredClone(WORKFLOW.jobs.installers);
  assert.deepEqual(installers.needs, ["release-profile", "dev-plan"]);
  assert.equal(condition, "!cancelled() && needs.release-profile.result == 'success' "
    + "&& needs.dev-plan.result == 'skipped' "
    + "&& (github.event_name == 'push' || (github.event_name == 'workflow_dispatch' "
    + "&& (inputs.installer_scope == '' || inputs.installer_scope == 'all' || inputs.installer_scope == 'windows-disposable')))");
  // Remove the dev routing to compare the parsed job against main at 8748385f8c, with the
  // shared architecture inputs, macOS toolchain setup and signing-aware verification.
  // Pin its fingerprint so the check also runs in shallow checkouts.
  installers.needs = "release-profile";
  for (const job of ["installers", "dev-installers"]) {
    assert.equal(step(job, "Packaged escape gate")["timeout-minutes"], 5);
  }
  delete installers.steps.find(({ name }) => name === "Packaged escape gate")["timeout-minutes"];
  assert.equal(createHash("sha256").update(JSON.stringify(installers)).digest("hex"),
    "3a13d7f8c1f9f306fa25a92b15a8f95a9b81ee9008c3127f12e7f42869c3beeb");
});

test("the packaged version is a dev prerelease even when the short SHA has a leading zero", () => {
  assert.equal(BUILD.version, `${PACKAGE.version}-dev.${DATE}.g0123456789`);
  assert.equal(BUILD.prefix, "dev/20261218-0123456789/");
  const args = ["--mac", "--dev-version", BUILD.version];
  assert.throws(() => parseArgs(args), /requires --skip-code-sign/);
  assert.throws(() => parseArgs([...args, "--skip-code-sign", "--publish", "always"]), /requires --skip-code-sign/);
  assert.equal(parseArgs([...args, "--skip-code-sign"]).devVersion, BUILD.version);
});

test("stable provider resolves the latest feed below the stable URL on every platform", async () => {
  for (const [platform, filename] of [["win32", "latest.yml"], ["darwin", "latest-mac.yml"], ["linux", "latest-linux.yml"]]) {
    const requests = [];
    const executor = { request: async (options) => { requests.push(options.path); return "version: 0.16.0\n"; } };
    const provider = new GenericProvider(PACKAGE.build.publish[0], { channel: "latest" }, { executor, platform });
    // The published Linux installer is x64 even when this test runs on ARM.
    const originalArch = process.env.TEST_UPDATER_ARCH;
    process.env.TEST_UPDATER_ARCH = "x64";
    try {
      await provider.getLatestVersion();
    } finally {
      if (originalArch === undefined) delete process.env.TEST_UPDATER_ARCH;
      else process.env.TEST_UPDATER_ARCH = originalArch;
    }
    assert.deepEqual(requests, [`/releases/${filename}`]);
  }
});

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "ave-dev-channel-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const staging = join(dir, "staging");
  mkdirSync(staging);
  for (const asset of ASSETS) writeFileSync(join(staging, asset), asset);
  for (const [name, suffix] of [["latest.yml", "setup.exe"], ["latest-mac.yml", "mac-arm64.zip"], ["latest-linux.yml", ".AppImage"]]) {
    writeFileSync(join(staging, name), `version: ${BUILD.version}\npath: ${ASSETS.find((asset) => asset.endsWith(suffix))}\n`);
  }
  const aws = join(dir, "aws");
  writeFileSync(aws, `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(3);
const verb = args[0];
const key = args[args.indexOf("--key") + 1];
fs.appendFileSync(${JSON.stringify(join(dir, "calls"))}, JSON.stringify({ verb, key }) + "\\n");
if (verb === "get-object") {
  const pointer = ${JSON.stringify(join(dir, "pointer"))};
  if (fs.existsSync(pointer)) fs.copyFileSync(pointer, args[5]);
  else {
    process.stderr.write("An error occurred (NoSuchKey)");
    process.exit(1);
  }
}
if (verb === "put-object" && key === "dev/latest") {
  fs.copyFileSync(args[args.indexOf("--body") + 1], ${JSON.stringify(join(dir, "pointer"))});
}
`);
  chmodSync(aws, 0o755);
  const env = {
    PATH: dir,
    RUNNER_TEMP: dir,
    GITHUB_REF: "refs/heads/main",
    GITHUB_SHA: SHA,
    GITHUB_RUN_NUMBER: "8",
    R2_ACCOUNT_ID: "fixture",
    R2_ACCESS_KEY_ID: "fixture",
    R2_SECRET_ACCESS_KEY: "fixture",
    R2_BUCKET: "fixture",
  };
  return {
    staging,
    dir,
    run: (args, overrides) => spawnSync(process.execPath, ["scripts/upload-release-r2.mjs", ...args], {
      encoding: "utf8", env: { ...env, ...overrides },
    }),
    calls: () => readFileSync(join(dir, "calls"), "utf8").trim().split("\n").map((line) => JSON.parse(line)),
  };
}

const POSIX_AWS_FIXTURE = { skip: process.platform === "win32" && "requires a POSIX executable shim" };

test("dev publisher writes only build assets followed by the dev pointer and skips an unchanged SHA", POSIX_AWS_FIXTURE, (t) => {
  const { run, calls, staging, dir } = fixture(t);
  const args = ["--dir", staging, "--dev-date", DATE];
  const plan = run([...args, "--dry-run"]);
  assert.equal(plan.status, 0, plan.stderr);
  assert.equal(JSON.parse(plan.stdout).feedUrl, undefined);
  const published = run(args);
  assert.equal(published.status, 0, published.stderr);
  assert.deepEqual(calls().filter(({ verb }) => verb === "put-object").map(({ key }) => key), [
    ...ASSETS.filter((asset) => !asset.endsWith(".blockmap")).sort().map((asset) => BUILD.prefix + asset),
    ...ASSETS.filter((asset) => asset.endsWith(".blockmap")).sort().map((asset) => BUILD.prefix + asset),
    "dev/latest",
  ]);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "pointer"), "utf8")), BUILD);
  const check = run(["--dev-date", DATE, "--check-dev"], { GITHUB_RUN_NUMBER: "9" });
  assert.equal(check.status, 0, check.stderr);
  assert.equal(check.stdout, "build=false\n");
  const stale = run(["--dev-date", DATE, "--check-dev"], { GITHUB_SHA: "f".repeat(40), GITHUB_RUN_NUMBER: "7" });
  assert.equal(stale.status, 0, stale.stderr);
  assert.equal(stale.stdout, "build=false\n");
  const next = run(["--dev-date", DATE, "--check-dev"], { GITHUB_SHA: "f".repeat(40), GITHUB_RUN_NUMBER: "9" });
  assert.equal(next.status, 0, next.stderr);
  assert.match(next.stdout, /^build=true\nversion=.*-dev\.20261218\.gffffffffff\ndate=20261218\n$/);
  assert.equal(run(args, { GITHUB_REF: "refs/heads/other" }).status, 1);
  assert.equal(run([...args, "--tag", `v${PACKAGE.version}`]).status, 1);
  assert.equal(calls().filter(({ verb }) => verb === "put-object").length, ASSETS.length + 1);
});

test("a failed artifact upload leaves dev/latest untouched", POSIX_AWS_FIXTURE, (t) => {
  const { run, staging, dir, calls } = fixture(t);
  const aws = join(dir, "aws");
  const source = readFileSync(aws, "utf8");
  writeFileSync(aws, source.replace('if (verb === "put-object" && key === "dev/latest")', 'if (verb === "put-object" && key.endsWith(".rpm")) process.exit(1);\nif (verb === "put-object" && key === "dev/latest")'));
  const result = run(["--dir", staging, "--dev-date", DATE]);
  assert.equal(result.status, 1);
  assert.ok(calls().some(({ verb }) => verb === "put-object"));
  assert.ok(calls().every(({ verb, key }) => verb !== "put-object" || key !== "dev/latest"));
});

test("retention deletes only exact old dev build keys and preserves the pointer target", () => {
  const old = "dev/20261201-aaaaaaaaaa/";
  const untouched = [
    "releases/latest.yml", "latest/windows-x64-setup.exe", "dev/latest",
    "dev-old/20261201-aaaaaaaaaa/Ave.exe", "mirror/dev/20261201-aaaaaaaaaa/Ave.exe",
    `${old}../latest.yml`, `${old}/latest.yml`, `${BUILD.prefix}Ave.exe`,
  ];
  const recent = Array.from({ length: 6 }, (_, day) => `dev/2026120${day + 2}-aaaaaaaaaa/Ave.exe`);
  const oldKeys = [`${old}Ave.exe`, `${old}Ave.exe.blockmap`];
  const listed = [...untouched, ...oldKeys, ...recent].map((Key, index) => ({
    Key, LastModified: String(index).padStart(2, "0"),
  }));
  const commands = [];
  pruneDevBuilds((args) => {
    commands.push(args);
    return { status: 0, stdout: JSON.stringify({ Contents: listed }) };
  }, "fixture", BUILD);
  assert.deepEqual(commands, [
    ["list-objects-v2", "--bucket", "fixture", "--prefix", "dev/"],
    ...oldKeys.map((key) => ["delete-object", "--bucket", "fixture", "--key", key]),
  ]);
});
