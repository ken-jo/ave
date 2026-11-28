import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const PACKAGE = "office-core";
const PIN = "4:24.2.7-0ubuntu0.24.04.7";
const OTHER_VERSION = "4:24.2.7-0ubuntu0.24.04.6";
const ACTION = parse(readFileSync(new URL("../../.github/actions/linux-packages/action.yml", import.meta.url), "utf8")) as {
  runs: { steps: { id?: string; run?: string; if?: string }[] };
};

const PACKAGE_COMMANDS = String.raw`
export PATH="/usr/bin:/bin:$PATH"
dpkg-query() {
  local version status='install ok installed'
  read -r version < installed-version || return 1
  if [ -f pending-dependency ]; then status='install ok unpacked'; fi
  case "$2" in
    '-f=$''{Status} $''{Version}') printf '%s %s' "$status" "$version" ;;
    '-f=$''{Version}') printf '%s' "$version" ;;
    '-f=$''{Status}') printf '%s' "$status" ;;
    *) return 2 ;;
  esac
}
sudo() {
  printf '%s\n' "$*" >> sudo-calls
  case "$*" in
    '-n true') test "$SUDO_AVAILABLE" = yes ;;
    'apt-get update') ;;
    'apt-get install -y --no-install-recommends --fix-broken') rm -f pending-dependency ;;
    'apt-get install '*)
      if [ -f pending-dependency ]; then
        echo 'Unmet dependencies: office-core depends on office-dependency' >&2
        return 100
      fi
      if [[ "$*" == *--download-only* ]]; then
        touch "$ARCHIVES/package.deb"
      else
        printf '%s\n' "$INSTALL_VERSION" > installed-version
      fi ;;
    'dpkg -i '*)
      printf '%s\n' "$INSTALL_VERSION" > installed-version
      if [ "$CACHE_MISSING_DEPENDENCY" = yes ]; then
        touch pending-dependency
        echo 'dpkg: dependency problems prevent configuration of office-core' >&2
        return 1
      fi ;;
    'dpkg --audit') if [ -f pending-dependency ]; then echo 'office-core is unpacked'; fi ;;
    'apt-get check') test ! -f pending-dependency ;;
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
};

function runAction({
  packages = `${PACKAGE}=${PIN}`,
  installedVersion,
  installVersion = PIN,
  beforeVerifyVersion,
  sudoAvailable = true,
  cacheHit = false,
  cacheMissingDependency = false,
}: Scenario) {
  const root = mkdtempSync(join(tmpdir(), "linux-packages-"));
  const output = join(root, "output");
  const env = {
    ...process.env,
    PACKAGES: packages,
    COMMANDS: "",
    GITHUB_OUTPUT: "output",
    RUNNER_TEMP: ".",
    ImageOS: "fixture",
    ImageVersion: "fixture",
    SUDO_AVAILABLE: sudoAvailable ? "yes" : "no",
    INSTALL_VERSION: installVersion,
    CACHE_HIT: cacheHit ? "true" : "false",
    CACHE_MISSING_DEPENDENCY: cacheMissingDependency ? "yes" : "no",
  };

  try {
    if (installedVersion) writeFileSync(join(root, "installed-version"), `${installedVersion}\n`);
    writeFileSync(output, "");
    const sudoCalls = join(root, "sudo-calls");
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
        if (beforeVerifyVersion) writeFileSync(join(root, "installed-version"), `${beforeVerifyVersion}\n`);
      }

      const result = spawnSync("bash", ["--noprofile", "--norc", "-e", "-o", "pipefail", "-c", PACKAGE_COMMANDS + step.run], {
        cwd: root,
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
        writeFileSync(join(root, archives, "package.deb"), "");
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
