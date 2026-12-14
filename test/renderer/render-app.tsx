// Every harness consumer needs shared cleanup and DOM polyfills, even without another setup import.
import "./setup.js";
import { setContainerWidths, type ContainerWidths } from "./setup.js";
import { act, render, type RenderResult } from "@testing-library/react";
import { vi } from "vitest";
import {
  makeMockAveApi,
  makeMockAveNamespace,
  type MockAveApi,
} from "./mock-ave-api.js";

type RenderAppOpts = Parameters<typeof makeMockAveApi>[0] & {
  shellWidth?: number;
  canvasWidth?: number;
  aveEnv?: Partial<{
    isDev: boolean;
    isE2E: boolean;
    enableDevConsole: boolean;
    debugStream: boolean;
  }>;
  pendingApprovals?: unknown[];
  workspaceRoots?: Array<{ path: string; isDefault: boolean }>;
  workspaceListRootsResult?: { ok: boolean; error?: string };
  workspaceRemovalCounts?: Partial<import("../../src/ipc/domains/workspace.js").WorkspaceRemovalCounts>;
  nativeContextMenu?: boolean;
};

export type RenderAppReturn = {
  resizeContainers: (widths: Partial<ContainerWidths>) => Promise<void>;
  container: RenderResult["container"];
  rerender: RenderResult["rerender"];
  unmount: RenderResult["unmount"];
  api: MockAveApi;
  releasedGroupIds: () => string[];
  emitChatStream: (ev: unknown, chatGroupId?: string) => void;
  emitGroupChatStream: ReturnType<typeof makeMockAveApi>["emitGroupChatStream"];
  emitChatQueueRunning: ReturnType<typeof makeMockAveApi>["emitChatQueueRunning"];
  emitChatQueueHeld: ReturnType<typeof makeMockAveApi>["emitChatQueueHeld"];
  emitChatFallback: ReturnType<typeof makeMockAveApi>["emitChatFallback"];
  emitAgentSpawnEvent: ReturnType<typeof makeMockAveApi>["emitAgentSpawnEvent"];
  emitSkillLoaded: ReturnType<typeof makeMockAveApi>["emitSkillLoaded"];
  emitSessionTasksChanged: ReturnType<typeof makeMockAveApi>["emitSessionTasksChanged"];
  emitOverlayShow: (item: unknown) => void;
  emitOverlayDismiss: (id: string) => void;
  emitRoutineFired: (r: unknown) => void;
  emitRoutineRunningStarted: (p: unknown) => void;
  emitViewActivate: (v: string, settingsTab?: string) => void;
  emitAskUserQuestion: (r: unknown) => void;
  emitApproval: (r: unknown) => void;
  emitApprovalSettled: (requestId: string) => void;
  chooseNativeMenuCommand: (command: string) => void;
  chooseDynamicMenuItem: (id: string) => void;
  emitPluginRuntimeUpdated: (payload: { pluginId: string }) => void;
  emitNotificationToast: (payload: unknown) => void;
  emitNotificationClicked: (payload: unknown) => void;
  emitTourStart: (scenarioId: string) => void;
};

export async function renderApp(opts: RenderAppOpts = {}): Promise<RenderAppReturn> {
  const { shellWidth = 1600, canvasWidth = shellWidth, aveEnv, pendingApprovals, workspaceRoots, workspaceListRootsResult, workspaceRemovalCounts, nativeContextMenu, ...apiOpts } = opts;
  setContainerWidths({ shellWidth, canvasWidth });
  const {
    api,
    releasedGroupIds,
    emitChatStream,
    emitGroupChatStream,
    emitChatQueueRunning,
    emitChatQueueHeld,
    emitChatFallback,
    emitAgentSpawnEvent,
    emitSkillLoaded,
    emitSessionTasksChanged,
    emitOverlayShow,
    emitOverlayDismiss,
    emitRoutineFired,
    emitRoutineRunningStarted,
    emitViewActivate,
    emitAskUserQuestion,
    emitPluginRuntimeUpdated,
    emitNotificationToast,
    emitNotificationClicked,
    emitTourStart,
  } = makeMockAveApi(apiOpts);
  const { ns, emitApproval, emitApprovalSettled, chooseNativeMenuCommand, chooseDynamicMenuItem } = makeMockAveNamespace({
    env: aveEnv, pendingApprovals, workspaceRoots, workspaceListRootsResult, workspaceRemovalCounts, nativeContextMenu,
  });

  vi.stubGlobal("aveApi", api);
  vi.stubGlobal("ave", ns);
  (window as unknown as { aveApi: MockAveApi }).aveApi = api;
  (window as unknown as { ave: unknown }).ave = ns;

  const { App } = await import("../../src/renderer.js");
  const result = render(<App />);

  return {
    resizeContainers: async (widths) => { await act(async () => setContainerWidths(widths)); },
    container: result.container,
    rerender: result.rerender,
    unmount: result.unmount,
    api,
    releasedGroupIds,
    emitChatStream,
    emitGroupChatStream,
    emitChatQueueRunning,
    emitChatQueueHeld,
    emitChatFallback,
    emitAgentSpawnEvent,
    emitSkillLoaded,
    emitSessionTasksChanged,
    emitOverlayShow,
    emitOverlayDismiss,
    emitRoutineFired,
    emitRoutineRunningStarted,
    emitViewActivate,
    emitAskUserQuestion,
    emitApproval,
    emitApprovalSettled,
    chooseNativeMenuCommand,
    chooseDynamicMenuItem,
    emitPluginRuntimeUpdated,
    emitNotificationToast,
    emitNotificationClicked,
    emitTourStart,
  };
}

// Test visible surfaces rather than mounting: hidden conversations keep their stream subscription.
export function atHome(container: HTMLElement): boolean {
  return container
    .querySelector('[data-testid="chat-surface"]')
    ?.getAttribute("data-visible") === "true";
}
