import { registerMainWindow, resetMainWindowsForTests } from "../../main/app-state.js";
import { globSync, readFileSync } from "node:fs";
/**
 * Host-only channels reject isolated app-resource origins and admit host renderer frames.
 * Each channel is driven from both to ensure a guard that refuses everyone cannot pass.
 *
 * The shared sender-refusal event records the reject branch because refusal results differ
 * between handlers. A separate return-value assertion for ave:app:info also checks that a
 * refused caller receives no host fields.
 */
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { collectPermissionEvents } from "../../__tests__/support/permission-events.js";
import { resolve } from "node:path";
import type { IpcMainInvokeEvent } from "electron";
import { hostFrameEvent, isolatedAppFrameEvent } from "../../__tests__/test-helpers.js";
import type { UsageSessionSource } from "../../engine/usage-stats.js";
import { configureHostResources } from "../../main/host-resources.js";
import type { SessionRepository } from "../../memory/session-repository.js";
import { storedMetadata } from "../../__tests__/support/stored-metadata.js";

const { CHANNELS } = await import("../../contract/app-contract.js");
const { ALERTS, ROUTINES, WORK_BOARD, WORK_APPROVALS } = await import("../../shared/ipc-channels.js");
const { setIsPackaged } = await import("../../boot/dev-flags.js");
const { UNAUTHORIZED_FRAME } = await import("../gated.js");

const handleMap = new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>();

const { searchWorkspaceFiles, defaultSession } = vi.hoisted(() => ({
  searchWorkspaceFiles: vi.fn(async () => ({ matches: [], truncated: false })),
  defaultSession: { setSpellCheckerEnabled: vi.fn() },
}));

vi.mock("../domains/workspace-file-search.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../domains/workspace-file-search.js")>()),
  searchWorkspaceFiles,
}));

vi.mock("electron", () => {
  const noopWindow = {
    id: 1,
    isDestroyed: () => false,
    webContents: { send: vi.fn(), id: 1, isDestroyed: () => false, session: { setSpellCheckerEnabled: vi.fn() } },
    minimize: vi.fn(),
    maximize: vi.fn(),
    unmaximize: vi.fn(),
    isMaximized: () => false,
    close: vi.fn(),
  };
  return {
    ipcMain: {
      handle: vi.fn((channel: string, fn: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown) => {
        handleMap.set(channel, fn);
      }),
      on: vi.fn(),
      removeHandler: vi.fn(),
    },
    BrowserWindow: Object.assign(vi.fn(() => noopWindow), {
      getAllWindows: () => [],
      fromWebContents: () => null,
      getFocusedWindow: () => null,
    }),
    dialog: {
      showOpenDialog: vi.fn(async () => ({ canceled: true, filePaths: [] })),
      showSaveDialog: vi.fn(async () => ({ canceled: true })),
      showMessageBox: vi.fn(async () => ({ response: 1 })),
    },
    shell: { openExternal: vi.fn(async () => undefined), showItemInFolder: vi.fn() },
    app: { getPath: vi.fn(() => "/nonexistent-app-path"), getVersion: vi.fn(() => "0.0.0-test"), getName: vi.fn(() => "ave") },
    nativeTheme: { shouldUseDarkColors: false, on: vi.fn() },
    clipboard: { readImage: vi.fn(() => ({ isEmpty: () => true })) },
    webContents: { fromId: vi.fn(() => null), getAllWebContents: () => [] },
    session: { defaultSession, fromPartition: vi.fn(() => ({ webRequest: { onBeforeRequest: vi.fn() }, protocol: { handle: vi.fn() } })) },
    net: { fetch: vi.fn() },
  };
});

let permissionEvents: ReturnType<typeof collectPermissionEvents>["events"];


/**
 * Enough shape for each `register*Handlers` to finish wiring. The host sender
 * reaches handler bodies, so their dependencies stay inert. Workspace search
 * returns the deterministic result above to keep this sender matrix scoped.
 */
const appWindows: Array<{ isDestroyed: () => boolean; webContents: unknown }> = [];

function registeredHostEvent(): IpcMainInvokeEvent {
  // Registration attaches the approval surface, so this sender must not have one yet.
  const event = { ...hostFrameEvent(), sender: {} } as unknown as IpcMainInvokeEvent;
  Object.assign(event.senderFrame!, { processId: 1, routingId: 0, detached: false, isDestroyed: () => false });
  Object.assign(event.sender, { id: 1, mainFrame: event.senderFrame, session: defaultSession,
    getType: () => "window", isDestroyed: () => false, send: vi.fn() });
  const window = { isDestroyed: () => false, webContents: event.sender, id: appWindows.length + 1 };
  appWindows.push(window);
  registerMainWindow(window as never, "secondary");
  return event;
}

