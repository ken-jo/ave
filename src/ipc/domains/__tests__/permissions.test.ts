import { testSurface } from "../../../__tests__/support/approval-surface.js";
import { useConfigurationOwner } from "../../../__tests__/support/configuration-owner.js";

useConfigurationOwner();

import { describe, it, expect, vi, beforeEach, onTestFinished } from "vitest";
import { answeredApprovalDecision, answeringRequestAndWait } from "../../../__tests__/support/answering-approval-gate.js";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { collectPermissionEvents, watchPermissionEvents } from "../../../__tests__/support/permission-events.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { aveHome, ensureAveHomePrivate } from "../../../shared/ave-home.js";
import { migrateAveHomeConfiguration } from "../../../shared/ave-home-configuration.js";
import { setFixtureOwner } from "../../../__tests__/support/fixture-owner.js";
import type { PluginReadjudicationEvidence, ScopedPermissionRule, ScopedPermissionRuleError } from "../../../shared/permissions-events.js";
import { PERMISSIONS } from "../../../shared/ipc-channels.js";
import { cleanupTmpDir } from "../../../__tests__/support/tmp-dir-teardown.js";
import { UNAUTHORIZED_FRAME } from "../../gated.js";
import { setWorkspaceRootLifecycle } from "../../../permissions/workspace-root-lifecycle.js";
import type { ProjectRuleRootBinding } from "../../../permissions/rules/project-rule-files.js";
import {
  foreignFrameEvent,
  framelessEvent,
  hostFrameEvent,
  invokeRegisteredHandlerWithEvent,
  isolatedAppFrameEvent,
} from "../../../__tests__/test-helpers.js";

const handlers = new Map<string, (...args: unknown[]) => unknown>();
const USER_INTENT = { inputOrigin: "user-keyboard", userActivation: true };
let nativeApprovalEvent: ReturnType<typeof hostFrameEvent> | null = null;
const recordApprovalMock = vi.hoisted(() => vi.fn(async () => undefined));

const resolveProxyMock = vi.hoisted(() => vi.fn(async (_url: string) => "DIRECT"));
vi.mock("electron", () => ({
  ipcMain: {
    handle: vi.fn((channel: string, fn: (...args: unknown[]) => unknown) => {
      handlers.set(channel, fn);
    }),
  },
  session: { defaultSession: { resolveProxy: resolveProxyMock } },
}));

// `policyGet` must attach the host-derived `editable` flag. loadPolicy itself reads real OS paths (/etc/ave,
// %ProgramData%), so the file layer is stubbed while the handler under test; and the predicate it calls; stay real.
const loadPolicyMock = vi.hoisted(() => vi.fn());
const savePolicyMock = vi.hoisted(() => vi.fn());
const egressRuntimeMock = vi.hoisted(() => ({
  listEgressGrants: vi.fn(async (): Promise<unknown[]> => []),
  revokeEgressGrant: vi.fn(async (_target: unknown): Promise<{ removed: boolean; closed: number; durabilitySyncFailed?: true }> => ({ removed: true, closed: 0 })),
}));
const { checkProxyMock } = vi.hoisted(() => ({ checkProxyMock: vi.fn<typeof import("../../../main/proxy-check.js").checkProxy>(async () => "ok") }));
vi.mock("../../../main/proxy-check.js", async (importOriginal) => ({ ...await importOriginal<typeof import("../../../main/proxy-check.js")>(), checkProxy: checkProxyMock }));
vi.mock("../../../permissions/egress-runtime.js", () => egressRuntimeMock);
// It lists real folders under Windows names, which no other host has; its own test covers it.
vi.mock("../../../permissions/windows-closed-files.js", async (importOriginal) => ({ ...await importOriginal<typeof import("../../../permissions/windows-closed-files.js")>(),
  placesBeyondWindowsLimit: async () => undefined }));

vi.mock("../../../permissions/policy-store.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../permissions/policy-store.js")>();
  return { ...actual, loadPolicy: loadPolicyMock, savePolicy: savePolicyMock };
});

vi.mock("../../../permissions/user-approval-store.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../permissions/user-approval-store.js")>();
  return {
    ...actual,
    recordApproval: recordApprovalMock,
  };
});

function invoke(channel: string, ...args: unknown[]): unknown {
  const fn = handlers.get(channel);
  if (!fn) throw new Error(`No handler registered for: ${channel}`);
  // mutating user-approval handlers gate on user-keyboard intent. Auto-inject the intent marker on the relevant channels so existing test fixtures don't need a payload rewrite.
  const intentRequired =
    channel === PERMISSIONS.userApprovalRecord ||
    channel === PERMISSIONS.userApprovalRevoke;
  if (intentRequired && typeof args[0] === "object" && args[0] !== null) {
    const payload = args[0] as Record<string, unknown>;
    if (payload.intent === undefined) {
      args = [{ ...payload, intent: { inputOrigin: "user-keyboard", userActivation: true } }, ...args.slice(1)];
    }
  }
  const event = channel === PERMISSIONS.recentlyDeniedRerun || channel === PERMISSIONS.approvalRespond || channel === PERMISSIONS.approvalPending ||
    channel === PERMISSIONS.userApprovalRecord || channel === PERMISSIONS.approvalSentenceSelect
    ? nativeApprovalEvent : hostFrameEvent();
  if (!event) throw new Error("Native approval fixture is not registered");
  return fn(event, ...args);
}

function makeDeps(options: {
  approvalChoice?: "allow-once" | "allow-session" | "allow-always" | "deny-once";
  queue?: Record<string, unknown> | null;
  mode?: string;
  hasReviewer?: boolean;
  workspaceLifecycleAvailable?: boolean;
  durableApprovalRecordAllowed?: boolean;
  persistentAllowAllowed?: boolean;
  workingDirectoryIdentity?: string;
  snapshotArgs?: unknown;
  snapshotToolName?: string;
  snapshotSource?: string;
  snapshotSessionId?: string | null;
  /** The conversation the asking helper works for. */
  snapshotAnswerSessionId?: string;
  shellRule?: import("../../../shared/permissions-events.js").ShellRuleApproval;
  shellRuleProjectRoot?: ProjectRuleRootBinding;
  egress?: { host: string; port: number; network: "public" | "local" | "unverified"; rule: string | null; projectCwd?: string; scopes: readonly ("once" | "session" | "project" | "always")[] };
  mayRecord?: boolean;
  snapshotVerdict?: "low" | "medium" | "high";
  snapshotApprovalCacheKey?: string;
  snapshotApprovalMemory?: import("../../../shared/permissions-events.js").ApprovalMemory;
  snapshotReadjudication?: PluginReadjudicationEvidence;
  /** Index into the card's own choice list the simulated user picks. */
  answerChoiceIndex?: number;
} = {}) {
  const appWindows = [
    {
      isDestroyed: vi.fn(() => false),
      webContents: {
        mainFrame: { url: "file:///application/index.html" },
        isDestroyed: vi.fn(() => false),
        send: vi.fn(),
      },
    },
    {
      isDestroyed: vi.fn(() => false),
      webContents: {
        mainFrame: { url: "file:///application/index.html" },
        isDestroyed: vi.fn(() => false),
        send: vi.fn(),
      },
    },
  ];
  const permissionManager = {
    getPolicyEpoch: vi.fn(() => "0:0:default"),
    getMode: vi.fn(() => options.mode ?? "strict"),
    hasReviewer: vi.fn(() => options.hasReviewer ?? false),
    setMode: vi.fn(),
    setModePersist: vi.fn(async () => undefined),
    listPersistedRules: vi.fn(async () => []),
    listScopedRules: vi.fn(async (): Promise<{ rules: ScopedPermissionRule[]; errors: ScopedPermissionRuleError[] }> => ({ rules: [], errors: [] })),
    addRulePersist: vi.fn<import("../../../permissions/permission-manager.js").PermissionManager["addRulePersist"]>(async () => undefined),
    addSessionRule: vi.fn(() => undefined),
    removeRulePersist: vi.fn(async () => undefined),
    addAlwaysAskedPersist: vi.fn(async () => undefined),
    addAlwaysAllowedPersist: vi.fn(async () => undefined),
    addAlwaysDeniedPersist: vi.fn(async () => undefined),
    removeRule: vi.fn(async () => undefined),
    getVisibilityDenyRules: vi.fn(() => []),
    getRecentlyDenied: vi.fn(() => options.queue ?? null),
    isReviewerDegradedToRule: vi.fn(() => false),
  };
  // Answers by POSITION, not by label: the labels are localized, and a test that spelled one out
  // would be asserting the catalog rather than the map from the user's pick to the resolution.
  const askUserQuestionGate = {
    ask: vi.fn(async (input: { questions: { choices: string[] }[] }) =>
      options.answerChoiceIndex === undefined
        ? { requestId: "q-1", dismissed: true }
        : {
            requestId: "q-1",
            answers: [{ choice: input.questions[0].choices[options.answerChoiceIndex] }],
          },
    ),
  };
  const workspaceRootLifecycle = {
    allowDirectory: vi.fn(async (root: string) => [root]),
    denyDirectory: vi.fn(async () => [] as string[]),
  };
  const deps = {
    conversationLoop: {
      permissionManager,
      addSessionAdditionalDirectory: vi.fn(),
    },
    approvalGate: {
      requestAndWait: answeringRequestAndWait(() => ({ choice: options.approvalChoice ?? "allow-once" })),
      resolve: vi.fn((_requestId: string, decision: unknown) => decision),
      resolveWithFreshIdentity: vi.fn((_requestId: string, decision: unknown) => decision),
      hasRecentRequestedOutputResolution: vi.fn((_requestId: string) => false),
      defersAllowSaves: vi.fn(() => false),
      capturePendingRequestAuthority: vi.fn(() => ({
        controller: { refresh: vi.fn(async () => true), isCurrent: vi.fn(() => true) },
        isWorkingDirectoryCurrent: vi.fn(() => true),
      })),
      mayRecordFrom: vi.fn(() => options.mayRecord ?? true),
      cancelPendingRequest: vi.fn(),
      beginApprovalRuleSave: vi.fn(() => Object.freeze({})),
      beginExactApprovalSave: vi.fn(() => Object.freeze({})),
      completeExactApprovalSave: vi.fn(),
      completeApprovalRuleSave: vi.fn(),
      listPendingRendererRequests: vi.fn(() => []),
      canAccessRendererRequest: vi.fn(() => true),
      // #799 + CRITICAL-2 ralph iter 4: server-side ApprovalRequest binding. userApprovalRecord handler reads identity, raw args, and
      // verdict from this host snapshot. Tests opt into HIGH explicitly; renderer claims cannot downgrade it into a persistent allow.
      getRequestSnapshot: vi.fn((_requestId: string) => ({
        sessionId: options.snapshotSessionId === null ? undefined : options.snapshotSessionId ?? "conversation-1",
        answerSessionId: options.snapshotAnswerSessionId ?? options.snapshotSessionId ?? "conversation-1",
        projectCwd: "/srv/project",
        shellRule: options.shellRule,
        shellRuleProjectRoot: options.shellRuleProjectRoot,
        egress: options.egress,
        toolName: options.snapshotToolName ?? "bash_run",
        args: options.snapshotArgs ?? { command: "ls" },
        source: options.snapshotSource ?? "user-keyboard",
        trustOrigin: "user-keyboard",
        approvalCacheKey: options.snapshotApprovalCacheKey,
        approvalMemory: options.snapshotApprovalMemory,
        durableApprovalRecordAllowed: options.durableApprovalRecordAllowed ?? true,
        persistentAllowAllowed: options.persistentAllowAllowed ?? options.snapshotVerdict !== "high",
        workingDirectoryIdentity: options.workingDirectoryIdentity ?? "a".repeat(64),
        verdictAtApproval: options.snapshotVerdict ?? "medium",
        readjudication: options.snapshotReadjudication,
      })),
    },
    toolRegistry: {
      setDenyRules: vi.fn(),
    },
    rewireReviewerAgent: vi.fn(),
    getMainWindow: vi.fn(() => appWindows[0]),
    getAppWindows: vi.fn(() => appWindows),
    askUserQuestionGate,
  };
  // The lifecycle is no longer a dep field: `ipc/domains/workspace.ts` publishes the one instance and every consumer resolves it through the authority.
  setWorkspaceRootLifecycle(
    options.workspaceLifecycleAvailable === false ? undefined : workspaceRootLifecycle,
  );
  return { deps, permissionManager, appWindows, workspaceRootLifecycle, askUserQuestionGate };
}

async function setup(options: Parameters<typeof makeDeps>[0] = {}) {
  handlers.clear();
  vi.clearAllMocks();
  const { deps, permissionManager, appWindows, workspaceRootLifecycle, askUserQuestionGate } =
    makeDeps(options);
  const { registerPermissionsHandlers } = await import("../permissions.js");
  registerPermissionsHandlers(deps as never);
  const capture = collectPermissionEvents();
  onTestFinished(capture.restore);
  for (const window of appWindows) testSurface(window.webContents);
  nativeApprovalEvent = { sender: appWindows[0].webContents, senderFrame: appWindows[0].webContents.mainFrame } as unknown as ReturnType<typeof hostFrameEvent>;
  return { deps, permissionManager, appWindows, workspaceRootLifecycle, askUserQuestionGate, events: capture.events };
}

/**
 * A durable mode change also writes the reviewer settings store. The file's shared home is not owned by the test account on
 * a Windows runner, so boot refuses it and every such write reports the refused-home notice. Give those tests a home the
 * account owns, as the reviewer dispatch test does.
 */
function useOwnedAveHome(): string {
  const oldHome = process.env.HOME;
  const parent = mkdtempSync(join(tmpdir(), "ave-permissions-ipc-home-"));
  setFixtureOwner(parent);
  const home = join(parent, ".ave");
  const privacy = ensureAveHomePrivate(home);
  expect(privacy).not.toMatchObject({ enforcement: "none" });
  vi.stubEnv("AVE_HOME", home);
  process.env.HOME = parent;
  migrateAveHomeConfiguration(home, privacy);
  onTestFinished(async () => {
    if (oldHome === undefined) delete process.env.HOME;
    else process.env.HOME = oldHome;
    vi.unstubAllEnvs();
    await cleanupTmpDir(parent);
  });
  return home;
}

beforeEach(() => {
  migrateAveHomeConfiguration(aveHome(), ensureAveHomePrivate(aveHome()));
  handlers.clear();
  recordApprovalMock.mockClear();
  savePolicyMock.mockReset();
});

describe("policy patch validation and failure kinds", () => {
  it.each([null, [], "invalid", { managed: false }, { extra: true }, { version: 2 }, { requireExplicitApproval: "false" }])("rejects unsupported policy patch %j", async (patch) => {
    await setup();
    expect(await invoke(PERMISSIONS.policySet, { patch, intent: USER_INTENT })).toMatchObject({ ok: false, error: "invalid-patch" });
    expect(savePolicyMock).not.toHaveBeenCalled();
  });

  it("reports a storage error separately from a managed policy refusal", async () => {
    await setup();
    savePolicyMock.mockRejectedValueOnce(new Error("disk unavailable"));
    expect(await invoke(PERMISSIONS.policySet, { patch: { requireExplicitApproval: false }, intent: USER_INTENT }))
      .toEqual({ ok: false, error: "policy-save-failed" });
    const { PolicyWriteError } = await import("../../../permissions/policy-store.js");
    savePolicyMock.mockRejectedValueOnce(new PolicyWriteError("managed", "Policy is managed."));
    expect(await invoke(PERMISSIONS.policySet, { patch: { requireExplicitApproval: false }, intent: USER_INTENT }))
      .toEqual({ ok: false, error: "managed" });
  });

  it.each([PERMISSIONS.getMode, PERMISSIONS.listRules, PERMISSIONS.policyGet])("guards read handler %s before reading host state", async (channel) => {
    const { permissionManager } = await setup();
    expect(await invokeRegisteredHandlerWithEvent(handlers, channel, isolatedAppFrameEvent())).toEqual(UNAUTHORIZED_FRAME);
    expect(permissionManager.getMode).not.toHaveBeenCalled();
    expect(permissionManager.listPersistedRules).not.toHaveBeenCalled();
  });

  it("keeps mode, rules and policy readable from the host renderer", async () => {
    const { permissionManager } = await setup({ mode: "strict" });
    expect(await invoke(PERMISSIONS.getMode)).toMatchObject({ mode: "strict" });
    expect(await invoke(PERMISSIONS.listRules)).toEqual([]);
    expect(permissionManager.listPersistedRules).toHaveBeenCalledOnce();
    loadPolicyMock.mockResolvedValueOnce({ version: 1, requireExplicitApproval: true, managed: false, source: "defaults", updatedAt: "2026-01-01T00:00:00Z" });
    expect(await invoke(PERMISSIONS.policyGet)).toMatchObject({ editable: true });
  });
});

