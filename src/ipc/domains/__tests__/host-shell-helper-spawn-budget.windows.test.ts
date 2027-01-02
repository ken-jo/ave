import { AsyncLocalStorage } from "node:async_hooks";
import { testSurface } from "../../../__tests__/support/approval-surface.js";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { IpcMainInvokeEvent } from "electron";
import { afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { allowOnceCardAnswer } from "../../../__tests__/support/approval-card-answer.js";
import { deferred } from "../../../__tests__/support/deferred.js";
import { makeRecentlyDeniedStore } from "../../../__tests__/support/recently-denied.js";
import { takeWindowsHelperLaunches, totalLaunches } from "../../../__tests__/support/windows-helper-spawns.js";
import { withTemporaryPolicyHome } from "../../../__tests__/support/temporary-policy-home.js";
import { mxcShellCapability, planWindowsSandbox, windowsProxyOnlyCapability } from "../../../boot/steps/windows-sandbox-plan.js";
import { ScriptHookManager } from "../../../hooks/script-hook-manager.js";
import { configureHostResources } from "../../../main/host-resources.js";
import { windowsPathKindHelperIn } from "../../../main/windows-paths/path-kind-launcher.js";
import { PermissionTestResources } from "../../../permissions/__tests__/test-resources.js";
import { ApprovalGate, type ApprovalRequest, IPC_APPROVAL_REQUEST } from "../../../permissions/approval-gate.js";
import * as obligations from "../../../permissions/admitted-obligation.js";
import * as shellPermits from "../../../permissions/host-shell-execution-permit.js";
import { parseHostShellExecutionInput } from "../../../permissions/host-shell-execution-plan.js";
import { DEFAULT_JUDGE_SETTINGS } from "../../../permissions/judge/judge-settings.js";
import * as pendingAnswers from "../../../permissions/pending-answer-policy.js";
import { PermissionManager } from "../../../permissions/permission-manager.js";
import { LlmRiskClassifier, type LlmReviewerProvider } from "../../../permissions/reviewer/risk-classifier.js";
import { __resetActiveSandboxCapabilityForTest, __resetSandboxRequestedAtBootForTest, __resetWindowsSandboxSubstrateForTest, setActiveSandboxCapability, setShellSandboxRequestedAtBoot, setWindowsSandboxSubstrate } from "../../../permissions/sandbox-capability.js";
import * as shellDirectory from "../../../permissions/shell-working-directory-identity.js";
import * as approvals from "../../../permissions/user-approval-store.js";
import { PERMISSIONS } from "../../../shared/ipc-channels.js";
import * as pathFacts from "../../../shared/windows-path-facts.js";
import { ToolExecutor } from "../../../tools/executor.js";
import * as pathExtraction from "../../../tools/pipeline/path-extraction.js";
import { ToolRegistry } from "../../../tools/registry.js";
import * as shellTools from "../../../tools/shell-tools.js";
import { BashTool, PowerShellTool } from "../../../tools/shell-tools.js";
import { userPermissionContext } from "../../../tools/__tests__/tool-context-fixture.js";

vi.mock("../../../shared/sync-process.js", async () => (await import("../../../__tests__/support/node-sync-process.js")).nodeSyncProcess());
vi.mock("node:child_process", async (importOriginal) =>
  (await import("../../../__tests__/support/windows-helper-spawns.js")).countingChildProcess(await importOriginal(), recordLaunch));

const handlers = new Map<string, (...args: unknown[]) => unknown>();
vi.mock("electron", () => ({
  ipcMain: { handle: vi.fn((channel: string, handler: (...args: unknown[]) => unknown) => { handlers.set(channel, handler); }) },
  session: { defaultSession: { resolveProxy: vi.fn(async () => "DIRECT") } },
}));

const resourcePath = fileURLToPath(new URL("../../../../resources/", import.meta.url));
const helperPresent = process.platform === "win32" && existsSync(windowsPathKindHelperIn(resourcePath));
const SESSION_ID = "spawn-budget-session";
const resources = new PermissionTestResources();
const RUN_TEMP = tmpdir();
const cleanup: Array<() => Promise<void>> = [];

const HOST_SHELL_ADMISSION_TARGET = 4;
// The parse's own launches before its card with the installation proof cached, measured on a Windows 11 host: 8.
const PRE_CARD_PARSE_WARM_LAUNCHES = 9;
const CARD_DECISIONS = ["card binding", "permission evaluation", "pre-card cwd revalidation"] as const;
const APPROVED_DECISIONS = ["pending-answer permission recheck", "permit mint", "permit consumption"] as const;
const HOST_SHELL_ADMISSION_DECISIONS = {
  bash: { card: ["Bash path policy", ...CARD_DECISIONS], approved: APPROVED_DECISIONS },
  powershell: { card: CARD_DECISIONS, approved: APPROVED_DECISIONS },
} as const;

type AdmissionDecision = (typeof HOST_SHELL_ADMISSION_DECISIONS)["bash"]["card" | "approved"][number];
const activeDecision = new AsyncLocalStorage<AdmissionDecision>();
let launchesByDecision: Record<string, Record<string, number>> = {};

function recordLaunch(verb: string): void {
  const decision = activeDecision.getStore() ?? "unattributed";
  const byVerb = launchesByDecision[decision] ?? {};
  byVerb[verb] = (byVerb[verb] ?? 0) + 1;
  launchesByDecision[decision] = byVerb;
}

function trackDecision<Receiver, Args extends unknown[], Result>(decision: AdmissionDecision, run: (this: Receiver, ...args: Args) => Result) {
  return function (this: Receiver, ...args: Args): Result {
    // Keep the outer decision across both nested checks and asynchronous directory reads.
    return activeDecision.run(activeDecision.getStore() ?? decision, () => run.apply(this, args));
  };
}

function trackAdmissionDecisions(): void {
  const { buildHostShellExecutionPermitBinding, mintHostShellExecutionPermit, consumeHostShellExecutionPermitForSpawn } = shellPermits;
  const { shellPathPolicyViolation } = pathExtraction;
  const { checkDetailed } = PermissionManager.prototype;
  const { holdShellWorkingDirectory } = shellDirectory;
  const { personAnswerStands } = pendingAnswers;
  vi.spyOn(shellPermits, "buildHostShellExecutionPermitBinding").mockImplementation(trackDecision("card binding", buildHostShellExecutionPermitBinding));
  vi.spyOn(pathExtraction, "shellPathPolicyViolation").mockImplementation(trackDecision("Bash path policy", shellPathPolicyViolation));
  vi.spyOn(PermissionManager.prototype, "checkDetailed").mockImplementation(trackDecision("permission evaluation", checkDetailed));
  vi.spyOn(shellDirectory, "holdShellWorkingDirectory").mockImplementation(trackDecision("pre-card cwd revalidation", holdShellWorkingDirectory));
  vi.spyOn(pendingAnswers, "personAnswerStands").mockImplementation(trackDecision("pending-answer permission recheck", personAnswerStands));
  vi.spyOn(shellPermits, "mintHostShellExecutionPermit").mockImplementation(trackDecision("permit mint", mintHostShellExecutionPermit));
  vi.spyOn(shellPermits, "consumeHostShellExecutionPermitForSpawn").mockImplementation(trackDecision("permit consumption", consumeHostShellExecutionPermitForSpawn));
}

afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
  __resetActiveSandboxCapabilityForTest();
  __resetSandboxRequestedAtBootForTest();
  __resetWindowsSandboxSubstrateForTest();
  vi.restoreAllMocks();
  approvals.__resetSessionStoreForTest();
  vi.unstubAllEnvs();
  handlers.clear();
  await resources.cleanup();
});