function makeDeps(): never {
  const sessions = {
    listSessionIds: () => [],
    loadSession: () => null,
    readSessionMetadataStrict: () => storedMetadata(null),
  } satisfies UsageSessionSource & Pick<SessionRepository, "readSessionMetadataStrict">;
  return {
    getMainWindow: () => null,
    getAppWindows: () => appWindows,
    conversationLoop: {
      getSessionId: () => "test-session",
      permissionManager: undefined,
      abortCurrentTurn: vi.fn(),
      generateText: vi.fn(async () => ""),
      getActiveStreamTurn: () => null,
    },
    memoryManager: { sessions },
    sideChatConversationLoop: undefined,
    approvalGate: undefined,
    settingsService: {
      get: vi.fn((key: string) => key === "system" ? { hardwareAcceleration: true, corpCaEnabled: true, corpCaCommonName: "Example Root CA", corpCaDebugLog: false } : key === "telemetry" ? {} : undefined),
      getAll: vi.fn(() => ({})),
      set: vi.fn(),
      patch: vi.fn(async () => undefined),
      getSecret: vi.fn(() => null),
      setSecret: vi.fn(async () => undefined),
      deleteSecret: vi.fn(async () => undefined),
      onChange: vi.fn(),
    },
    pluginRuntime: {
      subscribePluginStateChange: vi.fn(() => () => undefined),
      retireSandboxGrantsOutsideCeiling: vi.fn(async () => []),
      getPluginManifest: vi.fn(() => null),
      getPluginRoot: vi.fn(() => null),
      getGenerationAccess: vi.fn(() => null),
      isPluginUiRevisionCurrent: vi.fn(() => false),
      resolveToolOwner: vi.fn(() => null),
      listPlugins: vi.fn(() => []),
    },
    revokePluginOperationSession: vi.fn(),
    workBoardStore: undefined,
  } as unknown as never;
}

function guardRowsFor(channel: string) {
  return permissionEvents.filter((row) => row.event === "ipc_sender_refused" && row.channel === channel);
}

it("returns only masked, explicitly expanded shell output across conversations", async () => {
  const { backgroundShellManager } = await import("../../tools/shell-tools.js");
  onTestFinished(() => backgroundShellManager._resetForTest());
  const fixtureValue = "synthetic-credential-value";
  const shellId = backgroundShellManager.registerContained({
    sessionId: "test-session", command: `TOKEN=${fixtureValue} run`, cwd: process.cwd(), startedAt: "t",
    initialOutput: `TO\x1b[32mKEN=${fixtureValue}\nvisible`, outputStart: 0, stop: vi.fn(),
    completion: Promise.resolve({ status: "exited", exitCode: 0, cleanupUnverified: false }),
  });
  const channel = CHANNELS.chat.listAllShellTasks;
  const event = registeredHostEvent();
  const collapsed = await invoke(channel, event, []);
  expect(collapsed).toEqual([expect.objectContaining({ shellId, hasOutput: true, output: "" })]);
  expect(JSON.stringify(collapsed)).not.toContain(fixtureValue);
  const expanded = await invoke(channel, event, [shellId]);
  expect(expanded).toEqual([expect.objectContaining({ shellId, output: expect.stringContaining("visible") })]);
  expect(JSON.stringify(expanded)).not.toContain(fixtureValue);
  expect(backgroundShellManager.read("test-session", shellId)?.output).toContain(fixtureValue);
});

/** What {@link invoke} returns when the handler threw. */
const THREW = Symbol("handler threw");

async function invoke(channel: string, event: IpcMainInvokeEvent, args: unknown[]): Promise<unknown> {
  const handler = handleMap.get(channel);
  expect(handler, `${channel} was never registered`).toBeDefined();
  try {
    return await handler!(event, ...args);
  } catch {
    // A throw means the handler ran past its guard into a stubbed dependency,
    // which is exactly what the host-renderer direction is asserting. Returned
    // as `THREW` rather than `undefined` so a value assertion cannot mistake a
    // crash for a handler that legitimately answered with nothing.
    return THREW;
  }
}

