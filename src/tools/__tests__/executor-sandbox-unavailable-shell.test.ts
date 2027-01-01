// A requested OS sandbox that could not start leaves host shells to a human ask on every platform: once, or for this session; never saved.
// One saved rule passes that ask: a rule that is exactly the command, while boot verified Ave home privacy (decision tree, "No-confinement floor").
vi.mock("../../shared/windows-path-facts.js", async original => (await import("../../__tests__/support/simulated-win32-drive.js")).simulatedWindowsPathFacts(await original()));
vi.mock("../../shared/windows-configuration-handles.js", async original => (await import("../../__tests__/support/simulated-win32-drive.js")).simulatedConfigurationHandles(await original()));
vi.mock("node:fs", async original => (await import("../../__tests__/support/simulated-win32-drive.js")).simulatedConfigurationFs(await original()));

import { beforeAll, afterEach, beforeEach, describe, expect, it, vi, onTestFinished } from "vitest";
import { configureHostResources } from "../../main/host-resources.js";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmdirSync, rmSync, symlinkSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const childProcessMock = vi.hoisted(() => ({
  execFileSync: vi.fn(),
  actualExecFileSync: undefined as unknown as typeof import("node:child_process").execFileSync,
}));
vi.mock("../../shared/sync-process.js", async () => (await import("../../__tests__/support/node-sync-process.js")).nodeSyncProcess());
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  childProcessMock.actualExecFileSync = actual.execFileSync;
  return { ...actual, execFileSync: childProcessMock.execFileSync };
});

import { NO_APPROVER_MESSAGE } from "../../permissions/decision-pipeline.js";
import { SHELL_RULE_CANONICAL_VERSION } from "../../shared/shell-rule-version.js";
import { reviewerJudgeOutcomeForTest, setReviewerForTest } from "../../__tests__/support/reviewer-judge.js";
import { makeRecentlyDeniedStore } from "../../__tests__/support/recently-denied.js";
import { BashTool, PowerShellTool } from "../shell-tools.js";
import * as powerShellStartup from "../../shared/powershell-startup-policy.js";
import { ToolExecutor } from "../executor.js";
import { runWithToolExecutionCwd } from "../execution-context.js";
import type { ToolRegistry } from "../registry.js";
import type { ToolExecutionContext } from "../types.js";
import type { ExecuteOptions } from "../executor-contract.js";
import { PermissionManager } from "../../permissions/permission-manager.js";
import type { ApprovalGate } from "../../permissions/approval-gate.js";
import { __resetActiveSandboxCapabilityForTest, __resetSandboxRequestedAtBootForTest, setActiveSandboxCapability } from "../../permissions/sandbox-capability.js";
import { requestedSandboxUnavailable } from "../../__tests__/support/host-shell-sandbox-fixtures.js";
import { setProcessPlatform } from "../../__tests__/support/process-platform.js";
import { __resetShellResolverCache } from "../../lib/shell-resolver.js";
import { shellExecutionEnvironmentLines } from "../../shared/shell-execution-environment.js";
import { t } from "../../i18n/runtime.js";
import { userPermissionContext as permissionContext } from "./tool-context-fixture.js";
import { cardGate, defined, probe, sessionGate } from "../../__tests__/support/forced-shell-card.js";
import { _resetAveHomePrivacyForTest, setAveHomePrivacyAtBoot } from "../../shared/ave-home.js";
import { trackInvocationCorrelations, collectPermissionEvents } from "../../__tests__/support/permission-events.js";

const invocationCorrelationId = trackInvocationCorrelations();

const ORIGINAL_PLATFORM = process.platform;
let testRoot: string;

const DIALECTS = [
  { toolName: "bash", create: () => new BashTool(), command: "echo unavailable", prefixRule: "Bash(echo *)" },
  { toolName: "powershell", create: () => new PowerShellTool(), command: "Write-Output unavailable", prefixRule: "PowerShell(Write-Output *)" },
] as const;

