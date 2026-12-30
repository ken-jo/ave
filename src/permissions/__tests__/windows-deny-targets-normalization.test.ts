vi.mock("../../shared/windows-path-facts.js", async original => (await import("../../__tests__/support/simulated-win32-drive.js")).simulatedWindowsPathFacts(await original()));
vi.mock("../../shared/windows-configuration-handles.js", async original => (await import("../../__tests__/support/simulated-win32-drive.js")).simulatedConfigurationHandles(await original()));
vi.mock("node:fs", async original => (await import("../../__tests__/support/simulated-win32-drive.js")).simulatedConfigurationFs(await original()));

import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { entryPaths, writeDenyPaths } from "../../__tests__/support/filesystem-policy-paths.js";
import { withTemporaryPolicyHome } from "../../__tests__/support/temporary-policy-home.js";
import { configureHostResources } from "../../main/host-resources.js";
import { buildSandboxConfig } from "../os-sandbox.js";
import * as sensitivePaths from "../sensitive-paths.js";
import { resetWatchedRows, watchedProtectedRows } from "../windows-watched-rows.js";

withTemporaryPolicyHome();

describe.skipIf(process.platform !== "win32")("Windows sandbox deny target normalization", () => {
  let root: string;
  let machine: string;

  beforeAll(() => configureHostResources({ resourcePath: resolve("resources"), isPackaged: false }));

  beforeEach(() => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), "win-deny-norm-")));
    machine = join(root, "machine");
    mkdirSync(join(machine, "Ave"), { recursive: true });
    vi.stubEnv("ProgramData", machine);
    vi.stubEnv("AVE_HOME", join(root, "ave-home"));
  });

  afterEach(() => {
    resetWatchedRows();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  it("avoids re-canonicalizing already-folded machine roots and bounds per-grant canonicalization", () => {
    const machineWorkspace = join(machine, "workspace");
    const userWorkspace = join(root, "workspace");
    const readRoot = join(root, "readonly-docs");
    mkdirSync(join(machineWorkspace, ".git", "hooks"), { recursive: true });
    mkdirSync(userWorkspace, { recursive: true });
    mkdirSync(readRoot, { recursive: true });

    const presentMachineTargets: string[] = [];
    for (let index = 0; index < 8; index += 1) {
      const target = join(machineWorkspace, `locked-${index}.txt`);
      writeFileSync(target, "");
      presentMachineTargets.push(target);
    }
    const outsideMachineAbsent = join(machine, "Ave", "absent.json");

    const originalCanonicalize = sensitivePaths.canonicalizePathForMatch;
    const calls: string[] = [];
    const spy = vi.spyOn(sensitivePaths, "canonicalizePathForMatch").mockImplementation((...args) => {
      calls.push(args[0]);
      return originalCanonicalize(...args);
    });

    try {
      const config = buildSandboxConfig({
        allowedDomains: [],
        allowWrite: [machineWorkspace, userWorkspace],
        allowRead: [readRoot],
        denyRead: [...presentMachineTargets, outsideMachineAbsent],
        denyWrite: [...presentMachineTargets, outsideMachineAbsent],
      });

      const denyRead = entryPaths(config.filesystem.denyRead);
      const denyWrite = writeDenyPaths(config);
      for (const target of presentMachineTargets) {
        expect(denyRead).toContain(target);
        expect(denyWrite).toContain(target);
      }
      expect(denyWrite).toContain(join(machineWorkspace, ".git", "hooks"));
      expect(watchedProtectedRows()).toContain(join(machineWorkspace, ".git", "config"));
      expect(denyRead).not.toContain(outsideMachineAbsent);
      expect(denyWrite).not.toContain(outsideMachineAbsent);
      expect(existsSync(outsideMachineAbsent)).toBe(false);

      const foldedMachineRoot = machine.replaceAll("\\", "/").toLowerCase();
      expect(calls).not.toContain(foldedMachineRoot);
      // readRoot is checked in readGrantsOutsideReadDenies and at most once in write-deny filtering (skipped on read-deny).
      expect(calls.filter(path => path === readRoot).length).toBeLessThanOrEqual(2);
    } finally {
      spy.mockRestore();
    }
  });

  it("re-observes filesystem mutations across consecutive buildSandboxConfig calls without cross-call caching", () => {
    const workspace = join(root, "workspace");
    mkdirSync(workspace, { recursive: true });
    const target = join(workspace, "protected.txt");

    const first = buildSandboxConfig({ allowedDomains: [], allowWrite: [workspace], denyWrite: [target] });
    expect(writeDenyPaths(first)).not.toContain(target);
    expect(watchedProtectedRows()).toContain(target);
    expect(existsSync(target)).toBe(false);

    // Reset while absent. A row that was created while watched must survive pruning.
    resetWatchedRows();
    writeFileSync(target, "present");

    const second = buildSandboxConfig({ allowedDomains: [], allowWrite: [workspace], denyWrite: [target] });
    expect(writeDenyPaths(second)).toContain(target);
    expect(watchedProtectedRows()).not.toContain(target);

    rmSync(target);
    resetWatchedRows();

    const third = buildSandboxConfig({ allowedDomains: [], allowWrite: [workspace], denyWrite: [target] });
    expect(writeDenyPaths(third)).not.toContain(target);
    expect(watchedProtectedRows()).toContain(target);
    expect(existsSync(target)).toBe(false);
  });

  it("preserves sibling prefix boundaries, drive-letter casing, and fail-closed machine-root retention", () => {
    const app = join(root, "app");
    const appSibling = join(root, "app-extra");
    mkdirSync(app, { recursive: true });
    mkdirSync(appSibling, { recursive: true });

    const insideAbsent = join(app, "inside-absent.txt");
    const siblingAbsent = join(appSibling, "sibling-absent.txt");
    const siblingPresent = join(appSibling, "sibling-present.txt");
    writeFileSync(siblingPresent, "");

    const lowerDriveGrant = app.charAt(0).toLowerCase() + app.slice(1);
    const lowerDriveInsideAbsent = insideAbsent.charAt(0).toLowerCase() + insideAbsent.slice(1);
    const config = buildSandboxConfig({
      allowedDomains: [],
      allowWrite: [lowerDriveGrant],
      denyWrite: [lowerDriveInsideAbsent, siblingAbsent, siblingPresent],
    });

    expect(writeDenyPaths(config)).toContain(siblingPresent);
    expect(writeDenyPaths(config)).not.toContain(insideAbsent);
    expect(writeDenyPaths(config)).not.toContain(siblingAbsent);
    expect(watchedProtectedRows()).toContain(insideAbsent);
    expect(watchedProtectedRows()).not.toContain(siblingAbsent);

    const machinePresent = join(machine, "Ave", "locked.json");
    writeFileSync(machinePresent, "{}");
    const originalCanonicalize = sensitivePaths.canonicalizePathForMatch;
    const spy = vi.spyOn(sensitivePaths, "canonicalizePathForMatch").mockImplementation((path, ...rest) => {
      if (path === machine) throw new Error("Simulated machine root canonicalization failure");
      return originalCanonicalize(path, ...rest);
    });
    try {
      expect(() => buildSandboxConfig({ allowedDomains: [], allowWrite: [app] }))
        .toThrow("Simulated machine root canonicalization failure");
      const failClosed = buildSandboxConfig({
        allowedDomains: [],
        allowWrite: [],
        denyRead: [machinePresent],
        denyWrite: [machinePresent],
      });
      expect(entryPaths(failClosed.filesystem.denyRead)).toContain(machinePresent);
      expect(writeDenyPaths(failClosed)).toContain(machinePresent);
    } finally {
      spy.mockRestore();
    }
  });
});