describe("permissions IPC handlers", () => {
  it("setMode persists internal durable mode changes with a log event but no approval prompt", async () => {
    useOwnedAveHome();
    const { deps, permissionManager, events } = await setup({ approvalChoice: "allow-once" });

    const result = await invoke(PERMISSIONS.setMode, { mode: "auto", intent: USER_INTENT });

    expect(result).toEqual({ ok: true, mode: "auto" });
    expect(deps.approvalGate.requestAndWait).not.toHaveBeenCalled();
    expect(permissionManager.setModePersist).toHaveBeenCalledWith("auto");
    expect(events).toContainEqual(expect.objectContaining({ event: "permission_mode_changed",
      fromMode: "strict", toMode: "auto", durable: true }));
  });

  it("broadcasts successful durable mode changes to all app windows", async () => {
    useOwnedAveHome();
    const { appWindows } = await setup({ approvalChoice: "allow-once" });

    await invoke(PERMISSIONS.setMode, { mode: "auto", intent: USER_INTENT });

    for (const win of appWindows) {
      expect(win.webContents.send).toHaveBeenCalledWith(PERMISSIONS.modeChanged, { mode: "auto" });
    }
  });

  it("setMode ignores approval denial because built-in settings changes do not request approval", async () => {
    useOwnedAveHome();
    const { permissionManager } = await setup({ approvalChoice: "deny-once" });

    const result = await invoke(PERMISSIONS.setMode, { mode: "strict", intent: USER_INTENT });

    expect(result).toEqual({ ok: true, mode: "strict" });
    expect(permissionManager.setModePersist).toHaveBeenCalledWith("strict");
  });

  it("setMode rejects a foreign/invalid sender frame with UNAUTHORIZED_FRAME", async () => {
    const { permissionManager } = await setup({ approvalChoice: "allow-once" });

    const result = await invokeRegisteredHandlerWithEvent(handlers,
      PERMISSIONS.setMode,
      makeForeignEvent(),
      { mode: "auto", intent: USER_INTENT },
    );

    expect(result).toEqual(UNAUTHORIZED_FRAME);
    expect(permissionManager.setModePersist).not.toHaveBeenCalled();
  });

  it("setMode rejects a request missing user-keyboard intent (mirrors addRule)", async () => {
    const { permissionManager } = await setup({ approvalChoice: "allow-once" });

    const result = await invoke(PERMISSIONS.setMode, { mode: "auto" });

    expect(result).toMatchObject({ ok: false, error: "user-keyboard-required" });
    expect(permissionManager.setModePersist).not.toHaveBeenCalled();
  });

  it("persists a durable mode change when the log sink throws", async () => {
    useOwnedAveHome();
    const { permissionManager } = await setup({ approvalChoice: "allow-once" });
    const sink = watchPermissionEvents(() => { throw new Error("Log sink unavailable"); });
    onTestFinished(() => sink.mockRestore());
    expect(await invoke(PERMISSIONS.setMode, { mode: "auto", intent: USER_INTENT }))
      .toEqual({ ok: true, mode: "auto" });
    expect(permissionManager.setModePersist).toHaveBeenCalledWith("auto");
  });

  it("reports an already settled requested-output card to the desktop", async () => {
    const { deps } = await setup();
    deps.approvalGate.resolveWithFreshIdentity.mockResolvedValueOnce(null);
    deps.approvalGate.hasRecentRequestedOutputResolution.mockReturnValueOnce(true);

    expect(await invoke(PERMISSIONS.approvalRespond, { requestId: "output-card", choice: "allow-once" })).toEqual({
      ok: false,
      error: "approval-already-resolved",
    });
    expect(deps.approvalGate.hasRecentRequestedOutputResolution).toHaveBeenCalledWith("output-card");
  });

  it("suggests LLM permission review after repeated Default-mode approvals", async () => {
    const { deps, appWindows } = await setup({
      mode: "strict",
      hasReviewer: false,
    });
    deps.approvalGate.resolveWithFreshIdentity.mockImplementation((_id, decision) =>
      answeredApprovalDecision(decision as Parameters<typeof answeredApprovalDecision>[0], "desk", "bash_run"));

    await invoke(PERMISSIONS.approvalRespond, { requestId: "approval-1", choice: "allow-once" });
    await invoke(PERMISSIONS.approvalRespond, { requestId: "approval-2", choice: "allow-session" });
    await invoke(PERMISSIONS.approvalRespond, { requestId: "approval-3", choice: "allow-once" });

    for (const win of appWindows) {
      expect(win.webContents.send).toHaveBeenCalledWith(PERMISSIONS.reviewSuggestion, {
        reason: "repeat-allow",
        allowCount: 3,
        allowAlwaysCount: 0,
        threshold: 3,
        windowMs: 300000,
      });
    }
  });

  it("accepts only a registered app window main-frame response as native", async () => {
    const { deps, appWindows, events } = await setup();
    const fn = handlers.get(PERMISSIONS.approvalRespond)!;
    const sender = appWindows[0].webContents;
    const frame = { url: "file:///application/index.html" };
    Object.assign(sender, { mainFrame: frame });
    const decision = { requestId: "host-approval", choice: "allow-once" };
    await fn({ sender, senderFrame: frame }, decision);
    expect(deps.approvalGate.resolveWithFreshIdentity).toHaveBeenCalledWith("host-approval", decision, { surface: testSurface(sender), frame: "main" }, expect.any(AbortSignal));
    expect(deps.approvalGate.resolve).not.toHaveBeenCalled();
    deps.approvalGate.resolveWithFreshIdentity.mockClear();
    expect(await fn({ sender, senderFrame: { url: frame.url } }, decision)).toEqual(UNAUTHORIZED_FRAME);
    expect(await fn({ sender: { ...sender, mainFrame: frame }, senderFrame: frame }, decision)).toEqual(UNAUTHORIZED_FRAME);
    const unattached = { ...sender, mainFrame: frame };
    appWindows.push({ ...appWindows[0], webContents: unattached });
    expect(await fn({ sender: unattached, senderFrame: frame }, decision)).toEqual(UNAUTHORIZED_FRAME);
    expect(deps.approvalGate.resolveWithFreshIdentity).not.toHaveBeenCalled();
    expect(deps.approvalGate.resolve).not.toHaveBeenCalled();
    expect(events.filter(({ event }) => event === "ipc_sender_refused")).toHaveLength(3);
  });

  it.each(["allow", "auto", "ask"])("passes the literal surface choice %s only through the native gate", async (userOwnedSurfaceChoice) => {
    const { deps, appWindows } = await setup();
    const answer = { requestId: "surface-card", choice: "allow-once", userOwnedSurfaceChoice, nonce: "signed-nonce", hmac: "signed-hmac" };
    expect(await invoke(PERMISSIONS.approvalRespond, answer)).toEqual({ ok: true });
    expect(deps.approvalGate.resolveWithFreshIdentity).toHaveBeenCalledWith("surface-card", answer, { surface: testSurface(appWindows[0].webContents), frame: "main" }, expect.any(AbortSignal));
  });

  it.each([null, {}, { requestId: "surface-card", choice: "invalid" },
    { requestId: "surface-card", choice: "allow-once", userOwnedSurfaceChoice: "always" },
    { requestId: "surface-card", choice: "allow-once", userOwnedSurface: "browser" },
    { requestId: "surface-card", choice: "allow-once", userOwnedSurfaceReviewFallback: true },
  ])("rejects malformed or host-only surface response fields %j", async (answer) => {
    const { deps } = await setup();
    expect(await invoke(PERMISSIONS.approvalRespond, answer)).toMatchObject({ ok: false, error: "invalid-payload" });
    expect(deps.approvalGate.resolveWithFreshIdentity).not.toHaveBeenCalled();
  });

  it("passes a registered main-frame recipient to pending-card filtering", async () => {
    const { deps, appWindows, events } = await setup();
    expect(await invoke(PERMISSIONS.approvalPending)).toEqual([]);
    expect(deps.approvalGate.listPendingRendererRequests).toHaveBeenCalledWith(testSurface(appWindows[0].webContents));
    deps.approvalGate.listPendingRendererRequests.mockClear();
    const handler = handlers.get(PERMISSIONS.approvalPending)!;
    const sender = appWindows[0].webContents;
    expect(await handler({ sender, senderFrame: { url: sender.mainFrame.url } })).toEqual(UNAUTHORIZED_FRAME);
    expect(await handler({ sender: { ...sender }, senderFrame: sender.mainFrame })).toEqual(UNAUTHORIZED_FRAME);
    expect(deps.approvalGate.listPendingRendererRequests).not.toHaveBeenCalled();
    expect(events.filter(({ event }) => event === "ipc_sender_refused")).toHaveLength(2);
  });

  it("suggests LLM permission review immediately after allow-always in Default mode", async () => {
    const { deps, appWindows } = await setup({
      mode: "strict",
      hasReviewer: false,
    });
    deps.approvalGate.resolveWithFreshIdentity.mockResolvedValueOnce(
      await answeredApprovalDecision({ requestId: "approval-always", choice: "allow-always" }, "desk", "bash_run"));

    await invoke(PERMISSIONS.approvalRespond, { requestId: "approval-always", choice: "allow-always" });

    for (const win of appWindows) {
      expect(win.webContents.send).toHaveBeenCalledWith(PERMISSIONS.reviewSuggestion, {
        reason: "allow-always",
        allowCount: 1,
        allowAlwaysCount: 1,
        threshold: 3,
        windowMs: 300000,
      });
    }
  });

  it("does not suggest review switching when ApprovalGate forces the response to deny", async () => {
    const { deps, appWindows } = await setup({
      mode: "strict",
      hasReviewer: false,
    });
    deps.approvalGate.resolveWithFreshIdentity.mockReturnValueOnce({
      requestId: "approval-forced-deny",
      choice: "deny-once",
      rememberPattern: "approval integrity check failed",
    });

    await invoke(PERMISSIONS.approvalRespond, {
      requestId: "approval-forced-deny",
      choice: "allow-always",
    });

    for (const win of appWindows) {
      expect(win.webContents.send).not.toHaveBeenCalledWith(
        PERMISSIONS.reviewSuggestion,
        expect.anything(),
      );
    }
  });

  it("does not suggest review switching when automatic mode is already active", async () => {
    const { appWindows } = await setup({
      mode: "auto",
      hasReviewer: true,
    });

    await invoke(PERMISSIONS.approvalRespond, { requestId: "approval-active", choice: "allow-always" });

    for (const win of appWindows) {
      expect(win.webContents.send).not.toHaveBeenCalledWith(
        PERMISSIONS.reviewSuggestion,
        expect.anything(),
      );
    }
  });

  it("stores a typed file rule in the form in which rules are written", async () => {
    const { deps, permissionManager } = await setup();
    Object.assign(deps.conversationLoop, { getSessionExecutionCwd: () => process.cwd() });
    // Only the isolation of macOS looks at the path itself, and it knows no drives.
    const { setProcessPlatform } = await import("../../../__tests__/support/process-platform.js");
    const own = process.platform;
    setProcessPlatform("win32");
    try { for (const [typed, stored] of [["Read(C:\\Users\\example\\x.txt)", "Read(C:/Users/example/x.txt)"], [" Edit(C:\\work\\**) ", "Edit(C:/work/**)"], ["Read(private/key.txt)", "Read(private/key.txt)"]] as const) {
      expect(await invoke(PERMISSIONS.addRule, { pattern: typed, action: "deny", intent: USER_INTENT }), typed).toMatchObject({ ok: true });
      expect(permissionManager.addRulePersist).toHaveBeenLastCalledWith({ pattern: stored, action: "deny" }, { kind: "user" });
    } } finally { setProcessPlatform(own); }
  });

  it("addRule and removeRule apply validated rule mutations", async () => {
    const { deps, permissionManager } = await setup();

    await invoke(PERMISSIONS.addRule, {
      pattern: "write_file:path:/tmp/a.md",
      action: "allow",
      intent: USER_INTENT,
    });
    await invoke(PERMISSIONS.removeRule, {
      pattern: "write_file:path:/tmp/a.md",
      action: "allow",
      intent: USER_INTENT,
    });

    expect(permissionManager.addAlwaysAllowedPersist).toHaveBeenCalledWith("write_file:path:/tmp/a.md");
    expect(permissionManager.removeRule).toHaveBeenCalledWith("write_file:path:/tmp/a.md", "allow");
    expect(deps.toolRegistry.setDenyRules).toHaveBeenCalledTimes(2);
  });

  it("dirDispatch applies session additions returned by the slash command", async () => {
    const { deps } = await setup();
    const dir = mkdtempSync(join(tmpdir(), "ave-session-dir-"));
    try {
      const result = await invoke(PERMISSIONS.dirDispatch, {
        rawArgs: `allow --session ${dir}`,
        intent: USER_INTENT,
      });

      expect(result).toMatchObject({ ok: true, verb: "allow", sessionOnly: true });
      expect(deps.conversationLoop.addSessionAdditionalDirectory).toHaveBeenCalledWith(
        (result as { sessionDirectory: string }).sessionDirectory,
      );
    } finally {
      await cleanupTmpDir(dir);
    }
  });

  it("dirDispatch routes persistent Settings allow and deny through the workspace lifecycle", async () => {
    const { workspaceRootLifecycle } = await setup();
    const dir = mkdtempSync(join(tmpdir(), "ave-persisted-dir-"));

    try {
      const allowed = await invoke(PERMISSIONS.dirDispatch, {
        rawArgs: `allow ${dir}`,
        intent: USER_INTENT,
      });

      expect(allowed).toMatchObject({
        ok: true,
        verb: "allow",
        sessionOnly: false,
      });
      expect(workspaceRootLifecycle.allowDirectory).toHaveBeenCalledWith(
        (allowed as { persisted: string[] }).persisted[0],
        "permission-slash",
      );

      const denied = await invoke(PERMISSIONS.dirDispatch, {
        rawArgs: `deny ${dir}`,
        intent: USER_INTENT,
      });

      expect(denied).toMatchObject({ ok: true, verb: "deny" });
      expect(workspaceRootLifecycle.denyDirectory).toHaveBeenCalledWith(
        dir,
        "permission-slash",
      );
    } finally {
      await cleanupTmpDir(dir);
    }
  });

  it("dirDispatch fails closed when the persistent workspace lifecycle is unavailable", async () => {
    await setup({ workspaceLifecycleAvailable: false });
    const dir = mkdtempSync(join(tmpdir(), "ave-missing-lifecycle-"));

    try {
      const result = await invoke(PERMISSIONS.dirDispatch, {
        rawArgs: `allow ${dir}`,
        intent: USER_INTENT,
      });

      expect(result).toEqual({
        ok: false,
        error: "workspace lifecycle unavailable",
      });
    } finally {
      await cleanupTmpDir(dir);
    }
  });

  it("permission mutations reject missing user-keyboard intent", async () => {
    await setup();

    const result = await invoke(PERMISSIONS.addRule, {
      pattern: "write_file:path:/tmp/a.md",
      action: "allow",
    });

    expect(result).toMatchObject({ ok: false, error: "user-keyboard-required" });
  });

  it("refuses broad or irreversible allow rules before persisting", async () => {
    const { permissionManager } = await setup();
    expect(await invoke(PERMISSIONS.addRule, { pattern: "Bash(git *)", action: "allow", intent: USER_INTENT }))
      .toMatchObject({ ok: false, error: "invalid-rule", message: expect.stringContaining("refused allow prefix") });
    expect(await invoke(PERMISSIONS.addRule, { pattern: "Bash(git push --force)", action: "allow", intent: USER_INTENT }))
      .toMatchObject({ ok: false, error: "invalid-rule" });
    expect(permissionManager.addRulePersist).not.toHaveBeenCalled();
    expect(await invoke(PERMISSIONS.addRule, { pattern: "Bash(make build)", action: "allow", intent: USER_INTENT })).toMatchObject({ ok: true });
    expect(permissionManager.addRulePersist).toHaveBeenCalledWith({ pattern: "Bash(make build)", action: "allow" }, { kind: "user" });
  });

  it.each(["GitBash(printf ready)", "GitBashPrefix(printf ready)"])("rejects a global %s rule before writing it", async (pattern) => {
    const { permissionManager } = await setup();
    const file = join(useOwnedAveHome(), "permissions.json");
    const { PermissionManager } = await import("../../../permissions/permission-manager.js");
    const manager = new PermissionManager(file);
    permissionManager.addRulePersist.mockImplementation(manager.addRulePersist.bind(manager));
    const result = await invoke(PERMISSIONS.addRule, { pattern, action: "allow", intent: USER_INTENT });
    expect(result).toMatchObject({ ok: false, error: "add-failed", message: "These shell rules require project scope." });
    expect(existsSync(file)).toBe(false);
  });

  it("reviewerDispatch rejects invalid reviewer slash grammar without mutating local deps", async () => {
    const { permissionManager } = await setup();

    const result = await invoke(PERMISSIONS.reviewerDispatch, { rawArgs: "mode unknown" });

    expect(result).toMatchObject({ ok: false });
    expect(permissionManager.setModePersist).not.toHaveBeenCalled();
  });

  it("reviewerDispatch show does not rewire reviewer runtime", async () => {
    const { deps } = await setup();

    const result = await invoke(PERMISSIONS.reviewerDispatch, { rawArgs: "show" });

    expect(result).toMatchObject({ ok: true, verb: "show" });
    expect(deps.rewireReviewerAgent).not.toHaveBeenCalled();
  });

  it("reviewerDispatch rejects valid mutations without user-keyboard intent", async () => {
    const { deps } = await setup();

    const result = await invoke(PERMISSIONS.reviewerDispatch, { rawArgs: "mode llm" });

    expect(result).toMatchObject({ ok: false, error: "user-keyboard-required" });
    expect(deps.rewireReviewerAgent).not.toHaveBeenCalled();
  });

  it("reviewerDispatch restores reviewer settings when runtime rewire fails", async () => {
    const oldHome = process.env.HOME;
    const reviewerHome = mkdtempSync(join(tmpdir(), "ave-reviewer-ipc-home-"));
    try {
      setFixtureOwner(reviewerHome);
      const home = join(reviewerHome, ".ave");
      expect(ensureAveHomePrivate(home)).not.toMatchObject({ enforcement: "none" });
      vi.stubEnv("AVE_HOME", home);
      process.env.HOME = reviewerHome;
      const { deps } = await setup();
      await invoke(PERMISSIONS.reviewerDispatch, {
        rawArgs: "mode disabled",
        intent: USER_INTENT,
      });
      deps.rewireReviewerAgent.mockImplementation(() => {
        throw new Error("rewire failed");
      });

      const result = await invoke(PERMISSIONS.reviewerDispatch, {
        rawArgs: "mode llm",
        intent: USER_INTENT,
      });
      const current = await invoke(PERMISSIONS.reviewerDispatch, { rawArgs: "show" });

      expect(result).toMatchObject({
        ok: false,
        error: expect.stringContaining("reviewer-rewire-failed"),
      });
      expect(current).toMatchObject({
        ok: true,
        settings: expect.objectContaining({ mode: "disabled" }),
      });
      expect(deps.rewireReviewerAgent).toHaveBeenCalledTimes(3);
    } finally {
      if (oldHome === undefined) {
        delete process.env.HOME;
      } else {
        process.env.HOME = oldHome;
      }
      vi.unstubAllEnvs();
      await cleanupTmpDir(reviewerHome);
    }
  });

  it("history reruns require a user gesture before execution", async () => {
    const rerun = vi.fn(async () => ({ ok: true }));
    await setup({ queue: { rerun } });
    const result = await invoke(PERMISSIONS.recentlyDeniedRerun, { id: "12345678-1234-1234-1234-123456789abc" });
    expect(result).toMatchObject({ ok: false, error: "user-keyboard-required" });
    expect(rerun).not.toHaveBeenCalled();
  });
  it.each([true, false])("logs a rerun UUID only after a history match (ok=%s)", async (ok) => {
    const id = "498de11f-b804-4018-9843-0371a35faec9";
    const { events } = await setup({ queue: { rerun: async () => ok ? { ok } : { ok, error: "rerun-unavailable" } } });
    await invoke(PERMISSIONS.recentlyDeniedRerun, { id, intent: USER_INTENT });
    expect(events).toContainEqual({ event: "recently_denied_rerun", requestId: ok ? id : undefined });
  });
  it("history reruns call only the registered executor closure", async () => {
    const rerun = vi.fn(async () => ({ ok: true }));
    await setup({ queue: { rerun } });
    const result = await invoke(PERMISSIONS.recentlyDeniedRerun, { id: "12345678-1234-1234-1234-123456789abc", intent: USER_INTENT });
    expect(result).toEqual({ ok: true });
    expect(rerun).toHaveBeenCalledWith("12345678-1234-1234-1234-123456789abc");
  });
});

