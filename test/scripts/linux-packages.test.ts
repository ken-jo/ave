import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { spawnWorkflow } from "./probes/workflow-process.mjs";

const PACKAGE = "office-core";
const PIN = "4:24.2.7-0ubuntu0.24.04.7";
const OTHER_VERSION = "4:24.2.7-0ubuntu0.24.04.6";
const ACTION = parse(readFileSync(new URL("../../.github/actions/linux-packages/action.yml", import.meta.url), "utf8")) as {
  runs: { steps: { id?: string; run?: string; if?: string }[] };
};

const PACKAGE_COMMANDS = String.raw`
export PATH="$WORKFLOW_BIN:/usr/bin:/bin:$PATH"
# Set the exact variable names after Bash starts to avoid case-folding at launch.
export ImageOS=fixture ImageVersion=fixture
export GITHUB_OUTPUT="$FIXTURE_ROOT/output" RUNNER_TEMP="$FIXTURE_ROOT"
installed_version="$FIXTURE_ROOT/installed-version"
pending_dependency="$FIXTURE_ROOT/pending-dependency"
dpkg-query() {
  local version status='install ok installed'
  [ -f "$installed_version" ] && read -r version < "$installed_version" || return 1
  if [ -f "$pending_dependency" ]; then status='install ok unpacked'; fi
  case "$2" in
    '-f=$''{Status} $''{Version}') printf '%s %s' "$status" "$version" ;;
    '-f=$''{Version}') printf '%s' "$version" ;;
    '-f=$''{Status}') printf '%s' "$status" ;;
    *) return 2 ;;
  esac
}
sudo() {
  printf '%s\n' "$*" >> "$FIXTURE_ROOT/sudo-calls"
  case "$1" in
    -n)
      [ "$SUDO_AVAILABLE" = yes ] && [ "$#" -eq 2 ] && [ "$2" = true ] || return 1
      shift
      "$@" ;;
    apt-get|dpkg) "$@" ;;
    *) return 2 ;;
  esac
}
apt-get() {
  case "$*" in
    update) ;;
    'install -y --no-install-recommends --fix-broken') rm -f "$pending_dependency" ;;
    'install '*)
      if [ -f "$pending_dependency" ]; then
        echo 'Unmet dependencies: office-core depends on office-dependency' >&2
        return 100
      fi
      if [[ "$*" == *--download-only* ]]; then
        touch "$ARCHIVES/package.deb"
      else
        printf '%s\n' "$INSTALL_VERSION" > "$installed_version"
      fi ;;
    check) test ! -f "$pending_dependency" ;;
    *) return 2 ;;
  esac
}
dpkg() {
  case "$1" in
    -i)
      [ "$#" -ge 2 ] || return 2
      printf '%s\n' "$INSTALL_VERSION" > "$installed_version"
      if [ "$CACHE_MISSING_DEPENDENCY" = yes ]; then
        touch "$pending_dependency"
        echo 'dpkg: dependency problems prevent configuration of office-core' >&2
        return 1
      fi ;;
    --audit)
      [ "$#" -eq 1 ] || return 2
      if [ -f "$pending_dependency" ]; then echo 'office-core is unpacked'; fi ;;
    *) return 2 ;;
  esac
}
`;

type Scenario = {
  packages?: string;
  installedVersion?: string;
  installVersion?: string;
  beforeVerifyVersion?: string;
  sudoAvailable?: boolean;
  cacheHit?: boolean;
  cacheMissingDependency?: boolean;
  invalidAuditInvocation?: boolean;
};

