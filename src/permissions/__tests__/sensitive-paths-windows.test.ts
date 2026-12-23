vi.mock("../../shared/windows-path-facts.js", async original => (await import("../../__tests__/support/simulated-win32-drive.js")).simulatedWindowsPathFacts(await original()));
vi.mock("../../shared/windows-configuration-handles.js", async original => (await import("../../__tests__/support/simulated-win32-drive.js")).simulatedConfigurationHandles(await original()));
vi.mock("node:fs", async original => {
  const fs = (await import("../../__tests__/support/simulated-win32-drive.js")).simulatedDriveFs(await original());
  const isFixtureDrive = (path: unknown) => driveSimulation.enabled && typeof path === "string" && /^M:[\\/]/iu.test(path);
  const realpathSync = Object.assign(((...args: Parameters<typeof fs.realpathSync>) => fs.realpathSync(...args)) as typeof fs.realpathSync, {
    native: ((native: typeof fs.realpathSync.native) => (path: Parameters<typeof native>[0], options?: Parameters<typeof native>[1]) => {
      if (!isFixtureDrive(path)) return native(path, options);
      if (String(path).length === 3) return path;
      throw Object.assign(new Error("Missing fixture drive entry"), { code: "ENOENT" });
    })(fs.realpathSync.native) as typeof fs.realpathSync.native,
  });
  const lstatSync = ((...args: Parameters<typeof fs.lstatSync>) => {
    if (!isFixtureDrive(args[0])) return fs.lstatSync(...args);
    if (/^M:\\commands$/iu.test(String(args[0]))) driveSimulation.readCommands?.();
    return undefined;
  }) as typeof fs.lstatSync;
  const statSync = ((...args: Parameters<typeof fs.statSync>) => {
    if (!isFixtureDrive(args[0])) return fs.statSync(...args);
    throw Object.assign(new Error("Missing fixture drive entry"), { code: "ENOENT" });
  }) as typeof fs.statSync;
  return { ...fs, realpathSync, lstatSync, statSync };
});
vi.mock("node:path", async original => {
  const path = (await import("../../__tests__/support/simulated-win32-drive.js")).simulatedDrivePath(await original());
  return { ...path, get sep() { return driveSimulation.enabled ? "\\" : path.sep; } };
});
vi.mock("../../shared/windows-drive-locality.js", async original => {
  const locality = await original<typeof import("../../shared/windows-drive-locality.js")>();
  return { ...locality, queryDriveIdentity: (drive: string) =>
    driveSimulation.enabled && drive === "M:" ? locality.queryDriveIdentity(drive) : { local: true } };
});
import { vi } from "vitest";

import "../../__tests__/support/trusted-powershell.js";
// Credential-store paths match case-insensitively even when scanned on a POSIX host; both host and sandbox projections must deny them.
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { SENSITIVE_PATH_ENTRIES, isSensitivePath, SensitiveReadEvidenceChangedError, SensitiveReadEvidenceProbeError } from "../sensitive-paths.js";
import { getDefaultSensitiveReadDenyPaths } from "../os-sandbox.js";
import { inspectPowerShellCommand, powerShellSensitivePathSignal } from "../rules/powershell-exfiltration.js";
import { setProcessPlatform } from "../../__tests__/support/process-platform.js";
import { withSourceHostResources } from "../../__tests__/support/source-host-resources.js";
import { withTemporaryPolicyHome } from "../../__tests__/support/temporary-policy-home.js";
import { setWindowsDriveQueryForTest } from "../../shared/windows-drive-locality.js";
import { gitFixture, stageRoot } from "../../work-board/workflow/__tests__/stage-git-fixture.js";
import { writeUnder } from "../../work-board/workflow/__tests__/stage-fixtures.js";
import * as worktreeSeal from "../../work-board/workflow/worktree-seal.js";
import { sensitiveStagePaths } from "../../work-board/workflow/worktree-seal.js";

