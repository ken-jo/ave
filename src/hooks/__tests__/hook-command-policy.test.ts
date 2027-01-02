import { COMMAND_LINE, COMMAND_LINE_ALLOW } from "../../__tests__/support/turn-start.js";
import { testSurface } from "../../__tests__/support/approval-surface.js";
import { bindRemoteControllerToSession } from "../../shared/chat-origin.js";
vi.mock("../../shared/windows-path-facts.js", async original => (await import("../../__tests__/support/simulated-win32-drive.js")).simulatedWindowsPathFacts(await original()));
vi.mock("../../shared/windows-configuration-handles.js", async original => (await import("../../__tests__/support/simulated-win32-drive.js")).simulatedConfigurationHandles(await original()));
vi.mock("node:fs", async original => (await import("../../__tests__/support/simulated-win32-drive.js")).simulatedConfigurationFs(await original()));

import { SHELL_RULE_CANONICAL_VERSION } from "../../shared/shell-rule-version.js";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync, symlinkSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { answeredApprovalDecision, answeringRequestAndWait } from "../../__tests__/support/answering-approval-gate.js";
import { t } from "../../i18n/runtime.js";
import { PermissionManager } from "../../permissions/permission-manager.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { createHookCommandAuthorizer, type HookCommandAuthorizer } from "../hook-command-policy.js";
import { runOneHookScript, type RunnableHook } from "../script-hook-runner.js";
import { createApprovedFolderCheck } from "../plugin-hook-projection.js";
import { ScriptHookManager } from "../script-hook-manager.js";
import { wireHookSystem } from "../../boot/steps/hook-system-wiring.js";
import { listRuntimeHookTrustState, reviewRuntimeHookTrust } from "../hook-source-controller.js";
import { hookDirLayout, writeExecutableHook } from "./test-helpers.js";
import type { ScriptHookStdin } from "../script-hook-types.js";
import { ApprovalGate, type ApprovalRequest, type ApprovalRequestInput } from "../../permissions/approval-gate.js";
import * as approvalReceipts from "../../permissions/approval-gate.js";
import {
  __resetActiveSandboxCapabilityForTest, __resetSandboxRequestedAtBootForTest, getHostShellExecutionPlan,
  setActiveSandboxCapability, setShellSandboxRequestedAtBoot,
  __resetWindowsSandboxSubstrateForTest, getSandboxGeneration, setWindowsSandboxSubstrate,
  getExtensionBackendPlan, setPluginWorkerConfinementRequestedAtBoot,
} from "../../permissions/sandbox-capability.js";
import { windowsProxyOnlyCapability, windowsSubstrateFor, type WindowsSandboxPlanInputs } from "../../boot/steps/windows-sandbox-plan.js";
import { deferred } from "../../__tests__/support/deferred.js";
import { TOOL_TIMEOUT_POLICY } from "../../shared/tool-timeout-policy.js";
import { SANDBOX_START_PENDING_SHELL_DENIAL } from "../../permissions/host-shell-execution-plan.js";
import { setProcessPlatform } from "../../__tests__/support/process-platform.js";
import { _resetAveHomePrivacyForTest, setAveHomePrivacyAtBoot } from "../../shared/ave-home.js";
import { resolveTurnExtensionPolicy, turnExtensionPolicyContext } from "../../shared/turn-extension-policy.js";
import { setReviewerForTest } from "../../__tests__/support/reviewer-judge.js";
import { PermissionTestResources } from "../../permissions/__tests__/test-resources.js";
import type { TurnStart } from "../../shared/turn-start.js";
import { NO_APPROVER_MESSAGE } from "../../permissions/decision-pipeline.js";
import type { ToolInvocationContext } from "../../permissions/reviewer/risk-classifier.js";
import { shellRuleCoversCommand } from "../../permissions/rules/shell-rule-approval.js";
import { planApprovalCardRule, saveApprovalCardRule } from "../../permissions/approval-rule-save.js";
import { cardGate, defined } from "../../__tests__/support/forced-shell-card.js";
import * as workingDirectory from "../../permissions/shell-working-directory-identity.js";
import { publishWindowsExtensionBootLauncher } from "../../permissions/windows-extension-start-integrity.js";

const sandboxedHost = vi.hoisted(() => ({ active: false }));
vi.mock("../../permissions/os-sandbox.js", async (original) => ({
  ...await original<typeof import("../../permissions/os-sandbox.js")>(),
  isOsSandboxActive: () => false,
}));

// Override only the plan platform for Windows fixtures so the hook still runs on this host.
const plans = vi.hoisted(() => ({ windowsPartial: false }));
vi.mock("../../permissions/sandbox-capability.js", async (original) => {
  const actual = await original<typeof import("../../permissions/sandbox-capability.js")>();
  return {
    ...actual,
    getHostShellExecutionPlan: (mode?: Parameters<typeof actual.getHostShellExecutionPlan>[0]) => {
      if (sandboxedHost.active) {
        return { ...actual.getHostShellExecutionPlan(mode), mode: "os-sandbox", sandboxed: true, requiresExplicitUserApproval: false };
      }
      if (!plans.windowsPartial) return actual.getHostShellExecutionPlan(mode);
      const platform = process.platform;
      setProcessPlatform("win32");
      try {
        return actual.getHostShellExecutionPlan(mode);
      } finally {
        setProcessPlatform(platform);
      }
    },
  };
});
const permits = vi.hoisted(() => ({ minted: 0, consumed: [] as boolean[] }));
const launcherProof = vi.hoisted(() => ({ current: true }));
vi.mock("../../permissions/mxc-windows.js", async (original) => ({
  ...await original<typeof import("../../permissions/mxc-windows.js")>(),
  assertHostWxcExecPin: (identity: string) => {
    if (identity !== "boot launcher" || !launcherProof.current) throw new Error("Boot launcher changed");
  },
}));
vi.mock("../../permissions/host-shell-execution-permit.js", async (original) => {
  const actual = await original<typeof import("../../permissions/host-shell-execution-permit.js")>();
  return {
    ...actual,
    mintHostShellExecutionPermit: (input: Parameters<typeof actual.mintHostShellExecutionPermit>[0]) => {
      permits.minted += 1;
      return actual.mintHostShellExecutionPermit(input);
    },
    consumeHostShellExecutionPermit: (input: Parameters<typeof actual.consumeHostShellExecutionPermit>[0]) => {
      const consumed = actual.consumeHostShellExecutionPermit(input);
      permits.consumed.push(consumed);
      return consumed;
    },
  };
});

const container = vi.hoisted(() => ({ active: true }));
vi.mock("../../sandbox/wrap-bundled-command.js", async (original) => ({
  ...await original<typeof import("../../sandbox/wrap-bundled-command.js")>(),
  isMxcExtensionBackendSelected: () => container.active,
}));

const COMMAND = resolve(__dirname, "../../../test/fixtures/hooks/contract-command.cjs");
const hook = { id: "config:PreToolUse#0.0", hookType: "pre" as const, hookPath: COMMAND, configDir: process.cwd(), command: ["node", COMMAND, "echo"] };
const payload: ScriptHookStdin = { hookType: "pre", toolName: "read_file", source: "builtin", category: "read",
  input: {}, sessionId: "hook-policy-session", trustOrigin: "user-keyboard" };
const roots: string[] = [];
const reviewerResources = new PermissionTestResources();
afterEach(async () => {
  sandboxedHost.active = false;
  plans.windowsPartial = false;
  __resetActiveSandboxCapabilityForTest();
  permits.minted = 0;
  permits.consumed.length = 0;
  launcherProof.current = true;
  publishWindowsExtensionBootLauncher(undefined);
  vi.restoreAllMocks();
  __resetSandboxRequestedAtBootForTest();
  __resetWindowsSandboxSubstrateForTest();
  await reviewerResources.cleanup();
  for (const root of roots.splice(0)) await cleanupTmpDir(root);
});

// The Windows partial-sandbox plan: requested sandbox, filesystem and network confined, process confinement absent.
function windowsPartialPlan(): void {
  plans.windowsPartial = true;
  setShellSandboxRequestedAtBoot(true);
  setActiveSandboxCapability({
    kind: "os-sandbox", confidence: "verified", platform: "win32", reason: "partial sandbox",
    confines: { filesystem: true, process: false, network: true },
  });
}

function policy(choice: "allow-once" | "deny-once" = "deny-once") {
  const root = mkdtempSync(join(tmpdir(), "ave-hook-policy-"));
  roots.push(root);
  const permissionManager = new PermissionManager(join(root, "permissions.json"));
  const requestAndWait = answeringRequestAndWait<ApprovalRequestInput>(() => ({ choice }));
  return { root, permissionManager, requestAndWait,
    authorizeCommand: createHookCommandAuthorizer({ permissionManager, approvalGate: { requestAndWait } }) };
}

function reviewPolicy(p: ReturnType<typeof policy>, level: "low" | "medium" | "high") {
  const classify = vi.fn((_input: ToolInvocationContext) => ({ level, reason: "Hook command review" }));
  p.permissionManager.setMode("auto");
  setReviewerForTest(p.permissionManager, { classifier: { classify },
    cache: reviewerResources.makeVerdictCache(join(p.root, "hook-review.jsonl")) });
  return classify;
}