/** `[domain, channel, args]` — args are only what a handler needs to reach its guard. */
const WINDOWS_BUILD_VIEW: readonly [string, string, unknown[]] = ["chat", CHANNELS.memoryMap.buildView, [{ invalid: true }]];
const HOST_ONLY_CHANNELS: ReadonlyArray<readonly [string, string, unknown[]]> = [
  // Full chat authority: sending turns, reading transcripts, editing memory.
  ["chat", CHANNELS.chat.send, [{ input: "x" }]],
  ["chat", CHANNELS.chat.sessions, []],
  ["chat", CHANNELS.chat.mainActiveState, []],
  ["chat", CHANNELS.chat.sessionHistory, ["s"]],
  ["chat", CHANNELS.chat.getTurnReview, ["s", "main"]],
  ["chat", CHANNELS.chat.decideTurnReview, ["s", { action: "undo", scope: "turn" }, "main"]],
  ["chat", CHANNELS.chat.listShellTasks, ["main", "11111111-1111-4111-8111-111111111111"]],
  ["chat", CHANNELS.chat.controlShellTask, ["main", "11111111-1111-4111-8111-111111111111", "background"]],
  ["chat", CHANNELS.chat.listAllShellTasks, []],
  ["chat", CHANNELS.chat.stopShellTasks, ["all"]],
  ["chat", CHANNELS.memory.detailGet, ["11111111-1111-4111-8111-111111111111", {}]],
  ["chat", CHANNELS.memory.summariesGet, [{}]],
  ["chat", CHANNELS.skillMemory.list, []],
  ["chat", CHANNELS.skillMemory.decide, [{
    action: "delete", scopeId: "a".repeat(64), lessonId: "11111111-1111-4111-8111-111111111111", digest: "b".repeat(64),
  }]],
  ["chat", CHANNELS.memoryMap.get, [{ invalid: true }]],
  ["chat", CHANNELS.memoryMap.build, [{ invalid: true }]],
  ["chat", CHANNELS.memoryMap.cancel, [{ invalid: true }]],
  ["chat", CHANNELS.memoryMap.facets, [{ invalid: true }]],
  ["chat", CHANNELS.memoryMap.retrieve, [{ invalid: true }]],
  ["chat", CHANNELS.memoryMap.modelStatus, [{ invalid: true }]],
  ["chat", CHANNELS.memoryMap.modelDownload, [{ invalid: true }]],
  ["chat", CHANNELS.memoryMap.modelCancel, [{ invalid: true }]],
  ["chat", CHANNELS.memoryMap.modelUseExisting, [{ invalid: true }]],
  ["chat", CHANNELS.memoryMap.settingsGet, [{ invalid: true }]],
  ["chat", CHANNELS.memoryMap.settingsSet, [{ invalid: true }]],
  // Secret writes and the external-link opener.
  ["settings", CHANNELS.settings.update, [{}]],
  ["settings", CHANNELS.settings.setApiKey, ["anthropic", "k"]],
  ["settings", CHANNELS.settings.hasApiKey, ["claude"]],
  ["settings", CHANNELS.settings.takeDamagedCopyNotice, []],
  ["settings", CHANNELS.settings.revealDamagedCopy, []],
  ["plugins", CHANNELS.notification.revealFile, ["main:1"]],
  ["chat", CHANNELS.starred.list, []],
  ["settings", CHANNELS.shell.openExternal, ["https://example.com/"]],
  // Plugin management — the host settings screen, not the plugin bridge.
  ["plugins", CHANNELS.plugins.uninstall, ["p"]],
  ["plugins", CHANNELS.plugins.configSecretSet, ["p", "installed", "k", "v"]],
  ["plugins", CHANNELS.runtime.counts, []],
  ["plugins", CHANNELS.mcp.servers, []],
  ["plugins", CHANNELS.mcp.authenticate, ["server-a"]],
  ["plugins", CHANNELS.host.pluginThemeNotify, [{}]],
  // Draft bytes, local package selection and installation stay in the host renderer.
  ...Object.values(CHANNELS.pluginStudio).map((channel): readonly [string, string, unknown[]] => ["plugin-studio", channel, []]),
  // Side chat runs arbitrary tools on a second loop.
  ["sidechat", CHANNELS.sidechat.send, [{ input: "x" }]],
  ["sidechat", CHANNELS.sidechat.queueInput, [{ kind: "snapshot" }]],
  ["chat", CHANNELS.chat.queueInput, [{ kind: "snapshot" }, "main"]],
  ["sidechat", CHANNELS.sidechat.listShellTasks, ["11111111-1111-4111-8111-111111111111"]],
  ["sidechat", CHANNELS.sidechat.controlShellTask, ["11111111-1111-4111-8111-111111111111", "background"]],
  ["sidechat", CHANNELS.sidechat.getSubAgentTranscript, [{ originSessionId: "test-session", childSessionId: "child-session" }]],
  // Routines and the session tasks list.
  ["routines", ROUTINES.list, []],
  // Acknowledging a routine's result or failure clears it from 확인 필요.
  ["routines", ROUTINES.acknowledgeResult, ["routine-a", "2026-05-16T12:00:00.000Z"]],
  ["routines", ROUTINES.acknowledgeFailure, ["routine-a", "2026-05-16T12:00:00.000Z"]],
  ["session-tasks", CHANNELS.sessionTasks.list, []],
  ["session-goal", CHANNELS.sessionGoal.get, []],
  ["session-goal", CHANNELS.sessionGoal.pause, []],
  // Host identity + runtime versions. Read-only, but the response carries
  // `userDataPath` and is returned unprojected.
  ["app", CHANNELS.app.info, []],
  ["app", CHANNELS.app.errorReportContext, [{ scope: "current" }]],
  // Work board items drive agent runs.
  ["work-board", WORK_BOARD.list, [{}]],
  ["work-board", WORK_BOARD.run, [{}]],
  ["work-board", WORK_BOARD.steerRun, [{}]],
  ["work-board", WORK_BOARD.cancelRun, [{}]],
  ["work-board", WORK_BOARD.clearRun, [{}]],
  ["work-board", WORK_BOARD.decidePlan, [{}]],
  ["work-board", WORK_BOARD.decideStage, [{}]],
  ["work-board", WORK_BOARD.decideJoin, [{}]],
  ["work-board", WORK_BOARD.openJoin, [{}]],
  ["work-board", WORK_BOARD.retryOutput, [{}]],
  ["work-board", WORK_BOARD.retryStage, [{}]],
  // Work-level decisions (확인 필요): proposals and routine attention.
  ["work-approvals", WORK_APPROVALS.list, [{}]],
  // Closing an alert card keeps its identity closed; the staged cards carry
  // host-rendered prompts.
  ["alerts", ALERTS.cardClosed, ["id", "dismissed"]],
  ["alerts", ALERTS.listOpen, []],
  ["alerts", ALERTS.removePredecessor, ["fixturemail:reply"]],
  ["alerts", ALERTS.listKinds, []],
  ["alerts", ALERTS.setKind, ["@host:due-soon", { enabled: true }]],
  ["alerts", ALERTS.setOsNotificationsEnabled, [false]],
  // Saved prompts are user-authored content.
  ["prompts", CHANNELS.prompts.list, []],
  ["prompts", CHANNELS.prompts.save, [{}]],
  // Onboarding state.
  ["tour", CHANNELS.tour.getState, []],
  ["tour", CHANNELS.tour.markSeen, [{ scenarioId: "welcome-v1" }]],
  ["tour", CHANNELS.tour.markComplete, [{ scenarioId: "welcome-v1" }]],
  ["tour", CHANNELS.tour.dismiss, [{ scenarioId: "welcome-v1" }]],
  ["tour", CHANNELS.tour.setGuideHidden, [{ hidden: true }]],
  ["tour", CHANNELS.tour.setTipsEnabled, [{ enabled: false }]],
  ["tour", CHANNELS.tour.claimAutoTip, [{ scenarioId: "terminal-tab-v1" }]],
  ["tour", CHANNELS.tour.ackShown, [{ token: "test-token" }]],
  ["tour", CHANNELS.tour.release, [{ token: "test-token" }]],
  ["tour", CHANNELS.tour.completeMilestone, [{ milestoneId: "provider-ready" }]],
  ["tour", CHANNELS.tour.start, [{ scenarioId: "welcome-v1" }]],
  // Filesystem reach: workspace roots, attachment picking, file preview.
  ["workspace", CHANNELS.workspace.listRoots, []],
  ["workspace", CHANNELS.workspace.listDir, [{ path: "/" }]],
  // A valid query, so the host frame reaches the search call past query
  // validation; searchWorkspaceFiles is mocked above, so no filesystem walk runs.
  ["workspace", CHANNELS.workspace.searchFiles, ["src"]],
  // Opening a project file in the default app is a user action of the host window, never a plugin frame's.
  ["workspace", CHANNELS.workspace.openPath, [{ projectRoot: "/", path: "/x.txt", intent: { inputOrigin: "user-keyboard", userActivation: true } }]],
  // So is opening it in the user's editor command.
  ["workspace", CHANNELS.workspace.openInEditor, [{ projectRoot: "/", path: "/x.txt", intent: { inputOrigin: "user-keyboard", userActivation: true } }]],
  ["workspace", CHANNELS.workspace.readForEdit, [{ projectRoot: "/", path: "/x.txt", intent: { inputOrigin: "user-keyboard", userActivation: true } }]],
  ["workspace", CHANNELS.workspace.saveEdit, [{ projectRoot: "/", path: "/x.txt", baseHash: "0".repeat(64), text: "", intent: { inputOrigin: "user-keyboard", userActivation: true } }]],
  ["attach", CHANNELS.attach.openFile, [{}]],
  ["attach", CHANNELS.attach.readImage, ["/x"]],
  ["attach", CHANNELS.attach.registerDrop, [["/x"]]],
  ["attach", CHANNELS.attach.redeemDrop, ["token"]],
  ["preview", CHANNELS.preview.readFile, ["/x"]],
  ["preview", CHANNELS.preview.readDocument, ["/x.csv", 0]],
  ["preview", CHANNELS.preview.observationAck, [{ action: "rendered", targetId: "11111111-1111-4111-8111-111111111111", sessionId: "session", seq: 0 }]],
  ["preview", CHANNELS.preview.observationPreview, [{ action: "start", targetId: "11111111-1111-4111-8111-111111111111", sessionId: "session", tabId: "tab-1", frame: 0 }]],
  ["preview", CHANNELS.preview.documentOpenAck, [{ requestId: "request", sessionId: "session", opened: true }]],
  // Usage and cost history.
  ["usage", CHANNELS.usage.range, [{ dateFrom: "2026-01-01", dateTo: "2026-01-31" }]],
  ["usage", CHANNELS.usage.pricingOverrides, []],
  // The model catalog the renderer resolves against; only the host renderer installs it.
  ["chat", CHANNELS.llm.getModelCatalog, []],
  // The preflight override is a developer switch over host behaviour.
  ["dev", CHANNELS.dev.getPreflightStatus, []],
  // Window controls belong to the registered host BrowserWindow.
  ["window", CHANNELS.window.minimize, []],
  // The update scheduler's status and *Check now* (design §18.9): a check syncs every source.
  ["git-marketplace", CHANNELS.gitMarketplace.updatesStatus, []],
  ["git-marketplace", CHANNELS.gitMarketplace.updatesCheck, []],
  // The folder dialogs (design §18.9): a native folder chooser, and a folder source opened in the file manager.
  ["git-marketplace", CHANNELS.gitMarketplace.sourcesPickFolder, []],
  ["git-marketplace", CHANNELS.gitMarketplace.sourcesReveal, ["team"]],
  // *Apply now* skips the idle gate; approving components runs an agent plugin's servers and hooks (§18.7.4, §18.7.5).
  ["git-marketplace", CHANNELS.gitMarketplace.updatesApplyNow, []],
  ["git-marketplace", CHANNELS.gitMarketplace.componentsApprove, [{ sourceId: "official", kind: "agent-plugin", name: "notes" }, "id", []]],
];