function makeForeignEvent(url = "https://attacker.example.com/pwn") {
  return foreignFrameEvent(url);
}

describe("policyGet exposes host-derived editability", () => {
  const base = {
    version: 1 as const,
    requireExplicitApproval: true,
    updatedAt: "2026-01-01T00:00:00.000Z",
  };

  it.each([
    ["admin-dir policy without managed:true", { ...base, managed: false, source: "admin" as const, adminPath: "/etc/ave/policy.json" }, false],
    ["merged admin+user policy without managed:true", { ...base, managed: false, source: "merged" as const, adminPath: "/etc/ave/policy.json" }, false],
    ["user policy with managed:true", { ...base, managed: true, source: "user" as const }, false],
    ["plain user policy", { ...base, managed: false, source: "user" as const }, true],
    ["no policy files", { ...base, managed: false, source: "defaults" as const }, true],
  ])("%s", async (_label, loaded, expected) => {
    await setup();
    loadPolicyMock.mockResolvedValueOnce(loaded);

    const result = await invoke(PERMISSIONS.policyGet) as { editable: boolean; source: string };

    expect(result.editable).toBe(expected);
    // The rest of the LoadedPolicy still passes through untouched.
    expect(result.source).toBe(loaded.source);
  });
});

// HIGH verdict IPC enforcement: explicit one-shot only

describe("human plugin re-adjudication records", () => {
  const evidence: PluginReadjudicationEvidence = {
    pluginId: "document-tools", artifactSha256: "b".repeat(64), signerKeyId: "receipt-signer",
    staticReason: "write-path-not-declared",
  };
  const payload = {
    requestId: "readjudication-request", args: '{"renderer":"cannot choose identity"}',
    verdictAtApproval: "high", nlJustification: null, readjudicate: true,
  };
  const eligible = {
    snapshotToolName: "plugin_document_update", snapshotSource: "plugin", snapshotVerdict: "high" as const,
    snapshotArgs: { value: "host input" }, snapshotReadjudication: evidence, persistentAllowAllowed: true,
  };

  it.each(["session", "persistent", "global"] as const)("records the human's %s scope with host evidence and effective MEDIUM", async scope => {
    const { deps, events } = await setup({ ...eligible, snapshotApprovalCacheKey: "ordinary-policy-key",
      snapshotApprovalMemory: { kind: "key", key: "ordinary-all-inputs", scope: { kind: "path", path: "/srv/project/document" } },
    });
    expect(await invoke(PERMISSIONS.userApprovalRecord, { ...payload, scope,
      readjudication: { ...evidence, pluginId: "forged-plugin" },
      source: "builtin", toolName: "forged_tool", trustOrigin: "plugin-emitted",
    })).toEqual({ ok: true });
    expect(recordApprovalMock).toHaveBeenCalledWith("plugin_document_update", '{"value":"host input"}', "plugin",
      expect.objectContaining({ scope, verdictAtApproval: "medium", readjudication: evidence,
        approvalCacheKey: undefined, trustOrigin: "user-keyboard" }),
      expect.objectContaining({ refresh: expect.any(Function), isCurrent: expect.any(Function) }));
    const recorded = (recordApprovalMock.mock.calls[0] as unknown[])[3] as Record<string, unknown>;
    expect(recorded).not.toHaveProperty("riskCeilingAtApproval");
    expect(deps.approvalGate.completeExactApprovalSave).toHaveBeenCalledWith(expect.any(Object), expect.any(String), scope);
    expect(events).toContainEqual(expect.objectContaining({ event: "approval_readjudication", rawVerdict: "high", effectiveVerdict: "medium" }));
  });

  it("leaves an ordinary HIGH save unchanged unless the person selects re-adjudication", async () => {
    await setup(eligible);
    const { readjudicate: _readjudicate, ...ordinary } = payload;
    expect(await invoke(PERMISSIONS.userApprovalRecord, { ...ordinary, scope: "persistent" })).toEqual({ ok: true });
    expect(recordApprovalMock).toHaveBeenCalledWith("plugin_document_update", '{"value":"host input"}', "plugin",
      expect.objectContaining({ verdictAtApproval: "high" }), expect.any(Object));
    const recorded = (recordApprovalMock.mock.calls[0] as unknown[])[3] as Record<string, unknown>;
    expect(recorded).not.toHaveProperty("readjudication");
  });

  it("does not manufacture host eligibility from renderer self-report", async () => {
    await setup({ ...eligible, snapshotReadjudication: undefined });
    expect(await invoke(PERMISSIONS.userApprovalRecord, { ...payload, scope: "persistent", readjudication: evidence }))
      .toMatchObject({ ok: false, error: "readjudication-unavailable" });
    expect(recordApprovalMock).not.toHaveBeenCalled();
  });

  it("rejects a forced one-shot snapshot even if evidence was incorrectly supplied", async () => {
    await setup({ ...eligible, durableApprovalRecordAllowed: false });
    expect(await invoke(PERMISSIONS.userApprovalRecord, { ...payload, scope: "session" }))
      .toMatchObject({ ok: false, error: "one-shot-not-recordable" });
    expect(recordApprovalMock).not.toHaveBeenCalled();
  });

  it.each(["low", "medium"] as const)("does not lower a %s host snapshot through the new intent", async verdict => {
    await setup({ ...eligible, snapshotVerdict: verdict });
    expect(await invoke(PERMISSIONS.userApprovalRecord, { ...payload, scope: "persistent", verdictAtApproval: verdict }))
      .toMatchObject({ ok: false, error: "readjudication-unavailable" });
    expect(recordApprovalMock).not.toHaveBeenCalled();
  });

  it("requires the original displayed HIGH rather than trusting renderer MEDIUM", async () => {
    await setup(eligible);
    expect(await invoke(PERMISSIONS.userApprovalRecord, { ...payload, scope: "persistent", verdictAtApproval: "medium" }))
      .toMatchObject({ ok: false, error: "verdict-mismatch" });
    expect(recordApprovalMock).not.toHaveBeenCalled();
  });

  it.each([false, "medium", {}, null])("refuses a malformed re-adjudication intent %j", async readjudicate => {
    await setup(eligible);
    expect(await invoke(PERMISSIONS.userApprovalRecord, { ...payload, scope: "persistent", readjudicate }))
      .toMatchObject({ ok: false, error: "invalid-payload" });
    expect(recordApprovalMock).not.toHaveBeenCalled();
  });

  it("cannot convert a deny or a rule save into re-adjudication", async () => {
    await setup(eligible);
    for (const extra of [{ decision: "deny" }, { rule: { action: "allow", scope: "always" } }]) {
      expect(await invoke(PERMISSIONS.userApprovalRecord, { ...payload, scope: "persistent", ...extra }))
        .toMatchObject({ ok: false, error: "readjudication-unavailable" });
    }
    expect(recordApprovalMock).not.toHaveBeenCalled();
  });

  it("requires native user intent and the delivered card's exact sender", async () => {
    const { deps } = await setup(eligible);
    expect(await invoke(PERMISSIONS.userApprovalRecord, { ...payload, scope: "persistent", intent: {} }))
      .toMatchObject({ ok: false, error: "user-keyboard-required" });
    deps.approvalGate.canAccessRendererRequest.mockReturnValueOnce(false);
    expect(await invoke(PERMISSIONS.userApprovalRecord, { ...payload, scope: "persistent" })).toEqual(UNAUTHORIZED_FRAME);
    expect(recordApprovalMock).not.toHaveBeenCalled();
  });

  it("does not persist when live authority expires before the answer", async () => {
    const { deps } = await setup(eligible);
    deps.approvalGate.capturePendingRequestAuthority.mockReturnValueOnce({
      controller: { refresh: vi.fn(async () => false), isCurrent: vi.fn(() => true) },
      isWorkingDirectoryCurrent: vi.fn(() => true),
    });
    expect(await invoke(PERMISSIONS.userApprovalRecord, { ...payload, scope: "persistent" }))
      .toMatchObject({ ok: false, error: "no-such-request" });
    expect(recordApprovalMock).not.toHaveBeenCalled();
  });

  it("does not complete an approval receipt when re-adjudication persistence fails", async () => {
    const { deps } = await setup(eligible);
    recordApprovalMock.mockRejectedValueOnce(new Error("Approval storage refused the write"));
    expect(await invoke(PERMISSIONS.userApprovalRecord, { ...payload, scope: "persistent" }))
      .toMatchObject({ ok: false, error: "managed" });
    expect(deps.approvalGate.completeExactApprovalSave).not.toHaveBeenCalled();
    expect(deps.approvalGate.resolve).not.toHaveBeenCalled();
  });

  it("records a valid re-adjudicated grant when the log sink throws", async () => {
    const { deps } = await setup(eligible);
    const sink = watchPermissionEvents(() => { throw new Error("Log sink unavailable"); });
    onTestFinished(() => sink.mockRestore());
    expect(await invoke(PERMISSIONS.userApprovalRecord, { ...payload, scope: "persistent" }))
      .toEqual({ ok: true });
    expect(recordApprovalMock).toHaveBeenCalledOnce();
    expect(deps.approvalGate.completeExactApprovalSave).toHaveBeenCalledWith(expect.any(Object), expect.any(String), "persistent");
  });

  it("refuses deeply nested exact input before logging re-adjudication or recording a grant", async () => {
    let args: Record<string, unknown> = { value: "different past the nesting boundary" };
    for (let depth = 0; depth < 105; depth += 1) args = { nested: args };
    const { deps, events } = await setup({ ...eligible, snapshotArgs: args });
    expect(await invoke(PERMISSIONS.userApprovalRecord, { ...payload, scope: "persistent" }))
      .toMatchObject({ ok: false, error: "args-not-json" });
    expect(events).not.toContainEqual(expect.objectContaining({ event: "approval_readjudication" }));
    expect(recordApprovalMock).not.toHaveBeenCalled();
    expect(deps.approvalGate.beginExactApprovalSave).not.toHaveBeenCalled();
  });
});

