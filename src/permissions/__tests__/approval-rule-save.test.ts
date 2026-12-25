// The answers an approval card may turn into a saved rule: a refused save must leave every rule scope as it was.
import { remoteConnectionFixture } from "../../__tests__/support/remote-connection.js";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildIssuedHostShellExecutionPlan } from "../../__tests__/support/issued-host-shell-plan.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { saveApprovalCardRule } from "../approval-rule-save.js";
import { PermissionManager } from "../permission-manager.js";

type Snapshot = Parameters<typeof saveApprovalCardRule>[0];
type Answer = Parameters<typeof saveApprovalCardRule>[2];

let directory: string;
let manager: PermissionManager;
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "ave-card-rule-"));
  manager = new PermissionManager(join(directory, "permissions.json"));
  manager.setMode("strict");
});
afterEach(async () => { vi.restoreAllMocks(); await cleanupTmpDir(directory); });

const RULE = "Network(api.example.com:443)";
const DESTINATION = { host: "api.example.com", port: 443, source: "builtin", network: "public", ruleScopes: ["user", "session"] } as const;
const ALWAYS: Answer = { decision: "allow", scope: "persistent", displayedVerdictAtApproval: "low" };
const SESSION: Answer = { ...ALWAYS, scope: "session" };

function networkCard(egress: Record<string, unknown> = {}, rest: Record<string, unknown> = {}): Snapshot {
  return {
    sessionId: "chat", verdictAtApproval: "low",
    egress: { host: "api.example.com", port: 443, network: "public", rule: RULE, scopes: ["session", "always"], ...egress },
    ...rest,
  } as unknown as Snapshot;
}

const connection = async () => (await manager.checkNetworkPermission(DESTINATION, { sessionId: "chat" })).permission.decision;

describe("saving a host rule from a card", () => {
  it.each([
    ["an unknown field", networkCard(), { action: "allow", scope: "always", tier: "write" }, ALWAYS, "invalid-rule"],
    ["an unknown scope", networkCard(), { action: "allow", scope: "forever" }, ALWAYS, "invalid-rule"],
    ["a deny for one conversation", networkCard(), { action: "deny", scope: "session" }, { ...SESSION, decision: "deny" }, "invalid-rule"],
    ["an allow recorded as a deny", networkCard(), { action: "allow", scope: "always" }, { ...ALWAYS, decision: "deny" }, "invalid-rule"],
    ["a permanent choice recorded for the conversation", networkCard(), { action: "allow", scope: "always" }, SESSION, "invalid-rule"],
    ["a permanent allow the card did not offer", networkCard({ scopes: ["session"] }), { action: "allow", scope: "always" }, ALWAYS, "scope-not-offered"],
    ["a run allow", networkCard(), { action: "allow", scope: "run" }, { ...ALWAYS, scope: "run" }, "scope-not-offered"],
    ["a project allow without a project", networkCard({ scopes: ["project"] }), { action: "allow", scope: "project" }, ALWAYS, "scope-not-offered"],
    ["a conversation allow without a conversation", networkCard({}, { sessionId: undefined }), { action: "allow", scope: "session" }, SESSION, "missing-session"],
    ["no rule where the card derived none", networkCard({ rule: null }), { action: "allow", scope: "always" }, ALWAYS, "rule-required"],
    ["an edited rule for another host", networkCard(), { action: "allow", scope: "always", pattern: "Network(other.example.com:443)" }, ALWAYS, "rule-does-not-match"],
    ["an edited rule of another kind", networkCard(), { action: "allow", scope: "always", pattern: "Bash(curl *)" }, ALWAYS, "rule-does-not-match"],
    ["an edited rule that is not a rule", networkCard(), { action: "allow", scope: "always", pattern: "Network(" }, ALWAYS, "invalid-rule"],
    ["a card that showed another risk", networkCard({}, { verdictAtApproval: "high" }), { action: "allow", scope: "always" }, ALWAYS, "verdict-mismatch"],
    ["a request without a rule", { sessionId: "chat", verdictAtApproval: "low" } as unknown as Snapshot, { action: "allow", scope: "always" }, ALWAYS, "invalid-rule"],
  ])("refuses %s and saves nothing", async (_label, snapshot, rule, answer, error) => {
    expect(await saveApprovalCardRule(snapshot, rule, answer, manager)).toMatchObject({ ok: false, error });
    expect(await manager.listPersistedRules()).toEqual([]);
    expect(await connection()).toBe("ask");
  });

  it("refuses a rule whose host name holds a credential", async () => {
    const host = "akiaiosfodnn7example.example.com";
    const pattern = `Network(${host}:443)`;
    const edit = { action: "allow", scope: "always", pattern };
    expect(await saveApprovalCardRule(networkCard({ host, rule: pattern }), edit, ALWAYS, manager)).toMatchObject({ ok: false, error: "rule-does-not-match" });
    expect(await manager.listPersistedRules()).toEqual([]);
  });

  it("saves an offered permanent allow, and warns when the edit covers every subdomain", async () => {
    expect(await saveApprovalCardRule(networkCard(), { action: "allow", scope: "always" }, ALWAYS, manager))
      .toEqual({ ok: true, action: "allow", scope: "always", pattern: RULE, edited: false });
    expect(await connection()).toBe("allow");
    expect(await saveApprovalCardRule(networkCard(), { action: "allow", scope: "always", pattern: "Network(*.example.com:443)" }, ALWAYS, manager))
      .toMatchObject({ ok: true, edited: true, warning: "wildcard-allow-sandboxed-only" });
  });

  it("does not save an allow whose approval ended while it was being saved", async () => {
    let current = true;
    const authority = { isCurrent: () => current, refresh: async () => { current = false; return true; } };
    expect(await saveApprovalCardRule(networkCard(), { action: "allow", scope: "session" }, SESSION, manager, authority))
      .toMatchObject({ ok: false, error: "rule-save-failed" });
    expect(await connection()).toBe("ask");
  });

  it("reports an allow that could not be stored instead of claiming it", async () => {
    vi.spyOn(manager, "addRulePersist").mockRejectedValueOnce(new Error("disk full"));
    expect(await saveApprovalCardRule(networkCard(), { action: "allow", scope: "always" }, ALWAYS, manager))
      .toEqual({ ok: false, error: "rule-save-failed", message: "disk full" });
  });
});

