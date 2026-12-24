import { remoteConnectionFixture } from "../../__tests__/support/remote-connection.js";
import type { RemoteControllerAuthority } from "../../shared/chat-origin.js";
import type { ToolTrustOrigin } from "../../tools/types.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { withSourceHostResources } from "../../__tests__/support/source-host-resources.js";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildHostShellExecutionPlan } from "../host-shell-execution-plan.js";
import { __resetWindowsSandboxSubstrateForTest } from "../sandbox-capability.js";

// Windows path admission pins through the shipped path-kind helper; boot configures its resources first.
withSourceHostResources();

const releaseEgressSessions = vi.fn<(ended: (sessionId: string) => boolean) => void>();
vi.mock("../egress-runtime.js", () => ({ releaseEgressSessions }));
const endAgentBrowserObservationSessions = vi.fn<(ended: (sessionId: string) => boolean) => void>();
vi.mock("../../tools/agent-browser-observation.js", () => ({ endAgentBrowserObservationSessions }));


const { PermissionManager } = await import("../permission-manager.js");
const { endSessionScopedPermissions } = await import("../session-scope-end.js");
const { putBrowserCodeStandby, releaseBrowserCodeStandbys } = await import("../../main/browser/browser-code-standby.js");
const { lookupUserDecision, dropSessionApprovals, listSessionApprovals, recordApproval, setApprovalConversationRootResolver, __resetSessionStoreForTest } = await import("../user-approval-store.js");

// The sessions the egress release selected, among the ones named.
function releasedAmong(...sessionIds: string[]): string[] {
  expect(releaseEgressSessions).toHaveBeenCalledTimes(1);
  const ended = releaseEgressSessions.mock.calls[0]![0];
  expect(endAgentBrowserObservationSessions).toHaveBeenCalledTimes(1);
  expect(sessionIds.filter(endAgentBrowserObservationSessions.mock.calls[0]![0])).toEqual(sessionIds.filter(ended));
  return sessionIds.filter((sessionId) => ended(sessionId));
}