describe("CRITICAL-2: user-approval-record HIGH verdict IPC enforcement", () => {
  it("refuses remembered answers when fresh controller authority is unavailable", async () => {
    const { deps } = await setup();
    deps.approvalGate.capturePendingRequestAuthority.mockReturnValueOnce({
      controller: { refresh: vi.fn(async () => false), isCurrent: vi.fn(() => true) },
      isWorkingDirectoryCurrent: vi.fn(() => true),
    });
    const result = await invoke(PERMISSIONS.userApprovalRecord, { requestId: "owner-changed", args: '{}', scope: "persistent", verdictAtApproval: "medium", nlJustification: null });
    expect(result).toMatchObject({ ok: false, error: "no-such-request" });
    expect(recordApprovalMock).not.toHaveBeenCalled();
    expect(deps.conversationLoop.permissionManager.addRulePersist).not.toHaveBeenCalled();
  });

  it("records a conservative HIGH display only when the live host snapshot permits persistence", async () => {
    await setup({ snapshotVerdict: "high", persistentAllowAllowed: true });
    const result = await invoke(PERMISSIONS.userApprovalRecord, {
      requestId: "req-unavailable-reviewer",
      args: '{"command":"ls"}',
      scope: "persistent",
      verdictAtApproval: "high",
      nlJustification: null,
    });
    expect(result).toMatchObject({ ok: true });
    expect(recordApprovalMock).toHaveBeenCalledWith("bash_run", '{"command":"ls"}', "user-keyboard",
      expect.objectContaining({ scope: "persistent", verdictAtApproval: "high" }), expect.objectContaining({ refresh: expect.any(Function), isCurrent: expect.any(Function) }));
  });

  it("records under the host-captured cache-key identity, never a renderer-supplied one", async () => {
    await setup({
      snapshotApprovalCacheKey: "web_fetch:web_fetch:host:a.example",
      snapshotApprovalMemory: {
        kind: "key",
        key: "web_fetch:origin-a",
        scope: { kind: "origin", origin: "https://a.example:443" },
      },
    });
    const result = await invoke(PERMISSIONS.userApprovalRecord, {
      requestId: "req-host-key",
      args: '{"command":"ls"}',
      scope: "session",
      verdictAtApproval: "medium",
      nlJustification: null,
      approvalCacheKey: "web_fetch:web_fetch:host:attacker.example",
    });
    expect(result).toMatchObject({ ok: true });
    expect(recordApprovalMock).toHaveBeenCalledWith("bash_run", '{"command":"ls"}', "user-keyboard",
      expect.objectContaining({
        approvalCacheKey: { key: "web_fetch:web_fetch:host:a.example", memoryKey: "web_fetch:origin-a" },
      }), expect.objectContaining({ refresh: expect.any(Function), isCurrent: expect.any(Function) }));
  });

  it.each(["session", "persistent", "global"] as const)("records a server tool approval at %s scope using only the host identity", async (scope) => {
    const key = 'mcp_catalog_update:["catalog","update"]';
    const memoryKey = 'mcp_catalog_update:{"executionPlan":null,"scope":{"kind":"mcp-tool","serverId":"catalog","toolName":"update"}}';
    await setup({ snapshotToolName: "mcp_catalog_update", snapshotSource: "mcp", snapshotApprovalCacheKey: key,
      snapshotApprovalMemory: { kind: "key", key: memoryKey, scope: { kind: "mcp-tool", serverId: "catalog", toolName: "update" } },
    });
    const result = await invoke(PERMISSIONS.userApprovalRecord, { requestId: "req-tool-scope", args: '{"forged":true}', scope, verdictAtApproval: "medium", nlJustification: null,
      approvalCacheKey: "forged", approvalMemory: { kind: "key", key: "forged", scope: { kind: "mcp-tool", serverId: "other", toolName: "delete" } },
    });
    expect(result).toMatchObject({ ok: true });
    expect(recordApprovalMock).toHaveBeenCalledWith("mcp_catalog_update", '{"command":"ls"}', "mcp", expect.objectContaining({ scope, approvalCacheKey: { key, memoryKey, scopeKind: "mcp-tool" } }), expect.objectContaining({ refresh: expect.any(Function), isCurrent: expect.any(Function) }));
  });

  it("keeps a stored exact denial of a server tool limited to its arguments", async () => {
    const key = 'mcp_catalog_update:["catalog","update"]';
    await setup({ snapshotToolName: "mcp_catalog_update", snapshotSource: "mcp", snapshotApprovalCacheKey: key,
      snapshotApprovalMemory: { kind: "key", key: 'mcp_catalog_update:{"executionPlan":null,"scope":{"kind":"mcp-tool","serverId":"catalog","toolName":"update"}}', scope: { kind: "mcp-tool", serverId: "catalog", toolName: "update" } },
    });
    const result = await invoke(PERMISSIONS.userApprovalRecord, { requestId: "req-tool-deny", args: '{"forged":true}', decision: "deny", scope: "persistent", verdictAtApproval: "medium", nlJustification: null });
    expect(result).toMatchObject({ ok: true });
    expect(recordApprovalMock).toHaveBeenCalledWith("mcp_catalog_update", '{"command":"ls"}', "mcp", expect.objectContaining({ decision: "deny", approvalCacheKey: { key } }), expect.objectContaining({ refresh: expect.any(Function), isCurrent: expect.any(Function) }));
  });

  it("refuses a persistent allow for a session-only browser scope and records it for the session", async () => {
    const browserMemory = {
      kind: "key" as const,
      key: "browser_click:origin-a",
      scope: { kind: "browser-origin" as const, origin: "https://a.example:443", tabOpener: "agent" as const, tabId: "tab-1", documentId: 1 },
    };
    await setup({ snapshotApprovalCacheKey: undefined, snapshotApprovalMemory: browserMemory });
    const persistent = await invoke(PERMISSIONS.userApprovalRecord, {
      requestId: "req-browser-persistent",
      args: '{"command":"ls"}',
      scope: "persistent",
      verdictAtApproval: "medium",
      nlJustification: null,
    });
    expect(persistent).toMatchObject({ ok: false, error: "session-only-scope" });
    expect(recordApprovalMock).not.toHaveBeenCalled();

    const session = await invoke(PERMISSIONS.userApprovalRecord, {
      requestId: "req-browser-session",
      args: '{"command":"ls"}',
      scope: "session",
      verdictAtApproval: "medium",
      nlJustification: null,
    });
    expect(session).toMatchObject({ ok: true });
    expect(recordApprovalMock).toHaveBeenCalledWith("bash_run", '{"command":"ls"}', "user-keyboard",
      expect.objectContaining({ scope: "session" }), expect.objectContaining({ refresh: expect.any(Function), isCurrent: expect.any(Function) }));
    // A browser session allow belongs to the root conversation, like a shell one.
    expect(recordApprovalMock).toHaveBeenCalledWith("bash_run", '{"command":"ls"}', "user-keyboard",
      expect.objectContaining({ sessionId: "conversation-1" }), expect.objectContaining({ refresh: expect.any(Function), isCurrent: expect.any(Function) }));
  });

  it("keeps a helper's allow with the conversation it works for", async () => {
    await setup({ snapshotSessionId: "helper-1", snapshotAnswerSessionId: "conversation-1" });
    expect(await invoke(PERMISSIONS.userApprovalRecord, { requestId: "req-helper", args: '{"command":"ls"}', scope: "session", verdictAtApproval: "medium", nlJustification: null }))
      .toMatchObject({ ok: true });
    expect(recordApprovalMock).toHaveBeenCalledExactlyOnceWith("bash_run", '{"command":"ls"}', "user-keyboard", expect.objectContaining({ sessionId: "conversation-1" }), expect.anything());
  });

  it("refuses a non-shell session approval whose request names no conversation", async () => {
    const browserMemory = {
      kind: "key" as const,
      key: "browser_click:origin-a",
      scope: { kind: "browser-origin" as const, origin: "https://a.example:443", tabOpener: "agent" as const, tabId: "tab-1", documentId: 1 },
    };
    await setup({ snapshotApprovalCacheKey: undefined, snapshotApprovalMemory: browserMemory, snapshotSessionId: null });
    const result = await invoke(PERMISSIONS.userApprovalRecord, {
      requestId: "req-browser-no-session",
      args: '{"command":"ls"}',
      scope: "session",
      verdictAtApproval: "medium",
      nlJustification: null,
    });
    expect(result).toMatchObject({ ok: false, error: "missing-session" });
    expect(recordApprovalMock).not.toHaveBeenCalled();
  });

  it("refuses to record a host key that carries no remembered-identity mode", async () => {
    await setup({ snapshotApprovalCacheKey: "web_fetch:web_fetch:host:a.example" });
    const result = await invoke(PERMISSIONS.userApprovalRecord, {
      requestId: "req-key-without-mode",
      args: '{"command":"ls"}',
      scope: "session",
      verdictAtApproval: "medium",
      nlJustification: null,
    });
    expect(result).toMatchObject({ ok: false, error: "managed", message: expect.stringMatching(/remembered-identity mode/) });
    expect(recordApprovalMock).not.toHaveBeenCalled();
  });

  it("does not accept a renderer claim that a non-recordable request can be remembered", async () => {
    await setup({ persistentAllowAllowed: false });
    const result = await invoke(PERMISSIONS.userApprovalRecord, {
      requestId: "req-one-shot",
      args: '{}',
      scope: "persistent",
      verdictAtApproval: "medium",
      persistentAllowAllowed: true,
      reviewerOutcome: "unavailable",
    });
    expect(result).toMatchObject({ ok: false, error: "one-shot-not-recordable" });
    expect(recordApprovalMock).not.toHaveBeenCalled();
  });

  it("requires a host-captured directory identity for every new allow", async () => {
    await setup({ persistentAllowAllowed: true, workingDirectoryIdentity: "" });
    const result = await invoke(PERMISSIONS.userApprovalRecord, {
      requestId: "missing-scope", args: '{}', scope: "persistent", verdictAtApproval: "medium",
    });
    expect(result).toMatchObject({ ok: false, error: "one-shot-not-recordable" });
    expect(recordApprovalMock).not.toHaveBeenCalled();
  });

  it("keeps an exact persistent rejection independent of the current directory", async () => {
    await setup({ workingDirectoryIdentity: "a".repeat(64) });
    const result = await invoke(PERMISSIONS.userApprovalRecord, {
      requestId: "req-global-exact-deny", args: '{}', decision: "deny",
      scope: "persistent", verdictAtApproval: "medium",
    });
    expect(result).toMatchObject({ ok: true });
    const entry = (recordApprovalMock.mock.calls as unknown as [string, string, string, Record<string, unknown>][])[0]?.[3];
    expect(entry).toMatchObject({ decision: "deny" });
    expect(entry).not.toHaveProperty("workingDirectoryIdentity");
    expect(entry).not.toHaveProperty("riskCeilingAtApproval");
  });

  it.each([
    ["session", null],
    ["session", "권한 감사 에이전트가 생성한 사유"],
    ["persistent", "권한 감사 에이전트가 생성한 사유"],
  ] as const)("rejects HIGH exact allow memory for %s scope regardless of justification", async (scope, nlJustification) => {
    await setup({ snapshotVerdict: "high" });

    const result = await invoke(PERMISSIONS.userApprovalRecord, {
      requestId: `req-high-${scope}-${nlJustification === null ? "none" : "reason"}`,
      toolName: "bash_run",
      args: '{"command":"rm -rf /tmp"}',
      source: "user-keyboard",
      scope,
      verdictAtApproval: "high",
      nlJustification,
    });

    expect(result).toMatchObject({ ok: false, error: "high-is-one-shot" });
    expect(recordApprovalMock).not.toHaveBeenCalled();
  });

  it("allows MEDIUM verdict with persistent scope (no HIGH restriction)", async () => {
    await setup();

    const result = await invoke(PERMISSIONS.userApprovalRecord, {
      requestId: "req-test-5",
      toolName: "bash_run",
      args: '{"command":"ls"}',
      source: "user-keyboard",
      scope: "persistent",
      verdictAtApproval: "medium",
      nlJustification: null,
    });

    expect(result).toMatchObject({ ok: true });
  });

  // Owner decision 2026-10-25: "Always allow everywhere" on an exact tool approval is a user-global record.
  it("records a global exact allow with no project, and only where the host permits remembering", async () => {
    await setup();
    const result = await invoke(PERMISSIONS.userApprovalRecord, {
      requestId: "req-global", args: '{"command":"ls"}', scope: "global", verdictAtApproval: "medium", nlJustification: null,
    });
    expect(result).toMatchObject({ ok: true });
    const entry = (recordApprovalMock.mock.calls[0] as unknown[])[3] as Record<string, unknown>;
    expect(entry).toMatchObject({ decision: "allow", scope: "global" });
    expect(entry).not.toHaveProperty("projectCwd");

    recordApprovalMock.mockClear();
    await setup({ persistentAllowAllowed: false });
    const refused = await invoke(PERMISSIONS.userApprovalRecord, {
      requestId: "req-global-refused", args: '{"command":"ls"}', scope: "global", verdictAtApproval: "medium", nlJustification: null,
    });
    expect(refused).toMatchObject({ ok: false });
    expect(recordApprovalMock).not.toHaveBeenCalled();
  });

  it("refuses a global allow for a session-only browser scope", async () => {
    await setup({ snapshotApprovalCacheKey: undefined, snapshotApprovalMemory: {
      kind: "key", key: "browser_click:origin-a",
      scope: { kind: "browser-origin", origin: "https://a.example:443", tabOpener: "agent", tabId: "tab-1", documentId: 1 },
    } });
    const result = await invoke(PERMISSIONS.userApprovalRecord, {
      requestId: "req-browser-global", args: '{"command":"ls"}', scope: "global", verdictAtApproval: "medium", nlJustification: null,
    });
    expect(result).toMatchObject({ ok: false, error: "session-only-scope" });
  });

  it("records a persistent exact deny without turning it into a HIGH approval", async () => {
    await setup({ snapshotArgs: { command: "rm build.tmp" }, snapshotVerdict: "high" });

    const result = await invoke(PERMISSIONS.userApprovalRecord, {
      requestId: "req-exact-deny",
      toolName: "renderer-spoofed-tool",
      args: '{"renderer":"spoofed"}',
      source: "plugin",
      decision: "deny",
      scope: "persistent",
      verdictAtApproval: "high",
      nlJustification: null,
    });

    expect(result).toMatchObject({ ok: true });
    expect(recordApprovalMock).toHaveBeenCalledWith(
      "bash_run",
      '{"command":"rm build.tmp"}',
      "user-keyboard",
      expect.objectContaining({ decision: "deny", scope: "persistent" }), expect.objectContaining({ refresh: expect.any(Function), isCurrent: expect.any(Function) }));
  });

  it("rejects a non-persistent exact deny", async () => {
    await setup();
    const result = await invoke(PERMISSIONS.userApprovalRecord, {
      requestId: "req-exact-deny-session",
      toolName: "bash_run",
      args: '{"command":"ls"}',
      source: "user-keyboard",
      decision: "deny",
      scope: "session",
      verdictAtApproval: "medium",
      nlJustification: null,
    });
    expect(result).toMatchObject({ ok: false, error: "deny-requires-persistent-scope" });
    expect(recordApprovalMock).not.toHaveBeenCalled();
  });

  it("rejects a one-shot approval record at the Host boundary", async () => {
    await setup({ durableApprovalRecordAllowed: false });

    const result = await invoke(PERMISSIONS.userApprovalRecord, {
      requestId: "req-one-shot",
      toolName: "portal_checkin_write",
      args: '{"operation":"clock"}',
      source: "plugin",
      scope: "session",
      verdictAtApproval: "medium",
      nlJustification: null,
    });

    expect(result).toMatchObject({
      ok: false,
      error: "one-shot-not-recordable",
    });
    expect(recordApprovalMock).not.toHaveBeenCalled();
  });

  it("ignores spoofed renderer args and records the host-bound input", async () => {
    await setup({ snapshotVerdict: "low" });

    const result = await invoke(PERMISSIONS.userApprovalRecord, {
      requestId: "req-test-6",
      toolName: "bash_run",
      args: "not valid json",
      source: "user-keyboard",
      scope: "session",
      verdictAtApproval: "low",
    });

    expect(result).toMatchObject({ ok: true });
    expect(recordApprovalMock).toHaveBeenCalledWith(
      "bash_run",
      '{"command":"ls"}',
      "user-keyboard",
      expect.objectContaining({ decision: "allow" }), expect.objectContaining({ refresh: expect.any(Function), isCurrent: expect.any(Function) }));
  });

  it("rejects a renderer attempt to downgrade the host verdict", async () => {
    await setup({ snapshotVerdict: "high" });

    const result = await invoke(PERMISSIONS.userApprovalRecord, {
      requestId: "req-verdict-downgrade",
      toolName: "bash_run",
      args: '{"command":"rm -rf build"}',
      source: "user-keyboard",
      scope: "persistent",
      verdictAtApproval: "medium",
      nlJustification: null,
    });

    expect(result).toMatchObject({ ok: false, error: "verdict-mismatch" });
    expect(recordApprovalMock).not.toHaveBeenCalled();
  });

  it("rejects a non-object host-bound input with args-not-object error", async () => {
    await setup({ snapshotArgs: "just a string", snapshotVerdict: "low" });

    const result = await invoke(PERMISSIONS.userApprovalRecord, {
      requestId: "req-test-7",
      toolName: "bash_run",
      args: '{"renderer":"cannot-replace-host-input"}',
      source: "user-keyboard",
      scope: "session",
      verdictAtApproval: "low",
    });

    expect(result).toMatchObject({
      ok: false,
      error: "args-not-object",
    });
    expect(recordApprovalMock).not.toHaveBeenCalled();
  });
});

// These channels changed the host's permission state, so they must refuse anything that is not the host renderer. A plugin UI shell is also a `file://` frame; the base `validateSender` accepts it; so the stronger
// `validateHostRendererSender` is what actually turns it away. A frameless event (Electron nulls `senderFrame` once the sending frame is destroyed or navigated away between `invoke` and handler execution) is refused too: an unprovable sender is not a trusted one.