describe("allowing one shell command for the conversation", () => {
  const choice = { action: "allow", scope: "session" } as const;
  const card = (rest: Record<string, unknown> = {}): Snapshot => ({
    sessionId: "helper", answerSessionId: "chat", verdictAtApproval: "low",
    shellConversationGrant: { subject: "command-subject", policyEpoch: manager.getPolicyEpoch() }, ...rest,
  }) as unknown as Snapshot;

  it.each([
    ["this computer", {}, undefined],
    ["a remote connection", { connection: remoteConnectionFixture().authority }, expect.objectContaining({ remoteConnection: true })],
  ])("records the grant for the card's own command and conversation, held by %s", async (_holder, answer, connection) => {
    const add = vi.spyOn(manager, "addShellConversationGrant");
    expect(await saveApprovalCardRule(card(), choice, { ...SESSION, ...answer }, manager)).toMatchObject({ ok: true, scope: "session" });
    expect(add).toHaveBeenCalledExactlyOnceWith("chat", "command-subject", connection);
  });

  it.each([
    ["an edited rule", {}, { ...choice, pattern: "Bash(rm *)" }, "one-shot-not-recordable"],
    ["a card that showed another risk", { verdictAtApproval: "high" }, choice, "verdict-mismatch"],
    ["a card without a conversation", { sessionId: undefined, answerSessionId: undefined }, choice, "missing-session"],
  ])("refuses %s", async (_label, rest, rule, error) => {
    const add = vi.spyOn(manager, "addShellConversationGrant");
    expect(await saveApprovalCardRule(card(rest), rule, SESSION, manager)).toMatchObject({ ok: false, error });
    expect(add).not.toHaveBeenCalled();
  });

  it("refuses the grant when the rules changed after the card was shown", async () => {
    const add = vi.spyOn(manager, "addShellConversationGrant");
    const snapshot = card();
    await manager.addAlwaysDeniedPersist("bash");
    expect(await saveApprovalCardRule(snapshot, choice, SESSION, manager)).toMatchObject({ ok: false, error: "rule-save-failed" });
    expect(add).not.toHaveBeenCalled();
  });
});