// The Windows Ave home read boundary pins its entries through the native helper.
withSourceHostResources();

const PROFILE = "C:/Users/owner";
const driveSimulation = vi.hoisted(() => ({ enabled: false, readCommands: undefined as (() => void) | undefined }));

it.each(["first-pass", "recheck"] as const)("refuses a seal on an incomplete Windows anchor lookup starting at %s", async phase => {
  const fx = gitFixture();
  const platform = process.platform;
  const scan = sensitiveStagePaths;
  const failure = Object.assign(new Error("Cannot read protected anchor"), { code: "EACCES" });
  const observed = vi.fn();
  let lookups = 0;
  try {
    const handle = fx.start();
    expect(await handle.provider.open(handle.run, fx.repo)).toMatchObject({ ok: true });
    const root = await stageRoot(handle, "s1");
    const head = fx.userGit(root, "rev-parse", "HEAD");
    const index = fx.userGit(root, "rev-parse", "--path-format=absolute", "--git-path", "index");
    const before = readFileSync(index);
    writeUnder(root, "output.txt", "ordinary output");
    vi.spyOn(worktreeSeal, "sensitiveStagePaths").mockImplementation((_root, paths) => {
      const home = process.env.AVE_HOME;
      try {
        driveSimulation.enabled = true;
        setProcessPlatform("win32");
        process.env.AVE_HOME = "M:\\";
        setWindowsDriveQueryForTest(() => String.raw`\Device\HarddiskVolume1`);
        let fail = phase === "first-pass";
        driveSimulation.readCommands = () => {
          lookups += 1;
          if (fail) throw failure;
        };
        return scan("M:\\stage", paths, () => { fail = true; });
      } catch (error) {
        observed(error);
        throw error;
      } finally {
        if (home === undefined) delete process.env.AVE_HOME;
        else process.env.AVE_HOME = home;
        setWindowsDriveQueryForTest();
        setProcessPlatform(platform);
        driveSimulation.readCommands = undefined;
        driveSimulation.enabled = false;
      }
    });
    expect(await handle.provider.seal(handle.run, "s1")).toEqual({ ok: false, code: "workspace-unavailable" });
    expect(observed).toHaveBeenCalledExactlyOnceWith(expect.any(SensitiveReadEvidenceProbeError));
    expect(observed.mock.calls[0]?.[0]).toMatchObject({ phase, cause: { code: "ENETWORKSHAREPATH", incomplete: true, cause: failure } });
    expect(lookups).toBeGreaterThan(phase === "first-pass" ? 0 : 1);
    expect(fx.userGit(root, "rev-parse", "HEAD")).toBe(head);
    expect(readFileSync(index)).toEqual(before);
  } finally {
    vi.restoreAllMocks();
    await fx.done();
  }
});

it("rechecks Windows sensitivity roots for each staged-name scan", () => {
  const platform = process.platform;
  try {
    setProcessPlatform("win32");
    const root = resolve(PROFILE, "stage");
    const names = ["output.txt", "appdata/roaming/microsoft/credentials/entry", "secrets/entry.txt", ".env.example"];
    const legacy = () => names.filter(path => isSensitivePath(join(root, path), "read") !== null);
    vi.stubEnv("AVE_HOME", root);
    expect(sensitiveStagePaths(root, names)).toEqual(legacy());
    expect(legacy()).toEqual([names[1], names[2]]);

    vi.stubEnv("AVE_HOME", resolve(PROFILE, "relocated"));
    expect(sensitiveStagePaths(root, names)).toEqual(legacy());
    expect(legacy()).toEqual([names[1]]);

    vi.stubEnv("AVE_SECRET_KEY_FILE", "relative-key");
    expect(legacy).toThrow("AVE_SECRET_KEY_FILE must be an absolute file path");
    expect(() => sensitiveStagePaths(root, names)).toThrow(expect.objectContaining({
      phase: "first-pass",
      cause: expect.objectContaining({ message: "AVE_SECRET_KEY_FILE must be an absolute file path" }),
    }));
  } finally {
    setProcessPlatform(platform);
    vi.unstubAllEnvs();
  }
});