describe("state-mutating permission channels refuse non-host frames", () => {
  const MUTATING: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
    [PERMISSIONS.setMode, { mode: "auto", intent: USER_INTENT }],
    [PERMISSIONS.addRule, { pattern: "write_file:path:/tmp/a.md", action: "allow", intent: USER_INTENT }],
    [PERMISSIONS.removeRule, { pattern: "write_file:path:/tmp/a.md", action: "allow", intent: USER_INTENT }],
    [PERMISSIONS.removeScopedRule, { pattern: "Bash(ls *)", action: "allow", scope: "user", intent: USER_INTENT }],
    [PERMISSIONS.approvalRespond, { requestId: "approval-1", choice: "allow-once" }],
    [PERMISSIONS.policySet, { patch: { requireExplicitApproval: false }, intent: USER_INTENT }],
    [PERMISSIONS.egressGrantRevoke, { scope: "always", host: "github.com", port: 443, intent: USER_INTENT }],
    [PERMISSIONS.upstreamProxySet, { mode: "system", intent: USER_INTENT }],
    [
      PERMISSIONS.userApprovalRecord,
      {
        requestId: "req-frame-guard",
        toolName: "bash_run",
        args: '{"command":"echo hi"}',
        source: "user-keyboard",
        scope: "session",
        verdictAtApproval: "low",
        intent: USER_INTENT,
      },
    ],
  ];

  it.each(MUTATING)("%s refuses a isolated app-resource frame", async (channel, payload) => {
    const { deps, permissionManager } = await setup();

    const result = await invokeRegisteredHandlerWithEvent(handlers, channel, isolatedAppFrameEvent(), payload);

    expect(result).toEqual(UNAUTHORIZED_FRAME);
    expect(permissionManager.setModePersist).not.toHaveBeenCalled();
    expect(permissionManager.addAlwaysAllowedPersist).not.toHaveBeenCalled();
    expect(permissionManager.removeRule).not.toHaveBeenCalled();
    expect(recordApprovalMock).not.toHaveBeenCalled();
    expect(deps.approvalGate.resolve).not.toHaveBeenCalled();
  });

  it.each(MUTATING)("%s refuses an event whose sender frame is gone", async (channel, payload) => {
    const { permissionManager } = await setup();

    const result = await invokeRegisteredHandlerWithEvent(handlers, channel, framelessEvent(), payload);

    expect(result).toEqual(UNAUTHORIZED_FRAME);
    expect(permissionManager.setModePersist).not.toHaveBeenCalled();
    expect(permissionManager.addAlwaysAllowedPersist).not.toHaveBeenCalled();
    expect(recordApprovalMock).not.toHaveBeenCalled();
  });

  it("every channel of the domain refuses a foreign frame before anything reaches the core", async () => {
    await setup();
    const { registerPermissionJudgeHandlers } = await import("../permission-judge.js");
    registerPermissionJudgeHandlers({} as never);
    const { LoopbackTransport } = await import("../../../core-protocol/loopback-transport.js");
    const frames = vi.spyOn(LoopbackTransport.prototype, "send");
    try {
      expect(handlers.size).toBeGreaterThan(30);
      for (const channel of handlers.keys()) {
        const reply = await invokeRegisteredHandlerWithEvent(handlers, channel, isolatedAppFrameEvent(), { rawArgs: "list", intent: USER_INTENT });
        expect(reply, channel).toMatchObject({ error: "unauthorized-frame" });
      }
      expect(frames).not.toHaveBeenCalled();
    } finally { frames.mockRestore(); }
  });

  it("sandboxCapability, a read, refuses the same frames as its neighbours", async () => {
    await setup();
    for (const event of [isolatedAppFrameEvent(), framelessEvent()]) {
      expect(await invokeRegisteredHandlerWithEvent(handlers, PERMISSIONS.sandboxCapability, event, undefined)).toEqual(UNAUTHORIZED_FRAME);
    }
  });

  it("still accepts the host renderer frame on the same channels", async () => {
    useOwnedAveHome();
    const { permissionManager } = await setup();

    const result = await invokeRegisteredHandlerWithEvent(handlers,
      PERMISSIONS.setMode,
      hostFrameEvent(),
      { mode: "auto", intent: USER_INTENT },
    );

    expect(result).toEqual({ ok: true, mode: "auto" });
    expect(permissionManager.setModePersist).toHaveBeenCalledWith("auto");
  });
});


describe("rules recorded from live approval cards", () => {
  // Owner 2026-10-25 (unified approval card): the renderer names the choice's action and scope and, only when edited, the rule text; the host validates it against the card's own grammar and the live request.
  const exactRule = "Bash(printf %s ready)";
  const body = { requestId: "live-shell", args: "{}", scope: "persistent", decision: "allow", verdictAtApproval: "medium", nlJustification: null, rule: { action: "allow", scope: "project" } };
  const shellRule = { dialect: "bash" as const, exactRule, denyRule: exactRule, denyAllowed: true, projectCwd: "/srv/project", projectRoot: "/srv/project", persistentAllowed: true, sessionAllowed: true };
  const shellRuleProjectRoot = { path: shellRule.projectRoot, markerPath: null, directory: { realpath: shellRule.projectRoot, dev: 1n, ino: 2n } };
  const live = { shellRule, shellRuleProjectRoot, snapshotArgs: { command: "printf %s ready" } };
  const projectScope = { kind: "project", projectCwd: shellRule.projectCwd, expectedProjectRoot: shellRuleProjectRoot };
  const pm = (deps: Awaited<ReturnType<typeof setup>>["deps"]) => deps.conversationLoop.permissionManager;

  it("writes only the host's exact project rule and never also records an exact decision", async () => {
    const { deps, events } = await setup(live);
    const result = await invoke(PERMISSIONS.userApprovalRecord, { ...body, projectCwd: "/different/project" });
    expect(result).toEqual({ ok: true });
    expect(pm(deps).addRulePersist).toHaveBeenCalledWith({ pattern: exactRule, action: "allow" }, projectScope, expect.objectContaining({ refresh: expect.any(Function), isCurrent: expect.any(Function) }));
    expect(recordApprovalMock).not.toHaveBeenCalled();
    expect(events).toContainEqual(expect.objectContaining({ event: "approval_remembered", store: "rules",
      decision: "allow", scope: "project", edited: false }));
    expect(JSON.stringify(events)).not.toContain(exactRule);
  });

  it("persists a valid card rule when the log sink throws", async () => {
    const { deps } = await setup(live);
    const sink = watchPermissionEvents(() => { throw new Error("Log sink unavailable"); });
    onTestFinished(() => sink.mockRestore());
    expect(await invoke(PERMISSIONS.userApprovalRecord, body)).toEqual({ ok: true });
    expect(pm(deps).addRulePersist).toHaveBeenCalledOnce();
    expect(deps.approvalGate.completeApprovalRuleSave).toHaveBeenCalledWith(
      deps.approvalGate.beginApprovalRuleSave.mock.results[0].value, expect.any(String), "project",
    );
  });

  it("writes the exact rule to the user-global rules for Always allow everywhere", async () => {
    const { deps } = await setup(live);
    expect(await invoke(PERMISSIONS.userApprovalRecord, { ...body, rule: { action: "allow", scope: "always" } })).toEqual({ ok: true });
    expect(pm(deps).addRulePersist).toHaveBeenCalledWith({ pattern: exactRule, action: "allow" }, { kind: "user" }, expect.objectContaining({ refresh: expect.any(Function), isCurrent: expect.any(Function) }));
  });

  it("holds the rule for Allow for session in the conversation, never on disk", async () => {
    const { deps } = await setup(live);
    expect(await invoke(PERMISSIONS.userApprovalRecord, { ...body, scope: "session", rule: { action: "allow", scope: "session" } })).toEqual({ ok: true });
    expect(pm(deps).addSessionRule).toHaveBeenCalledWith("conversation-1", exactRule, undefined);
    expect(pm(deps).addRulePersist).not.toHaveBeenCalled();
    expect(recordApprovalMock).not.toHaveBeenCalled();
  });

  it("stores an edited exact rule in canonical spelling without a warning", async () => {
    const { deps } = await setup(live);
    expect(await invoke(PERMISSIONS.userApprovalRecord, { ...body, rule: { action: "allow", scope: "always", pattern: "  Bash(printf  %s ready) " } })).toEqual({ ok: true });
    expect(pm(deps).addRulePersist).toHaveBeenCalledWith({ pattern: exactRule, action: "allow" }, { kind: "user" }, expect.objectContaining({ refresh: expect.any(Function), isCurrent: expect.any(Function) }));
  });

  it("stores an edited wildcard allow and warns about its broader scope", async () => {
    const { deps, events } = await setup(live);
    expect(await invoke(PERMISSIONS.userApprovalRecord, { ...body, rule: { action: "allow", scope: "project", pattern: "Bash(printf %s *)" } }))
      .toEqual({ ok: true, warning: "wildcard-allow-broader-scope" });
    expect(pm(deps).addRulePersist).toHaveBeenCalledWith({ pattern: "Bash(printf %s *)", action: "allow" }, projectScope, expect.objectContaining({ refresh: expect.any(Function), isCurrent: expect.any(Function) }));
    expect(events).toContainEqual(expect.objectContaining({ event: "approval_remembered", edited: true }));
  });

  it.each([
    ["Bash(git push)", "rule-does-not-match"],
    ["PowerShell(printf %s ready)", "rule-does-not-match"],
    ["Network(example.com)", "rule-does-not-match"],
    ["Bash(git status; rm -rf /)", "invalid-rule"],
    ["printf %s ready", "invalid-rule"],
    ["Bash(*)", "invalid-rule"],
  ])("refuses an edited allow %s that is not this card's rule for this command (%s)", async (pattern, error) => {
    const { deps } = await setup(live);
    expect(await invoke(PERMISSIONS.userApprovalRecord, { ...body, rule: { action: "allow", scope: "project", pattern } })).toMatchObject({ ok: false, error });
    expect(pm(deps).addRulePersist).not.toHaveBeenCalled();
  });

  it("saves Always deny as the host's exact deny rule, user-global", async () => {
    const { deps } = await setup(live);
    expect(await invoke(PERMISSIONS.userApprovalRecord, { ...body, decision: "deny", rule: { action: "deny", scope: "always" } })).toEqual({ ok: true });
    expect(pm(deps).addRulePersist).toHaveBeenCalledWith({ pattern: exactRule, action: "deny" }, { kind: "user" }, expect.objectContaining({ refresh: expect.any(Function), isCurrent: expect.any(Function) }));
    expect(recordApprovalMock).not.toHaveBeenCalled();
  });

  it("saves an edited wildcard deny with no warning", async () => {
    const { deps } = await setup(live);
    expect(await invoke(PERMISSIONS.userApprovalRecord, { ...body, decision: "deny", rule: { action: "deny", scope: "always", pattern: "Bash(printf *)" } })).toEqual({ ok: true });
    expect(pm(deps).addRulePersist).toHaveBeenCalledWith({ pattern: "Bash(printf *)", action: "deny" }, { kind: "user" }, expect.objectContaining({ refresh: expect.any(Function), isCurrent: expect.any(Function) }));
  });

  it("keeps a narrowing Git deny saveable when the command has no allow proof", async () => {
    const { deps } = await setup({ ...live, snapshotArgs: { command: "git status --short" }, shellRule: {
      ...shellRule, denyRule: "Bash(git status --short)", exactRule: null, persistentAllowed: false, sessionAllowed: false,
    } });
    expect(await invoke(PERMISSIONS.userApprovalRecord, { ...body, decision: "deny", rule: {
      action: "deny", scope: "always", pattern: "Bash(git *)",
    } })).toEqual({ ok: true });
    expect(pm(deps).addRulePersist).toHaveBeenCalledWith({ pattern: "Bash(git *)", action: "deny" }, { kind: "user" }, expect.objectContaining({ refresh: expect.any(Function), isCurrent: expect.any(Function) }));
  });

  it("asks for an edited rule when Always deny has no derived one", async () => {
    const { deps } = await setup({ ...live, shellRule: { ...shellRule, denyRule: null } });
    expect(await invoke(PERMISSIONS.userApprovalRecord, { ...body, decision: "deny", rule: { action: "deny", scope: "always" } })).toMatchObject({ ok: false, error: "rule-required" });
    expect(pm(deps).addRulePersist).not.toHaveBeenCalled();
  });

  it.each([
    [{ action: "allow", scope: "project", extra: true }, "persistent", "allow"],
    [{ action: "allow", scope: "user" }, "persistent", "allow"],
    [{ action: "allow", scope: "workspace" }, "persistent", "allow"],
    [{ action: "allow", scope: "conversation" }, "session", "allow"],
    [{ action: "allow", scope: "session" }, "persistent", "allow"],
    [{ action: "allow", scope: "always" }, "session", "allow"],
    [{ scope: "project" }, "persistent", "allow"],
    [{ action: "allow", scope: "project", pattern: 7 }, "persistent", "allow"],
    [{ action: "deny", scope: "project" }, "persistent", "deny"],
    [{ action: "deny", scope: "always" }, "persistent", "allow"],
    [{ action: "allow", scope: "always" }, "persistent", "deny"],
    [{}, "persistent", "allow"],
  ])("refuses an unknown, incomplete or mismatched rule save: %j (%s, %s)", async (rule, scope, decision) => {
    const { deps } = await setup(live);
    expect(await invoke(PERMISSIONS.userApprovalRecord, { ...body, scope, decision, rule })).toMatchObject({ ok: false, error: "invalid-rule" });
    expect(pm(deps).addRulePersist).not.toHaveBeenCalled();
    expect(pm(deps).addSessionRule).not.toHaveBeenCalled();
    expect(recordApprovalMock).not.toHaveBeenCalled();
  });

  it("refuses a derived rule that no longer decides the live command", async () => {
    await setup({ ...live, shellRule: { ...shellRule, exactRule: "Bash(git push)" } });
    expect(await invoke(PERMISSIONS.userApprovalRecord, body)).toMatchObject({ ok: false, error: "rule-does-not-match" });
  });

  it("reports a storage failure apart from an invalid rule", async () => {
    const { deps, events } = await setup(live);
    pm(deps).addRulePersist.mockRejectedValueOnce(new Error("permissions.json is corrupt"));
    expect(await invoke(PERMISSIONS.userApprovalRecord, body)).toMatchObject({ ok: false, error: "rule-save-failed", message: "permissions.json is corrupt" });
    expect(events).not.toContainEqual(expect.objectContaining({ event: "approval_remembered" }));
  });

  it.each(["session", "project", "always"])("refuses an allow at %s when the host offered no saveable rule, edited or not", async (ruleScope) => {
    const { deps } = await setup({ ...live, shellRule: { ...shellRule, exactRule: null, persistentAllowed: false, sessionAllowed: false } });
    const record = { ...body, scope: ruleScope === "session" ? "session" : "persistent" };
    expect(await invoke(PERMISSIONS.userApprovalRecord, { ...record, rule: { action: "allow", scope: ruleScope } })).toMatchObject({ ok: false, error: "one-shot-not-recordable" });
    expect(await invoke(PERMISSIONS.userApprovalRecord, { ...record, rule: { action: "allow", scope: ruleScope, pattern: exactRule } })).toMatchObject({ ok: false, error: "one-shot-not-recordable" });
    expect(pm(deps).addRulePersist).not.toHaveBeenCalled();
    expect(pm(deps).addSessionRule).not.toHaveBeenCalled();
  });

  it.each(["git status --short", "make build"])("cannot repair the unproven live tool %s with an edited allow", async (command) => {
    const { deps } = await setup({ ...live, snapshotArgs: { command }, shellRule: {
      ...shellRule, exactRule: null, persistentAllowed: false, sessionAllowed: false,
    } });
    for (const ruleScope of ["session", "project", "always"] as const) {
      const scope = ruleScope === "session" ? "session" : "persistent";
      expect(await invoke(PERMISSIONS.userApprovalRecord, { ...body, scope, rule: {
        action: "allow", scope: ruleScope, pattern: `Bash(${command})`,
      } })).toMatchObject({ ok: false, error: "one-shot-not-recordable" });
    }
    expect(pm(deps).addRulePersist).not.toHaveBeenCalled();
    expect(pm(deps).addSessionRule).not.toHaveBeenCalled();
    expect(recordApprovalMock).not.toHaveBeenCalled();
  });

  it("refuses Allow for session without a conversation", async () => {
    const { deps } = await setup({ ...live, snapshotSessionId: null, shellRule: { ...shellRule, sessionAllowed: false } });
    expect(await invoke(PERMISSIONS.userApprovalRecord, { ...body, scope: "session", rule: { action: "allow", scope: "session" } })).toMatchObject({ ok: false, error: "one-shot-not-recordable" });
    expect(pm(deps).addSessionRule).not.toHaveBeenCalled();
  });

  describe("network host rules", () => {
    const egress = { host: "api.example.com", port: 443, network: "public" as const, rule: "Network(api.example.com:443)", projectCwd: "/srv/project", scopes: ["once", "session", "project", "always"] as const };
    const networkBody = { ...body, decision: "deny", rule: { action: "deny", scope: "always" } };

    it("saves Always deny as the host's exact host rule", async () => {
      const { deps } = await setup({ egress: { ...egress, scopes: [...egress.scopes] } });
      expect(await invoke(PERMISSIONS.userApprovalRecord, networkBody)).toEqual({ ok: true });
      expect(pm(deps).addRulePersist).toHaveBeenCalledWith({ pattern: "Network(api.example.com:443)", action: "deny" }, { kind: "user" }, expect.objectContaining({ refresh: expect.any(Function), isCurrent: expect.any(Function) }));
    });

    // A host rule decides only a sandboxed command's connections, so a wildcard one carries the same warning as a wildcard shell allow.
    it("saves an edited wildcard host allow for the project, with the sandboxed-only warning", async () => {
      const { deps } = await setup({ egress: { ...egress, scopes: [...egress.scopes] } });
      expect(await invoke(PERMISSIONS.userApprovalRecord, { ...body, rule: { action: "allow", scope: "project", pattern: "Network(*.example.com)" } })).toEqual({ ok: true, warning: "wildcard-allow-sandboxed-only" });
      expect(pm(deps).addRulePersist).toHaveBeenCalledWith({ pattern: "Network(*.example.com)", action: "allow" }, { kind: "project", projectCwd: "/srv/project" }, expect.objectContaining({ refresh: expect.any(Function), isCurrent: expect.any(Function) }));
    });

    it.each([
      ["Network(other.test)", "rule-does-not-match"],
      ["Network(api.example.com:80)", "rule-does-not-match"],
      ["Bash(curl api.example.com)", "rule-does-not-match"],
      ["Network(API.example.com)", "invalid-rule"],
    ])("refuses an edited host rule %s that does not name this destination (%s)", async (pattern, error) => {
      const { deps } = await setup({ egress: { ...egress, scopes: [...egress.scopes] } });
      expect(await invoke(PERMISSIONS.userApprovalRecord, { ...networkBody, rule: { action: "deny", scope: "always", pattern } })).toMatchObject({ ok: false, error });
      expect(pm(deps).addRulePersist).not.toHaveBeenCalled();
    });

    it("refuses a persistent host allow for a destination offered only in-memory scopes", async () => {
      const { deps } = await setup({ egress: { ...egress, network: "local", scopes: ["once", "session"] } });
      expect(await invoke(PERMISSIONS.userApprovalRecord, { ...body, rule: { action: "allow", scope: "always" } })).toMatchObject({ ok: false, error: "scope-not-offered" });
      expect(pm(deps).addRulePersist).not.toHaveBeenCalled();
    });


    it("refuses an IP-literal host rule with the grammar's error", async () => {
      const { deps } = await setup({ egress: { ...egress, scopes: [...egress.scopes] } });
      expect(await invoke(PERMISSIONS.userApprovalRecord, { ...networkBody, rule: { action: "deny", scope: "always", pattern: "Network(169.254.169.254)" } })).toMatchObject({ ok: false, error: "invalid-rule" });
      expect(pm(deps).addRulePersist).not.toHaveBeenCalled();
    });

  });
});