beforeEach(async () => {
  configureHostResources({ resourcePath: resolve("resources"), isPackaged: false });
  handleMap.clear();
  appWindows.length = 0;
  resetMainWindowsForTests();
  vi.clearAllMocks();
  const logs = collectPermissionEvents();
  permissionEvents = logs.events;
  onTestFinished(logs.restore);
  // The dev domain refuses everything when packaged, which would hide its
  // sender guard behind an earlier return.
  setIsPackaged(false);
  const deps = makeDeps();
  const [
    { registerChatHandlers },
    { registerSettingsHandlers },
    { registerPluginsHandlers },
    { registerSideChatHandlers },
    { registerRoutineHandlers },
    { registerSessionTasksHandlers },
    { registerSessionGoalHandlers },
    { registerAppHandlers },
    { registerWorkBoardHandlers },
    { registerWorkApprovalsHandlers },
    { registerPromptHandlers },
    { registerTourHandlers },
    { registerWorkspaceHandlers },
    { registerAttachHandlers },
    { registerPreviewHandlers },
    { registerUsageHandlers },
    { registerDevHandlers },
    { registerWindowHandlers },
    { registerAlertsHandlers },
    { registerPluginStudioHandlers },
    { registerGitMarketplaceHandlers },
  ] = await Promise.all([
    import("../domains/chat.js"),
    import("../domains/settings.js"),
    import("../domains/plugins.js"),
    import("../domains/sidechat.js"),
    import("../domains/routines.js"),
    import("../domains/session-tasks.js"),
    import("../domains/session-goal.js"),
    import("../domains/app.js"),
    import("../domains/work-board.js"),
    import("../domains/work-approvals.js"),
    import("../domains/prompts.js"),
    import("../domains/tour.js"),
    import("../domains/workspace.js"),
    import("../domains/attach.js"),
    import("../domains/preview.js"),
    import("../domains/usage.js"),
    import("../domains/dev.js"),
    import("../domains/window.js"),
    import("../domains/alerts.js"),
    import("../domains/plugin-studio.js"),
    import("../domains/git-marketplace.js"),
  ]);
  registerChatHandlers(deps);
  registerSettingsHandlers(deps);
  registerPluginsHandlers(deps);
  registerSideChatHandlers(deps);
  registerRoutineHandlers(deps);
  registerSessionTasksHandlers(deps);
  registerSessionGoalHandlers(deps);
  registerAppHandlers(deps);
  registerWorkBoardHandlers(deps);
  registerWorkApprovalsHandlers(deps);
  registerPromptHandlers(deps);
  registerTourHandlers(deps);
  registerWorkspaceHandlers(deps);
  registerAttachHandlers(deps);
  registerPreviewHandlers(deps);
  registerUsageHandlers(deps);
  registerDevHandlers(deps);
  registerWindowHandlers(deps);
  registerAlertsHandlers(deps, async () => ({} as never));
  registerPluginStudioHandlers(deps, async () => null, async () => { throw new Error("Marketplace is unavailable"); });
  // Its other channels build the marketplace on the first request; this table drives only the scheduler's.
  registerGitMarketplaceHandlers(deps, async () => null, async () => {
    throw new Error("the git marketplace is not built in this suite");
  });
});