function runAction({
  packages = `${PACKAGE}=${PIN}`,
  installedVersion,
  installVersion = PIN,
  beforeVerifyVersion,
  sudoAvailable = true,
  cacheHit = false,
  cacheMissingDependency = false,
  invalidAuditInvocation = false,
}: Scenario) {
  const root = mkdtempSync(resolve(tmpdir(), "linux-packages-"));
  const output = join(root, "output");
  const installedVersionFile = join(root, "installed-version");
  const sudoCalls = join(root, "sudo-calls");
  const cwd = join(root, "step working directory");
  const env = {
    ...process.env,
    FIXTURE_ROOT: root.split(sep).join("/"),
    PACKAGES: packages,
    COMMANDS: "",
    SUDO_AVAILABLE: sudoAvailable ? "yes" : "no",
    INSTALL_VERSION: installVersion,
    CACHE_HIT: cacheHit ? "true" : "false",
    CACHE_MISSING_DEPENDENCY: cacheMissingDependency ? "yes" : "no",
  };

  try {
    mkdirSync(cwd);
    if (installedVersion) writeFileSync(installedVersionFile, `${installedVersion}\n`);
    writeFileSync(output, "");
    writeFileSync(sudoCalls, "");

    let archives = "";
    let installedFromCache = false;
    let stdout = "";
    let stderr = "";
    let status = 0;
    for (const step of ACTION.runs.steps) {
      if (!step.run) continue;
      if (step.id === "install-cache" && (!archives || !cacheHit)) continue;
      if (step.id === "download-install" && (!archives || installedFromCache)) continue;
      if (!step.id) {
        expect(step.if).toBeUndefined();
        if (beforeVerifyVersion) writeFileSync(installedVersionFile, `${beforeVerifyVersion}\n`);
      }

      const script =
        step.id === "install-cache" && invalidAuditInvocation
          ? step.run.replace("sudo dpkg --audit)", "sudo dpkg --audit --invalid-audit-option)")
          : step.run;
      const result = spawnWorkflow("bash", ["--noprofile", "--norc", "-e", "-o", "pipefail", "-c", PACKAGE_COMMANDS + script], {
        cwd,
        encoding: "utf8",
        env: { ...env, ARCHIVES: archives },
        windowsHide: true,
      });
      expect(result.error).toBeUndefined();
      expect(result.signal).toBeNull();
      stdout += result.stdout;
      stderr += result.stderr;
      status = result.status ?? -1;
      if (status !== 0) break;

      const outputs = readFileSync(output, "utf8");
      archives = outputs.match(/^archives=(.+)$/m)?.[1] ?? "";
      installedFromCache = outputs.includes("installed=true\n");
      if (step.id === "prepare" && archives && cacheHit) {
        writeFileSync(join(archives, "package.deb"), "");
      }
    }
    return { status, stdout, stderr, sudoCalls: readFileSync(sudoCalls, "utf8") };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe("Linux package version pins", () => {
  it("fails when a different version is installed and passwordless sudo is unavailable", () => {
    const result = runAction({ installedVersion: OTHER_VERSION, sudoAvailable: false });
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("::error::");
    expect(result.stdout).toContain("passwordless sudo is unavailable");
    expect(result.sudoCalls).toBe("-n true\n");
  });

  it.each([
    { path: "cached", cacheHit: true },
    { path: "downloaded", cacheHit: false },
  ])("rejects a mismatched installed version after the $path install", ({ cacheHit }) => {
    const result = runAction({ cacheHit, installVersion: OTHER_VERSION });
    expect(result.sudoCalls, result.stderr).toContain("dpkg -i ");
    expect(result.status).toBe(1);
    expect(result.stdout).toContain(PIN);
    expect(result.stdout).toContain(OTHER_VERSION);
  });

  it.each([
    { path: "cached", cacheHit: true },
    { path: "downloaded", cacheHit: false },
  ])("accepts the exact pin after the $path install", ({ cacheHit }) => {
    const result = runAction({ cacheHit, installedVersion: OTHER_VERSION });
    expect(result.status, result.stderr).toBe(0);
    expect(result.sudoCalls).toContain("dpkg -i ");
    expect(result.sudoCalls.includes("apt-get update")).toBe(!cacheHit);
  });

  it("accepts the exact pin already installed without calling sudo", () => {
    const result = runAction({ installedVersion: PIN, sudoAvailable: false });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("Requested packages already present");
    expect(result.sudoCalls).toBe("");
  });

  it("repairs the package database when cached archives are missing a dependency", () => {
    const result = runAction({ cacheHit: true, cacheMissingDependency: true });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toContain("dependency problems prevent configuration");
    expect(result.sudoCalls.trimEnd().split("\n")).toEqual([
      "-n true",
      expect.stringMatching(/^dpkg -i /),
      "apt-get update",
      "apt-get install -y --no-install-recommends --fix-broken",
      `apt-get install -y --no-install-recommends ${PACKAGE}=${PIN}`,
    ]);
  });

  it("repairs the package database when the cached install audit receives an extra argument", () => {
    const result = runAction({ cacheHit: true, invalidAuditInvocation: true });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("repairing with APT");
    expect(result.sudoCalls.trimEnd().split("\n")).toEqual([
      "-n true",
      expect.stringMatching(/^dpkg -i /),
      "dpkg --audit --invalid-audit-option",
      "apt-get update",
      "apt-get install -y --no-install-recommends --fix-broken",
      `apt-get install -y --no-install-recommends ${PACKAGE}=${PIN}`,
    ]);
  });

  it("rejects a changed version after the already-installed skip", () => {
    const result = runAction({ installedVersion: PIN, beforeVerifyVersion: OTHER_VERSION });
    expect(result.status).toBe(1);
    expect(result.stdout).toContain(OTHER_VERSION);
    expect(result.sudoCalls).toBe("");
  });

  it("installs an unpinned package without restricting its version", () => {
    const result = runAction({ packages: PACKAGE, installVersion: OTHER_VERSION });
    expect(result.status, result.stderr).toBe(0);
    expect(result.sudoCalls).toContain("dpkg -i ");
  });
});