async function subject() {
  const root = resources.makeTmpDir("ave-spawn-budget-");

  const contents = { id: 101, mainFrame: { url: "file:///application/index.html" }, isDestroyed: vi.fn(() => false), send: vi.fn() };
  const window = { isDestroyed: vi.fn(() => false), webContents: contents };
  const firstCard = deferred<ApprovalRequest>();
  contents.send.mockImplementation((channel: string, card: ApprovalRequest) => {
    if (channel === IPC_APPROVAL_REQUEST) firstCard.resolve(card);
  });
  const gate = new ApprovalGate((sessionId) => sessionId === SESSION_ID ? testSurface(contents) : null, undefined, undefined);
  const complete = vi.fn<LlmReviewerProvider["complete"]>(async () => ({
    text: JSON.stringify({ level: "low", reason: "reviewed action" }), tokensIn: 1, tokensOut: 1, costUsd: 0,
  }));
  const manager = new PermissionManager(join(root, "permissions.json"));
  manager.setMode("strict");
  manager.setReviewer({
    classifier: new LlmRiskClassifier({ complete }, "review-model", "deny", {}, { maxAttempts: 1, baseDelayMs: 0, jitterPct: 0 }),
    cache: resources.makeVerdictCache(join(root, "verdicts.jsonl")),
    recentlyDenied: makeRecentlyDeniedStore(join(root, "deferred.jsonl")),
  });
  manager.setJudge({
    settings: { ...DEFAULT_JUDGE_SETTINGS, chain: [], categories: { ...DEFAULT_JUDGE_SETTINGS.categories }, breaker: { ...DEFAULT_JUDGE_SETTINGS.breaker } },
    chain: [], breaker: manager.getJudgeBreaker(),
  });
  const registry = new ToolRegistry();
  const executor = new ToolExecutor(registry, undefined, manager, undefined, gate, new ScriptHookManager());
  cleanup.push(async () => {
    gate.disposeAll();

  });
  const { registerPermissionsHandlers } = await import("../permissions.js");
  registerPermissionsHandlers({
    conversationLoop: { permissionManager: manager }, approvalGate: gate, toolRegistry: registry, getMainWindow: () => window, getAppWindows: () => [window],
  } as never);
  const event = { sender: contents, senderFrame: contents.mainFrame } as unknown as IpcMainInvokeEvent;
  return { root, executor, registry, event, card: firstCard.promise };
}