it.each(["mapped", "unavailable", "initially unavailable"] as const)("refuses a seal when a candidate drive is %s during its scan", async change => {
  const fx = gitFixture();
  const platform = process.platform;
  const scan = sensitiveStagePaths;
  let queries = 0;
  const probeFailure = new Error("Drive classifier stopped answering");
  const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    const handle = fx.start();
    expect(await handle.provider.open(handle.run, fx.repo)).toMatchObject({ ok: true });
    const root = await stageRoot(handle, "s1");
    const head = fx.userGit(root, "rev-parse", "HEAD");
    writeUnder(root, "private.pem", "fixture input");
    writeUnder(root, "output.txt", "ordinary output");
    const observed = vi.fn();
    vi.spyOn(worktreeSeal, "sensitiveStagePaths").mockImplementation((_root, paths) => {
      try {
        driveSimulation.enabled = true;
        setProcessPlatform("win32");
        if (platform !== "win32") vi.stubEnv("AVE_HOME", "C:\\fixture-profile");
        setWindowsDriveQueryForTest(() => {
          queries += 1;
          if (change === "initially unavailable") throw probeFailure;
          if (queries === 1) return String.raw`\Device\HarddiskVolume1`;
          if (change === "unavailable") throw probeFailure;
          return String.raw`\Device\Mup\fixture-server\fixture-share`;
        });
        try { return scan("M:\\stage", paths); }
        catch (error) {
          observed(error, warned.mock.calls.length);
          throw error;
        }
      } finally {
        setWindowsDriveQueryForTest();
        vi.unstubAllEnvs();
        setProcessPlatform(platform);
        driveSimulation.enabled = false;
      }
    });
    expect(await handle.provider.seal(handle.run, "s1")).toEqual({ ok: false, code: "workspace-unavailable" });
    expect(queries).toBe(change === "initially unavailable" ? 1 : 2);
    if (change !== "mapped") {
      expect(observed).toHaveBeenCalledWith(expect.any(SensitiveReadEvidenceProbeError), 0);
      expect(observed.mock.calls[0]?.[0]).toMatchObject({
        cause: probeFailure,
        phase: change === "initially unavailable" ? "first-pass" : "recheck",
        errorClass: "Error",
        drive: "M:",
      });
      expect(warned).toHaveBeenCalledExactlyOnceWith(
        "[sensitive-paths] Sensitive path evidence failed",
        { errorClass: "Error", drive: "M:" },
      );
      expect(warned.mock.calls.flat()).not.toContain(probeFailure.message);
    } else {
      expect(observed).toHaveBeenCalledWith(expect.any(SensitiveReadEvidenceChangedError), 0);
      expect(warned).toHaveBeenCalledExactlyOnceWith("[sensitive-paths] Sensitive path evidence changed during the scan");
    }
    expect(fx.userGit(root, "rev-parse", "HEAD")).toBe(head);
  } finally {
    vi.restoreAllMocks();
    await fx.done();
  }
});

