import { WORK_BOARD } from "../../shared/ipc-channels.js";
/**
 * #1409 IPC wire lock — Commit C0 safety snapshot.
 *
 * Records every channel `registerIpcHandlers` registers on `ipcMain`
 * (`handle` / `handleOnce` / `on`) and snapshots the SORTED, UNIQUE list.
 * This is the wire contract for the behavior-preserving IPC refactor that
 * follows: a renamed / removed / added channel MUST change this snapshot.
 *
 * MUST pass against the current (unchanged) code.
 *
 * Determinism: the dev-flags gate is forced to unpackaged (`setIsPackaged(false)`)
 * so the dev domain (`index.ts` gates it on `!getIsPackaged()`) and the mockup
 * every application IPC handler
 * are always registered — capturing the full wire independent of the host env.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// `vi.hoisted` guarantees `channels` exists before the hoisted `vi.mock`
// factory runs, so the static `registerIpcHandlers` import can record into it.
const { channels } = vi.hoisted(() => ({ channels: [] as string[] }));

vi.mock("electron", () => {
  const record = (channel: unknown): void => {
    if (typeof channel === "string") channels.push(channel);
  };
  const ipcMain = {
    handle: (channel: string) => record(channel),
    handleOnce: (channel: string) => record(channel),
    on: (channel: string) => record(channel),
    removeHandler: () => {},
    removeAllListeners: () => {},
    off: () => {},
    emit: () => {},
  };
  class BrowserWindow {
    webContents = {
      send: () => {},
      on: () => {},
      setWindowOpenHandler: () => {},
      id: 1,
    };
    on() {}
    loadURL() {}
    show() {}
    close() {}
    setMenu() {}
    isDestroyed() {
      return false;
    }
    static getAllWindows() {
      return [];
    }
    static fromWebContents() {
      return null;
    }
    static getFocusedWindow() {
      return null;
    }
  }
  const electron = {
    ipcMain,
    protocol: { handle: () => {} },
    BrowserWindow,
    app: {
      getPath: () => "/tmp/ave-test",
      getAppPath: () => "/tmp/ave",
      getName: () => "ave",
      getVersion: () => "0.0.0-test",
      getLocale: () => "en-US",
      isPackaged: false,
      on: () => {},
      whenReady: () => Promise.resolve(),
    },
    dialog: {
      showOpenDialog: async () => ({ canceled: true, filePaths: [] }),
      showSaveDialog: async () => ({ canceled: true }),
      showMessageBox: async () => ({ response: 0 }),
    },
    Menu: class Menu {
      append() {}
      popup() {}
      static buildFromTemplate() {
        return new Menu();
      }
      static setApplicationMenu() {}
    },
    MenuItem: class MenuItem {},
    nativeImage: {
      createFromPath: () => ({ isEmpty: () => true, resize: () => ({}) }),
      createFromDataURL: () => ({ isEmpty: () => true }),
    },
    nativeTheme: { shouldUseDarkColors: false, on: () => {} },
    shell: { openExternal: async () => {}, openPath: async () => "" },
    webContents: { getAllWebContents: () => [], fromId: () => null },
    clipboard: { readText: () => "", writeText: () => {} },
    session: {
      fromPartition: () => ({ setPermissionRequestHandler: () => {} }),
      defaultSession: { setPermissionRequestHandler: () => {} },
    },
    contextBridge: { exposeInMainWorld: () => {} },
    ipcRenderer: { invoke: async () => {}, on: () => {}, send: () => {}, removeListener: () => {},
    },
  };
  return { ...electron, default: electron };
});

import { registerIpcHandlers } from "../index.js";
import { setIsPackaged, _resetForTest } from "../../boot/dev-flags.js";
import type { AppServices } from "../../boot/types.js";
import {
  CHANNELS,
  CHANNEL_GESTURE,
  isPublicChannel,
  PUBLIC_CHANNELS,
} from "../../contract/app-contract.js";

// Every top-level service field of AppServices. The mock proxy enumerates
// these so `{ ...services }` inside registerIpcHandlers carries a live nested
// proxy for each — no registrar destructure resolves to `undefined`.
const SERVICE_KEYS: (string | symbol)[] = [
  "pythonRuntime",
  "pythonPath",
  "singleHopNetworkFetch",
  "providerFetch",
  "pluginRuntime",
  "pluginMarketplace",
  "settingsService",
  "memoryConsolidationService",
  "memoryMaintenanceCoordinator",
  "memoryManager",
  "toolRegistry",
  "systemPromptBuilder",
  "conversationLoop",
  "routineEngine",
  "mcpManager",
  "mcpArtifactStore",
  "agentArtifactStore",
  "skillArtifactStore",
  "idleScheduler",
  "preferenceRefreshService",
  "bashAstValidator",
  "auditService",
  "auditLogger",
  "postTurnHookChain",
  "approvalGate",
  "rewireReviewerAgent",
  "refreshActiveLlmWildcard",
  "refreshSandboxNetworkConfig",
  "starredStore",
  "getSubAgentRunner",
  "routinesStore",
  "routinesScheduler",
  "sessionTasksStore",
  "workflowTemplateStore",
  "workBoardStore",
  "workBoardEngine",
  "workBoardReport",
  "askUserQuestionGate",
  "skillStore",
  "agentProfileStore",
  "personaPromptStore",
  "pluginPaths",
  "pluginWindows",
  "listPluginAuthPartitionsService",
  "forgetPluginAuthPartitionsService",
  "telemetry",
  "pluginTelemetry",
  "autoUpdaterStop",
  "shutdown",
  "startRoutinesScheduler",
  "startWorkBoardDueSoon",
  "startAlerts",
  "alertsService",
  "notificationService",
  "scriptHookManager",
];

import { makeDeepProxy } from "../../__tests__/support/deep-proxy.js";

function registerEveryHandler(): void {
  const stand = makeDeepProxy(SERVICE_KEYS) as unknown as AppServices;
  // Every service is a stand-in that answers anything with itself, except the one piece of saved data a domain reads while it registers:
  // this run has no saved window layout, which is what a first launch has.
  const answering = <T extends object>(target: T, answers: (prop: string | symbol) => unknown): T =>
    new Proxy(target, { get: (inner, prop, receiver) => answers(prop) ?? Reflect.get(inner, prop, receiver) });
  const system = new Proxy(stand as object, { get: (inner, prop, receiver) => prop === "mainLayout" ? undefined : Reflect.get(inner, prop, receiver) });
  const settingsService = answering(stand.settingsService, (prop) => prop === "get"
    ? (key: string) => key === "system" ? system : (stand.settingsService.get as (key: string) => unknown)(key)
    : undefined);
  const services = answering(stand, (prop) => prop === "settingsService" ? settingsService : undefined);
  registerIpcHandlers(services, () => null);
}

beforeAll(() => {
  channels.length = 0;
  setIsPackaged(false);
  registerEveryHandler();
});

afterAll(() => {
  _resetForTest();
});

describe("IPC channel inventory (#1409 wire lock)", () => {
  it("registers a stable, sizeable set of channels", () => {
    const unique = [...new Set(channels)];
    // Sanity bound — a wholesale regression (registrars not wired) trips this
    // before the snapshot diff even matters.
    expect(unique.length).toBeGreaterThan(50);
  });

  it("registers the side-chat child transcript read exactly once without a side-chat loop", () => {
    expect(channels.filter((channel) => channel === CHANNELS.sidechat.getSubAgentTranscript))
      .toEqual([CHANNELS.sidechat.getSubAgentTranscript]);
  });
  it("keeps the synchronous appearance read private to startup preloads", () => {
    expect(CHANNELS.settings.initialAppearance).toBe("ave:settings:initial-appearance");
    expect(PUBLIC_CHANNELS).not.toContain(CHANNELS.settings.initialAppearance);
    expect(isPublicChannel(CHANNELS.settings.initialAppearance)).toBe(false);
    expect(CHANNEL_GESTURE[CHANNELS.settings.initialAppearance]).toBeUndefined();
  });

  it("keeps subscription status invalidation internal and outbound-only", () => {
    const event = CHANNELS.settings.subscriptionRuntimeStatusUpdated;
    expect(event).toBe("ave:settings:subscription:status-updated");
    expect(channels).not.toContain(event);
    expect(PUBLIC_CHANNELS).not.toContain(event);
    expect(isPublicChannel(event)).toBe(false);
    expect(CHANNEL_GESTURE[event]).toBeUndefined();
  });

  it("keeps installed content recovery invalidation private and outbound-only", () => {
    const event = CHANNELS.marketplaceContent.changed;
    expect(event).toBe("ave:marketplace-content:changed");
    expect(channels).not.toContain(event);
    expect(PUBLIC_CHANNELS).not.toContain(event);
    expect(isPublicChannel(event)).toBe(false);
    expect(CHANNEL_GESTURE[event]).toBeUndefined();
  });

  it("keeps the browser tab-op and control events internal and outbound-only", () => {
    for (const event of [CHANNELS.browser.tabOp, CHANNELS.browser.control]) {
      expect(channels).not.toContain(event);
      expect(PUBLIC_CHANNELS).not.toContain(event);
      expect(isPublicChannel(event)).toBe(false);
      expect(CHANNEL_GESTURE[event]).toBeUndefined();
    }
    for (const invoke of [CHANNELS.browser.bindTab, CHANNELS.browser.stop, CHANNELS.surface.setActive]) {
      expect(channels).toContain(invoke);
      expect(isPublicChannel(invoke)).toBe(false);
    }
  });

  it("keeps document observation push outbound-only and its read-only acknowledgement private", () => {
    const event = CHANNELS.preview.observationEvents;
    const acknowledgement = CHANNELS.preview.observationAck;
    const frames = CHANNELS.preview.observationPreviewFrames;
    const preview = CHANNELS.preview.observationPreview;
    expect(channels).not.toContain(event);
    expect(channels).not.toContain(frames);
    expect(channels.filter((channel) => channel === acknowledgement)).toEqual([acknowledgement]);
    expect(channels.filter((channel) => channel === preview)).toEqual([preview]);
    for (const channel of [event, acknowledgement, frames, preview]) {
      expect(PUBLIC_CHANNELS).not.toContain(channel);
      expect(isPublicChannel(channel)).toBe(false);
      expect(CHANNEL_GESTURE[channel]).toBeUndefined();
    }
  });

  it("keeps the bootstrap status event outbound-only, beside its invoke twin", () => {
    // The event channel had a second spelling in `src/boot/bootstrap-status.ts`
    // that no gate compared against the contract, because only the invoke
    // channel below reaches `ipcMain` and so only that one is in the snapshot.
    // An outbound event needs its own lock or the literal can drift again.
    const event = CHANNELS.bootstrap.status;
    expect(event).toBe("ave:bootstrap:status");
    expect(channels).not.toContain(event);
    expect(PUBLIC_CHANNELS).not.toContain(event);
    expect(isPublicChannel(event)).toBe(false);
    expect(CHANNEL_GESTURE[event]).toBeUndefined();
    // The late-mount pull is the registered half, and stays in the snapshot.
    expect(CHANNELS.bootstrap.statusGet).toBe("ave:bootstrap:status:get");
    expect(channels).toContain(CHANNELS.bootstrap.statusGet);
  });

  it("keeps template confirmation private and gesture-bound with an outbound changed signal", () => {
    for (const channel of ["templateList", "templateGet", "templateDraft", "templateConfirm", "templateArchive", "templateAttachSchedule", "templateDetachSchedule"] as const) {
      expect(channels.filter(c => c === WORK_BOARD[channel])).toEqual([WORK_BOARD[channel]]);
      expect(isPublicChannel(WORK_BOARD[channel])).toBe(false);
    }
    expect(CHANNEL_GESTURE[WORK_BOARD.retryOutput]).toBe("required");
    expect(CHANNEL_GESTURE[WORK_BOARD.templateConfirm]).toBe("required");
    expect(CHANNEL_GESTURE[WORK_BOARD.templateAttachSchedule]).toBe("required");
    expect(CHANNEL_GESTURE[WORK_BOARD.templateDetachSchedule]).toBe("required");
    expect(channels).not.toContain(WORK_BOARD.templatesChanged);
    expect(isPublicChannel(WORK_BOARD.templatesChanged)).toBe(false);
  });

  it("adds exactly the E2E-only channels under the E2E runtime", () => {
    const normal = new Set(channels);
    const saved = channels.splice(0);
    vi.stubEnv("AVE_E2E", "1");
    vi.stubEnv("NODE_ENV", "test");
    try {
      registerEveryHandler();
      const e2e = new Set(channels);
      expect([...e2e].filter((channel) => !normal.has(channel)).sort()).toEqual(["ave:dev:perfCoreNoop", "ave:dev:perfNoop"]);
      expect([...normal].filter((channel) => !e2e.has(channel))).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
      channels.splice(0, channels.length, ...saved);
    }
  });

  it("locks the sorted unique channel list", () => {
    const buildView = CHANNELS.memoryMap.buildView;
    expect(channels.filter(channel => channel === buildView)).toEqual(process.platform === 'win32' ? [buildView] : []);
    expect(isPublicChannel(buildView)).toBe(false);
    const sorted = [...new Set(channels)].filter(channel => channel !== buildView).sort();
    expect(sorted).toMatchInlineSnapshot(`
      [
        "ave:a2a-remote:action",
        "ave:a2a-remote:send",
        "ave:a2a-remote:status",
        "ave:a2a-remote:targets",
        "ave:a2a-remote:task",
        "ave:a2a-remote:tasks",
        "ave:agents:list",
        "ave:alerts:card-closed",
        "ave:alerts:list-kinds",
        "ave:alerts:list-open",
        "ave:alerts:remove-predecessor",
        "ave:alerts:set-kind",
        "ave:alerts:set-os-notifications-enabled",
        "ave:app:error-report-context",
        "ave:app:info",
        "ave:app:relaunch",
        "ave:approval:pending",
        "ave:approval:respond",
        "ave:artifact-share:ngrok-installed",
        "ave:artifact-share:snapshot",
        "ave:artifact-share:start",
        "ave:artifact-share:stop",
        "ave:artifact-share:stop-other",
        "ave:ask-user-question:pending",
        "ave:ask-user-question:respond",
        "ave:attach:openExternal",
        "ave:attach:openFile",
        "ave:attach:readImage",
        "ave:attach:redeemDrop",
        "ave:attach:registerDrop",
        "ave:attach:release",
        "ave:attach:saveClipboardImage",
        "ave:bootstrap:retry",
        "ave:bootstrap:status:get",
        "ave:browser-workspace:agent-site-grant",
        "ave:browser-workspace:answer-prompt",
        "ave:browser-workspace:cancel-download",
        "ave:browser-workspace:capture",
        "ave:browser-workspace:clear-data",
        "ave:browser-workspace:clear-history",
        "ave:browser-workspace:clear-site-data",
        "ave:browser-workspace:delete-history",
        "ave:browser-workspace:find",
        "ave:browser-workspace:get-state",
        "ave:browser-workspace:load",
        "ave:browser-workspace:preview",
        "ave:browser-workspace:retry-load",
        "ave:browser-workspace:revoke-agent-site-grant",
        "ave:browser-workspace:set-bookmark",
        "ave:browser-workspace:set-page-shortcuts",
        "ave:browser-workspace:set-site-permission",
        "ave:browser-workspace:show-download",
        "ave:browser-workspace:stop-find",
        "ave:browser-workspace:stop-load",
        "ave:browser-workspace:user-navigation",
        "ave:browser-workspace:zoom",
        "ave:browser:bind-tab",
        "ave:browser:complete-focus",
        "ave:browser:get-session-bindings",
        "ave:browser:get-state",
        "ave:browser:native-input",
        "ave:browser:native-surface",
        "ave:browser:pause",
        "ave:browser:refuse-tab-op",
        "ave:browser:resume",
        "ave:browser:stop",
        "ave:chat:abort",
        "ave:chat:branch-from-checkpoint",
        "ave:chat:compact",
        "ave:chat:continue-last-user",
        "ave:chat:control-shell-task",
        "ave:chat:conversation-model",
        "ave:chat:conversation-model-set",
        "ave:chat:decide-turn-review",
        "ave:chat:edit-resend",
        "ave:chat:enter-checkpoint-view",
        "ave:chat:exit-checkpoint-view",
        "ave:chat:export",
        "ave:chat:fork",
        "ave:chat:get-history",
        "ave:chat:get-sub-agent-transcript",
        "ave:chat:get-turn-review",
        "ave:chat:get-verbatim-tool-result",
        "ave:chat:get-write-diff",
        "ave:chat:group-release",
        "ave:chat:guide",
        "ave:chat:import",
        "ave:chat:list-all-shell-tasks",
        "ave:chat:list-custom-commands",
        "ave:chat:list-shell-tasks",
        "ave:chat:main-active-state",
        "ave:chat:new",
        "ave:chat:queue-input",
        "ave:chat:retry-effort",
        "ave:chat:rewind-to",
        "ave:chat:send",
        "ave:chat:send-routine-request",
        "ave:chat:session-delete",
        "ave:chat:session-history",
        "ave:chat:session-resume",
        "ave:chat:session-update",
        "ave:chat:sessions",
        "ave:chat:stop-shell-tasks",
        "ave:cli-command:install",
        "ave:cli-command:remove",
        "ave:cli-command:status",
        "ave:dev:getPreflightStatus",
        "ave:dev:setPreflightOverride",
        "ave:diagnostics:crash-list",
        "ave:diagnostics:export",
        "ave:document-engine:cancel",
        "ave:document-engine:install",
        "ave:document-engine:status",
        "ave:document-engine:uninstall",
        "ave:git:runtime:status",
        "ave:home-docs:upgrade-markers:list",
        "ave:host:plugin-theme-notify",
        "ave:llm:get-model-catalog",
        "ave:local-models:cancel",
        "ave:local-models:download",
        "ave:local-models:offers",
        "ave:local-models:remove",
        "ave:local-models:status",
        "ave:logs:tail",
        "ave:marketplace:boot-installs:dismiss",
        "ave:marketplace:boot-installs:notice",
        "ave:marketplace:catalog:list",
        "ave:marketplace:components:approve",
        "ave:marketplace:content:installed",
        "ave:marketplace:deep-link:take",
        "ave:marketplace:direct:preview",
        "ave:marketplace:install:execute",
        "ave:marketplace:install:plan",
        "ave:marketplace:package:detail",
        "ave:marketplace:sources:accept-rewrite",
        "ave:marketplace:sources:acknowledge",
        "ave:marketplace:sources:add",
        "ave:marketplace:sources:cancel-preview",
        "ave:marketplace:sources:delete-token",
        "ave:marketplace:sources:list",
        "ave:marketplace:sources:pick-folder",
        "ave:marketplace:sources:preview",
        "ave:marketplace:sources:refresh",
        "ave:marketplace:sources:remove",
        "ave:marketplace:sources:reveal",
        "ave:marketplace:sources:set-enabled",
        "ave:marketplace:sources:set-token",
        "ave:marketplace:uninstall",
        "ave:marketplace:update:plan",
        "ave:marketplace:updates:apply-now",
        "ave:marketplace:updates:check",
        "ave:marketplace:updates:status",
        "ave:mcp:attach-resource",
        "ave:mcp:attach-resource-template",
        "ave:mcp:authenticate",
        "ave:mcp:call-tool",
        "ave:mcp:clear-api-key",
        "ave:mcp:config:add",
        "ave:mcp:config:get",
        "ave:mcp:config:path",
        "ave:mcp:config:remove",
        "ave:mcp:config:set-api-key",
        "ave:mcp:dispose-ui-session",
        "ave:mcp:get-prompt",
        "ave:mcp:import:claude-desktop:apply",
        "ave:mcp:import:claude-desktop:preview",
        "ave:mcp:kill",
        "ave:mcp:list-resource-templates",
        "ave:mcp:list-resources",
        "ave:mcp:management-state",
        "ave:mcp:servers",
        "ave:mcp:start-server",
        "ave:mcp:ui-download-file",
        "ave:mcp:ui-message",
        "ave:mcp:ui-model-context",
        "ave:mcp:ui-resource",
        "ave:mcp:undo-remove",
        "ave:memory-map:embedding-settings-get",
        "ave:memory-map:embedding-settings-set",
        "ave:memory-map:facets",
        "ave:memory-map:graph-build",
        "ave:memory-map:graph-cancel",
        "ave:memory-map:graph-get",
        "ave:memory-map:model-cancel",
        "ave:memory-map:model-download",
        "ave:memory-map:model-status",
        "ave:memory-map:model-use-existing",
        "ave:memory-map:retrieve",
        "ave:memory:agents-md:get",
        "ave:memory:agents-md:update",
        "ave:memory:detail-get",
        "ave:memory:entries:delete",
        "ave:memory:entries:search",
        "ave:memory:index:get",
        "ave:memory:index:sections:update",
        "ave:memory:index:update-if-unchanged",
        "ave:memory:long-term:refresh",
        "ave:memory:retired:restore",
        "ave:memory:sessions:list",
        "ave:memory:sessions:search",
        "ave:memory:summaries-get",
        "ave:memory:undo",
        "ave:memory:user-prefs:get",
        "ave:memory:user-prefs:refresh",
        "ave:memory:user-prefs:update",
        "ave:notification:clicked",
        "ave:notification:toast",
        "ave:onboarding:proposals:answer",
        "ave:onboarding:proposals:list-pending",
        "ave:own-computers:allow",
        "ave:own-computers:allow-environment",
        "ave:own-computers:allow-work",
        "ave:own-computers:ask",
        "ave:own-computers:ask-now",
        "ave:own-computers:cancel",
        "ave:own-computers:close-given-job",
        "ave:own-computers:close-ngrok",
        "ave:own-computers:connect-ngrok",
        "ave:own-computers:cut",
        "ave:own-computers:decline",
        "ave:own-computers:decline-environment",
        "ave:own-computers:drop-ngrok-key",
        "ave:own-computers:end-work",
        "ave:own-computers:give-work",
        "ave:own-computers:given-jobs",
        "ave:own-computers:leave-work",
        "ave:own-computers:new-ngrok-key",
        "ave:own-computers:noticed-ngrok",
        "ave:own-computers:open",
        "ave:own-computers:open-ngrok",
        "ave:own-computers:snapshot",
        "ave:own-computers:stop-given-job",
        "ave:own-computers:stop-job",
        "ave:own-computers:undo-job",
        "ave:permission:add-rule",
        "ave:permission:get-mode",
        "ave:permission:list-rules",
        "ave:permission:list-scoped-rules",
        "ave:permission:remove-rule",
        "ave:permission:remove-scoped-rule",
        "ave:permission:set-mode",
        "ave:permissions:approval-sentence-select",
        "ave:permissions:dir-dispatch",
        "ave:permissions:egress-grant-revoke",
        "ave:permissions:egress-grants-list",
        "ave:permissions:get-conversation-shell-route",
        "ave:permissions:home-trust-approve",
        "ave:permissions:home-trust-remove",
        "ave:permissions:home-trust-repair-access",
        "ave:permissions:home-trust-review",
        "ave:permissions:hook-trust-list",
        "ave:permissions:hook-trust-review",
        "ave:permissions:judge-get",
        "ave:permissions:judge-set",
        "ave:permissions:recently-denied-list",
        "ave:permissions:recently-denied-rerun",
        "ave:permissions:reviewer-dispatch",
        "ave:permissions:sandbox-capability",
        "ave:permissions:set-conversation-shell-route",
        "ave:permissions:update-security-settings",
        "ave:permissions:upstream-proxy-get",
        "ave:permissions:upstream-proxy-set",
        "ave:permissions:user-approval-list",
        "ave:permissions:user-approval-record",
        "ave:permissions:user-approval-revoke",
        "ave:permissions:watched-quarantine-list",
        "ave:permissions:watched-quarantine-restore",
        "ave:permissions:windows-extension-trust-revoke",
        "ave:plugin-studio:checkout:write",
        "ave:plugin-studio:connector-copy:confirm",
        "ave:plugin-studio:connector-copy:preview",
        "ave:plugin-studio:drafts:list",
        "ave:plugin-studio:drafts:read",
        "ave:plugin-studio:drafts:review",
        "ave:plugin-studio:drafts:run-local",
        "ave:plugin-studio:drafts:validate",
        "ave:plugin-studio:drafts:write",
        "ave:plugin-studio:export",
        "ave:plugin-studio:file:install",
        "ave:plugin-studio:file:preview",
        "ave:plugin-studio:import",
        "ave:plugin-studio:installed:export",
        "ave:plugin-studio:local-content:approve-execution",
        "ave:plugin-studio:local-content:link",
        "ave:plugin-studio:local-content:list",
        "ave:plugin-studio:local-content:open-authoring-directory",
        "ave:plugin-studio:local-content:reload",
        "ave:plugin-studio:local-content:trust-project",
        "ave:plugin-studio:local-content:unlink",
        "ave:plugin-studio:parts:list",
        "ave:plugins:background-effects:approve",
        "ave:plugins:background-effects:get",
        "ave:plugins:call",
        "ave:plugins:cards",
        "ave:plugins:config:get",
        "ave:plugins:config:schema:get",
        "ave:plugins:config:secret:list-keys",
        "ave:plugins:config:secret:set",
        "ave:plugins:config:set",
        "ave:plugins:contribution-trust:list",
        "ave:plugins:contribution-trust:set",
        "ave:plugins:directory-read-grants",
        "ave:plugins:e2e:bundle-snapshot",
        "ave:plugins:perf-stats",
        "ave:plugins:registry-state",
        "ave:plugins:retry-start",
        "ave:plugins:set-enabled",
        "ave:plugins:ui:list",
        "ave:plugins:uninstall",
        "ave:policy:get",
        "ave:policy:set",
        "ave:preview:document-open-ack",
        "ave:preview:observation-ack",
        "ave:preview:observation-preview",
        "ave:preview:read-document",
        "ave:preview:read-file",
        "ave:prompts:delete",
        "ave:prompts:list",
        "ave:prompts:list-summaries",
        "ave:prompts:save",
        "ave:routines:ack-failure",
        "ave:routines:ack-result",
        "ave:routines:add",
        "ave:routines:list",
        "ave:routines:list-chat-records",
        "ave:routines:list-occurrences",
        "ave:routines:pause",
        "ave:routines:pending-results",
        "ave:routines:remove",
        "ave:routines:resume",
        "ave:routines:trigger-now",
        "ave:routines:update",
        "ave:runtime:counts",
        "ave:session-goal:clear",
        "ave:session-goal:get",
        "ave:session-goal:pause",
        "ave:session-goal:resume",
        "ave:session-tasks:clear",
        "ave:session-tasks:list",
        "ave:settings:agent-setup-export",
        "ave:settings:agent-setup-import",
        "ave:settings:chat-route",
        "ave:settings:damaged-copy:reveal",
        "ave:settings:damaged-copy:take-notice",
        "ave:settings:decision-model-add",
        "ave:settings:decision-model-check",
        "ave:settings:decision-model-remove",
        "ave:settings:decision-models",
        "ave:settings:defaults",
        "ave:settings:delete-api-key",
        "ave:settings:delete-web-api-key",
        "ave:settings:env-forced",
        "ave:settings:get",
        "ave:settings:has-api-key",
        "ave:settings:has-web-api-key",
        "ave:settings:held-result",
        "ave:settings:held-result-answer",
        "ave:settings:list-llm-models",
        "ave:settings:open-file",
        "ave:settings:orchestrator",
        "ave:settings:orchestrator-set",
        "ave:settings:pick-directory",
        "ave:settings:safety-filter",
        "ave:settings:safety-filter-set",
        "ave:settings:set-api-key",
        "ave:settings:set-web-api-key",
        "ave:settings:subscription:acknowledge-notice",
        "ave:settings:subscription:cancel-login",
        "ave:settings:subscription:choose-runtime",
        "ave:settings:subscription:forget-runtime",
        "ave:settings:subscription:list-models",
        "ave:settings:subscription:logout",
        "ave:settings:subscription:open-login-browser",
        "ave:settings:subscription:start-login",
        "ave:settings:subscription:status",
        "ave:settings:subscription:use-api-for-chat",
        "ave:settings:subscription:use-for-chat",
        "ave:settings:subscription:verify",
        "ave:settings:update",
        "ave:shell:open-external",
        "ave:sidechat:abort",
        "ave:sidechat:control-shell-task",
        "ave:sidechat:end-pane-chat",
        "ave:sidechat:get-sub-agent-transcript",
        "ave:sidechat:list-shell-tasks",
        "ave:sidechat:load",
        "ave:sidechat:new",
        "ave:sidechat:pane-history",
        "ave:sidechat:queue-input",
        "ave:sidechat:send",
        "ave:skill-memory:decide",
        "ave:skill-memory:list",
        "ave:skills:list",
        "ave:starred:add",
        "ave:starred:list",
        "ave:starred:remove",
        "ave:surface:set-active",
        "ave:tailnet-observer:apply",
        "ave:tailnet-observer:configure-serve",
        "ave:tailnet-observer:guided-setup",
        "ave:tailnet-observer:set-own-device-admission",
        "ave:tailnet-observer:snapshot",
        "ave:tailnet-sharing:activate-pairing",
        "ave:tailnet-sharing:create-current-conversation-share",
        "ave:tailnet-sharing:create-invitation",
        "ave:tailnet-sharing:revoke-pairing",
        "ave:tailnet-sharing:revoke-share",
        "ave:tailnet-sharing:snapshot",
        "ave:telegram-connection:approve-current-conversation",
        "ave:telegram-connection:connect",
        "ave:telegram-connection:create-pairing-code",
        "ave:telegram-connection:disconnect",
        "ave:telegram-connection:pause",
        "ave:telegram-connection:resume",
        "ave:telegram-connection:revoke-approval",
        "ave:telegram-connection:revoke-pairing",
        "ave:telegram-connection:set-owner-user-id",
        "ave:telegram-connection:snapshot",
        "ave:telemetry:allowed-hosts",
        "ave:terminal:block",
        "ave:terminal:blocks",
        "ave:terminal:control",
        "ave:terminal:file-reviews",
        "ave:terminal:input",
        "ave:terminal:keep",
        "ave:terminal:kill",
        "ave:terminal:preview",
        "ave:terminal:resize",
        "ave:terminal:spawn",
        "ave:tour:ack-auto-tip-shown",
        "ave:tour:claim-auto-tip",
        "ave:tour:complete-milestone",
        "ave:tour:dismiss",
        "ave:tour:get-state",
        "ave:tour:mark-complete",
        "ave:tour:mark-seen",
        "ave:tour:release-auto-tip",
        "ave:tour:set-guide-hidden",
        "ave:tour:set-tips-enabled",
        "ave:tour:start",
        "ave:transcript:ack",
        "ave:transcript:cancel",
        "ave:transcript:close",
        "ave:transcript:locate",
        "ave:transcript:open",
        "ave:transcript:read",
        "ave:transcript:transfer",
        "ave:ui:dynamic-menu",
        "ave:ui:native-context-menu",
        "ave:usage:daily-summary",
        "ave:usage:export-csv",
        "ave:usage:pricing-overrides",
        "ave:usage:range",
        "ave:work-approvals:list",
        "ave:work-board:accept-proposal",
        "ave:work-board:add",
        "ave:work-board:cancel-run",
        "ave:work-board:capture-decision-intent",
        "ave:work-board:clear-run",
        "ave:work-board:complete",
        "ave:work-board:decide-join",
        "ave:work-board:decide-plan",
        "ave:work-board:decide-stage",
        "ave:work-board:dismiss-proposal",
        "ave:work-board:generate-report",
        "ave:work-board:get",
        "ave:work-board:list",
        "ave:work-board:open-join",
        "ave:work-board:remove",
        "ave:work-board:reopen",
        "ave:work-board:retry-output",
        "ave:work-board:retry-stage",
        "ave:work-board:run",
        "ave:work-board:run-briefing",
        "ave:work-board:run-transcript",
        "ave:work-board:set-project-scope",
        "ave:work-board:steer-run",
        "ave:work-board:template-archive",
        "ave:work-board:template-attach-schedule",
        "ave:work-board:template-confirm",
        "ave:work-board:template-detach-schedule",
        "ave:work-board:template-draft",
        "ave:work-board:template-get",
        "ave:work-board:template-list",
        "ave:work-board:template-proposal-get",
        "ave:work-board:transition",
        "ave:work-board:update",
        "ave:workspace:drop-prepare",
        "ave:workspace:list-dir",
        "ave:workspace:list-roots",
        "ave:workspace:open-in-editor",
        "ave:workspace:open-path",
        "ave:workspace:pick-root",
        "ave:workspace:preview-remove-root",
        "ave:workspace:read-for-edit",
        "ave:workspace:remove-root",
        "ave:workspace:reveal",
        "ave:workspace:save-edit",
        "ave:workspace:search-files",
        "window:close",
        "window:minimize",
        "window:toggleMaximize",
      ]
    `);
  });
});