describe("host-renderer-only IPC channels", () => {
  it.each(HOST_ONLY_CHANNELS.filter(([domain]) => domain === "preview"))(
    "%s %s refuses an app-resource webview and an app-window subframe",
    async (_domain, channel, args) => {
      const webview = registeredHostEvent();
      Object.assign(webview.senderFrame!, { url: "ave-mcp-app://s-66697874757265/proxy.html?t=fixture" });
      Object.assign(webview.sender, { getType: () => "webview", session: {} });
      expect(await invoke(channel, webview, args)).toMatchObject({ ok: false, error: "unauthorized" });
      const subframe = registeredHostEvent();
      Object.assign(subframe, { senderFrame: { ...subframe.senderFrame, routingId: 1 } });
      expect(await invoke(channel, subframe, args)).toMatchObject({ ok: false, error: "unauthorized" });
      expect(guardRowsFor(channel)).toHaveLength(2);
    },
  );
  // The memory-map build view exists only on Windows.
  for (const [test, table] of [[it, HOST_ONLY_CHANNELS], [it.runIf(process.platform === "win32"), [WINDOWS_BUILD_VIEW]]] as const) {
    test.each(table)("%s %s refuses an isolated app-resource frame", async (_domain, channel, args) => {
      await invoke(channel, isolatedAppFrameEvent(), args);
      expect(guardRowsFor(channel).length).toBeGreaterThan(0);
      if (channel === CHANNELS.workspace.searchFiles) {
        expect(searchWorkspaceFiles).not.toHaveBeenCalled();
      }
    });

    test.each(table)("%s %s does not refuse the host renderer", async (domain, channel, args) => {
      // These channels admit only a registered app window's main frame.
      const event = domain === "chat" || domain === "preview" || domain === "tour" || domain === "work-board" || channel === CHANNELS.workspace.openPath || channel === CHANNELS.workspace.openInEditor
        || channel === CHANNELS.workspace.readForEdit || channel === CHANNELS.workspace.saveEdit
        ? registeredHostEvent() : hostFrameEvent();
      if (channel === CHANNELS.preview.documentOpenAck) Object.assign(event.sender, { mainFrame: event.senderFrame });
      const result = await invoke(channel, event, args);
      expect(guardRowsFor(channel)).toEqual([]);
      if (channel === CHANNELS.usage.range) {
        expect(result).toMatchObject({ trend: [] });
      }
      if (channel === CHANNELS.workspace.searchFiles) {
        expect(searchWorkspaceFiles).toHaveBeenCalledTimes(1);
        const query = expect.objectContaining({ query: "src" });
        if (process.platform === "win32") {
          expect(searchWorkspaceFiles).toHaveBeenCalledWith(query, expect.any(Function));
        } else {
          expect(searchWorkspaceFiles).toHaveBeenCalledWith(query);
        }
      }
    });
  }
});

