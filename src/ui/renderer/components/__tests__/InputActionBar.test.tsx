// @vitest-environment jsdom
import { ConversationModelContext, type ConversationModel } from "../../hooks/use-conversation-model.js";
import "../../../../../test/renderer/setup.js";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { act, cleanup, render, fireEvent, waitFor, within } from "@testing-library/react";
import { TooltipProvider } from "../../../../components/ui/tooltip.js";
import { buildHostShellExecutionPlan, getHostShellExecutionPlanAuditProjection } from "../../../../permissions/host-shell-execution-plan.js";
import { ComposerSandboxRow, ComposerStatusRow, InputActionBar, TurnControlButton } from "../InputActionBar.js";
import { SessionGoalPanel } from "../SessionGoalPanel.js";
import { SessionTasksPanel } from "../SessionTasksPanel.js";
import { MAIN_WINDOW_MIN_WIDTH } from "../../../../shared/shell-geometry.js";
import type { ConversationShellRoute, ConversationShellRouteStatus } from "../../../../shared/conversation-shell-route.js";
import type { SubscriptionRuntimeId, SubscriptionRuntimeStatus } from "../../../../shared/subscription-runtime.js";
import { ERROR_MESSAGE_KEYS } from "../../tabs/SubscriptionProvidersSection.js";
import type { AveApi } from "../../types.js";
import { getOnboardingBlockerCount, subscribeOnboardingBlockers } from "../../../../components/ui/modal-presence.js";
import { requestModelPicker } from "../../utils/model-picker-request.js";
import type { RolePreset } from "../../../../data/role-presets.js";
import type {
  DynamicNativeMenuAction,
  DynamicNativeMenuPayload,
  NativeMenuItem,
} from "../../../../shared/native-context-menu.js";
import { useSandboxCapability } from "../../hooks/use-sandbox-capability.js";
import type { InputStatusRow } from "../../hooks/use-input-status-row.js";
import { TEST_IDS, testIdSelector } from "../../../../shared/test-ids.js";
import { getLlmThinkingBudgetRungs } from "../../../../shared/llm-vendor-defaults.js";
import { deferred, readRepoFile } from "../../../../__tests__/test-helpers.js";
import { mergeLlmPatch } from "../../../../data/settings-normalization.js";
import type { LLMSettingsPatch } from "../../../../data/settings-store.js";
import { fakeAppSettings } from "../../../../../test/renderer/fake-app-settings.js";
import { t } from "../../../../i18n/runtime.js";
import { ApprovalSurfaceProvider, type ApprovalSurfaceContextValue } from "../../hooks/use-approval.js";
import { HOME_FOLDER_REFUSED } from "../../../../shared/permissions-events.js";
import { handleSettingsSectionRequests, MODEL_CHOOSER_SECTION, MODEL_PROVIDERS_SECTION, type SettingsSectionRequest } from "../../utils/app-shell-requests.js";

const mockPreset: RolePreset = { id: "default", name: "기본", systemPromptAdd: "", isDefault: true };
const codingPreset: RolePreset = { id: "coding", name: "코딩", systemPromptAdd: "Code carefully." };

// ThinkingButton (now part of the unified bar) reads its depth from the renderer api on mount.
const getSettings = vi.fn();
const updateSettings = vi.fn();
const hasApiKey = vi.fn(async (_vendor?: string) => false);
const listLlmModels = vi.fn<AveApi["listLlmModels"]>(async () => ({ ok: false, error: "model-list-fetch-failed" }));
const onSettingsUpdated = vi.fn((_listener: (settings: ReturnType<typeof fakeAppSettings>) => void) => () => {});
const subscriptionUseApiForChat = vi.fn<AveApi["subscriptionUseApiForChat"]>(async () => ({ ok: true }));
const subscriptionUseForChat = vi.fn<AveApi["subscriptionUseForChat"]>();
const signedIn = (provider: SubscriptionRuntimeId): SubscriptionRuntimeStatus => ({
  provider, runtime: "ready", connection: "connected",
} as SubscriptionRuntimeStatus);
const subscriptionRuntimeStatus = vi.fn<AveApi["subscriptionRuntimeStatus"]>();
const subscriptionListModels = vi.fn<AveApi["subscriptionListModels"]>();
let subscriptionStatusChanged: ((event: { provider: SubscriptionRuntimeId }) => void) | null = null;
// The permission card persists through the same two calls Settings → Permissions makes.
const setMode = vi.fn();
const reviewerDispatch = vi.fn();
// The permission card's sandbox row reads the host-decided shell status.
const sandboxCapability = vi.fn();
// Main's settle hint; the row re-queries on it while the card is open.
let sandboxChangedHandler: (() => void) | null = null;
const offSandboxCapabilityChanged = vi.fn(() => { sandboxChangedHandler = null; });
const onSandboxCapabilityChanged = vi.fn((cb: () => void) => {
  sandboxChangedHandler = cb;
  return offSandboxCapabilityChanged;
});
const relaunchApp = vi.fn();
// The shell sandbox checkbox writes through the guarded security-settings route, never ordinary settings.
const updateSecuritySettings = vi.fn();
type ShellStatusFixture = {
  state: string;
  setting: boolean;
  envForced: boolean;
  causes: string[];
};
const shellStatus = (overrides: Partial<ShellStatusFixture> = {}): { shell: ShellStatusFixture } => ({
  shell: { state: "off", setting: false, envForced: false, causes: [], ...overrides },
});
sandboxCapability.mockResolvedValue(shellStatus());
vi.mock("../../api-client.js", () => ({
  isDarwin: () => false,
  getApi: () => ({
    relaunchApp,
    getSettings,
    updateSettings,
    onSettingsUpdated,
    subscriptionUseApiForChat,
    subscriptionUseForChat,
    subscriptionRuntimeStatus,
    subscriptionListModels,
    onSubscriptionRuntimeStatusUpdated: (listener: (event: { provider: SubscriptionRuntimeId }) => void) => {
      subscriptionStatusChanged = listener;
      return () => { subscriptionStatusChanged = null; };
    },
    hasApiKey,
    listLlmModels,
  }),
}));

beforeEach(() => {
  Object.defineProperty(window, "ave", { configurable: true, writable: true, value: {
    permission: { setMode, reviewerDispatch, sandboxCapability, onSandboxCapabilityChanged, updateSecuritySettings },
  } });
});

const defaultStatusRow: InputStatusRow = {
  vendorModel: "OpenAI · gpt-5.4",
  activeChatModel: { kind: "api", vendor: "openai", model: "gpt-5.4" },
  permissionMode: "strict",
  pendingApprovals: 0,
};

/** The command menu is the OS's own; what the renderer owns is the payload it hands main and what it runs when
 * main names an id back. The persona rows live in that payload now, so this is the bridge the persona tests drive. */
function installNativeMenuMock() {
  const previous = (window as unknown as { ave?: unknown }).ave;
  let handler: ((action: DynamicNativeMenuAction) => void) | null = null;
  const showDynamicMenu = vi.fn(async (_payload: DynamicNativeMenuPayload) => ({ ok: true as const }));
  const onDynamicMenuAction = vi.fn((cb: (action: DynamicNativeMenuAction) => void) => {
    handler = cb;
    return () => { handler = null; };
  });
  (window as unknown as { ave?: unknown }).ave = {
    ...(previous && typeof previous === "object" ? previous : {}),
    ui: { showDynamicMenu, onDynamicMenuAction },
    mcp: { servers: vi.fn(async () => []) },
  };
  const previousApi = (window as unknown as { aveApi?: Record<string, unknown> }).aveApi;
  (window as unknown as { aveApi?: unknown }).aveApi = {
    ...previousApi,
    listSkills: vi.fn(async () => ({ skills: [] })),
  };
  return {
    showDynamicMenu,
    lastPayload: () => showDynamicMenu.mock.calls.at(-1)![0],
    emit: (action: DynamicNativeMenuAction) => handler?.(action),
    restore: () => {
      if (previous === undefined) {
        delete (window as unknown as { ave?: unknown }).ave;
      } else {
        (window as unknown as { ave?: unknown }).ave = previous;
      }
      (window as unknown as { aveApi?: unknown }).aveApi = previousApi;
    },
  };
}

const flattenItems = (items: NativeMenuItem[]): NativeMenuItem[] =>
  items.flatMap((item) => [item, ...flattenItems(item.submenu ?? [])]);

type BarProps = Parameters<typeof InputActionBar>[0];
type RowProps = Parameters<typeof ComposerStatusRow>[0];

/** The open conversation of a rendered bar, on the model in Settings. */
const choose = vi.fn<ConversationModel["choose"]>(async () => null);
const CONVERSATION: ConversationModel = {
  value: null, choose,
  view: { sessionId: "s", own: null, pick: null, automatic: false, movesUp: false, auto: "setup", subAgentsByTask: null, hard: "qwen3.8-27b-gguf", easy: null },
};

function renderBar(overrides: Partial<BarProps & RowProps> = {}, width?: number, conversation: ConversationModel | null = CONVERSATION) {
  const barProps: BarProps = {
    plugins: [],
    onSelectPlugin: vi.fn(),
    onInsertSlashCommand: vi.fn(),
    slashPickerOpen: false,
    onSlashPickerOpenChange: vi.fn(),
    onAttach: vi.fn(),
    attachDisabled: false,
    rolePresets: [mockPreset],
    activePresetId: "default",
    onSelectPreset: vi.fn(),
    isBusy: false,
    isSendDisabled: false,
    hasDraft: false,
    onSend: vi.fn(),
    onCancel: vi.fn(),
  };
  const rowProps: RowProps = {
    enableThinkingChat: false,
    onToggleThinking: vi.fn(),
    statusRow: defaultStatusRow,
    onOpenModelSettings: vi.fn(),
  };
  const rowKeys = new Set<string>([
    "sessionId", "statusRow", "tasksSlot", "goalSlot", "onOpenModelSettings", "onOpenPermissions", "onOpenApprovalQueue",
    "enableThinkingChat", "reasoningAvailable", "onToggleThinking",
  ]);
  for (const [key, value] of Object.entries(overrides)) {
    if (rowKeys.has(key)) (rowProps as unknown as Record<string, unknown>)[key] = value;
    else (barProps as unknown as Record<string, unknown>)[key] = value;
  }
  return render(
    <TooltipProvider>
      <div data-testid="composer-frame" style={{ width }}>
        <ConversationModelContext.Provider value={conversation}>
          <InputActionBar {...barProps} statusSlot={<ComposerStatusRow {...rowProps} />} trailingSlot={<span data-testid="ring-slot" />} />
        </ConversationModelContext.Provider>
      </div>
      <ComposerSandboxRow statusRow={rowProps.statusRow} />
    </TooltipProvider>,
  );
}

