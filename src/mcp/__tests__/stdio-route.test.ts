import { describe, expect, it } from "vitest";
import { windowsSubstrateFor } from "../../boot/steps/windows-sandbox-plan.js";
import { setWindowsSandboxSubstrate, __resetWindowsSandboxSubstrateForTest } from "../../permissions/sandbox-capability.js";
import { stdioRoute, decideStdioRoute } from "../stdio-route.js";
import { userServerFingerprint } from "../user-server-trust.js";
import { parseMcpSelection, bindSelectedMcpApiKey, mcpPackageLaunchFingerprint, readBoundSelectedMcpApiKey, selectedMcpPackageMatchesLaunch } from "../windows-mcp-selection.js";
import { canonicalStringify } from "../../shared/canonical-json.js";
import { sha256Hex } from "../../lib/hex-digest-equal.js";

describe("stdio route admission", () => {
  for (const override of [undefined, true, false]) for (const global of [false, true]) {
    for (const forced of [false, true]) for (const owner of [false, true]) {
      for (const holder of ["ready", "checking", "absent", "rejected"] as const) {
        it(`override=${override} global=${global} forced=${forced} owner=${owner} holder=${holder}`, () => {
          const result = decideStdioRoute(override, { global, forced, owner, holder, interlocked: false });
          if (override === undefined) {
            const expected = !global && !forced ? "unconfined" : holder === "ready" ? "contained"
              : holder === "checking" ? "checking" : forced || holder === "rejected" ? "denied" : "approval";
            expect(result).toBe(expected);
          }
          else if (!override) expect(result).toBe(owner && !forced ? "unconfined" : "denied");
          else expect(result).toBe(holder === "ready" ? "contained" : holder === "checking" ? "checking" : "restart");
        });
      }
    }
  }
  it("refuses Off under an admitted container even with worker confinement off", () => {
    const substrate = windowsSubstrateFor({ shellRequested: false, workerRequested: false, windowsBuild: null,
      mxc: { state: "checking" }, admittedAncestorBackend: "mxc" }, "none");
    expect(substrate.extensionPlan?.readiness).toBe("off");
    setWindowsSandboxSubstrate(substrate);
    try { expect(stdioRoute(false, true)).toBe("denied"); }
    finally { __resetWindowsSandboxSubstrateForTest(); }
  });
  it("refuses malformed routes in selected launches", () => {
    for (const server of [{ transport: "http", sandboxEnabled: false }, { transport: "stdio", sandboxEnabled: 1 }]) {
      expect(() => parseMcpSelection({ version: 2, credentials: {}, packages: {}, servers: [{ id: "demo", ...server }] })).toThrow();
    }
  });
  it("refuses a host route under a mandatory boundary even with an owner", () => {
    expect(decideStdioRoute(false, { global: true, forced: false, owner: true, holder: "ready", interlocked: true })).toBe("denied");
  });
  it("retains the original bytes and binds both overrides to selection and credentials", () => {
    const cfg = { id: "local", transport: "stdio" as const, command: "notes", args: ["a"], env: { A: "1" } };
    const legacy = sha256Hex(canonicalStringify({ ...cfg, cwd: undefined, auth: undefined, apiKeyEnv: undefined }));
    expect(userServerFingerprint(cfg)).toBe(legacy);
    const revision = { record: { name: cfg.id }, launchFingerprint: sha256Hex(canonicalStringify([legacy, { name: cfg.id }, null])) };
    const selection = { credentials: {}, packages: { local: revision } };
    const key = bindSelectedMcpApiKey(cfg, "fixture");
    expect(readBoundSelectedMcpApiKey(cfg, key)).toBe("fixture");
    expect(selectedMcpPackageMatchesLaunch(selection, cfg)).toBe(true);
    for (const sandboxEnabled of [true, false]) {
      const next = { ...cfg, sandboxEnabled };
      expect(userServerFingerprint(next)).not.toBe(legacy);
      expect(readBoundSelectedMcpApiKey(next, key)).toBeNull();
      expect(selectedMcpPackageMatchesLaunch(selection, next)).toBe(false);
      expect(selectedMcpPackageMatchesLaunch({ credentials: {}, packages: { local: {
        ...revision, launchFingerprint: mcpPackageLaunchFingerprint(next, revision),
      } } }, next)).toBe(true);
    }
  });
});