describe("hook command permission admission", () => {
  it("keeps a real shell deny rule above enrollment and user approval", async () => {
    const p = policy("allow-once");
    p.permissionManager.setRules([{ pattern: "Bash(node *)", action: "deny" }]);
    const result = await runOneHookScript(hook, payload, { authorizeCommand: p.authorizeCommand });
    expect(result.decision).toBe("deny");
    expect(result.rawStdout).toBe("");
    expect(result.reason).toContain("hook command denied");
    expect(p.requestAndWait).not.toHaveBeenCalled();
  });

  it("gives a hook no more in a command-line run with Allow than in any other command-line run", async () => {
    const p = policy();
    reviewPolicy(p, "low");
    const check = vi.spyOn(p.permissionManager, "checkDetailed");
    const answers = async (start: TurnStart) => {
      const rows: unknown[] = [];
      for (sandboxedHost.active of [true, false]) for (const mode of ["strict", "auto", "allow"] as const) for (const floor of [undefined, { code: "other-principal", reason: "A page came in" }] as const) {
        for (const command of [["npm", "test"], ["mkdir", "out"], ["cat", "notes.md"], ["rm", "notes.md"]]) {
          p.permissionManager.setMode(mode);
          check.mockClear();
          await turnExtensionPolicyContext.run({ allowExternalHooks: true, headless: true, approvalSurface: "unavailable", start, floor }, () => p.authorizeCommand({ ...hook, command }, payload, p.root));
          const answer = defined(check.mock.results[0], "the decision on the hook").value as { decision: string; reasonCode?: string };
          rows.push([sandboxedHost.active, mode, floor?.code, command[0], answer.decision, answer.reasonCode]);
        }
      }
      return rows;
    };
    expect(await answers(COMMAND_LINE_ALLOW)).toEqual(await answers(COMMAND_LINE));
  });

  it("uses the original project deny rules when execution is bound to another directory", async () => {
    const p = policy("allow-once");
    const projectDir = join(p.root, "project");
    const configDir = join(p.root, "config");
    mkdirSync(projectDir);
    mkdirSync(configDir);
    await p.permissionManager.addRulePersist({ pattern: "Bash(node *)", action: "deny" }, { kind: "project", projectCwd: projectDir });
    const result = await p.authorizeCommand({ ...hook, configDir }, payload, configDir, projectDir);
    expect(result.decision).toBe("deny");
    expect(p.requestAndWait).not.toHaveBeenCalled();
  });

  describe("a hook in the folder of the person's hooks", () => {
    const hostPlatform = process.platform;
    afterEach(() => { setProcessPlatform(hostPlatform); vi.unstubAllEnvs(); });
    function hookFolder(root: string) {
      const configDir = join(root, "home", ".ave", "hooks");
      vi.stubEnv("AVE_HOME", join(root, "home", ".ave"));
      mkdirSync(configDir, { recursive: true });
      writeFileSync(join(configDir, "check.cjs"), 'process.stdin.resume(); process.stdin.on("end", () => console.log("{}"));');
      return configDir;
    }

    it("runs in Allow without a card", async () => {
      const p = policy();
      p.permissionManager.setMode("allow");
      const configDir = hookFolder(p.root);
      const result = await runOneHookScript({ ...hook, configDir, command: ["node", "./check.cjs"] }, payload, { authorizeCommand: p.authorizeCommand, cwd: p.root });
      expect(result.decision, result.reason).toBe("allow");
      expect(result.rawStdout.trim()).toBe("{}");
    });

    it.each(hostPlatform === "win32" ? ["win32"] as const : ["darwin", "linux"] as const)("asks for its start as for any command on %s, and never opens the folder to a write, to another start or to the rest of the home", async (platform) => {
      const p = policy("allow-once");
      const configDir = hookFolder(p.root);
      const plugin = { pluginId: "a", pluginVersion: "1", generationId: "g", fingerprint: "f", localId: "l" };
      setProcessPlatform(platform);
      const answer = async (command: string[], extra: Partial<RunnableHook> = {}, cwd = configDir) => (await p.authorizeCommand({ ...hook, configDir: cwd, command, ...extra }, payload, cwd, p.root));
      for (const mode of ["strict", "allow"] as const) {
        p.permissionManager.setMode(mode);
        expect((await answer(["node", "./check.cjs"])).decision, mode).toBe("allow");
        expect((await answer(["node", join(configDir, "check.cjs")])).decision, mode).toBe("allow");
        for (const command of [["touch", "new.json"], ["rm", "check.cjs"], ["mv", "check.cjs", "other"], ["ln", "-s", "/tmp/x", "link"], ["cat", "../secrets/key"]]) {
          expect(await answer(command), `${mode} ${command.join(" ")}`).toMatchObject({ decision: "deny" });
        }
        expect(await answer(["node", "./check.cjs"], { pluginOwner: plugin as never })).toMatchObject({ decision: "deny", reason: "ave-home:hooks" });
        expect(await answer(["node", join(configDir, "check.cjs")], {}, p.root)).toMatchObject({ decision: "deny", reason: "ave-home:hooks" });
      }
    });

    describe("its isolated start", () => {
      const script = "./check.cjs";
      const platforms = hostPlatform === "win32" ? ["win32"] as const : ["darwin", "linux"] as const;
      type Case = { command: string[]; files?: string[]; folder?: "project"; host?: true; mode?: "strict" | "auto"; rule?: "ask" | "deny"; extra?: Partial<RunnableHook>; headless?: true };
      async function start(platform: NodeJS.Platform, { command, files = ["check.cjs"], folder, host, mode = "strict", rule, extra, headless }: Case) {
        const p = policy("allow-once");
        const own = hookFolder(p.root);
        const configDir = folder === "project" ? join(p.root, "project", ".ave", "hooks") : own;
        mkdirSync(configDir, { recursive: true });
        for (const name of ["check.cjs", ".env", "data.json"]) writeFileSync(join(configDir, name), "A=1");
        const classify = mode === "auto" ? reviewPolicy(p, "high") : undefined;
        if (!classify) p.permissionManager.setMode("strict");
        if (rule) p.permissionManager.setRules([{ pattern: "Bash(node *)", action: rule }]);
        sandboxedHost.active = !host;
        setProcessPlatform(platform);
        const authorize = () => p.authorizeCommand({ ...hook, configDir, command, fileDependencies: files.map((file) => join(configDir, file)), unreviewedFile: () => undefined, ...extra }, payload, configDir, join(p.root, "project"));
        const result = await (headless ? turnExtensionPolicyContext.run({ allowExternalHooks: true, headless, approvalSurface: "unavailable", start: undefined, floor: undefined }, authorize) : authorize());
        return { decision: result.decision, cards: p.requestAndWait.mock.calls.length, reviews: classify?.mock.calls.length ?? 0 };
      }

      it.each(platforms)("asks nothing for a reviewed file on %s", async (platform) => {
        for (const command of [["node", script], [script], ["bash", script], ["node", script, "https://example.com"], ["node", script, "/usr/share/dict/words"]]) {
          expect(await start(platform, { command }), command.join(" ")).toEqual({ decision: "allow", cards: 0, reviews: 0 });
        }
        expect(await start(platform, { command: ["node", script], mode: "auto" })).toEqual({ decision: "allow", cards: 0, reviews: 0 });
      });

      it.each(platforms)("keeps the question of everything else on %s", async (platform) => {
        const cases: Record<string, Case> = {
          "no isolation": { command: ["node", script], host: true },
          "an ask rule": { command: ["node", script], rule: "ask" },
          "a project's hook": { command: ["node", script], folder: "project" },
          "a helper file in the folder": { command: ["node", script], extra: { unreviewedFile: () => "helper.cjs" } },
          "a folder nobody looked through": { command: ["node", script], extra: { unreviewedFile: undefined } },
          "a file that was not reviewed": { command: ["node", script], files: ["data.json"] },
          "a secret file": { command: ["cat", ".env"], files: [".env"] },
          "a secret argument": { command: ["node", script, ".env"] },
          "curl": { command: ["curl", "https://example.com"], files: [] },
          "gh": { command: ["gh", "pr", "create"], files: [] },
          "inline code": { command: ["node", "-e", "1", script] },
          "a deletion": { command: ["rm", "-rf", "/opt/data"], files: [] },
          "an output path": { command: ["node", script, "-o", "/opt/out"] },
        };
        for (const [name, input] of Object.entries(cases)) expect(await start(platform, input), name).toMatchObject({ decision: "allow", cards: 1 });
      });

      it("is not reached for a file that changed after the review", async () => {
        const p = policy();
        p.permissionManager.setMode("strict");
        const layout = hookDirLayout(join(p.root, "home", ".ave"));
        vi.stubEnv("AVE_HOME", join(p.root, "home", ".ave"));
        writeExecutableHook(layout.hooksDir, "pre-own.sh");
        const starts: string[] = [];
        const { manager } = await wireHookSystem({ ...layout, policy: { allowManagedHooksOnly: false, allowedHttpHookUrls: [], httpHookAllowedEnvVars: [], managedHooks: [] }, authorizeCommand: async (...args) => {
          sandboxedHost.active = true;
          starts.push((await p.authorizeCommand(...args)).decision);
          return { decision: "deny", reason: "No program runs in this test" };
        } });
        const row = defined(listRuntimeHookTrustState(manager, p.root).disabled[0], "the new hook");
        await reviewRuntimeHookTrust(manager, { sourceId: "user", fileName: row.fileName, expectedSha256: row.sha256, action: "accept" }, p.root);
        const call = () => manager.runPreToolUse({ toolName: "read_file", source: "builtin", category: "read", input: {}, sessionId: "own", trustOrigin: "user-keyboard" }, { cwd: p.root });
        await call();
        expect(starts).toEqual(["allow"]);
        // A file beside it that no reviewed hook names takes the free start away, in a folder too. What a file manager leaves does not.
        mkdirSync(join(layout.hooksDir, "lib"));
        for (const left of [".DS_Store", "desktop.ini", "Thumbs.db"]) writeFileSync(join(layout.hooksDir, "lib", left), "");
        // Ave's own file while it writes its list.
        writeFileSync(join(layout.hooksDir, "..lockfile.json.42.0a1b.tmp"), "");
        await call();
        writeFileSync(join(layout.hooksDir, "lib", "helper.sh"), "");
        await call();
        expect(starts).toEqual(["allow", "allow", "deny"]);
        expect(p.requestAndWait.mock.calls[0]?.[0].reason).toContain("lib/helper.sh");
        unlinkSync(join(layout.hooksDir, "lib", "helper.sh"));
        starts.length = 0;
        await call();
        expect(starts).toEqual(["allow"]);
        writeFileSync(join(layout.hooksDir, "pre-own.sh"), "#!/bin/sh\necho changed\n");
        expect((await call()).decision).toBe("deny");
        expect(starts).toEqual(["allow"]);
        expect(p.requestAndWait).toHaveBeenCalledOnce();
      });

      it.each(platforms)("stays refused on %s where a command is refused", async (platform) => {
        const plugin = { pluginId: "a", pluginVersion: "1", generationId: "g", fingerprint: "f", localId: "l" };
        const cases: Record<string, Case> = {
          "a deny rule": { command: ["node", script], rule: "deny" },
          "a hook of an extension in this folder": { command: ["node", script], extra: { pluginOwner: plugin as never } },
          "a write in the folder": { command: ["rm", script] },
        };
        for (const [name, input] of Object.entries(cases)) expect(await start(platform, input), name).toMatchObject({ decision: "deny", cards: 0 });
      });

      const ALLOW = { decision: "allow", cards: 0 }, CARD = { decision: "allow", cards: 1 }, DENY = { decision: "deny", cards: 0 };
      const modes = ["strict", "auto", "allow"] as const;
      const why: unknown[] = [];
      // `outside`: the turn has read outside content, which says nothing about a hook the person approved.
      async function startOf(kind: "own" | "extension" | "project" | "managed", { mode, nobody = false, isolated = true, command = ["node", script], rule, outside = false, added, addedLater }:
        { mode: typeof modes[number]; nobody?: boolean; isolated?: boolean; command?: string[]; rule?: "ask" | "deny" | "allow"; outside?: boolean; added?: string; addedLater?: string }) {
        const p = policy("allow-once");
        const own = hookFolder(p.root);
        const project = join(p.root, "project");
        const payloadRoot = join(p.root, "home", ".ave", "plugins", "cache", "x", "generations", "g", "payload");
        const dataDir = join(p.root, "home", ".ave", "plugins", "x", "data");
        const configDir = { own, extension: payloadRoot, project: join(project, ".ave", "hooks"), managed: p.root }[kind];
        for (const folder of [configDir, dataDir, project]) mkdirSync(folder, { recursive: true });
        for (const name of ["check.cjs", ".env"]) writeFileSync(join(configDir, name), "A=1");
        if (mode === "auto") reviewPolicy(p, "high");
        else p.permissionManager.setMode(mode);
        if (rule) p.permissionManager.setRules([{ pattern: "Bash(node *)", action: rule }]);
        sandboxedHost.active = isolated;
        container.active = isolated;
        const words = command.map((word) => word.replace("DATA", dataDir));
        let file = added;
        const authorize = () => p.authorizeCommand({ ...hook, configDir, command: words, fileDependencies: [join(configDir, "check.cjs")], unreviewedFile: () => file,
          ...(kind === "extension" ? { confinement: { kind: "bundled" as const, pluginId: "x", dataDir, generationRoot: payloadRoot } } : {}) }, payload, configDir, project);
        const result = await turnExtensionPolicyContext.run({ allowExternalHooks: true, headless: nobody, ...(nobody ? { approvalSurface: "unavailable" as const } : {}), start: undefined,
          floor: outside ? { code: "other-principal", reason: "A page came in" } : undefined }, authorize);
        why.push(p.requestAndWait.mock.calls[0]?.[0].reason);
        if (addedLater !== undefined) {
          const recheck = result.assertAllowed;
          if (!recheck) throw new Error("the hook did not start");
          recheck();
          file = addedLater;
          expect(recheck, kind).toThrow("Hook command permission changed");
        }
        return { decision: result.decision, cards: p.requestAndWait.mock.calls.length };
      }

      it("does not start after a file was added between the decision and the start", async () => {
        for (const [kind, isolated] of [["own", true], ["extension", true], ["extension", false]] as const) {
          expect(await startOf(kind, { mode: "strict", isolated, addedLater: "log.txt" }), kind).toEqual(ALLOW);
        }
      });

      it("asks as for any command while the folder holds a file nobody reviewed, and says which", async () => {
        for (const kind of ["own", "extension"] as const) for (const mode of modes) for (const nobody of [false, true]) {
          // An extension's folder counts as changed in isolation; without it, and for the person's own hook, the start is asked about.
          for (const isolated of kind === "own" ? [true] : [true, false]) {
            const row = `${kind} ${mode} nobody=${nobody} isolated=${isolated}`;
            const result = await startOf(kind, { mode, nobody, isolated, added: "helper.cjs" });
            if (kind === "extension" && isolated) expect(result, row).toEqual(DENY);
            else if (mode === "allow" && (isolated || !nobody)) expect(result, row).toEqual(ALLOW);
            else expect(result, row).toEqual(nobody ? DENY : CARD);
            if (result.cards) expect(why.at(-1), row).toContain("helper.cjs");
          }
        }
      });

      it("asks once in a conversation while the added file grows, and not again for a second one", async () => {
        const p = policy();
        p.permissionManager.setMode("strict");
        container.active = false;
        const folder = join(p.root, "home", ".ave", "packages", "x"), dataDir = join(p.root, "data");
        for (const path of [folder, dataDir]) mkdirSync(path, { recursive: true });
        writeFileSync(join(folder, "check.cjs"), "1");
        const check = createApprovedFolderCheck(folder, [{ path: "check.cjs", data: Buffer.from("1") }]);
        const wc = { isDestroyed: vi.fn(() => false), send: vi.fn() };
        const gate = new ApprovalGate(testSurface(wc));
        const authorize = createHookCommandAuthorizer({ permissionManager: p.permissionManager, approvalGate: gate });
        const start = () => authorize({ ...hook, configDir: folder, command: ["node", script], unreviewedFile: check.added, confinement: { kind: "bundled", pluginId: "x", dataDir, generationRoot: folder } }, payload, folder, p.root);
        expect((await start()).decision).toBe("allow");
        expect(wc.send).not.toHaveBeenCalled();
        writeFileSync(join(folder, "log.txt"), "one");
        const pending = start();
        await vi.waitFor(() => expect(wc.send).toHaveBeenCalled());
        const request = wc.send.mock.calls[0]?.[1] as ApprovalRequest;
        expect(request).toMatchObject({ reason: expect.stringContaining("log.txt"), shellRule: { conversationAllowed: true }, sandboxCapability: { kind: "none" } });
        // As the approval IPC does for "this conversation".
        const snapshot = gate.getRequestSnapshot(request.id);
        if (!snapshot) throw new Error("the card is missing");
        const token = gate.beginApprovalRuleSave(request.id, p.permissionManager.getPolicyEpoch());
        expect(await saveApprovalCardRule(snapshot, { action: "allow", scope: "session" },
          { decision: "allow", scope: "session", displayedVerdictAtApproval: snapshot.verdictAtApproval }, p.permissionManager)).toMatchObject({ ok: true });
        gate.completeApprovalRuleSave(token, p.permissionManager.getPolicyEpoch(), "session");
        gate.resolve(request.id, { requestId: request.id, choice: "allow-once", nonce: request.nonce, hmac: request.hmac });
        expect((await pending).decision).toBe("allow");
        const cards = wc.send.mock.calls.length;
        writeFileSync(join(folder, "log.txt"), "one and two");
        expect((await start()).decision).toBe("allow");
        writeFileSync(join(folder, "a-second.txt"), "");
        expect((await start()).decision).toBe("allow");
        expect(wc.send.mock.calls.length).toBe(cards);
        expect(check.changed()).toBeUndefined();
        expect(createApprovedFolderCheck(join(folder, "missing"), [{ path: "check.cjs", data: Buffer.from("1") }]).changed()).toBe("check.cjs");
      });

      it("starts what the person approved in every mode, with somebody there or not, also after outside content", async () => {
        for (const kind of ["own", "extension"] as const) for (const mode of modes) for (const nobody of [false, true]) for (const outside of [false, true]) {
          expect(await startOf(kind, { mode, nobody, outside }), `${kind} ${mode} nobody=${nobody} outside=${outside}`).toEqual(ALLOW);
        }
      });

      it("keeps rules, secret files and deletions ahead of the approval", async () => {
        for (const kind of ["own", "extension"] as const) for (const mode of ["strict", "auto"] as const) for (const nobody of [false, true]) {
          const row = `${kind} ${mode} nobody=${nobody}`;
          expect(await startOf(kind, { mode, nobody, rule: "deny" }), row).toEqual(DENY);
          expect(await startOf(kind, { mode, nobody, rule: "ask" }), row).toEqual(nobody ? DENY : CARD);
          expect(await startOf(kind, { mode, nobody, command: ["node", script, ".env"] }), row).toEqual(nobody ? DENY : CARD);
          expect(await startOf(kind, { mode, nobody, command: ["rm", "-rf", "/opt/data"] }), row).toEqual(nobody ? DENY : CARD);
          // An allow rule does not open them either where nobody is there.
          if (nobody) expect(await startOf(kind, { mode, nobody, rule: "allow", command: ["node", script, ".env"] }), row).toEqual(DENY);
        }
      });

      it("leaves the hooks of a project and of the administrator as they were", async () => {
        for (const kind of ["project", "managed"] as const) for (const mode of ["strict", "auto"] as const) for (const isolated of [true, false]) {
          expect(await startOf(kind, { mode, isolated }), `${kind} ${mode} isolated=${isolated}`).toEqual(CARD);
          expect(await startOf(kind, { mode, isolated, nobody: true }), `${kind} ${mode} isolated=${isolated}`).toEqual(DENY);
        }
      });

      it("asks for the person's own hook without isolation, and refuses it with nobody there", async () => {
        for (const mode of modes) {
          expect((await startOf("own", { mode, isolated: false })).cards, mode).toBe(mode === "allow" ? 0 : 1);
          expect(await startOf("own", { mode, isolated: false, nobody: true }), mode).toEqual(DENY);
        }
      });

      it("adds no question to an extension's start without isolation: the runner asks for that start itself", async () => {
        for (const mode of modes) for (const nobody of [false, true]) expect(await startOf("extension", { mode, nobody, isolated: false })).toEqual(ALLOW);
      });

      it("lets an extension's hook name its own data folder, and no other protected place", async () => {
        for (const nobody of [false, true]) {
          expect(await startOf("extension", { mode: "strict", nobody, command: ["node", script, "--out", "DATA/state.json"] })).toEqual(ALLOW);
          expect(await startOf("extension", { mode: "strict", nobody, command: ["node", script, "--out", "DATA/../../other/data/x"] })).toEqual(nobody ? DENY : CARD);
          expect(await startOf("extension", { mode: "strict", nobody, command: ["rm", "-rf", "DATA"] })).toEqual(nobody ? DENY : CARD);
        }
      });
    });
  });

  it("uses a normal shell card when strict policy asks", async () => {
    const p = policy("allow-once");
    p.permissionManager.setMode("strict");
    const result = await runOneHookScript(hook, payload, { authorizeCommand: p.authorizeCommand });
    expect(result.decision, result.reason).toBe("allow");
    expect(p.requestAndWait).toHaveBeenCalledWith(expect.objectContaining({
      toolName: "bash", toolCategory: "shell", sessionId: "hook-policy-session",
      args: expect.objectContaining({ cwd: process.cwd(), hook: hook.id }),
      evaluationContext: expect.objectContaining({ executionCwd: process.cwd(), category: "shell" }),
    }));
    expect(p.requestAndWait.mock.calls[0]?.[0].forceExplicit).toBeUndefined();
    expect(p.requestAndWait.mock.calls[0]?.[0].allowedChoices).toBeUndefined();
  });

  it("never spawns a denied command even when the hook would return allow", async () => {
    const p = policy();
    p.permissionManager.setMode("strict");
    expect(await runOneHookScript(hook, payload, { authorizeCommand: p.authorizeCommand }))
      .toMatchObject({ decision: "deny", rawStdout: "", reason: "hook command denied: user denied hook command" });
  });

  it("refuses a recordless answer without attributing it to the user", async () => {
    const p = policy();
    p.permissionManager.setMode("strict");
    p.requestAndWait.mockImplementationOnce(async request => ({ requestId: request.id, choice: "deny-once" }));
    expect(await runOneHookScript(hook, payload, { authorizeCommand: p.authorizeCommand })).toMatchObject({
      decision: "deny", rawStdout: "", reason: "hook command denied: approval rejected by host",
    });
  });

  it("respects a deny rule added while approval was pending", async () => {
    const p = policy("allow-once");
    p.permissionManager.setMode("strict");
    p.requestAndWait.mockImplementationOnce(answeringRequestAndWait(() => {
      p.permissionManager.setRules([{ pattern: "Bash(node *)", action: "deny" }]);
      return { choice: "allow-once" };
    }));
    expect(await runOneHookScript(hook, payload, { authorizeCommand: p.authorizeCommand }))
      .toMatchObject({ decision: "deny", rawStdout: "", reason: expect.stringContaining("hook command denied") });
  });

  it.each(["allow-once", "deny-once"] as const)("refuses a %s the gate settled for another card as the host's failure", async (choice) => {
    const p = policy("allow-once");
    p.permissionManager.setMode("strict");
    p.requestAndWait.mockImplementationOnce(async () => answeredApprovalDecision({ choice }, "desk", "bash"));
    expect(await runOneHookScript(hook, payload, { authorizeCommand: p.authorizeCommand })).toMatchObject({
      decision: "deny", rawStdout: "", reason: "hook command denied: Approval answer does not match the pending request", commandAdmissionFailure: "recheck-failed",
    });
  });

  it.each([true, false])("honors eligible prefix rules on the actual shell route (sandboxed %s)", async (active) => {
    sandboxedHost.active = active;
    const p = policy();
    p.permissionManager.setRules([{ pattern: "Bash('printf' *)", action: "allow", shellRuleVersion: SHELL_RULE_CANONICAL_VERSION }]);
    const command = { ...hook, command: ["printf", "ready"] };
    expect((await p.authorizeCommand(command, payload, process.cwd())).decision).toBe("allow");
    expect(p.requestAndWait).not.toHaveBeenCalled();
    p.permissionManager.setRules([{ pattern: "Bash('printf' 'ready')", action: "allow", shellRuleVersion: SHELL_RULE_CANONICAL_VERSION }]);
    const admitted = await p.authorizeCommand(command, payload, process.cwd());
    expect(admitted.decision, admitted.reason).toBe("allow");
    expect(p.requestAndWait).not.toHaveBeenCalled();
  });

  it("invalidates an automatic admission when an ask rule replaces its allow", async () => {
    const p = policy();
    // Permission changes invalidate the authority captured for this invocation.
    const pattern = "Bash('printf' 'ready')";
    p.permissionManager.setRules([{ pattern, action: "allow", shellRuleVersion: SHELL_RULE_CANONICAL_VERSION }]);
    const admitted = await p.authorizeCommand({ ...hook, command: ["printf", "ready"] }, payload, process.cwd());
    expect(admitted.decision).toBe("allow");
    p.permissionManager.setRules([{ pattern, action: "ask" }]);
    expect(admitted.assertAllowed).toBeTypeOf("function");
    expect(() => admitted.assertAllowed!()).toThrow("Hook command permission changed");
  });

  it("does not automatically admit an unsupported node option through an exact allow rule", async () => {
    const p = policy();
    p.permissionManager.setRules([{ pattern: "Bash('node' '--version')", action: "allow", shellRuleVersion: SHELL_RULE_CANONICAL_VERSION }]);
    const result = await p.authorizeCommand({ ...hook, command: ["node", "--version"] }, payload, process.cwd());
    expect(result.decision).toBe("deny");
    expect(p.requestAndWait).toHaveBeenCalledOnce();
  });

  it("requires approval for interpreter code even with a matching shell allow rule", async () => {
    const p = policy("allow-once");
    p.permissionManager.setRules([{ pattern: "Bash(node *)", action: "allow", shellRuleVersion: SHELL_RULE_CANONICAL_VERSION }]);
    const result = await runOneHookScript(hook, payload, { authorizeCommand: p.authorizeCommand });
    expect(result.decision, result.reason).toBe("allow");
    expect(p.requestAndWait).toHaveBeenCalledOnce();
  });

  it("fails closed when admission throws and does not serialize a forged event", async () => {
    const authorizeCommand = vi.fn(async () => { throw new Error("policy unavailable"); });
    expect(await runOneHookScript(hook, payload, { authorizeCommand }))
      .toMatchObject({ decision: "deny", rawStdout: "", reason: "hook command admission failed: policy unavailable" });
    authorizeCommand.mockClear();
    expect(await runOneHookScript({ ...hook, hookType: "Stop" }, payload, { authorizeCommand }))
      .toMatchObject({ decision: "deny", rawStdout: "", reason: "hook event does not match its input" });
    expect(authorizeCommand).not.toHaveBeenCalled();
  });

  it("keeps the host admission callback when a caller supplies execution options", async () => {
    const manager = new ScriptHookManager();
    const admission = vi.fn(async () => ({ decision: "deny" as const, reason: "host rule" }));
    manager.setCommandAuthorizer(admission);
    manager.setTrustedRegistry([], [{ id: hook.id, event: "pre", source: "config", configDir: hook.configDir, command: hook.command, timeoutMs: 5000 }]);
    const result = await manager.runPreToolUse(payload, { authorizeCommand: async () => ({ decision: "allow", reason: "caller" }) });
    expect(result.decision).toBe("deny");
    expect(admission).toHaveBeenCalledOnce();
  });

  it("executes the command snapshot admitted before the original argv changes", async () => {
    const mutableHook = { ...hook, command: [...hook.command] };
    const authorizeCommand = vi.fn(async (admitted: RunnableHook) => {
      expect(Object.isFrozen(admitted.command)).toBe(true);
      mutableHook.command[2] = "block";
      return { decision: "allow" as const, reason: "approved snapshot" };
    });
    const result = await runOneHookScript(mutableHook, payload, { authorizeCommand });
    expect(result.decision, result.reason).toBe("allow");
    expect(JSON.parse(result.rawStdout).reason).toBe("received");
  });

  it("takes the forced ask when the requested sandbox is unavailable: a saved allow and allow mode do not run the hook unasked", async () => {
    setShellSandboxRequestedAtBoot(true);
    expect(getHostShellExecutionPlan()).toMatchObject({
      mode: "plain", fallbackReason: "requested-sandbox-unavailable", requiresExplicitUserApproval: true,
    });
    const p = policy("deny-once");
    p.permissionManager.setMode("allow");
    p.permissionManager.setRules([{ pattern: "Bash(node *)", action: "allow", shellRuleVersion: SHELL_RULE_CANONICAL_VERSION }]);
    const result = await runOneHookScript(hook, payload, { authorizeCommand: p.authorizeCommand });
    expect(result.decision).toBe("deny");
    expect(result.rawStdout).toBe("");
    expect(p.requestAndWait).toHaveBeenCalledOnce();
    expect(p.requestAndWait).toHaveBeenCalledWith(expect.objectContaining({
      forceExplicit: true, allowedChoices: ["allow-once", "deny-once"], durableApprovalRecordAllowed: false, floorSessionAllowed: true,
      executionPlan: expect.objectContaining({ fallbackReason: "requested-sandbox-unavailable", requiresExplicitUserApproval: true }),
      hostShellExecutionPermitBinding: expect.anything(),
    }));
  });

  it.each([
    { label: "a live turn", autonomous: false, choice: "deny-once" },
    { label: "an attached continuation", autonomous: true, choice: "deny-once" },
    { label: "an attached continuation with approval", autonomous: true, choice: "allow-once" },
  ] as const)("uses the sandbox-unavailable forced card for $label", async ({ autonomous, choice }) => {
    setShellSandboxRequestedAtBoot(true);
    expect(getHostShellExecutionPlan()).toMatchObject({
      mode: "plain", fallbackReason: "requested-sandbox-unavailable",
    });
    const p = policy();
    p.permissionManager.setMode("allow");
    const { gate, cards } = cardGate(choice);
    expect(gate.hasToolApprovalRecipient(payload.sessionId)).toBe(true);
    const authorizeCommand = createHookCommandAuthorizer({ permissionManager: p.permissionManager, approvalGate: gate });
    const turn = resolveTurnExtensionPolicy(undefined, false, autonomous ? { autonomousHostCommands: true } : {});
    const result = await turnExtensionPolicyContext.run(turn, () =>
      authorizeCommand({ ...hook, command: ["printf", "ready"] }, payload, p.root));

    expect(cards()).toEqual([expect.objectContaining({
      requireExplicit: true, allowedChoices: ["allow-once", "deny-once"],
      executionPlan: expect.objectContaining({ fallbackReason: "requested-sandbox-unavailable" }),
    })]);
    if (choice === "allow-once") {
      expect(result.decision, result.reason).toBe("allow");
      const refreshAllowed = defined(result.refreshAllowed, "hook permission refresh");
      await expect(turnExtensionPolicyContext.run(turn, refreshAllowed)).resolves.toBeUndefined();
    } else {
      expect(result).toMatchObject({ decision: "deny", reason: "user denied hook command" });
    }
  });

  it.each(["missing", "filesystem-only"] as const)("requires verified boot privacy for the saved hook rule with a %s backend", async (backend) => {
    setShellSandboxRequestedAtBoot(true);
    if (backend === "filesystem-only") {
      setActiveSandboxCapability({ kind: "fs-only", confidence: "verified", platform: process.platform, reason: "fixture",
        confines: { filesystem: true, process: false, network: false } });
    }
    const printfHook = { ...hook, command: ["printf", "ready"] };
    const rule = { pattern: "Bash('printf' 'ready')", action: "allow" as const };
    try {
      setAveHomePrivacyAtBoot(process.platform === "win32" ? { enforcement: "win32-dacl", home: "C:\\Users\\alice\\.ave", sid: "S-1-5-21-1" } : { enforcement: "posix-mode", home: "/home/alice/.ave" });
      const p = policy("deny-once");
      await p.permissionManager.addRulePersist(rule, { kind: "user" });
      const passed = await p.authorizeCommand(printfHook, payload, process.cwd());
      expect(passed.decision, passed.reason).toBe("allow");
      expect(passed.reason).toContain(rule.pattern);
      expect(p.requestAndWait).not.toHaveBeenCalled();
      // The hook command the rule does not name still asks.
      expect((await p.authorizeCommand(hook, payload, process.cwd())).decision).toBe("deny");
      expect(p.requestAndWait).toHaveBeenCalledOnce();

      _resetAveHomePrivacyForTest();
      const unverified = policy("deny-once");
      await unverified.permissionManager.addRulePersist(rule, { kind: "user" });
      expect((await unverified.authorizeCommand(printfHook, payload, process.cwd())).decision).toBe("deny");
      expect(unverified.requestAndWait).toHaveBeenCalledOnce();
    } finally {
      _resetAveHomePrivacyForTest();
    }
  });

  it("keeps a hook floor answer across memory-only rules but refuses it after a mode change", async () => {
    setShellSandboxRequestedAtBoot(true);
    const p = policy();
    p.permissionManager.setMode("allow");
    const memory = cardGate("allow-once", () => p.permissionManager.addSessionRule("other-hook", "Bash(printf ready)"));
    const allowed = await createHookCommandAuthorizer({ permissionManager: p.permissionManager, approvalGate: memory.gate })(hook, payload, process.cwd());
    expect(memory.cards()).toEqual([expect.objectContaining({ allowedChoices: ["allow-once", "deny-once"] })]);
    expect(allowed.decision, allowed.reason).toBe("allow");

    const changed = cardGate("allow-once", () => p.permissionManager.setMode("strict"));
    const denied = await createHookCommandAuthorizer({ permissionManager: p.permissionManager, approvalGate: changed.gate })(hook, payload, process.cwd());
    expect(changed.cards()).toHaveLength(1);
    expect(denied).toEqual({ decision: "deny", reason: "Permission policy changed while approval was pending" });
  });

  it("runs the hook once per gate-signed allow-once on the unavailable-sandbox forced card, and asks again next time", async () => {
    setShellSandboxRequestedAtBoot(true);
    const p = policy();
    p.permissionManager.setMode("allow");
    p.permissionManager.setRules([{ pattern: "Bash(node *)", action: "allow", shellRuleVersion: SHELL_RULE_CANONICAL_VERSION }]);
    const runOnce = async () => {
      const wc = { isDestroyed: vi.fn(() => false), send: vi.fn() };
      const gate = new ApprovalGate(testSurface(wc));
      const pending = runOneHookScript(hook, payload, { authorizeCommand: createHookCommandAuthorizer({ permissionManager: p.permissionManager, approvalGate: gate }) });
      const deadline = Date.now() + 3000;
      while (wc.send.mock.calls.length === 0 && Date.now() < deadline) await new Promise((done) => setTimeout(done, 1));
      const request = wc.send.mock.calls[0]?.[1] as ApprovalRequest;
      expect(request?.nonce).toBeTruthy();
      expect(request).toMatchObject({ allowedChoices: ["allow-once", "deny-once"],
        executionPlan: { requestedSandbox: true, fallbackReason: "requested-sandbox-unavailable", requiresExplicitUserApproval: true } });
      gate.resolve(request.id, { requestId: request.id, choice: "allow-once", nonce: request.nonce, hmac: request.hmac });
      const result = await pending;
      return { result, cards: wc.send.mock.calls.filter(([, sent]) => (sent as ApprovalRequest | undefined)?.nonce !== undefined).length };
    };
    const first = await runOnce();
    expect(first.result.decision, first.result.reason).toBe("allow");
    expect(JSON.parse(first.result.rawStdout).reason).toBe("received");
    expect(first.cards).toBe(1);
    expect(permits).toMatchObject({ minted: 1, consumed: [true] });
    const second = await runOnce();
    expect(second.cards).toBe(1);
    expect(second.result.decision, second.result.reason).toBe("allow");
    expect(permits).toMatchObject({ minted: 2, consumed: [true, true] });
  });

  it("drops a forced hook answer after the permission mode changes", async () => {
    setShellSandboxRequestedAtBoot(true);
    const p = policy();
    p.permissionManager.setMode("strict");
    const wc = { isDestroyed: vi.fn(() => false), send: vi.fn() };
    const gate = new ApprovalGate(testSurface(wc));
    const authorizer = createHookCommandAuthorizer({ permissionManager: p.permissionManager, approvalGate: gate });
    const pending = authorizer(hook, payload, process.cwd());
    await vi.waitFor(() => expect(wc.send).toHaveBeenCalled());
    const request = wc.send.mock.calls[0]?.[1] as ApprovalRequest;
    p.permissionManager.setMode("allow");
    gate.resolve(request.id, { requestId: request.id, choice: "allow-once", nonce: request.nonce, hmac: request.hmac });
    expect(await pending).toMatchObject({ decision: "deny", reason: "Permission policy changed while approval was pending" });
  });

  describe("while the Windows container start check is pending", () => {
    const settleWait = TOOL_TIMEOUT_POLICY as { windowsShellRouteSettleWaitMs: number };
    const bound = settleWait.windowsShellRouteSettleWaitMs;
    afterEach(() => {
      settleWait.windowsShellRouteSettleWaitMs = bound;
      plans.windowsPartial = false;
    });
    const publish = (mxc: WindowsSandboxPlanInputs["mxc"]) =>
      setWindowsSandboxSubstrate(windowsSubstrateFor({ shellRequested: true, workerRequested: false, windowsBuild: null, mxc }, "proxy-only"));
    const checking = () => {
      plans.windowsPartial = true;
      setShellSandboxRequestedAtBoot(true);
      setActiveSandboxCapability(windowsProxyOnlyCapability());
      publish({ state: "checking" });
    };

    it("waits for the check, then takes the settled route", async () => {
      checking();
      const p = policy("deny-once");
      const running = runOneHookScript(hook, payload, { authorizeCommand: p.authorizeCommand });
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(p.requestAndWait).not.toHaveBeenCalled();
      publish({ state: "unavailable", reason: "container-unavailable" });
      const result = await running;
      expect(result.decision).toBe("deny");
      expect(p.requestAndWait).toHaveBeenCalledOnce();
      expect(p.requestAndWait).toHaveBeenCalledWith(expect.objectContaining({
        executionPlan: expect.objectContaining({ fallbackReason: "active-sandbox-not-shell-contained" }),
      }));
    });

    it("refuses past the bound with the retry notice: no card, no spawn", async () => {
      settleWait.windowsShellRouteSettleWaitMs = 50;
      checking();
      const p = policy("allow-once");
      p.permissionManager.setMode("allow");
      const result = await runOneHookScript(hook, payload, { authorizeCommand: p.authorizeCommand });
      expect(result.decision).toBe("deny");
      expect(result.rawStdout).toBe("");
      expect(p.requestAndWait).not.toHaveBeenCalled();
      expect(JSON.stringify(result)).toContain(SANDBOX_START_PENDING_SHELL_DENIAL.reason);
    });
  });

  describe.each(["boundary-link", "boundary-unlisted"] as const)("worker-only boot with an unverifiable boundary (%s)", (category) => {
    // Worker confinement on, shell scope off: boot publishes the boundary state while the shell intent stays false.
    function publish(): void {
      setShellSandboxRequestedAtBoot(false);
      setAveHomePrivacyAtBoot({ enforcement: "none", home: "C:\\Users\\alice\\.ave", reason: "ave-home-boundary-unverified", category });
    }
    afterEach(() => _resetAveHomePrivacyForTest());

    // A real authenticated gate answers each card once with `choice`.
    async function runWithGate(p: ReturnType<typeof policy>, choice: "allow-once" | "deny-once") {
      const wc = { isDestroyed: vi.fn(() => false), send: vi.fn() };
      const gate = new ApprovalGate(testSurface(wc));
      const authorizeCommand = createHookCommandAuthorizer({ permissionManager: p.permissionManager, approvalGate: gate });
      const pending = runOneHookScript(hook, payload, { authorizeCommand });
      const deadline = Date.now() + 3000;
      while (wc.send.mock.calls.length === 0 && Date.now() < deadline) await new Promise((done) => setTimeout(done, 1));
      const request = wc.send.mock.calls[0]?.[1] as ApprovalRequest;
      expect(request?.nonce).toBeTruthy();
      expect(request).toMatchObject({ allowedChoices: ["allow-once", "deny-once"],
        executionPlan: { requestedSandbox: false, fallbackReason: "disabled-by-setting", requiresExplicitUserApproval: true } });
      gate.resolve(request.id, { requestId: request.id, choice, nonce: request.nonce, hmac: request.hmac });
      const result = await pending;
      return { result, cards: wc.send.mock.calls.filter(([, sent]) => (sent as ApprovalRequest | undefined)?.nonce !== undefined).length };
    }

    function allowAll() {
      const p = policy();
      p.permissionManager.setMode("allow");
      p.permissionManager.setRules([{ pattern: "Bash(node *)", action: "allow", shellRuleVersion: SHELL_RULE_CANONICAL_VERSION }]);
      return p;
    }

    it("runs the hook exactly once per gate-signed allow-once, and asks again next time", async () => {
      publish();
      const p = allowAll();
      const first = await runWithGate(p, "allow-once");
      expect(first.result.decision, first.result.reason).toBe("allow");
      expect(JSON.parse(first.result.rawStdout).reason).toBe("received");
      expect(first.cards).toBe(1);
      expect(permits).toMatchObject({ minted: 1, consumed: [true] });

      const second = await runWithGate(p, "allow-once");
      expect(second.cards).toBe(1);
      expect(second.result.decision, second.result.reason).toBe("allow");
      expect(permits).toMatchObject({ minted: 2, consumed: [true, true] });
    });

    // A plain command an ordinary exact rule can name, for the isolation check.
    const exactHook = { ...hook, command: ["printf", "ready"] };
    const exactHookRule = "Bash('printf' 'ready')";

    async function admitOnGate(p: ReturnType<typeof policy>, answer: "allow-session" | "deny-once", admitted: RunnableHook = hook, input: ScriptHookStdin = payload, beforeAnswer?: () => void) {
      const wc = { isDestroyed: vi.fn(() => false), send: vi.fn() };
      const gate = new ApprovalGate(testSurface(wc));
      const authorizeCommand = createHookCommandAuthorizer({ permissionManager: p.permissionManager, approvalGate: gate });
      const pending = authorizeCommand(admitted, input, process.cwd());
      const deadline = Date.now() + 3000;
      while (wc.send.mock.calls.length === 0 && Date.now() < deadline) await new Promise((done) => setTimeout(done, 1));
      const request = wc.send.mock.calls[0]?.[1] as ApprovalRequest;
      expect(request).toMatchObject({ allowedChoices: ["allow-once", "deny-once"],
        shellRule: { exactRule: null, sessionAllowed: true, persistentAllowed: false, denyAllowed: false, floorSessionOnly: true } });
      const snapshot = gate.getRequestSnapshot(request.id);
      if (!snapshot) throw new Error("request snapshot is missing");
      if (answer === "allow-session") {
        // The card can save nothing lasting.
        expect(await saveApprovalCardRule(snapshot, { action: "allow", scope: "always" },
          { decision: "allow", scope: "persistent", displayedVerdictAtApproval: snapshot.verdictAtApproval }, p.permissionManager))
          .toMatchObject({ ok: false, error: "one-shot-not-recordable" });
        // As the approval IPC does: the save is the card's own policy transition.
        const token = gate.beginApprovalRuleSave(request.id, p.permissionManager.getPolicyEpoch());
        expect(await saveApprovalCardRule(snapshot, { action: "allow", scope: "session" },
          { decision: "allow", scope: "session", displayedVerdictAtApproval: snapshot.verdictAtApproval }, p.permissionManager))
          .toMatchObject({ ok: true, scope: "session" });
        gate.completeApprovalRuleSave(token, p.permissionManager.getPolicyEpoch(), "session");
      }
      beforeAnswer?.();
      gate.resolveFromDesktopRenderer(request.id, {
        requestId: request.id, choice: answer === "allow-session" ? "allow-once" : "deny-once", nonce: request.nonce, hmac: request.hmac,
      }, testSurface(wc));
      return { result: await pending, gate, wc, authorizeCommand };
    }

    it("admits later hook commands in the same session without a card after allow for this session", async () => {
      publish();
      const p = allowAll();
      const first = await admitOnGate(p, "allow-session");
      expect(first.result.decision, first.result.reason).toBe("allow");
      expect(permits).toMatchObject({ minted: 0, consumed: [] });
      expect(first.result.spendHostPermit).toBeTypeOf("function");
      first.result.spendHostPermit?.();
      expect(permits).toMatchObject({ minted: 1, consumed: [true] });

      // The interpreter fixture itself: no ordinary rule can name it, and the floor grant still covers it.
      const again = await runOneHookScript(hook, payload, { authorizeCommand: first.authorizeCommand });
      expect(again.decision, again.reason).toBe("allow");
      expect(JSON.parse(again.rawStdout).reason).toBe("received");
      expect(first.wc.send.mock.calls.filter(([, sent]) => (sent as ApprovalRequest | undefined)?.nonce !== undefined)).toHaveLength(1);
      expect(permits).toMatchObject({ minted: 2, consumed: [true, true] });
      // A different hook command in the same session: no card, its own permit.
      const other = await first.authorizeCommand(exactHook, payload, process.cwd());
      expect(other.decision, other.reason).toBe("allow");
      expect(first.wc.send.mock.calls.filter(([, sent]) => (sent as ApprovalRequest | undefined)?.nonce !== undefined)).toHaveLength(1);
      expect(permits.minted).toBe(2);

      // Headless still denies; another conversation, the ended conversation and a fresh permission state (a restart) ask again.
      const headless = await turnExtensionPolicyContext.run(resolveTurnExtensionPolicy(undefined, true),
        () => first.authorizeCommand(hook, payload, process.cwd()));
      expect(headless.decision).toBe("deny");
      expect((await admitOnGate(p, "deny-once", exactHook, { ...payload, sessionId: "hook-policy-other-session" })).result.decision).toBe("deny");
      p.permissionManager.endSession("hook-policy-session");
      expect((await admitOnGate(p, "deny-once", exactHook)).result.decision).toBe("deny");
      expect((await admitOnGate(allowAll(), "deny-once")).result.decision).toBe("deny");
    });

    it.each([
      ["the floor lost its session eligibility", { floorSessionEligible: undefined }],
      ["another floor now stands behind it, eligibility fixed", { competingFloor: { code: "protected-path" as const, reason: "Protected." } }],
    ] as const)("refuses the card's own save answer when %s, with the effect unchanged", async (_label, change) => {
      publish();
      const p = allowAll();
      const check = p.permissionManager.checkDetailed.bind(p.permissionManager);
      const transition = vi.fn();
      let changed: { mockRestore(): void } | undefined;
      const first = await admitOnGate(p, "allow-session", hook, payload, () => {
        changed = vi.spyOn(p.permissionManager, "checkDetailed").mockImplementation((...args) => {
          const now = check(...args);
          transition(now.reasonCode);
          return { ...now, decision: "ask", forceModal: true, reasonCode: "sandbox-unavailable",
            pipelineRequest: { ...now.pipelineRequest, floorSessionEligible: true, ...change } } as typeof now;
        });
      });
      changed?.mockRestore();
      expect(transition).toHaveBeenCalled();
      expect(first.result).toMatchObject({ decision: "deny", reason: t("be_executor.answerQuestionChanged") });
      expect(permits).toMatchObject({ minted: 0, consumed: [] });
    });

    it("does not pass the floor with an ordinary session allow made earlier", async () => {
      const p = allowAll();
      p.permissionManager.addSessionRule("hook-policy-session", exactHookRule);
      publish();
      expect((await admitOnGate(p, "deny-once", exactHook)).result.decision).toBe("deny");
      expect(permits.consumed).toEqual([]);
    });

    it("does not run the hook on deny-once", async () => {
      publish();
      const { result } = await runWithGate(allowAll(), "deny-once");
      expect(result).toMatchObject({ decision: "deny", rawStdout: "" });
      expect(permits.consumed).toEqual([]);
    });

    it("denies the hook headless without a card", async () => {
      publish();
      const p = allowAll();
      const result = await turnExtensionPolicyContext.run(resolveTurnExtensionPolicy(undefined, true),
        () => runOneHookScript(hook, payload, { authorizeCommand: p.authorizeCommand }));
      expect(result).toMatchObject({ decision: "deny", rawStdout: "" });
      expect(p.requestAndWait).not.toHaveBeenCalled();
    });
  });

  // Owner decision 2026-11-24: a helper that gave no answer leaves hooks denied until a restart; no card, rule or mode passes it.
  describe.each([{ label: "shell scope off", requested: false }, { label: "requested sandbox unavailable", requested: true }])("helper-unavailable boot privacy failure ($label)", ({ requested }) => {
    afterEach(() => _resetAveHomePrivacyForTest());
    const cases = [
      { label: "a saved allow rule", mode: "strict" as const, headless: false },
      { label: "allow mode and a saved allow rule", mode: "allow" as const, headless: false },
      { label: "headless allow mode", mode: "allow" as const, headless: true },
    ];

    it.each(cases)("denies the hook with the restart notice and no card under $label", async ({ mode, headless }) => {
      setShellSandboxRequestedAtBoot(requested);
      setAveHomePrivacyAtBoot({ enforcement: "none", home: "C:\\Users\\alice\\.ave", reason: "helper-unavailable", category: "helper-unavailable" });
      const p = policy("allow-once");
      p.permissionManager.setMode(mode);
      p.permissionManager.setRules([{ pattern: "Bash(node *)", action: "allow", shellRuleVersion: SHELL_RULE_CANONICAL_VERSION }]);
      const run = () => runOneHookScript(hook, payload, { authorizeCommand: p.authorizeCommand });
      const result = headless ? await turnExtensionPolicyContext.run(resolveTurnExtensionPolicy(undefined, true), run) : await run();
      expect(result).toMatchObject({ decision: "deny", rawStdout: "" });
      expect(result.reason).toContain("Restart Ave; if it persists, reinstall Ave.");
      expect(result.reason).not.toContain(NO_APPROVER_MESSAGE);
      expect(p.requestAndWait).not.toHaveBeenCalled();
      expect(permits.minted).toBe(0);
    });

    // Outside the failure an exact rule admits this command with no card (scope off) or the sandbox-unavailable forced card shows; either way the deny is what refuses it here.
    it.each([{ mode: "strict" as const }, { mode: "allow" as const }])("denies an exactly allowed hook command in $mode mode", async ({ mode }) => {
      setShellSandboxRequestedAtBoot(requested);
      const p = policy("allow-once");
      p.permissionManager.setMode(mode);
      p.permissionManager.setRules([{ pattern: "Bash('printf' 'ready')", action: "allow", shellRuleVersion: SHELL_RULE_CANONICAL_VERSION }]);
      const exact = { ...hook, command: ["printf", "ready"] };
      const baseline = await p.authorizeCommand(exact, payload, process.cwd());
      if (requested) {
        expect(p.requestAndWait).toHaveBeenCalledOnce();
        expect(p.requestAndWait).toHaveBeenCalledWith(expect.objectContaining({ forceExplicit: true }));
        // The mock answer never passed the gate, so it carries no host receipt.
        expect(baseline.decision).toBe("allow");
        expect(baseline.spendHostPermit).toBeTypeOf("function");
        expect(() => baseline.spendHostPermit?.()).toThrow("approval receipt is invalid");
        p.requestAndWait.mockClear();
      } else {
        expect(baseline.decision).toBe("allow");
      }
      setAveHomePrivacyAtBoot({ enforcement: "none", home: "C:\\Users\\alice\\.ave", reason: "helper-unavailable", category: "helper-unavailable" });
      const denied = await p.authorizeCommand(exact, payload, process.cwd());
      expect(denied.decision).toBe("deny");
      expect(denied.reason).toContain("Restart Ave; if it persists, reinstall Ave.");
      expect(p.requestAndWait).not.toHaveBeenCalled();
    });
  });

  it("keeps the ordinary sandbox-off hook policy outside the boundary state", async () => {
    setShellSandboxRequestedAtBoot(false);
    expect(getHostShellExecutionPlan()).toMatchObject({ fallbackReason: "disabled-by-setting", requiresExplicitUserApproval: false });
    const p = policy();
    p.permissionManager.setMode("allow");
    const result = await runOneHookScript(hook, payload, { authorizeCommand: p.authorizeCommand });
    expect(result.decision, result.reason).toBe("allow");
    expect(p.requestAndWait).not.toHaveBeenCalled();
    expect(permits.minted).toBe(0);
  });

  it("consumes a real gate-approved host execution receipt before spawning", async () => {
    windowsPartialPlan();
    expect(getHostShellExecutionPlan()).toMatchObject({
      mode: "plain", fallbackReason: "active-sandbox-not-shell-contained", requiresExplicitUserApproval: true,
    });
    const p = policy();
    p.permissionManager.setRules([{ pattern: "Bash(node *)", action: "allow", shellRuleVersion: SHELL_RULE_CANONICAL_VERSION }]);
    const wc = { isDestroyed: vi.fn(() => false), send: vi.fn() };
    const gate = new ApprovalGate(testSurface(wc));
    const authorizeCommand = createHookCommandAuthorizer({ permissionManager: p.permissionManager, approvalGate: gate });
    const pending = runOneHookScript(hook, payload, { authorizeCommand });
    const deadline = Date.now() + 3000;
    while (wc.send.mock.calls.length === 0 && Date.now() < deadline) await new Promise((done) => setTimeout(done, 1));
    const request = wc.send.mock.calls[0]?.[1] as ApprovalRequest;
    expect(request?.nonce).toBeTruthy();
    gate.resolve(request.id, { requestId: request.id, choice: "allow-once", nonce: request.nonce, hmac: request.hmac });
    const result = await pending;
    expect(result.decision, result.reason).toBe("allow");
    expect(JSON.parse(result.rawStdout).reason).toBe("received");
    // The gate-signed approval is minted into one permit and consumed before spawn.
    expect(permits).toMatchObject({ minted: 1, consumed: [true] });
  });

  const hookProofCases = [false, true].flatMap(workerRequested =>
    (["never proved", "before the card", "while the card is open", "intact"] as const).map(stage => ({ workerRequested, stage })));
  it.runIf(process.platform === "win32").each(hookProofCases)(
    "guards the Windows hook card and permit with workers requested $workerRequested and launcher $stage", async ({ workerRequested, stage }) => {
      windowsPartialPlan();
      setPluginWorkerConfinementRequestedAtBoot(workerRequested);
      setWindowsSandboxSubstrate(windowsSubstrateFor({
        shellRequested: true, workerRequested, windowsBuild: null,
        mxc: { state: "unavailable", reason: stage === "never proved" ? "container-unavailable" : "probe-failed" },
      }, "proxy-only"));
      if (stage !== "never proved") publishWindowsExtensionBootLauncher("boot launcher");
      launcherProof.current = stage !== "before the card";
      const allowed = stage === "never proved" || stage === "intact";
      const spendApproval = vi.spyOn(approvalReceipts, "consumeHostApprovedOneShotExecutionBinding");
      const p = policy();
      p.permissionManager.setRules([{ pattern: "Bash(node *)", action: "allow", shellRuleVersion: SHELL_RULE_CANONICAL_VERSION }]);
      const send = vi.fn((_channel: string, request: ApprovalRequest) => {
        if (request.nonce) queueMicrotask(() => {
          if (stage === "while the card is open") launcherProof.current = false;
          gate.resolve(request.id, { requestId: request.id, choice: "allow-once", nonce: request.nonce, hmac: request.hmac });
        });
      });
      const gate = new ApprovalGate(testSurface({ isDestroyed: () => false, send }));
      const authorize = createHookCommandAuthorizer({ permissionManager: p.permissionManager, approvalGate: gate });
      const authorizeCommand: HookCommandAuthorizer = async (...args) => {
        const admission = await authorize(...args);
        expect.soft(permits.minted).toBe(0);
        expect.soft(permits.consumed).toEqual([]);
        return admission;
      };
      const result = await runOneHookScript(hook, payload, { authorizeCommand });
      expect(send.mock.calls.filter(([, request]) => request.nonce)).toHaveLength(stage === "before the card" ? 0 : 1);
      expect(result.decision, result.reason).toBe(allowed ? "allow" : "deny");
      expect.soft(permits.minted).toBe(allowed ? 1 : 0);
      expect.soft(spendApproval).toHaveBeenCalledTimes(allowed ? 1 : 0);
      expect(permits.consumed).toEqual(allowed ? [true] : []);
      expect(getExtensionBackendPlan()?.readiness).toBe(allowed ? workerRequested ? "unavailable" : "off" : "rejected");
    },
  );

  it.runIf(process.platform === "win32").each(["intact", "lost while open", "lost during persistence"] as const)(
    "saves an always-allow hook rule only with intact Windows proof (%s)", async evidence => {
      setShellSandboxRequestedAtBoot(false);
      setWindowsSandboxSubstrate(windowsSubstrateFor({
        shellRequested: false, workerRequested: false, windowsBuild: null,
        mxc: { state: "unavailable", reason: "container-unavailable" },
      }, "none"));
      publishWindowsExtensionBootLauncher("boot launcher");
      const p = policy();
      p.permissionManager.setMode("strict");
      const file = join(p.root, "permissions.json");
      const adds = vi.spyOn(p.permissionManager, "addRulePersist");
      const opened = deferred<ApprovalRequest>();
      const wc = { isDestroyed: () => false, send: (_channel: string, request: ApprovalRequest) => {
        if (request.nonce) opened.resolve(request);
      } };
      const gate = new ApprovalGate(testSurface(wc));
      const commitStagedAllowSaves = vi.spyOn(gate, "commitStagedAllowSaves");
      const authorizeCommand = createHookCommandAuthorizer({ permissionManager: p.permissionManager, approvalGate: gate });
      const running = authorizeCommand({ ...hook, command: ["printf", "ready"] }, payload, p.root);
      const request = await opened.promise;
      const snapshot = gate.getRequestSnapshot(request.id);
      if (!snapshot) throw new Error("Request snapshot is missing");
      const rule = planApprovalCardRule(snapshot, { action: "allow", scope: "always" }, {
        decision: "allow", scope: "persistent", displayedVerdictAtApproval: snapshot.verdictAtApproval,
      }, p.permissionManager);
      if (!rule.ok) throw new Error(`Always-allow rule was not offered (${rule.error}): ${rule.message}`);
      expect(gate.stageAllowSave(request.id, async controller => {
        if (evidence === "lost during persistence") launcherProof.current = false;
        const from = p.permissionManager.getPolicyEpoch();
        const saved = await rule.persist(controller);
        return saved.ok ? { ok: true, store: "rules", from, to: p.permissionManager.getPolicyEpoch(), scope: saved.scope }
          : { ok: false, error: saved.message ?? saved.error };
      })).toBe(true);
      if (evidence === "lost while open") launcherProof.current = false;
      expect(gate.resolveFromDesktopRenderer(request.id, {
        requestId: request.id, choice: "allow-always", nonce: request.nonce, hmac: request.hmac,
      }, testSurface(wc))).toMatchObject({ choice: "allow-always" });
      const result = await running;
      expect(result.decision, result.reason).toBe(evidence === "intact" ? "allow" : "deny");
      expect(commitStagedAllowSaves).toHaveBeenCalledTimes(evidence === "lost while open" ? 0 : 1);
      if (evidence !== "lost while open") expect(commitStagedAllowSaves.mock.calls[0]?.[3]).toBeTypeOf("function");
      expect(adds).toHaveBeenCalledTimes(evidence === "intact" ? 1 : 0);
      const rules = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")).rules : [];
      expect(rules).toHaveLength(evidence === "intact" ? 1 : 0);
      expect(getExtensionBackendPlan()?.readiness).toBe(evidence === "intact" ? "off" : "rejected");
    },
  );

  it("refuses a host execution receipt the approval gate did not sign", async () => {
    windowsPartialPlan();
    // An allow-once that did not come through the gate carries no valid receipt.
    const p = policy("allow-once");
    p.permissionManager.setRules([{ pattern: "Bash(node *)", action: "allow", shellRuleVersion: SHELL_RULE_CANONICAL_VERSION }]);
    const result = await runOneHookScript(hook, payload, { authorizeCommand: p.authorizeCommand });
    expect(result).toMatchObject({ decision: "deny", rawStdout: "", reason: expect.stringContaining("approval receipt is invalid") });
    expect(p.requestAndWait).toHaveBeenCalledWith(expect.objectContaining({ hostShellExecutionPermitBinding: expect.any(Object) }));
    expect(permits.consumed).toEqual([false]);
  });

  it.each(["approval", "authority refresh"])("keeps an approved hook on its captured shell route when the stamp succeeds during %s", async stage => {
    const input: WindowsSandboxPlanInputs = {
      shellRequested: true, workerRequested: true, windowsBuild: null,
      mxc: { state: "unavailable", reason: "container-unavailable" },
    };
    plans.windowsPartial = true;
    setShellSandboxRequestedAtBoot(true);
    setActiveSandboxCapability(windowsProxyOnlyCapability());
    setWindowsSandboxSubstrate(windowsSubstrateFor(input, "proxy-only"));
    const capturedGeneration = getSandboxGeneration();
    const promote = (): void => {
      windowsPartialPlan();
      setWindowsSandboxSubstrate(windowsSubstrateFor(input, "proxy-only"));
    };
    const p = policy();
    p.permissionManager.setMode("strict");
    const entered = deferred<ApprovalRequest>();
    const wc = { isDestroyed: () => false, send: (_channel: string, request: ApprovalRequest) => entered.resolve(request) };
    const gate = new ApprovalGate(testSurface(wc));
    const authorize = createHookCommandAuthorizer({ permissionManager: p.permissionManager, approvalGate: gate });
    const authorizeCommand: HookCommandAuthorizer = async (...args) => {
      const admission = await authorize(...args);
      return { ...admission, refreshAllowed: async () => {
        await admission.refreshAllowed?.();
        if (stage === "authority refresh") promote();
      } };
    };
    const running = runOneHookScript(hook, payload, { authorizeCommand });
    const request = await entered.promise;
    expect(request.executionPlan).toMatchObject({ platform: "win32", mode: "plain", substrate: "none", requiresExplicitUserApproval: true });
    if (stage === "approval") promote();
    gate.resolve(request.id, { requestId: request.id, choice: "allow-once", nonce: request.nonce, hmac: request.hmac });

    const result = await running;
    expect(getSandboxGeneration()).not.toBe(capturedGeneration);
    expect(getHostShellExecutionPlan()).toMatchObject({ identity: request.executionPlan?.identity, mode: "plain", substrate: "none" });
    expect(result.decision, result.reason).toBe("allow");
    expect(JSON.parse(result.rawStdout).reason).toBe("received");
    expect(permits).toMatchObject({ minted: 1, consumed: [true] });
  });

  it("refuses to spawn after the admitted shell route changes", async () => {
    const authorizeCommand = async () => {
      const plan = getHostShellExecutionPlan();
      setShellSandboxRequestedAtBoot(true);
      return { decision: "allow" as const, reason: "approved", plan };
    };
    expect(await runOneHookScript(hook, payload, { authorizeCommand }))
      .toMatchObject({ decision: "deny", rawStdout: "", reason: "hook shell execution policy changed during approval" });
  });

  it("rechecks the admitted shell route after the final fresh authority refresh", async () => {
    const assertAllowed = vi.fn();
    const authorizeCommand = async () => ({
      decision: "allow" as const, reason: "approved", plan: getHostShellExecutionPlan(), assertAllowed,
      // The shell policy changes while the final pre-spawn probe is pending.
      refreshAllowed: async () => { setShellSandboxRequestedAtBoot(true); },
    });
    expect(await runOneHookScript(hook, payload, { authorizeCommand }))
      .toMatchObject({ decision: "deny", rawStdout: "", reason: "hook shell execution policy changed before spawn" });
    expect(assertAllowed).not.toHaveBeenCalled();
  });

  it("denies an unattended unresolved hook command in the default mode without raising a card", async () => {
    const p = policy();
    p.permissionManager.setMode("strict");
    p.permissionManager.setRules([{ pattern: "Bash(node *)", action: "allow", shellRuleVersion: SHELL_RULE_CANONICAL_VERSION }]);
    const result = await turnExtensionPolicyContext.run(resolveTurnExtensionPolicy(undefined, true),
      () => runOneHookScript(hook, payload, { authorizeCommand: p.authorizeCommand }));
    expect(result.decision).toBe("deny");
    expect(p.requestAndWait).not.toHaveBeenCalled();
  });

  it.each(["low", "medium", "high"] as const)("denies an unattended host hook before a %s review", async (level) => {
    const p = policy();
    const classify = reviewPolicy(p, level);
    const result = await turnExtensionPolicyContext.run(resolveTurnExtensionPolicy(undefined, true),
      () => runOneHookScript(hook, payload, { authorizeCommand: p.authorizeCommand }));
    expect(result).toMatchObject({ decision: "deny", rawStdout: "",
      reason: expect.stringContaining("no approver and no matching saved allow rule; do not retry") });
    expect(classify).not.toHaveBeenCalled();
    expect(p.requestAndWait).not.toHaveBeenCalled();
  });

  it("uses a normal owner-away card after a high verdict", async () => {
    const p = policy("allow-once");
    const classify = reviewPolicy(p, "high");
    const result = await turnExtensionPolicyContext.run(resolveTurnExtensionPolicy(undefined, false, { start: COMMAND_LINE }),
      () => runOneHookScript(hook, payload, { authorizeCommand: p.authorizeCommand }));
    expect(result.decision, result.reason).toBe("allow");
    expect(classify).toHaveBeenCalledOnce();
    const request = p.requestAndWait.mock.calls[0]?.[0];
    expect(request?.ownerUnattended).toBe(true);
    expect(request?.forceExplicit).toBeUndefined();
    expect(request?.allowedChoices).toBeUndefined();
  });

  it("keeps other-principal hook commands one-shot and outside reviewer authority", async () => {
    const p = policy("allow-once");
    const classify = reviewPolicy(p, "low");
    const result = await turnExtensionPolicyContext.run(resolveTurnExtensionPolicy(undefined, false, {
      floor: { code: "other-principal", reason: "External content influenced this turn" },
    }), () => runOneHookScript(hook, payload, { authorizeCommand: p.authorizeCommand }));
    expect(result.decision, result.reason).toBe("allow");
    expect(classify).not.toHaveBeenCalled();
    expect(p.requestAndWait).toHaveBeenCalledWith(expect.objectContaining({ forceExplicit: true,
      allowedChoices: ["allow-once", "deny-once"], durableApprovalRecordAllowed: false }));
  });

  it("takes the forced ask for a host hook the capability does not contain: a saved allow and allow mode do not run it unasked", async () => {
    windowsPartialPlan();
    const p = policy("deny-once");
    p.permissionManager.setMode("allow");
    p.permissionManager.setRules([{ pattern: "Bash(node *)", action: "allow", shellRuleVersion: SHELL_RULE_CANONICAL_VERSION }]);
    const result = await runOneHookScript(hook, payload, { authorizeCommand: p.authorizeCommand });
    expect(result.decision).toBe("deny");
    expect(result.rawStdout).toBe("");
    expect(p.requestAndWait).toHaveBeenCalledOnce();
    expect(p.requestAndWait).toHaveBeenCalledWith(expect.objectContaining({
      forceExplicit: true, allowedChoices: ["allow-once", "deny-once"], durableApprovalRecordAllowed: false, floorSessionAllowed: true,
      executionPlan: expect.objectContaining({ fallbackReason: "active-sandbox-not-shell-contained", requiresExplicitUserApproval: true }),
    }));
    expect(permits.minted).toBe(0);
  });

  it("refuses an automatic hook decision after policy changes during review", async () => {
    const p = policy("allow-once");
    const classify = reviewPolicy(p, "low");
    classify.mockImplementationOnce(() => {
      p.permissionManager.setRules([{ pattern: "bash", action: "deny" }]);
      return { level: "low", reason: "Earlier policy allowed" };
    });
    const result = await runOneHookScript(hook, payload, { authorizeCommand: p.authorizeCommand });
    expect(result).toMatchObject({ decision: "deny", rawStdout: "" });
    expect(p.requestAndWait).not.toHaveBeenCalled();
  });

  it("observes cancellation during review and at the final spawn assertion", async () => {
    const p = policy("allow-once");
    const controller = new AbortController();
    const classify = reviewPolicy(p, "low");
    classify.mockImplementationOnce(() => {
      controller.abort();
      return { level: "low", reason: "Completed after cancellation" };
    });
    const result = await turnExtensionPolicyContext.run(resolveTurnExtensionPolicy(undefined, false, { abortSignal: controller.signal }),
      () => runOneHookScript(hook, payload, { authorizeCommand: p.authorizeCommand }));
    expect(result).toMatchObject({ decision: "deny", rawStdout: "" });
    expect(p.requestAndWait).not.toHaveBeenCalled();
    const next = new AbortController();
    p.permissionManager.setMode("allow");
    const admitted = await turnExtensionPolicyContext.run(resolveTurnExtensionPolicy(undefined, false, { abortSignal: next.signal }),
      () => p.authorizeCommand(hook, payload, process.cwd()));
    expect(admitted.decision).toBe("allow");
    next.abort();
    expect(() => admitted.assertAllowed!()).toThrow("Hook command permission changed");
  });

  it("offers an eligible prefix rule through the existing signed shell card", async () => {
    const p = policy();
    const wc = { isDestroyed: vi.fn(() => false), send: vi.fn() };
    const gate = new ApprovalGate(testSurface(wc));
    const authorize = createHookCommandAuthorizer({ permissionManager: p.permissionManager, approvalGate: gate });
    const pending = authorize({ ...hook, command: ["printf", "ready"] }, payload, process.cwd());
    await vi.waitFor(() => expect(wc.send).toHaveBeenCalled());
    const request = wc.send.mock.calls[0]?.[1] as ApprovalRequest;
    expect(request.shellRule).toMatchObject({ persistentAllowed: true, sessionAllowed: true });
    expect(shellRuleCoversCommand("bash", "Bash('printf' *)", "allow", "'printf' 'ready'", process.cwd())).toBe(true);
    gate.resolve(request.id, { requestId: request.id, choice: "allow-once", nonce: request.nonce, hmac: request.hmac });
    expect((await pending).decision).toBe("allow");
  });

  it.each([{ revoked: false, transport: "bridge" }, { revoked: true, transport: "bridge" }, { revoked: false, transport: "tailnet" }, { revoked: true, transport: "tailnet" }])("rechecks a bound controller after an actual pending hook card: %j", async ({ revoked, transport }) => {
    const p = policy();
    p.permissionManager.setMode("strict");
    const wc = { isDestroyed: vi.fn(() => false), send: vi.fn() };
    const gate = new ApprovalGate(testSurface(wc));
    const requestAndWait = vi.spyOn(gate, "requestAndWait");
    const authorizeCommand = createHookCommandAuthorizer({ permissionManager: p.permissionManager, approvalGate: gate });
    let current = true;
    let ownerAvailable = true;
    const authority = transport === "tailnet" ? bindRemoteControllerToSession({ kind: "tailnet-controller", actorId: "tailnet:hook-controller", pairedShare: { pairingId: "pair", pairingEpoch: 1, shareId: "share", shareEpoch: 1, scope: "scope" }, pairedShareGuard: { isCurrent: () => current, refreshCurrent: async () => { current = ownerAvailable; return current; } } }, payload.sessionId) : bindRemoteControllerToSession({
      kind: "platform-bridge", actorId: "hook-controller",
      bridgeBinding: { bridgeId: "bridge", bridgeEpoch: 1, routeId: "route", routeEpoch: 1, scope: "scope" },
      bridgeGuard: { isCurrent: () => current },
    }, payload.sessionId);
    const pending = turnExtensionPolicyContext.run(resolveTurnExtensionPolicy(authority),
      () => runOneHookScript(hook, payload, { authorizeCommand }));
    await vi.waitFor(() => expect(wc.send).toHaveBeenCalled());
    const request = wc.send.mock.calls[0]?.[1] as ApprovalRequest;
    expect(requestAndWait).toHaveBeenCalledWith(expect.objectContaining({ remoteControllerAuthority: authority, remoteControllerOrigin: transport === "tailnet" ? "tailnet-controller" : "platform-bridge" }));
    expect(gate.pendingCount).toBe(1);
    if (revoked) { if (transport === "tailnet") ownerAvailable = false; else current = false; }
    await gate.resolveWithFreshIdentity(request.id, { requestId: request.id, choice: "allow-once", nonce: request.nonce, hmac: request.hmac }, "desk");
    const result = await pending;
    expect(result.decision).toBe(revoked ? "deny" : "allow");
    if (revoked) expect(result.rawStdout).toBe("");
    expect(gate.pendingCount).toBe(0);
  });

  it.each([
    ["effect", "Hook command effect changed during approval"],
    ["cwd", "Hook working directory changed during approval"],
    ["neither", "user approved hook command"],
  ] as const)("saves an approved hook rule only after validation when %s changes", async (change, reason) => {
    const p = policy();
    p.permissionManager.setMode("strict");
    const wc = { isDestroyed: vi.fn(() => false), send: vi.fn() };
    const gate = new ApprovalGate(testSurface(wc));
    const authorize = createHookCommandAuthorizer({ permissionManager: p.permissionManager, approvalGate: gate });
    const pending = authorize({ ...hook, command: ["printf", "ready"] }, payload, p.root);
    await vi.waitFor(() => expect(wc.send).toHaveBeenCalled());
    const request = wc.send.mock.calls[0]?.[1] as ApprovalRequest;
    const save = vi.fn(async () => {
      const from = p.permissionManager.getPolicyEpoch();
      p.permissionManager.addSessionRule(payload.sessionId, "Bash('printf' 'ready')");
      return { ok: true, store: "rules", from, to: p.permissionManager.getPolicyEpoch(), scope: "session" } as const;
    });
    expect(gate.stageAllowSave(request.id, save)).toBe(true);
    const check = p.permissionManager.checkDetailed.bind(p.permissionManager);
    vi.spyOn(p.permissionManager, "checkDetailed").mockImplementationOnce((...args) => {
      const now = check(...args);
      if (change === "cwd") vi.spyOn(workingDirectory, "matchesShellWorkingDirectoryIdentity").mockReturnValue(false);
      if (change === "effect" && now.pipelineRequest !== undefined) {
        return { ...now, pipelineRequest: { ...now.pipelineRequest, secretRead: true } };
      }
      return now;
    });
    gate.resolveFromDesktopRenderer(request.id, { requestId: request.id, choice: "allow-once", nonce: request.nonce, hmac: request.hmac }, testSurface(wc));
    expect(await pending).toMatchObject({ decision: change === "neither" ? "allow" : "deny", reason });
    expect(save).toHaveBeenCalledTimes(change === "neither" ? 1 : 0);
  });

  it("rejects a newly protected symlink target after review", async () => {
    const p = policy("allow-once");
    const ordinary = join(p.root, "ordinary.txt");
    const alias = join(p.root, "alias.txt");
    const control = join(p.root, ".git", "config");
    mkdirSync(join(p.root, ".git"));
    writeFileSync(ordinary, "ordinary");
    writeFileSync(control, "protected");
    symlinkSync(ordinary, alias);
    const classify = reviewPolicy(p, "low");
    classify.mockImplementationOnce(() => {
      unlinkSync(alias);
      symlinkSync(control, alias);
      return { level: "low", reason: "Reviewed the original target" };
    });
    const result = await p.authorizeCommand({ ...hook, command: ["cat", alias] }, payload, p.root);
    expect(result).toMatchObject({ decision: "deny", reason: "Hook command effect changed during approval" });
    expect(classify).toHaveBeenCalledOnce();
    expect(p.requestAndWait).not.toHaveBeenCalled();
  });
});