const WINDOWS_SECRETS: string[] = [
  `${PROFILE}/AppData/Roaming/Microsoft/Credentials/DFBE70A7E5CC19A398EBF1B96859CE5D`,
  `${PROFILE}/AppData/Local/Microsoft/Credentials/DFBE70A7E5CC19A398EBF1B96859CE5D`,
  `${PROFILE}/AppData/Roaming/Microsoft/Protect/S-1-5-21-1-2-3-1001/Preferred`,
  `${PROFILE}/AppData/Roaming/Microsoft/Crypto/RSA/S-1-5-21-1-2-3-1001/key`,
  `${PROFILE}/AppData/Roaming/Microsoft/Vault/4BF4C442-9B8A-41A0-B380-DD4A704DDB28/Policy.vpol`,
  `${PROFILE}/AppData/Local/Microsoft/Vault/4BF4C442-9B8A-41A0-B380-DD4A704DDB28/Policy.vpol`,
  `${PROFILE}/AppData/Local/Microsoft/PowerShell/secretmanagement/localstore/storefile`,
  `${PROFILE}/AppData/Roaming/GitHub CLI/hosts.yml`,
  `${PROFILE}/AppData/Local/Google/Chrome/User Data/Default/Login Data`,
  `${PROFILE}/AppData/Local/Microsoft/Edge/User Data/Profile 1/Login Data`,
  // Whole browser profile roots: any file under them, a random profile name included.
  `${PROFILE}/AppData/Local/Microsoft/Edge/User Data/Default/History`,
  `${PROFILE}/AppData/Local/BraveSoftware/Brave-Browser/User Data/Default/Network/Cookies`,
  `${PROFILE}/AppData/Local/Chromium/User Data/Local State`,
  `${PROFILE}/AppData/Local/Vivaldi/User Data/Default/Login Data`,
  `${PROFILE}/AppData/Roaming/Opera Software/Opera Stable/Login Data`,
  `${PROFILE}/AppData/Roaming/Mozilla/Firefox/Profiles/x1y2.default-release/key4.db`,
  `c:/users/owner/appdata/roaming/mozilla/firefox/profiles/x1y2.default-release/logins.json`,
  // Sibling browser channels and the mail client keep their own profile roots.
  `${PROFILE}/AppData/Local/Google/Chrome SxS/User Data/Default/Login Data`,
  `${PROFILE}/AppData/Local/Google/Chrome Beta/User Data/Profile 2/Network/Cookies`,
  `${PROFILE}/AppData/Local/Google/Chrome Dev/User Data/Local State`,
  `${PROFILE}/AppData/Local/Microsoft/Edge Beta/User Data/Default/Login Data`,
  `${PROFILE}/AppData/Local/Microsoft/Edge Dev/User Data/Default/History`,
  `${PROFILE}/AppData/Local/Microsoft/Edge SxS/User Data/Default/Login Data`,
  `${PROFILE}/AppData/Roaming/Thunderbird/Profiles/ab12.default-release/logins.json`,
  // Lower-case spellings are the same file on Windows.
  `c:/users/owner/appdata/roaming/microsoft/credentials/x`,
  `c:/users/owner/appdata/local/microsoft/powershell/secretmanagement/localstore/storefile`,
  `c:/users/owner/appdata/local/google/chrome/user data/default/login data`,
];

// Windows forms of stores the POSIX rows already cover (one source of truth).
const ALREADY_COVERED: string[] = [
  `${PROFILE}/.ssh/id_rsa`,
  `${PROFILE}/.aws/credentials`,
  `${PROFILE}/.azure/msal_token_cache.json`,
  `${PROFILE}/.kube/config`,
  `${PROFILE}/.docker/config.json`,
  `${PROFILE}/.git-credentials`,
];

const NOT_SECRET: string[] = [
  `${PROFILE}/AppData/Roaming/Code/User/settings.json`,
  `${PROFILE}/AppData/Local/Temp/build.log`,
  `${PROFILE}/AppData/Local/Microsoft/Edge/Application/msedge.exe`,
  `${PROFILE}/AppData/Local/Google/Chrome Beta/Application/chrome.exe`,
  `${PROFILE}/AppData/Local/Google/Update/Download/x.exe`,
  `${PROFILE}/AppData/Local/Microsoft/PowerShell/ModuleAnalysisCache`,
  `${PROFILE}/AppData/Roaming/Microsoft/Windows/Start Menu/Programs/x.lnk`,
  `${PROFILE}/Documents/Credentials.txt`,
];

