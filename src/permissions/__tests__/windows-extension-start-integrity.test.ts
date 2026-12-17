import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MXC_FIXTURE_BOOTSTRAP, MXC_FIXTURE_IMAGE_IDENTITY } from "../../__tests__/support/mxc-supervisor.js";
import { windowsSubstrateFor } from "../../boot/steps/windows-sandbox-plan.js";
import { _resetAveHomePrivacyForTest, setAveHomePrivacyAtBoot } from "../../shared/ave-home.js";
import { windowsExtensionPlan } from "../../shared/sandbox-capability-info.js";
import { turnExtensionPolicyContext } from "../../shared/turn-extension-policy.js";
import type { WindowsDaclFacts } from "../../shared/windows-path-facts.js";
import {
  __resetExtensionStartsForTest, authorizeTrustedWindowsStart, type ExtensionStartAsker,
  type PendingExtensionStart, requestExtensionStartConsent, setExtensionStartAsker,
} from "../extension-start-consent.js";
import { buildMxcConfinedChildRequest } from "../mxc-confined-child-request.js";
import { consumeMxcExtensionAdmission, createMxcExtensionAdmission } from "../mxc-extension-admission.js";
import { _forgetMxcRuntimeRootForTest, establishMxcRuntimeRoot, establishMxcSandboxHomesParent } from "../mxc-runtime-root.js";
import { assertHostWxcExecPin, getHostWxcExecIdentity, wxcExecPathFor } from "../mxc-windows.js";
import { assertExtensionStartAllowed } from "../os-sandbox.js";
import {
  __resetSandboxHomesUnavailableForTest, __resetSandboxRequestedAtBootForTest, __resetWindowsSandboxSubstrateForTest,
  getExtensionBackendPlan, getSandboxHomesUnavailable,
  setPluginWorkerConfinementRequestedAtBoot, setWindowsSandboxSubstrate,
} from "../sandbox-capability.js";
import { createSandboxProcessHome } from "../sandbox-process-home.js";
import { publishWindowsExtensionBootLauncher } from "../windows-extension-start-integrity.js";
import { WindowsExtensionTrust } from "../windows-extension-trust.js";

const fixture = vi.hoisted(() => ({ resources: "", digest: "" }));
vi.mock("../../main/host-resources.js", async original => ({
  ...await original<typeof import("../../main/host-resources.js")>(),
  getHostResources: () => ({ resourcePath: fixture.resources, isPackaged: true }),
}));
vi.mock("../mxc-launcher.js", async original => ({
  ...await original<typeof import("../mxc-launcher.js")>(),
  pinnedLauncherSha256: () => fixture.digest,
}));
vi.mock("../mxc-runtime-root-windows.js", async original => ({
  ...await original<typeof import("../mxc-runtime-root-windows.js")>(),
  WINDOWS_RUNTIME_HOST: {
    createPrivateDirectory: (path: string) => { mkdirSync(path); return "verified"; },
    readPathFacts: (path: string) => ({
      exists: false, canonical: null, directory: false, volumeSerial: null, fileId: null, volumeSerialNumber: null,
      fileIndex: null, changeTime: null, attributes: 0, reparseTag: 0, reparseTarget: null,
      ancestors: [{
        exists: true, canonical: dirname(path), directory: true, volumeSerial: "0x1", fileId: "0x1",
        volumeSerialNumber: "0x1", fileIndex: "0x1", changeTime: "0x1", attributes: 16, reparseTag: 0, reparseTarget: null,
      }],
    }),
    readFacts: (path: string): WindowsDaclFacts => {
      const identity = { volumeSerial: "0x1", fileId: "0x2" };
      const account = "S-1-5-21-1";
      return {
        ...identity, exists: true, canonical: path, directory: true, fileSystemName: "NTFS",
        volumeSerialNumber: "0x1", fileIndex: "0x2", changeTime: "0x3", attributes: 16,
        reparseTag: 0, reparseTarget: null, ancestors: [], currentUserSid: account, elevated: false,
        dacl: {
          identity, owner: account, protected: true, nullDacl: false,
          aces: [{ type: 0, flags: 3, mask: 0x1f01ff, sid: account }],
        },
      };
    },
  },
}));

const routes = ["holder", "limitation-consent", "host-consent"] as const;
const rootStates = ["ok", "removed", "replaced"] as const;
const launcherStates = ["ok", "changed", "missing"] as const;
const callers = ["attended", "headless"] as const;
const cases = routes.flatMap(route => rootStates.flatMap(root =>
  launcherStates.flatMap(launcher => callers.map(caller => ({ route, root, launcher, caller })))));