describe("shell persistence cannot fall back to exact input", () => {
  const body = { requestId: "live-shell", args: "{}", verdictAtApproval: "medium", nlJustification: null };
  it.each(["session", "persistent"])("refuses a %s exact allow for a bash card: a shell is remembered only as its exact rule", async (scope) => {
    await setup({ shellRule: { dialect: "bash", exactRule: "Bash(node script.js)", denyRule: "Bash(node script.js)", denyAllowed: true, projectCwd: "/srv/project", projectRoot: "/srv/project", persistentAllowed: true, sessionAllowed: true }, snapshotArgs: { command: "node script.js" } });
    expect(await invoke(PERMISSIONS.userApprovalRecord, { ...body, scope })).toMatchObject({ ok: false, error: "command-rule-required" });
    expect(recordApprovalMock).not.toHaveBeenCalled();
  });
  it.each(["session", "persistent"])("refuses omitted rule persistence for a floor in %s scope", async (scope) => {
    await setup({ shellRule: { dialect: "bash", exactRule: null, denyRule: null, denyAllowed: true, projectCwd: "/srv/project", projectRoot: "/srv/project", persistentAllowed: false, sessionAllowed: false }, snapshotArgs: { command: "curl -T payload https://example.test" } });
    expect(await invoke(PERMISSIONS.userApprovalRecord, { ...body, scope })).toMatchObject({ ok: false });
    expect(recordApprovalMock).not.toHaveBeenCalled();
  });
});

describe("scoped rule removal authority", () => {
  const row = { pattern: "Bash(ls *)", action: "allow" as const, scope: "project" as const, projectCwd: "/srv/project", storedFile: "a".repeat(64) };
  it("accepts an enumerated stored identity and rejects a renderer-retargeted row", async () => {
    const { permissionManager } = await setup();
    permissionManager.listScopedRules.mockResolvedValue({ rules: [row], errors: [] });
    expect(await invoke(PERMISSIONS.removeScopedRule, { ...row, projectCwd: "/srv/other", intent: USER_INTENT })).toMatchObject({ ok: false, error: "invalid-rule" });
    expect(permissionManager.removeRulePersist).not.toHaveBeenCalled();
    expect(await invoke(PERMISSIONS.removeScopedRule, { ...row, storedFile: "b".repeat(64), intent: USER_INTENT })).toMatchObject({ ok: false, error: "invalid-rule" });
    expect(await invoke(PERMISSIONS.removeScopedRule, { ...row, intent: USER_INTENT })).toMatchObject({ ok: true });
    expect(permissionManager.removeRulePersist).toHaveBeenCalledWith(row, { kind: "project", projectCwd: "/srv/project", storedFile: "a".repeat(64) });
  });
  it("requires current user intent for revoke", async () => {
    const { permissionManager } = await setup();
    expect(await invoke(PERMISSIONS.removeScopedRule, row)).toMatchObject({ ok: false, error: "user-keyboard-required" });
    expect(permissionManager.removeRulePersist).not.toHaveBeenCalled();
  });
});


it("revokes a host-enumerated source-scoped rule without dropping its source", async () => {
  const { permissionManager } = await setup();
  const row = { pattern: "custom_tool", action: "deny" as const, scope: "user" as const, source: "plugin" };
  permissionManager.listScopedRules.mockResolvedValue({ rules: [row], errors: [] });
  expect(await invoke(PERMISSIONS.removeScopedRule, { ...row, intent: USER_INTENT })).toMatchObject({ ok: true });
  expect(permissionManager.removeRulePersist).toHaveBeenCalledWith(row, { kind: "user" });
});

it("revokes a remembered browser grant through Permissions during connect before any HTTP bytes", async () => {
  const store = await vi.importActual<typeof import("../../../permissions/user-approval-store.js")>("../../../permissions/user-approval-store.js");
  const { BrowserSitePermissions } = await import("../../../permissions/browser-site-permissions.js");
  const { createPinnedFetch } = await import("../../../marketplace/net/pinned-fetch.js");
  const { createServer } = await import("node:net");
  const sites = new BrowserSitePermissions();
  const sessionId = "revoke-on-connect";
  const revoked = vi.fn();
  const stop = sites.onRevoked(revoked);
  const server = createServer();
  let bytes = 0;
  try {
    await setup();
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("missing test address");
    const origin = `http://app.example:${address.port}`;
    await store.recordApproval("web_fetch", "{}", "builtin", {
      scope: "session", verdictAtApproval: "low", nlJustification: null, sessionId,
      approvalCacheKey: { memoryKey: `web_fetch:${JSON.stringify({ scope: { kind: "origin", origin }, executionPlan: null })}` },
    });
    const row = store.listSessionApprovals().find(item => item.sessionId === sessionId);
    expect(sites.hasExactOriginGrant(sessionId, origin)).toBe(true);
    if (!row) throw new Error("missing test setup");
    let result: unknown;
    server.once("connection", socket => {
      socket.on("data", chunk => { bytes += chunk.length; socket.destroy(); });
      socket.on("error", () => {});
    });
    const fetch = createPinnedFetch({
      lookup: async () => {
        result = invoke(PERMISSIONS.userApprovalRevoke, { key: row.key, intent: USER_INTENT });
        return ["127.0.0.1"];
      },
      beforeRequest: () => {
        if (!sites.hasExactOriginGrant(sessionId, origin)) throw new Error("grant revoked");
      },
    });
    await expect(fetch(origin, {}, () => ["127.0.0.1"])).rejects.toThrow("grant revoked");
    expect(await result).toMatchObject({ ok: true });
    expect(revoked).toHaveBeenCalledWith(sessionId, origin);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    stop();
    store.dropSessionApprovals(sessionId);
  }
  expect(bytes).toBe(0);
});

it("lists and revokes in-memory sessions through IPC while the persistent file stays corrupt", async () => {
  const home = mkdtempSync(join(tmpdir(), "ave-session-list-"));
  vi.stubEnv("AVE_HOME", home);
  const store = await vi.importActual<typeof import("../../../permissions/user-approval-store.js")>("../../../permissions/user-approval-store.js");
  store.__resetSessionStoreForTest();
  try {
    await setup();
    await store.recordApproval("bash", "{}", "builtin", { scope: "session", verdictAtApproval: "low", nlJustification: null, sessionId: "live-conversation" });
    mkdirSync(join(home, "permissions"));
    const path = join(home, "permissions", "user-approvals.json");
    writeFileSync(path, "{broken");
    await expect(invoke(PERMISSIONS.userApprovalList)).rejects.toThrow(`Saved approvals file ${path} is corrupt`);
    const rows = await invoke(PERMISSIONS.userApprovalList, { scope: "session" }) as Awaited<ReturnType<typeof store.listApprovals>>;
    expect(rows).toEqual([expect.objectContaining({ sessionId: "live-conversation", scope: "session" })]);
    expect(await invoke(PERMISSIONS.userApprovalRevoke, { key: rows[0].key, intent: USER_INTENT })).toMatchObject({ ok: true });
    expect(await invoke(PERMISSIONS.userApprovalList, { scope: "session" })).toEqual([]);
    expect(readFileSync(path, "utf8")).toBe("{broken");
  } finally {
    store.__resetSessionStoreForTest();
    vi.unstubAllEnvs();
    cleanupTmpDir(home);
  }
});

describe("shell egress grants in Settings", () => {
  it("passes an egress-host answer's scope through to the gate unchanged", async () => {
    const { deps, appWindows } = await setup();
    const sender = appWindows[0].webContents;
    const frame = { url: "file:///application/index.html" };
    Object.assign(sender, { mainFrame: frame });
    const decision = { requestId: "egress-1", choice: "allow-once", egressScope: "workspace", nonce: "n", hmac: "h" };
    await handlers.get(PERMISSIONS.approvalRespond)!({ sender, senderFrame: frame }, decision);
    // The answering window goes to the gate: a terminal tab's ask is answered only from the window that owns the tab.
    expect(deps.approvalGate.resolveWithFreshIdentity).toHaveBeenCalledWith("egress-1", decision, { surface: testSurface(sender), frame: "main" }, expect.any(AbortSignal));
  });

  it("passes an extension-start card's per-start answers through to the gate, and refuses a malformed set before it", async () => {
    const { deps, appWindows } = await setup();
    const sender = appWindows[0].webContents;
    const frame = { url: "file:///application/index.html" };
    Object.assign(sender, { mainFrame: frame });
    const decision = { requestId: "starts-1", choice: "allow-once", extensionStartChoices: { "row-1": "yes", "row-2": "no" }, nonce: "n", hmac: "h" };
    const respond = handlers.get(PERMISSIONS.approvalRespond);
    await respond?.({ sender, senderFrame: frame }, decision);
    expect(deps.approvalGate.resolveWithFreshIdentity).toHaveBeenCalledExactlyOnceWith("starts-1", decision, { surface: testSurface(sender), frame: "main" }, expect.any(AbortSignal));
    for (const extensionStartChoices of [["yes"], "yes", { "row-1": "always" }, { "row-1": true }, null]) {
      expect(await respond?.({ sender, senderFrame: frame }, { ...decision, extensionStartChoices }))
        .toMatchObject({ ok: false, error: "invalid-payload" });
    }
    // One start's answer on its own is the remote surface's form; the desktop card answers every start at once.
    expect(await respond?.({ sender, senderFrame: frame }, { ...decision, extensionStartRow: "row-1" })).toMatchObject({ ok: false, error: "invalid-payload" });
    expect(deps.approvalGate.resolveWithFreshIdentity).toHaveBeenCalledTimes(1);
  });

  it("lists persistent grants, and reports an unreadable store as an error", async () => {
    await setup();
    const grant = { scope: "always", host: "github.com", port: 443, grantedAt: "2026-10-19T00:00:00.000Z" };
    egressRuntimeMock.listEgressGrants.mockResolvedValueOnce([grant]);
    expect(await invoke(PERMISSIONS.egressGrantsList)).toEqual({ ok: true, grants: [grant] });
    egressRuntimeMock.listEgressGrants.mockRejectedValueOnce(new Error("grant file is not valid"));
    expect(await invoke(PERMISSIONS.egressGrantsList)).toEqual({
      ok: false, error: "egress-grant-store-unreadable", message: "grant file is not valid",
    });
  });

  it("revokes exactly the named grant, closes what it let through, and logs the outcome", async () => {
    const { events } = await setup();
    egressRuntimeMock.revokeEgressGrant.mockResolvedValueOnce({ removed: true, closed: 2 });
    expect(await invoke(PERMISSIONS.egressGrantRevoke, {
      scope: "project", origin: "shell", projectRoot: "/work/project", host: "pypi.org", port: 443, intent: USER_INTENT,
    })).toEqual({ ok: true });
    expect(egressRuntimeMock.revokeEgressGrant).toHaveBeenCalledWith({
      scope: "project", origin: "shell", projectRoot: "/work/project", host: "pypi.org", port: 443,
    });
    expect(events).toContainEqual(expect.objectContaining({ event: "egress_grant_revoked", scope: "project", removed: true, closed: 2 }));
    expect(await invoke(PERMISSIONS.egressGrantRevoke, {
      scope: "always", origin: "terminal", host: "pypi.org", port: 443, intent: USER_INTENT,
    })).toEqual({ ok: true });
    expect(egressRuntimeMock.revokeEgressGrant).toHaveBeenLastCalledWith({ scope: "always", origin: "terminal", host: "pypi.org", port: 443 });
    expect(await invoke(PERMISSIONS.egressGrantRevoke, {
      scope: "session", sessionId: "session-1", host: "pypi.org", port: 443, intent: USER_INTENT,
    })).toEqual({ ok: true });
    expect(egressRuntimeMock.revokeEgressGrant).toHaveBeenLastCalledWith({ scope: "session", sessionId: "session-1", host: "pypi.org", port: 443 });
    egressRuntimeMock.revokeEgressGrant.mockResolvedValueOnce({ removed: false, closed: 0 });
    expect(await invoke(PERMISSIONS.egressGrantRevoke, { scope: "always", origin: "shell", host: "pypi.org", port: 443, intent: USER_INTENT }))
      .toMatchObject({ ok: false, error: "not-found" });
  });

  it("reports a removed grant with a durability sync warning", async () => {
    const { events } = await setup();
    egressRuntimeMock.revokeEgressGrant.mockResolvedValueOnce({ removed: true, closed: 1, durabilitySyncFailed: true });
    expect(await invoke(PERMISSIONS.egressGrantRevoke, {
      scope: "always", origin: "shell", host: "pypi.org", port: 443, intent: USER_INTENT,
    })).toEqual({ ok: true, durabilitySyncFailed: true });
    expect(events).toContainEqual(expect.objectContaining({ event: "egress_grant_revoked", scope: "always", removed: true, closed: 1, durabilitySyncFailed: true }));
  });

  it("refuses a revoke without user intent or with a malformed grant, before touching the store", async () => {
    await setup();
    egressRuntimeMock.revokeEgressGrant.mockClear();
    expect(await invoke(PERMISSIONS.egressGrantRevoke, { scope: "always", host: "pypi.org", port: 443 }))
      .toMatchObject({ ok: false, error: "user-keyboard-required" });
    for (const [payload, error] of [
      [{ scope: "session", sessionId: "s", host: "pypi.org", port: 443, network: "reserved" }, "invalid-egress-grant-destination"],
      [{ scope: "session", sessionId: "s", host: "pypi.org", port: 443, network: null }, "invalid-egress-grant-destination"],
      [{ scope: "once", host: "pypi.org", port: 443 }, "invalid-egress-grant-scope"],
      // The pre-2026-10-25 names are refused, never mapped (owner five-choice network card decision).
      [{ scope: "conversation", sessionId: "s", host: "pypi.org", port: 443 }, "invalid-egress-grant-scope"],
      [{ scope: "workspace", origin: "shell", projectRoot: "/w", host: "pypi.org", port: 443 }, "invalid-egress-grant-scope"],
      [{ scope: "project", origin: "shell", workspaceRoot: "/w", host: "pypi.org", port: 443 }, "invalid-egress-grant-project"],
      [{ scope: "session", host: "pypi.org", port: 443 }, "invalid-egress-grant-session"],
      [{ scope: "always", origin: "shell", sessionId: "s", host: "pypi.org", port: 443 }, "invalid-egress-grant-session"],
      [{ scope: "always", origin: "shell", host: "", port: 443 }, "invalid-egress-grant-destination"],
      [{ scope: "always", origin: "shell", host: "pypi.org", port: "443" }, "invalid-egress-grant-destination"],
      [{ scope: "project", origin: "shell", host: "pypi.org", port: 443 }, "invalid-egress-grant-project"],
      [{ scope: "always", origin: "shell", projectRoot: "/w", host: "pypi.org", port: 443 }, "invalid-egress-grant-project"],
      [{ scope: "always", host: "pypi.org", port: 443 }, "invalid-egress-grant-origin"],
      [{ scope: "always", origin: "worker", host: "pypi.org", port: 443 }, "invalid-egress-grant-origin"],
      [{ scope: "project", origin: "terminal", projectRoot: "/w", host: "pypi.org", port: 443 }, "invalid-egress-grant-origin"],
      [{ scope: "session", origin: "shell", sessionId: "s", host: "pypi.org", port: 443 }, "invalid-egress-grant-origin"],
      [{ scope: "tab", host: "pypi.org", port: 443 }, "invalid-egress-grant-scope"],
      [{ scope: "tab", tabId: "browser:0a1b2c3d-1", host: "pypi.org", port: 443 }, "invalid-egress-grant-scope"],
      [{ scope: "always", origin: "terminal", tabId: "terminal:0a1b2c3d-1", host: "pypi.org", port: 443 }, "invalid-egress-grant-tab"],
    ] as const) {
      expect(await invoke(PERMISSIONS.egressGrantRevoke, { ...payload, intent: USER_INTENT })).toMatchObject({ ok: false, error });
    }
    expect(egressRuntimeMock.revokeEgressGrant).not.toHaveBeenCalled();
  });

  it.each(["public", "local", "unverified"] as const)("revokes only the named %s class", async (network) => {
    await setup();
    const grant = { scope: "session", sessionId: "session-1", host: "pypi.org", port: 443, network };
    expect(await invoke(PERMISSIONS.egressGrantRevoke, { ...grant, intent: USER_INTENT })).toEqual({ ok: true });
    expect(egressRuntimeMock.revokeEgressGrant).toHaveBeenLastCalledWith(grant);
  });
});