const PLATFORMS = (["win32", "linux", "darwin"] as const).map(platform => ({ platform }));
const FIXTURE_HOME = "C:\\Users\\alice\\.ave";

function rulesFile(mode: string): string {
  return join(testRoot, `permissions-${mode}.json`);
}

function manager(mode: "strict" | "auto" | "allow", rules: readonly string[]): PermissionManager {
  const pm = new PermissionManager(rulesFile(mode));
  pm.setMode(mode);
  pm.setRules(rules.map(pattern => pattern.includes("(")
    ? { pattern, action: "allow" as const, shellRuleVersion: SHELL_RULE_CANONICAL_VERSION }
    : { pattern, action: "allow" as const }));
  setReviewerForTest(pm, { classifier: {} as never, cache: {} as never, recentlyDenied: makeRecentlyDeniedStore(join(testRoot, "recently-denied.json")) });
  pm.dispatchReviewer = vi.fn(async () => ({ verdict: { level: "low" as const, reason: "Bounded effect" }, cacheReason: "miss-not-found" as const,
    outcome: "fresh" as const, judge: reviewerJudgeOutcomeForTest("allow", "Bounded effect") })) as never;
  return pm;
}

// Windows path admission pins through the shipped path-kind helper; boot configures its resources first.
beforeAll(() => configureHostResources({ resourcePath: join(process.cwd(), "resources"), isPackaged: false }));