describe("InputActionBar (unified bar)", () => {
  beforeEach(() => {
    getSettings.mockReset();
    updateSettings.mockReset();
    getSettings.mockResolvedValue({
      llm: { provider: "azure-foundry", vendors: { "azure-foundry": { thinkingBudgetTokens: 10_000 } } },
    });
    updateSettings.mockResolvedValue({ ok: true });
  });

  it("renders with data-testid=input-action-bar", () => {
    const { getByTestId } = renderBar();
    expect(getByTestId("input-action-bar")).toBeTruthy();
  });

  it("has leading + trailing clusters", () => {
    const { getByTestId } = renderBar();
    expect(getByTestId("iab-leading")).toBeTruthy();
    expect(getByTestId("iab-trailing")).toBeTruthy();
  });

  it("leading cluster order is [command] → [attach] — no persona button of its own", () => {
    const { getByTestId } = renderBar();
    const leading = getByTestId("iab-leading");
    const picker = leading.querySelector(testIdSelector(TEST_IDS.slashPickerTrigger));
    const attach = leading.querySelector("[data-testid='iab-attach-button']");
    expect(picker && attach).toBeTruthy();
    expect(picker!.compareDocumentPosition(attach!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // The persona moved INTO the command menu; a second button beside it would split "what shapes the next message" across two controls again.
    expect(leading.querySelectorAll("button")).toHaveLength(2);
    // The ring is NO LONGER in the leading action cluster.
    expect(leading.querySelector("[data-testid='ring-slot']")).toBeNull();
  });

  it("trailing cluster contains only the turn control", () => {
    const { getByTestId } = renderBar();
    const trailing = getByTestId("iab-trailing");
    expect(trailing.querySelectorAll("button")).toHaveLength(1);
    expect(trailing).toContainElement(getByTestId("composer-send-button"));
    expect(trailing.querySelector("[data-testid='thinking-button']")).toBeNull();
    const statusRow = getByTestId("iab-status-row");
    expect(statusRow.querySelector("[data-testid='iab-status-reasoning']")).toBeTruthy();
    expect(statusRow.querySelector("[data-testid='iab-status-reasoning'] svg")).toBeTruthy();
  });

  it("does NOT render the legacy PluginGridButton (plugins live in the sidebar + slash picker)", () => {
    const { container } = renderBar();
    expect(container.querySelector("[data-testid='plugin-grid-button']")).toBeNull();
  });

  it("attach button calls onAttach when clicked and not disabled", () => {
    const onAttach = vi.fn();
    const { getByTestId } = renderBar({ onAttach, attachDisabled: false });
    const btn = getByTestId("iab-attach-button");
    expect((btn as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(btn);
    expect(onAttach).toHaveBeenCalledTimes(1);
  });

  it("attach button is disabled and does not call onAttach when attachDisabled=true", () => {
    const onAttach = vi.fn();
    const { getByTestId } = renderBar({ onAttach, attachDisabled: true });
    const btn = getByTestId("iab-attach-button");
    expect((btn as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(btn);
    expect(onAttach).not.toHaveBeenCalled();
  });

  it("invokes onSend when Send is clicked", () => {
    const onSend = vi.fn();
    const { getByTestId } = renderBar({ onSend });
    fireEvent.click(getByTestId("composer-send-button"));
    expect(onSend).toHaveBeenCalledTimes(1);
  });

  // The turn control is ONE button, not a send button beside a cancel button. Which verb it carries is decided by the draft, not by `isBusy` alone.
  it("idle with an empty draft keeps a single disabled send button", () => {
    const { getByTestId, queryByTestId } = renderBar({
      isBusy: false,
      hasDraft: false,
      isSendDisabled: true,
    });
    expect(queryByTestId("composer-cancel-button")).toBeNull();
    const send = getByTestId("composer-send-button") as HTMLButtonElement;
    expect(send.disabled).toBe(true);
    // A disabled SOLID primary is a near-black disc at 50% opacity; the grey blob this redesign is replacing.
    // With nothing to send the control goes quiet instead, matching the outline treatment of the leading cluster.
    expect(send.className).toContain("text-input-bar-action");
    expect(send.className).not.toContain("ave-press-primary");
  });

  it("goes quiet for a runtime block too, not just for an empty draft", () => {
    // `isSendDisabled` also folds in the runtime blocks (no API key, runtime unavailable). The button cannot act in those states either, so it
    // must not sit there as a disabled SOLID disc; the quiet treatment and the `disabled` attribute are driven by the same flag and cannot disagree.
    const { getByTestId } = renderBar({
      isBusy: false,
      hasDraft: true,
      isSendDisabled: true,
    });
    const send = getByTestId("composer-send-button") as HTMLButtonElement;
    expect(send.disabled).toBe(true);
    expect(send.className).toContain("text-input-bar-action");
    expect(send.className).not.toContain("ave-press-primary");
  });

  it("busy with an empty draft turns the one button into stop", () => {
    const onCancel = vi.fn();
    const onSend = vi.fn();
    const { getByTestId, queryByTestId } = renderBar({
      isBusy: true,
      hasDraft: false,
      isSendDisabled: true,
      onCancel,
      onSend,
    });
    expect(queryByTestId("composer-send-button")).toBeNull();
    const stop = getByTestId("composer-cancel-button") as HTMLButtonElement;
    // Stop stays clickable even though sending is blocked by the empty draft, and it is solid; it is the one thing the user can act on right now.
    expect(stop.disabled).toBe(false);
    expect(stop.className).toContain("ave-press-primary");
    fireEvent.click(stop);
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onSend).not.toHaveBeenCalled();
  });

  it("disables stop while a pending approval holds the turn", () => {
    const onCancel = vi.fn();
    const { getByTestId } = renderBar({
      isBusy: true,
      hasDraft: false,
      isSendDisabled: true,
      isStopDisabled: true,
      onCancel,
    });
    const stop = getByTestId("composer-cancel-button") as HTMLButtonElement;
    expect(stop.disabled).toBe(true);
    fireEvent.click(stop);
    expect(onCancel).not.toHaveBeenCalled();
  });

  it("shows only Send when the running composer has a draft", () => {
    const onCancel = vi.fn();
    const onSend = vi.fn();
    const { getByTestId, queryByTestId } = renderBar({
      isBusy: true,
      hasDraft: true,
      isSendDisabled: false,
      onCancel,
      onSend,
    });
    expect(queryByTestId("composer-cancel-button")).toBeNull();
    fireEvent.click(getByTestId("composer-send-button"));
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onCancel).not.toHaveBeenCalled();
  });

  it("keeps the reason on disabled Send without substituting Stop", () => {
    const onCancel = vi.fn();
    const onSend = vi.fn();
    const reason = "too long: 8,001 / 8,000";
    const { getByTestId, queryByTestId } = renderBar({
      isBusy: true,
      hasDraft: true,
      isSendDisabled: false,
      sendDisabledReason: reason,
      onCancel,
      onSend,
    });
    const send = getByTestId("composer-send-button");
    expect(send).toBeDisabled();
    expect(send).toHaveAttribute("aria-description", reason);
    // The disabled button takes no pointer events, so the wrapper carries the tooltip.
    expect(send.parentElement).toHaveAttribute("title", reason);
    fireEvent.click(send);
    expect(onSend).not.toHaveBeenCalled();
    expect(queryByTestId("composer-cancel-button")).toBeNull();
    expect(onCancel).not.toHaveBeenCalled();
  });

  it("keeps the same Send button when the draft crosses the limit, so the send/stop crossfade does not replay", () => {
    const props = { isBusy: true, hasDraft: true, isSendDisabled: false, onSend: vi.fn(), onCancel: vi.fn() };
    const { getByTestId, rerender } = render(<TurnControlButton {...props} />);
    const send = getByTestId("composer-send-button");
    const glyph = send.firstElementChild;
    expect(send.parentElement).not.toHaveAttribute("title");

    rerender(<TurnControlButton {...props} sendDisabledReason="too long" />);
    expect(getByTestId("composer-send-button")).toBe(send);
    expect(send.firstElementChild).toBe(glyph);
    expect(send).toBeDisabled();
    expect(send.parentElement).toHaveAttribute("title", "too long");

    rerender(<TurnControlButton {...props} />);
    expect(getByTestId("composer-send-button")).toBe(send);
    expect(send).toBeEnabled();
    expect(send.parentElement).not.toHaveAttribute("title");
    expect(send).not.toHaveAttribute("aria-description");
  });

  it("the turn control carries no text label — icon plus accessible name only", () => {
    const { getByTestId } = renderBar({ hasDraft: true, isSendDisabled: false });
    const send = getByTestId("composer-send-button");
    // The old markup shipped a "전송" span plus a ⏎ keycap whose background and text both resolved to
    // `primary-foreground`, so the glyph read as an empty box. Nothing but the icon may live inside the button now.
    expect(send.textContent?.trim()).toBe("");
    expect(send.querySelector("kbd")).toBeNull();
    expect(send.querySelector("svg")).not.toBeNull();
    expect(send.getAttribute("aria-label")).toBeTruthy();
  });

  it("the command button opens ONE native menu whose first entry is the persona submenu", async () => {
    const nativeMenu = installNativeMenuMock();
    try {
      const { getByTestId } = renderBar({
        rolePresets: [mockPreset, codingPreset],
        activePresetId: "coding",
      });
      fireEvent.click(getByTestId(TEST_IDS.slashPickerTrigger));
      await waitFor(() => expect(nativeMenu.showDynamicMenu).toHaveBeenCalledOnce());
      const payload = nativeMenu.lastPayload();
      expect(typeof payload.requestId).toBe("string");
      const top = payload.sections[0]!.items;
      // 페르소나 first, then 커맨드 · 플러그인 · 스킬 in the order the builder keeps.
      expect(top[0]!.id).toBe("category:persona");
      expect(top[1]!.id).toBe("category:command");
      // Every persona is a radio row; the active one, and only it, is checked.
      expect(top[0]!.submenu).toEqual([
        { id: "persona:default", label: "기본", checked: false },
        { id: "persona:coding", label: "코딩", checked: true },
      ]);
    } finally {
      nativeMenu.restore();
    }
  });

  it("choosing a persona row applies it through the same selector the old button used", async () => {
    const nativeMenu = installNativeMenuMock();
    const onSelectPreset = vi.fn();
    try {
      const { getByTestId } = renderBar({
        rolePresets: [mockPreset, codingPreset],
        onSelectPreset,
      });
      fireEvent.click(getByTestId(TEST_IDS.slashPickerTrigger));
      await waitFor(() => expect(nativeMenu.showDynamicMenu).toHaveBeenCalledOnce());
      const payload = nativeMenu.lastPayload();
      expect(flattenItems(payload.sections[0]!.items).some((row) => row.id === "persona:coding")).toBe(true);
      // A reply for another request must not apply anything.
      act(() => { nativeMenu.emit({ requestId: "other", id: "persona:coding" }); });
      expect(onSelectPreset).not.toHaveBeenCalled();
      act(() => { nativeMenu.emit({ requestId: payload.requestId, id: "persona:coding" }); });
      expect(onSelectPreset).toHaveBeenCalledWith("coding");
    } finally {
      nativeMenu.restore();
    }
  });

  it("keeps the status row on one line and the context ring beside the turn control", () => {
    const { getByTestId } = renderBar();
    const row = getByTestId("iab-status-row");
    expect(row).toHaveClass("flex-nowrap", "whitespace-nowrap");
    expect(row).not.toHaveClass("flex-wrap");
    expect(row.querySelector("[role=status]")).toBeNull();
    expect(getByTestId("iab-status-model").textContent).toContain("gpt-5.4");
    expect(getByTestId("iab-status-model").querySelector("svg")).toBeTruthy();
    const ringHost = getByTestId("iab-status-ring");
    const trailing = getByTestId("iab-trailing");
    expect(trailing).toContainElement(ringHost);
    expect(trailing.firstElementChild).toBe(ringHost);
    expect(row).not.toContainElement(ringHost);
    expect(getByTestId("iab-sandbox-row")).not.toContainElement(ringHost);
    expect(ringHost.querySelector('[data-testid="ring-slot"]')).toBeTruthy();
  });

  it.each(["darwin", "linux", "win32"] as const)("uses platform-specific composer badge visibility for an isolated shell on %s", (platform) => {
    const { getByTestId, queryByRole } = renderBar({
      statusRow: {
        ...defaultStatusRow,
        sandboxCapability: {
          workerRestartPending: false,
          platform, enabled: true, available: true, kind: "full", reason: "",
          shellExecutionPlan: getHostShellExecutionPlanAuditProjection(buildHostShellExecutionPlan({
            platform, requestedSandbox: true, shellSubstrate: "mxc",
            activeCapability: {
              kind: "os-sandbox", confidence: "verified", platform, reason: "fixture",
              confines: { filesystem: true, process: true, network: true },
            },
          })),
          confines: { filesystem: true, process: true, network: true },
          shell: { state: "on", setting: true, envForced: false, causes: [] },
        },
      },
    });
    if (platform === "win32") {
      expect(getByTestId("sandbox-status")).toHaveTextContent(/^셸 샌드박스 켜짐$/);
    } else {
      expect(queryByRole("status")).toBeNull();
    }
  });

  it("keeps the model route accessible without an API-key billing disclosure", () => {
    const { getByTestId } = renderBar();
    const model = getByTestId("iab-status-model");
    expect(model.textContent).toContain("gpt-5.4");
    expect(model.textContent).not.toContain("OpenAI");
    // Hover and screen reader still get the model route.
    const label = `OpenAI · gpt-5.4 · ${t("bottomActionRow.reasoning")}: ${t("bottomActionRow.reasoningNone")}`;
    expect(model).toHaveAttribute("title", label);
    expect(model).toHaveAccessibleName(label);
  });

  it("keeps task, mode and model controls on one line before send at the minimum width", async () => {
    getSettings.mockResolvedValue({
      llm: {
        provider: "openai",
        activeChatRuntime: { kind: "subscription", provider: "chatgpt-plan", model: "gpt-5.4" },
      },
    });
    const taskTitle = "Review and verify every outstanding item in the release checklist before handing off";
    const taskAndGoalApi = {
      listSessionTasks: async () => [{ id: "task", status: "in_progress", content: taskTitle }],
      onSessionTasksChanged: () => () => undefined,
      getSessionGoal: async () => ({
        text: "Complete the release checklist", status: "running", round: 1, ceiling: 50,
        createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z",
      }),
      onSessionGoalChanged: () => () => undefined,
    } satisfies Pick<AveApi, "listSessionTasks" | "onSessionTasksChanged" | "getSessionGoal" | "onSessionGoalChanged">;
    const api = taskAndGoalApi as unknown as AveApi;
    const { findByTestId, getByTestId } = renderBar({
      tasksSlot: <SessionTasksPanel api={api} sessionId="session" />,
      goalSlot: <SessionGoalPanel api={api} sessionId="session" />,
      onOpenApprovalQueue: vi.fn(),
      statusRow: {
        ...defaultStatusRow,
        pendingApprovals: 12,
        sandboxCapability: {
          workerRestartPending: false,
          platform: "darwin", enabled: false, available: true, kind: "full", reason: "",
          shellExecutionPlan: getHostShellExecutionPlanAuditProjection(buildHostShellExecutionPlan({
            platform: "darwin", requestedSandbox: false,
            activeCapability: { kind: "none", confidence: "verified", platform: "darwin", reason: "fixture" },
          })),
          runtime: { available: false, kind: "none", reason: "" },
          confines: { filesystem: false, process: false, network: false },
          shell: { state: "off", setting: false, envForced: false, causes: [] },
        },
      },
    }, MAIN_WINDOW_MIN_WIDTH);
    const taskChip = await findByTestId("session-tasks-panel");
    const row = getByTestId("iab-status-row");
    const warning = getByTestId("sandbox-off-status");
    const actionBar = getByTestId("input-action-bar");
    expect(actionBar.querySelector('[data-testid="composer-shortcuts-button"]')).toBeNull();
    const send = getByTestId("composer-send-button");
    expect(actionBar).toContainElement(row);
    expect(actionBar.closest('[data-testid="composer-frame"]')).toHaveStyle({ width: `${MAIN_WINDOW_MIN_WIDTH}px` });
    expect(actionBar).toHaveClass("flex-nowrap");
    expect(row).toHaveClass("flex-nowrap", "whitespace-nowrap");
    const plan = await findByTestId("iab-status-plan-speed");
    const mode = getByTestId("iab-status-permission");
    const model = getByTestId("iab-status-model");
    expect(taskChip).toHaveAccessibleName(expect.stringContaining(taskTitle));
    expect(mode).toHaveAccessibleName(mode.title);
    expect(plan).toHaveAccessibleName(expect.stringContaining("ChatGPT"));
    expect(model).toHaveAccessibleName(`OpenAI · gpt-5.4 · ${t("bottomActionRow.reasoning")}: ${t("bottomActionRow.reasoningNone")}`);
    for (const control of [taskChip, mode, plan, model]) {
      expect(row).toContainElement(control);
      expect(control.compareDocumentPosition(send) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      control.focus();
      expect(control).toHaveFocus();
    }
    expect(send).toHaveClass("shrink-0");
    expect(taskChip.parentElement).toBe(row);
    expect(taskChip).toHaveClass("min-w-10", "shrink");
    expect(taskChip).not.toHaveClass("shrink-0");
    expect(getByTestId("session-tasks-collapsed-active")).toHaveClass("min-w-0", "truncate");
    expect(getByTestId("session-tasks-collapsed-active")).toHaveAttribute("title", taskTitle);
    expect(row).toContainElement(getByTestId("session-goal-panel"));
    expect(row).toContainElement(getByTestId("iab-status-pending"));
    const badgeRow = getByTestId("iab-sandbox-row");
    expect(badgeRow).toHaveClass("flex-wrap", "whitespace-nowrap");
    expect(actionBar.closest('[data-testid="composer-frame"]')?.nextElementSibling).toBe(badgeRow);
    expect(warning.parentElement?.parentElement).toBe(badgeRow);
    expect(warning.parentElement).toHaveClass("shrink-0");
    expect(warning).toHaveTextContent(/^샌드박스 꺼짐$/);
    expect(warning).toHaveAccessibleDescription(expect.stringContaining("설정에서 비활성화됨"));
  });

  it("writes the asking and reviewing modes in the text colour and marks only the allowing mode", () => {
    // Owner decision 2027-01-01. The word always names the mode; the caution mark is the allowing mode's second cue.
    for (const mode of ["strict", "auto", "allow"] as const) {
      const { getByTestId, unmount } = renderBar({
        statusRow: { ...defaultStatusRow, permissionMode: mode },
      });
      const perm = getByTestId("iab-status-permission");
      expect(perm.className).toContain("text-foreground");
      expect(perm.className).not.toMatch(/text-(destructive|warning|success)(\s|$)/);
      // No pill/outline (border-*) classes on the bare-text permission cell.
      expect(perm.className).not.toContain("border-");
      expect(perm.getAttribute("data-mode")).toBe(mode);
      expect(perm.querySelectorAll("svg.text-warning-fill")).toHaveLength(mode === "allow" ? 1 : 0);
      expect(perm.textContent?.trim().length).toBeGreaterThan(0);
      unmount();
    }
  });

  it("keeps the bulb in the model button as a long name truncates", () => {
    const display = "long-model-name".repeat(8);
    const { getByTestId } = renderBar({ statusRow: { ...defaultStatusRow, vendorModel: `OpenAI · ${display}` } });
    const model = getByTestId("iab-status-model");
    const bulb = getByTestId("iab-status-reasoning");
    expect(bulb.closest("button")).toBe(model);
    expect(bulb).toHaveClass("shrink-0");
    expect(bulb).toHaveAttribute("aria-hidden", "true");
    expect(bulb).not.toHaveAttribute("tabindex");
    expect(model.querySelector(".truncate")?.textContent).toBe(display);
    expect(model.textContent).toBe(display);
    expect(model).toHaveAccessibleName(expect.stringContaining(display));
  });

  it("renders the pending-approval count as a SEPARATE button before the permission cell", () => {
    const { getByTestId } = renderBar({
      statusRow: { ...defaultStatusRow, permissionMode: "auto", pendingApprovals: 2 },
    });
    // The count is its own button now; NOT appended to the permission label.
    expect(getByTestId("iab-status-pending").textContent).toContain("2");
    expect(getByTestId("iab-status-permission").textContent).not.toContain("2");
    // …and it precedes the permission cell.
    const pending = getByTestId("iab-status-pending");
    const permission = getByTestId("iab-status-permission");
    expect(pending.compareDocumentPosition(permission) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(getByTestId("permission-pending-badge").textContent).toContain("2");
  });

  it("opens the deferred approval queue from the pending-approval button", () => {
    const onOpenApprovalQueue = vi.fn();
    const onOpenPermissions = vi.fn();
    const { getByTestId } = renderBar({
      statusRow: { ...defaultStatusRow, permissionMode: "auto", pendingApprovals: 2 },
      onOpenApprovalQueue,
      onOpenPermissions,
    });
    fireEvent.click(getByTestId("iab-status-pending"));
    expect(onOpenApprovalQueue).toHaveBeenCalledTimes(1);
    expect(onOpenPermissions).not.toHaveBeenCalled();
  });
});

describe("status row with no connected provider", () => {
  // Owner report: a fresh profile showed "gpt-5.4-mini" and Reasoning Medium in this row, and a picker with
  // "OpenAI gpt-5.4-mini ✓", although no provider was connected. Main says "none"; the row must not invent a model.
  const noProvider: InputStatusRow = {
    vendorModel: "",
    activeChatModel: { kind: "none", reason: "no-connected-provider" },
    permissionMode: "strict",
    pendingApprovals: 0,
  };

  it("offers provider setup in place of a model and its reasoning control", () => {
    const onOpenModelSettings = vi.fn();
    const { getByTestId, queryByTestId } = renderBar({
      statusRow: noProvider,
      enableThinkingChat: true,
      onOpenModelSettings,
    });
    const cta = getByTestId("iab-status-model-setup");
    expect(cta).toHaveTextContent(t("bottomActionRow.setUpProvider"));
    expect(queryByTestId("iab-status-model")).toBeNull();
    expect(queryByTestId("iab-status-reasoning")).toBeNull();
    expect(getByTestId("iab-status-row").textContent).not.toMatch(/gpt-/);
    fireEvent.click(cta);
    expect(onOpenModelSettings).toHaveBeenCalledTimes(1);
  });

  it("opens the providers section of Model settings when the shell can route it", () => {
    const requests: SettingsSectionRequest[] = [];
    const unregister = handleSettingsSectionRequests((request) => { requests.push(request); });
    try {
      const onOpenModelSettings = vi.fn();
      const { getByTestId } = renderBar({ statusRow: noProvider, onOpenModelSettings });
      fireEvent.click(getByTestId("iab-status-model-setup"));
      expect(requests).toEqual([{ tab: "llm", section: MODEL_PROVIDERS_SECTION }]);
      expect(onOpenModelSettings).not.toHaveBeenCalled();
    } finally {
      unregister();
    }
  });

  it("keeps the picker for a retired provider, where picking resolves the notice", () => {
    const { getByTestId, queryByTestId } = renderBar({
      statusRow: {
        ...noProvider,
        vendorModel: "OpenAI · gpt-5.4",
        activeChatModel: { kind: "none", reason: "retired-provider" },
      },
    });
    expect(queryByTestId("iab-status-model-setup")).toBeNull();
    expect(getByTestId("iab-status-model")).toHaveTextContent("gpt-5.4");
  });

  it("names the model again once one is active (control)", () => {
    const { getByTestId, queryByTestId } = renderBar();
    expect(queryByTestId("iab-status-model-setup")).toBeNull();
    expect(getByTestId("iab-status-model")).toHaveTextContent("gpt-5.4");
  });
});

describe("permission card (status-row permission cell)", () => {
  beforeEach(() => {
    setMode.mockReset();
    reviewerDispatch.mockReset();
    setMode.mockImplementation(async (mode: string) => ({ ok: true, mode }));
    reviewerDispatch.mockResolvedValue({ ok: true });
  });

  it("opens the card listing every mode with the current one marked, instead of leaving for Settings", async () => {
    const onOpenPermissions = vi.fn();
    const { getByTestId, findByTestId } = renderBar({
      statusRow: { ...defaultStatusRow, permissionMode: "auto" },
      onOpenPermissions,
    });
    fireEvent.click(getByTestId("iab-status-permission"));
    const card = await findByTestId("permission-quick-picker");
    expect(onOpenPermissions).not.toHaveBeenCalled();
    // The same three modes Settings → Permissions offers, one marked current.
    const options = card.querySelectorAll("[role='option']");
    expect(options.length).toBe(3);
    const marked = card.querySelectorAll("[role='option'][aria-selected='true']");
    expect(marked.length).toBe(1);
    expect(marked[0].querySelector("[data-testid='permission-quick-picker-option:auto']")).toBeTruthy();
    // Labels are the ones the cell itself shows (the suite renders in Korean).
    expect(getByTestId("permission-quick-picker-option:auto").textContent).toContain(t("constants.execModeAutoLabel"));
    expect(getByTestId("permission-quick-picker-option:strict").textContent).toContain("기본");
  });

  it("applies a pick through one host mutation before closing", async () => {
    const { getByTestId, findByTestId, queryByTestId } = renderBar({
      statusRow: { ...defaultStatusRow, permissionMode: "strict" },
    });
    fireEvent.click(getByTestId("iab-status-permission"));
    await findByTestId("permission-quick-picker");
    fireEvent.click(getByTestId("permission-quick-picker-option:auto"));
    await waitFor(() => expect(setMode).toHaveBeenCalledWith("auto"));
    expect(setMode).toHaveBeenCalledTimes(1);
    expect(reviewerDispatch).not.toHaveBeenCalled();
    await waitFor(() => expect(queryByTestId("permission-quick-picker")).toBeNull());
  });

  it("closes with a session-only notice when the home folder refusal keeps the pick from being saved", async () => {
    setMode.mockResolvedValue({ ok: true, mode: "auto", notice: HOME_FOLDER_REFUSED });
    reviewerDispatch.mockResolvedValue({ ok: true, verb: "mode", settings: { mode: "llm", fallbackOnError: "deny" }, notice: HOME_FOLDER_REFUSED });
    const notice = vi.fn();
    const { getByTestId, findByTestId, queryByTestId } = render(
      <ApprovalSurfaceProvider value={{ notice } as unknown as ApprovalSurfaceContextValue}>
        <TooltipProvider>
          <ComposerStatusRow enableThinkingChat={false} onToggleThinking={vi.fn()}
            statusRow={{ ...defaultStatusRow, permissionMode: "strict" }} onOpenModelSettings={vi.fn()} />
        </TooltipProvider>
      </ApprovalSurfaceProvider>,
    );
    fireEvent.click(getByTestId("iab-status-permission"));
    await findByTestId("permission-quick-picker");
    fireEvent.click(getByTestId("permission-quick-picker-option:auto"));
    await waitFor(() => expect(queryByTestId("permission-quick-picker")).toBeNull());
    expect(notice).toHaveBeenCalledTimes(1);
    expect(notice).toHaveBeenCalledWith("이번 세션에만 적용됩니다. 내 계정만 Ave 폴더를 바꿀 수 있는지 확인하지 못해 설정을 저장하지 않았습니다. 폴더 권한을 수정한 뒤 Ave를 다시 시작하세요.");
  });

  it("stays open with the mark unmoved when the host refuses the pick", async () => {
    setMode.mockResolvedValue({ ok: false, error: "invalid-mode" });
    const { getByTestId, findByTestId } = renderBar({
      statusRow: { ...defaultStatusRow, permissionMode: "strict" },
    });
    fireEvent.click(getByTestId("iab-status-permission"));
    await findByTestId("permission-quick-picker");
    fireEvent.click(getByTestId("permission-quick-picker-option:allow"));
    await waitFor(() => expect(setMode).toHaveBeenCalledWith("allow"));
    expect(reviewerDispatch).not.toHaveBeenCalled();
    expect(getByTestId("permission-quick-picker")).toBeTruthy();
    expect(getByTestId("permission-quick-picker-option:strict").closest("[role='option']")?.getAttribute("aria-selected")).toBe("true");
  });

  it("picking the current mode just closes without a host call", async () => {
    const { getByTestId, findByTestId, queryByTestId } = renderBar({
      statusRow: { ...defaultStatusRow, permissionMode: "strict" },
    });
    fireEvent.click(getByTestId("iab-status-permission"));
    await findByTestId("permission-quick-picker");
    fireEvent.click(getByTestId("permission-quick-picker-option:strict"));
    await waitFor(() => expect(queryByTestId("permission-quick-picker")).toBeNull());
    expect(setMode).not.toHaveBeenCalled();
  });

  it("'more' leaves for Settings → Permissions and closes the card", async () => {
    const onOpenPermissions = vi.fn();
    const { getByTestId, findByTestId, queryByTestId } = renderBar({ onOpenPermissions });
    fireEvent.click(getByTestId("iab-status-permission"));
    await findByTestId("permission-quick-picker");
    fireEvent.click(getByTestId("permission-quick-picker-more"));
    expect(onOpenPermissions).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(queryByTestId("permission-quick-picker")).toBeNull());
  });

  it("offers no 'more' link where there is no Settings to go to", async () => {
    const { getByTestId, findByTestId, queryByTestId } = renderBar({ onOpenPermissions: undefined });
    fireEvent.click(getByTestId("iab-status-permission"));
    await findByTestId("permission-quick-picker");
    expect(queryByTestId("permission-quick-picker-more")).toBeNull();
  });
});

const optionValues = (card: HTMLElement) =>
  [...card.querySelectorAll("[role='option']")].map((option) => option.getAttribute("data-model-value"));
const findOption = (card: HTMLElement, value: string) => waitFor(() => {
  const option = card.querySelector<HTMLElement>(`[role='option'][data-model-value="${value}"]`);
  if (!option) throw new Error(`the picker does not offer ${value}`);
  return option;
});

describe("model card (status-row model cell)", () => {
  it.each([{ pinnedModels: [] }, { pinnedModels: ["gpt-5.4"] }])("releases retirement after explicitly picking the migrated model: %j", async ({ pinnedModels }) => {
    const settings = fakeAppSettings({ llm: {
      provider: "openai",
      retiredProvider: "copilot",
      pinnedModels,
      vendors: { openai: { model: "gpt-5.4" } },
    } });
    getSettings.mockResolvedValue(settings);
    hasApiKey.mockResolvedValue(true);
    updateSettings.mockImplementation(async (patch: { llm?: LLMSettingsPatch }) => {
      settings.llm = mergeLlmPatch(settings.llm, patch.llm ?? {}, settings.marketplace.installedProviderPresets);
      return settings;
    });
    const { getByTestId, findByTestId, queryByTestId } = renderBar();
    fireEvent.click(getByTestId("iab-status-model"));
    const card = await findByTestId("model-quick-picker");
    if (pinnedModels.length === 0) fireEvent.click(await findByTestId("model-picker-tab:api:openai"));
    const model = await findOption(card, "api:openai::gpt-5.4");
    await act(async () => { fireEvent.click(model); });
    await waitFor(() => expect(settings.llm.retiredProvider).toBeUndefined());
    expect(updateSettings).toHaveBeenCalledWith({ llm: { provider: "openai", vendors: { openai: { model: "gpt-5.4" } } } });
    await waitFor(() => expect(queryByTestId("model-quick-picker")).toBeNull());
  });

  /** Settings where two models are pinned and offered, and one pinned id is offered by nothing. */
  const settingsWithPins = () => ({
    activeChatModel: { kind: "api", vendor: "openai-compatible", model: "qwen3.8-27b-gguf" },
    llm: {
      provider: "openai-compatible",
      activeChatRuntime: { kind: "api" },
      vendors: {
        "openai-compatible": { model: "qwen3.8-27b-gguf", enableThinking: true, thinkingBudgetTokens: 10_000, baseUrl: "http://llm.example.test/v1" },
        claude: { model: "claude-sonnet-4-6", enableThinking: true, thinkingBudgetTokens: 10_000 },
      },
      streamSmoothing: "none",
      fallbackChain: [],
      modelListCache: {
        "openai-compatible\nhttp://llm.example.test/v1\n": {
          vendor: "openai-compatible",
          baseUrl: "http://llm.example.test/v1",
          endpoint: "http://llm.example.test/v1/models",
          models: ["qwen3.8-27b-gguf", "qwen3.8-27b-nvfp4"],
          fetchedAt: "2026-08-27T00:00:00.000Z",
        },
      },
      pinnedModels: ["qwen3.8-27b-nvfp4", "qwen3.8-27b-gguf", "gone-from-every-catalogue"],
    },
  });

  beforeEach(() => {
    getSettings.mockReset();
    updateSettings.mockReset();
    hasApiKey.mockReset().mockResolvedValue(false);
    listLlmModels.mockReset().mockResolvedValue({ ok: false, error: "model-list-fetch-failed" });
    subscriptionUseApiForChat.mockReset().mockResolvedValue({ ok: true });
    subscriptionUseForChat.mockReset().mockImplementation(async (provider) => ({ ok: true, status: signedIn(provider) }));
    // The one signed-in plan of this suite; the others are not installed.
    subscriptionRuntimeStatus.mockReset().mockImplementation(async (provider) => ({
      ok: true,
      status: provider === "codex" ? signedIn(provider) : { ...signedIn(provider), runtime: "not-configured", connection: "signed-out" },
    }));
    subscriptionListModels.mockReset().mockImplementation(async (provider) => ({
      ok: true, status: signedIn(provider), models: [{ id: "plan-large", displayName: "Plan Large", isDefault: true }],
    } as Awaited<ReturnType<AveApi["subscriptionListModels"]>>));
    getSettings.mockResolvedValue(settingsWithPins());
    updateSettings.mockResolvedValue({});
    choose.mockClear();
  });

  it("opens the card instead of leaving for Settings", async () => {
    const onOpenModelSettings = vi.fn();
    const { getByTestId, findByTestId } = renderBar({ onOpenModelSettings });
    fireEvent.click(getByTestId("iab-status-model"));
    expect(await findByTestId("model-quick-picker")).toBeTruthy();
    expect(onOpenModelSettings).not.toHaveBeenCalled();
  });

  it("colours the bulb by level, and draws no fill at all when off", async () => {
    // Each permitted depth has its own yellow, and OFF is the absence of the fill layer rather than
    // another colour; an unlit bulb has to be unmistakable, and any colour at level 0 reads as another depth.
    const outputTokenLimit = Number.MAX_SAFE_INTEGER;
    const rungs = getLlmThinkingBudgetRungs(outputTokenLimit);
    const fillTokens = new Map(Array.from(
      readRepoFile("src/styles.css").matchAll(/^\s*(--reasoning-fill-\d+):\s*(.+);$/gmu),
      (match) => [match[1]!, match[2]!] as const,
    ));
    const cases = [
      { budget: 10_000, enabled: false, level: "0" },
      ...rungs.map((rung, index) => ({ budget: rung.budget, enabled: true, level: String(index + 1) })),
    ];
    const seen = new Set<string>();
    for (const testCase of cases) {
      getSettings.mockResolvedValue({
        llm: {
          provider: "azure-foundry",
          vendors: { "azure-foundry": { thinkingBudgetTokens: testCase.budget, outputTokenLimit } },
        },
      });
      const { getByTestId, findByTestId, unmount } = renderBar({
        enableThinkingChat: testCase.enabled,
      });
      await findByTestId("iab-reasoning-gauge");
      await waitFor(() => {
        expect(getByTestId("iab-status-reasoning").getAttribute("data-level"))
          .toBe(testCase.level);
      });
      const gauge = getByTestId("iab-reasoning-gauge");
      const layers = gauge.querySelectorAll("svg");
      if (!testCase.enabled) {
        // The outline, and nothing behind it.
        expect(layers).toHaveLength(1);
      } else {
        expect(layers).toHaveLength(2);
        expect(layers[0]!.style.fill).toBe(`var(--reasoning-fill-${testCase.level})`);
        const token = layers[0]!.style.fill.match(/^var\((--reasoning-fill-\d+)\)$/u)?.[1];
        expect(token).toBeDefined();
        const colour = fillTokens.get(token!);
        expect(colour).toBeTruthy();
        // The fill is the FIRST layer, so the glyph's own lines draw over it. Painted on top, a solid colour swallows the bulb's outline and the control stops reading as a bulb at 12px.
        expect(layers[1]!.style.fill).toBe("");
        seen.add(colour!);
      }
      unmount();
    }
    // Every canonical preset must render a distinct colour that exists in the stylesheet, even when that preset needs a larger output ceiling.
    expect(seen.size).toBe(rungs.length);
  });

  it("opens the model card from its bulb and omits both bulb and level for unsupported models", async () => {
    const onOpenModelSettings = vi.fn();
    const { getByTestId, findByTestId, queryByTestId, unmount } = renderBar({ onOpenModelSettings, enableThinkingChat: true });
    const chip = getByTestId("iab-status-reasoning");
    expect(chip.getAttribute("data-level")).not.toBe("0");
    // The level is drawn, not spelled: the gauge fill has to track the level, and the word must not come back as visible text beside it.
    expect(getByTestId("iab-reasoning-gauge")).toBeTruthy();
    expect(chip.textContent).toBe("");
    const model = getByTestId("iab-status-model");
    expect(model).toHaveAccessibleName(expect.stringContaining(`${t("bottomActionRow.reasoning")}: `));
    expect(model.getAttribute("aria-label")).toBe(model.title);
    expect(model.title).not.toContain(t("bottomActionRow.reasoningNone"));
    fireEvent.click(chip);
    expect(await findByTestId("model-quick-picker")).toBeTruthy();
    expect(queryByTestId("reasoning-popover")).toBeNull();
    expect(onOpenModelSettings).not.toHaveBeenCalled();
    unmount();
    const without = renderBar({ onOpenModelSettings, reasoningAvailable: false });
    expect(without.queryByTestId("iab-status-reasoning")).toBeNull();
    const unsupported = without.getByTestId("iab-status-model");
    expect(unsupported).toHaveAccessibleName(defaultStatusRow.vendorModel);
    expect(unsupported).toHaveAttribute("title", defaultStatusRow.vendorModel);
    fireEvent.click(unsupported);
    await without.findByTestId("model-quick-picker");
    expect(without.queryByTestId("model-quick-picker-reasoning")).toBeNull();
  });

  const openPicker = async (view: ReturnType<typeof renderBar>) => {
    await act(async () => { fireEvent.click(view.getByTestId("iab-status-model")); });
    return view.findByTestId("model-quick-picker");
  };
  it("opens on a request for its own conversation, one made before it was drawn included, and registers while open", async () => {
    getSettings.mockResolvedValue(settingsWithPins());
    let present = 0;
    const countPresent = () => { present = getOnboardingBlockerCount(); };
    const stop = subscribeOnboardingBlockers(countPresent);
    try {
      const view = renderBar({ sessionId: "chat-a" });
      expect(view.queryByTestId("model-quick-picker")).toBeNull();
      act(() => { requestModelPicker("chat-a"); });
      const card = await view.findByTestId("model-quick-picker");
      expect(present).toBe(1);
      fireEvent.keyDown(card, { key: "Escape" });
      await waitFor(() => expect(view.queryByTestId("model-quick-picker")).toBeNull());
      expect(present).toBe(0);
      act(() => { requestModelPicker("chat-b"); });
      expect(view.queryByTestId("model-quick-picker")).toBeNull();
      expect(await renderBar({ sessionId: "chat-b" }).findByTestId("model-quick-picker")).toBeTruthy();
    } finally {
      stop();
    }
  });
  const onSubscription = (model: string | null) => {
    const base = settingsWithPins();
    return {
      ...base,
      activeChatModel: { kind: "subscription", provider: "codex", model },
      llm: { ...base.llm, activeChatRuntime: { kind: "subscription", provider: "codex", ...(model ? { model } : {}) } },
    };
  };

  /** Settings that name no model a chat can run on: a first run, or a provider that lost its key. */
  const withoutDefault = <T extends object>(settings: T) => ({ ...settings, activeChatModel: { kind: "none", reason: "no-model-selected" } });

  it("keeps a pick in its conversation and closes, with nothing written to Settings", async () => {
    const view = renderBar();
    const card = await openPicker(view);
    fireEvent.click(await findOption(card, "api:openai-compatible::qwen3.8-27b-nvfp4"));
    expect(choose).toHaveBeenCalledExactlyOnceWith({ kind: "api", vendor: "openai-compatible", model: "qwen3.8-27b-nvfp4" });
    await waitFor(() => expect(view.queryByTestId("model-quick-picker")).toBeNull());
    await openPicker(view);
    fireEvent.click(await waitFor(() => view.getByTestId("model-picker-tab:codex")));
    fireEvent.click(await findOption(view.getByTestId("model-quick-picker"), "codex::plan-large"));
    expect(choose).toHaveBeenLastCalledWith({ kind: "subscription", provider: "codex", model: "plan-large" });
    await act(async () => undefined);
    expect(updateSettings).not.toHaveBeenCalled();
    expect(subscriptionUseForChat).not.toHaveBeenCalled();
  });

  it("writes nothing for a plan that is signed out, or before the conversation is known", async () => {
    getSettings.mockResolvedValue(withoutDefault(onSubscription("plan-large")));
    const view = renderBar();
    const card = await openPicker(view);
    expect(view.getByTestId("model-picker-scope")).toHaveTextContent(t("modelPick.planSignedOut"));
    expect(view.getByTestId("model-picker-scope-settings")).toBeVisible();
    fireEvent.click(await findOption(card, "api:openai-compatible::qwen3.8-27b-nvfp4"));
    expect(choose).toHaveBeenCalledOnce();
    await waitFor(() => expect(view.queryByTestId("model-quick-picker")).toBeNull());
    expect(subscriptionUseApiForChat).not.toHaveBeenCalled();
    cleanup();
    getSettings.mockResolvedValue(settingsWithPins());
    const unknown = renderBar({}, undefined, null);
    fireEvent.click(await findOption(await openPicker(unknown), "api:openai-compatible::qwen3.8-27b-nvfp4"));
    expect(await unknown.findByTestId("model-quick-picker-refusal")).toHaveTextContent(t("modelPicker.saveFailed"));
    expect(choose).toHaveBeenCalledOnce();
    expect(updateSettings).not.toHaveBeenCalled();
  });

  it("says that the first pick is for new chats too while models are chosen by task", async () => {
    getSettings.mockResolvedValue(withoutDefault(settingsWithPins()));
    const view = renderBar({}, undefined, { ...CONVERSATION, view: { ...CONVERSATION.view, automatic: true, auto: "ready" } });
    await openPicker(view);
    expect(view.getByTestId("model-picker-scope")).toHaveTextContent(t("modelPick.newChatsToo"));
  });

  it("says where new chats get their model and leads there", async () => {
    const asked: SettingsSectionRequest[] = [];
    const stop = handleSettingsSectionRequests((request) => { asked.push(request); });
    const view = renderBar();
    await openPicker(view);
    expect(view.getByTestId("model-picker-scope")).toHaveTextContent(t("modelPick.newChats"));
    fireEvent.click(view.getByTestId("model-picker-scope-settings"));
    await waitFor(() => expect(asked).toEqual([{ tab: "llm", section: MODEL_CHOOSER_SECTION }]));
    stop();
  });

  it("opens on the favorites, in their order, with the model in use marked", async () => {
    const card = await openPicker(renderBar({}, undefined, null));
    await findOption(card, "api:openai-compatible::qwen3.8-27b-gguf");
    expect(optionValues(card)).toEqual([
      "api:openai-compatible::qwen3.8-27b-nvfp4",
      "api:openai-compatible::qwen3.8-27b-gguf",
    ]);
    expect(card.querySelector("[role='option'][aria-selected='true']")?.getAttribute("data-model-value"))
      .toBe("api:openai-compatible::qwen3.8-27b-gguf");
  });

  it("opens on the tab of the model in use when there are no favorites", async () => {
    getSettings.mockResolvedValue({ ...settingsWithPins(), llm: { ...settingsWithPins().llm, pinnedModels: [] } });
    const card = await openPicker(renderBar());
    await findOption(card, "api:openai-compatible::qwen3.8-27b-gguf");
    expect(card.querySelector("[role='tab'][aria-selected='true']")?.getAttribute("data-tab-id")).toBe("api:openai-compatible");
  });

  it("makes the first model the one in Settings too, and closes", async () => {
    getSettings.mockResolvedValue(withoutDefault(settingsWithPins()));
    const view = renderBar();
    const card = await openPicker(view);
    expect(view.getByTestId("model-picker-scope")).toHaveTextContent(t("modelPick.newChatsToo"));
    fireEvent.click(await findOption(card, "api:openai-compatible::qwen3.8-27b-nvfp4"));
    expect(updateSettings).toHaveBeenCalledWith({
      llm: {
        provider: "openai-compatible",
        vendors: { "openai-compatible": { model: "qwen3.8-27b-nvfp4" } },
      },
    });
    // Already on the API path: no runtime switch is sent.
    await waitFor(() => expect(view.queryByTestId("model-quick-picker")).toBeNull());
    expect(subscriptionUseApiForChat).not.toHaveBeenCalled();
    expect(choose).toHaveBeenCalledExactlyOnceWith({ kind: "api", vendor: "openai-compatible", model: "qwen3.8-27b-nvfp4" });
  });

  it("makes a plan picked first the one in Settings too", async () => {
    getSettings.mockResolvedValue(withoutDefault(settingsWithPins()));
    const view = renderBar();
    const card = await openPicker(view);
    fireEvent.click(await waitFor(() => view.getByTestId("model-picker-tab:codex")));
    fireEvent.click(await findOption(card, "codex::plan-large"));
    expect(subscriptionUseForChat).toHaveBeenCalledWith("codex", "plan-large");
    await waitFor(() => expect(view.queryByTestId("model-quick-picker")).toBeNull());
    expect(updateSettings).not.toHaveBeenCalled();
  });

  it("stays open and says why when a pick is refused", async () => {
    subscriptionUseForChat.mockResolvedValue({ ok: false, error: "subscription-runtime-unauthenticated" });
    getSettings.mockResolvedValue(withoutDefault(settingsWithPins()));
    const view = renderBar();
    const card = await openPicker(view);
    fireEvent.click(await waitFor(() => view.getByTestId("model-picker-tab:codex")));
    fireEvent.click(await findOption(card, "codex::plan-large"));
    expect(await view.findByTestId("model-quick-picker-refusal")).toHaveTextContent(t(ERROR_MESSAGE_KEYS["subscription-runtime-unauthenticated"]));
    updateSettings.mockRejectedValue(new Error("write failed"));
    fireEvent.click(view.getByTestId("model-picker-tab:api:openai-compatible"));
    fireEvent.click(await findOption(card, "api:openai-compatible::qwen3.8-27b-nvfp4"));
    await waitFor(() => expect(view.getByTestId("model-quick-picker-refusal")).toHaveTextContent(t("modelPicker.saveFailed")));
    expect(card).toBeInTheDocument();
  });

  /** Picks the plan model with the answer held back, and closes the card on it. */
  const pickPlanAndClose = async (view: ReturnType<typeof renderBar>) => {
    const answer = deferred<Awaited<ReturnType<AveApi["subscriptionUseForChat"]>>>();
    subscriptionUseForChat.mockReturnValue(answer.promise);
    const card = await openPicker(view);
    fireEvent.click(await waitFor(() => view.getByTestId("model-picker-tab:codex")));
    fireEvent.click(await findOption(card, "codex::plan-large"));
    expect(await findOption(card, "codex::plan-large")).toHaveAttribute("aria-disabled", "true");
    fireEvent.keyDown(card, { key: "Escape" });
    await waitFor(() => expect(view.queryByTestId("model-quick-picker")).toBeNull());
    return answer;
  };

  it("says why a pick was refused after the card was closed on it, and again in the next card", async () => {
    getSettings.mockResolvedValue(withoutDefault(settingsWithPins()));
    const view = renderBar();
    const answer = await pickPlanAndClose(view);
    await act(async () => { answer.resolve({ ok: false, error: "subscription-runtime-unauthenticated" }); });
    const reason = t(ERROR_MESSAGE_KEYS["subscription-runtime-unauthenticated"]);
    expect(view.getByRole("alert")).toHaveTextContent(reason);
    await openPicker(view);
    expect(view.getByTestId("model-quick-picker-refusal")).toHaveTextContent(reason);
    fireEvent.keyDown(view.getByTestId("model-quick-picker"), { key: "Escape" });
    await waitFor(() => expect(view.queryByRole("alert")).toBeNull());
  });

  it("says nothing when a newer choice overtook the pick", async () => {
    getSettings.mockResolvedValue(withoutDefault(settingsWithPins()));
    const view = renderBar();
    const answer = await pickPlanAndClose(view);
    await act(async () => { answer.resolve({ ok: false, error: "subscription-operation-failed", superseded: true }); });
    expect(view.queryByRole("alert")).toBeNull();
    const card = await openPicker(view);
    fireEvent.click(await waitFor(() => view.getByTestId("model-picker-tab:codex")));
    expect(await findOption(card, "codex::plan-large")).not.toHaveAttribute("aria-disabled");
  });

  it("keeps a reopened card open, with the pick still on its way, when the earlier pick finishes", async () => {
    getSettings.mockResolvedValue(withoutDefault(settingsWithPins()));
    const view = renderBar();
    const answer = await pickPlanAndClose(view);
    const card = await openPicker(view);
    fireEvent.click(await waitFor(() => view.getByTestId("model-picker-tab:codex")));
    expect(await findOption(card, "codex::plan-large")).toHaveAttribute("aria-disabled", "true");
    await act(async () => { answer.resolve({ ok: true, status: signedIn("codex") }); });
    expect(card).toBeInTheDocument();
    expect(await findOption(card, "codex::plan-large")).not.toHaveAttribute("aria-disabled");
  });

  it("leaves a subscription that main applied after this window last heard from it", async () => {
    updateSettings.mockResolvedValue(onSubscription("plan-large"));
    getSettings.mockResolvedValue(withoutDefault(settingsWithPins()));
    const view = renderBar();
    fireEvent.click(await findOption(await openPicker(view), "api:openai-compatible::qwen3.8-27b-nvfp4"));
    await waitFor(() => expect(subscriptionUseApiForChat).toHaveBeenCalledTimes(1));
  });

  it("does not let an API pick still being saved undo a newer subscription pick in another pane", async () => {
    getSettings.mockResolvedValue(withoutDefault(settingsWithPins()));
    const saved = deferred<unknown>();
    updateSettings.mockReturnValue(saved.promise);
    const older = renderBar({ sessionId: "chat-a" });
    fireEvent.click(await findOption(await openPicker(older), "api:openai-compatible::qwen3.8-27b-nvfp4"));
    older.unmount();
    const newer = renderBar({ sessionId: "chat-b" });
    const card = await openPicker(newer);
    fireEvent.click(await waitFor(() => newer.getByTestId("model-picker-tab:codex")));
    fireEvent.click(await findOption(card, "codex::plan-large"));
    await act(async () => { saved.resolve(onSubscription(null)); });
    expect(subscriptionUseForChat).toHaveBeenCalledWith("codex", "plan-large");
    expect(subscriptionUseApiForChat).not.toHaveBeenCalled();
  });

  /** The endpoint's own route plus an installed gateway, both with a listed model. */
  const settingsWithGateway = (presetId?: string) => {
    const base = settingsWithPins();
    const listing = (models: string[], baseUrl: string) => ({
      vendor: "openai-compatible", baseUrl, endpoint: `${baseUrl}/models`, models, fetchedAt: "2026-08-27T00:00:00.000Z",
    });
    return {
      ...base,
      marketplace: { installedProviderPresets: [{
        providerId: "example-gateway", label: "Example Gateway", baseUrl: "https://gateway.example.test/v1",
        defaultModel: "gateway-model", modelOptions: ["gateway-model"], requiresApiKey: true,
      }] },
      ...(presetId ? { activeChatModel: { ...base.activeChatModel, model: "gateway-model", marketplaceProviderPresetId: presetId } } : {}),
      llm: {
        ...base.llm,
        ...(presetId ? { marketplaceProviderPresetId: presetId } : {}),
        vendors: { ...base.llm.vendors, "openai-compatible": { ...base.llm.vendors["openai-compatible"], presetModels: { "example-gateway": "gateway-model" } } },
        modelListCache: {
          ...base.llm.modelListCache,
          "openai-compatible\nhttps://gateway.example.test/v1\nexample-gateway": listing(["gateway-model"], "https://gateway.example.test/v1"),
        },
      },
    };
  };
  const GATEWAY_ROW = "api:marketplace-provider:example-gateway";

  it("saves a gateway model under its gateway, and picking the plain endpoint leaves the gateway", async () => {
    hasApiKey.mockResolvedValue(true);
    getSettings.mockResolvedValue(withoutDefault(settingsWithGateway()));
    const view = renderBar();
    let card = await openPicker(view);
    fireEvent.click(await waitFor(() => view.getByTestId(`model-picker-tab:${GATEWAY_ROW}`)));
    fireEvent.click(await findOption(card, `${GATEWAY_ROW}::gateway-model`));
    expect(updateSettings).toHaveBeenLastCalledWith({ llm: {
      provider: "openai-compatible", marketplaceProviderPresetId: "example-gateway",
      vendors: { "openai-compatible": { presetModels: { "example-gateway": "gateway-model" } } },
    } });
    view.unmount();

    getSettings.mockResolvedValue(withoutDefault(settingsWithGateway("example-gateway")));
    const onGateway = renderBar();
    card = await openPicker(onGateway);
    fireEvent.click(await waitFor(() => onGateway.getByTestId("model-picker-tab:api:openai-compatible")));
    fireEvent.click(await findOption(card, "api:openai-compatible::qwen3.8-27b-nvfp4"));
    expect(updateSettings).toHaveBeenLastCalledWith({ llm: {
      provider: "openai-compatible", marketplaceProviderPresetId: "",
      vendors: { "openai-compatible": { model: "qwen3.8-27b-nvfp4" } },
    } });
  });

  /** A keyless endpoint that is set up, with no model saved and no list ever fetched. */
  const settingsWithoutList = () => {
    const base = settingsWithPins();
    return {
      ...base,
      activeChatModel: { ...base.activeChatModel, model: "" },
      llm: {
        ...base.llm,
        vendors: { ...base.llm.vendors, "openai-compatible": { ...base.llm.vendors["openai-compatible"], model: "" } },
        modelListCache: {},
        pinnedModels: [],
      },
    };
  };
  const ENDPOINT_LIST = {
    ok: true as const, vendor: "openai-compatible", endpoint: "http://llm.example.test/v1/models",
    models: ["served-model"], fetchedAt: "2026-08-27T00:00:00.000Z",
  };
  const closePicker = async (view: ReturnType<typeof renderBar>) => {
    fireEvent.keyDown(view.getByTestId("model-quick-picker"), { key: "Escape" });
    await waitFor(() => expect(view.queryByTestId("model-quick-picker")).toBeNull());
  };

  it("asks an endpoint for the list nobody has fetched, once per opening, and shows how that went", async () => {
    getSettings.mockResolvedValue(settingsWithoutList());
    const reply = deferred<Awaited<ReturnType<AveApi["listLlmModels"]>>>();
    listLlmModels.mockReturnValueOnce(reply.promise);
    const view = renderBar();
    await act(async () => {});
    expect(listLlmModels).not.toHaveBeenCalled();
    const card = await openPicker(view);
    await waitFor(() => expect(listLlmModels).toHaveBeenCalledTimes(1));
    expect(listLlmModels).toHaveBeenCalledWith(expect.objectContaining({ vendor: "openai-compatible", baseUrl: "http://llm.example.test/v1" }));
    const status = within(card).getByText(t("modelPicker.loading")).closest("[role='status']");
    expect(status).not.toBeNull();
    expect(card).not.toHaveTextContent(t("llmTab.chatAwaitingCatalogue"));

    await act(async () => { reply.resolve({ ok: false, error: "model-list-fetch-failed" }); });
    // The same live region changes its text, so a screen reader announces the failure once.
    expect(within(card).getByText(t("llmTab.chatCatalogueFailed")).closest("[role='status']")).toBe(status);
    expect(card).not.toHaveTextContent(t("modelPicker.loading"));
    await act(async () => { onSettingsUpdated.mock.lastCall?.[0](settingsWithoutList() as never); });
    expect(listLlmModels).toHaveBeenCalledTimes(1);

    await closePicker(view);
    listLlmModels.mockResolvedValueOnce(ENDPOINT_LIST);
    await findOption(await openPicker(view), "api:openai-compatible::served-model");
    expect(listLlmModels).toHaveBeenCalledTimes(2);
  });

  it("asks a provider with a stored key and no list", async () => {
    const base = settingsWithoutList();
    getSettings.mockResolvedValue({ ...base, llm: { ...base.llm, provider: "openai" }, activeChatModel: { kind: "api", vendor: "openai", model: "" } });
    hasApiKey.mockImplementation(async (vendor) => vendor === "openai");
    const view = renderBar();
    await openPicker(view);
    await waitFor(() => expect(listLlmModels).toHaveBeenCalledWith(expect.objectContaining({ vendor: "openai" })));
    expect(listLlmModels.mock.calls.filter(([request]) => request.vendor === "openai")).toHaveLength(1);
  });

  it("joins a list request that is still running when the picker is opened again", async () => {
    getSettings.mockResolvedValue(settingsWithoutList());
    const reply = deferred<Awaited<ReturnType<AveApi["listLlmModels"]>>>();
    listLlmModels.mockReturnValue(reply.promise);
    const view = renderBar();
    await openPicker(view);
    await closePicker(view);
    const card = await openPicker(view);
    expect(card).toHaveTextContent(t("modelPicker.loading"));
    await act(async () => { reply.resolve(ENDPOINT_LIST); });
    await findOption(card, "api:openai-compatible::served-model");
    expect(listLlmModels).toHaveBeenCalledTimes(1);
  });

  it("asks nothing for a listed provider, a missing key, a gateway chat is not on or a signed-out plan", async () => {
    const base = settingsWithGateway();
    const { "openai-compatible\nhttp://llm.example.test/v1\n": listed } = base.llm.modelListCache;
    getSettings.mockResolvedValue({
      ...base, llm: { ...base.llm, modelListCache: { "openai-compatible\nhttp://llm.example.test/v1\n": listed } },
    });
    hasApiKey.mockImplementation(async (vendor) => vendor === "marketplace-provider:example-gateway");
    subscriptionRuntimeStatus.mockImplementation(async (provider) => ({ ok: true, status: { ...signedIn(provider), connection: "signed-out" } }));
    const view = renderBar();
    await openPicker(view);
    await view.findByTestId(`model-picker-tab:${GATEWAY_ROW}`);
    await act(async () => {});
    expect(listLlmModels).not.toHaveBeenCalled();
    view.unmount();

    getSettings.mockResolvedValue({ ...settingsWithoutList(), llm: { ...settingsWithoutList().llm, provider: "openai" }, activeChatModel: { kind: "api", vendor: "openai", model: "" } });
    hasApiKey.mockResolvedValue(false);
    const keyless = renderBar();
    await openPicker(keyless);
    expect(await keyless.findByTestId("model-picker-connect")).toBeInTheDocument();
    expect(listLlmModels).not.toHaveBeenCalled();
  });

  it("closes on the model already in use without saving it again", async () => {
    const view = renderBar();
    const card = await openPicker(view);
    fireEvent.click(await findOption(card, "api:openai-compatible::qwen3.8-27b-gguf"));
    await waitFor(() => expect(view.queryByTestId("model-quick-picker")).toBeNull());
    expect(updateSettings).not.toHaveBeenCalled();
  });

  it("shows known models at once, before any settings or subscription read made on opening", async () => {
    getSettings.mockResolvedValue({ ...onSubscription("plan-large"), llm: { ...onSubscription("plan-large").llm, pinnedModels: [] } });
    subscriptionRuntimeStatus.mockReturnValue(new Promise(() => {}));
    const view = renderBar({}, undefined, null);
    await act(async () => {});
    getSettings.mockReturnValue(new Promise(() => {}));
    fireEvent.click(view.getByTestId("iab-status-model"));
    const card = view.getByTestId("model-quick-picker");
    expect(optionValues(card)).toEqual(["codex::plan-large"]);
    expect(card.querySelector("[role='option']")).toHaveAttribute("aria-selected", "true");
    expect(subscriptionRuntimeStatus.mock.calls.every(([, options]) => options === undefined)).toBe(true);
  });

  it("drops a disconnected subscription's models from an open picker and offers them again after sign-in", async () => {
    getSettings.mockResolvedValue({ ...onSubscription("plan-large"), llm: { ...onSubscription("plan-large").llm, pinnedModels: [] } });
    const view = renderBar({}, undefined, null);
    const card = await openPicker(view);
    await findOption(card, "codex::plan-large");
    subscriptionRuntimeStatus.mockImplementation(async (provider) => ({ ok: true, status: { ...signedIn(provider), connection: "signed-out" } }));
    await act(async () => { subscriptionStatusChanged?.({ provider: "codex" }); });
    expect(optionValues(card)).toEqual([]);
    expect(view.getByTestId("model-picker-connect")).toBeInTheDocument();
    subscriptionRuntimeStatus.mockImplementation(async (provider) => ({ ok: true, status: signedIn(provider) }));
    await act(async () => { subscriptionStatusChanged?.({ provider: "codex" }); });
    await findOption(card, "codex::plan-large");
  });

  it("marks the subscription's model, not the API model settings still hold, while a subscription answers", async () => {
    getSettings.mockResolvedValue(onSubscription("plan-large"));
    const view = renderBar();
    const card = await openPicker(view);
    await findOption(card, "api:openai-compatible::qwen3.8-27b-gguf");
    expect(card.querySelector("[role='option'][aria-selected='true']")).toBeNull();
    fireEvent.click(view.getByTestId("model-picker-tab:codex"));
    expect(await findOption(card, "codex::plan-large")).toHaveAttribute("aria-selected", "true");
  });

  it("keeps a starred subscription model in the same list as the starred API models", async () => {
    const view = renderBar();
    const card = await openPicker(view);
    fireEvent.click(await waitFor(() => view.getByTestId("model-picker-tab:codex")));
    await findOption(card, "codex::plan-large");
    fireEvent.click(view.getByTestId("model-picker-star:codex::plan-large"));
    expect(updateSettings).toHaveBeenCalledWith({
      llm: { pinnedModels: [...settingsWithPins().llm.pinnedModels, "subscription:codex:plan-large"] },
    });
    fireEvent.click(view.getByTestId("model-picker-tab:favorites"));
    expect(optionValues(card)).toContain("codex::plan-large");
  });

  it("takes a star back and says so when it was not saved", async () => {
    updateSettings.mockRejectedValue(new Error("write failed"));
    const view = renderBar();
    const card = await openPicker(view);
    await findOption(card, "api:openai-compatible::qwen3.8-27b-nvfp4");
    await act(async () => { fireEvent.click(view.getByTestId("model-picker-star:api:openai-compatible::qwen3.8-27b-nvfp4")); });
    expect(view.getByTestId("model-quick-picker-refusal")).toHaveTextContent(t("modelPicker.saveFailed"));
    expect(optionValues(card)).toContain("api:openai-compatible::qwen3.8-27b-nvfp4");
  });

  it("opens the provider settings from Connect", async () => {
    getSettings.mockResolvedValue(onSubscription("plan-large"));
    subscriptionRuntimeStatus.mockImplementation(async (provider) => ({ ok: true, status: { ...signedIn(provider), connection: "signed-out" } }));
    const requests: SettingsSectionRequest[] = [];
    const unregister = handleSettingsSectionRequests((request) => { requests.push(request); });
    try {
      const view = renderBar();
      await openPicker(view);
      fireEvent.click(await view.findByTestId("model-picker-tab:codex"));
      fireEvent.click(await view.findByTestId("model-picker-connect"));
      await waitFor(() => expect(requests).toEqual([{ tab: "llm", section: MODEL_PROVIDERS_SECTION }]));
      expect(view.queryByTestId("model-quick-picker")).toBeNull();
    } finally {
      unregister();
    }
  });

  it("returns focus to the shared model button when its bulb opened the card", async () => {
    const view = renderBar({ enableThinkingChat: true });
    fireEvent.click(view.getByTestId("iab-status-reasoning"));
    fireEvent.keyDown(await view.findByTestId("model-quick-picker"), { key: "Escape" });
    await waitFor(() => expect(view.getByTestId("iab-status-model")).toHaveFocus());
  });

  it("returns focus to the chip on Escape", async () => {
    const view = renderBar();
    await openPicker(view);
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    await waitFor(() => expect(view.queryByTestId("model-quick-picker")).toBeNull());
    await waitFor(() => expect(view.getByTestId("iab-status-model")).toHaveFocus());
  });

  it("carries the reasoning control and the way to the full catalogue", async () => {
    const onOpenModelSettings = vi.fn();
    const { getByTestId, findByTestId } = renderBar({ onOpenModelSettings });
    fireEvent.click(getByTestId("iab-status-model"));
    const card = await findByTestId("model-quick-picker");
    expect(card.querySelector("[data-testid='model-quick-picker-reasoning'] [data-testid='reasoning-range']")).toBeTruthy();
    expect(card).toHaveTextContent(t("bottomActionRow.reasoningScope"));
    fireEvent.click(card.querySelector("[data-testid='model-quick-picker-more']")!);
    await waitFor(() => expect(onOpenModelSettings).toHaveBeenCalledTimes(1));
  });

  it("opens the Model settings chooser from 모델 더보기 when the shell can route it", async () => {
    const requests: SettingsSectionRequest[] = [];
    // Settings take the chat's place, so the card has to be gone by then.
    let cardsLeft = -1;
    const unregister = handleSettingsSectionRequests((request) => {
      cardsLeft = document.querySelectorAll("[data-testid='model-quick-picker']").length;
      requests.push(request);
    });
    try {
      const onOpenModelSettings = vi.fn();
      const { getByTestId, findByTestId } = renderBar({ onOpenModelSettings });
      fireEvent.click(getByTestId("iab-status-model"));
      await findByTestId("model-quick-picker");
      fireEvent.click(getByTestId("model-quick-picker-more"));
      await waitFor(() => expect(requests).toEqual([{ tab: "llm", section: MODEL_CHOOSER_SECTION }]));
      expect(cardsLeft).toBe(0);
      expect(onOpenModelSettings).not.toHaveBeenCalled();
    } finally {
      unregister();
    }
  });
});

function ComposerWithCard() {
  const { capability, statusQueryFailed, refresh } = useSandboxCapability(window.ave.permission, onSettingsUpdated);
  const statusRow = { ...defaultStatusRow, sandboxCapability: capability, sandboxStatusQueryFailed: statusQueryFailed, refreshSandboxStatus: refresh };
  return (
    <TooltipProvider>
      <ConversationModelContext.Provider value={CONVERSATION}>
        <ComposerStatusRow statusRow={statusRow} onOpenPermissions={vi.fn()} enableThinkingChat={false} onToggleThinking={vi.fn()} onOpenModelSettings={vi.fn()} />
        <ComposerSandboxRow statusRow={statusRow} />
      </ConversationModelContext.Provider>
    </TooltipProvider>
  );
}

describe("permission card sandbox checkbox", () => {
  beforeEach(() => {
    relaunchApp.mockReset();
    relaunchApp.mockResolvedValue({ ok: true });
    sandboxCapability.mockReset();
    sandboxCapability.mockResolvedValueOnce(shellStatus()); // Initial composer read, before the card opens.
    updateSettings.mockReset();
    updateSecuritySettings.mockReset();
    sandboxCapability.mockResolvedValue(shellStatus());
  });

  async function openCard() {
    const view = render(<ComposerWithCard />);
    fireEvent.click(view.getByTestId("iab-status-permission"));
    await view.findByTestId("permission-quick-picker");
    await waitFor(() =>
      expect(view.getByTestId("permission-quick-picker-sandbox").getAttribute("data-state")).not.toBe("loading"),
    );
    return view;
  }

  async function togglePending() {
    sandboxCapability.mockResolvedValueOnce(shellStatus()).mockResolvedValue(shellStatus({ state: "pending-on", setting: true }));
    updateSecuritySettings.mockResolvedValue({ ok: true });
    const view = await openCard();
    await act(async () => { fireEvent.click(view.getByTestId("permission-quick-picker-sandbox-checkbox")); });
    await view.findByRole("dialog", { name: t("permissionsTab.sandboxRestartTitle") });
    return view;
  }

  it("prompts for a pending change and focuses Later without restarting", async () => {
    const view = await togglePending();
    const later = view.getByRole("button", { name: t("permissionsTab.sandboxRestartLater") });
    expect(later).toHaveFocus();
    fireEvent.click(later);
    await waitFor(() => expect(view.queryByRole("dialog", { name: t("permissionsTab.sandboxRestartTitle") })).toBeNull());
    expect(relaunchApp).not.toHaveBeenCalled();
    expect(view.getByTestId("permission-quick-picker-sandbox-status")).toHaveTextContent("재시작 후 켜짐");
  });

  it("restarts only after the dialog confirmation", async () => {
    const view = await togglePending();
    expect(relaunchApp).not.toHaveBeenCalled();
    await act(async () => { fireEvent.click(view.getByRole("button", { name: t("permissionsTab.sandboxRestartNow") })); });
    expect(relaunchApp).toHaveBeenCalledExactlyOnceWith();
  });

  it("does not prompt when the toggle returns to its boot value", async () => {
    sandboxCapability.mockResolvedValueOnce(shellStatus({ state: "pending-on", setting: true })).mockResolvedValue(shellStatus());
    updateSecuritySettings.mockResolvedValue({ ok: true });
    const view = await openCard();
    await act(async () => { fireEvent.click(view.getByTestId("permission-quick-picker-sandbox-checkbox")); });
    expect(view.queryByRole("dialog", { name: t("permissionsTab.sandboxRestartTitle") })).toBeNull();
    expect(relaunchApp).not.toHaveBeenCalled();
    expect(updateSecuritySettings).toHaveBeenCalledWith({ features: { osToolSandbox: false } });
  });

  it("shows a refused restart reason inside the confirmation dialog", async () => {
    relaunchApp.mockResolvedValue({ ok: false, error: "plugin-install-in-progress" });
    const view = await togglePending();
    await act(async () => { fireEvent.click(view.getByRole("button", { name: t("permissionsTab.sandboxRestartNow") })); });
    expect(view.getByRole("alert")).toHaveTextContent("확장 설치가 진행 중입니다. 완료된 후 다시 시도해 주세요.");
    expect(view.getByRole("dialog", { name: t("permissionsTab.sandboxRestartTitle") })).toBeTruthy();
  });

  it("sits at the foot of the card as a labelled checkbox whose status text describes it", async () => {
    sandboxCapability.mockResolvedValue(shellStatus({ state: "on", setting: true }));
    const { getByTestId, getByRole } = await openCard();
    const card = getByTestId("permission-quick-picker");
    expect(card.lastElementChild).toBe(getByTestId("permission-quick-picker-sandbox"));
    const checkbox = getByRole("checkbox", { name: "샌드박스" });
    expect(checkbox.getAttribute("aria-checked")).toBe("true");
    const status = getByTestId("permission-quick-picker-sandbox-status");
    expect(checkbox.getAttribute("aria-describedby")).toBe(status.id);
    expect(status.textContent).toBe("켜짐 — 셸이 OS 샌드박스 안에서 실행됩니다.");
  });

  it("shows off unchecked", async () => {
    const { getByRole, getByTestId } = await openCard();
    expect(getByRole("checkbox", { name: "샌드박스" }).getAttribute("aria-checked")).toBe("false");
    expect(getByTestId("permission-quick-picker-sandbox-status").textContent).toContain("꺼짐");
  });

  it.each([
    [["missing-bwrap"], "bubblewrap(bwrap)이 없거나 실행할 수 없음"],
    [["missing-bwrap", "dependency-check-failed"], "bubblewrap(bwrap)이 없거나 실행할 수 없음, 샌드박스 의존성 확인 실패"],
    [["init-failed"], "샌드박스 시작 실패"],
    [["ave-home-privacy-failed"], "AVE_HOME 비공개 보호를 확인할 수 없어 격리가 꺼져 있음"],
    [["linux-runtime-probe-failed"], "bubblewrap을 실행할 수 없음 (시작 점검 실패)"],
    [["windows-deny-unenforceable"], "보호된 경로가 네트워크 위치에 있어 차단 규칙을 보장할 수 없음"],
    [["windows-deny-path-unenforceable"], "보호된 경로를 안전하게 확인할 수 없어 차단 규칙을 보장할 수 없음"],
    [["shell-not-contained"], "이번 실행에서 셸 격리를 사용할 수 없어 셸 명령은 승인을 받은 뒤 격리 없이 실행됨"],
  ])("names the reason when the requested sandbox is unavailable (%j)", async (causes, reason) => {
    sandboxCapability.mockResolvedValue(shellStatus({ state: "unavailable", setting: true, causes }));
    const { getByRole, getByTestId } = await openCard();
    expect(getByRole("checkbox", { name: "샌드박스" }).getAttribute("aria-checked")).toBe("true");
    expect(getByTestId("permission-quick-picker-sandbox-status").textContent).toBe(`사용 불가: ${reason}`);
  });

  it("disables the checkbox on a platform with no sandbox and says so", async () => {
    sandboxCapability.mockResolvedValue(shellStatus({ state: "unsupported", causes: ["platform-unsupported"] }));
    const { getByRole, getByTestId } = await openCard();
    expect(getByRole("checkbox", { name: "샌드박스" }).hasAttribute("disabled")).toBe(true);
    expect(getByTestId("permission-quick-picker-sandbox-status").textContent).toBe("사용 불가: 이 플랫폼에서는 지원되지 않음");
  });

  it("writes only the shell setting, then shows the pending-restart state the host reports", async () => {
    sandboxCapability
      .mockResolvedValueOnce(shellStatus())
      .mockResolvedValue(shellStatus({ state: "pending-on", setting: true }));
    updateSecuritySettings.mockResolvedValue({ ok: true });
    const { getByRole, getByTestId } = await openCard();

    fireEvent.click(getByRole("checkbox", { name: "샌드박스" }));

    await waitFor(() => expect(getByTestId("permission-quick-picker-sandbox").getAttribute("data-state")).toBe("pending-on"));
    expect(updateSecuritySettings).toHaveBeenCalledTimes(1);
    expect(updateSecuritySettings).toHaveBeenCalledWith({ features: { osToolSandbox: true } });
    expect(Object.keys(updateSecuritySettings.mock.calls[0]![0].features)).toEqual(["osToolSandbox"]);
    expect(updateSettings).not.toHaveBeenCalled();
    expect(getByTestId("permission-quick-picker-sandbox-status").textContent)
      .toBe("재시작 후 켜짐 — Ave를 다시 시작하기 전까지 셸은 샌드박스 없이 실행됩니다.");
    // The card stays open: the pending line is the point of the click.
    expect(getByTestId("permission-quick-picker")).toBeTruthy();
  });

  it("turning it off while on also only writes the shell setting and shows pending-off", async () => {
    sandboxCapability
      .mockResolvedValueOnce(shellStatus({ state: "on", setting: true }))
      .mockResolvedValue(shellStatus({ state: "pending-off", setting: false }));
    updateSecuritySettings.mockResolvedValue({ ok: true });
    const { getByRole, getByTestId } = await openCard();

    fireEvent.click(getByRole("checkbox", { name: "샌드박스" }));

    await waitFor(() => expect(getByTestId("permission-quick-picker-sandbox").getAttribute("data-state")).toBe("pending-off"));
    expect(updateSecuritySettings).toHaveBeenCalledWith({ features: { osToolSandbox: false } });
    expect(getByTestId("permission-quick-picker-sandbox-checkbox").getAttribute("aria-checked")).toBe("false");
  });

  it("keeps the stored state and says the save failed when the host refuses the write", async () => {
    updateSecuritySettings.mockResolvedValue({ ok: false, error: "settings-write-failed" });
    const { getByRole, findByTestId } = await openCard();

    fireEvent.click(getByRole("checkbox", { name: "샌드박스" }));

    expect((await findByTestId("permission-quick-picker-sandbox-error")).textContent).toBe("샌드박스 설정을 저장하지 못했습니다.");
    expect(getByRole("checkbox", { name: "샌드박스" }).getAttribute("aria-checked")).toBe("false");
    expect(sandboxCapability).toHaveBeenCalledTimes(2);
  });

  it("does not offer a toggle the environment override would ignore", async () => {
    sandboxCapability.mockResolvedValue(shellStatus({ state: "on", setting: false, envForced: true }));
    const { getByRole, getByTestId } = await openCard();
    const checkbox = getByRole("checkbox", { name: "샌드박스" });
    expect(checkbox.getAttribute("aria-checked")).toBe("true");
    expect(checkbox.hasAttribute("disabled")).toBe(true);
    expect(getByTestId("permission-quick-picker-sandbox-forced").textContent).toContain("AVE_SANDBOX_ENABLED");
  });

  it("shares one host read per settings or settle event while the card is open", async () => {
    const view = await openCard();
    expect(sandboxCapability).toHaveBeenCalledTimes(2);
    sandboxCapability.mockResolvedValue(shellStatus({ state: "on", setting: true }));
    await act(async () => { onSettingsUpdated.mock.lastCall?.[0](fakeAppSettings()); });
    expect(sandboxCapability).toHaveBeenCalledTimes(3);
    expect(view.getByTestId("permission-quick-picker-sandbox")).toHaveAttribute("data-state", "on");
    await act(async () => { sandboxChangedHandler!(); });
    expect(sandboxCapability).toHaveBeenCalledTimes(4);
  });

  it("re-queries on the settle hint, keeps the newest answer over a late superseded one, and unsubscribes on unmount", async () => {
    offSandboxCapabilityChanged.mockClear();
    const deferred = () => {
      let resolve!: (value: ReturnType<typeof shellStatus>) => void;
      const promise = new Promise<ReturnType<typeof shellStatus>>((r) => { resolve = r; });
      return { promise, resolve };
    };
    const slow = deferred();
    const fast = deferred();
    const view = await openCard();
    const row = view.getByTestId("permission-quick-picker-sandbox");
    expect(row.getAttribute("data-state")).toBe("off");
    expect(sandboxChangedHandler).not.toBeNull();

    sandboxCapability.mockReturnValueOnce(slow.promise).mockReturnValueOnce(fast.promise);
    act(() => { sandboxChangedHandler!(); });
    act(() => { sandboxChangedHandler!(); });
    expect(sandboxCapability).toHaveBeenCalledTimes(4);

    await act(async () => { fast.resolve(shellStatus({ state: "on", setting: true })); await fast.promise; });
    expect(row.getAttribute("data-state")).toBe("on");
    // The earlier query answers last with a stale snapshot; it must not replace the settled one.
    await act(async () => { slow.resolve(shellStatus({ state: "unavailable", setting: true, causes: ["init-failed"] })); await slow.promise; });
    expect(row.getAttribute("data-state")).toBe("on");
    expect(view.getByTestId("permission-quick-picker-sandbox-status").textContent).toBe("켜짐 — 셸이 OS 샌드박스 안에서 실행됩니다.");

    view.unmount();
    expect(offSandboxCapabilityChanged).toHaveBeenCalledTimes(1);
    expect(sandboxChangedHandler).toBeNull();
  });

  it("says the status could not be read instead of showing a guess", async () => {
    sandboxCapability.mockRejectedValue(new Error("ipc down"));
    const { getByTestId, getByRole } = await openCard();
    expect(getByTestId("permission-quick-picker-sandbox").getAttribute("data-state")).toBe("error");
    expect(getByTestId("permission-quick-picker-sandbox-status").textContent).toBe("샌드박스 상태를 읽지 못했습니다.");
    expect(getByRole("checkbox", { name: "샌드박스" }).hasAttribute("disabled")).toBe(true);
  });

  it("shows a host status fault in red and still lets the user turn the setting off, which clears it", async () => {
    sandboxCapability
      .mockResolvedValueOnce(shellStatus({ state: "error", setting: true }))
      .mockResolvedValue(shellStatus({ state: "off", setting: false }));
    updateSecuritySettings.mockResolvedValue({ ok: true });
    const { getByRole, getByTestId } = await openCard();
    const checkbox = getByRole("checkbox", { name: "샌드박스" });
    expect(checkbox.hasAttribute("disabled")).toBe(false);
    const status = getByTestId("permission-quick-picker-sandbox-status");
    expect(status.textContent).toBe("상태 오류 — Ave가 샌드박스 상태를 판단하지 못했습니다. 로그를 확인하세요.");
    expect(status.className).toContain("ave-mark-destructive");

    fireEvent.click(checkbox);

    await waitFor(() => expect(getByTestId("permission-quick-picker-sandbox").getAttribute("data-state")).toBe("off"));
    expect(updateSecuritySettings).toHaveBeenCalledWith({ features: { osToolSandbox: false } });
  });

  it("opens Permissions settings when Windows shell isolation is unavailable", async () => {
    sandboxCapability.mockResolvedValue(shellStatus({ state: "unavailable", setting: true, causes: ["windows-deny-path-unenforceable"] }));
    const onOpenPermissions = vi.fn();
    const view = renderBar({ onOpenPermissions });
    fireEvent.click(view.getByTestId("iab-status-permission"));
    const link = await view.findByTestId("permission-quick-picker-more");
    fireEvent.click(link);
    expect(onOpenPermissions).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(view.queryByTestId("permission-quick-picker")).toBeNull());
  });

  it("offers no legacy setup link when Windows shell isolation is unavailable", async () => {
    sandboxCapability.mockResolvedValue(shellStatus({ state: "unavailable", setting: true, causes: ["windows-deny-unenforceable"] }));
    const view = await openCard();
    await waitFor(() =>
      expect(view.getByTestId("permission-quick-picker-sandbox").getAttribute("data-state")).toBe("unavailable"),
    );
    expect(view.queryByTestId("permission-quick-picker-sandbox-setup")).toBeNull();
  });
});

describe("localized configured route billing accessibility", () => {
  for (const locale of ["en", "ko"] as const) {
    it.each([
      ["optional keyed endpoint", undefined],
      ["keyless preset", "keyless-fixture"],
      ["keyed preset", "keyed-fixture"],
    ] as const)(`omits billing for %s in ${locale}`, async (_label, presetId) => {
      const { getLocale, setLocale } = await import("../../../../i18n/runtime.js");
      const { loadLocaleMessages } = await import("../../../../i18n/messages/index.js");
      const previousLocale = getLocale();
      await loadLocaleMessages(locale);
      setLocale(locale);
      try {
        const view = renderBar({ statusRow: {
          ...defaultStatusRow,
          activeChatModel: { kind: "api", vendor: "openai-compatible", model: "fixture-model", ...(presetId ? { marketplaceProviderPresetId: presetId } : {}) },
        } });
        const button = view.getByTestId("iab-status-model");
        const apiKeyText = locale === "en" ? "Billed to your configured API key." : "설정한 본인의 API 키로 청구됩니다.";
        expect(button).not.toHaveAccessibleDescription(apiKeyText);
        expect(button).not.toHaveAttribute("aria-describedby");
        expect(button).not.toHaveTextContent(apiKeyText);
        expect(button.getAttribute("title")).not.toContain(apiKeyText);
        expect(view.queryByTestId("iab-model-billing")).toBeNull();
        fireEvent.click(button);
        const card = await view.findByTestId("model-quick-picker");
        await findOption(card, "api:openai-compatible::qwen3.8-27b-nvfp4");
        expect(card).not.toHaveTextContent(apiKeyText);
      } finally {
        setLocale(previousLocale);
      }
    });
  }
});

describe("conversation shell route control", () => {
  function mockRoutes(availability: ConversationShellRouteStatus["availability"] = "available") {
    let listener: ((status: ConversationShellRouteStatus) => void) | undefined;
    const routes = new Map<string, ConversationShellRoute>();
    const status = (sessionId: string): ConversationShellRouteStatus => ({
      sessionId, route: routes.get(sessionId) ?? "contained", availability,
    });
    const setConversationShellRoute = vi.fn(async (sessionId: string, route: ConversationShellRoute) => {
      routes.set(sessionId, route);
      listener?.(status(sessionId));
      return { ok: true as const, status: status(sessionId) };
    });
    Object.assign(window.ave.permission, {
      getConversationShellRoute: vi.fn(async (sessionId: string) => ({ ok: true, status: status(sessionId) })),
      setConversationShellRoute,
      onConversationShellRouteChanged: (callback: typeof listener) => {
        listener = callback;
        return () => { listener = undefined; };
      },
    });
    return { setConversationShellRoute, publish: (sessionId: string) => listener?.(status(sessionId)), routes };
  }

  it("turns on in the popover and turns off from the persistent chip", async () => {
    const route = mockRoutes();
    const view = renderBar({ sessionId: "first" });
    fireEvent.click(view.getByTestId("iab-status-permission"));
    const toggle = await view.findByRole("checkbox", { name: t("inputActionBar.conversationIsolationLabel") });
    expect(toggle).not.toBeChecked();
    fireEvent.click(toggle);
    expect(await view.findByText(t("inputActionBar.conversationIsolationEffect"))).toBeVisible();
    expect(route.setConversationShellRoute).toHaveBeenLastCalledWith("first", "host");
    expect(toggle).toBeChecked();
    expect(view.queryByRole("alertdialog")).toBeNull();
    fireEvent.click(view.getByTestId("iab-status-permission"));
    const chip = view.getByTestId("composer-host-commands");
    expect(chip).toBeVisible();
    fireEvent.click(chip);
    await waitFor(() => expect(view.queryByTestId("composer-host-commands")).toBeNull());
    expect(route.setConversationShellRoute).toHaveBeenLastCalledWith("first", "contained");
  });

  it("shows a restore failure beside the chip with the permissions popover closed", async () => {
    const route = mockRoutes();
    route.routes.set("first", "host");
    route.setConversationShellRoute.mockRejectedValueOnce(new Error("Fixture IPC failure"));
    const view = renderBar({ sessionId: "first" });
    const chip = await view.findByTestId("composer-host-commands");
    fireEvent.click(chip);
    const error = t("inputActionBar.conversationIsolationUpdateFailed");
    expect(await view.findByRole("alert")).toHaveTextContent(error);
    expect(chip).toHaveAccessibleDescription(error);
    expect(chip).toBeEnabled();
    expect(view.queryByTestId("conversation-shell-route-row")).toBeNull();
    fireEvent.click(chip);
    await waitFor(() => expect(view.queryByTestId("composer-host-commands")).toBeNull());
    expect(view.queryByRole("alert")).toBeNull();
  });

  it("follows the active session and ignores route updates for other sessions", async () => {
    const route = mockRoutes();
    route.routes.set("first", "host");
    const row = (sessionId: string) => (
      <TooltipProvider>
        <ComposerStatusRow sessionId={sessionId} enableThinkingChat={false}
          onToggleThinking={vi.fn()} statusRow={defaultStatusRow} onOpenModelSettings={vi.fn()} />
      </TooltipProvider>
    );
    const view = render(row("first"));
    expect(await view.findByTestId("composer-host-commands")).toBeVisible();
    view.rerender(row("second"));
    act(() => route.publish("first"));
    expect(view.queryByTestId("composer-host-commands")).toBeNull();
    route.routes.set("second", "host");
    act(() => route.publish("second"));
    expect(await view.findByTestId("composer-host-commands")).toBeVisible();
  });

  it.each([
    ["workload-broker-active", "inputActionBar.conversationIsolationWorkloadBroker"],
    ["environment-forced", "inputActionBar.conversationIsolationEnvironmentForced"],
    ["home-trust-pending", "inputActionBar.conversationIsolationHomeTrustPending"],
    ["session-authority-withheld", "inputActionBar.conversationIsolationWithheld"],
  ] as const)("shows why the control is disabled when %s", async (availability, reason) => {
    const route = mockRoutes(availability);
    const view = renderBar({ sessionId: "first" });
    fireEvent.click(view.getByTestId("iab-status-permission"));
    const toggle = await view.findByRole("checkbox", { name: t("inputActionBar.conversationIsolationLabel") });
    expect(toggle).toBeDisabled();
    expect(view.getByText(t(reason))).toBeVisible();
    expect(route.setConversationShellRoute).not.toHaveBeenCalled();
  });

  it("hides the conversation control when the boot route cannot be toggled", async () => {
    mockRoutes("hidden");
    const view = renderBar({ sessionId: "first" });
    fireEvent.click(view.getByTestId("iab-status-permission"));
    await view.findByTestId("permission-quick-picker-sandbox");
    expect(view.queryByTestId("conversation-shell-route-row")).toBeNull();
  });
});