const HOME = withTemporaryPolicyHome();

describe("Windows credential stores are sensitive paths", () => {
  it.each(WINDOWS_SECRETS)("%s is sensitive", (path) => {
    expect(isSensitivePath(path, "read")).not.toBeNull();
  });

  it.each(ALREADY_COVERED)("%s is covered by the POSIX row", (path) => {
    expect(isSensitivePath(path, "read")).not.toBeNull();
  });

  it.each(NOT_SECRET)("%s is not sensitive", (path) => {
    expect(isSensitivePath(path, "read")).toBeNull();
  });

  it.each(["win32", "linux", "darwin"] as const)("rows hang off the home anchor, so the %s sandbox floor denies the literal home paths unless the host is macOS", (platform) => {
    const hostPlatform = process.platform;
    Object.defineProperty(process, "platform", { value: platform, configurable: true });
    let deny: string[];
    try {
      deny = getDefaultSensitiveReadDenyPaths().map((path) => path.replace(/[\\/]$/, ""));
    } finally {
      Object.defineProperty(process, "platform", { value: hostPlatform, configurable: true });
    }
    for (const segments of [
      ["AppData", "Roaming", "Microsoft", "Credentials"],
      ["AppData", "Roaming", "Microsoft", "Protect"],
      ["AppData", "Local", "Microsoft", "PowerShell", "secretmanagement"],
    ]) {
      expect(SENSITIVE_PATH_ENTRIES.some((entry) => entry.anchor === "home" && entry.segments.join("/") === segments.join("/"))).toBe(true);
      // Nothing on macOS keeps a Windows store under the home, so its Seatbelt floor leaves the row to the host guard.
      if (platform === "darwin") expect(deny).not.toContain(join(HOME, ...segments));
      else expect(deny).toContain(join(HOME, ...segments));
    }
  });
});

describe("the PowerShell floor reads Windows store locations", () => {
  it.each([
    "Get-Content $env:APPDATA\\Microsoft\\Credentials\\DFBE70A7",
    "gci $env:APPDATA\\microsoft\\protect",
    "Get-Content '~\\AppData\\Roaming\\GitHub CLI\\hosts.yml'",
  ])("%s names a directly recognized sensitive path", (command) => {
    expect(powerShellSensitivePathSignal(command, PROFILE)).not.toBeNull();
  });

  it.each([
    "Get-ChildItem $env:LOCALAPPDATA\\Microsoft\\PowerShell\\secretmanagement\\localstore",
    "Copy-Item \"$env:LOCALAPPDATA\\Google\\Chrome\\User Data\\Default\\Login Data\" .\\ld.db",
    "Copy-Item \"$env:LOCALAPPDATA\\Google\\Chrome SxS\\User Data\\Default\\Login Data\" .\\ld.db",
    "Get-ChildItem \"$env:LOCALAPPDATA\\Microsoft\\Edge Dev\\User Data\\Default\"",
    "Get-Content $env:APPDATA\\Thunderbird\\Profiles\\ab12.default\\logins.json",
  ])("%s remains unproven without resolving environment state", (command) => {
    expect(inspectPowerShellCommand(command, PROFILE)).toMatchObject({ outcome: "unproven", sensitive: null });
  });

  it("keeps the direct DPAPI credential path visible without inventing an upload", () => {
    expect(inspectPowerShellCommand("gc $env:APPDATA\\Microsoft\\Protect\\S-1-5-21\\key; Test-NetConnection x.test", PROFILE))
      .toMatchObject({ outcome: "visible-floor", sensitive: expect.any(String), exfiltration: null });
  });

  it.each(["Get-Content $env:APPDATA\\Code\\User\\settings.json", "Get-ChildItem $env:LOCALAPPDATA\\Temp"])(
    "%s names none",
    (command) => {
      expect(powerShellSensitivePathSignal(command, PROFILE)).toBeNull();
    },
  );
});
