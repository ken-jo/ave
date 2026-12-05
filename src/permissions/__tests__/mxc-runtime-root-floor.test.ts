/**
 * The container runtime root holds what used to be staged under the Ave home. Moving it out must not make it readable:
 * it is on the same sandbox read floor as the other confined processes' private directories, so a process on the
 * sandbox route cannot read a container run's HOME, temp or sockets.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import * as runtime from "@anthropic-ai/sandbox-runtime";
import { restoreWindowsAcl, stampWindowsAcl } from "@anthropic-ai/sandbox-runtime/dist/sandbox/windows-sandbox-utils.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { hasNativeSrtWinBuildReceipt } from "../../__tests__/support/srt-win-build-receipts.js";
import { configureHostResources } from "../../main/host-resources.js";

import { aveHome } from "../../shared/ave-home.js";
import {
  appOwnedSandboxPrivateRoots, getVendoredSrtWinExePath, protectedReadDenyCovering, getDefaultSensitiveReadDenyPaths,
  initializeAsrtSandbox, isAsrtSandboxActive, resetAsrtSandbox,
} from "../asrt-sandbox.js";
import {
  _forgetMxcRuntimeRootForTest, AVE_APP_ID, createMxcRunStaging, currentMxcRuntimeHost, establishMxcRuntimeRoot, mxcRuntimeRootFloorPath,
  MxcRuntimeRootError, mxcStagingParent, requireMxcRuntimeRoot,
} from "../mxc-runtime-root.js";
import { WINDOWS_RUNTIME_HOST, windowsRuntimeRootFailure } from "../mxc-runtime-root-windows.js";
import { readWindowsDenyAcls, WINDOWS_READ_DENY_MASK } from "../windows-deny-acl.js";

const posix = process.platform === "darwin" || process.platform === "linux";

describe.runIf(posix)("container runtime root on the sandbox read floor", () => {
  it("is one of the private roots every wrap is denied, and lies outside the Ave home", () => {
    const root = mxcRuntimeRootFloorPath();
    expect(appOwnedSandboxPrivateRoots()).toContain(root);
    expect(getDefaultSensitiveReadDenyPaths()).toContain(root);
    const home = aveHome();
    expect(root === home || root.startsWith(`${home}/`) || home.startsWith(`${root}/`)).toBe(false);
  });
});

describe.runIf(posix)("a cache directory that cannot hold the runtime root", () => {
  const outside = realpathSync(mkdtempSync(join(tmpdir(), "ave-rt-broken-")));
  const inheritedBase = process.env.AVE_TEST_SANDBOX_BASE;
  const spelled = join(outside, "base", "mxc-cache", AVE_APP_ID, "mxc-runtime");
  beforeAll(() => {
    mkdirSync(join(outside, "base"));
    // A file where the account's cache directory should be.
    writeFileSync(join(outside, "base", "mxc-cache"), "");
    process.env.AVE_TEST_SANDBOX_BASE = join(outside, "base");
  });
  afterAll(async () => {
    await resetAsrtSandbox();
    if (inheritedBase === undefined) delete process.env.AVE_TEST_SANDBOX_BASE;
    else process.env.AVE_TEST_SANDBOX_BASE = inheritedBase;
    rmSync(outside, { recursive: true, force: true });
  });

  it("still composes the read floor, with the root's path as spelled", () => {
    expect(mxcRuntimeRootFloorPath()).toBe(spelled);
    expect(appOwnedSandboxPrivateRoots()).toContain(spelled);
    expect(getDefaultSensitiveReadDenyPaths()).toContain(spelled);
  });

  it("refuses container starts only", () => {
    expect(() => establishMxcRuntimeRoot()).toThrow(MxcRuntimeRootError);
    expect(() => createMxcRunStaging()).toThrow(MxcRuntimeRootError);
  });

  it("keeps the runtime root refusal while the relay is initialized", async () => {
    await initializeAsrtSandbox({}, async () => false);
    expect(isAsrtSandboxActive()).toBe(true);
    expect(() => createMxcRunStaging()).toThrow(MxcRuntimeRootError);
  });
});

const windows = process.platform === "win32";

describe.runIf(windows)("container runtime root on the Windows sandbox read floor", () => {
  beforeAll(() => { configureHostResources({ resourcePath: resolve("resources"), isPackaged: false }); });
  it("is the one private root every wrap is denied, and lies outside the Ave home", () => {
    const root = mxcRuntimeRootFloorPath();
    expect(appOwnedSandboxPrivateRoots()).toEqual([root + sep]);
    expect(getDefaultSensitiveReadDenyPaths()).toContain(root + sep);
    const [home, floor] = [aveHome().toLowerCase() + sep, root.toLowerCase() + sep];
    expect(floor.startsWith(home) || home.startsWith(floor)).toBe(false);
  });

  it("covers a run's staged home and temp, and not a sibling of the root", () => {
    const root = mxcRuntimeRootFloorPath();
    const floor = appOwnedSandboxPrivateRoots();
    for (const inside of [root, join(root, "staging"), join(root, "staging", "0123456789abcdef0123456789abcdef", "home"), join(root.toUpperCase(), "staging")]) {
      expect(protectedReadDenyCovering(inside, floor), inside).toBeDefined();
    }
    for (const outside of [`${root}-other`, join(root, ".."), join(root, "..", "sibling")]) {
      expect(protectedReadDenyCovering(outside, floor), outside).toBeUndefined();
    }
  });
});

describe.runIf(windows && hasNativeSrtWinBuildReceipt())("the sandbox account's deny on a real Windows runtime root", () => {
  let cacheHome: string;
  let host: ReturnType<typeof currentMxcRuntimeHost>;
  beforeAll(() => {
    configureHostResources({ resourcePath: resolve("resources"), isPackaged: false });
    cacheHome = realpathSync.native(mkdtempSync(join(tmpdir(), "ave-rt-floor-")));
    host = { ...currentMxcRuntimeHost(), cacheHome };
  });
  afterAll(() => {
    _forgetMxcRuntimeRootForTest(cacheHome);
    rmSync(cacheHome, { recursive: true, force: true });
  });

  it("stamps the read deny on the root, keeps the root usable by the host, and restores it", (context) => {
    const srtWin = runtime.resolveSrtWin({ path: getVendoredSrtWinExePath() });
    const sid = runtime.getWindowsSandboxUserStatus({ srtWin }).sid;
    if (!sid) {
      if (process.env.AVE_REQUIRE_SANDBOX_CASES === "1") throw new Error("AVE_REQUIRE_SANDBOX_CASES=1 but the sandbox account has no SID on this machine");
      return context.skip();
    }
    const root = establishMxcRuntimeRoot(host);
    expect(root).toBe(mxcRuntimeRootFloorPath(cacheHome));
    expect(readWindowsDenyAcls([root], sid)[0]?.denyMask).toBe(0);
    try {
      stampWindowsAcl({ sandboxUserSid: sid, srtWin, denyRead: [root], denyWrite: [] });
      const stamped = readWindowsDenyAcls([root], sid)[0];
      expect(stamped?.denyMask).toBe(WINDOWS_READ_DENY_MASK);
      expect(stamped?.inheritableMask).toBe(WINDOWS_READ_DENY_MASK);
      // A deny for another principal takes nothing from the owner-only proof: the root still passes it and still stages.
      expect(windowsRuntimeRootFailure(WINDOWS_RUNTIME_HOST.readFacts(root), root)).toBeUndefined();
      expect(requireMxcRuntimeRoot(host)).toBe(root);
      expect(mxcStagingParent("win32", host)).toBe(join(root, "staging"));
    } finally {
      restoreWindowsAcl({ sandboxUserSid: sid, srtWin });
    }
    expect(readWindowsDenyAcls([root], sid)[0]?.denyMask).toBe(0);
    expect(windowsRuntimeRootFailure(WINDOWS_RUNTIME_HOST.readFacts(root), root)).toBeUndefined();
  });
});