describe("side-chat child transcript sender refusal", () => {
  const request = { originSessionId: "test-session", childSessionId: "child-session" };

  it("returns unauthorized-frame to an isolated app-resource frame before checking side-chat availability", async () => {
    const result = await invoke(CHANNELS.sidechat.getSubAgentTranscript, isolatedAppFrameEvent(), [request]);

    expect(result).toEqual(UNAUTHORIZED_FRAME);
    expect(guardRowsFor(CHANNELS.sidechat.getSubAgentTranscript)).toHaveLength(1);
  });

  it("admits the host sender before returning side-chat-unavailable", async () => {
    const result = await invoke(CHANNELS.sidechat.getSubAgentTranscript, hostFrameEvent(), [request]);

    expect(result).toEqual({ ok: false, error: "side-chat-unavailable" });
    expect(guardRowsFor(CHANNELS.sidechat.getSubAgentTranscript)).toEqual([]);
  });
});

describe("document observation sender refusal", () => {
  const request = { action: "rendered", targetId: "11111111-1111-4111-8111-111111111111", sessionId: "session", seq: 0 };

  it("returns unauthorized to an app-resource frame before consuming an observation identity", async () => {
    expect(await invoke(CHANNELS.preview.observationAck, isolatedAppFrameEvent(), [request]))
      .toEqual({ ok: false, error: "unauthorized" });
    expect(guardRowsFor(CHANNELS.preview.observationAck)).toHaveLength(1);
  });

  it("admits the host main frame before refusing an unissued observation identity", async () => {
    const event = registeredHostEvent();
    expect(await invoke(CHANNELS.preview.observationAck, event, [request]))
      .toEqual({ ok: false, error: "unauthorized" });
    expect(guardRowsFor(CHANNELS.preview.observationAck)).toEqual([]);
    expect((await import("electron")).dialog.showMessageBox).not.toHaveBeenCalled();
  });

  it.each(["path", "script", "value"])("rejects an extra %s field before looking up an observation", async (field) => {
    const event = registeredHostEvent();
    expect(await invoke(CHANNELS.preview.observationAck, event, [{ ...request, [field]: "untrusted" }]))
      .toEqual({ ok: false, error: "bad-request" });
    expect(guardRowsFor(CHANNELS.preview.observationAck)).toEqual([]);
  });

  it("refuses an app webview after navigation within its origin", async () => {
    const event = registeredHostEvent();
    Object.assign(event.sender, { getType: () => "webview", session: {} });
    for (const extension of ["html", "js"]) {
      Object.assign(event.senderFrame!, { url: `ave-mcp-app://s-66697874757265/${extension}?t=fixture` });
      expect(await invoke(CHANNELS.preview.observationAck, event, [request]))
        .toEqual({ ok: false, error: "unauthorized" });
    }
    expect(guardRowsFor(CHANNELS.preview.observationAck)).toHaveLength(2);
  });

  it("never registers a handler for the outbound observation stream", () => {
    expect(handleMap.has(CHANNELS.preview.observationEvents)).toBe(false);
    expect(handleMap.has(CHANNELS.preview.observationPreviewFrames)).toBe(false);
  });

  it("refuses a browser preview request from an isolated app-resource frame and an unissued preview target from the host", async () => {
    const preview = { action: "start", targetId: "11111111-1111-4111-8111-111111111111", sessionId: "session", tabId: "tab-1", frame: 0 };
    expect(await invoke(CHANNELS.preview.observationPreview, isolatedAppFrameEvent(), [preview]))
      .toEqual({ ok: false, error: "unauthorized" });
    expect(guardRowsFor(CHANNELS.preview.observationPreview)).toHaveLength(1);
    expect(await invoke(CHANNELS.preview.observationPreview, registeredHostEvent(), [preview]))
      .toEqual({ ok: false, error: "unauthorized" });
    expect(await invoke(CHANNELS.preview.observationPreview, registeredHostEvent(), [{ ...preview, url: "https://example.test/" }]))
      .toEqual({ ok: false, error: "bad-request" });
    expect(guardRowsFor(CHANNELS.preview.observationPreview)).toHaveLength(1);
  });
});

