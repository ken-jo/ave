/**
 * The container runtime root holds what used to be staged under the Ave home. Moving it out must not make it readable:
 * it is on the same sandbox read floor as the other confined processes' private directories, so a process on the
 * sandbox route cannot read a container run's HOME, temp or sockets.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { withTemporaryPolicyHome } from "../../__tests__/support/temporary-policy-home.js";

import { configureHostResources } from "../../main/host-resources.js";

import { aveHome } from "../../shared/ave-home.js";
import { appOwnedSandboxPrivateRoots, protectedReadDenyCovering, getDefaultSensitiveReadDenyPaths, initializeOsSandbox, isOsSandboxActive, resetOsSandbox } from "../os-sandbox.js";
import { AVE_APP_ID, createMxcRunStaging, establishMxcRuntimeRoot, mxcRuntimeRootFloorPath, MxcRuntimeRootError } from "../mxc-runtime-root.js";

const posix = process.platform === "darwin" || process.platform === "linux";

withTemporaryPolicyHome();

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
    await resetOsSandbox();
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
    await initializeOsSandbox({}, async () => false);
    expect(isOsSandboxActive()).toBe(true);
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