describe("saving a rule from a shell card", () => {
  const card = (shellRule: Record<string, unknown>, rest: Record<string, unknown> = {}): Snapshot => ({
    sessionId: "chat", verdictAtApproval: "low", args: { command: "sort -r" },
    shellRule: {
      dialect: "bash", exactRule: "Bash(sort -r)", denyRule: "Bash(sort -r)", projectCwd: directory,
      sessionAllowed: true, persistentAllowed: true, denyAllowed: true, ...shellRule,
    }, ...rest,
  }) as unknown as Snapshot;
  const gitBash = { exactRule: "GitBash(sort -r)", gitBashPrefixRule: "GitBashPrefix(sort -r)" };
  const always = { action: "allow", scope: "always" };
  const project = { action: "allow", scope: "project" };

  it.each([
    ["a deny the card did not offer", { denyAllowed: false }, {}, { action: "deny", scope: "always" }, { ...ALWAYS, decision: "deny" }, "one-shot-not-recordable"],
    ["a permanent allow the card did not offer", { persistentAllowed: false }, {}, always, ALWAYS, "one-shot-not-recordable"],
    ["a permanent allow of a project-only command", gitBash, {}, always, ALWAYS, "scope-not-offered"],
    ["another rule for a project-only command", gitBash, {}, { ...project, pattern: "Bash(sort -r)" }, ALWAYS, "invalid-rule"],
    ["a project-only command whose program is not verified", gitBash, {}, project, ALWAYS, "rule-does-not-match"],
    ["a rule for a command the host does not know", {}, { args: {} }, always, ALWAYS, "rule-does-not-match"],
    ["a project allow without a project", { projectCwd: undefined }, {}, project, ALWAYS, "scope-not-offered"],
    ["a project allow whose folder was not captured", {}, {}, project, ALWAYS, "project-scope-changed"],
  ])("refuses %s and saves nothing", async (_label, shellRule, rest, rule, answer, error) => {
    expect(await saveApprovalCardRule(card(shellRule, rest), rule, answer, manager)).toMatchObject({ ok: false, error });
    expect(await manager.listPersistedRules()).toEqual([]);
  });

  it.each([
    ["a permanent allow", {}, always, ALWAYS, "one-shot-not-recordable"],
    ["a card that showed another risk", { verdictAtApproval: "high" }, { action: "allow", scope: "session" }, SESSION, "verdict-mismatch"],
    ["a card without a conversation", { sessionId: undefined }, { action: "allow", scope: "session" }, SESSION, "missing-session"],
    ["a card whose command plan is no longer current", {}, { action: "allow", scope: "session" }, SESSION, "rule-save-failed"],
  ])("does not let commands run without a sandbox for the conversation after %s", async (_label, rest, rule, answer, error) => {
    const add = vi.spyOn(manager, "addFloorSessionGrant");
    const floorSessionGrant = { code: "sandbox-unavailable", policyEpoch: manager.getPolicyEpoch(), plan: {} };
    expect(await saveApprovalCardRule(card({}, { floorSessionGrant, ...rest }), rule, answer, manager)).toMatchObject({ ok: false, error });
    expect(add).not.toHaveBeenCalled();
  });

  it("lets commands run without a sandbox for the conversation only while the rules the card was shown under still hold", async () => {
    const add = vi.spyOn(manager, "addFloorSessionGrant").mockImplementation(() => {});
    const plan = buildIssuedHostShellExecutionPlan({ platform: "linux", requestedSandbox: true, activeCapability: {
      kind: "none", confidence: "verified", platform: "linux", reason: "sandbox unavailable",
      confines: { filesystem: false, process: false, network: false },
    } });
    const floorSessionGrant = { code: "sandbox-unavailable", policyEpoch: manager.getPolicyEpoch(), plan };
    const save = () => saveApprovalCardRule(card({}, { floorSessionGrant }), { action: "allow", scope: "session" }, SESSION, manager);
    expect(await save()).toMatchObject({ ok: true, pattern: "sandbox-unavailable" });
    expect(add).toHaveBeenCalledExactlyOnceWith("chat", floorSessionGrant, undefined);

    await manager.addAlwaysDeniedPersist("bash");
    expect(await save()).toMatchObject({ ok: false, error: "rule-save-failed" });
    expect(add).toHaveBeenCalledOnce();
  });
});
