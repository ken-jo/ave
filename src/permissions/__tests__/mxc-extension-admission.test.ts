import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve, win32 } from "node:path";
import { _resetAveHomePrivacyForTest, aveHome, setAveHomePrivacyAtBoot } from "../../shared/ave-home.js";
import { configureHostResources } from "../../main/host-resources.js";
import { setProcessPlatform } from "../../__tests__/test-helpers.js";
import { stubSimulatedWindowsStateEnvironment } from "../../__tests__/support/simulated-win32-drive.js";
import { admitMxcExtensionFilesystem, assertExtensionStartAllowed } from "../os-sandbox.js";
import { MxcExtensionReadinessRefusedError, MxcProcessContractError } from "../mxc-extension-errors.js";
import {
  __resetSandboxRequestedAtBootForTest, __resetWindowsSandboxSubstrateForTest,
  setWindowsSandboxSubstrate,
} from "../sandbox-capability.js";
import { planWindowsSandbox } from "../../boot/steps/windows-sandbox-plan.js";
import { mxcPolicyRows, rankMxcRowsBySpelling } from "../mxc-windows.js";
import { buildMandatorySandboxWritePolicy } from "../sandbox-write-policy.js";
import { policyHomeAnchors } from "../../shared/policy-home.js";

vi.mock("../../shared/policy-home.js", async original => ({
  ...await original<typeof import("../../shared/policy-home.js")>(),
  policyHomeAnchors: vi.fn(),
}));

// Admission projects the Ave home boundary, which pins a profile-child home natively.
vi.mock("../../shared/windows-path-facts.js", async original => (await import("../../__tests__/support/simulated-win32-drive.js")).simulatedWindowsPathFacts(await original()));
vi.mock("node:fs", async original => (await import("../../__tests__/support/simulated-win32-drive.js")).simulatedDriveFs(await original()));
// A simulated win32 process denies its runtime root on the simulated drive, never under the run directory this kernel spells.
vi.mock("../mxc-runtime-root.js", async original => (await import("../../__tests__/support/simulated-win32-drive.js")).simulatedRuntimeRoot(await original()));
const identity = vi.hoisted(() => ({ valid: true }));
vi.mock("../windows-stamp-targets.js", async original => {
  const actual = await original<typeof import("../windows-stamp-targets.js")>();
  const { assertWindowsGrantGrammar, windowsGrantBase } = await import("../windows-grant-targets.js");
  const pin = (entries: Parameters<typeof actual.windowsPinnedPaths>[0]) => entries.map(entry => ({
    get path() {
      if (!identity.valid) throw new Error("Holder root identity changed");
      return typeof entry === "string" ? entry : entry.path;
    }, literal: true as const,
  }));
  const pinRequests = (requests: Parameters<typeof actual.pinWindowsGrantRequests>[0]["allowRead"]) => pin(requests.map(request => {
    assertWindowsGrantGrammar(windowsGrantBase(request));
    return request.entry;
  }));
  return {
    ...actual,
    pinWindowsFilesystemConfig: (filesystem: Parameters<typeof actual.pinWindowsFilesystemConfig>[0]) => filesystem === undefined
      ? filesystem : { ...filesystem, allowRead: pin(filesystem.allowRead ?? []), allowWrite: pin(filesystem.allowWrite ?? []) },
    pinWindowsGrantRequests: ({ allowRead, allowWrite }: Parameters<typeof actual.pinWindowsGrantRequests>[0]) => ({
      allowRead: pinRequests(allowRead), allowWrite: pinRequests(allowWrite),
    }),
  };
});
vi.mock("../sandbox-write-policy.js", async original => {
  const actual = await original<typeof import("../sandbox-write-policy.js")>();
  return { ...actual, buildMandatorySandboxWritePolicy: vi.fn((roots: Parameters<typeof actual.buildMandatorySandboxWritePolicy>[0]) => ({
    allowWrite: roots.map(entry => typeof entry === "string" ? entry : entry.path),
    denyWrite: ["C:\\holder\\data\\.envrc"], windowsOwnWorktreeConfigs: [], narrowedWriteRoots: [],
    closedGitContainers: [{ path: "C:\\holder\\data\\.git\\modules", openStores: ["C:\\holder\\data\\.git\\modules\\sub"] }],
  })) };
});