describe.runIf(process.platform === "win32" && wxcExecPathFor("C:\\example", process.arch) !== undefined)(
  "Windows extension pre-create proof", () => {
    let scratch: string;
    let cache: string;
    const ask = vi.fn<ExtensionStartAsker["ask"]>(async items => new Map(items.map(item => [item.key, "yes"] as const)));

    beforeEach(() => {
      scratch = mkdtempSync(join(tmpdir(), "win-extension-integrity-"));
      cache = join(scratch, "mxc-cache");
      vi.stubEnv("AVE_TEST_SANDBOX_BASE", scratch);
      fixture.resources = join(scratch, "resources");
      setAveHomePrivacyAtBoot({ enforcement: "win32-dacl", home: join(scratch, "home"), sid: "S-1-5-21-1" });
      ask.mockClear();
      setExtensionStartAsker({ ask, notify: () => {} });
    });

    function proveBootLauncher(): string {
      const bytes = "pinned launcher fixture";
      fixture.digest = createHash("sha256").update(bytes).digest("hex");
      const launcher = wxcExecPathFor(fixture.resources, process.arch);
      if (launcher === undefined) throw new Error("Missing launcher path for the test architecture");
      mkdirSync(dirname(launcher), { recursive: true });
      writeFileSync(launcher, bytes);
      const identity = getHostWxcExecIdentity();
      assertHostWxcExecPin(identity);
      publishWindowsExtensionBootLauncher(identity);
      return launcher;
    }

    afterEach(() => {
      publishWindowsExtensionBootLauncher(undefined);
      __resetExtensionStartsForTest();
      __resetSandboxHomesUnavailableForTest();
      __resetSandboxRequestedAtBootForTest();
      __resetWindowsSandboxSubstrateForTest();
      _resetAveHomePrivacyForTest();
      _forgetMxcRuntimeRootForTest(cache);
      vi.unstubAllEnvs();
      rmSync(scratch, { recursive: true, force: true });
    });

    it.each([
      { evidence: "no boot proofs", refuse: false },
      { evidence: "only launcher proved", refuse: false },
      { evidence: "only root proved", refuse: false },
      { evidence: "proved root removed", refuse: true },
      { evidence: "proved launcher removed", refuse: true },
    ])("ordinary host start with confinement off and $evidence", ({ evidence, refuse }) => {
      if (evidence === "only launcher proved" || evidence === "proved launcher removed") {
        const launcher = proveBootLauncher();
        if (refuse) rmSync(launcher);
      }
      if (evidence === "only root proved" || evidence === "proved root removed") {
        const root = establishMxcRuntimeRoot();
        if (refuse) rmSync(root, { recursive: true });
      }
      setPluginWorkerConfinementRequestedAtBoot(false);
      setWindowsSandboxSubstrate(windowsSubstrateFor({
        workerRequested: false, shellRequested: false, windowsBuild: null,
        mxc: { state: "unavailable", reason: "container-unavailable" },
      }, "none"));

      const commit = () => assertExtensionStartAllowed({ commit: true });
      if (refuse) {
        expect(commit).toThrow(expect.objectContaining({ code: "extension-readiness-refused" }));
        expect(getExtensionBackendPlan()).toMatchObject({ readiness: "rejected", reason: "request-rejected" });
      } else {
        expect(commit).not.toThrow();
        expect(getExtensionBackendPlan()).toMatchObject({ readiness: "off" });
      }
      expect(ask).not.toHaveBeenCalled();
    });

    it("publishes an integrity rejection during plugin child HOME allocation after root loss", () => {
      const root = establishMxcRuntimeRoot();
      establishMxcSandboxHomesParent();
      setWindowsSandboxSubstrate(windowsSubstrateFor({
        workerRequested: false, shellRequested: false, windowsBuild: null,
        mxc: { state: "unavailable", reason: "container-unavailable" },
      }, "none"));
      rmSync(root, { recursive: true });

      expect(() => createSandboxProcessHome()).toThrow(expect.objectContaining({ code: "sandbox-home-unavailable" }));
      expect(getSandboxHomesUnavailable()).toBe(true);
      expect(getExtensionBackendPlan()).toMatchObject({ readiness: "rejected", reason: "request-rejected" });
      expect(ask).not.toHaveBeenCalled();
    });

    it("publishes later root loss when boot HOME failure already made the substrate unavailable", () => {
      const root = establishMxcRuntimeRoot();
      setWindowsSandboxSubstrate(windowsSubstrateFor({
        workerRequested: false, shellRequested: false, windowsBuild: null,
        mxc: { state: "unavailable", reason: "runtime-root-unproved" },
      }, "none"));
      const commit = () => assertExtensionStartAllowed({ commit: true });
      expect(() => createSandboxProcessHome()).toThrow(expect.objectContaining({ code: "sandbox-home-unavailable" }));
      expect(getExtensionBackendPlan()?.readiness).toBe("off");
      expect(commit).not.toThrow();

      rmSync(root, { recursive: true });
      expect(commit).toThrow(expect.objectContaining({ code: "extension-readiness-refused" }));
      expect(getExtensionBackendPlan()).toMatchObject({ readiness: "rejected", reason: "request-rejected" });
      expect(ask).not.toHaveBeenCalled();
    });

    it.each([
      ["no-backend", "intact"], ["no-backend", "root removed"], ["no-backend", "launcher changed"],
      ["typed limitation", "intact"], ["typed limitation", "root removed"], ["typed limitation", "launcher changed"],
    ] as const)("checks %s before showing the card with %s evidence", async (route, evidence) => {
      const launcher = proveBootLauncher();
      const root = establishMxcRuntimeRoot();
      const mxc = route === "typed limitation" ? { state: "available" } as const
        : { state: "unavailable", reason: "container-unavailable" } as const;
      setWindowsSandboxSubstrate(windowsSubstrateFor({
        workerRequested: true, shellRequested: false, windowsBuild: null, mxc, extensionMxc: mxc,
      }, route === "typed limitation" ? "proxy-only" : "none"));
      if (evidence === "root removed") rmSync(root, { recursive: true });
      if (evidence === "launcher changed") writeFileSync(launcher, "changed launcher bytes");
      const start = { key: `plugin-child:pre-card:${evidence}`, identity: "a".repeat(64), kind: "plugin-child",
        label: "fixture", cause: "no-backend" } as const satisfies PendingExtensionStart;
      const session = { sessionId: "fixture", attended: true };
      const write = vi.fn();
      const trust = new WindowsExtensionTrust({ read: () => undefined, write });
      const decision = route === "no-backend" ? requestExtensionStartConsent(start, session)
        : authorizeTrustedWindowsStart({
          start: { ...start, trustedWindows: {
            source: "fixture", cwd: "C:\\example", command: "worker.exe", argv: [], reason: "writable-deny-ancestor",
          } }, session, trust,
        });
      if (evidence === "intact") {
        const authority = await decision;
        expect(authority).toBeDefined();
        if (authority && typeof authority === "object" && "discard" in authority) authority.discard();
        expect(ask).toHaveBeenCalledOnce();
      } else {
        await expect(decision).rejects.toMatchObject({ code: "extension-readiness-refused" });
        expect(ask).not.toHaveBeenCalled();
        expect(getExtensionBackendPlan()).toMatchObject({ readiness: "rejected" });
      }
      expect(write).not.toHaveBeenCalled();
    });

    it("spends an attended host consent when boot established neither Windows proof", async () => {
      setPluginWorkerConfinementRequestedAtBoot(true);
      setWindowsSandboxSubstrate(windowsSubstrateFor({
        workerRequested: true, shellRequested: false, windowsBuild: null,
        mxc: { state: "unavailable", reason: "binary-missing" },
        extensionMxc: { state: "unavailable", reason: "binary-missing" },
      }, "none"));
      const start = { key: "plugin-child:plain-host", identity: "fixture definition", kind: "plugin-child",
        label: "fixture", cause: "no-backend" } as const satisfies PendingExtensionStart;
      const authority = await requestExtensionStartConsent(start, { sessionId: "fixture", attended: true });
      if (!authority || typeof authority === "string") throw new Error("Fixture consent was refused");
      expect(ask).toHaveBeenCalledOnce();
      const commit = () => assertExtensionStartAllowed({ start: { ...start, authority, spend: true } });
      expect(commit).not.toThrow();
      expect(commit).toThrow(expect.objectContaining({ code: "extension-start-consent-required" }));
      expect(getExtensionBackendPlan()).toMatchObject({ readiness: "unavailable", reason: "binary-missing" });
    });

    it("does not save a trusted definition until a successful creation commit", async () => {
      const launcher = proveBootLauncher();
      establishMxcRuntimeRoot();
      setWindowsSandboxSubstrate(windowsSubstrateFor({
        workerRequested: true, shellRequested: false, windowsBuild: null,
        mxc: { state: "available" }, extensionMxc: { state: "available" },
      }, "proxy-only"));
      const write = vi.fn();
      const trust = new WindowsExtensionTrust({ read: () => undefined, write });
      ask.mockImplementationOnce(async items => new Map(items.map(item => [item.key, "trust-definition"] as const)));
      const permit = await authorizeTrustedWindowsStart({
        start: { key: "plugin-child:trust-commit", identity: "a".repeat(64), kind: "plugin-child", label: "fixture", cause: "no-backend",
          trustedWindows: { source: "fixture", cwd: "C:\\example", command: "worker.exe", argv: [], reason: "writable-deny-ancestor" } },
        session: { sessionId: "fixture", attended: true }, trust,
      });
      if (!permit) throw new Error("Fixture consent was refused");
      writeFileSync(launcher, "changed after the answer");
      expect(() => permit.spend()).toThrow(expect.objectContaining({ code: "extension-readiness-refused" }));
      expect(write).not.toHaveBeenCalled();
    });

    it.each(cases)("$route / root $root / launcher $launcher / $caller", async ({ route, root, launcher, caller }) => {
      const launcherPath = proveBootLauncher();
      const rootPath = establishMxcRuntimeRoot();
      setPluginWorkerConfinementRequestedAtBoot(true);
      const available = route !== "host-consent";
      setWindowsSandboxSubstrate(windowsSubstrateFor({
        workerRequested: true, shellRequested: false, windowsBuild: null,
        mxc: available ? { state: "available" } : { state: "unavailable", reason: "container-unavailable" },
        extensionMxc: available ? { state: "available" } : { state: "unavailable", reason: "container-unavailable" },
      }, available ? "proxy-only" : "none"));
      const start = { key: "plugin-child:fixture", identity: "fixture request", kind: "plugin-child",
        label: "fixture", cause: "no-backend" } as const satisfies PendingExtensionStart;
      // Both consent rows present a valid one-start answer. Headless contexts never mint their own answer.
      const session = { sessionId: "fixture", attended: true };
      let discard: (() => void) | undefined;
      let spend: () => void;
      if (route === "holder") {
        const plan = windowsExtensionPlan(getExtensionBackendPlan());
        if (plan?.selectedBackend !== "mxc") throw new Error("Holder fixture needs a ready plan");
        const identity = {
          request: buildMxcConfinedChildRequest({
            bootstrap: MXC_FIXTURE_BOOTSTRAP, imageIdentity: MXC_FIXTURE_IMAGE_IDENTITY, command: "C:\\runtime\\worker.exe", args: [],
            cwd: "C:\\example", home: "C:\\example\\home", temp: "C:\\example\\temp",
            grants: { readwrite: ["C:\\example"], readonly: ["C:\\runtime", "C:\\Windows", MXC_FIXTURE_BOOTSTRAP], denied: [] },
            baseEnv: { SYSTEMROOT: "C:\\Windows", LOCALAPPDATA: "C:\\example\\cache" },
            proxyUrl: "http://127.0.0.1:12345",
          }),
          holder: {}, bootPlan: plan, executableIdentity: "a".repeat(64),
        };
        const token = createMxcExtensionAdmission(identity);
        spend = () => consumeMxcExtensionAdmission(token, identity);
      } else if (route === "limitation-consent") {
        const permit = await authorizeTrustedWindowsStart({
          start: { ...start, trustedWindows: {
            source: "fixture", cwd: "C:\\example", command: "worker.exe", argv: [], reason: "writable-deny-ancestor",
          } },
          session, trust: new WindowsExtensionTrust(),
        });
        if (!permit) throw new Error("Fixture consent was refused");
        discard = permit.discard;
        spend = () => { expect(permit.spend()).toBe(true); };
      } else {
        const authority = await requestExtensionStartConsent(start, session);
        if (!authority || typeof authority === "string") throw new Error("Fixture consent was refused");
        spend = () => assertExtensionStartAllowed({ start: { ...start, authority, spend: true } });
      }
      const offers = ask.mock.calls.length;
      if (root === "removed") rmSync(rootPath, { recursive: true });
      if (root === "replaced") {
        const displaced = join(scratch, "displaced");
        renameSync(rootPath, displaced);
        cpSync(displaced, rootPath, { recursive: true });
      }
      if (launcher === "changed") writeFileSync(launcherPath, "changed launcher bytes");
      if (launcher === "missing") rmSync(launcherPath);
      const create = vi.fn();
      const commit = () => turnExtensionPolicyContext.run({ allowExternalHooks: true, headless: caller === "headless" }, () => {
        spend();
        create();
      });
      try {
        if (root === "ok" && launcher === "ok") {
          expect(commit).not.toThrow();
          expect(create).toHaveBeenCalledOnce();
        } else {
          expect(commit).toThrow(expect.objectContaining({ code: "extension-readiness-refused" }));
          expect(getExtensionBackendPlan()).toMatchObject({ readiness: "rejected", reason: "request-rejected", selectedBackend: "none" });
          expect(() => assertExtensionStartAllowed()).toThrow(expect.objectContaining({ code: "extension-readiness-refused" }));
          expect(create).not.toHaveBeenCalled();
        }
        expect(ask).toHaveBeenCalledTimes(offers);
      } finally { discard?.(); }
    });
  },
);