/** The settings reads/writes the upstream proxy handlers use, in memory. */
function upstreamSettingsFake(initial: Partial<import("../../../shared/upstream-proxy.js").UpstreamProxySettings> = {}) {
  const secrets = new Map<string, string>();
  let upstreamProxy = { mode: "system", manualUrl: "", bypass: "", resolvesNames: false, widenedFrom: null, ...initial };
  return {
    secrets,
    service: {
      get: vi.fn((key: string) => {
        if (key === "llm") return { provider: "openai", vendors: {} };
        if (key !== "upstreamProxy") throw new Error(`unexpected settings read: ${key}`);
        return structuredClone(upstreamProxy);
      }),
      set: vi.fn(async (key: string, value: typeof upstreamProxy) => {
        if (key !== "upstreamProxy") throw new Error(`unexpected settings write: ${key}`);
        upstreamProxy = structuredClone(value);
      }),
      getSecret: vi.fn(async (key: string) => secrets.get(key) ?? null),
      hasStoredSecret: vi.fn((key: string) => secrets.has(key)),
      setSecret: vi.fn(async (key: string, value: string) => { secrets.set(key, value); }),
      deleteSecret: vi.fn(async (key: string) => { secrets.delete(key); }),
    },
  };
}

describe("upstream proxy in Settings", () => {
  let windowSender: { mainFrame: { url: string } } | undefined;

  beforeEach(async () => {
    checkProxyMock.mockClear();
    (await import("../../../permissions/upstream-proxy.js")).clearRejectedProxyCredentials();
  });

  async function setupUpstream(initial: Parameters<typeof upstreamSettingsFake>[0] = {}) {
    const ctx = await setup();
    const fake = upstreamSettingsFake(initial);
    (ctx.deps as unknown as { settingsService: unknown }).settingsService = fake.service;
    windowSender = ctx.appWindows[0].webContents as unknown as { mainFrame: { url: string } };
    Object.assign(windowSender, { mainFrame: { url: "file:///application/index.html" } });
    return { ...ctx, ...fake };
  }

  /** A call from the main frame of one of Ave's windows (the only sender the setter accepts). */
  function fromAppWindow(channel: string, payload?: unknown): unknown {
    const handler = handlers.get(channel);
    if (!handler || !windowSender) throw new Error(`no handler or window for ${channel}`);
    return handler({ sender: windowSender, senderFrame: windowSender.mainFrame }, payload);
  }

  it("answers the setting, whether credentials are stored, and the effective upstream from the OS resolver", async () => {
    await setupUpstream();
    resolveProxyMock.mockResolvedValueOnce("PROXY proxy.test:8080; DIRECT");
    const saved = { HTTPS_PROXY: process.env.HTTPS_PROXY, https_proxy: process.env.https_proxy, ALL_PROXY: process.env.ALL_PROXY, all_proxy: process.env.all_proxy, HTTP_PROXY: process.env.HTTP_PROXY, http_proxy: process.env.http_proxy };
    for (const name of Object.keys(saved)) delete process.env[name];
    try {
      expect(await invoke(PERMISSIONS.upstreamProxyGet)).toEqual({
        settings: { mode: "system", manualUrl: "", bypass: "", resolvesNames: false, widenedFrom: null },
        hasCredentials: false,
        diagnostic: {
          url: "https://example.com/",
          source: "system",
          routes: [{ kind: "http", endpoint: "proxy.test:8080" }, { kind: "direct" }],
          skipped: [],
        },
      });
      expect(resolveProxyMock).toHaveBeenCalledWith("https://example.com/");
    } finally {
      for (const [name, value] of Object.entries(saved)) if (value !== undefined) process.env[name] = value;
    }
  });

  it("stores a manual URL without its credentials, keeps them in the secret store, and never answers them", async () => {
    const { service, secrets, events } = await setupUpstream();
    const result = await fromAppWindow(PERMISSIONS.upstreamProxySet, {
      mode: "manual", manualUrl: "http://alice:p%40ss@Proxy.Test:3128", bypass: " .lan, 10.0.0.0/8 ", intent: USER_INTENT,
    });
    expect(result).toMatchObject({
      ok: true,
      view: {
        settings: { mode: "manual", manualUrl: "http://proxy.test:3128", bypass: " .lan, 10.0.0.0/8 ", resolvesNames: false },
        hasCredentials: true,
        diagnostic: { source: "manual", routes: [{ kind: "http", endpoint: "proxy.test:3128", credentials: true }] },
      },
    });
    expect(result).toMatchObject({ view: { username: "alice" } });
    expect(JSON.stringify([result, await invoke(PERMISSIONS.upstreamProxyGet)])).not.toMatch(/p%40ss|p@ss/u);
    expect(JSON.stringify(service.set.mock.calls)).not.toMatch(/alice|p@ss/u);
    expect(service.set).toHaveBeenCalledWith("upstreamProxy", { mode: "manual", manualUrl: "http://proxy.test:3128", bypass: " .lan, 10.0.0.0/8 ", resolvesNames: false, widenedFrom: null });
    expect(JSON.parse(secrets.get("upstreamProxy.manualCredentials")!)).toEqual({ username: "alice", password: "p@ss", origin: "http://proxy.test:3128" });
    expect(events).toContainEqual({ event: "upstream_proxy_changed", mode: "manual" });
    expect(JSON.stringify(events)).not.toMatch(/alice|p@ss|proxy\.test/u);
    // The same origin spelled again (and other changes) keeps them; clearCredentials removes them.
    expect(await fromAppWindow(PERMISSIONS.upstreamProxySet, { manualUrl: "http://PROXY.test:3128", bypass: "", intent: USER_INTENT }))
      .toMatchObject({ ok: true, view: { hasCredentials: true } });
    expect(await fromAppWindow(PERMISSIONS.upstreamProxySet, { clearCredentials: true, intent: USER_INTENT })).toMatchObject({ ok: true, view: { hasCredentials: false } });
    expect(secrets.has("upstreamProxy.manualCredentials")).toBe(false);
  });

  it("preserves bypass whitespace so only an exact singleton asterisk bypasses all", async () => {
    const { service } = await setupUpstream();
    const padded = await fromAppWindow(PERMISSIONS.upstreamProxySet, {
      mode: "manual", manualUrl: "http://proxy.test:80", bypass: " * ", intent: USER_INTENT,
    });
    expect(padded).toMatchObject({ ok: true, view: { settings: { bypass: " * " }, diagnostic: { source: "manual", routes: [{ kind: "http", endpoint: "proxy.test:80" }] } } });
    expect(service.set).toHaveBeenLastCalledWith("upstreamProxy", expect.objectContaining({ bypass: " * " }));
    const singleton = await fromAppWindow(PERMISSIONS.upstreamProxySet, { bypass: "*", intent: USER_INTENT });
    expect(singleton).toMatchObject({ ok: true, view: { settings: { bypass: "*" }, diagnostic: { source: "manual-bypass", routes: [{ kind: "direct" }] } } });
  });

  it("removes stored credentials when the manual proxy's host, port or scheme changes, and says so", async () => {
    for (const changed of ["http://other.test:3128", "http://proxy.test:8080", "https://proxy.test:3128", ""]) {
      const { secrets, events } = await setupUpstream();
      await fromAppWindow(PERMISSIONS.upstreamProxySet, { mode: "manual", manualUrl: "http://alice:pw@proxy.test:3128", intent: USER_INTENT });
      expect(secrets.has("upstreamProxy.manualCredentials")).toBe(true);
      const result = await fromAppWindow(PERMISSIONS.upstreamProxySet, { mode: changed === "" ? "system" : "manual", manualUrl: changed, intent: USER_INTENT });
      expect(result, changed).toMatchObject({ ok: true, credentialsRemoved: true, view: { hasCredentials: false } });
      expect(secrets.has("upstreamProxy.manualCredentials"), changed).toBe(false);
      expect(events).toContainEqual({ event: "upstream_proxy_changed", mode: changed === "" ? "system" : "manual" });
    }
  });

  it.each([
    ["http://alice:pw@proxy.test:1080", "http://proxy.test:80"],
    ["http://alice:pw@proxy.test:80", "http://proxy.test:1080"],
    ["http://alice:pw@proxy.test", "proxy.test:80"],
    ["alice:pw@proxy.test:80", "http://proxy.test"],
    ["http://alice:pw@[2001:db8::1]:80", "http://[2001:db8::1]"],
    ["http://alice:pw@[2001:db8::1]", "[2001:db8::1]:80"],
  ])("clears credentials when effective service changes from %s to %s", async (initial, changed) => {
    const { secrets } = await setupUpstream();
    await fromAppWindow(PERMISSIONS.upstreamProxySet, { mode: "manual", manualUrl: initial, intent: USER_INTENT });
    expect(secrets.has("upstreamProxy.manualCredentials")).toBe(true);
    const result = await fromAppWindow(PERMISSIONS.upstreamProxySet, { manualUrl: changed, intent: USER_INTENT });
    expect(result).toMatchObject({ ok: true, credentialsRemoved: true, view: { hasCredentials: false } });
    expect(secrets.has("upstreamProxy.manualCredentials")).toBe(false);
  });

  it.each([
    ["http://alice:pw@proxy.test:80", "proxy.test:80", "http://proxy.test:80"],
    ["http://alice:pw@proxy.test", "http://proxy.test:1080", "http://proxy.test:1080"],
    ["https://alice:pw@proxy.test", "https://proxy.test:443", "https://proxy.test:443"],
    ["http://alice:pw@[2001:db8::1]", "[2001:db8::1]:1080", "http://[2001:db8::1]:1080"],
  ])("keeps credentials when effective service is unchanged from %s to %s", async (initial, changed, origin) => {
    const { secrets } = await setupUpstream();
    await fromAppWindow(PERMISSIONS.upstreamProxySet, { mode: "manual", manualUrl: initial, intent: USER_INTENT });
    expect(JSON.parse(secrets.get("upstreamProxy.manualCredentials")!)).toMatchObject({ origin });
    const result = await fromAppWindow(PERMISSIONS.upstreamProxySet, { manualUrl: changed, intent: USER_INTENT });
    expect(result).toMatchObject({ ok: true, view: { hasCredentials: true, settings: { manualUrl: origin } } });
    expect(secrets.has("upstreamProxy.manualCredentials")).toBe(true);
  });

  const FIELDS = { mode: "manual", manualUrl: "http://proxy.test:3128", username: "alice", password: "s3cret" };

  it("tests a password before it is stored and stores nothing when the proxy refuses it", async () => {
    const { service, secrets, events } = await setupUpstream();
    checkProxyMock.mockResolvedValueOnce("password-rejected");
    const refused = await fromAppWindow(PERMISSIONS.upstreamProxySet, { ...FIELDS, intent: USER_INTENT });
    expect(refused).toMatchObject({ ok: false, error: "proxy-password-rejected" });
    expect(checkProxyMock).toHaveBeenCalledOnce();
    expect(checkProxyMock).toHaveBeenCalledWith(expect.objectContaining({ host: "proxy.test", port: 3128 }), { username: "alice", password: "s3cret" }, "api.openai.com:443");
    expect(service.set).not.toHaveBeenCalled();
    expect(secrets.size).toBe(0);
    // A proxy that is down does not keep the person from saving.
    checkProxyMock.mockResolvedValueOnce("unreachable");
    const saved = await fromAppWindow(PERMISSIONS.upstreamProxySet, { ...FIELDS, intent: USER_INTENT });
    expect(saved).toMatchObject({ ok: true, check: "unreachable", view: { hasCredentials: true, username: "alice" } });
    expect(JSON.stringify([refused, saved, events])).not.toContain("s3cret");
  });

  it("keeps the stored password while the field is empty, and drops it for another address", async () => {
    const { secrets } = await setupUpstream();
    const stored = () => secrets.get("upstreamProxy.manualCredentials");
    await fromAppWindow(PERMISSIONS.upstreamProxySet, { ...FIELDS, intent: USER_INTENT });
    checkProxyMock.mockClear();
    const blank = { ...FIELDS, password: undefined };
    await fromAppWindow(PERMISSIONS.upstreamProxySet, { ...blank, bypass: ".lan", intent: USER_INTENT });
    expect(JSON.parse(stored() ?? "{}")).toMatchObject({ username: "alice", password: "s3cret" });
    // The stored password is tested, not taken for good.
    expect(checkProxyMock).toHaveBeenCalledExactlyOnceWith(expect.anything(), expect.objectContaining({ password: "s3cret" }), expect.anything());
    checkProxyMock.mockClear();
    // A new address never gets the earlier proxy's password.
    expect(await fromAppWindow(PERMISSIONS.upstreamProxySet, { ...blank, manualUrl: "http://other.test:3128", intent: USER_INTENT }))
      .toMatchObject({ ok: true, credentialsRemoved: true, view: { hasCredentials: false } });
    expect(stored()).toBeUndefined();
    expect(checkProxyMock).not.toHaveBeenCalled();
    // An empty name removes both; a password alone is refused.
    await fromAppWindow(PERMISSIONS.upstreamProxySet, { ...FIELDS, intent: USER_INTENT });
    expect(await fromAppWindow(PERMISSIONS.upstreamProxySet, { ...blank, username: "", intent: USER_INTENT })).toMatchObject({ ok: true, view: { hasCredentials: false } });
    expect(await fromAppWindow(PERMISSIONS.upstreamProxySet, { ...FIELDS, username: "", intent: USER_INTENT })).toMatchObject({ ok: false, error: "invalid-proxy-credentials" });
  });

  it("checks the entered values with the stored password and stores nothing", async () => {
    const { service } = await setupUpstream();
    await fromAppWindow(PERMISSIONS.upstreamProxySet, { ...FIELDS, intent: USER_INTENT });
    service.set.mockClear();
    checkProxyMock.mockClear();
    checkProxyMock.mockResolvedValueOnce("password-rejected");
    expect(await fromAppWindow(PERMISSIONS.upstreamProxySet, { ...FIELDS, password: undefined, checkOnly: true, intent: USER_INTENT }))
      .toMatchObject({ ok: true, check: "password-rejected", view: { hasCredentials: true, passwordHeldBack: true } });
    expect(checkProxyMock).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ password: "s3cret" }), "api.openai.com:443");
    // The stored password never goes to an address that is only being tried out.
    await fromAppWindow(PERMISSIONS.upstreamProxySet, { ...FIELDS, password: undefined, manualUrl: "http://other.test:3128", checkOnly: true, intent: USER_INTENT });
    expect(checkProxyMock).toHaveBeenLastCalledWith(expect.objectContaining({ host: "other.test" }), undefined, "api.openai.com:443");
    expect(service.set).not.toHaveBeenCalled();
    expect(service.setSecret).toHaveBeenCalledOnce();
  });

  it("shows a held-back password, and only the stored password can lift that", async () => {
    await setupUpstream();
    const save = (patch: object) => fromAppWindow(PERMISSIONS.upstreamProxySet, { ...FIELDS, ...patch, intent: USER_INTENT });
    await save({});
    const { basicAuthorization, markProxyCredentialsRejected } = await import("../../../permissions/upstream-proxy.js");
    markProxyCredentialsRejected("proxy.test", 3128, basicAuthorization(FIELDS));
    const held = async () => (await invoke(PERMISSIONS.upstreamProxyGet) as { passwordHeldBack?: true }).passwordHeldBack === true;
    expect(await held()).toBe(true);
    // Another password that works says nothing about the stored one.
    expect(await save({ password: "other", checkOnly: true })).toMatchObject({ ok: true, check: "ok" });
    expect(await held()).toBe(true);
    // Neither does a save that could not ask the proxy.
    checkProxyMock.mockResolvedValueOnce("unreachable");
    expect(await save({ password: undefined })).toMatchObject({ ok: true, check: "unreachable", view: { passwordHeldBack: true } });
    expect(await save({ password: undefined })).toMatchObject({ ok: true, check: "ok" });
    expect(await held()).toBe(false);
  });

  it("works when the stored password cannot be read", async () => {
    const { service } = await setupUpstream({ mode: "manual", manualUrl: "http://proxy.test:3128" });
    service.getSecret.mockImplementation((async () => { throw new Error("the keychain refused"); }) as never);
    expect(await invoke(PERMISSIONS.upstreamProxyGet)).toMatchObject({ hasCredentials: false, settings: { mode: "manual" } });
    expect(await fromAppWindow(PERMISSIONS.upstreamProxySet, { bypass: ".lan", intent: USER_INTENT })).toMatchObject({ ok: true });
    expect(service.deleteSecret).not.toHaveBeenCalled();
  });

  it("remembers that the wider use of the proxy was seen", async () => {
    const { service } = await setupUpstream({ widenedFrom: "off" });
    expect(await fromAppWindow(PERMISSIONS.upstreamProxySet, { acknowledgeWidened: true, intent: USER_INTENT })).toMatchObject({ ok: true, view: { settings: { widenedFrom: null } } });
    expect(service.set).toHaveBeenCalledOnce();
  });

  it("treats a stored entry without its origin, or bound to another proxy, as no credentials", async () => {
    const { secrets } = await setupUpstream({ mode: "manual", manualUrl: "http://proxy.test:3128" });
    secrets.set("upstreamProxy.manualCredentials", JSON.stringify({ username: "u", password: "p" }));
    expect(await invoke(PERMISSIONS.upstreamProxyGet)).toMatchObject({ hasCredentials: false, diagnostic: { routes: [{ kind: "http", endpoint: "proxy.test:3128" }] } });
    secrets.set("upstreamProxy.manualCredentials", JSON.stringify({ username: "u", password: "p", origin: "http://elsewhere.test:3128" }));
    expect(await invoke(PERMISSIONS.upstreamProxyGet)).toMatchObject({ hasCredentials: false, diagnostic: { routes: [{ kind: "http", endpoint: "proxy.test:3128" }] } });
    // The next save removes the stale entry.
    expect(await fromAppWindow(PERMISSIONS.upstreamProxySet, { resolvesNames: true, intent: USER_INTENT })).toMatchObject({ ok: true, credentialsRemoved: true });
    expect(secrets.has("upstreamProxy.manualCredentials")).toBe(false);
  });

  it("toggles the trusted resolves-names opt-in and the mode", async () => {
    const { service } = await setupUpstream();
    expect(await fromAppWindow(PERMISSIONS.upstreamProxySet, { resolvesNames: true, intent: USER_INTENT })).toMatchObject({ ok: true, view: { settings: { resolvesNames: true } } });
    expect(await fromAppWindow(PERMISSIONS.upstreamProxySet, { mode: "system", intent: USER_INTENT })).toMatchObject({ ok: true, view: { settings: { mode: "system" } } });
    expect(service.set).toHaveBeenCalledTimes(2);
  });

  it("refuses without user intent, and refuses invalid input before writing anything", async () => {
    const { service } = await setupUpstream();
    expect(await fromAppWindow(PERMISSIONS.upstreamProxySet, { mode: "system" })).toMatchObject({ ok: false, error: "user-keyboard-required" });
    for (const [payload, error] of [
      [{ mode: "pac" }, "invalid-upstream-proxy-mode"],
      [{ resolvesNames: "yes" }, "invalid-upstream-proxy-resolves-names"],
      [{ bypass: 7 }, "invalid-upstream-proxy-bypass"],
      [{ manualUrl: "socks5://s:1080" }, "upstream-proxy-socks-unsupported"],
      [{ manualUrl: "http://p:1/path" }, "invalid-upstream-proxy-url"],
      [{ mode: "manual" }, "upstream-proxy-url-required"],
      [{ mode: "manual", manualUrl: "  " }, "upstream-proxy-url-required"],
    ] as const) {
      expect(await fromAppWindow(PERMISSIONS.upstreamProxySet, { ...payload, intent: USER_INTENT }), JSON.stringify(payload)).toMatchObject({ ok: false, error });
    }
    expect(service.set).not.toHaveBeenCalled();
    expect(service.setSecret).not.toHaveBeenCalled();
  });

  it("accepts a change only from the main frame of one of Ave's windows", async () => {
    const { service, appWindows } = await setupUpstream();
    const handler = handlers.get(PERMISSIONS.upstreamProxySet)!;
    const payload = { mode: "system", intent: USER_INTENT };
    const mainFrame = (appWindows[0].webContents as unknown as { mainFrame: { url: string } }).mainFrame;
    // A host-renderer URL in a subframe of the window, or in another webContents.
    expect(await handler({ sender: appWindows[0].webContents, senderFrame: { url: mainFrame.url } }, payload)).toEqual(UNAUTHORIZED_FRAME);
    expect(await handler({ sender: { mainFrame, isDestroyed: () => false }, senderFrame: mainFrame }, payload)).toEqual(UNAUTHORIZED_FRAME);
    expect(await invoke(PERMISSIONS.upstreamProxySet, payload)).toEqual(UNAUTHORIZED_FRAME);
    expect(service.set).not.toHaveBeenCalled();
    expect(await fromAppWindow(PERMISSIONS.upstreamProxySet, payload)).toMatchObject({ ok: true });
    expect(service.set).toHaveBeenCalledOnce();
  });

  it("refuses a read from a plugin frame", async () => {
    await setupUpstream();
    expect(await invokeRegisteredHandlerWithEvent(handlers, PERMISSIONS.upstreamProxyGet, isolatedAppFrameEvent(), undefined)).toEqual(UNAUTHORIZED_FRAME);
    expect(await invokeRegisteredHandlerWithEvent(handlers, PERMISSIONS.upstreamProxyGet, foreignFrameEvent("https://attacker.example/"), undefined)).toEqual(UNAUTHORIZED_FRAME);
  });
});