/**
 * The table above cannot assert refusal by value — the sentinels are not
 * uniform. This channel's are: `UNAUTHORIZED_FRAME` on the reject branch, a
 * plain object of host fields on the pass branch, neither of which needs a
 * stub to produce. So the one channel whose module docstring claims a refusal
 * is the one channel where the refusal itself is pinned.
 */
describe("ave:app:info — refusal by returned value, not only by audit row", () => {
  it("answers an isolated app-resource frame frame with UNAUTHORIZED_FRAME and no host fields", async () => {
    const result = await invoke(CHANNELS.app.info, isolatedAppFrameEvent(), []);
    expect(result).toEqual(UNAUTHORIZED_FRAME);
    expect(Object.keys(result as Record<string, unknown>)).toEqual(["ok", "error"]);
  });

  it("answers the host renderer with the host fields", async () => {
    const result = (await invoke(CHANNELS.app.info, hostFrameEvent(), [])) as Record<string, unknown>;
    expect(result).toMatchObject({ platform: process.platform, arch: process.arch });
    expect(typeof result.version).toBe("string");
    expect(typeof result.userDataPath).toBe("string");
  });
});

describe("the model catalog channel", () => {
  it("answers a refusal, not a rejected invoke, when main has no catalog installed", async () => {
    type Slot = { source?: unknown; resolved?: unknown };
    const slot = (globalThis as Record<symbol, Slot | undefined>)[Symbol.for("ave.modelCatalog.active")] as Slot;
    const saved = { ...slot };
    delete slot.source;
    delete slot.resolved;
    try {
      expect(await invoke(CHANNELS.llm.getModelCatalog, hostFrameEvent(), [])).toEqual({ ok: false, error: "catalog-unavailable" });
    } finally {
      Object.assign(slot, saved);
    }
    expect(await invoke(CHANNELS.llm.getModelCatalog, hostFrameEvent(), [])).toMatchObject({ ok: true });
  });
});

describe('memory embedding config ownership', () => {
  it('rejects a model location through the general settings channel', async () => {
    expect(await invoke(CHANNELS.settings.update, registeredHostEvent(), [{ memoryEmbedding: { localModelPath: '/example/model' } }])).toEqual({ ok: false, error: 'invalid-input' });
  });
});