describe.each(PLATFORMS)("host shells when the requested sandbox is unavailable on $platform", ({ platform }) => {
  beforeEach(() => {
    testRoot = realpathSync(mkdtempSync(join(tmpdir(), "unavailable-shell-")));
    __resetShellResolverCache();
    vi.spyOn(powerShellStartup, "isPowerShellStartupPinned").mockReturnValue(true);
    // The shipped path-kind helper that pins Windows paths still runs.
    childProcessMock.execFileSync.mockImplementation((file: string, args: readonly string[], options?: object) =>
      /[\\/]ave-path-kind\.exe$/i.test(file) ? childProcessMock.actualExecFileSync(file, args, options)
        : args.join(" ").includes("AVE_PROBE_RHS") ? "parent\0AB\0" : "__ave_shell_ok__");
    requestedSandboxUnavailable(platform);
    // Boot verified Ave home privacy, so the missing backend is the only reason these shells ask.
    setAveHomePrivacyAtBoot(platform === "win32" ? { enforcement: "win32-dacl", home: FIXTURE_HOME, sid: "S-1-5-21-1" } : { enforcement: "posix-mode", home: "/home/alice/.ave" });
  });

  afterEach(() => {
    __resetActiveSandboxCapabilityForTest();
    __resetSandboxRequestedAtBootForTest();
    _resetAveHomePrivacyForTest();
    __resetShellResolverCache();
    childProcessMock.execFileSync.mockReset();
    vi.restoreAllMocks();
    setProcessPlatform(ORIGINAL_PLATFORM);
    // Cut the link first: a recursive removal must not walk through it.
    if (existsSync(join(testRoot, "up"))) unlinkSync(join(testRoot, "up"));
    rmSync(testRoot, { recursive: true, force: true });
  });

  const run = (dialect: (typeof DIALECTS)[number], sessionId: string, command: string = dialect.command, host = false) => {
    const input = host ? { command, executionMode: "host", justification: "Retry outside the OS sandbox" } : { command };
    let serial = 0;
    return (pm: PermissionManager, gate: ApprovalGate, registry: ToolRegistry, headless = false, callbacks?: ExecuteOptions["callbacks"]) => runWithToolExecutionCwd(testRoot, () =>
      new ToolExecutor(registry, undefined, pm, undefined, gate, undefined).executeAll(
        [{ id: `${sessionId}-${++serial}`, name: dialect.toolName, input }],
        { sessionId, permissionContext: permissionContext(headless ? { headless: true } : {}), ...(callbacks && { callbacks }) },
      ));
  };

  const bypasses = DIALECTS.flatMap(dialect => ([
    { dialect, mode: "strict" as const, label: "saved prefix and tool allow rules", rules: [dialect.prefixRule, dialect.toolName] },
    { dialect, mode: "allow" as const, label: "allow mode", rules: [] },
    { dialect, mode: "auto" as const, label: "auto review", rules: [] },
  ]));

  it.each(bypasses)("$dialect.toolName with $label asks on the forced card and spawns only after approval", async ({ dialect, mode, rules }) => {
    const execute = vi.fn();
    const registry = probe(dialect.create, execute);
    const pm = manager(mode, rules);
    const start = run(dialect, "unavailable-shell");

    const denied = cardGate("deny-once");
    const refused = await start(pm, denied.gate, registry);
    expect(denied.cards()).toHaveLength(1);
    const card = defined(denied.cards()[0], "approval card");
    expect(card.executionPlan).toMatchObject({ platform, mode: "plain", fallbackReason: "requested-sandbox-unavailable", requiresExplicitUserApproval: true });
    expect(card.allowedChoices).toEqual(["allow-once", "deny-once"]);
    expect(card.shellRule).toMatchObject({ exactRule: null, sessionAllowed: true, persistentAllowed: false, denyAllowed: false, floorSessionOnly: true });
    expect(shellExecutionEnvironmentLines(defined(card.executionPlan, "card execution plan"))).toContain(t("shellExecution.sandboxUnavailableAsk"));
    expect(execute).not.toHaveBeenCalled();
    expect(refused[0]?.is_error).toBe(true);
    expect(pm.dispatchReviewer).not.toHaveBeenCalled();

    const approved = cardGate("allow-once");
    const ran = await start(pm, approved.gate, registry);
    expect(approved.cards()).toHaveLength(1);
    expect(execute).toHaveBeenCalledOnce();
    const ctx = defined(execute.mock.calls[0], "execute call")[0] as ToolExecutionContext;
    expect(ctx.hostShellExecutionPermit).toBeDefined();
    expect(ctx.hostShellExecutionPlan).toMatchObject({ mode: "plain", sandboxed: false, substrate: "none", capability: { kind: "none" } });
    expect(ran[0]?.is_error).toBeUndefined();

    // Once is once: the same command asks again.
    const again = cardGate("deny-once");
    await start(pm, again.gate, registry);
    expect(again.cards()).toHaveLength(1);
    expect(execute).toHaveBeenCalledOnce();
  });

  // Owner decision 2026-12-07: the card-free in-project pwd/echo never passes the forced card of a host fallback.
  it.each(["pwd", "echo unavailable"].flatMap(command => [false, true].map(host => ({ command, host }))))(
    "a literal $command (host $host) in the project still asks on the forced card", async ({ command, host }) => {
      const bash = defined(DIALECTS.find(entry => entry.toolName === "bash"), "bash dialect");
      const execute = vi.fn();
      const denied = cardGate("deny-once");
      const result = await run(bash, "unavailable-in-project", command, host)(manager("strict", []), denied.gate, probe(bash.create, execute));
      expect(denied.cards()).toHaveLength(1);
      expect(defined(denied.cards()[0], "approval card").executionPlan).toMatchObject({ requiresExplicitUserApproval: true });
      expect(execute).not.toHaveBeenCalled();
      expect(result[0]?.is_error).toBe(true);
    });

  // Simulated Windows needs real Windows paths here: a target outside the project gets the folder card there.
  it.skipIf(platform === "win32" && ORIGINAL_PLATFORM !== "win32").each([
    { command: "Remove-Item .git/hooks/pre-commit", hidden: "protected-path", level: "high" },
    { command: "Remove-Item ..", hidden: "critical-delete", level: "high" },
    { command: "Remove-Item up/outside.txt", hidden: "project-escape", level: "medium" },
  ])("grades the PowerShell card of $command by its hidden $hidden floor and leaves its choices alone", async ({ command, hidden, level }) => {
    const [outside, link] = [mkdtempSync(join(tmpdir(), "unavailable-outside-")), join(testRoot, "up")];
    symlinkSync(outside, link, "junction");
    onTestFinished(() => rmdirSync(outside));
    const pm = manager("auto", []);
    const check = vi.spyOn(pm, "checkDetailed");
    const { gate, cards } = cardGate("deny-once");
    await run(DIALECTS[1], "graded", command)(pm, gate, probe(DIALECTS[1].create, vi.fn()));
    expect(check).toHaveReturnedWith(expect.objectContaining({ decision: "ask", forceModal: true, reasonCode: "sandbox-unavailable",
      pipelineRequest: expect.objectContaining({ competingFloor: expect.objectContaining({ code: hidden }) }) }));
    expect(cards()).toHaveLength(1);
    expect.soft(cards()[0]?.ruleVerdict?.level).toBe(level);
    expect.soft(cards()[0]?.shellReasons).toEqual([{ code: hidden, ...(hidden === "project-escape" ? {} : { names: [expect.stringMatching(/\S/u)] }) }]);
    expect(cards()[0]).toMatchObject({ allowedChoices: ["allow-once", "deny-once"], requireExplicit: true, exactRecordAllowed: false });
  });

  // Owner answer 2027-01-01: "allow for this conversation" on the no-isolation card covers the later commands of that conversation.
  it.skipIf(platform === "win32" && ORIGINAL_PLATFORM !== "win32").each((["strict", "auto", "allow"] as const).map(mode => ({ mode })))("asks no more in a conversation allowed in $mode, except for deletions, protected files and deny rules", async ({ mode }) => {
    const pm = manager(mode, []);
    const cardsFor = async (session: string, command: string) => {
      const { gate, cards } = cardGate("deny-once");
      const [result] = await run(DIALECTS[0], session, command)(pm, gate, probe(DIALECTS[0].create, vi.fn(async () => ({ output: "ok", isError: false }))));
      return { cards: cards().length, refused: result?.is_error === true };
    };
    expect((await cardsFor("covered", "npm test")).cards).toBe(1);
    pm.addFloorSessionGrant("covered", { code: "sandbox-unavailable" });
    for (const command of ["npm test", "node x.js > out.txt", "curl https://example.invalid"]) expect(await cardsFor("covered", command), command).toEqual({ cards: 0, refused: false });
    for (const command of ["echo x > .git/config", "rm -rf ..", "echo x > .git/hooks/pre-commit"]) expect((await cardsFor("covered", command)).cards, command).toBe(1);
    expect((await cardsFor("another", "npm test")).cards).toBe(1);
    pm.setRules([{ pattern: "Bash(npm test)", action: "deny", shellRuleVersion: SHELL_RULE_CANONICAL_VERSION }]);
    expect(await cardsFor("covered", "npm test")).toEqual({ cards: 0, refused: true });
  });

  it.each(bypasses)("a headless $dialect.toolName with $label is denied with no approver", async ({ dialect, mode, rules }) => {
    const execute = vi.fn();
    const registry = probe(dialect.create, execute);
    const approvals = cardGate("allow-once");
    const onToolEnd = vi.fn();
    const result = await run(dialect, "unavailable-headless")(manager(mode, rules), approvals.gate, registry, true, { onToolEnd });
    expect(approvals.cards()).toHaveLength(0);
    expect(execute).not.toHaveBeenCalled();
    expect(result[0]?.content).toContain(NO_APPROVER_MESSAGE);
    // The routine summary and a paired recipient get the no-approver notice from this marker.
    expect(onToolEnd).toHaveBeenCalledExactlyOnceWith(dialect.toolName, expect.any(String), true, expect.objectContaining({ hostDenial: "no-approver" }), undefined, expect.any(Number));
  });

  // An explicit host request on this host is the same uncontained shell, so it takes the same ask.
  it.each(DIALECTS)("an explicit-host $toolName asks on the forced card under allow mode with matching saved rules", async (dialect) => {
    const execute = vi.fn();
    const registry = probe(dialect.create, execute);
    const pm = manager("allow", [dialect.prefixRule, dialect.toolName]);
    const start = run(dialect, "unavailable-host", dialect.command, true);

    const denied = cardGate("deny-once");
    const refused = await start(pm, denied.gate, registry);
    expect(denied.cards()).toHaveLength(1);
    const card = defined(denied.cards()[0], "approval card");
    expect(card.executionPlan).toMatchObject({ platform, mode: "plain", executionRequest: "host", requiresExplicitUserApproval: true });
    expect(card.allowedChoices).toEqual(["allow-once", "deny-once"]);
    expect(card.shellRule).toMatchObject({ exactRule: null, sessionAllowed: true, persistentAllowed: false, denyAllowed: false, floorSessionOnly: true });
    expect(execute).not.toHaveBeenCalled();
    expect(refused[0]?.is_error).toBe(true);

    const approved = cardGate("allow-once");
    await start(pm, approved.gate, registry);
    expect(approved.cards()).toHaveLength(1);
    expect(execute).toHaveBeenCalledOnce();
    const again = cardGate("deny-once");
    await start(pm, again.gate, registry);
    expect(again.cards()).toHaveLength(1);
    expect(execute).toHaveBeenCalledOnce();

    const headless = await start(pm, cardGate("allow-once").gate, registry, true);
    expect(headless[0]?.content).toContain(NO_APPROVER_MESSAGE);
    expect(execute).toHaveBeenCalledOnce();
  });

  const exactRule = (dialect: (typeof DIALECTS)[number], command: string = dialect.command) => `${dialect.toolName === "bash" ? "Bash" : "PowerShell"}(${command})`;
  // Rules saved to the user rules file; `manager` sets its rules in code, and those are not saved rules.
  const savedManager = async (mode: "strict" | "auto" | "allow", rules: readonly string[]) => {
    const pm = manager(mode, []);
    for (const pattern of rules) await pm.addRulePersist({ pattern, action: "allow" }, { kind: "user" });
    return pm;
  };
  const routes = DIALECTS.flatMap(dialect => [{ dialect, host: false, route: "default" }, { dialect, host: true, route: "explicit-host" }]);

  it.each(routes)("$dialect.toolName ($route) runs on its exact saved rule without a card, saves nothing and emits an allow event", async ({ dialect, host }) => {
    const execute = vi.fn();
    const registry = probe(dialect.create, execute);
    const codeSet = cardGate("deny-once");
    await run(dialect, "exact-rule-code-set", dialect.command, host)(manager("strict", [exactRule(dialect)]), codeSet.gate, registry);
    expect(codeSet.cards()).toHaveLength(1);
    expect(execute).not.toHaveBeenCalled();
    const pm = await savedManager("strict", [exactRule(dialect)]);
    const rulesBefore = existsSync(rulesFile("default")) ? readFileSync(rulesFile("default"), "utf8") : undefined;
    const capture = collectPermissionEvents();
    onTestFinished(capture.restore);
    const cards = cardGate("deny-once");
    const ran = await run(dialect, "exact-rule", dialect.command, host)(pm, cards.gate, registry);
    expect(cards.cards()).toHaveLength(0);
    expect(pm.dispatchReviewer).not.toHaveBeenCalled();
    expect(execute).toHaveBeenCalledOnce();
    expect(ran[0]?.is_error).toBeUndefined();
    const ctx = defined(execute.mock.calls[0], "execute call")[0] as ToolExecutionContext;
    expect(ctx.hostShellExecutionPermit).toBeDefined();
    expect(ctx.hostShellExecutionPlan).toMatchObject({ mode: "plain", sandboxed: false, substrate: "none", executionRequest: host ? "host" : "default", requiresExplicitUserApproval: true });
    expect(capture.events).toContainEqual(expect.objectContaining({ event: "permission_decision", correlationId: invocationCorrelationId("exact-rule-1"), decision: "allow", provenance: "rule" }));
    expect(JSON.stringify(capture.events)).not.toContain(exactRule(dialect));
    // No grant was written and none is held: the rule file is unchanged, and a command the rule does not name asks.
    expect(existsSync(rulesFile("default")) ? readFileSync(rulesFile("default"), "utf8") : undefined).toBe(rulesBefore);
    const other = cardGate("deny-once");
    await run(dialect, "exact-rule", `${dialect.command}2`, host)(pm, other.gate, registry);
    expect(other.cards()).toHaveLength(1);
    expect(defined(other.cards()[0], "approval card").allowedChoices).toEqual(["allow-once", "deny-once"]);
    // The generic exact host rule remains attended-only, including on the Windows plain route.
    pm.setMode("auto");
    await run(dialect, "exact-rule-other-session", dialect.command, host)(pm, cards.gate, registry);
    expect(cards.cards()).toHaveLength(0);
    expect(pm.dispatchReviewer).not.toHaveBeenCalled();
    expect(execute).toHaveBeenCalledTimes(2);
    const onToolEnd = vi.fn();
    const headless = await run(dialect, "exact-rule", dialect.command, host)(pm, cardGate("allow-once").gate, registry, true, { onToolEnd });
    expect(headless[0]?.content).toContain(NO_APPROVER_MESSAGE);
    expect(onToolEnd).toHaveBeenCalledExactlyOnceWith(dialect.toolName, expect.any(String), true,
      expect.objectContaining({ hostDenial: "no-approver" }), undefined, expect.any(Number));
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it.each(routes.flatMap(entry => [
    { ...entry, label: "boot home privacy unverified", unverify: () => setAveHomePrivacyAtBoot({ enforcement: "none", home: FIXTURE_HOME, category: "read-back-failed", reason: "fixture" }) },
    { ...entry, label: "no published boot home privacy", unverify: () => _resetAveHomePrivacyForTest() },
  ]))("$dialect.toolName ($route) with its exact saved rule still asks with $label", async ({ dialect, host, unverify }) => {
    unverify();
    const execute = vi.fn();
    const registry = probe(dialect.create, execute);
    const pm = await savedManager("allow", [exactRule(dialect)]);
    const denied = cardGate("deny-once");
    const refused = await run(dialect, "exact-rule-unverified", dialect.command, host)(pm, denied.gate, registry);
    expect(denied.cards()).toHaveLength(1);
    const card = defined(denied.cards()[0], "approval card");
    expect(card.allowedChoices).toEqual(["allow-once", "deny-once"]);
    expect(card.shellRule).toMatchObject({ exactRule: null, sessionAllowed: true, persistentAllowed: false, floorSessionOnly: true });
    expect(execute).not.toHaveBeenCalled();
    expect(refused[0]?.is_error).toBe(true);
  });

  it.skipIf(platform !== "linux").each(["default", "host"] as const)(
    "applies the same floor with a missing or filesystem-only Linux backend on the %s invocation route",
    async (route) => {
      const dialect = DIALECTS[0];
      const execute = vi.fn();
      const registry = probe(dialect.create, execute);
      const pm = await savedManager("strict", [exactRule(dialect)]);
      const start = run(dialect, "linux-shell-floor", dialect.command, route === "host");

      for (const backend of ["missing", "filesystem-only"] as const) {
        if (backend === "filesystem-only") {
          setActiveSandboxCapability({ kind: "os-sandbox", confidence: "verified", platform, reason: "fixture",
            confines: { filesystem: true, process: false, network: false } });
        }
        for (const verified of [true, false]) {
          _resetAveHomePrivacyForTest();
          if (verified) setAveHomePrivacyAtBoot({ enforcement: "posix-mode", home: "/home/alice/.ave" });
          execute.mockClear();
          const approval = cardGate("deny-once");
          const result = await start(pm, approval.gate, registry);
          expect(approval.cards(), `${backend} backend, privacy verified: ${verified}`).toHaveLength(verified ? 0 : 1);
          expect(execute).toHaveBeenCalledTimes(verified ? 1 : 0);
          expect(result[0]?.is_error === true).toBe(!verified);
        }
      }
    },
  );

  // A compound of commands that each have an exact rule is not one exact rule for the command.
  it.each(DIALECTS)("$toolName with exact rules for each part of a compound command still asks", async (dialect) => {
    const execute = vi.fn();
    const registry = probe(dialect.create, execute);
    const pm = await savedManager("allow", [exactRule(dialect), exactRule(dialect, `${dialect.command}2`)]);
    const denied = cardGate("deny-once");
    await run(dialect, "exact-rule-compound", `${dialect.command}; ${dialect.command}2`)(pm, denied.gate, registry);
    expect(denied.cards()).toHaveLength(1);
    expect(execute).not.toHaveBeenCalled();
  });

  it.each(DIALECTS)("$toolName allowed for this session also runs later explicit-host shells without a card", async (dialect) => {
    const execute = vi.fn();
    const registry = probe(dialect.create, execute);
    const pm = manager("allow", []);
    const first = sessionGate(pm);
    await run(dialect, "unavailable-host-session")(pm, first.gate, registry);
    expect(first.saves).toEqual([expect.objectContaining({ ok: true, scope: "session", action: "allow" })]);

    const next = cardGate("deny-once");
    await run(dialect, "unavailable-host-session", dialect.command, true)(pm, next.gate, registry);
    expect(next.cards()).toHaveLength(0);
    expect(execute).toHaveBeenCalledTimes(2);
    const other = cardGate("deny-once");
    await run(dialect, "unavailable-host-other", dialect.command, true)(pm, other.gate, registry);
    expect(other.cards()).toHaveLength(1);
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it.each(DIALECTS)("$toolName allowed for this session runs later shells of that conversation without a card and saves no rule", async (dialect) => {
    const execute = vi.fn();
    const registry = probe(dialect.create, execute);
    const pm = manager("strict", [dialect.prefixRule]);
    const rulesBefore = existsSync(rulesFile("default")) ? readFileSync(rulesFile("default"), "utf8") : undefined;
    const start = run(dialect, "unavailable-session");

    const first = sessionGate(pm);
    await start(pm, first.gate, registry);
    expect(first.cards()).toHaveLength(1);
    expect(first.saves).toEqual([expect.objectContaining({ ok: true, scope: "session", action: "allow" })]);
    expect(execute).toHaveBeenCalledOnce();

    const next = cardGate("deny-once");
    await start(pm, next.gate, registry);
    await run(dialect, "unavailable-session", `${dialect.command}2`)(pm, next.gate, registry);
    expect(next.cards()).toHaveLength(0);
    expect(execute).toHaveBeenCalledTimes(3);
    expect((defined(execute.mock.calls[2], "third call")[0] as ToolExecutionContext).hostShellExecutionPermit).toBeDefined();

    // Nothing was written: another conversation and a restart ask again, and headless stays denied.
    expect(existsSync(rulesFile("default")) ? readFileSync(rulesFile("default"), "utf8") : undefined).toBe(rulesBefore);
    const otherSession = cardGate("deny-once");
    await run(dialect, "unavailable-other-session")(pm, otherSession.gate, registry);
    expect(otherSession.cards()).toHaveLength(1);
    const restarted = cardGate("deny-once");
    await start(manager("strict", [dialect.prefixRule]), restarted.gate, registry);
    expect(restarted.cards()).toHaveLength(1);
    const headless = await start(pm, cardGate("allow-once").gate, registry, true);
    expect(headless[0]?.content).toContain(NO_APPROVER_MESSAGE);
    pm.endSession("unavailable-session");
    const ended = cardGate("deny-once");
    await start(pm, ended.gate, registry);
    expect(ended.cards()).toHaveLength(1);
    expect(execute).toHaveBeenCalledTimes(3);
  });
});