describe("home content review IPC", () => {
  async function pendingHome(): Promise<string> {
    const { _resetAveHomeTrustForTest, evaluateAveHomeTrustAtBoot } = await import("../../../shared/ave-home-trust.js");
    const { migrateAveHomeConfiguration } = await import("../../../shared/ave-home-configuration.js");
    _resetAveHomeTrustForTest();
    const parent = mkdtempSync(join(tmpdir(), "ave-home-review-ipc-"));
    setFixtureOwner(parent);
    const home = join(parent, ".ave");
    vi.stubEnv("AVE_HOME", home);
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const privacy = ensureAveHomePrivate(home);
    writeFileSync(join(home, "AGENTS.md"), "# instructions");
    migrateAveHomeConfiguration(home, privacy);
    expect(evaluateAveHomeTrustAtBoot(home).pending).toBe(true);
    return parent;
  }

  it.runIf(process.platform !== "win32")("claims extension isolation only with a ready holder", async () => {
    const parent = await pendingHome();
    const capability = await import("../../../permissions/sandbox-capability.js");
    const { setProcessPlatform } = await import("../../../__tests__/support/process-platform.js");
    const platform = process.platform;
    try {
      await setup();
      setProcessPlatform("darwin");
      capability.setPluginWorkerConfinementRequestedAtBoot(true);
      capability.setActiveSandboxCapability({
        kind: "os-sandbox", platform: "darwin", confidence: "verified", reason: "Session active",
        confines: { filesystem: true, process: true, network: true },
      });
      capability.setMacHolderCapability({ state: "unavailable", reason: "holder-start-failed" });
      expect(await invoke(PERMISSIONS.homeTrustReview)).toMatchObject({ extensionsConfined: false });
      capability.setActiveSandboxCapability(capability.posixContainerOnlyCapability("darwin"));
      capability.setMacHolderCapability({ state: "ready" });
      expect(await invoke(PERMISSIONS.homeTrustReview)).toMatchObject({ extensionsConfined: true });
    } finally {
      capability.__resetActiveSandboxCapabilityForTest();
      capability.__resetSandboxRequestedAtBootForTest();
      capability.setMacHolderCapability({ state: "unavailable", reason: "holder-start-failed" });
      setProcessPlatform(platform);
      (await import("../../../shared/ave-home-trust.js"))._resetAveHomeTrustForTest();
      await cleanupTmpDir(parent);
    }
  });

  it("serves the review only to the host renderer and approves only with a user gesture", async () => {
    const parent = await pendingHome();
    try {
      const { events } = await setup();
      for (const channel of [PERMISSIONS.homeTrustReview, PERMISSIONS.homeTrustApprove, PERMISSIONS.homeTrustRemove]) {
        expect(await invokeRegisteredHandlerWithEvent(handlers, channel, isolatedAppFrameEvent(), { intent: USER_INTENT })).toEqual(UNAUTHORIZED_FRAME);
        expect(await invokeRegisteredHandlerWithEvent(handlers, channel, framelessEvent(), { intent: USER_INTENT })).toEqual(UNAUTHORIZED_FRAME);
      }
      const review = await invoke(PERMISSIONS.homeTrustReview) as { snapshotId: string; rows: { key: string }[] };
      expect(review.rows.map((row) => row.key)).toEqual(["AGENTS.md"]);
      expect(await invoke(PERMISSIONS.homeTrustApprove, { snapshotId: review.snapshotId, keys: ["AGENTS.md"] }))
        .toMatchObject({ ok: false, error: "user-keyboard-required" });
      expect(await invoke(PERMISSIONS.homeTrustApprove, { snapshotId: review.snapshotId, keys: [], intent: USER_INTENT }))
        .toMatchObject({ ok: false, error: "invalid-payload" });
      expect(await invoke(PERMISSIONS.homeTrustApprove, { snapshotId: "other", keys: ["AGENTS.md"], intent: USER_INTENT }))
        .toMatchObject({ ok: false, error: "stale" });
      expect(await invoke(PERMISSIONS.homeTrustApprove, { snapshotId: review.snapshotId, keys: ["AGENTS.md"], intent: USER_INTENT }))
        .toEqual({ ok: true, approved: 1 });
      const refreshed = readFileSync(join(parent, ".ave", "AGENTS.md"), "utf8");
      expect(refreshed).toMatch(/^<!-- AVE:BEGIN MANAGED build=/);
      expect(refreshed.endsWith("# instructions")).toBe(true);
      expect(events).toContainEqual({ event: "home_trust_action", action: "home_content_approved" });
    } finally {
      (await import("../../../shared/ave-home-trust.js"))._resetAveHomeTrustForTest();
      await cleanupTmpDir(parent);
    }
  });

  it("does not offer or accept approval of a damaged list of installed extensions", async () => {
    const parent = await pendingHome();
    const key = "plugins/registry.json";
    try {
      await setup();
      mkdirSync(join(parent, ".ave", "plugins"), { recursive: true });
      writeFileSync(join(parent, ".ave", "plugins", "registry.json"), "{");
      const review = await invoke(PERMISSIONS.homeTrustReview) as { snapshotId: string; rows: { key: string }[] };
      expect(review.rows.find((row) => row.key === key)).toMatchObject({ approvable: false, damaged: true });
      expect(await invoke(PERMISSIONS.homeTrustApprove, { snapshotId: review.snapshotId, keys: [key], intent: USER_INTENT }))
        .toMatchObject({ ok: false, error: "not-approvable" });
      expect(await invoke(PERMISSIONS.homeTrustRemove, { snapshotId: review.snapshotId, key, intent: USER_INTENT })).toEqual({ ok: true });
    } finally {
      (await import("../../../shared/ave-home-trust.js"))._resetAveHomeTrustForTest();
      await cleanupTmpDir(parent);
    }
  });

  it.runIf(process.platform === "win32")("returns the restart fix when removal cannot read the home root DACL", async () => {
    const parent = await pendingHome();
    const home = join(parent, ".ave");
    const privacy = await import("../../../shared/ave-home.js");
    const facts = await import("../../../shared/windows-path-facts.js");
    const { RESTART } = await import("../../../shared/windows-paths/path-kind-errors.js");
    privacy.setAveHomePrivacyAtBoot(ensureAveHomePrivate(home));
    try {
      await setup();
      const review = await invoke(PERMISSIONS.homeTrustReview) as { snapshotId: string };
      const read = vi.spyOn(facts, "readWindowsDacls").mockImplementationOnce(() => { throw new Error("Malformed DACL reply"); });
      try {
        expect(await invoke(PERMISSIONS.homeTrustRemove, { snapshotId: review.snapshotId, key: "AGENTS.md", intent: USER_INTENT }))
          .toEqual({ ok: false, error: "helper-unavailable", message: RESTART });
        expect(read).toHaveBeenCalledWith([home], { access: "sid-only" });
        expect(readFileSync(join(home, "AGENTS.md"), "utf8")).toBe("# instructions");
      } finally {
        read.mockRestore();
      }
    } finally {
      privacy._resetAveHomePrivacyForTest();
      (await import("../../../shared/ave-home-trust.js"))._resetAveHomeTrustForTest();
      await cleanupTmpDir(parent);
    }
  });

  it("removes a reviewed item after the user confirmed", async () => {
    const parent = await pendingHome();
    try {
      await setup();
      const review = await invoke(PERMISSIONS.homeTrustReview) as { snapshotId: string };
      expect(await invoke(PERMISSIONS.homeTrustRemove, { snapshotId: review.snapshotId, key: "AGENTS.md", intent: USER_INTENT })).toEqual({ ok: true });
      expect(() => readFileSync(join(parent, ".ave", "AGENTS.md"))).toThrow();
    } finally {
      (await import("../../../shared/ave-home-trust.js"))._resetAveHomeTrustForTest();
      await cleanupTmpDir(parent);
    }
  });
});

it('adds and removes ordinary Ask rules through the host boundary', async () => {
  const { permissionManager } = await setup();
  expect(await invoke(PERMISSIONS.addRule, { pattern: 'read_*', action: 'ask', intent: USER_INTENT })).toMatchObject({ ok: true });
  expect(permissionManager.addAlwaysAskedPersist).toHaveBeenCalledExactlyOnceWith('read_*');
  expect(await invoke(PERMISSIONS.removeRule, { pattern: 'read_*', action: 'ask', intent: USER_INTENT })).toMatchObject({ ok: true });
  expect(permissionManager.removeRule).toHaveBeenCalledExactlyOnceWith('read_*', 'ask');
});