const BROWSER_ACTIVATION_READ = /(?:\.\s*|\[\s*["'\x60])(?:userActivation|isActive)\b|\b(?:const|let|var)\s*\{[^{}]*\b(?:userActivation|isActive)\b[^{}]*\}\s*=/u;
const SAMPLED_ACTIVATION = /\b(?:userActivation|hasUserKeyboardIntent|captureUserKeyboardIntent|consumeUserKeyboardIntent|ipcUserKeyboardIntent|hasActiveUserGesture)\b|["'][^"']*\/(?:user-activation|gesture-intent)\.js["']/u;
const GESTURE_BOOLEAN = /\b[\w$]*(?:gesture|intent)[\w$]*\s*(?:\??:\s*boolean\b|=\s*(?:true|false)\b)/iu;
const ACTIVATION_SAMPLER_MODULES = new Set([
  // Supplies existing chat, settings, plug-in and connection IPC contracts. Work Board decision modules cannot depend on it.
  "src/preload/user-activation.ts",
]);

function expectNativeWorkGesture(source: string, path: string): void {
  expect(source.match(SAMPLED_ACTIVATION)?.[0], path).toBeUndefined();
  expect(source.match(GESTURE_BOOLEAN)?.[0], path).toBeUndefined();
}

function checkDesktopActivationModule(source: string, path: string): void {
  if (!ACTIVATION_SAMPLER_MODULES.has(path)) {
    expect(source.match(BROWSER_ACTIVATION_READ)?.[0], path).toBeUndefined();
  }
  if (path.startsWith("src/preload/") && /\b(?:WORK_BOARD|WORK_APPROVALS)\b/u.test(source)) {
    expectNativeWorkGesture(source, path);
  }
}

it("keeps sampled activation and gesture booleans out of work board and workflow handlers", () => {
  for (const path of [
    "../domains/work-board.ts", "../domains/work-approvals.ts", "../workflow-template-handlers.ts",
    "../../shared/work-board-decision-intent.ts",
  ]) {
    expectNativeWorkGesture(readFileSync(new URL(path, import.meta.url), "utf8"), path);
  }
});

it("guards preload and renderer modules against sampled browser activation", () => {
  const repo = resolve(import.meta.dirname, "../../..");
  const modules = globSync([
    "src/preload/**/*.{ts,tsx,js,jsx,mts,cts,mjs,cjs}",
    "src/ui/renderer/**/*.{ts,tsx,js,jsx,mts,cts,mjs,cjs}",
  ], {
    cwd: repo,
    exclude: ["**/__tests__/**", "**/*.{test,spec,d}.*"],
  }).map(path => path.replaceAll("\\", "/"));
  expect(modules).toContain("src/preload/work-board-api-surface.ts");
  expect(modules).toContain("src/preload/work-board-decision-intent.ts");
  expect(modules).toContain("src/ui/renderer/hooks/use-work-board-run.ts");
  for (const path of modules) checkDesktopActivationModule(readFileSync(resolve(repo, path), "utf8"), path);
});

it.each(["hasGesture: boolean", "gesture = false"])("rejects a virtual handler with %s", signature => {
  expect(() => expectNativeWorkGesture(`async (e, ${signature}) => e.sender`, "virtual handler")).toThrow();
});

it("rejects virtual preload token minting from a sampled activation helper", () => {
  const path = "src/preload/work-board-decision-intent.ts";
  const original = readFileSync(new URL(`../../../${path}`, import.meta.url), "utf8");
  const mutated = original.replace(
    'import { randomUUID } from "node:crypto";',
    'import * as activation from "./user-activation.js";\nconst randomUUID = () => activation.hasActiveUserGesture() ? "sampled-token" : "";',
  );
  expect(mutated).not.toBe(original);
  expect(() => checkDesktopActivationModule(mutated, path)).toThrow(/user-activation/u);

  const inline = "const steer = () => consumeUserKeyboardIntent(intent) && ipcRenderer.invoke(WORK_BOARD.steerRun, id, text);";
  expect(() => checkDesktopActivationModule(inline, "src/preload/work-board-api-surface.ts")).toThrow(/consumeUserKeyboardIntent/u);
});

it("rejects a virtual steer bridge that calls a module-scope activation sampler", () => {
  const source = [
    "const sampleActivation = () => navigator.userActivation?.isActive;",
    "const api = {",
    "  steerWorkBoardRun: () => ipcRenderer.invoke(WORK_BOARD.steerRun, id, text, sampleActivation()),",
    "};",
  ].join("\n");
  expect(() => checkDesktopActivationModule(source, "src/preload/internal-api-surface.ts")).toThrow(/userActivation/u);
});

it.each([
  ["src/preload/nested/user-activation.ts", "navigator['userActivation']"],
  ["src/ui/renderer/hooks/send-work-board-decision.ts", "activation.isActive"],
  ["src/ui/renderer/hooks/send-work-board-decision.ts", "(() => { const { isActive } = activation; return isActive; })()"],
])("rejects a sampled activation read in %s (%s)", (path, expression) => {
  expect(() => checkDesktopActivationModule(`const sample = () => ${expression}`, path)).toThrow(/userActivation|isActive/u);
});