const HOST_PLATFORM = process.platform;
const RUNTIME_READ_ROOT = "C:\\runtime\\bin";
const HOLDER_OWNERSHIP = { readRoots: [], writeRoots: ["C:\\holder\\data"], hostStorageRoots: [] };
beforeAll(() => configureHostResources({ resourcePath: resolve("resources"), isPackaged: false }));
afterEach(() => {
  setProcessPlatform(HOST_PLATFORM);
  _resetAveHomePrivacyForTest();
  __resetSandboxRequestedAtBootForTest();
  __resetWindowsSandboxSubstrateForTest();
  identity.valid = true;
  vi.clearAllMocks();
});

describe("holder filesystem admission", () => {
  beforeEach(() => {
    stubSimulatedWindowsStateEnvironment();
    const home = HOST_PLATFORM === "win32"
      ? mkdtempSync(win32.join(process.env.AVE_TEST_TMP_ROOT ?? tmpdir(), "holder-policy-home-"))
      : "C:\\example-host\\holder-policy-home";
    vi.mocked(policyHomeAnchors).mockReturnValue([home]);
    return () => {
      vi.unstubAllEnvs();
      if (HOST_PLATFORM === "win32") rmdirSync(home);
    };
  });

  it("requires the native platform and explicit holder roots", () => {
    setProcessPlatform("darwin");
    expect(() => admitMxcExtensionFilesystem({ allowRead: [], allowWrite: [] })).toThrow(/requires win32/);
    setProcessPlatform("win32");
    expect(() => admitMxcExtensionFilesystem({ allowRead: [] })).toThrow(/explicit holder/);
  });

  it("keeps only this holder's roots and shared mandatory controls without a session", () => {
    setProcessPlatform("win32");
    const admitted = admitMxcExtensionFilesystem({ allowRead: [RUNTIME_READ_ROOT], allowWrite: ["C:\\holder\\data"],
      denyRead: ["C:\\holder\\data\\private"], denyWrite: ["C:\\holder\\data\\readonly"] }, HOLDER_OWNERSHIP);
    expect(mxcPolicyRows(admitted.model).readGrants).toEqual([RUNTIME_READ_ROOT, "C:\\holder\\data\\.git\\modules"]);
    expect(mxcPolicyRows(admitted.model).writeGrants).toEqual(["C:\\holder\\data", "C:\\holder\\data\\.git\\modules\\sub"]);
    expect(mxcPolicyRows(admitted.model).readDenies).toContain("C:\\holder\\data\\private");
    expect(mxcPolicyRows(admitted.model).writeFloor).toEqual(expect.arrayContaining(["C:\\holder\\data\\readonly", "C:\\holder\\data\\.envrc"]));
    expect(buildMandatorySandboxWritePolicy).toHaveBeenCalledOnce();
    admitted.assertStillValid();
    identity.valid = false;
    expect(admitted.assertStillValid).toThrow(/identity changed/);
  });

  it.each(["C:\\holder\\data", "C:\\holder"])("keeps explicit read deny %s over equal or descendant read/write grants", deny => {
    setProcessPlatform("win32");
    const admitted = admitMxcExtensionFilesystem({ allowRead: ["C:\\holder\\data"], allowWrite: ["C:\\holder\\data"], denyRead: [deny] }, HOLDER_OWNERSHIP);
    expect(mxcPolicyRows(admitted.model).protectedFloor).toContain(deny);
    expect(rankMxcRowsBySpelling(admitted.model, () => true)).toMatchObject({ readwrite: [], readonly: [] });
  });

  it.runIf(process.platform === "win32")("refuses every holder write when the container runtime root cannot be resolved", () => {
    const drive = [..."ZYXWVUTSRQPONMLKJIHGFE"].find(letter => !existsSync(`${letter}:\\`));
    if (drive === undefined) throw new Error("every drive letter is mapped");
    vi.stubEnv("AVE_TEST_SANDBOX_BASE", `${drive}:\\cache`);
    expect(() => admitMxcExtensionFilesystem({ allowRead: [], allowWrite: HOLDER_OWNERSHIP.writeRoots }, HOLDER_OWNERSHIP))
      .toThrow(expect.objectContaining({ code: "confinement-state-write-grant", path: undefined }));
  });

  it("binds every write grant to the host-captured write roots, inside or outside plugin namespaces", () => {
    setProcessPlatform("win32");
    for (const ownership of [undefined, { ...HOLDER_OWNERSHIP, writeRoots: ["C:\\holder\\other"] }]) {
      expect(() => admitMxcExtensionFilesystem({ allowRead: [RUNTIME_READ_ROOT], allowWrite: ["C:\\holder\\data"] }, ownership))
        .toThrow(/outside this holder's captured write roots/);
    }
  });

  it("rejects pattern denies whose future matches cannot be fixed in a container policy", () => {
    setProcessPlatform("win32");
    expect(() => admitMxcExtensionFilesystem({ allowRead: [RUNTIME_READ_ROOT], allowWrite: [], denyRead: ["C:\\holder\\*.secret"] })).toThrow(/represented literally/);
  });

  it("refuses a volume root that holds host storage as an ownership overlap", () => {
    setProcessPlatform("win32");
    expect(() => admitMxcExtensionFilesystem({ allowRead: ["C:\\"], allowWrite: [] }, {
      readRoots: [], writeRoots: [], hostStorageRoots: ["C:\\host\\storage"],
    })).toThrow(/reaches another holder or host storage/);
  });

  it("refuses volume-root and one-component file-content grants", () => {
    setProcessPlatform("win32");
    const unrelatedRoot = win32.parse(aveHome()).root.toUpperCase() === "Z:\\" ? "Y:\\" : "Z:\\";
    for (const grant of [unrelatedRoot, win32.join(unrelatedRoot, "runtime")]) {
      expect(() => admitMxcExtensionFilesystem({ allowRead: [grant], allowWrite: [] })).toThrow(/refuses a root or one-component path/);
    }
  });
});

describe("legacy adapter admission", () => {
  it("blocks checking and rejected starts before an unconfined or account holder can spawn", () => {
    setProcessPlatform("win32");
    for (const reason of ["readiness-deadline", "runtime-start-failed"] as const) {
      const { substrate } = planWindowsSandbox({ shellRequested: false, workerRequested: true,
        mxc: { state: "available" }, extensionMxc: { state: "unavailable", reason },
        admittedAncestorBackend: "mxc", windowsBuild: null });
      expect(substrate.extensionPlan?.readiness).toBe("rejected");
      setWindowsSandboxSubstrate(substrate);
      // A named, localized refusal that keeps its stable code and stays a contract error.
      expect(() => assertExtensionStartAllowed()).toThrow(MxcExtensionReadinessRefusedError);
      expect(() => assertExtensionStartAllowed()).toThrow(MxcProcessContractError);
      expect(() => assertExtensionStartAllowed()).toThrow(/\(extension-readiness-refused\)$/u);
    }
  });

  it("requires native streams for selected containers and preserves the worker refusal code", () => {
    setProcessPlatform("win32");
    setAveHomePrivacyAtBoot({ enforcement: "win32-dacl", home: "C:\\Users\\alice\\.ave", sid: "S-1-5-21-1" });
    const { substrate } = planWindowsSandbox({ shellRequested: false, workerRequested: true,
      mxc: { state: "available" }, extensionMxc: { state: "available" }, windowsBuild: null });
    setWindowsSandboxSubstrate(substrate);
    // Holder-neutral for plugin children, MCP and hooks; the D1 worker code only for a declared worker.
    expect(() => assertExtensionStartAllowed()).toThrow(expect.objectContaining({ code: "native-entry-required" }));
    expect(() => assertExtensionStartAllowed({ holder: "worker" })).toThrow(expect.objectContaining({ code: "worker-transport-unsupported" }));
    expect(() => assertExtensionStartAllowed({ backend: "mxc" })).not.toThrow();
  });

  it("refuses an explicit native adapter without a selected container", () => {
    setProcessPlatform("win32");
    const { substrate } = planWindowsSandbox({ shellRequested: false, workerRequested: true,
      mxc: { state: "available" }, windowsBuild: null });
    setWindowsSandboxSubstrate(substrate);
    expect(() => assertExtensionStartAllowed({ backend: "mxc" })).toThrow(/not ready/);
  });
});