let dir: string;
beforeEach(() => {
  __resetWindowsSandboxSubstrateForTest();
  dir = realpathSync(mkdtempSync(join(tmpdir(), "session-scope-end-")));
  vi.stubEnv("AVE_HOME", join(dir, "state"));
  __resetSessionStoreForTest();
  releaseEgressSessions.mockClear();
  endAgentBrowserObservationSessions.mockClear();
});
afterEach(() => {
  __resetWindowsSandboxSubstrateForTest();
  __resetSessionStoreForTest();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

const plain = (command: string, sessionId: string) => ({
  ruleSubject: { kind: "shell" as const, dialect: "bash" as const, command, cwd: dir },
  shellExecution: { runsSandboxed: false },
  sessionId,
});

// Owner 2026-10-25 (five-choice cards): every "This session" choice dies with its conversation.
describe("ending a conversation's session scope", () => {
  it("drops its session shell rules, session approvals and egress session hosts, and only its own", async () => {
    const manager = new PermissionManager(join(dir, "permissions.json"));
    manager.addSessionRule("ending", "Bash(printf ready)");
    manager.addSessionRule("staying", "Bash(printf ready)");
    await recordApproval("web_fetch", "{}", "builtin", { scope: "session", verdictAtApproval: "low", nlJustification: null, sessionId: "ending" });
    await recordApproval("web_fetch", "{}", "builtin", { scope: "session", verdictAtApproval: "low", nlJustification: null, sessionId: "staying" });

    endSessionScopedPermissions("ending", manager);

    expect(manager.checkDetailed("bash", "builtin", "shell", null, plain("printf ready", "ending"))).toMatchObject({ decision: "ask" });
    expect(manager.checkDetailed("bash", "builtin", "shell", null, plain("printf ready", "staying"))).toMatchObject({ decision: "allow" });
    expect(listSessionApprovals().map((entry) => entry.sessionId)).toEqual(["staying"]);
    expect(releasedAmong("ending", "staying")).toEqual(["ending"]);
  });

  it("still drops approvals and egress hosts when no permission manager is wired", async () => {
    await recordApproval("web_fetch", "{}", "builtin", { scope: "session", verdictAtApproval: "low", nlJustification: null, sessionId: "ending" });
    endSessionScopedPermissions("ending", undefined);
    expect(listSessionApprovals()).toEqual([]);
    expect(releasedAmong("ending")).toEqual(["ending"]);
  });

  // The root resolver groups cleanup without sharing permission choices.
  const tree: Record<string, string> = { "child-1": "root", "child-2": "root", "other-child": "other" };
  const withTree = () => setApprovalConversationRootResolver((sessionId) => tree[sessionId] ?? sessionId);

  it("does not inherit parent or sibling command rules", async () => {
    withTree();
    const manager = new PermissionManager(join(dir, "permissions.json"));
    manager.addSessionRule("root", "Bash(printf parent)");
    manager.addSessionRule("child-1", "Bash(printf child)");
    expect(manager.listSessionRules("child-1")).toEqual(["Bash(printf child)"]);
    expect(manager.listSessionRules("child-2")).toEqual([]);
    expect(manager.listSessionRules("root")).toEqual(["Bash(printf parent)"]);
  });

  it("does not inherit parent or sibling exact session choices", async () => {
    withTree();
    const lookup = (id: string) => lookupUserDecision("bash", '{"command":"printf parent"}', "builtin", undefined, undefined, undefined, id);
    await recordApproval("bash", '{"command":"printf parent"}', "builtin", { scope: "session", sessionId: "root", verdictAtApproval: "medium", nlJustification: null });
    expect(await lookup("root")).not.toBeNull();
    expect(await lookup("child-1")).toBeNull();
    await recordApproval("bash", '{"command":"printf parent"}', "builtin", { scope: "session", sessionId: "child-1", verdictAtApproval: "medium", nlJustification: null });
    expect(await lookup("child-1")).not.toBeNull();
    expect(await lookup("child-2")).toBeNull();
  });

  it("does not inherit a parent floor grant and clears child grants with the root", () => {
    withTree();
    const manager = new PermissionManager(join(dir, "permissions.json"));
    manager.setMode("allow");
    const plan = buildHostShellExecutionPlan({ platform: "linux", requestedSandbox: true, executionMode: "host",
      activeCapability: { kind: "none", confidence: "verified", platform: "linux", reason: "unavailable" }, unavailableSandboxRequiresAsk: true });
    const decision = (sessionId: string) => manager.checkDetailed("bash", "builtin", "shell", null, {
      ...plain("printf ready", sessionId), hostShellExecutionPlan: plan,
    });
    manager.addFloorSessionGrant("root", { code: "sandbox-unavailable" });
    expect(decision("root")).toMatchObject({ decision: "allow", reasonCode: "floor-session-allow" });
    expect(decision("child-1")).toMatchObject({ decision: "ask", reasonCode: "sandbox-unavailable" });
    manager.addFloorSessionGrant("child-1", { code: "sandbox-unavailable" });
    expect(decision("child-1")).toMatchObject({ decision: "allow", reasonCode: "floor-session-allow" });
    expect(decision("child-2")).toMatchObject({ decision: "ask", reasonCode: "sandbox-unavailable" });
    endSessionScopedPermissions("root", manager);
    expect(decision("child-1")).toMatchObject({ decision: "ask", reasonCode: "sandbox-unavailable" });
  });

  it("keeps a floor grant given over a remote connection with that connection", () => {
    const manager = new PermissionManager(join(dir, "permissions.json"));
    manager.setMode("allow");
    const plan = buildHostShellExecutionPlan({ platform: "linux", requestedSandbox: true, executionMode: "host",
      activeCapability: { kind: "none", confidence: "verified", platform: "linux", reason: "unavailable" }, unavailableSandboxRequiresAsk: true });
    const [laptop, later, phone] = [remoteConnectionFixture(), remoteConnectionFixture({ share: "later" }), remoteConnectionFixture({ phone: true })];
    const decision = (connection?: ReturnType<typeof remoteConnectionFixture>, trustOrigin: ToolTrustOrigin = "llm-tool-arg", sessionId = "root") =>
      manager.checkDetailed("bash", "builtin", "shell", null, { ...plain("printf ready", sessionId), hostShellExecutionPlan: plan, trustOrigin,
        ...(connection && { remoteControllerAuthority: connection.in(sessionId) }) }).reasonCode;
    manager.addFloorSessionGrant("root", { code: "sandbox-unavailable" }, laptop.authority);
    const allowed = () => [decision(laptop), decision(laptop, "file-content"), decision(laptop, "agent-message"), decision()];
    expect(allowed()).toEqual(Array(4).fill("floor-session-allow"));
    expect([decision(later), decision(phone), decision(laptop, "llm-tool-arg", "other"), decision(undefined, "llm-tool-arg", "other")])
      .toEqual(Array(4).fill("sandbox-unavailable"));
    laptop.pairing.current = false;
    expect(decision()).toBe("sandbox-unavailable");
    laptop.pairing.current = true;
    endSessionScopedPermissions("root", manager);
    expect(decision(laptop)).toBe("sandbox-unavailable");
  });

  it.each([
    ["rule", (manager: InstanceType<typeof PermissionManager>, connection: RemoteControllerAuthority) => manager.addSessionRule("root", "Bash(printf ready)", connection)],
    ["choice for the person's own tabs and terminal", (manager: InstanceType<typeof PermissionManager>, connection: RemoteControllerAuthority) =>
      manager.setUserOwnedSurfaceChoice("root", "host-terminal", "allow", connection)],
  ])("ends a conversation %s given over a remote connection with that connection", (_kind, give) => {
    const manager = new PermissionManager(join(dir, "permissions.json"));
    manager.setMode("strict");
    const laptop = remoteConnectionFixture();
    const held = (connection?: ReturnType<typeof remoteConnectionFixture>) => {
      const remoteControllerAuthority = connection?.in("root");
      return manager.getUserOwnedSurfaceChoice("root", "browser", remoteControllerAuthority) === "allow"
        || manager.checkDetailed("bash", "builtin", "shell", null, { ...plain("printf ready", "root"), ...(remoteControllerAuthority && { remoteControllerAuthority }) }).decision === "allow";
    };
    expect(held(laptop)).toBe(false);
    give(manager, laptop.authority);
    expect([held(laptop), held(), held(remoteConnectionFixture({ share: "later" })), held(remoteConnectionFixture({ phone: true }))]).toEqual([true, true, false, false]);
    laptop.pairing.current = false;
    expect(held()).toBe(false);
  });

  it("ends the whole tree when its root conversation is deleted", async () => {
    withTree();
    const manager = new PermissionManager(join(dir, "permissions.json"));
    manager.addSessionRule("child-1", "Bash(printf ready)");
    manager.addSessionRule("other", "Bash(printf ready)");
    await recordApproval("web_fetch", "{}", "builtin", { scope: "session", verdictAtApproval: "low", nlJustification: null, sessionId: "child-2" });
    await recordApproval("web_fetch", "{}", "builtin", { scope: "session", verdictAtApproval: "low", nlJustification: null, sessionId: "other" });

    endSessionScopedPermissions("root", manager);

    expect(manager.listSessionRules("root")).toEqual([]);
    expect(manager.checkDetailed("bash", "builtin", "shell", null, plain("printf ready", "child-1"))).toMatchObject({ decision: "ask" });
    expect(manager.listSessionRules("other")).toEqual(["Bash(printf ready)"]);
    expect(listSessionApprovals().map((entry) => entry.sessionId)).toEqual(["other"]);
    expect(releasedAmong("root", "child-1", "child-2", "other", "other-child")).toEqual(["root", "child-1", "child-2"]);
  });

  it("ends only a deleted child's choices, keeping parent choices", async () => {
    withTree();
    const manager = new PermissionManager(join(dir, "permissions.json"));
    manager.addSessionRule("root", "Bash(printf parent)");
    manager.addSessionRule("child-1", "Bash(printf ready)");
    await recordApproval("web_fetch", "{}", "builtin", { scope: "session", verdictAtApproval: "low", nlJustification: null, sessionId: "root" });
    await recordApproval("web_fetch", "{}", "builtin", { scope: "session", verdictAtApproval: "low", nlJustification: null, sessionId: "child-1" });

    endSessionScopedPermissions("child-1", manager);

    expect(manager.listSessionRules("root")).toEqual(["Bash(printf parent)"]);
    expect(manager.listSessionRules("child-1")).toEqual([]);
    expect(manager.checkDetailed("bash", "builtin", "shell", null, plain("printf ready", "child-2"))).toMatchObject({ decision: "ask" });
    expect(listSessionApprovals().map((entry) => entry.sessionId)).toEqual(["root"]);
    expect(releasedAmong("root", "child-1", "child-2")).toEqual(["child-1"]);
  });

  it("ends the browser code standbys of the ended sessions only", () => {
    withTree();
    const released: string[] = [];
    for (const key of ["root", "child-1", "child-2", "other", "other-child"]) {
      putBrowserCodeStandby(key, { release: () => released.push(key) });
    }
    endSessionScopedPermissions("child-1", undefined);
    expect(released).toEqual(["child-1"]);
    endSessionScopedPermissions("root", undefined);
    expect(released.sort()).toEqual(["child-1", "child-2", "root"]);
    releaseBrowserCodeStandbys(() => true);
  });

  it("permits independent child cleanup", () => {
    withTree();
    const manager = new PermissionManager(join(dir, "permissions.json"));
    expect(manager.endSession("child-1")).toBe(false);
    expect(dropSessionApprovals("child-1")).toBe(0);
  });

  it("releases counted invocation identities only when the root session ends", () => {
    withTree();
    const manager = new PermissionManager(join(dir, "permissions.json"));
    const breaker = manager.getJudgeBreaker();
    breaker.record("root", "ask", "reviewed-action");
    breaker.record("other", "ask", "other-action");
    endSessionScopedPermissions("child-1", manager);
    expect(breaker.snapshot("root")).toEqual({ consecutive: 1, total: 1, open: false });
    endSessionScopedPermissions("root", manager);
    expect(breaker.snapshot("root")).toEqual({ consecutive: 0, total: 0, open: false });
    breaker.record("root", "ask", "reviewed-action");
    expect(breaker.snapshot("root")).toEqual({ consecutive: 1, total: 1, open: false });
    expect(breaker.snapshot("other")).toEqual({ consecutive: 1, total: 1, open: false });
  });
});