// Windows CI builds the helper, so a missing helper there is a failure, not a skip.
it.runIf(Boolean(process.env.CI) && process.platform === "win32")("has the native path helper built on Windows CI", () => {
  expect(helperPresent).toBe(true);
});

withTemporaryPolicyHome();

// The native helper only runs on Windows; elsewhere these launches do not exist.
describe.skipIf(!helperPresent)("host shell admission native helper launch budget", () => {
  beforeAll(() => configureHostResources({ resourcePath, isPackaged: false }));
  beforeEach(() => trackAdmissionDecisions());

  it("counts a synchronous pin as one helper launch", () => {
    takeWindowsHelperLaunches();
    expect(pathFacts.pinWindowsPaths([resourcePath])).toHaveLength(1);
    expect(takeWindowsHelperLaunches()).toEqual({ "--pin": 1 });
  });

  async function admitGitStatus(toolName: "bash" | "powershell") {
    const f = await subject();
    vi.stubEnv("AVE_HOME", f.root);
    // Other workers create folders in the run temp directory. Its change time would cost one more pin launch
    // for the project and for the folder the pre-card parse creates in TEMP.
    const own = realpathSync.native(mkdtempSync(join(dirname(RUN_TEMP), "ave-spawn-budget-")));
    onTestFinished(() => rmSync(own, { recursive: true, force: true }));
    const project = join(own, "project");
    mkdirSync(join(project, ".git"), { recursive: true });
    const temp = join(own, "temp");
    mkdirSync(temp);
    vi.stubEnv("TEMP", temp);
    vi.stubEnv("TMP", temp);
    setShellSandboxRequestedAtBoot(true);
    setActiveSandboxCapability(windowsProxyOnlyCapability());
    const { substrate } = planWindowsSandbox({ shellRequested: true, workerRequested: false,
      mxc: { state: "available" }, windowsBuild: "10.0.26300.9711" });
    setWindowsSandboxSubstrate(substrate, mxcShellCapability());
    const tool = toolName === "bash" ? new BashTool() : new PowerShellTool();
    // Admission ends at the permit check before the shell would start.
    const execute = vi.spyOn(tool, "execute").mockImplementation(async (input, ctx) => {
      const parsed = parseHostShellExecutionInput(input);
      const plan = ctx.hostShellExecutionPlan;
      if (!parsed || !plan) throw new Error("host shell admission reached the tool without a plan");
      const authority = shellPermits.consumeHostShellExecutionPermitForSpawn({
        permit: ctx.hostShellExecutionPermit, plan, toolName,
        toolUseId: ctx.metadata.toolUseId as string, command: parsed.command, requestedCwd: parsed.cwd,
        executionCwd: ctx.cwd, resolvedCwd: shellPermits.resolveHostShellWorkingDirectory(ctx.cwd, parsed.cwd),
        timeoutSeconds: parsed.timeoutSeconds, executionMode: parsed.executionMode, justification: parsed.justification,
        runInBackground: parsed.runInBackground, allowedDirectories: shellPermits.canonicalizeHostShellAllowedDirectories(ctx.extraAllowedDirectories),
      });
      expect(authority).toBeDefined();
      return { output: "admitted", isError: false };
    });
    f.registry.register(tool);
    takeWindowsHelperLaunches();
    launchesByDecision = {};
    const running = f.executor.executeAll([{ id: `${toolName}-budget`, name: toolName,
      input: { command: "git status", executionMode: "host", justification: "Show the working tree state" } }], {
      sessionId: SESSION_ID, executionCwd: project,
      permissionContext: userPermissionContext({ additionalDirectories: [project] }),
    });
    const card = await Promise.race([f.card, running.then(([result]) => { throw new Error(`settled before the card: ${JSON.stringify(result)}`); })]);
    const beforeCard = takeWindowsHelperLaunches();
    const cardDecisions = launchesByDecision;
    launchesByDecision = {};
    const respond = handlers.get(PERMISSIONS.approvalRespond);
    if (!respond) throw new Error("approval responder is not registered");
    await respond(f.event, allowOnceCardAnswer(card));
    const [result] = await running;
    const afterApproval = takeWindowsHelperLaunches();
    expect(result.is_error, JSON.stringify(result)).toBeUndefined();
    expect(result.content).toBe("admitted");
    expect(execute).toHaveBeenCalledOnce();
    return { launches: { card: beforeCard, approved: afterApproval }, attributed: { card: cardDecisions, approved: launchesByDecision } };
  }

  it("bounds the pre-card PowerShell parse's own helper launches, cold and with the installation proof cached", async () => {
    shellTools._setPreCardParseBudgetForTest(60_000);
    onTestFinished(() => shellTools._setPreCardParseBudgetForTest());
    // Admission's own decisions are attributed; every other launch before the card is the parse's.
    const parseLaunches = async () => {
      const parse = vi.spyOn(shellTools, "parsePowerShellAstBeforeCard");
      const { attributed } = await admitGitStatus("powershell");
      expect(parse).toHaveBeenCalledOnce();
      parse.mockRestore();
      return attributed.card.unattributed ?? {};
    };
    // Another worker adds a folder to the run temp directory after each asynchronous pin of the cold parse.
    const { pinWindowsBootPaths } = pathFacts;
    const neighbour = vi.spyOn(pathFacts, "pinWindowsBootPaths").mockImplementation(async (...args) => {
      const facts = await pinWindowsBootPaths(...args);
      const folder = mkdtempSync(join(RUN_TEMP, "ave-spawn-budget-neighbour-"));
      onTestFinished(() => rmSync(folder, { recursive: true, force: true }));
      return facts;
    });
    const { "--dacl": installationReads, ...cold } = await parseLaunches();
    expect(neighbour).toHaveBeenCalled();
    neighbour.mockRestore();
    const warm = await parseLaunches();
    // A cold parse walks the installation once (one DACL read per entry); everything else matches the warm parse.
    expect(installationReads).toBeGreaterThan(0);
    expect(cold, "cold launches by verb, without the installation walk").toEqual(warm);
    expect(warm).not.toHaveProperty("--dacl");
    expect(totalLaunches(warm), JSON.stringify(warm)).toBeLessThanOrEqual(PRE_CARD_PARSE_WARM_LAUNCHES);
  });

  it.each(["bash", "powershell"] as const)("uses one native helper launch per named decision for approved host %s git status", async (toolName) => {
    // The pre-card PowerShell parse is budgeted on its own above.
    vi.spyOn(shellTools, "parsePowerShellAstBeforeCard").mockResolvedValue(undefined);
    // The asynchronous directory observation now starts the card binding's pin.
    const { withWindowsShellDirectory } = obligations;
    vi.spyOn(obligations, "withWindowsShellDirectory").mockImplementation(
      trackDecision("card binding", withWindowsShellDirectory),
    );
    const { launches, attributed } = await admitGitStatus(toolName);
    for (const phase of ["card", "approved"] as const) {
      const decisions = HOST_SHELL_ADMISSION_DECISIONS[toolName][phase];
      const reason = `${phase}: one helper launch per decision (${decisions.join(", ")}), got ${JSON.stringify(attributed[phase])}`;
      expect(totalLaunches(launches[phase]), reason).toBeLessThanOrEqual(HOST_SHELL_ADMISSION_TARGET);
      expect(launches[phase], reason).toEqual({ "--pin": decisions.length });
      expect(attributed[phase], reason).toEqual(Object.fromEntries(decisions.map(decision => [decision, { "--pin": 1 }])));
    }
  });
});
