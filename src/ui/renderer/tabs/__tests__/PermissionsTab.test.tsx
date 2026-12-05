// @vitest-environment jsdom
import "../../../../../test/renderer/setup.js";
import { installMockAveApi, mockJudgeGet } from "../../../../../test/renderer/mock-ave-api.js";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup } from "@testing-library/react";

// The real preload surface is used by the gesture test below; its ipcRenderer is routed to a fake main per test.
const { ipcInvoke, mainHandlers } = vi.hoisted(() => ({
  ipcInvoke: vi.fn(),
  mainHandlers: new Map<string, (...args: unknown[]) => unknown>(),
}));
vi.mock("electron", () => ({
  ipcMain: { handle: (channel: string, handler: (...args: unknown[]) => unknown) => mainHandlers.set(channel, handler) },
  ipcRenderer: { invoke: ipcInvoke, on: vi.fn(), removeListener: vi.fn(), send: vi.fn() },
}));

vi.mock("../../../../components/ui/scroll-area.js", () => ({
  ScrollArea: ({ children, className }: { children: ReactNode; className?: string }) => (
    <div className={className}>{children}</div>
  ),
}));

import { PermissionsTab } from "../PermissionsTab.js";
import { SettingsEditorProvider } from "../../context/SettingsEditorContext.js";
import { makeHookTrustRow as hook } from "./test-helpers.js";
import { renderPermissionsTab } from "./support/render-permissions-tab.js";
import type { HookTrustRow, PermissionReviewerDispatchResult, ScopedPermissionRuleError } from "../../types.js";
import type { AveHomePrivacyFailureCategory } from "../../../../shared/ave-home.js";
import { isPolicyUserEditable, type AdminPolicyDiagnostic, type PolicySource } from "../../../../shared/policy-editability.js";
import { getLocale, setLocale, t } from "../../../../i18n/runtime.js";
import { TEST_IDS, execModeTestId } from "../../../../shared/test-ids.js";
import { LONG_TOAST_TTL_MS } from "../../constants.js";
import { buildInternalApiSurface } from "../../../../preload/internal-api-surface.js";
import { PERMISSIONS } from "../../../../shared/ipc-channels.js";
import { requiredFixture } from "../../../../__tests__/support/required-fixture.js";
import { hostFrameEvent } from "../../../../__tests__/test-helpers.js";
import { setProcessPlatform } from "../../../../__tests__/support/process-platform.js";
import { assertSandboxWindowsExtensionPlan, type SandboxWindowsExtensionPlan, type SandboxWindowsExtensionReason } from "../../../../shared/sandbox-capability-info.js";

/** Mirrors the `PERMISSIONS.policyGet` handler: the host attaches `editable` from the real predicate.
 * Built here the same way so a renderer that goes back to reading `managed` directly fails these tests. */
function policyGetPayload(loaded: {
  requireExplicitApproval: boolean;
  managed: boolean;
  source: PolicySource;
  adminPath?: string;
} & AdminPolicyDiagnostic) {
  return { version: 1 as const, updatedAt: "2026-01-01T00:00:00.000Z", ...loaded, editable: isPolicyUserEditable(loaded) };
}

function reviewerResult(
  verb: "show" | "mode" | "fallback",
  mode: "disabled" | "llm",
  fallbackOnError: "deny" | "rule",
) {
  return {
    ok: true as const, verb,
    settings: { mode, fallbackOnError },
  };
}

function installApi(
  disabledBatches: HookTrustRow[][],
  envForcedSettings: readonly string[] = [],
) {
  const hookTrustList = vi.fn(async () => {
    const disabled = disabledBatches.shift() ?? [];
    return { ok: true as const, active: [], disabled, totalDisabled: disabled.length };
  });
  const ave = {
    relaunchApp: vi.fn<() => Promise<import("../../../../shared/app-relaunch.js").AppRelaunchResult>>(async () => ({ ok: true })),
    permission: {
      recentlyDeniedList: vi.fn(async () => ({ ok: true as const, entries: [], total: 0 })),
      onRecentlyDeniedChanged: vi.fn(() => () => undefined),
      egressGrantsList: vi.fn(async () => ({ ok: true as const, grants: [] })),
      egressGrantRevoke: vi.fn(async () => ({ ok: true as const })),
      getMode: vi.fn(async () => ({ mode: "default" })),
      setMode: vi.fn(async (mode: string) => ({ ok: true, mode })),
      onModeChanged: vi.fn(() => () => undefined),
      onConfigChanged: vi.fn(() => () => undefined),
      judgeGet: mockJudgeGet(),
      listRules: vi.fn(async () => []),
      listScopedRules: vi.fn(async () => ({ rules: [], errors: [] })),
      removeScopedRule: vi.fn(async () => ({ ok: true })),
      addRule: vi.fn(async () => ({ ok: true, rule: { pattern: "x", action: "allow" } })),
      removeRule: vi.fn(async () => ({ ok: true })),
      recentlyDeniedRerun: vi.fn(async () => ({ ok: true })),
      hookTrustList,
      dirDispatch: vi.fn(async () => ({
        ok: true as const,
        verb: "list" as const,
        defaults: [],
        userAdditions: [],
        effective: [],
      })),
      reviewerDispatch: vi.fn<(rawArgs: string) => Promise<PermissionReviewerDispatchResult>>(async (rawArgs: string) => {
        if (rawArgs === "show") {
          return reviewerResult("show", "disabled", "deny");
        }
        if (rawArgs === "mode llm") {
          return reviewerResult("mode", "llm", "deny");
        }
        if (rawArgs === "mode disabled") {
          return reviewerResult("mode", "disabled", "deny");
        }
        if (rawArgs === "fallback rule") {
          return reviewerResult("fallback", "llm", "rule");
        }
        throw new Error(`unexpected reviewerDispatch: ${rawArgs}`);
      }),
      sandboxCapability: vi.fn(async () => ({
        platform: "linux" as NodeJS.Platform,
        enabled: false,
        available: true,
        kind: "full" as const,
        reason: "ASRT (bwrap) confines filesystem, process, and network egress when enabled",
        potentialReason: "ASRT (bwrap) confines filesystem, process, and network egress when enabled",
        runtime: {
          available: false,
          kind: "none" as const,
          reason: "no OS sandbox configured for the host process",
        },
        workerRuntime: {
          available: false,
          kind: "none" as "none" | "full" | "partial",
          reason: "no OS sandbox configured for the host process",
        },
        confines: { filesystem: true, process: true, network: true },
      })),
    },
    policy: {
      get: vi.fn(async () => policyGetPayload({
        requireExplicitApproval: true,
        managed: false,
        source: "defaults",
      })),
      set: vi.fn(async () => ({ ok: true })),
    },
    userApproval: {
      list: vi.fn(async () => []),
      listSession: vi.fn(async () => []),
      record: vi.fn(async () => ({ ok: true })),
      revokeByKey: vi.fn(async () => ({ ok: true })),
    },
  };
  (globalThis as unknown as { window: typeof window }).window.ave = ave as never;
  const api = installMockAveApi({
    settings: { features: { osToolSandbox: false } },
    envForcedSettings,
  });
  Object.assign(ave.permission, { updateSecuritySettings: api.updateSettings });
  api.relaunchApp = ave.relaunchApp;
  return ave;
}

beforeEach(() => {
  delete (window as unknown as { ave?: unknown }).ave;
});

afterEach(() => {
  cleanup();
  delete (window as unknown as { ave?: unknown }).ave;
});

describe("PermissionsTab hook quarantine notice", () => {
  it("keeps an error banner until it is dismissed, and leaves nothing pending on unmount", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const api = installApi([[]]);
      api.permission.setMode.mockResolvedValueOnce({ ok: false, mode: "default" });
      const view = await act(async () => render(<PermissionsTab />));
      await act(async () => { fireEvent.click(screen.getByTestId(execModeTestId("auto"))); });
      expect(screen.getByTestId("notice-live-assertive")).toHaveTextContent("실행 모드 변경에 실패했습니다.");
      await act(async () => { await vi.advanceTimersByTimeAsync(LONG_TOAST_TTL_MS * 4); });
      expect(screen.getByText("실행 모드 변경에 실패했습니다.")).toBeTruthy();

      view.unmount();
      await act(async () => { await vi.advanceTimersByTimeAsync(LONG_TOAST_TTL_MS + 1); });
      expect(vi.getTimerCount()).toBe(0);
      expect(error).not.toHaveBeenCalled();
    } finally {
      cleanup();
      error.mockRestore();
      vi.useRealTimers();
    }
  });

  it("saves a permanent deny for the exact pending tool and canonical input", async () => {
    const api = installApi([[]]);
    const onExactDenySaved = vi.fn();
    const onDiscardExactDeny = vi.fn();

    await act(async () => {
      render(
        <PermissionsTab
          exactDenyDraft={{
            requestId: "approval-exact-1",
            toolName: "plugin:meeting_list_preps",
            args: { z: 2, a: 1 },
            source: "plugin",
            trustOrigin: "plugin-emitted",
            approvalCacheKey: "meeting:list-preps",
            verdictAtApproval: "medium",
          }}
          onExactDenySaved={onExactDenySaved}
          onDiscardExactDeny={onDiscardExactDeny}
        />,
      );
    });

    expect(screen.getByTestId("exact-deny-draft")).toHaveTextContent("plugin:meeting_list_preps");
    expect(screen.getByTestId("exact-deny-draft")).toHaveTextContent("이후의 일치하는 요청을 거부");
    await waitFor(() => expect(screen.getByTestId("exact-deny-focus-target")).toHaveFocus());

    await act(async () => {
      fireEvent.click(screen.getByTestId("save-exact-deny"));
    });

    expect(api.userApproval.record).toHaveBeenCalledWith(expect.objectContaining({
      requestId: "approval-exact-1",
      toolName: "plugin:meeting_list_preps",
      args: '{"a":1,"z":2}',
      source: "plugin",
      decision: "deny",
      scope: "persistent",
      trustOrigin: "plugin-emitted",
      approvalCacheKey: "meeting:list-preps",
    }));
    expect(onExactDenySaved).toHaveBeenCalledWith("approval-exact-1");
    expect(onDiscardExactDeny).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.getByTestId(TEST_IDS.settingsPageTitle)).toHaveFocus());
    expect(screen.getByTestId("notice-live-polite")).toHaveTextContent("plugin:meeting_list_preps");
  });

  it("keeps an exact-deny draft focused and cancellable when unrelated Settings loading fails", async () => {
    const api = installApi([[]]);
    api.permission.getMode.mockRejectedValueOnce(new Error("settings unavailable"));
    const onDiscardExactDeny = vi.fn();

    render(
      <PermissionsTab
        exactDenyDraft={{
          requestId: "approval-exact-load-failure",
          toolName: "bash",
          args: { command: "Remove-Item C:\\tmp\\artifact" },
          source: "builtin",
          verdictAtApproval: "high",
        }}
        onDiscardExactDeny={onDiscardExactDeny}
      />,
    );

    await waitFor(() => expect(screen.getByTestId("permissions-load-error-policy"))
      .toHaveTextContent("데이터를 불러오지 못했습니다."));
    // The thrown text is logged, not shown.
    expect(screen.getByTestId("permissions-load-error-policy").textContent).not.toContain("settings unavailable");
    expect(screen.getByTestId("exact-deny-draft")).toHaveTextContent("bash");
    await waitFor(() => expect(screen.getByTestId("exact-deny-focus-target")).toHaveFocus());

    fireEvent.click(screen.getByRole("button", { name: t("permissionsTab.cancelButton") }));
    expect(onDiscardExactDeny).toHaveBeenCalledTimes(1);
  });

  it("refocuses the editor when the same pending request re-enters from the dock", async () => {
    installApi([[]]);
    const draft = {
      requestId: "approval-exact-reenter",
      toolName: "read_file",
      args: { path: "C:\\workspace\\notes.md" },
      source: "builtin" as const,
      verdictAtApproval: "low" as const,
    };
    const { rerender } = render(<PermissionsTab exactDenyDraft={draft} />);
    await waitFor(() => expect(screen.getByTestId("exact-deny-focus-target")).toHaveFocus());

    screen.getByTestId(TEST_IDS.settingsPageTitle).focus();
    expect(screen.getByTestId(TEST_IDS.settingsPageTitle)).toHaveFocus();
    rerender(<PermissionsTab exactDenyDraft={{ ...draft }} />);

    await waitFor(() => expect(screen.getByTestId("exact-deny-focus-target")).toHaveFocus());
  });

  it("returns focus to the live dock Settings link after exact-deny cancellation", async () => {
    installApi([[]]);

    function FocusHarness() {
      const [draft, setDraft] = useState<{
        requestId: string;
        toolName: string;
        args: unknown;
        source: "builtin";
        verdictAtApproval: "low";
      } | null>({
        requestId: "approval-exact-cancel-focus",
        toolName: "read_file",
        args: { path: "C:\\workspace\\notes.md" },
        source: "builtin" as const,
        verdictAtApproval: "low" as const,
      });
      return (
        <>
          <button type="button" data-testid={TEST_IDS.openPermanentDenySettings}>
            Return to exact deny
          </button>
          <PermissionsTab
            exactDenyDraft={draft}
            onDiscardExactDeny={() => setDraft(null)}
          />
        </>
      );
    }

    render(<FocusHarness />);
    await waitFor(() => expect(screen.getByTestId("exact-deny-focus-target")).toHaveFocus());
    fireEvent.click(screen.getByRole("button", { name: t("permissionsTab.cancelButton") }));

    await waitFor(() => expect(screen.getByTestId(TEST_IDS.openPermanentDenySettings)).toHaveFocus());
    expect(screen.queryByTestId("exact-deny-draft")).toBeNull();
  });

  it("shows the four user-facing permission policy choices and their read behavior", async () => {
    installApi([[]]);

    await renderPermissionsTab();

    expect(screen.getByTestId(execModeTestId("default"))).toHaveTextContent("쓰기 허용");
    expect(screen.getByTestId(execModeTestId("default"))).toHaveTextContent("복구 가능한 프로젝트 파일 변경");
    expect(screen.getByTestId(execModeTestId("strict"))).toHaveTextContent("기본");
    expect(screen.getByTestId(execModeTestId("strict"))).toHaveTextContent("일반 읽기와 읽기 전용으로 입증된 샌드박스 명령을 허용");
    expect(screen.getByTestId(execModeTestId("auto"))).toHaveTextContent(t("constants.execModeAutoLabel"));
    expect(screen.getByTestId(execModeTestId("auto"))).toHaveTextContent("나머지는 리뷰어가 검증");
    expect(screen.getByTestId(execModeTestId("allow"))).toHaveTextContent("허용");
  });

  it("keeps the rendered mode unchanged when durable mode confirmation fails", async () => {
    const api = installApi([[]]);
    api.permission.setMode.mockResolvedValueOnce({
      ok: false,
      error: "approval-denied",
      message: "사용자가 모드 변경을 거부했습니다.",
    });

    await renderPermissionsTab();

    expect(screen.getByTestId(execModeTestId("default"))).toBeTruthy();

    await act(async () => {
      fireEvent.click(screen.getByTestId(execModeTestId("auto")));
    });

    expect(api.permission.setMode).toHaveBeenCalledWith("auto");
    expect(api.permission.reviewerDispatch).not.toHaveBeenCalledWith("mode llm");
    // main's free-text message is logged; the screen shows localized copy and the code.
    expect(screen.getByText("실행 모드 변경에 실패했습니다. (approval-denied)")).toBeTruthy();
    expect(screen.queryByText("사용자가 모드 변경을 거부했습니다.")).toBeNull();
    const defaultButton = screen.getByTestId(execModeTestId("default"));
    const autoButton = screen.getByTestId(execModeTestId("auto"));
    expect(defaultButton.className).toContain("border-primary");
    expect(autoButton.className).not.toContain("border-primary");
  });

  it("marks the returned mode active after durable mode confirmation succeeds", async () => {
    const api = installApi([[]]);

    await renderPermissionsTab();

    await act(async () => {
      fireEvent.click(screen.getByTestId(execModeTestId("auto")));
    });

    expect(api.permission.reviewerDispatch).not.toHaveBeenCalledWith("mode llm");
    expect(api.permission.setMode).toHaveBeenCalledWith("auto");
    expect(api.permission.reviewerDispatch.mock.calls.map(([verb]) => verb)).toEqual(["show"]);
    expect(api.permission.setMode).toHaveBeenCalledTimes(1);
    const autoButton = screen.getByTestId(execModeTestId("auto"));
    expect(autoButton.className).toContain("border-primary");
  });

  it("maps full allow policy to allow mode and disables background reviewer", async () => {
    const api = installApi([[]]);
    api.permission.getMode.mockResolvedValueOnce({ mode: "auto" });
    api.permission.reviewerDispatch.mockImplementation(async (rawArgs: string) => {
      if (rawArgs === "show") {
        return reviewerResult("show", "llm", "deny");
      }
      if (rawArgs === "mode disabled") {
        return reviewerResult("mode", "disabled", "deny");
      }
      throw new Error(`unexpected reviewerDispatch: ${rawArgs}`);
    });

    await renderPermissionsTab();
    await act(async () => {
      fireEvent.click(screen.getByTestId(execModeTestId("allow")));
    });

    expect(api.permission.reviewerDispatch).not.toHaveBeenCalledWith("mode disabled");
    expect(api.permission.setMode).toHaveBeenCalledWith("allow");
    expect(api.permission.setMode).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId(execModeTestId("allow")).className).toContain("border-primary");
  });

  it("hydrates the active mode from durable settings on mount", async () => {
    const api = installApi([[]]);
    api.permission.getMode.mockResolvedValueOnce({ mode: "auto" });

    await renderPermissionsTab();

    const autoButton = screen.getByTestId(execModeTestId("auto"));
    expect(autoButton.className).toContain("border-primary");
  });

  it("does not render the notice when no hooks are quarantined", async () => {
    installApi([[]]);
    let container: HTMLElement;
    await act(async () => {
      const rendered = render(<PermissionsTab />);
      container = rendered.container;
    });

    expect(container!.querySelector('[data-testid="hook-quarantine-notice"]')).toBeNull();
  });

  it("renders a non-modal notice with the hooks list slash path", async () => {
    installApi([[hook("pre-scan.sh")]]);
    await renderPermissionsTab();

    expect(screen.getByTestId("hook-quarantine-notice")).toBeTruthy();
    expect(screen.getByText("검토 대기 1")).toBeTruthy();
    expect(screen.getByText("/permission hooks list")).toBeTruthy();
    expect(screen.getByTestId("hook-quarantine-notice").textContent).toContain("pre-scan.sh");
  });

  it("clears the notice after the quarantined list becomes empty", async () => {
    const api = installApi([[hook("pre-scan.sh")], []]);
    await renderPermissionsTab();
    expect(screen.getByTestId("hook-quarantine-notice")).toBeTruthy();

    await act(async () => {
      fireEvent.click(screen.getAllByText("새로고침")[0]);
    });

    expect(api.permission.hookTrustList).toHaveBeenCalledTimes(2);
    expect(screen.queryByTestId("hook-quarantine-notice")).toBeNull();
  });

  it("does not render the reviewer settings section", async () => {
    const api = installApi([[]]);

    await renderPermissionsTab();

    expect(api.permission.reviewerDispatch).toHaveBeenCalledWith("show");
    expect(screen.getAllByText("명시 액션 필수").length).toBeGreaterThan(0);

    expect(screen.queryByTestId("reviewer-active-llm-source")).toBeNull();
    expect(screen.queryByTestId("reviewer-fallback-select")).toBeNull();
    expect(screen.queryByTestId("reviewer-framework-panel")).toBeNull();
    expect(screen.queryByTestId("reviewer-cli-mapping-panel")).toBeNull();
    expect(screen.queryByTestId(TEST_IDS.reviewerPromptPanel)).toBeNull();
    expect(screen.queryByTestId("permissions-legacy-auto-mode-banner")).toBeNull();
    expect(screen.queryByTestId("reviewer-llm-degraded-banner")).toBeNull();
  });

  it("keeps hidden reviewer auto-wiring and shows only the prompt collapse inside auto", async () => {
    const api = installApi([[]]);

    await renderPermissionsTab();

    await act(async () => {
      fireEvent.click(screen.getByTestId(execModeTestId("auto")));
    });

    expect(api.permission.reviewerDispatch).not.toHaveBeenCalledWith("mode llm");
    expect(api.permission.reviewerDispatch.mock.calls.map(([verb]) => verb)).toEqual(["show"]);
    expect(screen.queryByTestId("reviewer-active-llm-source")).toBeNull();
    expect(screen.queryByTestId("reviewer-provider-select")).toBeNull();
    expect(screen.queryByTestId("reviewer-fallback-select")).toBeNull();
    expect(screen.queryByTestId("reviewer-model-input")).toBeNull();
    expect(screen.queryByTestId("reviewer-framework-panel")).toBeNull();
    expect(screen.getByTestId(TEST_IDS.reviewerPromptPanel)).toBeTruthy();
    expect(screen.getByTestId(execModeTestId("auto"))).toContainElement(screen.getByTestId(TEST_IDS.reviewerPromptPanel));
    expect(screen.queryByText("검증 프롬프트")).toBeNull();
    expect(screen.getByTestId("reviewer-system-prompt")).toHaveTextContent("UNTRUSTED_INPUT");
    expect(screen.queryByTestId("reviewer-mode-llm")).toBeNull();
    expect(screen.queryByTestId("reviewer-mode-disabled")).toBeNull();
  });

  it("refreshes an already-open Settings tab when another window changes permission mode", async () => {
    const api = installApi([[]]);
    api.permission.getMode
      .mockResolvedValueOnce({ mode: "default" })
      .mockResolvedValue({ mode: "auto" });

    await renderPermissionsTab();

    expect(screen.queryByTestId(TEST_IDS.reviewerPromptPanel)).toBeNull();
    const onModeChanged = api.permission.onModeChanged.mock.calls[0]?.[0] as ((mode: string) => void) | undefined;
    expect(onModeChanged).toBeTruthy();

    await act(async () => {
      onModeChanged?.("auto");
    });

    expect(screen.getByTestId(TEST_IDS.reviewerPromptPanel)).toBeTruthy();
    expect(screen.getByTestId(execModeTestId("auto"))).toContainElement(screen.getByTestId(TEST_IDS.reviewerPromptPanel));
  });

  it("does not expose the reviewer fallback policy in Settings", async () => {
    const api = installApi([[]]);

    await renderPermissionsTab();
    await act(async () => {
      fireEvent.click(screen.getByTestId(execModeTestId("auto")));
    });

    expect(screen.queryByTestId("reviewer-fallback-select")).toBeNull();
    expect(screen.getByTestId(TEST_IDS.reviewerPromptPanel)).toBeTruthy();
    expect(screen.getByTestId(execModeTestId("auto"))).toContainElement(screen.getByTestId(TEST_IDS.reviewerPromptPanel));
    expect(api.permission.reviewerDispatch).not.toHaveBeenCalledWith(
      expect.stringMatching(/^fallback\b/),
    );
  });

  it("offers the reviewer model through the chat model chooser, not legacy provider/model controls", async () => {
    const api = installApi([[]]);
    (api.permission as Record<string, unknown>).judgeGet = mockJudgeGet({
      chatModel: "openai/chat-model",
      modelOptions: [{ vendor: "claude", model: "claude-reviewer" }],
    });

    await renderPermissionsTab();
    await act(async () => {
      fireEvent.click(screen.getByTestId(execModeTestId("auto")));
    });

    const picker = await screen.findByTestId("permission-reviewer-model");
    // Unset is a stored choice that names what it follows: the chat model.
    expect(picker).toHaveTextContent(t("permissionJudge.followChatModelNamed", { model: "openai/chat-model" }));
    expect(screen.queryByTestId("reviewer-provider-select")).toBeNull();
    expect(screen.queryByTestId("reviewer-model-input")).toBeNull();
    expect(screen.queryByTestId("reviewer-active-llm-source")).toBeNull();
    expect(screen.getByTestId(execModeTestId("auto"))).toContainElement(screen.getByTestId(TEST_IDS.reviewerPromptPanel));
    expect(api.permission.reviewerDispatch).not.toHaveBeenCalledWith(
      expect.stringMatching(/^(provider|model)\b/),
    );
  });

  it("saves a picked reviewer model, and unset again, through the judge settings", async () => {
    const api = installApi([[]]);
    const judgeGet = mockJudgeGet({
      chatModel: "openai/chat-model",
      modelOptions: [{ vendor: "claude", model: "claude-reviewer" }],
    });
    const judgeSet = vi.fn(async (settings: { model: unknown }) => ({
      ...(await judgeGet()), settings: { ...(await judgeGet()).settings, model: settings.model },
    }));
    Object.assign(api.permission, { judgeGet, judgeSet });

    await renderPermissionsTab();
    const picker = await screen.findByTestId("permission-reviewer-model");
    const pick = async (label: RegExp) => {
      fireEvent.keyDown(picker, { key: "ArrowDown" });
      const option = await waitFor(() => {
        const found = [...document.querySelectorAll<HTMLElement>("[role='option']")]
          .find((row) => label.test(row.textContent ?? ""));
        if (!found) throw new Error("chooser not open yet");
        return found;
      });
      option.focus();
      fireEvent.keyDown(option, { key: "Enter" });
    };
    await pick(/claude-reviewer/);
    await waitFor(() => expect(judgeSet).toHaveBeenCalledTimes(1));
    expect(judgeSet).toHaveBeenLastCalledWith(expect.objectContaining({
      model: { vendor: "claude", model: "claude-reviewer" },
    }));

    await pick(new RegExp(t("permissionJudge.followChatModel")));
    await waitFor(() => expect(judgeSet).toHaveBeenCalledTimes(2));
    expect(judgeSet).toHaveBeenLastCalledWith(expect.objectContaining({ model: null }));
  });

  it("says so when the selected reviewer model is unavailable", async () => {
    const api = installApi([[]]);
    (api.permission as Record<string, unknown>).judgeGet = mockJudgeGet({
      model: { vendor: "claude", model: "retired-reviewer" },
      reviewerModelUnavailable: true,
    });

    await renderPermissionsTab();

    expect(await screen.findByTestId("permission-reviewer-model-unavailable"))
      .toHaveTextContent("선택한 검토 모델을 사용할 수 없습니다. 사용 가능한 모델을 고르거나 채팅 모델 따르기로 바꿀 때까지 자동 검토 대신 직접 확인을 요청합니다.");
    expect(screen.getByTestId("permission-reviewer-model")).toHaveTextContent("retired-reviewer");
  });

  it.each(["en", "ko"] as const)("shows the reviewer model choices without a threshold control in auto (%s)", async (locale) => {
    const previousLocale = getLocale();
    setLocale(locale);
    try {
      const api = installApi([[]]);
      api.permission.getMode.mockResolvedValueOnce({ mode: "auto" });
      api.permission.reviewerDispatch.mockImplementation(async (rawArgs: string) => {
        if (rawArgs === "show") {
          return reviewerResult("show", "llm", "deny");
        }
        throw new Error(`unexpected reviewerDispatch: ${rawArgs}`);
      });

      await renderPermissionsTab();
      expect(screen.queryByTestId("interactive-auto-approve-select")).toBeNull();
      const behavior = screen.getByTestId("auto-review-behavior");
      const expected = locale === "en"
        ? ["low and medium risk", "accept it", "cite your instructions once for another review", "or ask you", "Review errors or interruptions ask you", "one-time approval without review"]
        : ["저·중위험은 허용", "거부를 받아들이거나", "사용자의 지시를 근거로 한 번 더 검토를 요청하거나", "사용자에게 확인을 요청", "오류나 검증 중단은 사용자에게 확인", "리뷰어를 거치지 않고 이번 한 번 승인"];
      for (const outcome of expected) expect(behavior).toHaveTextContent(outcome);
      expect(api.permission.reviewerDispatch).toHaveBeenCalledTimes(1);
      expect(screen.queryByTestId("permissions-legacy-auto-mode-banner")).toBeNull();
      expect(screen.getByTestId(TEST_IDS.reviewerPromptPanel)).toBeTruthy();
      expect(screen.getByTestId(execModeTestId("auto"))).toContainElement(screen.getByTestId(TEST_IDS.reviewerPromptPanel));
    } finally {
      setLocale(previousLocale);
    }
  });

  it("keeps the active mode unchanged when main cannot configure the reviewer", async () => {
    const api = installApi([[]]);
    api.permission.setMode.mockResolvedValueOnce({ ok: false, error: "reviewer-mode-change-failed", message: "missing provider" } as never);
    await renderPermissionsTab();
    await act(async () => { fireEvent.click(screen.getByTestId(execModeTestId("auto"))); });
    expect(api.permission.setMode).toHaveBeenCalledExactlyOnceWith("auto");
    expect(api.permission.reviewerDispatch.mock.calls.map(([verb]) => verb)).toEqual(["show"]);
    expect(screen.getByTestId(execModeTestId("default")).className).toContain("border-primary");
    expect(screen.getByTestId(execModeTestId("auto")).className).not.toContain("border-primary");
    expect(screen.getByText(/reviewer-mode-change-failed/)).toBeTruthy();
    expect(document.body.textContent).not.toContain("missing provider");
  });

  it("warns once that the pick lasts this session when the home folder refusal keeps it from being saved", async () => {
    const api = installApi([[]]);
    api.permission.setMode.mockResolvedValueOnce({ ok: true, mode: "auto", notice: "home-folder-refused" });
    api.permission.reviewerDispatch.mockImplementation(async (rawArgs: string) => {
      if (rawArgs === "show") return reviewerResult("show", "disabled", "deny");
      if (rawArgs === "mode llm") return { ...reviewerResult("mode", "llm", "deny"), notice: "home-folder-refused" as const };
      throw new Error(`unexpected reviewerDispatch: ${rawArgs}`);
    });

    await renderPermissionsTab();
    await act(async () => {
      fireEvent.click(screen.getByTestId(execModeTestId("auto")));
    });

    // The mode and reviewer still apply for the session; neither step reports an error over the warning.
    expect(screen.getByTestId(execModeTestId("auto")).className).toContain("border-primary");
    expect(screen.getAllByText("이번 세션에만 적용됩니다. 내 계정만 Ave 폴더를 바꿀 수 있는지 확인하지 못해 설정을 저장하지 않았습니다. 폴더 권한을 수정한 뒤 Ave를 다시 시작하세요.")).toHaveLength(1);
    expect(screen.queryByText(/이전 설정으로 복원했습니다/)).toBeNull();
  });

  it("adds and removes additional directories through the slash-backed IPC", async () => {
    const api = installApi([[]]);
    api.permission.dirDispatch.mockImplementation(async (rawArgs: string) => {
      if (rawArgs === "list") {
        return {
          ok: true as const,
          verb: "list" as const,
          defaults: [],
          userAdditions: [],
          effective: [],
        };
      }
      if (rawArgs === "allow /tmp/ave-extra") {
        return {
          ok: true as const,
          verb: "allow" as const,
          persisted: ["/tmp/ave-extra"],
          sessionOnly: false,
          warnings: [],
        };
      }
      return {
        ok: true as const,
        verb: "deny" as const,
        persisted: [],
      };
    });

    await renderPermissionsTab();

    await act(async () => {
      fireEvent.change(screen.getByPlaceholderText("경로 (예: ~/Documents/project)"), {
        target: { value: "/tmp/ave-extra" },
      });
      fireEvent.click(screen.getAllByText("추가").at(-1)!);
    });

    expect(api.permission.dirDispatch).toHaveBeenCalledWith("allow /tmp/ave-extra");
    expect(screen.getByText("/tmp/ave-extra")).toBeTruthy();

    await act(async () => {
      fireEvent.click(screen.getAllByText("✕").at(-1)!);
    });

    expect(api.permission.dirDispatch).toHaveBeenCalledWith("deny /tmp/ave-extra");
  });

  it("keeps the settings pane scroll position after removing an additional directory", async () => {
    const api = installApi([[]]);
    api.permission.dirDispatch.mockImplementation(async (rawArgs: string) => {
      if (rawArgs === "list") {
        return {
          ok: true as const,
          verb: "list" as const,
          defaults: [],
          userAdditions: ["/tmp/a", "/tmp/b", "/tmp/c"],
          effective: ["/tmp/a", "/tmp/b", "/tmp/c"],
        };
      }
      if (rawArgs === "deny /tmp/b") {
        return {
          ok: true as const,
          verb: "deny" as const,
          persisted: ["/tmp/a", "/tmp/c"],
        };
      }
      throw new Error(`unexpected dirDispatch: ${rawArgs}`);
    });
    const requestAnimationFrameSpy = vi
      .spyOn(window, "requestAnimationFrame")
      .mockImplementation((cb: FrameRequestCallback) => {
        cb(0);
        return 1;
      });

    await act(async () => {
      render(
        <div className="ave-settings-scroll">
          <PermissionsTab />
        </div>,
      );
    });

    const scroller = document.querySelector<HTMLElement>(".ave-settings-scroll")!;
    scroller.scrollTop = 720;
    const row = screen.getByText("/tmp/b").closest("tr")!;
    const removeButton = row.querySelector("button")!;

    await act(async () => {
      fireEvent.click(removeButton);
    });

    expect(api.permission.dirDispatch).toHaveBeenCalledWith("deny /tmp/b");
    expect(screen.queryByText("/tmp/b")).toBeNull();
    expect(scroller.scrollTop).toBe(720);

    requestAnimationFrameSpy.mockRestore();
  });

  it("requires an explicit warning acknowledgement before saving risky directories", async () => {
    const api = installApi([[]]);
    api.permission.dirDispatch.mockImplementation(async (rawArgs: string) => {
      if (rawArgs === "list") {
        return {
          ok: true as const,
          verb: "list" as const,
          defaults: [],
          userAdditions: [],
          effective: [],
        };
      }
      if (rawArgs === "allow /tmp/project/.git") {
        return {
          ok: false as const,
          error: "directory has adjacency warnings; explicit acknowledgement required",
          warnings: ["path contains .git"],
          requiresAcknowledgement: true,
        };
      }
      if (rawArgs === "allow --ack-warnings /tmp/project/.git") {
        return {
          ok: true as const,
          verb: "allow" as const,
          persisted: ["/tmp/project/.git"],
          sessionOnly: false,
          warnings: ["path contains .git"],
        };
      }
      throw new Error(`unexpected dirDispatch: ${rawArgs}`);
    });

    await renderPermissionsTab();

    await act(async () => {
      fireEvent.change(screen.getByPlaceholderText("경로 (예: ~/Documents/project)"), {
        target: { value: "/tmp/project/.git" },
      });
      fireEvent.click(screen.getAllByText("추가").at(-1)!);
    });

    expect(screen.getByTestId("directory-warning-confirmation")).toBeTruthy();
    expect(screen.queryByText("/tmp/project/.git")).toBeNull();

    await act(async () => {
      fireEvent.click(screen.getByText("경고 확인 후 추가"));
    });

    expect(api.permission.dirDispatch).toHaveBeenCalledWith("allow --ack-warnings /tmp/project/.git");
    expect(screen.getByText("/tmp/project/.git")).toBeTruthy();
  });

  it("renders fixed review behavior and the prompt panel for auto", async () => {
    const api = installApi([[]]);
    api.permission.getMode.mockResolvedValueOnce({ mode: "auto" });
    await renderPermissionsTab();
    expect(screen.getByTestId(TEST_IDS.reviewerPromptPanel)).toBeTruthy();
    expect(screen.getByTestId(execModeTestId("auto"))).toContainElement(screen.getByTestId(TEST_IDS.reviewerPromptPanel));
    expect(screen.queryByTestId("permissions-legacy-auto-mode-banner")).toBeNull();
    expect(screen.queryByTestId("reviewer-active-llm-source")).toBeNull();
    expect(screen.queryByTestId("reviewer-framework-panel")).toBeNull();
  });

  // The reviewer config only exists under auto, so other modes show none of its panels or banners.
  function hiddenReviewerCase(mode: "strict" | "allow") {
    return async () => {
      const api = installApi([[]]);
      api.permission.getMode.mockResolvedValueOnce({ mode });
      await renderPermissionsTab();
      expect(screen.queryByTestId("reviewer-framework-panel")).toBeNull();
      expect(screen.queryByTestId("permissions-legacy-auto-mode-banner")).toBeNull();
    };
  }

  it("hides the reviewer section (and its banners) entirely under strict mode", hiddenReviewerCase("strict"));
  it("hides the reviewer section entirely under allow mode", hiddenReviewerCase("allow"));

  it("does NOT render the auto-mode auto-approve-off banner under non-auto modes", async () => {
    installApi([[]]);
    // Default = mode "default" → reviewer section (and its banner) hidden.
    await renderPermissionsTab();
    expect(screen.queryByTestId("permissions-legacy-auto-mode-banner")).toBeNull();
  });
});

describe("PermissionsTab — explicit-approval policy editability", () => {
  const CHECKBOX_LABEL = t("permissionsTab.approvalDialogCheckboxAriaLabel");

  it("shows the invalid administrative policy cause with edits locked", async () => {
    const api = installApi([[]]);
    const reason = "untrusted policy file at D:\\machine\\Ave\\policy.json (owner S-1-5-21-1001)";
    api.policy.get.mockResolvedValueOnce(policyGetPayload({ requireExplicitApproval: true, managed: true, source: "admin", adminStatus: "invalid", adminReason: reason }));
    await renderPermissionsTab();
    expect(screen.getByLabelText(CHECKBOX_LABEL)).toBeDisabled();
    expect(screen.getByText(`관리자 정책을 신뢰하거나 읽을 수 없습니다. 승인이 필수이며 정책을 수정할 수 없습니다. ${reason}`)).toBeVisible();
  });

  it("enables the checkbox when no admin policy is deployed", async () => {
    installApi([[]]);
    await renderPermissionsTab();
    expect(screen.getByLabelText(CHECKBOX_LABEL)).not.toBeDisabled();
    expect(screen.queryByTitle("IT 관리자 설정")).toBeNull();
  });

  // The case the `managed` flag alone gets wrong: an admin-dir policy that pins requireExplicitApproval without
  // claiming `managed`. loadPolicy returns managed:false + source:"admin", savePolicy still refuses every write.
  it("locks the checkbox for an admin-dir policy that does not set managed:true", async () => {
    const api = installApi([[]]);
    api.policy.get.mockResolvedValueOnce(policyGetPayload({
      requireExplicitApproval: true,
      managed: false,
      source: "admin",
      adminPath: "/etc/ave/policy.json",
    }));
    await renderPermissionsTab();
    expect(screen.getByLabelText(CHECKBOX_LABEL)).toBeDisabled();
    expect(screen.getByTitle("IT 관리자 설정")).toBeTruthy();
    expect(screen.getByText(/\/etc\/ave\/policy.json/)).toBeTruthy();
  });

  function lockedPolicyCase(policy: Parameters<typeof policyGetPayload>[0]) {
    return async () => {
      const api = installApi([[]]);
      api.policy.get.mockResolvedValueOnce(policyGetPayload(policy));
      await renderPermissionsTab();
      expect(screen.getByLabelText(CHECKBOX_LABEL)).toBeDisabled();
    };
  }

  it("locks the checkbox for a merged admin+user policy with managed:false", lockedPolicyCase({ requireExplicitApproval: false, managed: false, source: "merged", adminPath: "/etc/ave/policy.json" }));
  it("locks the checkbox for a user policy with managed:true", lockedPolicyCase({ requireExplicitApproval: true, managed: true, source: "user" }));
});

describe("PermissionsTab — OS sandbox toggle and capability rendering", () => {
  it.each([
    ["en", /this device’s network.*Direct connections.*local addresses are refused.*always refuses loopback and unspecified addresses.*Other destinations follow Ave’s network rules/u],
    ["ko", /이 기기의 네트워크.*로컬 주소로 직접 연결할 수 없습니다.*루프백 주소와 미지정 주소를 항상 거부합니다.*그 밖의 목적지는 Ave의 네트워크 규칙을 따릅니다/u],
  ] as const)("describes local port access and saves through security settings in %s", async (locale, description) => {
    const previousLocale = getLocale();
    setLocale(locale);
    try {
      const ave = installApi([]);
      ave.permission.sandboxCapability.mockResolvedValue({ ...await ave.permission.sandboxCapability(), platform: "darwin" });
      settingsApi().updateSettings.mockResolvedValue({ features: { isolatedCommandLocalPorts: true } });
      await act(async () => { render(<PermissionsTab />); });
      const control = screen.getByRole("switch", { name: t("permissionsTab.localPortsLabel") });
      expect(control).toHaveAttribute("aria-checked", "false");
      expect(control).toHaveAccessibleDescription(description);
      fireEvent.click(control);
      await waitFor(() => expect(control).toHaveAttribute("aria-checked", "true"));
      expect(settingsApi().updateSettings).toHaveBeenCalledWith({ features: { isolatedCommandLocalPorts: true } });
    } finally {
      setLocale(previousLocale);
    }
  });

  it("shows the private network namespace limit on Linux", async () => {
    installApi([]);
    await act(async () => { render(<PermissionsTab />); });
    expect(screen.getByText(t("permissionsTab.localPortsLinuxLimit"))).toBeInTheDocument();
    expect(screen.queryByRole("switch", { name: t("permissionsTab.localPortsLabel") })).toBeNull();
  });

  function settingsApi() {
    return window.aveApi as unknown as {
      getSettings: ReturnType<typeof vi.fn>;
      updateSettings: ReturnType<typeof vi.fn>;
    };
  }

  async function togglePending(scope: "shell" | "worker", state: "pending-on" | "pending-off" = "pending-on") {
    const api = installApi([[]]);
    const base = await api.permission.sandboxCapability();
    const initiallyEnabled = state === "pending-off";
    api.permission.sandboxCapability.mockResolvedValue({
      ...base, workerRestartPending: false,
      shell: { state: initiallyEnabled ? "on" : "off", setting: initiallyEnabled, envForced: false, causes: [] },
    } as never);
    settingsApi().getSettings.mockResolvedValue({ features: { osToolSandbox: initiallyEnabled, pluginWorkerConfinement: initiallyEnabled } });
    settingsApi().updateSettings.mockResolvedValue({ ok: true });
    await renderPermissionsTab();
    api.permission.sandboxCapability.mockResolvedValue({
      ...base, workerRestartPending: scope === "worker",
      shell: { state: scope === "shell" ? state : "off", setting: !initiallyEnabled, envForced: false, causes: [] },
    } as never);
    await act(async () => { fireEvent.click(screen.getByTestId(scope === "shell" ? "os-sandbox-toggle" : "worker-confinement-toggle")); });
    await screen.findByRole("dialog", { name: t("permissionsTab.sandboxRestartTitle") });
    return api;
  }

  it("prompts for a shell change and Later preserves the pending restart action", async () => {
    const api = await togglePending("shell");
    const later = screen.getByRole("button", { name: t("permissionsTab.sandboxRestartLater") });
    expect(later).toHaveFocus();
    fireEvent.click(later);
    expect(screen.queryByRole("dialog", { name: t("permissionsTab.sandboxRestartTitle") })).toBeNull();
    expect(api.relaunchApp).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: t("permissionsTab.sandboxRestartNow") }));
    expect(screen.getByRole("dialog", { name: t("permissionsTab.sandboxRestartTitle") })).toBeTruthy();
    expect(api.relaunchApp).not.toHaveBeenCalled();
  });

  it("confirms a pending shell disable before invoking relaunch", async () => {
    const api = await togglePending("shell", "pending-off");
    expect(api.relaunchApp).not.toHaveBeenCalled();
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: t("permissionsTab.sandboxRestartNow") })); });
    expect(api.relaunchApp).toHaveBeenCalledExactlyOnceWith();
  });

  it("prompts for pending worker confinement and restarts only on confirmation", async () => {
    const api = await togglePending("worker");
    expect(api.relaunchApp).not.toHaveBeenCalled();
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: t("permissionsTab.sandboxRestartNow") })); });
    expect(api.relaunchApp).toHaveBeenCalledExactlyOnceWith();
    expect(settingsApi().updateSettings).toHaveBeenCalledWith({ features: { pluginWorkerConfinement: true } });
  });

  it("allows a pending worker disable to be deferred", async () => {
    const api = await togglePending("worker", "pending-off");
    fireEvent.click(screen.getByRole("button", { name: t("permissionsTab.sandboxRestartLater") }));
    expect(screen.queryByRole("dialog", { name: t("permissionsTab.sandboxRestartTitle") })).toBeNull();
    expect(api.relaunchApp).not.toHaveBeenCalled();
    expect(settingsApi().updateSettings).toHaveBeenCalledWith({ features: { pluginWorkerConfinement: false } });
  });

  it("clears the restart action without prompting when the shell returns to its boot value", async () => {
    const api = await togglePending("shell");
    fireEvent.click(screen.getByRole("button", { name: t("permissionsTab.sandboxRestartLater") }));
    api.permission.sandboxCapability.mockResolvedValue({
      ...await api.permission.sandboxCapability(), workerRestartPending: false,
      shell: { state: "off", setting: false, envForced: false, causes: [] },
    } as never);
    await act(async () => { fireEvent.click(screen.getByTestId("os-sandbox-toggle")); });
    expect(screen.queryByRole("dialog", { name: t("permissionsTab.sandboxRestartTitle") })).toBeNull();
    expect(screen.queryByRole("button", { name: t("permissionsTab.sandboxRestartNow") })).toBeNull();
    expect(api.relaunchApp).not.toHaveBeenCalled();
  });

  it("does not prompt when worker confinement returns to its boot value", async () => {
    const api = await togglePending("worker");
    fireEvent.click(screen.getByRole("button", { name: t("permissionsTab.sandboxRestartLater") }));
    api.permission.sandboxCapability.mockResolvedValue({ ...await api.permission.sandboxCapability(), workerRestartPending: false } as never);
    await act(async () => { fireEvent.click(screen.getByTestId("worker-confinement-toggle")); });
    expect(screen.queryByRole("dialog", { name: t("permissionsTab.sandboxRestartTitle") })).toBeNull();
    expect(screen.queryByRole("button", { name: t("permissionsTab.sandboxRestartNow") })).toBeNull();
    expect(api.relaunchApp).not.toHaveBeenCalled();
  });

  it("shows an in-progress relaunch in the confirmation dialog", async () => {
    const api = await togglePending("shell");
    api.relaunchApp.mockResolvedValue({ ok: false, error: "relaunch-in-progress" });
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: t("permissionsTab.sandboxRestartNow") })); });
    expect(screen.getAllByRole("alert").find((el) => !el.hasAttribute("data-notice-live"))).toHaveTextContent("Ave를 다시 시작하고 있습니다. 잠시 기다려 주세요.");
  });

  it("keeps a refused restart open with the localized reason", async () => {
    const api = await togglePending("shell");
    api.relaunchApp.mockResolvedValue({ ok: false, error: "update-install-in-progress" });
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: t("permissionsTab.sandboxRestartNow") })); });
    expect(screen.getByRole("dialog", { name: "샌드박스 변경 사항을 적용하려면 Ave를 다시 시작할까요?" })).toHaveTextContent("앱 업데이트를 설치 중입니다. 완료될 때까지 기다려 주세요.");
  });

  it("rolls back optimistic enable when settings IPC returns an error", async () => {
    const api = installApi([[]]);
    settingsApi().updateSettings.mockResolvedValueOnce({
      ok: false as const,
      error: "persist-failed",
      message: "저장 실패",
    });

    await renderPermissionsTab();

    const toggle = screen.getByTestId("os-sandbox-toggle");
    expect(toggle).toHaveAttribute("aria-checked", "false");

    await act(async () => {
      fireEvent.click(toggle);
    });

    expect(settingsApi().updateSettings).toHaveBeenCalledWith({
      features: { osToolSandbox: true },
    });
    expect(api.permission.sandboxCapability).toHaveBeenCalledTimes(1);
    expect(toggle).toHaveAttribute("aria-checked", "false");
    // A known code shows its localized copy; main's message is logged, not shown.
    expect(screen.getByText("설정을 저장하지 못했습니다.")).toBeTruthy();
    expect(screen.queryByText("저장 실패")).toBeNull();
  });

  it("writes only the shell setting from the shell toggle and only the worker setting from the worker toggle", async () => {
    installApi([[]]);
    settingsApi().updateSettings.mockResolvedValue({ ok: true });

    await renderPermissionsTab();

    const shellToggle = screen.getByTestId("os-sandbox-toggle");
    const workerToggle = screen.getByTestId("worker-confinement-toggle");
    expect(screen.getByLabelText(t("permissionsTab.osSandboxCheckboxAriaLabel"))).toBe(shellToggle);
    expect(screen.getByLabelText(t("permissionsTab.workerConfinementCheckboxAriaLabel"))).toBe(workerToggle);
    expect(workerToggle).toHaveAttribute("aria-checked", "false");

    await act(async () => {
      fireEvent.click(workerToggle);
    });
    expect(settingsApi().updateSettings).toHaveBeenLastCalledWith({
      features: { pluginWorkerConfinement: true },
    });
    expect(workerToggle).toHaveAttribute("aria-checked", "true");
    expect(shellToggle).toHaveAttribute("aria-checked", "false");

    await act(async () => {
      fireEvent.click(shellToggle);
    });
    expect(settingsApi().updateSettings).toHaveBeenLastCalledWith({
      features: { osToolSandbox: true },
    });
    expect(settingsApi().updateSettings).toHaveBeenCalledTimes(2);
    expect(workerToggle).toHaveAttribute("aria-checked", "true");
  });

  it("loads the worker toggle from its own setting", async () => {
    installApi([[]]);
    settingsApi().getSettings.mockResolvedValueOnce({
      features: { osToolSandbox: false, pluginWorkerConfinement: true },
    });

    await renderPermissionsTab();

    expect(screen.getByTestId("os-sandbox-toggle")).toHaveAttribute("aria-checked", "false");
    expect(screen.getByTestId("worker-confinement-toggle")).toHaveAttribute("aria-checked", "true");
  });

  it("shows each scope's runtime on its own line, so a worker-only boot does not read as a sandboxed shell", async () => {
    const api = installApi([[]]);
    api.permission.sandboxCapability.mockResolvedValueOnce({
      platform: "darwin" as NodeJS.Platform,
      enabled: false,
      available: true,
      kind: "full" as const,
      reason: "summary",
      potentialReason: "platform can confine",
      runtime: { available: false, kind: "none" as const, reason: "shell sandbox not requested at boot" },
      workerRuntime: { available: true, kind: "full" as const, reason: "ASRT (Seatbelt) active" },
      confines: { filesystem: true, process: true, network: true },
    });

    await renderPermissionsTab();

    expect(screen.getByTestId("os-sandbox-runtime-reason")).toHaveTextContent("OS 격리 없음");
    expect(screen.getByTestId("worker-confinement-runtime-reason")).toHaveTextContent("파일시스템, 프로세스 및 네트워크 격리");
  });

  it("says the environment is deciding worker confinement when its variable is set", async () => {
    installApi([[]], ["features.pluginWorkerConfinement"]);

    await renderPermissionsTab();

    await waitFor(() => {
      expect(screen.getByTestId("worker-confinement-forced")).toHaveTextContent("AVE_PLUGIN_WORKER_CONFINEMENT");
    });
    expect(screen.queryByTestId("os-sandbox-forced")).toBeNull();
  });

  it("shows forced extension confinement as on and not clickable, whatever is stored", async () => {
    // Native run 3: with AVE_PLUGIN_WORKER_CONFINEMENT=1 the row read "disabled" under a notice saying the variable forces it on.
    installApi([[]], ["features.pluginWorkerConfinement"]);

    await renderPermissionsTab();

    await waitFor(() => {
      expect(screen.getByTestId("worker-confinement-toggle")).toHaveAttribute("aria-checked", "true");
    });
    const toggle = screen.getByTestId("worker-confinement-toggle");
    expect(toggle).toBeDisabled();
    expect(screen.getByTestId("worker-confinement-forced")).toHaveTextContent(
      "AVE_PLUGIN_WORKER_CONFINEMENT 환경 변수로 이번 실행에서 켜져 있습니다.",
    );
  });

  it("renders platform and runtime status without a restart action when unchanged", async () => {
    const api = installApi([[]]);
    api.permission.sandboxCapability.mockResolvedValueOnce({
      platform: "linux" as NodeJS.Platform,
      enabled: true,
      available: true,
      kind: "full" as const,
      reason: "legacy summary",
      potentialReason: "platform can confine filesystem, process, and network",
      runtime: {
        available: true,
        kind: "full" as const,
        reason: "ASRT runtime registered at startup",
      },
      confines: { filesystem: true, process: true, network: true },
    });
    settingsApi().getSettings.mockResolvedValueOnce({ features: { osToolSandbox: true } });

    await renderPermissionsTab();

    expect(screen.getByTestId("os-sandbox-potential-reason")).toHaveTextContent(
      "파일시스템, 프로세스 및 네트워크 격리",
    );
    expect(screen.getByTestId("os-sandbox-runtime-reason")).toHaveTextContent(
      "파일시스템, 프로세스 및 네트워크 격리",
    );
    expect(screen.queryByRole("button", { name: t("permissionsTab.sandboxRestartNow") })).toBeNull();
  });

  it("says the environment is deciding the sandbox when the variable is set", async () => {
    // `AVE_SANDBOX_ENABLED=1` is OR-ed with the setting at boot, so without this line the toggle reads "off"
    // while the sandbox is on, and turning it off again does nothing; a control that lies about the running app.
    installApi([[]], ["features.osToolSandbox"]);

    await renderPermissionsTab();

    await waitFor(() => {
      expect(screen.getByTestId("os-sandbox-forced")).toHaveTextContent("AVE_SANDBOX_ENABLED");
    });
    // The control stays usable: the stored value still decides the next run launched without the variable.
    expect(screen.getByTestId("os-sandbox-toggle")).not.toBeDisabled();
  });

  it("stays silent about the environment when no variable is forcing it", async () => {
    installApi([[]]);

    await renderPermissionsTab();

    expect(screen.queryByTestId("os-sandbox-forced")).toBeNull();
  });

  it("renders the unavailable branch and disables the toggle for unsupported platforms", async () => {
    const api = installApi([[]]);
    api.permission.sandboxCapability.mockResolvedValueOnce({
      platform: "freebsd" as NodeJS.Platform,
      enabled: false,
      available: false,
      kind: "none" as const,
      reason: "OS sandbox is fail-closed on this platform; tools run unconfined",
      potentialReason: "OS sandbox is fail-closed on this platform; tools run unconfined",
      runtime: {
        available: false,
        kind: "none" as const,
        reason: "no OS sandbox configured for the host process",
      },
      confines: { filesystem: false, process: false, network: false },
    });

    await renderPermissionsTab();

    expect(screen.getByTestId("os-sandbox-unavailable")).toHaveTextContent("freebsd");
    expect(screen.getByTestId("os-sandbox-toggle")).toBeDisabled();
    expect(screen.queryByTestId("os-sandbox-potential-reason")).toBeNull();
    expect(screen.queryByTestId("os-sandbox-runtime-reason")).toBeNull();
  });
});

describe("PermissionsTab — handleWindowsInstall error-shape robustness", () => {
  /** When sandboxWindowsInstall returns an error shape (ok: false), the handler must keep the user's opt-in setting enabled and keep the
   * consent panel visible so the install can be retried. The UI surfaces the error separately from the persisted desire to enable ASRT. */
  function installApiWithWindows(overrides: {
    sandboxWindowsInstall?: ReturnType<typeof vi.fn>;
    sandboxWindowsStatus?: ReturnType<typeof vi.fn>;
    togglesOff?: boolean;
  } = {}) {
    const windowsStatus = {
      applicable: true,
      userState: "absent" as const,
      wfpState: "absent" as const,
      ready: false,
      instructions: "Run srt-win install…",
    };
    const ave = {
      permission: {
        getMode: vi.fn(async () => ({ mode: "default" })),
        setMode: vi.fn(async (mode: string) => ({ ok: true, mode })),
        onModeChanged: vi.fn(() => () => undefined),
        listRules: vi.fn(async () => []),
      listScopedRules: vi.fn(async () => ({ rules: [], errors: [] })),
      removeScopedRule: vi.fn(async () => ({ ok: true })),
        addRule: vi.fn(async () => ({ ok: true, rule: { pattern: "x", action: "allow" } })),
        removeRule: vi.fn(async () => ({ ok: true })),
        recentlyDeniedList: vi.fn(async () => ({ ok: true, entries: [], total: 0 })),
        recentlyDeniedRerun: vi.fn(async () => ({ ok: true })),
        onRecentlyDeniedChanged: vi.fn(() => () => undefined),
        hookTrustList: vi.fn(async () => ({ ok: true, active: [], disabled: [], totalDisabled: 0 })),
        dirDispatch: vi.fn(async () => ({
          ok: true as const,
          verb: "list" as const,
          defaults: [],
          userAdditions: [],
          effective: [],
        })),
        reviewerDispatch: vi.fn(async () => (reviewerResult("show", "disabled", "deny"))),
        sandboxCapability: vi.fn(async () => ({
          platform: "win32" as NodeJS.Platform,
          enabled: true,
          available: true,
          kind: "partial" as const,
          reason: "ASRT (srt-win) confines filesystem access and network egress against the host; every confined process, plugins included, runs as one shared sandbox account, so plugins are not isolated from each other; process isolation is unavailable on Windows; needs a one-time admin install",
          potentialReason: "ASRT (srt-win) confines filesystem access and network egress against the host; every confined process, plugins included, runs as one shared sandbox account, so plugins are not isolated from each other; process isolation is unavailable on Windows; needs a one-time admin install",
          runtime: {
            available: false,
            kind: "none" as const,
            reason: "no OS sandbox configured for the host process",
          },
          confines: { filesystem: true, process: false, network: true },
        })),
        sandboxWindowsStatus: overrides.sandboxWindowsStatus ?? vi.fn(async () => windowsStatus),
        sandboxWindowsInstall: overrides.sandboxWindowsInstall ?? vi.fn(async () => ({ cancelled: true })),
      },
      policy: {
        get: vi.fn(async () => ({
          requireExplicitApproval: true,
          managed: false,
          source: "defaults",
        })),
        set: vi.fn(async () => ({ ok: true })),
      },
    };
    (globalThis as unknown as { window: typeof window }).window.ave = ave as never;
    // osToolSandbox=true so the component loads into the Windows consent state
    const api = installMockAveApi({ settings: { features: { osToolSandbox: overrides.togglesOff !== true } } });
    Object.assign(ave.permission, { updateSecuritySettings: api.updateSettings });
    return { ave, updateSettings: api.updateSettings! };
  }

  it.each(["absent", "ready"])("keeps raw sandbox diagnostics off the screen for user state %s", async (userState) => {
    const raw = String.raw`EACCES: open C:\Users\example\AppData\Local\ave`;
    const { ave } = installApiWithWindows({ sandboxWindowsStatus: vi.fn(async () => ({
      applicable: true, userState, wfpState: "absent", ready: false, instructions: raw,
    })) });
    ave.permission.sandboxCapability.mockResolvedValueOnce({
      platform: "win32", enabled: true, available: true, kind: "partial", reason: raw,
      potentialReason: raw, runtime: { available: false, kind: "none", reason: raw },
      confines: { filesystem: true, process: false, network: true },
      boot: { action: "degrade", reason: "degrade-windows-not-installed", onSignal: "default-settings", causes: ["windows-setup-incomplete"] },
    } as never);
    await act(async () => { render(<PermissionsTab />); });
    expect(document.body.textContent).not.toContain("EACCES");
    expect(document.body.textContent).not.toContain("AppData");
    expect(screen.getByText("샌드박스 사용자 또는 네트워크 필터가 아직 준비되지 않았습니다. 재설정을 누르고 관리자 확인 창을 허용한 뒤 Ave를 재시작하세요. 로그아웃은 필요하지 않습니다.")).toBeTruthy();
  });

  it.each([
    { ok: false, error: String.raw`EACCES: open C:\Users\example\AppData` },
    { outcome: "failed", errorCode: String.raw`EACCES: open C:\Users\example\AppData` },
  ])("does not render raw refusal codes from %j", async (result) => {
    installApiWithWindows({ sandboxWindowsInstall: vi.fn(async () => result) });
    await act(async () => { render(<PermissionsTab />); });
    await act(async () => { fireEvent.click(screen.getByTestId("os-sandbox-windows-install")); });
    expect(document.body.textContent).not.toContain("EACCES");
    expect(document.body.textContent).not.toContain("AppData");
  });

  it("shows MXC shells, the Bash note and unconfined extensions when ASRT runs only as the containers' proxy", async () => {
    const { ave } = installApiWithWindows();
    ave.permission.sandboxCapability.mockResolvedValueOnce({
      platform: "win32", enabled: true, available: true, kind: "partial", reason: "r", potentialReason: "r",
      runtime: { available: true, kind: "none", reason: "r" },
      confines: { filesystem: true, process: false, network: true },
      boot: { action: "activate", reason: "activate-windows-mxc-proxy-only", onSignal: "default-settings", causes: [] },
      windowsSubstrate: {
        mxc: { state: "available" }, windowsBuild: "10.0.26300.9711", srtWinReady: false,
        shells: "mxc", extensions: "none", shellEgressIdentity: "kernel-channel", extensionEgressIdentity: "shared",
      },
    } as never);
    await act(async () => { render(<PermissionsTab />); });
    const block = screen.getByTestId("os-sandbox-windows-substrate");
    expect(block.dataset.shells).toBe("mxc");
    expect(screen.getByTestId("os-sandbox-windows-substrate-shells").textContent).toBe("셸(PowerShell): 명령마다 별도 컨테이너에서 작업 공간에 허용된 파일과 전용 프록시 포트를 사용합니다. 호출이 끝나면 컨테이너의 프로세스 트리도 종료됩니다.");
    expect(screen.getByTestId("os-sandbox-windows-shells-limits").textContent).toBe([
      "DNS 조회로 호스트 리졸버를 거쳐 데이터가 외부로 나갈 수 있습니다.", "직접 UDP 53번 포트 통신과 ICMP의 차단 여부는 확인되지 않았습니다.",
      "들어오는 연결 차단은 보장하지 않습니다.",
    ].join(" "));
    expect(screen.getByTestId("os-sandbox-windows-bash-note")).toBeTruthy();
    expect(document.body.textContent).not.toContain(t("permissionsTab.osSandboxCapabilityWindows"));
    expect(screen.getByTestId("os-sandbox-windows-substrate-extensions").textContent).toBe("익스텐션: 사용할 수 있는 격리 백엔드가 없습니다.");
    expect(screen.queryByTestId("os-sandbox-windows-mxc-reason")).toBeNull();
    expect(screen.queryByTestId("os-sandbox-windows-shared-identity")).toBeNull();
  });

  it("offers no local-network consent switch for Windows shells", async () => {
    installApiWithWindows();
    await renderPermissionsTab();
    expect(screen.queryByTestId("windows-shell-local-network-setting")).toBeNull();
    expect(screen.queryByTestId("windows-shell-local-network-toggle")).toBeNull();
  });

  it("describes the shell sandbox as on by default on Windows too, as the settings default is", () => {
    // settings-defaults.ts turns osToolSandbox on for darwin, linux and win32.
    expect(t("permissionsTab.osSandboxDescription")).toMatch(/macOS, Linux and Windows|macOS·Linux·Windows/);
    expect(t("permissionsTab.osSandboxDescription")).not.toMatch(/until shell isolation is ready|셸 격리가 준비될 때까지/);
  });

  it("never claims isolation for Windows while the sandbox is off", async () => {
    const { ave } = installApiWithWindows({ togglesOff: true });
    ave.permission.sandboxCapability.mockResolvedValueOnce({
      platform: "win32", enabled: false, available: true, kind: "partial", reason: "r", potentialReason: "r",
      runtime: { available: false, kind: "none", reason: "r" }, confines: { filesystem: true, process: false, network: true },
      boot: null,
    } as never);
    await act(async () => { render(<PermissionsTab />); });
    await waitFor(() => expect(document.body.textContent).toContain(t("permissionsTab.osSandboxCapabilityWindows")));
    const windows = t("permissionsTab.osSandboxCapabilityWindows");
    // Containment is stated only as what Windows offers, and the off state is said in the same paragraph.
    expect(windows).toMatch(/where Windows offers|제공하면/);
    expect(windows).toMatch(/off, tools run unconfined|꺼져 있는 동안 도구는 격리 없이 실행/);
    expect(screen.queryByTestId("os-sandbox-windows-substrate")).toBeNull();
  });

  it("explains an AVE_HOME privacy degrade with available-but-unused MXC on the Permissions tab (native peer snapshot)", async () => {
    // The exact snapshot a Windows peer recorded: AVE_HOME on another drive keeps inherited principals, the gate degrades before
    // ASRT starts, the MXC start probe still reports available, and no shell or extension uses a sandbox this session.
    const homePrivacyError = {
      path: "D:/ave-home", category: "extra-principals" as const,
      extraPrincipals: [{ sid: "S-1-5-11", account: "NT AUTHORITY\\Authenticated Users" }, { sid: "S-1-5-32-545" }],
    };
    const extensionPlan: SandboxWindowsExtensionPlan = {
      requestedBackend: "mxc", selectedBackend: "none", fallbackVersion: null, uiPolicy: "ui-enabled", egressIdentity: "shared",
      proxyOwnerVerified: false, hostLoopback: "bidirectional", inboundProtection: "host-firewall",
      egressProtocolCoverage: { dns: "unknown", rawIp: "unknown" },
      ancestorAccess: "query-enumerate-only", ancestorNameExposure: true, readiness: "unavailable", reason: "native-validation-required",
    };
    assertSandboxWindowsExtensionPlan(extensionPlan);
    const { ave } = installApiWithWindows({ sandboxWindowsStatus: vi.fn(async () => ({
      applicable: true, userState: "absent", wfpState: "absent", ready: false, instructions: "", homePrivacyError,
    })) });
    ave.permission.sandboxCapability.mockResolvedValueOnce({
      platform: "win32", enabled: true, available: true, kind: "partial", reason: "r", potentialReason: "r",
      runtime: { available: false, kind: "none", reason: "r" },
      confines: { filesystem: true, process: false, network: true },
      homePrivacyError,
      boot: { action: "degrade", reason: "degrade-ave-home-privacy-failed", onSignal: "default-settings", causes: ["ave-home-privacy-failed"] },
      windowsSubstrate: {
        mxc: { state: "available" }, windowsBuild: "10.0.26300.9711", srtWinReady: false,
        shells: "none", extensions: "none", shellEgressIdentity: "shared", extensionEgressIdentity: "shared", extensionPlan,
      },
    } as never);
    await act(async () => { render(<PermissionsTab />); });
    // The OS sandbox section is mounted (the toggle always renders there; the composer badge pair alone does not prove it).
    expect(screen.getByTestId("os-sandbox-toggle")).toBeTruthy();

    expect(screen.getByTestId("os-sandbox-boot-degraded")).toBeTruthy();
    const detail = screen.getByTestId("os-sandbox-boot-degraded-detail");
    expect(detail.textContent).toBe(`시작 시 AVE_HOME 폴더 보호 검사가 실패했습니다(${homePrivacyError.path}: 다른 주체의 접근 항목이 남아 있음: S-1-5-11 (NT AUTHORITY\\Authenticated Users), S-1-5-32-545. 해당 항목을 제거하거나 AVE_HOME을 옮기세요). 셸 명령은 한 번 또는 이 세션 동안의 승인을 요청합니다.`);
    // The generic dependency hint is false for a folder-permission failure.
    expect(detail.textContent).not.toBe("시작 진단에 실패했습니다. 샌드박스 설정을 복구한 뒤 Ave를 재시작하세요.");
    expect(t("permissionsTab.osSandboxBootDegradedHomePrivacy")).not.toBe("permissionsTab.osSandboxBootDegradedHomePrivacy");

    const substrate = screen.getByTestId("os-sandbox-windows-substrate");
    expect(substrate).toHaveAttribute("data-shells", "none");
    expect(substrate).toHaveAttribute("data-extensions", "none");
    expect(substrate).toHaveAttribute("data-mxc", "available");
    expect(screen.getByTestId("os-sandbox-windows-substrate-shells").textContent).toBe("셸: 이번 세션은 샌드박스 없이 실행됩니다.");
    expect(screen.getByTestId("os-sandbox-windows-mxc-unused").textContent).toBe("Microsoft Execution Containers는 사용할 수 있지만(Windows 10.0.26300.9711) 이번 세션에 샌드박스가 시작되지 않았습니다.");
    const extensions = screen.getByTestId("os-sandbox-windows-substrate-extensions");
    expect(extensions).toHaveAttribute("data-readiness", "unavailable");
    expect(extensions).toHaveAttribute("data-selected-backend", "none");
    expect(extensions).toHaveAttribute("data-reason", "native-validation-required");
    expect(extensions.textContent).toBe("익스텐션은 격리되지 않습니다(시작 시 사용할 수 있는 이 빌드의 인증된 익스텐션 컨테이너 기록이 없습니다): 이번 세션에는 익스텐션에 Windows 컨테이너도 srt-win 도 쓰이지 않습니다.");
    expect(screen.queryByTestId("os-sandbox-windows-extension-disclosure")).toBeNull();
    expect(screen.queryByTestId("os-sandbox-windows-shared-identity")).toBeNull();

    const privacy = screen.getByTestId("os-sandbox-windows-home-privacy-error");
    expect(privacy.textContent).toContain(`시작 시 AVE_HOME 폴더 보호 검사 실패로 확장 기능이 차단되었습니다(${homePrivacyError.path}: 다른 주체의 접근 항목이 남아 있음: S-1-5-11 (NT AUTHORITY\\Authenticated Users), S-1-5-32-545. 해당 항목을 제거하거나 AVE_HOME을 옮기세요).`);
  });

  it("claims no shell outcome when the privacy failure carries no category", async () => {
    const { ave } = installApiWithWindows();
    ave.permission.sandboxCapability.mockResolvedValueOnce({
      platform: "win32", enabled: true, available: true, kind: "partial", reason: "r", potentialReason: "r",
      runtime: { available: false, kind: "none", reason: "r" }, confines: { filesystem: true, process: false, network: true },
      boot: { action: "degrade", reason: "degrade-ave-home-privacy-failed", onSignal: "default-settings", causes: ["ave-home-privacy-failed"] },
    } as never);
    await act(async () => { render(<PermissionsTab />); });
    // Without a category the shell outcome (ask or off until restart) is unknown, so the line names neither.
    await waitFor(() => expect(screen.getByTestId("os-sandbox-boot-degraded-detail").textContent)
      .toBe("AVE_HOME 비공개 보호를 확인할 수 없어 격리가 꺼져 있음."));
  });

  describe("AVE_HOME privacy fix guidance per category", () => {
    // The spec: each cause gets its own fix; a cause whose text already says what to do gets none appended.
    // Every Windows category except the two whose panels have their own suites (workspace principals, POSIX roots).
    type WindowsCategory = Exclude<AveHomePrivacyFailureCategory, "workspace-extra-principals" | "posix-root-unsafe">;
    const FIX: Record<WindowsCategory, string | null> = {
      "directory-failed": "permissionsTab.homePrivacyFixDirectory",
      "system-root-missing": "permissionsTab.homePrivacyFixSystemRoot",
      "identity-failed": "permissionsTab.homePrivacyFixIdentity",
      "icacls-failed": "permissionsTab.homePrivacyFixPermissions",
      "read-back-failed": "permissionsTab.homePrivacyFixPermissions",
      "helper-unavailable": "permissionsTab.homePrivacyFixHelperUnavailable",
      "not-protected": "permissionsTab.homePrivacyFixPermissions",
      "invalid-owner-grant": "permissionsTab.homePrivacyFixPermissions",
      "owner-claim-failed": null,
      "reparse-point": "permissionsTab.homePrivacyFixReparsePoint",
      "extra-principals": null,
      "boundary-link": "permissionsTab.homePrivacyFixBoundaryLink",
      "boundary-unlisted": "permissionsTab.homePrivacyFixBoundaryUnlisted",
    };
    const REASON: Record<WindowsCategory, string> = {
      "directory-failed": "permissionsTab.homePrivacyDirectoryFailed",
      "system-root-missing": "permissionsTab.homePrivacySystemRootMissing",
      "identity-failed": "permissionsTab.homePrivacyIdentityFailed",
      "icacls-failed": "permissionsTab.homePrivacyIcaclsFailed",
      "read-back-failed": "permissionsTab.homePrivacyReadBackFailed",
      "helper-unavailable": "permissionsTab.homePrivacyHelperUnavailable",
      "not-protected": "permissionsTab.homePrivacyNotProtected",
      "invalid-owner-grant": "permissionsTab.homePrivacyInvalidOwnerGrant",
      "owner-claim-failed": "permissionsTab.homePrivacyOwnerClaimFailed",
      "reparse-point": "permissionsTab.homePrivacyReparsePoint",
      "extra-principals": "permissionsTab.homePrivacyExtraPrincipals",
      "boundary-link": "permissionsTab.homePrivacyBoundaryLink",
      "boundary-unlisted": "permissionsTab.homePrivacyBoundaryUnlisted",
    };
    const rows = (["en", "ko"] as const).flatMap((locale) => (Object.keys(FIX) as WindowsCategory[]).map((category) => [locale, category] as const));
    let previousLocale: ReturnType<typeof getLocale>;
    beforeEach(() => { previousLocale = getLocale(); });
    afterEach(() => { setLocale(previousLocale); });

    it.each(rows)("%s: %s", async (locale, category) => {
      setLocale(locale);
      const boundaryUnverifiedCode = "degrade-ave-home-boundary-unverified";
      const homePrivacyError = {
        path: "D:/ave-home", category,
        ...(category === "extra-principals" ? { extraPrincipals: [{ sid: "S-1-5-11" }] } : {}),
      };
      const { ave } = installApiWithWindows({ sandboxWindowsStatus: vi.fn(async () => ({
        applicable: true, userState: "absent", wfpState: "absent", ready: false, instructions: "", homePrivacyError,
      })) });
      ave.permission.sandboxCapability.mockResolvedValueOnce({
        platform: "win32", enabled: true, available: true, kind: "partial", reason: "r", potentialReason: "r",
        runtime: { available: false, kind: "none", reason: "r" }, confines: { filesystem: true, process: false, network: true },
        homePrivacyError,
        // An unverifiable read boundary reaches the same privacy refusal under its own gate reason.
        boot: { action: "degrade", reason: category.startsWith("boundary-") ? boundaryUnverifiedCode : "degrade-ave-home-privacy-failed",
          onSignal: "default-settings", causes: ["ave-home-privacy-failed"] },
      } as never);
      await act(async () => { render(<PermissionsTab />); });
      if (category.startsWith("boundary-")) {
        expect(screen.getByTestId("os-sandbox-boot-degraded").textContent)
          .toContain(locale === "en" ? `Startup outcome: ${boundaryUnverifiedCode}` : `시작 결과: ${boundaryUnverifiedCode}`);
      }
      const reason = t(REASON[category], { principals: "S-1-5-11" });
      // Every other category forces the shell floor, so its notice says shell commands ask, once or for the session;
      // helper-unavailable denies shells and hooks until a restart.
      const shellAsk = t(category === "helper-unavailable" ? "permissionsTab.homePrivacyShellDenied" : "permissionsTab.homePrivacyShellAsk");
      expect(shellAsk).toBe(category === "helper-unavailable"
        ? (locale === "en" ? "Shell commands and hooks are off until Ave restarts." : "Ave를 다시 시작할 때까지 셸 명령과 훅은 꺼져 있습니다.")
        : (locale === "en" ? "Shell commands will ask for approval once or for the session." : "셸 명령은 한 번 또는 이 세션 동안의 승인을 요청합니다."));
      expect(reason).not.toContain(locale === "en" ? "shell commands" : "셸 명령");
      const fix = FIX[category];
      const tail = `${fix === null ? "" : ` ${t(fix)}`} ${shellAsk}`;
      if (fix !== null) expect(t(fix)).not.toBe(fix);
      // The identity check is a SID read-back that disagreed inside one process: a restart comes first, the account second.
      if (category === "identity-failed") {
        expect(t(fix!)).toBe(locale === "en"
          ? "Restart Ave; if it persists, check that you are signed in with your own Windows account."
          : "Ave를 다시 시작하세요. 문제가 계속되면 본인 Windows 계정으로 로그인했는지 확인하세요.");
      }
      await waitFor(() => expect(screen.getByTestId("os-sandbox-boot-degraded-detail").textContent)
        .toBe(t("permissionsTab.osSandboxBootDegradedHomePrivacy", { path: "D:/ave-home", reason }) + tail));
      // A helper that gave no answer is no evidence about the folder: the panel says to restart, with no per-start hint.
      const offer = category === "helper-unavailable" ? "" : ` ${t("permissionsTab.homePrivacyPerStartHint")}`;
      await waitFor(() => expect(screen.getByTestId("os-sandbox-windows-home-privacy-error").textContent)
        .toContain(`${t("permissionsTab.osSandboxWindowsHomePrivacyError", { path: "D:/ave-home", reason })}${tail}${offer}`));
      if (category === "helper-unavailable") {
        expect(screen.getByTestId("os-sandbox-windows-home-privacy-error").textContent).not.toContain(t("permissionsTab.homePrivacyPerStartHint"));
        expect(t(fix!)).toBe(locale === "en" ? "Restart Ave; if it persists, reinstall Ave." : "Ave를 다시 시작하세요. 문제가 계속되면 Ave를 다시 설치하세요.");
      }
    });
  });

  describe("copyable fix command for a home Ave does not repair", () => {
    async function renderPrivacy(homePrivacyError: Record<string, unknown>) {
      const { ave } = installApiWithWindows({ sandboxWindowsStatus: vi.fn(async () => ({
        applicable: true, userState: "absent", wfpState: "absent", ready: false, instructions: "", homePrivacyError,
      })) });
      ave.permission.sandboxCapability.mockResolvedValueOnce({
        platform: "win32", enabled: true, available: true, kind: "partial", reason: "r", potentialReason: "r",
        runtime: { available: false, kind: "none", reason: "r" }, confines: { filesystem: true, process: false, network: true },
        homePrivacyError,
        boot: { action: "degrade", reason: "degrade-ave-home-privacy-failed", onSignal: "default-settings", causes: ["ave-home-privacy-failed"] },
      } as never);
      await act(async () => { render(<PermissionsTab />); });
    }

    it("gives the exact icacls lines, removing only explicit extra principals, and copies them", async () => {
      const writeText = vi.fn(async () => undefined);
      vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
      try {
        await renderPrivacy({ path: "D:\\ave-home", category: "extra-principals",
          extraPrincipals: [{ sid: "S-1-1-0", explicit: true }, { sid: "S-1-5-18" }] });
        const block = await screen.findByTestId("os-sandbox-windows-home-privacy-command");
        const expected = 'icacls "D:\\ave-home" /inheritance:r /grant:r "%USERNAME%:(OI)(CI)F"\r\nicacls "D:\\ave-home" /remove *S-1-1-0';
        expect(block.querySelector("pre")?.textContent).toBe(expected);
        await act(async () => { fireEvent.click(screen.getByTestId("os-sandbox-windows-home-privacy-command-copy")); });
        expect(writeText).toHaveBeenCalledWith(expected);
        await waitFor(() => expect(screen.getByTestId("os-sandbox-windows-home-privacy-command-copy")).toHaveTextContent(t("permissionsTab.homePrivacyCommandCopied")));
      } finally { vi.unstubAllGlobals(); }
    });

    it("gives only the inheritance line for an unprotected DACL", async () => {
      await renderPrivacy({ path: "D:\\ave-home", category: "not-protected" });
      expect((await screen.findByTestId("os-sandbox-windows-home-privacy-command")).querySelector("pre")?.textContent)
        .toBe('icacls "D:\\ave-home" /inheritance:r /grant:r "%USERNAME%:(OI)(CI)F"');
    });

    it("removes only the workspace's explicit writers and never drops its inheritance", async () => {
      await renderPrivacy({ path: "D:\\ave-home\\workspace", category: "workspace-extra-principals",
        extraPrincipals: [{ sid: "S-1-5-32-545", explicit: true }, { sid: "S-1-5-11" }] });
      expect(await screen.findByTestId("os-sandbox-windows-home-privacy-error")).toHaveTextContent("S-1-5-32-545");
      expect((await screen.findByTestId("os-sandbox-windows-home-privacy-command")).querySelector("pre")?.textContent)
        .toBe('icacls "D:\\ave-home\\workspace" /remove *S-1-5-32-545');
    });

    it("offers no command when the workspace writer is only inherited", async () => {
      await renderPrivacy({ path: "D:\\ave-home\\workspace", category: "workspace-extra-principals",
        extraPrincipals: [{ sid: "S-1-5-11" }] });
      await screen.findByTestId("os-sandbox-windows-home-privacy-error");
      expect(screen.queryByTestId("os-sandbox-windows-home-privacy-command")).toBeNull();
    });

    it.each(["reparse-point", "invalid-owner-grant", "identity-failed"])("offers no permission command for %s", async (category) => {
      await renderPrivacy({ path: "D:\\ave-home", category });
      await screen.findByTestId("os-sandbox-windows-home-privacy-error");
      expect(screen.queryByTestId("os-sandbox-windows-home-privacy-command")).toBeNull();
    });
  });

  describe("srt-win setup panel before the stored settings are read", () => {
    async function renderWithSettings(settingsRead: "hang" | "reject") {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const { ave } = installApiWithWindows({ togglesOff: true });
      const settings = (window.aveApi as unknown as { getSettings: ReturnType<typeof vi.fn> }).getSettings;
      if (settingsRead === "hang") settings.mockImplementation(() => new Promise(() => undefined));
      else settings.mockRejectedValue(new Error("settings unreadable"));
      ave.permission.sandboxCapability.mockResolvedValueOnce({
        platform: "win32", enabled: false, available: true, kind: "partial", reason: "r", potentialReason: "r",
        runtime: { available: false, kind: "none", reason: "r" }, confines: { filesystem: true, process: false, network: true },
        boot: null,
      } as never);
      await act(async () => { render(<PermissionsTab />); });
      return { ave, warn };
    }

    // The setup panel defers to the section's one settings notice: one line while pending, one error with one Refresh when failed.
    const sandboxSection = () => document.querySelector<HTMLElement>('[data-settings-section="permissions-os-sandbox"]')!;

    it("shows one loading line for the section while settings are pending", async () => {
      const { ave, warn } = await renderWithSettings("hang");
      await waitFor(() => expect(screen.getByTestId("permissions-loading-os-sandbox-settings")).toBeTruthy());
      expect(sandboxSection().querySelectorAll('[data-testid^="permissions-loading-"]')).toHaveLength(1);
      expect(ave.permission.sandboxWindowsStatus).toHaveBeenCalled();
      expect(screen.queryByTestId("os-sandbox-windows-install")).toBeNull();
      warn.mockRestore();
    });

    it("shows one error with one Refresh for the section when the settings read failed", async () => {
      const { warn } = await renderWithSettings("reject");
      await waitFor(() => expect(screen.getByTestId("permissions-load-error-os-sandbox-settings")).toBeTruthy());
      expect(sandboxSection().querySelectorAll('[data-testid^="permissions-load-error-"]')).toHaveLength(1);
      expect([...sandboxSection().querySelectorAll("button")].filter((b) => b.textContent === t("permissionsTab.refreshButton"))).toHaveLength(1);
      expect(screen.queryByTestId("os-sandbox-windows-install")).toBeNull();
      warn.mockRestore();
    });
  });

  describe("extension backend plan (row 6 disclosure)", () => {
    const POSTURE = {
      uiPolicy: "ui-enabled", proxyOwnerVerified: false, hostLoopback: "bidirectional", inboundProtection: "host-firewall",
      ancestorAccess: "query-enumerate-only", ancestorNameExposure: true,
    } as const;
    function plan(readiness: SandboxWindowsExtensionPlan["readiness"], reason: SandboxWindowsExtensionReason): SandboxWindowsExtensionPlan {
      const selectedBackend = readiness === "ready" ? "mxc" : readiness === "fallback" ? "srt-win" : "none";
      return {
        requestedBackend: readiness === "off" ? "none" : "mxc", selectedBackend, readiness, reason,
        fallbackVersion: selectedBackend === "srt-win" ? "0.0.80" : null,
        egressProtocolCoverage: { dns: selectedBackend === "mxc" ? "host-resolver" : "unknown", rawIp: "unknown" },
        egressIdentity: selectedBackend === "mxc" ? "kernel-channel" : "shared", ...POSTURE,
      };
    }
    async function renderWithPlan(extensionPlan: SandboxWindowsExtensionPlan, shells: "mxc" | "approved-host" = "mxc"): Promise<void> {
      const { ave } = installApiWithWindows();
      ave.permission.sandboxCapability.mockResolvedValueOnce({
        platform: "win32", enabled: true, available: true, kind: "partial", reason: "r", potentialReason: "r",
        runtime: { available: true, kind: "none", reason: "r" },
        confines: { filesystem: true, process: false, network: true },
        boot: { action: "activate", reason: "activate-windows-mxc-proxy-only", onSignal: "default-settings", causes: [] },
        windowsSubstrate: {
          mxc: { state: "available" }, windowsBuild: "10.0.26300.9711", srtWinReady: extensionPlan.selectedBackend === "srt-win",
          shells, extensions: extensionPlan.selectedBackend, extensionPlan,
          shellEgressIdentity: shells === "mxc" ? "kernel-channel" : "shared", extensionEgressIdentity: extensionPlan.egressIdentity,
        },
      } as never);
      await act(async () => { render(<PermissionsTab />); });
    }
    const extensions = () => screen.getByTestId("os-sandbox-windows-substrate-extensions");

    it.each([
      ["checking", "checking"],
      ["rejected", "request-rejected"],
      ["rejected", "ancestor-already-admitted"],
    ] as const)("says a %s plan (%s) refuses starts and never calls extensions unconfined", async (readiness, reason) => {
      const fixture = plan(readiness, reason);
      assertSandboxWindowsExtensionPlan(fixture);
      await renderWithPlan(fixture);
      expect(extensions()).toHaveAttribute("data-readiness", readiness);
      expect(extensions().textContent).toBe(readiness === "checking"
        ? t("permissionsTab.osSandboxWindowsExtensionsChecking")
        : t("permissionsTab.osSandboxWindowsExtensionsRejected", { reason: t(reason === "request-rejected" ? "permissionsTab.osSandboxWindowsMxcReasonRequestRejected" : "permissionsTab.osSandboxWindowsExtensionReasonAncestorAlreadyAdmitted") }));
      // The pre-row-6 copy said "not confined: srt-win is not ready", which is false for a refusing plan.
      expect(extensions().textContent).not.toBe(t("permissionsTab.osSandboxWindowsExtensionsNone"));
      expect(extensions().textContent).not.toMatch(/not confined/u);
      expect(screen.queryByTestId("os-sandbox-windows-extension-disclosure")).toBeNull();
    });

    it("shows the MXC selection with every D2/D3 and measured disclosure, even while shells are healthy", async () => {
      const fixture = plan("ready", "ready");
      assertSandboxWindowsExtensionPlan(fixture);
      await renderWithPlan(fixture, "mxc");
      expect(screen.getByTestId("os-sandbox-windows-substrate-shells").textContent).toBe("셸(PowerShell): 명령마다 별도 컨테이너에서 작업 공간에 허용된 파일과 전용 프록시 포트를 사용합니다. 호출이 끝나면 컨테이너의 프로세스 트리도 종료됩니다.");
      expect(extensions().textContent).toBe("이번 세션에 시작하는 익스텐션 프로세스는 Windows 컨테이너(MXC)에서 프로세스마다 별도 컨테이너로 실행되도록 선택되었습니다. 이는 선택일 뿐 특정 프로세스가 컨테이너 안에서 실행 중이라는 증거가 아니며, 익스텐션별 격리 상태는 해당 익스텐션의 진단 카드에 표시됩니다.");
      const disclosure = screen.getByTestId("os-sandbox-windows-extension-disclosure");
      expect(disclosure).toHaveAttribute("data-egress-identity", "kernel-channel");
      expect(disclosure).toHaveAttribute("data-proxy-owner-verified", "false");
      expect(disclosure).toHaveAttribute("data-host-loopback", "bidirectional");
      expect(disclosure).toHaveAttribute("data-ancestor-access", "query-enumerate-only");
      expect(screen.getByTestId("os-sandbox-windows-extension-disclosure-network").textContent).toBe([
        "각 익스텐션 컨테이너 안의 프로세스는 전용 프록시 엔드포인트를 공유합니다. 엔드포인트의 소유자는 확인되지 않았습니다. 컨테이너는 양방향 루프백을 요청합니다. 인바운드 격리는 확인되지 않았습니다.", "DNS 조회로 호스트 리졸버를 거쳐 데이터가 외부로 나갈 수 있습니다.",
        "직접 UDP 53번 포트 통신과 ICMP의 차단 여부는 확인되지 않았습니다.",
      ].join(" "));
      for (const [id, key] of [
        ["windows", "permissionsTab.osSandboxWindowsExtensionsWindows"],
        ["folder-names", "permissionsTab.osSandboxWindowsExtensionsFolderNames"],
        ["temp", "permissionsTab.osSandboxWindowsExtensionsTemp"],
        ["dll", "permissionsTab.osSandboxWindowsExtensionsDll"],
        ["bash-hooks", "permissionsTab.osSandboxWindowsExtensionsBashHooks"],
        ["environment", "permissionsTab.osSandboxWindowsExtensionsEnvironment"],
        ["reviewer", "permissionsTab.osSandboxWindowsExtensionsReviewer"],
      ] as const) {
        expect(t(key)).not.toBe(key);
        expect(screen.getByTestId(`os-sandbox-windows-extension-disclosure-${id}`).textContent).toBe(t(key));
      }
      expect(screen.queryByTestId("os-sandbox-windows-shared-identity")).toBeNull();
    });

    it.each([
      ["en", "Each extension container has a dedicated proxy endpoint shared by its processes. The endpoint's owner is unverified. The container requests loopback in both directions. Inbound isolation is unverified."],
      ["ko", "각 익스텐션 컨테이너 안의 프로세스는 전용 프록시 엔드포인트를 공유합니다. 엔드포인트의 소유자는 확인되지 않았습니다. 컨테이너는 양방향 루프백을 요청합니다. 인바운드 격리는 확인되지 않았습니다."],
    ] as const)("discloses the shared container endpoint and unverified inbound isolation in %s", async (locale, expected) => {
      const previous = getLocale();
      setLocale(locale);
      try {
        await renderWithPlan(plan("ready", "ready"));
        expect(screen.getByTestId("os-sandbox-windows-extension-disclosure-network")).toHaveTextContent(expected);
      } finally {
        setLocale(previous);
      }
    });

    it("keeps container disclosures off the srt-win fallback and names its shared account and reason", async () => {
      const fixture = plan("fallback", "native-validation-required");
      assertSandboxWindowsExtensionPlan(fixture);
      await renderWithPlan(fixture, "approved-host");
      expect(extensions().textContent).toBe("익스텐션에 Windows 컨테이너를 쓸 수 없어(시작 시 사용할 수 있는 이 빌드의 인증된 익스텐션 컨테이너 기록이 없습니다) 익스텐션은 공유 샌드박스 계정 하나로 srt-win 0.0.80 대체 경로에서 실행됩니다.");
      expect(screen.getByTestId("os-sandbox-windows-shared-identity")).toBeTruthy();
      expect(screen.queryByTestId("os-sandbox-windows-extension-disclosure")).toBeNull();
    });

    it.each([
      ["off", "not-requested", "permissionsTab.osSandboxWindowsExtensionsOff", "permissionsTab.osSandboxWindowsExtensionReasonNativeValidationRequired"],
      ["unavailable", "native-validation-required", "permissionsTab.osSandboxWindowsExtensionsUnavailable", "permissionsTab.osSandboxWindowsExtensionReasonNativeValidationRequired"],
      // An expired readiness deadline is a start with no backend: not confined, and the reason says the check ran out of time.
      ["unavailable", "readiness-deadline", "permissionsTab.osSandboxWindowsExtensionsUnavailable", "permissionsTab.osSandboxWindowsExtensionReasonReadinessDeadline"],
    ] as const)("reports a settled %s plan (%s) without container disclosures", async (readiness, reason, key, reasonKey) => {
      const fixture = plan(readiness, reason);
      assertSandboxWindowsExtensionPlan(fixture);
      await renderWithPlan(fixture);
      expect(extensions().textContent).toBe(t(key, { reason: t(reasonKey) }));
      expect(screen.queryByTestId("os-sandbox-windows-extension-disclosure")).toBeNull();
    });

    // The catalog parity check cannot see a key the code names but no catalog defines; every reason must resolve in both locales.
    const EVERY_REASON = {
      "not-windows": true, "unsupported-arch": true, "binary-missing": true, "probe-failed": true, "container-unavailable": true,
      "request-rejected": true, "launcher-mismatch": true, "powershell-start-failed": true, "unverified-session": true, "runtime-root-unproved": true,
      "not-requested": true, "native-validation-required": true, checking: true, ready: true, "readiness-deadline": true,
      "ancestor-policy-unsupported": true, "runtime-start-failed": true, "endpoint-isolation-unverified": true,
      "bash-incompatible": true, "ancestor-already-admitted": true, "runtime-unavailable": true,
    } as const satisfies Record<SandboxWindowsExtensionReason, true>;
    it.each(["en", "ko"] as const)("renders every extension reason from a real %s catalog key", async (locale) => {
      const previous = getLocale();
      setLocale(locale);
      try {
        for (const reason of Object.keys(EVERY_REASON) as SandboxWindowsExtensionReason[]) {
          await renderWithPlan({ ...plan("unavailable", "native-validation-required"), reason });
          const text = extensions().textContent ?? "";
          expect(text).not.toContain("permissionsTab.");
          expect(text).not.toContain("{reason}");
          cleanup();
        }
      } finally {
        setLocale(previous);
      }
    });
  });

  it("names an unproved container runtime root with the sandbox setting off, where no substrate was recorded", async () => {
    const { ave } = installApiWithWindows({ togglesOff: true });
    ave.permission.sandboxCapability.mockResolvedValue({
      platform: "win32", enabled: false, available: true, kind: "partial", reason: "r", potentialReason: "r",
      runtime: { available: true, kind: "none", reason: "r" },
      confines: { filesystem: true, process: false, network: true },
      windowsSubstrate: null, sandboxHomesUnavailable: true,
    } as never);
    await act(async () => { render(<PermissionsTab />); });
    expect(screen.getByTestId("os-sandbox-windows-homes-unavailable").textContent)
      .toBe(t("permissionsTab.osSandboxWindowsMxcReasonRuntimeRootUnproved"));
  });

  it.each([
    ["srt-win-not-found", "permissionsTab.osSandboxWindowsInstallFailedHelperMissing"],
    ["srt-win-integrity-mismatch", "permissionsTab.osSandboxWindowsHelperIntegrityError"],
  ] as const)("shows %s and restores setup actions on a fresh status", async (helperError, messageKey) => {
    const sandboxWindowsStatus = vi.fn().mockResolvedValueOnce({
      applicable: true, userState: null, wfpState: null, ready: false,
      helperError, instructions: "",
    }).mockResolvedValueOnce({
      applicable: true, userState: "absent", wfpState: "absent", ready: false, instructions: "",
    });
    const { ave } = installApiWithWindows({ sandboxWindowsStatus });
    ave.permission.sandboxCapability.mockResolvedValue({
      platform: "win32", enabled: true, available: true, kind: "partial", reason: "r", potentialReason: "r",
      runtime: { available: true, kind: "none", reason: "r" },
      confines: { filesystem: true, process: false, network: true },
      boot: { action: "activate", reason: "activate-windows-mxc-proxy-only", onSignal: "default-settings", causes: [] },
      windowsSubstrate: {
        mxc: { state: "available" }, windowsBuild: "10.0.26300", srtWinReady: false,
        shells: "mxc", extensions: "none", shellEgressIdentity: "kernel-channel", extensionEgressIdentity: "shared",
      },
    } as never);
    await act(async () => { render(<PermissionsTab />); });
    expect(screen.getByTestId("os-sandbox-windows-helper-unavailable"))
      .toHaveAttribute("data-error-code", helperError);
    expect(screen.getByTestId("os-sandbox-windows-helper-unavailable"))
      .toHaveTextContent(t(messageKey));
    expect(screen.getByTestId("os-sandbox-windows-substrate-shells"))
      .toHaveTextContent("셸(PowerShell): 명령마다 별도 컨테이너에서 작업 공간에 허용된 파일과 전용 프록시 포트를 사용합니다. 호출이 끝나면 컨테이너의 프로세스 트리도 종료됩니다.");
    expect(screen.getByTestId("os-sandbox-windows-substrate-extensions"))
      .toHaveTextContent("익스텐션: 사용할 수 있는 격리 백엔드가 없습니다.");
    expect(screen.getByTestId("os-sandbox-toggle")).not.toBeDisabled();
    expect(document.querySelector('[data-settings-section="permissions-network"]')).toBeInTheDocument();
    expect(screen.queryByText("데이터를 불러오지 못했습니다.")).toBeNull();
    expect(screen.queryByTestId("os-sandbox-windows-install")).toBeNull();
    expect(ave.permission.sandboxWindowsInstall).not.toHaveBeenCalled();

    cleanup();
    await act(async () => { render(<PermissionsTab />); });
    expect(screen.queryByTestId("os-sandbox-windows-helper-unavailable")).toBeNull();
    expect(screen.getByTestId("os-sandbox-windows-consent")).toBeInTheDocument();
    expect(screen.getByTestId("os-sandbox-windows-install")).toBeInTheDocument();
  });

  it.each([
    ["en", "icacls-failed"], ["ko", "icacls-failed"],
    ["en", "read-back-failed"], ["ko", "read-back-failed"],
    ["en", "not-protected"], ["ko", "not-protected"],
    ["en", "extra-principals"], ["ko", "extra-principals"],
    ["en", "reparse-point"], ["ko", "reparse-point"],
  ] as const)("names the private directory and reason in %s for %s without elevated setup", async (locale, category) => {
    const previousLocale = getLocale();
    setLocale(locale);
    try {
      const path = String.raw`D:\private-state\secrets`;
      const { ave } = installApiWithWindows({
        sandboxWindowsStatus: vi.fn().mockResolvedValue({
          applicable: true, userState: null, wfpState: null, ready: false,
          homePrivacyError: { path, category, extraPrincipals: [{ sid: "S-1-1-0", account: "Everyone" }, { sid: "S-1-5-21-100-200-300-9999" }] }, instructions: "",
        }),
      });
      await act(async () => { render(<PermissionsTab />); });
      const notice = screen.getByTestId("os-sandbox-windows-home-privacy-error");
      expect(notice).toHaveAttribute("role", "alert");
      expect(notice).toHaveTextContent(path);
      expect(notice).toHaveTextContent("AVE_HOME");
      if (category === "extra-principals") {
        expect(notice).toHaveTextContent("S-1-1-0 (Everyone)");
        expect(notice).toHaveTextContent("S-1-5-21-100-200-300-9999");
        expect(notice).toHaveTextContent(locale === "en" ? "extra access entries remain for S-1-1-0 (Everyone), S-1-5-21-100-200-300-9999; remove those entries or move AVE_HOME" : "다른 주체의 접근 항목이 남아 있음: S-1-1-0 (Everyone), S-1-5-21-100-200-300-9999. 해당 항목을 제거하거나 AVE_HOME을 옮기세요");
      } else {
        expect(notice).toHaveTextContent({
          "icacls-failed": t("permissionsTab.homePrivacyIcaclsFailed"),
          "read-back-failed": t("permissionsTab.homePrivacyReadBackFailed"),
          "not-protected": t("permissionsTab.homePrivacyNotProtected"),
          "reparse-point": t("permissionsTab.homePrivacyReparsePoint"),
        }[category]);
      }
      expect(screen.queryByTestId("os-sandbox-windows-install")).toBeNull();
      expect(ave.permission.sandboxWindowsInstall).not.toHaveBeenCalled();
    } finally {
      setLocale(previousLocale);
    }
  });

  it("shows readable and unverified profile warnings in English while ready", async () => {
    const previousLocale = getLocale();
    setLocale("en");
    try {
      const path = String.raw`D:\Users\tester\.ssh`;
      const unverified = String.raw`D:\Users\tester\.aws`;
      installApiWithWindows({ sandboxWindowsStatus: vi.fn().mockResolvedValue({
        applicable: true, userState: "ready", wfpState: "installed", ready: true, instructions: "",
        profileReadDenyWarnings: [{ path, principals: ["Everyone", "srt-sandbox", "sandbox-runtime-users"] }, { path: unverified }],
      }) });
      await act(async () => { render(<PermissionsTab />); });
      const notices = screen.getAllByTestId("os-sandbox-windows-profile-read-deny-warning");
      expect(notices).toHaveLength(2);
      expect(notices[0]).toHaveAttribute("role", "alert");
      expect(notices[0]).toHaveTextContent(`${path} is readable by Everyone, srt-sandbox, sandbox-runtime-users and cannot be protected by the sandbox`);
      expect(notices[1]).toHaveTextContent(`${unverified} has unverified read protection and cannot be protected by the sandbox`);
    } finally {
      setLocale(previousLocale);
    }
  });

  it("shows Korean profile warnings from capability with both toggles off", async () => {
    const previousLocale = getLocale();
    setLocale("ko");
    try {
      const path = String.raw`D:\Users\tester\.ssh`;
      const unverified = String.raw`D:\Users\tester\.aws`;
      const { ave } = installApiWithWindows({ togglesOff: true });
      const capability = await ave.permission.sandboxCapability();
      ave.permission.sandboxCapability.mockResolvedValue({ ...capability,
        profileReadDenyWarnings: [{ path, principals: ["Users", "Authenticated Users", "INTERACTIVE"] }, { path: unverified }],
      } as never);
      await act(async () => { render(<PermissionsTab />); });
      const notices = screen.getAllByTestId("os-sandbox-windows-profile-read-deny-warning");
      expect(notices).toHaveLength(2);
      expect(notices[0]).toHaveTextContent(`${path} 경로는 Users, Authenticated Users, INTERACTIVE 주체가 읽을 수 있으며 샌드박스로 보호할 수 없습니다`);
      expect(notices[1]).toHaveTextContent(`${unverified} 경로의 읽기 보호가 검증되지 않았으며 샌드박스로 보호할 수 없습니다`);
      expect(ave.permission.sandboxWindowsInstall).not.toHaveBeenCalled();
    } finally {
      setLocale(previousLocale);
    }
  });

  it.each([
    ["srt-win-not-found", "windows-sandbox-missing"],
    ["srt-win-integrity-mismatch", "windows-sandbox-integrity-failed"],
  ] as const)("shows %s from a boot opt-in while the toggles are off", async (helperError, cause) => {
    const { ave } = installApiWithWindows({
      togglesOff: true,
      sandboxWindowsStatus: vi.fn(async () => ({
        applicable: true, userState: null, wfpState: null, ready: false, helperError, instructions: "",
      })),
    });
    const capability = {
      platform: "win32", enabled: false, available: false, kind: "none", reason: "r", potentialReason: "r",
      runtime: { available: false, kind: "none", reason: "r" },
      confines: { filesystem: false, process: false, network: false },
      boot: { action: "degrade", reason: "degrade-windows-not-installed", onSignal: "explicit-env", causes: [cause] },
    };
    ave.permission.sandboxCapability.mockResolvedValue(capability as never);
    await act(async () => { render(<PermissionsTab />); });
    expect(screen.getByTestId("os-sandbox-toggle")).toHaveAttribute("aria-checked", "false");
    expect(screen.getByTestId("os-sandbox-boot-degraded")).toBeInTheDocument();
    expect(screen.getByTestId("os-sandbox-windows-helper-unavailable"))
      .toHaveAttribute("data-error-code", helperError);

    // Without a helper cause at boot, toggles off keep the notice hidden.
    cleanup();
    ave.permission.sandboxCapability.mockResolvedValue({ ...capability, boot: null } as never);
    await act(async () => { render(<PermissionsTab />); });
    expect(screen.queryByTestId("os-sandbox-windows-helper-unavailable")).toBeNull();
  });

  it("says the container check is still running instead of claiming MXC or a failure", async () => {
    const { ave } = installApiWithWindows();
    ave.permission.sandboxCapability.mockResolvedValueOnce({
      platform: "win32", enabled: true, available: true, kind: "partial", reason: "r", potentialReason: "r",
      runtime: { available: true, kind: "none", reason: "r" },
      confines: { filesystem: true, process: false, network: true },
      boot: { action: "activate", reason: "activate-windows-mxc-proxy-only", onSignal: "default-settings", causes: [] },
      windowsSubstrate: {
        mxc: { state: "checking" }, windowsBuild: "10.0.26300", srtWinReady: false,
        shells: "approved-host", extensions: "none", shellEgressIdentity: "shared", extensionEgressIdentity: "shared",
      },
    } as never);
    await act(async () => { render(<PermissionsTab />); });
    expect(screen.getByTestId("os-sandbox-windows-substrate").dataset.mxc).toBe("checking");
    expect(screen.getByTestId("os-sandbox-windows-substrate-shells").textContent).toBe("셸: 컨테이너 사용 가능 여부를 확인하는 중입니다. 그동안 명령은 승인 후 일반 프로세스로 실행되며, 결과는 이 페이지를 다시 열면 보입니다.");
    expect(screen.queryByTestId("os-sandbox-windows-mxc-reason")).toBeNull();
    expect(screen.queryByTestId("os-sandbox-windows-bash-note")).toBeNull();
  });

  it("says MXC is available but unused when the sandbox did not start", async () => {
    const { ave } = installApiWithWindows();
    ave.permission.sandboxCapability.mockResolvedValueOnce({
      platform: "win32", enabled: true, available: true, kind: "partial", reason: "r", potentialReason: "r",
      runtime: { available: false, kind: "none", reason: "r" },
      confines: { filesystem: true, process: false, network: true },
      boot: { action: "degrade", reason: "degrade-windows-init-failed", onSignal: "default-settings", causes: ["init-failed"] },
      windowsSubstrate: {
        mxc: { state: "available" }, windowsBuild: "10.0.26300.9711", srtWinReady: true,
        shells: "none", extensions: "none", shellEgressIdentity: "shared", extensionEgressIdentity: "shared",
      },
    } as never);
    await act(async () => { render(<PermissionsTab />); });
    expect(screen.getByTestId("os-sandbox-windows-mxc-unused").textContent)
      .toBe("Microsoft Execution Containers는 사용할 수 있지만(Windows 10.0.26300.9711) 이번 세션에 샌드박스가 시작되지 않았습니다.");
    expect(screen.queryByTestId("os-sandbox-windows-mxc-reason")).toBeNull();
  });

  it("says why MXC is unavailable and that extensions share one proxy identity", async () => {
    const { ave } = installApiWithWindows();
    ave.permission.sandboxCapability.mockResolvedValueOnce({
      platform: "win32", enabled: true, available: true, kind: "partial", reason: "r", potentialReason: "r",
      runtime: { available: true, kind: "partial", reason: "r" },
      confines: { filesystem: true, process: false, network: true },
      boot: { action: "activate", reason: "deps-present", onSignal: "default-settings", causes: [] },
      windowsSubstrate: {
        mxc: { state: "unavailable", reason: "container-unavailable" }, windowsBuild: "10.0.22631.4317", srtWinReady: true,
        shells: "approved-host", extensions: "srt-win", shellEgressIdentity: "shared", extensionEgressIdentity: "shared",
      },
    } as never);
    await act(async () => { render(<PermissionsTab />); });
    expect(screen.getByTestId("os-sandbox-windows-substrate-shells").textContent).toBe("셸: 이 PC에서 Microsoft Execution Containers를 쓸 수 없어 명령마다 승인 후 일반 프로세스로 실행됩니다.");
    const reason = screen.getByTestId("os-sandbox-windows-mxc-reason");
    expect(reason.dataset.reason).toBe("container-unavailable");
    expect(reason.textContent).toBe("Microsoft Execution Containers 사용 불가: 이 PC 는 Ave 에 필요한 컨테이너 격리를 제공하지 못합니다. Windows 11 을 업데이트하면 지원될 수 있습니다 (Windows 10.0.22631.4317).");
    expect(screen.getByTestId("os-sandbox-windows-shared-identity").textContent).toBe("익스텐션은 프록시 신원 하나를 공유해, 어느 프로세스가 연결했는지 프록시가 구분하지 못합니다.");
    expect(screen.queryByTestId("os-sandbox-windows-bash-note")).toBeNull();
  });

  // macOS ships no launcher: mxc-macos.ts checks and loads the pinned shell library in-process, so the copy names the library.
  it.each([
    ["available", undefined, "셸 명령은 macOS 샌드박스 컨테이너에서 실행됩니다."],
    ["unavailable", "unsupported-arch", "Apple Silicon Mac이 필요합니다."],
    ["unavailable", "binary-missing", "샌드박스 라이브러리가 없습니다. Ave를 다시 설치하세요."],
    ["unavailable", "launcher-mismatch", "샌드박스 라이브러리를 검증할 수 없습니다. Ave를 다시 설치하세요."],
    ["unavailable", "runtime-root-unproved", "Ave 전용 샌드박스 런타임 디렉터리를 검증할 수 없습니다."],
    ["unavailable", "request-rejected", "샌드박스가 셸 정책을 거부했습니다."],
    ["unavailable", "shell-start-failed", "샌드박스 경계 검증을 통과하지 못했습니다."],
  ] as const)("reports the macOS container state %s and reason %s", async (state, reason, copy) => {
    const { ave } = installApiWithWindows();
    ave.permission.sandboxCapability.mockResolvedValue({
      platform: "darwin", enabled: true, available: true, kind: "full", reason: "",
      runtime: { available: true, kind: "full", reason: "" },
      containerShell: { state, reason, egressProtocolCoverage: { dns: "unknown", rawIp: "unknown" } },
      confines: { filesystem: true, process: true, network: true },
    } as never);
    await act(async () => { render(<PermissionsTab />); });
    const row = screen.getByTestId("os-sandbox-mac-container");
    expect(row).toHaveAttribute("data-state", state);
    expect(row).toHaveTextContent(copy);
    if (reason !== undefined) expect(row).toHaveTextContent("셸 명령은 실행 전에 승인을 요청합니다.");
  });

  it.each([
    [{ rawIp: "blocked", reason: "blocked", evidenceKind: "measured", reachableTargets: [], udpArrival: "absent" }, "IP 주소로 직접 연결하는 것은 차단됩니다. Ave 시작 시 측정했습니다."],
    [{ rawIp: "unknown", reason: "ipv6-unmeasured", reachableTargets: [], udpArrival: "absent" }, "IP 주소로 직접 연결하는 것이 차단되는지 확인하지 못했습니다: IPv6 를 측정하지 못했습니다."],
    [{ rawIp: "unknown", reason: "udp-unmeasured", reachableTargets: [], udpArrival: "unmeasured" }, "IP 주소로 직접 연결하는 것이 차단되는지 확인하지 못했습니다: UDP 시험을 측정하지 못했습니다."],
    [undefined, "IP 주소로 직접 연결하는 것이 차단되는지 확인하지 못했습니다: 시험이 실행되지 않았거나 결과를 보내지 않았습니다."],
  ] as const)("states the macOS container's measured raw-IP verdict %j", async (rawIpProbe, copy) => {
    const { ave } = installApiWithWindows();
    ave.permission.sandboxCapability.mockResolvedValue({
      platform: "darwin", enabled: true, available: true, kind: "full", reason: "",
      runtime: { available: true, kind: "full", reason: "" },
      containerShell: { state: "available", ...(rawIpProbe === undefined ? {} : { rawIpProbe }),
        egressProtocolCoverage: { dns: "unknown", rawIp: rawIpProbe?.rawIp === "blocked" ? "blocked" : "unknown" } },
      confines: { filesystem: true, process: true, network: true },
    } as never);
    await act(async () => { render(<PermissionsTab />); });
    expect(screen.getByTestId("os-sandbox-mac-container")).toHaveTextContent(copy);
  });

  it("does not claim a timeout or an unverified install proves isolation or an unchanged machine", async () => {
    for (const outcome of ["timed-out", "installed-unverified"]) {
      const { outcome: view } = await clickInstall(async () => ({ outcome, ready: false }));
      expect(view.textContent).not.toContain("아무것도 바뀌지 않았습니다");
      expect(view.textContent).not.toContain("꺼진 상태로 유지됩니다");
      cleanup();
    }
  });

  it("lists install commands for the specific missing Linux packages", async () => {
    const { ave } = installApiWithWindows();
    ave.permission.sandboxCapability.mockResolvedValue({
      platform: "linux", enabled: true, available: true, kind: "full", reason: "",
      runtime: { available: true, kind: "full", reason: "" },
      containerShell: { state: "unavailable", reason: "tools-missing", detail: ["bwrap", "iptables", "iptables-restore"],
        egressProtocolCoverage: { dns: "unknown", rawIp: "unknown" } },
      confines: { filesystem: true, process: true, network: true },
    } as never);
    await act(async () => { render(<PermissionsTab />); });
    const row = screen.getByTestId("os-sandbox-linux-container");
    expect(row).toHaveAttribute("data-state", "unavailable");
    expect(row).toHaveTextContent("sudo apt install bubblewrap iptables");
    expect(row).toHaveTextContent("sudo dnf install bubblewrap iptables-nft");
    expect(row).toHaveTextContent("sudo zypper install bubblewrap iptables");
    expect(row).toHaveTextContent("sudo pacman -S bubblewrap iptables-nft");
    expect(row).not.toHaveTextContent("slirp4netns");
  });

  it("shows the Linux shell probe's private socket failure", async () => {
    const { ave } = installApiWithWindows();
    ave.permission.sandboxCapability.mockResolvedValue({
      platform: "linux", enabled: true, available: true, kind: "full", reason: "",
      runtime: { available: true, kind: "full", reason: "" },
      containerShell: { state: "unavailable", reason: "shell-socket-unavailable", egressProtocolCoverage: { dns: "unknown", rawIp: "unknown" } },
      confines: { filesystem: true, process: true, network: true },
    } as never);
    await act(async () => { render(<PermissionsTab />); });
    expect(screen.getByTestId("os-sandbox-linux-container")).toHaveTextContent(t("permissionsTab.osSandboxLinuxContainerReasonSocketUnavailable"));
  });

  it.each([
    [{ rawIp: "unknown", reason: "udp-unmeasured", reachableTargets: [], udpArrival: "unmeasured" }, "permissionsTab.osSandboxMacContainerRawIpReasonUdpUnmeasured"],
    [{ rawIp: "unknown", reason: "arrival-unprovable", reachableTargets: [], udpArrival: "absent" }, "permissionsTab.osSandboxLinuxContainerRawIpReasonArrivalUnprovable"],
    [{ rawIp: "blocked", reason: "blocked", evidenceKind: "arrival", reachableTargets: [], udpArrival: "absent" }, undefined],
  ] as const)("shows the Linux container's measured raw-IP verdict and its reason (%#)", async (rawIpProbe, reasonKey) => {
    const { ave } = installApiWithWindows();
    ave.permission.sandboxCapability.mockResolvedValue({
      platform: "linux", enabled: true, available: true, kind: "full", reason: "",
      runtime: { available: true, kind: "full", reason: "" },
      containerShell: { state: "available", rawIpProbe, egressProtocolCoverage: { dns: "unknown", rawIp: rawIpProbe.rawIp } },
      confines: { filesystem: true, process: true, network: true },
    } as never);
    await act(async () => { render(<PermissionsTab />); });
    const row = screen.getByTestId("os-sandbox-linux-container");
    expect(row).toHaveTextContent(t("permissionsTab.osSandboxLinuxContainerAvailable"));
    expect(row).toHaveTextContent(reasonKey === undefined ? t("permissionsTab.osSandboxMacContainerRawIpBlocked")
      : t("permissionsTab.osSandboxMacContainerRawIpUnknown", { reason: t(reasonKey) }));
  });

  it.each([
    [{ state: "checking" }, () => t("permissionsTab.osSandboxLinuxHolderChecking")],
    [{ state: "available", rawIpProbe: { rawIp: "blocked", reason: "blocked", evidenceKind: "measured", reachableTargets: [], udpArrival: "absent" } },
      () => `${t("permissionsTab.osSandboxLinuxHolderAvailable")} ${t("permissionsTab.osSandboxMacContainerRawIpBlocked")}`],
    [{ state: "unavailable", reason: "capture-folder-untrusted" }, () => t("permissionsTab.osSandboxLinuxHolderUnavailable",
      { reason: t("permissionsTab.osSandboxLinuxHolderReasonCaptureFolderUntrusted") })],
    [{ state: "unavailable", reason: "holder-socket-unavailable" }, () => t("permissionsTab.osSandboxLinuxHolderUnavailable",
      { reason: t("permissionsTab.osSandboxLinuxHolderReasonSocketUnavailable") })],
    [{ state: "unavailable", reason: "tools-missing", detail: ["bwrap"] }, () => t("permissionsTab.osSandboxLinuxHolderUnavailable",
      { reason: t("permissionsTab.osSandboxLinuxHolderReasonToolsMissing") })],
  ] as const)("shows the Linux extensions and hooks line beside the shells' (%#)", async (containerHolder, copy) => {
    const { ave } = installApiWithWindows();
    ave.permission.sandboxCapability.mockResolvedValue({
      platform: "linux", enabled: true, available: true, kind: "full", reason: "",
      runtime: { available: true, kind: "full", reason: "" },
      containerShell: { state: "unavailable", reason: "tools-missing", detail: ["slirp4netns"], egressProtocolCoverage: { dns: "unknown", rawIp: "unknown" } },
      containerHolder,
      confines: { filesystem: true, process: true, network: true },
    } as never);
    await act(async () => { render(<PermissionsTab />); });
    expect(screen.getByTestId("os-sandbox-linux-container")).toHaveAttribute("data-state", "unavailable");
    const row = screen.getByTestId("os-sandbox-linux-holder");
    expect(row).toHaveAttribute("data-state", containerHolder.state);
    expect(row).toHaveTextContent(copy());
  });

  it("shows no Linux extensions line before the holder route is on", async () => {
    const { ave } = installApiWithWindows();
    ave.permission.sandboxCapability.mockResolvedValue({
      platform: "linux", enabled: true, available: true, kind: "full", reason: "",
      runtime: { available: true, kind: "full", reason: "" },
      confines: { filesystem: true, process: true, network: true },
    } as never);
    await act(async () => { render(<PermissionsTab />); });
    expect(screen.queryByTestId("os-sandbox-linux-holder")).toBeNull();
  });

  it("keeps opt-in enabled and shows a localized error, not main's raw detail, on an ok:false shape", async () => {
    const { updateSettings } = installApiWithWindows({
      sandboxWindowsInstall: vi.fn(async () => ({
        ok: false as const,
        error: "install-failed",
        message: String.raw`srt-win returned non-zero at C:\Users\example\AppData`,
      })),
    });

    await renderPermissionsTab();

    // The consent panel must be visible (sandboxEnabled=true, applicable, not ready).
    expect(screen.getByTestId("os-sandbox-windows-consent")).toBeTruthy();

    await act(async () => {
      fireEvent.click(screen.getByText("재설정"));
    });

    // osToolSandbox must not be reverted to false; the user opted in and the consent panel remains the place to retry/follow instructions.
    expect(updateSettings).not.toHaveBeenCalledWith({ features: { osToolSandbox: false } });

    // The refusal is visible and localized; main's free text (srt-win output, local paths with the user name) is not on screen.
    const outcome = screen.getByTestId("os-sandbox-windows-install-outcome");
    expect(outcome).toHaveAttribute("data-outcome", "refused");
    expect(outcome).toHaveTextContent("Windows 샌드박스 설정 오류:");
    expect(document.body.textContent).not.toContain("srt-win returned non-zero");
    expect(document.body.textContent).not.toContain("AppData");

    // The consent panel must remain visible (toggle stays enabled).
    expect(screen.getByTestId("os-sandbox-windows-consent")).toBeTruthy();
  });

  it("keeps opt-in enabled when UAC is cancelled so the user can retry", async () => {
    const { updateSettings } = installApiWithWindows({
      sandboxWindowsInstall: vi.fn(async () => ({ cancelled: true })),
    });

    await renderPermissionsTab();

    await act(async () => {
      fireEvent.click(screen.getByText("재설정"));
    });

    expect(updateSettings).not.toHaveBeenCalledWith({ features: { osToolSandbox: false } });
    expect(screen.getByTestId("os-sandbox-windows-install-outcome")).toHaveAttribute("data-outcome", "cancelled");
    expect(screen.getByTestId("os-sandbox-windows-consent")).toBeTruthy();
  });

  // the click must always end in a visible state of its own. The status mock returns the same not-ready
  // snapshot before and after, which is exactly when the old handler left the panel looking untouched.
  async function clickInstall(result: () => Promise<unknown>) {
    const api = installApiWithWindows({ sandboxWindowsInstall: vi.fn(result) });
    await renderPermissionsTab();
    await act(async () => {
      fireEvent.click(screen.getByText(t("permissionsTab.osSandboxWindowsInstallButton")));
    });
    return { outcome: screen.getByTestId("os-sandbox-windows-install-outcome"), api };
  }

  // What ASRT messages look like: srt-win output plus a path with the user name.
  const RAW_DETAIL = String.raw`srt-win install exited 12: C:\Users\example\AppData\Local\ave`;

  function expectNoRawDetail() {
    expect(document.body.textContent).not.toContain("AppData");
    expect(document.body.textContent).not.toContain("srt-win install exited");
  }

  it("shows that the install ran but could not be verified, for the shape an older main returns (#1608)", async () => {
    const { outcome } = await clickInstall(async () => ({ userState: "ready", wfpState: "cannot-read", ready: false }));
    expect(outcome).toHaveAttribute("data-outcome", "installed-unverified");
    expect(outcome).toHaveTextContent("설정은 실행되었지만 Ave가 샌드박스의 준비 상태를 확인하지 못했습니다(샌드박스 사용자: 설정됨, 네트워크 필터: 관리자 권한 없이는 확인 불가)");
    expect(outcome.textContent).not.toMatch(/cannot-read|: ready/);
  });

  it.each([
    [{ outcome: "installed-unverified", userState: "incomplete", wfpState: "absent", ready: false }, "installed-unverified", "샌드박스 사용자: 일부만 설정됨, 네트워크 필터: 설치 안 됨"],
    [{ outcome: "installed-unverified", userState: "absent", wfpState: "installed", ready: false }, "installed-unverified", "샌드박스 사용자: 설정 안 됨, 네트워크 필터: 설치됨"],
    [{ outcome: "installed-unverified", userState: "mystery", ready: false }, "installed-unverified", "샌드박스 사용자: 알 수 없음, 네트워크 필터: 알 수 없음"],
    [{ outcome: "ready", userState: "ready", wfpState: "installed", ready: true }, "ready", "Windows OS 격리 설정이 끝났고 확인되었습니다"],
    [{ outcome: "already-ready", userState: "ready", wfpState: "cannot-read", ready: true }, "already-ready", "이미 설정되어 있고 확인되었으므로 관리자 확인이 필요하지 않았습니다"],
    [{ outcome: "cancelled", cancelled: true }, "cancelled", "관리자 권한이 허용되지 않아"],
    [{ outcome: "timed-out" }, "timed-out", "설치 프로그램이 2분 안에 끝나지 않아"],
  ])("renders the %j outcome as a visible state", async (result, expected, text) => {
    const { outcome } = await clickInstall(async () => result);
    expect(outcome).toHaveAttribute("data-outcome", expected);
    expect(outcome).toHaveTextContent(text);
    expect(outcome.textContent).not.toMatch(/permissionsTab\./);
  });

  it.each([
    ["install_wfp_failed", "Base Filtering Engine"],
    ["install_user_failed", "로컬 샌드박스 사용자 계정을 만들거나 설정하지 못했"],
    ["install_config_conflict", "설정이 다른 Windows 샌드박스 네트워크 필터가 이미 있습니다"],
    ["install_ambient_failed", "시스템 폴더의 쓰기 차단이 적용되지 않아"],
    ["srt_win_not_found", "Windows 샌드박스 도우미가 없어"],
    ["unexpected", "예상하지 못한 오류로 중단되었고"],
    ["install_failed", "Windows 샌드박스 설정에 실패했고(install_failed)"],
  ])("shows localized copy for failure code %s, never main's message", async (errorCode, text) => {
    const { outcome } = await clickInstall(async () => ({ outcome: "failed", errorCode, message: RAW_DETAIL }));
    expect(outcome).toHaveAttribute("data-outcome", "failed");
    expect(outcome).toHaveAttribute("data-error-code", errorCode);
    expect(outcome).toHaveTextContent(text);
    expect(outcome.textContent).not.toMatch(/permissionsTab\.|force/);
    expectNoRawDetail();
  });

  it.each([
    ["null", null],
    ["an empty object", {}],
    ["an unknown outcome", { outcome: "rebooting", detail: RAW_DETAIL }],
    ["a string", RAW_DETAIL],
  ])("renders %s as an unexpected result, never as nothing", async (_label, result) => {
    const { outcome } = await clickInstall(async () => result);
    expect(outcome).toHaveAttribute("data-outcome", "unexpected");
    expect(outcome).toHaveTextContent("Windows 샌드박스 설정이 Ave가 알 수 없는 결과를 반환했습니다");
    expectNoRawDetail();
  });

  it("renders a rejected IPC call and a localized refusal as errors, without raw text", async () => {
    const { outcome: rejected } = await clickInstall(async () => {
      throw new Error(RAW_DETAIL);
    });
    expect(rejected).toHaveAttribute("data-outcome", "refused");
    expect(rejected).toHaveTextContent("Ave가 Windows 샌드박스 설정 결과를 받지 못했습니다");
    expectNoRawDetail();
    cleanup();

    const { outcome: refused } = await clickInstall(async () => ({ ok: false, error: "user-keyboard-required", message: "permission change requires active user gesture (keyboard intent)" }));
    expect(refused).toHaveAttribute("data-outcome", "refused");
    expect(refused.textContent).not.toContain("keyboard intent");
    expect(refused).toHaveTextContent("재설정은 이 창에서 클릭했을 때만 시작되는데, Ave가 클릭을 확인하지 못했습니다");
  });

  it.each(["en", "ko"] as const)("keeps unconfirmed setup results honest in %s", async (locale) => {
    const previousLocale = getLocale();
    setLocale(locale);
    try {
      const results = [
        async () => { throw new Error(RAW_DETAIL); },
        async () => ({ outcome: "unrecognized" }),
        async () => ({ outcome: "cancelled", cancelled: true }),
        ...["install_wfp_failed", "install_user_failed", "install_config_conflict"].map(
          (errorCode) => async () => ({ outcome: "failed", errorCode }),
        ),
      ];
      for (const result of results) {
        const { outcome } = await clickInstall(result);
        expect(outcome.textContent).not.toMatch(/nothing changed|stays off|nothing is confined|아무것도 바뀌지|꺼진 상태|아무것도 격리되지/);
        expect(outcome.textContent).toMatch(/unconfirmed|sandbox status|준비 상태|샌드박스 상태|확인되지|확인하지 못/);
        cleanup();
      }
    } finally {
      setLocale(previousLocale);
    }
  });

  it.each([
    { outcome: "failed", errorCode: "c:private.cache" },
    { ok: false, error: "c:private.cache" },
  ])("does not render a drive-relative path as a diagnostic code: %j", async (result) => {
    const { outcome } = await clickInstall(async () => result);
    expect(outcome.textContent).not.toContain("c:private.cache");
    expect(outcome.getAttribute("data-error-code")).not.toBe("c:private.cache");
  });

  it("shows a localized banner, not the raw error, when the status re-read after install fails", async () => {
    const { ave } = installApiWithWindows({ sandboxWindowsInstall: vi.fn(async () => ({ outcome: "timed-out" })) });
    await renderPermissionsTab();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    (ave.permission.sandboxWindowsStatus as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error(RAW_DETAIL));
    await act(async () => {
      fireEvent.click(screen.getByText("재설정"));
    });
    expect(screen.getByTestId("os-sandbox-windows-install-outcome")).toHaveAttribute("data-outcome", "timed-out");
    expect(screen.getByText(/설정 후 Ave가 Windows 샌드박스 상태를 다시 읽지 못했습니다/)).toBeTruthy();
    expectNoRawDetail();
    // The detail goes to the renderer log instead of the screen.
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("sandboxWindowsStatus re-read failed"), RAW_DETAIL);
    warn.mockRestore();
  });

  it("logs a rejected or refused install with its code", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await clickInstall(async () => {
      throw new Error(RAW_DETAIL);
    });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("sandboxWindowsInstall rejected"), RAW_DETAIL);
    cleanup();
    warn.mockClear();
    await clickInstall(async () => ({ ok: false, error: "user-keyboard-required", message: "x" }));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("sandboxWindowsInstall refused"), "user-keyboard-required");
    warn.mockRestore();
  });

  it.each(["en", "ko"] as const)("scopes the timeout result to the installer deadline in %s", async (locale) => {
    const previousLocale = getLocale();
    setLocale(locale);
    try {
      const { outcome } = await clickInstall(async () => ({ outcome: "timed-out" }));
      expect(outcome).toHaveTextContent(locale === "en"
        ? "The installer did not finish within 2 minutes"
        : "설치 프로그램이 2분 안에 끝나지 않아");
    } finally {
      setLocale(previousLocale);
    }
  });

  it.each(["en", "ko"] as const)("explains a permission repair still pending beyond the installer deadline in %s", async (locale) => {
    const previousLocale = getLocale();
    setLocale(locale);
    const { grantAsrtWindowsBackendAcl, installAsrtWindowsSandbox } = await import("../../../../permissions/asrt-windows-support.js");
    let finishRepair: ((error: Error | null) => void) | undefined;
    const exec = vi.fn((
      file: string,
      _args: readonly string[],
      _options: { readonly windowsHide?: boolean },
      callback: (error: Error | null) => void,
    ) => {
      if (file.endsWith("icacls.exe")) callback(Object.assign(new Error("Access denied"), { code: 5 }));
      else finishRepair = callback;
    });
    const install = vi.fn(() => installAsrtWindowsSandbox({
      readStatus: async () => ({ applicable: true, userState: "incomplete", wfpState: "absent", ready: false, instructions: "" }),
      loadRuntime: async () => ({
        installWindowsSandboxAsync: async () => ({
          user: { provisioned: true, sid: "S-1-5-21-1", groupExists: true, inBuiltinUsers: true, inSandboxGroup: true, hiddenFromLogon: true, credPresent: true },
          wfp: { state: "installed" },
        }),
        verifyWindowsWfpEgress: vi.fn(),
      }),
      grantBackendAcl: () => grantAsrtWindowsBackendAcl({
        execFile: exec,
        pathExists: () => true,
        resolvePackageRoot: () => String.raw`C:\fixture\runtime`,
        systemRoot: String.raw`C:\Windows`,
      }),
    }));
    installApiWithWindows({ sandboxWindowsInstall: install });
    try {
      await act(async () => { render(<PermissionsTab />); });
      await act(async () => { fireEvent.click(screen.getByTestId("os-sandbox-windows-install")); });
      await waitFor(() => expect(exec).toHaveBeenCalledTimes(2));
      expect(exec.mock.calls[1]?.[0]).toMatch(/powershell\.exe$/);
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      await act(async () => { await vi.advanceTimersByTimeAsync(120_001); });
      const pending = screen.getByTestId("os-sandbox-windows-install-pending");
      expect(pending).toHaveAttribute("data-phase", "installing");
      expect(screen.getByTestId("os-sandbox-windows-install")).toBeDisabled();
      expect(pending).toHaveTextContent(locale === "en"
        ? "The installer and its administrator prompt share a 2-minute limit"
        : "설치 프로그램 실행과 해당 관리자 확인에는 합계 2분의 제한이 적용됩니다");
      expect(pending).toHaveTextContent(locale === "en"
        ? "Later status checks and permission repair can take longer and may show another administrator prompt"
        : "이후 상태 확인과 권한 복구는 더 오래 걸릴 수 있고 관리자 확인이 다시 나타날 수 있습니다");
      expect(screen.getByTestId("os-sandbox-windows-consent")).toHaveTextContent(locale === "en"
        ? "Permission repair may ask for administrator approval again"
        : "권한 복구 중 관리자 확인이 다시 나타날 수 있습니다");
    } finally {
      vi.useRealTimers();
      await act(async () => { finishRepair?.(null); });
      setLocale(previousLocale);
    }
  });

  it("invokes the install straight from the click, with one hint for the install and its own copy for the re-check", async () => {
    let finishInstall: ((value: unknown) => void) | undefined;
    let finishReread: ((value: unknown) => void) | undefined;
    const install = vi.fn(() => new Promise((resolve) => { finishInstall = resolve; }));
    const { ave } = installApiWithWindows({ sandboxWindowsInstall: install });
    await renderPermissionsTab();
    const status = ave.permission.sandboxWindowsStatus as ReturnType<typeof vi.fn>;
    const statusCallsAtMount = status.mock.calls.length;
    status.mockImplementationOnce(() => new Promise((resolve) => { finishReread = resolve; }));

    await act(async () => {
      fireEvent.click(screen.getByText("재설정"));
    });
    // No status read stands between the click and the install.
    expect(install).toHaveBeenCalledTimes(1);
    expect(status.mock.calls.length).toBe(statusCallsAtMount);
    let pending = screen.getByTestId("os-sandbox-windows-install-pending");
    expect(pending).toHaveAttribute("data-phase", "installing");
    expect(pending).toHaveTextContent("최대 약 45초");
    expect(pending).toHaveTextContent("Windows가 관리자 권한을 요청하니 허용하세요");
    expect(pending).toHaveTextContent("설치 프로그램 실행과 해당 관리자 확인에는 합계 2분의 제한이 적용됩니다");

    await act(async () => {
      finishInstall?.({ outcome: "ready", userState: "ready", wfpState: "installed", ready: true });
    });
    pending = screen.getByTestId("os-sandbox-windows-install-pending");
    expect(pending).toHaveAttribute("data-phase", "refreshing");
    expect(pending).toHaveTextContent("결과를 확인하고 있습니다");
    expect(pending.textContent).not.toContain("관리자 권한");
    expect(screen.getByTestId("os-sandbox-windows-install-outcome")).toHaveAttribute("data-outcome", "ready");

    await act(async () => {
      finishReread?.({ applicable: true, userState: "ready", wfpState: "installed", ready: true, instructions: "" });
    });
    expect(screen.queryByTestId("os-sandbox-windows-install-pending")).toBeNull();
  });

  describe("through the real preload surface (issue #1608 gesture expiry)", () => {
    // Electron 44 measured: navigator.userActivation.isActive is true ~4.8 s after a click and false by ~5.3 s. The fake keeps that window.
    const ACTIVATION_WINDOW_MS = 5_000;
    // Slower than the window: a real status read is up to ~45 s.
    const STATUS_READ_MS = 6_000;
    let clickedAt: number | null = null;
    let originalActivation: PropertyDescriptor | undefined;

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      clickedAt = null;
      originalActivation = Object.getOwnPropertyDescriptor(navigator, "userActivation");
      Object.defineProperty(navigator, "userActivation", {
        configurable: true,
        get: () => ({ isActive: clickedAt !== null && Date.now() - clickedAt < ACTIVATION_WINDOW_MS }),
      });
    });

    afterEach(() => {
      vi.useRealTimers();
      if (originalActivation) Object.defineProperty(navigator, "userActivation", originalActivation);
      else delete (navigator as unknown as Record<string, unknown>).userActivation;
      ipcInvoke.mockReset();
    });

    it("keeps the click's gesture valid for the install when a status read takes longer than the activation window", async () => {
      const notReady = { applicable: true, userState: "ready", wfpState: "cannot-read", ready: false, instructions: "" };
      const installed: unknown[] = [];
      const originalPlatform = process.platform;
      const statusRead = vi.fn(async () => {
          await new Promise((resolve) => setTimeout(resolve, STATUS_READ_MS));
          return { user: {}, wfp: { state: "absent" } };
      });
      const readyUser = { provisioned: true, sid: "S-1-5-21-1", groupExists: true, inBuiltinUsers: true, inSandboxGroup: true, hiddenFromLogon: true, credPresent: true };
      vi.doMock("@anthropic-ai/sandbox-runtime", () => ({
        WindowsSandboxError: class extends Error {},
        resolveSrtWin: () => ({ exe: "srt-win.exe", prependArgs: [] }),
        checkWindowsSandboxStatusAsync: statusRead,
        windowsInstallInstructions: () => "",
        DEFAULT_WINDOWS_PROXY_PORT_RANGE: [60080, 60089],
        installWindowsSandboxAsync: async (options: unknown) => {
          installed.push(options);
          return { user: readyUser, wfp: { state: "installed" } };
        },
        verifyWindowsWfpEgress: vi.fn(),
      }));
      vi.doMock("../../../../permissions/asrt-windows-support.js", async (importOriginal) => {
        const actual = await importOriginal<typeof import("../../../../permissions/asrt-windows-support.js")>();
        return { ...actual, installAsrtWindowsSandbox: () => actual.installAsrtWindowsSandbox({ grantBackendAcl: async () => undefined }) };
      });
      setProcessPlatform("win32");
      try {
        const { registerPermissionsHandlers } = await import("../../../../ipc/domains/permissions.js");
        mainHandlers.clear();
        registerPermissionsHandlers({
          conversationLoop: { permissionManager: { getMode: () => "default" } },
          approvalGate: {}, toolRegistry: { setDenyRules: vi.fn() },
          settingsService: { get: () => ({ osToolSandbox: false }) }, getAppWindows: () => [],
        } as never);
        ipcInvoke.mockImplementation((channel: string, payload?: unknown) => mainHandlers.get(channel)!(hostFrameEvent(), payload));
        const preload = buildInternalApiSurface().permission;
        const { ave } = installApiWithWindows({
          sandboxWindowsStatus: vi.fn(async () => notReady),
          sandboxWindowsInstall: vi.fn(),
        });
        await act(async () => {
          render(<PermissionsTab />);
        });
        // From here on the panel talks to main only through the real preload.
        ave.permission.sandboxWindowsStatus = vi.fn(() => preload.sandboxWindowsStatus());
        ave.permission.sandboxWindowsInstall = vi.fn(() => preload.sandboxWindowsInstall());

        clickedAt = Date.now();
        await act(async () => {
          fireEvent.click(screen.getByText("재설정"));
        });
        for (let i = 0; i < 4; i += 1) {
          await act(async () => {
            await vi.advanceTimersByTimeAsync(STATUS_READ_MS);
          });
        }

        const outcome = screen.getByTestId("os-sandbox-windows-install-outcome");
        expect(outcome).not.toHaveAttribute("data-outcome", "refused");
        expect(outcome).toHaveAttribute("data-outcome", "ready");
        expect(installed).toHaveLength(1);
        expect(ipcInvoke).toHaveBeenCalledWith(PERMISSIONS.sandboxWindowsInstall, {
          intent: { inputOrigin: "user-keyboard", userActivation: true },
        });
        expect(navigator.userActivation.isActive).toBe(false);
        // An expired second click is refused before main starts a status read.
        const readsBeforeRefusal = statusRead.mock.calls.length;
        let refusal: unknown;
        void preload.sandboxWindowsInstall().then((result) => { refusal = result; });
        await vi.advanceTimersByTimeAsync(0);
        expect(refusal).toMatchObject({ ok: false, error: "user-keyboard-required" });
        expect(statusRead).toHaveBeenCalledTimes(readsBeforeRefusal);
      } finally {
        setProcessPlatform(originalPlatform);
        vi.doUnmock("@anthropic-ai/sandbox-runtime");
        vi.doUnmock("../../../../permissions/asrt-windows-support.js");
        mainHandlers.clear();
      }
    });
  });
});

describe("PermissionsTab — failures never put raw text on screen", () => {
  // What main's free-text messages and thrown errors can carry: English internals and local paths with the user's account name.
  const RAW = String.raw`EACCES: open C:\Users\example\AppData\Local\ave\settings.json`;

  async function renderTab() {
    const api = installApi([[]]);
    await renderPermissionsTab();
    return api;
  }

  function expectNoRaw() {
    expect(document.body.textContent).not.toContain("EACCES");
    expect(document.body.textContent).not.toContain("AppData");
  }

  it("keeps raw directory warnings in the log before and after acknowledgement", async () => {
    const api = await renderTab();
    api.permission.dirDispatch.mockResolvedValueOnce({
      ok: false, error: "directory warnings", warnings: [RAW], requiresAcknowledgement: true,
    } as never);
    const input = screen.getByPlaceholderText(t("permissionsTab.directoryInputPlaceholder"));
    fireEvent.change(input, { target: { value: "/tmp/project/.git" } });
    await act(async () => { fireEvent.keyDown(input, { key: "Enter" }); });
    expect(screen.getByTestId("directory-warning-confirmation")).toBeTruthy();
    expectNoRaw();
    api.permission.dirDispatch.mockResolvedValueOnce({
      ok: true, verb: "allow", persisted: ["/tmp/project/.git"], sessionOnly: false, warnings: [RAW],
    } as never);
    await act(async () => { fireEvent.click(screen.getByText(t("permissionsTab.directoryWarningConfirmButton"))); });
    expectNoRaw();
    expect(screen.getByText("이 디렉터리에는 민감한 파일이나 큰 캐시가 포함될 수 있습니다. 의도한 접근인지 확인한 뒤 추가하세요.")).toBeTruthy();
  });

  async function addRule() {
    fireEvent.change(screen.getByTestId("permissions-rule-pattern-input"), { target: { value: "bash:ls" } });
    await act(async () => {
      fireEvent.click(screen.getByTestId("permissions-rule-add"));
    });
  }

  type FailureCase = (api: ReturnType<typeof installApi>) => Promise<string>;
  const mock = (fn: unknown) => fn as ReturnType<typeof vi.fn>;
  const cases: ReadonlyArray<readonly [string, FailureCase]> = [
    ["a mode change refused with a message", async (api) => {
      mock(api.permission.setMode).mockResolvedValueOnce({ ok: false, error: "mode-locked", message: RAW });
      await act(async () => {
        fireEvent.click(screen.getByTestId(execModeTestId("auto")));
      });
      return "실행 모드 변경에 실패했습니다. (mode-locked)";
    }],
    ["a mode change that throws", async (api) => {
      mock(api.permission.setMode).mockRejectedValueOnce(new Error(RAW));
      await act(async () => {
        fireEvent.click(screen.getByTestId(execModeTestId("auto")));
      });
      return t("formatIpcError.unknownError");
    }],
    ["a rule add refused with a message", async (api) => {
      mock(api.permission.addRule).mockResolvedValueOnce({ ok: false, error: "rule-conflict", message: RAW });
      await addRule();
      return "rule-conflict";
    }],
    ["a rule add that throws", async (api) => {
      mock(api.permission.addRule).mockRejectedValueOnce(new Error(RAW));
      await addRule();
      return t("formatIpcError.unknownError");
    }],
  ];

  it.each(cases)("%s shows localized copy and logs the raw text", async (_label, failure) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const api = await renderTab();
    const shown = await failure(api);
    expect(screen.getByText((content) => content.includes(shown))).toBeTruthy();
    expectNoRaw();
    expect(warn.mock.calls.some((call) => call.some((arg) => typeof arg === "string" && arg.includes("EACCES")))).toBe(true);
    warn.mockRestore();
  });

  // The slash-backed directory dispatch puts chat-oriented English, or a bare IPC code, in `error` itself.
  function dirDispatchFailing(failure: { add?: unknown; remove?: unknown }) {
    const api = installApi([[]]);
    mock(api.permission.dirDispatch).mockImplementation(async (rawArgs: string) => {
      if (rawArgs === "list") {
        return { ok: true, verb: "list", defaults: [], userAdditions: ["/tmp/ave-extra"], effective: [] };
      }
      if (rawArgs.startsWith("allow") && failure.add) return failure.add;
      if (rawArgs.startsWith("deny") && failure.remove) return failure.remove;
      return { ok: true, verb: "list", defaults: [], userAdditions: [], effective: [] };
    });
    return api;
  }

  async function addDirectory() {
    await act(async () => {
      fireEvent.change(screen.getByPlaceholderText("경로 (예: ~/Documents/project)"), { target: { value: "/tmp/other" } });
      fireEvent.click(screen.getAllByText("추가").at(-1)!);
    });
  }

  it.each([
    ["chat-oriented usage text", { ok: false, error: "missing subcommand — usage: /permission dir <allow|deny|list> [path] [--session]" }, "디렉터리를 추가하지 못했습니다.", "usage:"],
    ["a known IPC code", { ok: false, error: "user-keyboard-required" }, "이 권한 변경은 활성 사용자 입력에서만 실행할 수 있습니다.", "user-keyboard-required"],
  ] as const)("a directory add refused with %s shows localized copy", async (_label, add, shown, raw) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    dirDispatchFailing({ add });
    await renderPermissionsTab();
    await addDirectory();
    expect(screen.getByText(shown)).toBeTruthy();
    expect(document.body.textContent).not.toContain(raw);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("directory add failed"), add.error, "");
    warn.mockRestore();
  });

  it.each([
    ["free text", { ok: false, error: "workspace lifecycle unavailable" }, "디렉터리를 제거하지 못했습니다.", "workspace lifecycle"],
    ["an unknown code", { ok: false, error: "dir-locked" }, "디렉터리를 제거하지 못했습니다. (dir-locked)", "-"],
    ["the frame-trust code", { ok: false, error: "unauthorized-frame" }, "인증되지 않은 프레임에서의 요청입니다. 창을 새로고침하거나 앱을 다시 시작해 주세요.", "unauthorized-frame"],
  ] as const)("a directory remove refused with %s shows localized copy", async (_label, remove, shown, raw) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    dirDispatchFailing({ remove });
    await renderPermissionsTab();
    await act(async () => {
      fireEvent.click(screen.getAllByText("✕").at(-1)!);
    });
    expect(screen.getByText(shown)).toBeTruthy();
    if (raw !== "-") expect(document.body.textContent).not.toContain(raw);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("directory remove failed"), remove.error, "");
    warn.mockRestore();
  });

  it("a host reviewer failure shows localized mode context without parser text", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const api = installApi([[]]);
    const detail = "unknown subcommand 'llm' — expected show|mode|model";
    const errorCode = "reviewer-mode-change-failed";
    mock(api.permission.setMode).mockResolvedValueOnce({ ok: false, error: errorCode, message: detail });
    await renderPermissionsTab();
    await act(async () => { fireEvent.click(screen.getByTestId(execModeTestId("auto"))); });
    expect(screen.getByText(`실행 모드 변경에 실패했습니다. (${errorCode})`)).toBeTruthy();
    expect(document.body.textContent).not.toContain("unknown subcommand");
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("mode change failed"), errorCode, detail);
    expect(api.permission.reviewerDispatch).not.toHaveBeenCalledWith("mode llm");
    warn.mockRestore();
  });

  it("a failed settings read hides only the stored-setting toggles; the rest of the panel stays", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    installApi([[]]);
    (window.aveApi as unknown as { getSettings: ReturnType<typeof vi.fn> }).getSettings.mockRejectedValueOnce(new Error(RAW));
    await renderPermissionsTab();
    await waitFor(() => expect(screen.getByTestId("permissions-load-error-os-sandbox-settings")).toHaveTextContent("데이터를 불러오지 못했습니다."));
    expect(screen.queryByTestId("os-sandbox-toggle")).toBeNull();
    expect(screen.queryByTestId("worker-confinement-toggle")).toBeNull();
    // Owner-away minutes come from the same read, so the approval section waits on it too.
    expect(screen.getByTestId("permissions-load-error-approval-dialog")).toBeTruthy();
    // So does the work board approval place, which the same read carries.
    expect(screen.getByTestId("permissions-load-error-work-board-approvals")).toBeTruthy();
    expect(document.querySelectorAll('[data-testid^="permissions-load-error"]')).toHaveLength(3);
    expect(document.querySelector('[data-settings-section="permissions-policy"] [role="radiogroup"]')).toBeTruthy();
    expectNoRaw();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("load failed"), "settings", "Error", RAW);
    warn.mockRestore();
  });

  it("a load failure shows localized copy and logs the raw text", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const api = installApi([[]]);
    api.permission.getMode.mockRejectedValueOnce(new Error(RAW));
    await renderPermissionsTab();
    await waitFor(() => expect(screen.getByTestId("permissions-load-error-policy")).toHaveTextContent("데이터를 불러오지 못했습니다."));
    expectNoRaw();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("load failed"), "mode", "Error", RAW);
    warn.mockRestore();
  });
});

/** A refresh must not blank the panel. Every rule/directory mutation broadcasts a permission-config-changed hint, and this tab answers it by re-running `fetchAll`. While `loading` was true for THAT fetch too, the whole panel collapsed to a single "loading" line; the
 * scroll container went from thousands of pixels to one viewport, the browser clamped scrollTop to the new maximum, and the position was gone by the time the content came back. Measured on the real app: removing a rule near the bottom took the scroll container from 1562 to 8. */
describe("PermissionsTab background refresh", () => {
  it("keeps the loaded panel on screen while a config-change refresh runs", async () => {
    const api = installApi([[], []]);
    const onConfigChanged = api.permission.onConfigChanged as unknown as ReturnType<typeof vi.fn>;

    await renderPermissionsTab();
    await waitFor(() => expect(document.querySelector('[data-testid^="permissions-loading"]')).toBeNull());

    // The hint the host broadcasts after addRule/removeRule.
    // The tab's own subscription is the last one: the judge section (a child) subscribes first, and its handler refreshes only itself.
    const notify = onConfigChanged.mock.calls.at(-1)?.[0] as (() => void) | undefined;
    expect(notify).toBeTypeOf("function");

    let resolveRules: ((rows: { rules: never[]; errors: ScopedPermissionRuleError[] }) => void) | undefined;
    (api.permission.listScopedRules as unknown as ReturnType<typeof vi.fn>).mockImplementationOnce(
      () => new Promise((resolve) => { resolveRules = resolve as (rows: { rules: never[]; errors: ScopedPermissionRuleError[] }) => void; }),
    );

    await act(async () => {
      notify!();
    });
    // The refresh really ran; without this the test passes on a handler that never re-reads the panel.
    expect(api.permission.listScopedRules).toHaveBeenCalledTimes(2);

    // Mid-refresh: the panel the user was reading is still there.
    expect(document.querySelector('[data-testid^="permissions-loading"]')).toBeNull();
    expect(screen.getByTestId("permissions-rule-pattern-input")).toBeTruthy();

    await act(async () => {
      resolveRules?.({ rules: [], errors: [] });
    });
    expect(document.querySelector('[data-testid^="permissions-loading"]')).toBeNull();
  });

  it("still shows the loading surface on the FIRST load, where there is nothing to keep", async () => {
    const api = installApi([[]]);
    let resolveRules: ((rows: { rules: never[]; errors: ScopedPermissionRuleError[] }) => void) | undefined;
    (api.permission.listScopedRules as unknown as ReturnType<typeof vi.fn>).mockImplementationOnce(
      () => new Promise((resolve) => { resolveRules = resolve as (rows: { rules: never[]; errors: ScopedPermissionRuleError[] }) => void; }),
    );

    await renderPermissionsTab();
    expect(screen.getByTestId("permissions-loading-rules")).toBeTruthy();
    // Only the section that reads the slow call waits; the others are already on screen.
    expect(document.querySelector('[data-settings-section="permissions-policy"] [role="radiogroup"]')).toBeTruthy();

    await act(async () => {
      resolveRules?.({ rules: [], errors: [] });
    });
    await waitFor(() => expect(document.querySelector('[data-testid^="permissions-loading"]')).toBeNull());
  });
});

describe("PermissionsTab — per-section reads after the first load", () => {
  const dirSection = () => document.querySelector<HTMLElement>('[data-settings-section="permissions-directories"]')!;
  const dirRefresh = () => [...dirSection().querySelectorAll<HTMLButtonElement>("header button")]
    .find((button) => button.textContent === t("permissionsTab.refreshButton"))!;
  const listReply = (userAdditions: string[]) => ({ ok: true as const, verb: "list" as const, defaults: [], userAdditions, effective: userAdditions });

  it("the directory Refresh clears a failed first read once the list arrives", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const api = installApi([[]]);
    api.permission.dirDispatch.mockRejectedValueOnce(new Error("first read failed"));
    await renderPermissionsTab();
    await waitFor(() => expect(screen.getByTestId("permissions-load-error-directories")).toBeTruthy());
    api.permission.dirDispatch.mockResolvedValueOnce(listReply(["/tmp/ave-extra"]) as never);
    await act(async () => { fireEvent.click(dirRefresh()); });
    await waitFor(() => expect(screen.queryByTestId("permissions-load-error-directories")).toBeNull());
    expect(dirSection().textContent).toContain("/tmp/ave-extra");
    expect(screen.queryByTestId("permissions-stale-directories")).toBeNull();
    warn.mockRestore();
  });

  it.each([
    ["an ok:false reply", () => Promise.resolve({ ok: false, error: "settings-unreadable" })],
    ["a thrown read", () => Promise.reject(new Error("ipc failed"))],
  ] as const)("the directory Refresh keeps last-known values and labels them stale on %s", async (_label, reply) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const api = installApi([[]]);
    api.permission.dirDispatch.mockResolvedValueOnce(listReply(["/tmp/ave-kept"]) as never);
    await renderPermissionsTab();
    await waitFor(() => expect(dirSection().textContent).toContain("/tmp/ave-kept"));
    api.permission.dirDispatch.mockImplementationOnce(reply as never);
    await act(async () => { fireEvent.click(dirRefresh()); });
    await waitFor(() => expect(screen.getByTestId("permissions-stale-directories")).toHaveTextContent("마지막으로 불러온 값을 표시하고 있습니다. 최근 새로고침에 실패했습니다."));
    expect(dirSection().contains(screen.getByTestId("permissions-stale-directories"))).toBe(true);
    expect(dirSection().textContent).toContain("/tmp/ave-kept");
    expect(screen.queryByTestId("permissions-load-error-directories")).toBeNull();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("load failed"), "directories", "Error", expect.any(String));
    // The next good read clears the label.
    api.permission.dirDispatch.mockResolvedValueOnce(listReply(["/tmp/ave-kept"]) as never);
    await act(async () => { fireEvent.click(dirRefresh()); });
    await waitFor(() => expect(screen.queryByTestId("permissions-stale-directories")).toBeNull());
    warn.mockRestore();
  });

  it("labels a section stale beside its values when a config-change refresh fails", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const api = installApi([[], []]);
    await renderPermissionsTab();
    await waitFor(() => expect(document.querySelector('[data-testid^="permissions-loading"]')).toBeNull());
    // The tab's own subscription is the last one (the judge section, a child, subscribes first).
    const notify = (api.permission.onConfigChanged as unknown as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[0] as () => void;
    (api.permission.listScopedRules as unknown as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error("rules unreadable"));
    await act(async () => { notify(); });
    const rulesSection = document.querySelector('[data-settings-section="permissions-rules"]')!;
    await waitFor(() => expect(warn).toHaveBeenCalledWith(expect.stringContaining("load failed"), "rules", "Error", "rules unreadable"));
    await waitFor(() => expect(rulesSection.querySelector('[data-testid="permissions-stale-rules"]')).toBeTruthy());
    expect(screen.getByTestId("permissions-rule-pattern-input")).toBeTruthy();
    expect(document.querySelectorAll('[data-testid^="permissions-stale-"]')).toHaveLength(1);
    warn.mockRestore();
  });
});

describe("PermissionsTab — revoking a stored approval", () => {
  it("revokes a persistent decision at once, with nothing to confirm", async () => {
    // Removing a stored decision destroys nothing and grants nothing: the next matching call follows the current policy and may ask
    // again. A browser confirm here blocked the renderer thread to ask about an action that was already reversible by re-answering the prompt.
    const confirm = vi.spyOn(window, "confirm");
    try {
      const api = installApi([[]]);
      (api.userApproval.list as unknown as ReturnType<typeof vi.fn>).mockImplementation(async () => [
        {
          key: "bash:rm",
          decision: "allow" as const,
          approvedAt: "2026-01-01T00:00:00.000Z",
          scope: "persistent" as const,
          verdictAtApproval: "medium" as const,
          nlJustification: null,
          revokedAt: null,
          toolName: "bash",
        },
      ]);

      await act(async () => {
        render(<PermissionsTab />);
      });
      await waitFor(() => expect(screen.getByTestId("permissions-rules-table")).toBeTruthy());

      await act(async () => {
        fireEvent.click(screen.getByText(t("permissionsTab.revokeButton")));
      });

      expect(confirm).not.toHaveBeenCalled();
      expect(api.userApproval.revokeByKey).toHaveBeenCalledWith("bash:rm");
    } finally {
      confirm.mockRestore();
    }
  });
});

describe("PermissionsTab unified permission rules", () => {
  it("lists user/project rules and persistent/session exact approvals together and revokes each at its owner", async () => {
    const api = installApi([[]]);
    const userRule = { pattern: "Bash(git status *)", action: "allow", scope: "user" };
    const projectRule = { pattern: "Bash(git push *)", action: "deny", scope: "project", projectCwd: "/workspace/project" };
    const listRules = api.permission.listScopedRules as unknown as ReturnType<typeof vi.fn>;
    listRules.mockResolvedValue({ rules: [userRule, projectRule], errors: [] });
    (api.userApproval.list as unknown as ReturnType<typeof vi.fn>).mockResolvedValue([
      { key: "exact-persistent", decision: "allow", approvedAt: "2026-01-01T00:00:00.000Z", scope: "persistent", verdictAtApproval: "medium", nlJustification: null, revokedAt: null, toolName: "read_file", projectCwd: "/workspace/project" },
      { key: "exact-session", decision: "allow", approvedAt: "2026-01-01T00:00:00.000Z", scope: "session", verdictAtApproval: "medium", nlJustification: null, revokedAt: null, toolName: "bash", sessionId: "conversation-session" },
    ]);
    await act(async () => { render(<PermissionsTab />); });
    const table = await screen.findByTestId("permissions-rules-table");
    expect(table.querySelectorAll("tbody tr")).toHaveLength(4);
    expect(table).toHaveTextContent("Bash(git status *)");
    expect(table).toHaveTextContent("Bash(git push *)");
    expect(table).toHaveTextContent("conversation-session");
    expect(screen.queryByTestId("permissions-approvals-table")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: t("permissionsTab.revokeNamedRule", { pattern: projectRule.pattern }) }));
    await waitFor(() => expect(api.permission.removeScopedRule).toHaveBeenCalledWith(projectRule));
    const exactRow = Array.from(table.querySelectorAll('tr[data-rule-store="exact"]')).find((row) => row.textContent?.includes("conversation-session"));
    fireEvent.click(exactRow!.querySelector("button")!);
    await waitFor(() => expect(api.userApproval.revokeByKey).toHaveBeenCalledWith("exact-session"));
  });

  it.each(["en", "ko"] as const)("shows an inert wildcard reason and one-click removal in %s", async (locale) => {
    setLocale(locale);
    const api = installApi([[]]);
    const inert = { pattern: "Bash(npm run *)", action: "allow", scope: "user", invalidReason: "wildcard-not-allowlisted" };
    const healthy = { pattern: "Bash(git status *)", action: "allow", scope: "user" };
    const list = api.permission.listScopedRules as unknown as ReturnType<typeof vi.fn>;
    list.mockResolvedValueOnce({ rules: [inert, healthy], errors: [] }).mockResolvedValue({ rules: [healthy], errors: [] });
    await act(async () => { render(<PermissionsTab />); });
    const table = await screen.findByTestId("permissions-rules-table");
    const reasons = screen.getAllByTestId("permissions-rule-invalid");
    expect(reasons).toHaveLength(1);
    expect(reasons[0]).toHaveTextContent(locale === "en" ? "Not in force: this stored wildcard prefix is too broad. Remove it or save a narrower prefix or exact command." : "적용되지 않음: 저장된 와일드카드 접두사의 범위가 너무 넓습니다. 삭제하거나 더 구체적인 접두사 또는 정확한 명령으로 저장하세요.");
    expect(reasons[0].closest("tr")).toHaveTextContent(inert.pattern);
    fireEvent.click(screen.getByRole("button", { name: t("permissionsTab.revokeNamedRule", { pattern: inert.pattern }) }));
    await waitFor(() => expect(api.permission.removeScopedRule).toHaveBeenCalledWith(inert));
    await waitFor(() => expect(screen.queryByTestId("permissions-rule-invalid")).toBeNull());
    expect(table).toHaveTextContent(healthy.pattern);
  });

  it.each(["en", "ko"] as const)("says a saved exact or prefix shell rule runs matching commands outside the sandbox unasked in %s", async (locale) => {
    // Host-shell row of the permission decision tree (owner 2026-10-29): with the sandbox off or unavailable, a saved exact OR
    // prefix allow rule runs matching commands without asking; the approval card says the same.
    setLocale(locale);
    const api = installApi([[]]);
    const prefix = { pattern: "Bash(git status *)", action: "allow", scope: "user" };
    const list = api.permission.listScopedRules as unknown as ReturnType<typeof vi.fn>;
    list.mockResolvedValue({ rules: [prefix], errors: [] });
    await act(async () => { render(<PermissionsTab />); });
    const note = await screen.findByTestId("permissions-shell-outside-sandbox");
    expect(note.textContent).toBe(locale === "en"
      ? "Outside the sandbox, a saved exact or prefix allow rule lets matching commands run without asking."
      : "샌드박스 밖에서는 정확히 일치하거나 접두사가 일치하는 허용 규칙을 저장하면 일치하는 명령은 다시 묻지 않고 실행됩니다.");
    expect(note.textContent).toMatch(locale === "en" ? /exact or prefix allow rule/ : /정확히 일치하거나 접두사가 일치하는 허용 규칙/);
    expect(note.textContent).not.toMatch(/never|Only an exact|그렇게 하지 않습니다|정확히 일치하는 허용 규칙만/);
  });

  it.each(["en", "ko"] as const)("lists a retired host terminal rule with a delete action in %s", async (locale) => {
    setLocale(locale);
    const api = installApi([[]]);
    const retired = { pattern: 'HostTerminal(zsh "/workspace" printf ready)', action: "allow", scope: "user", invalidReason: "retired-host-terminal" };
    const list = api.permission.listScopedRules as unknown as ReturnType<typeof vi.fn>;
    list.mockResolvedValueOnce({ rules: [retired], errors: [] }).mockResolvedValue({ rules: [], errors: [] });
    await act(async () => { render(<PermissionsTab />); });
    const reason = await screen.findByTestId("permissions-rule-invalid");
    expect(reason).toHaveTextContent(locale === "en"
      ? "No longer used: host terminal actions use session choices. Delete this stored rule."
      : "더 이상 사용되지 않음: 호스트 터미널 동작은 세션 선택을 사용합니다. 저장된 이 규칙을 삭제하세요.");
    expect(reason.closest("tr")).toHaveTextContent(retired.pattern);
    fireEvent.click(screen.getByRole("button", { name: t("permissionsTab.revokeNamedRule", { pattern: retired.pattern }) }));
    await waitFor(() => expect(api.permission.removeScopedRule).toHaveBeenCalledWith(retired));
    await waitFor(() => expect(screen.queryByTestId("permissions-rule-invalid")).toBeNull());
  });

  it("refreshes the scoped list after adding or revoking a rule", async () => {
    const api = installApi([[]]);
    const rule = { pattern: "Bash(git status *)", action: "allow", scope: "user" };
    const list = api.permission.listScopedRules as unknown as ReturnType<typeof vi.fn>;
    list.mockResolvedValueOnce({ rules: [], errors: [] }).mockResolvedValueOnce({ rules: [rule], errors: [] }).mockResolvedValueOnce({ rules: [], errors: [] });
    await act(async () => { render(<PermissionsTab />); });
    await waitFor(() => expect(screen.getByTestId("permissions-rule-pattern-input")).toBeVisible());
    fireEvent.change(screen.getByTestId("permissions-rule-pattern-input"), { target: { value: rule.pattern } });
    fireEvent.click(screen.getByTestId("permissions-rule-add"));
    expect(api.permission.addRule).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId("permissions-rule-confirm"));
    await waitFor(() => expect(screen.getByTestId("permissions-rules-table")).toHaveTextContent(rule.pattern));
    fireEvent.click(screen.getByRole("button", { name: t("permissionsTab.revokeNamedRule", { pattern: rule.pattern }) }));
    await waitFor(() => expect(screen.queryByTestId("permissions-rules-table")).toBeNull());
    expect(api.permission.listRules).not.toHaveBeenCalled();
    expect(list).toHaveBeenCalledTimes(3);
  });

  it("keeps live session approvals visible and revocable when the persistent store is corrupt", async () => {
    const api = installApi([[]]);
    const session = { key: "live-session", decision: "allow", approvedAt: "2026-01-01T00:00:00.000Z", scope: "session", verdictAtApproval: "medium", nlJustification: null, revokedAt: null, toolName: "bash", sessionId: "live-conversation" };
    (api.userApproval.list as unknown as ReturnType<typeof vi.fn>).mockRejectedValue(new Error("unreadable store"));
    const sessionList = api.userApproval.listSession as unknown as ReturnType<typeof vi.fn>;
    sessionList.mockResolvedValueOnce([session]).mockResolvedValueOnce([]);
    await act(async () => { render(<PermissionsTab />); });
    const table = await screen.findByTestId("permissions-rules-table");
    expect(table).toHaveTextContent("live-conversation");
    expect(screen.getByTestId("permissions-rule-load-error")).toHaveTextContent("저장된 승인 파일(user-approvals.json)");
    fireEvent.click(table.querySelector('tr[data-rule-store="exact"] button')!);
    await waitFor(() => expect(api.userApproval.revokeByKey).toHaveBeenCalledWith(session.key));
    await waitFor(() => expect(screen.queryByTestId("permissions-rules-table")).toBeNull());
    expect(sessionList).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId("permissions-rule-load-error")).toBeVisible();
  });

  it("preserves the visible store error if session listing also fails", async () => {
    const api = installApi([[]]);
    (api.userApproval.list as unknown as ReturnType<typeof vi.fn>).mockRejectedValue(new Error("unreadable store"));
    (api.userApproval.listSession as unknown as ReturnType<typeof vi.fn>).mockRejectedValue(new Error("session unavailable"));
    await act(async () => { render(<PermissionsTab />); });
    await waitFor(() => expect(api.userApproval.listSession).toHaveBeenCalled());
    expect(screen.getByTestId("permissions-rule-load-error")).toHaveTextContent("저장된 승인 파일(user-approvals.json)");
  });

  it("shows scoped corruption and exact-store load failures visibly", async () => {
    const api = installApi([[]]);
    (api.permission.listScopedRules as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({ rules: [], errors: [{ filePath: "/ave-home/permissions/projects/project.json", errorCode: "rules-file-unavailable" }] });
    (api.userApproval.list as unknown as ReturnType<typeof vi.fn>).mockRejectedValue(new Error("unreadable store"));
    await act(async () => { render(<PermissionsTab />); });
    await waitFor(() => expect(screen.getByTestId("permissions-rule-load-error")).toBeVisible());
    expect(screen.getByTestId("permissions-rule-load-error")).toHaveTextContent("일부 권한 항목을 불러오지 못했습니다. 기존 파일은 덮어쓰지 않았습니다.");
    expect(screen.getByTestId("permissions-rule-load-error")).toHaveTextContent("/ave-home/permissions/projects/project.json");
    expect(screen.getByTestId("permissions-rule-load-error")).toHaveTextContent("저장된 승인 파일(user-approvals.json)");
  });
});


describe("owner-away approval auto-skip", () => {
  function settingsApi() {
    return window.aveApi as unknown as { getSettings: ReturnType<typeof vi.fn>; updateSettings: ReturnType<typeof vi.fn> };
  }

  it("shows unlimited by default and saves the chosen number of minutes", async () => {
    installApi([[]]);
    settingsApi().getSettings.mockResolvedValue({ permissions: { ownerAwayAutoSkipMinutes: 0 } });
    settingsApi().updateSettings.mockResolvedValue({ permissions: { ownerAwayAutoSkipMinutes: 7 } });
    await renderPermissionsTab();
    const input = screen.getByTestId("owner-away-auto-skip");
    expect(input).toHaveValue(0);
    fireEvent.change(input, { target: { value: "7" } });
    fireEvent.blur(input);
    await waitFor(() => expect(settingsApi().updateSettings).toHaveBeenCalledWith({ permissions: { ownerAwayAutoSkipMinutes: 7 } }));
    await waitFor(() => expect(screen.getByTestId("owner-away-auto-skip")).toHaveValue(7));
  });

  it("restores the saved value after an invalid edit or rejected save", async () => {
    installApi([[]]);
    settingsApi().getSettings.mockResolvedValue({ permissions: { ownerAwayAutoSkipMinutes: 4 } });
    settingsApi().updateSettings.mockResolvedValue({ ok: false, error: "invalid-owner-away-auto-skip" });
    await renderPermissionsTab();
    const input = screen.getByTestId("owner-away-auto-skip");
    fireEvent.change(input, { target: { value: "-1" } });
    fireEvent.blur(input);
    await waitFor(() => expect(screen.getByTestId("owner-away-auto-skip")).toHaveValue(4));
    expect(settingsApi().updateSettings).not.toHaveBeenCalled();
    fireEvent.change(screen.getByTestId("owner-away-auto-skip"), { target: { value: "9" } });
    fireEvent.blur(screen.getByTestId("owner-away-auto-skip"));
    await waitFor(() => expect(settingsApi().updateSettings).toHaveBeenCalled());
    await waitFor(() => expect(screen.getByTestId("owner-away-auto-skip")).toHaveValue(4));
  });

  it.each(["-1", "1.5", "10081", ""])("refuses invalid minutes %s with a range message", async (draft) => {
    installApi([[]]);
    settingsApi().getSettings.mockResolvedValue({ permissions: { ownerAwayAutoSkipMinutes: 4 } });
    await renderPermissionsTab();
    const input = screen.getByTestId("owner-away-auto-skip");
    expect(input.getAttribute("max")).toBe("10080");
    fireEvent.change(input, { target: { value: draft } });
    fireEvent.blur(input);
    await waitFor(() => expect(screen.getByTestId("owner-away-auto-skip")).toHaveValue(4));
    expect(screen.getByTestId("owner-away-error")).toHaveTextContent("0~10080분 범위의 정수를 입력하세요. 저장된 값으로 복원했습니다.");
    expect(settingsApi().updateSettings).not.toHaveBeenCalled();
  });

  it("accepts a seven-day wait and reflects the host response", async () => {
    installApi([[]]);
    settingsApi().getSettings.mockResolvedValue({ permissions: { ownerAwayAutoSkipMinutes: 0 } });
    settingsApi().updateSettings.mockResolvedValue({ permissions: { ownerAwayAutoSkipMinutes: 10080 } });
    await renderPermissionsTab();
    fireEvent.change(screen.getByTestId("owner-away-auto-skip"), { target: { value: "10080" } });
    fireEvent.blur(screen.getByTestId("owner-away-auto-skip"));
    await waitFor(() => expect(screen.getByTestId("owner-away-auto-skip")).toHaveValue(10080));
    expect(settingsApi().updateSettings).toHaveBeenCalledExactlyOnceWith({ permissions: { ownerAwayAutoSkipMinutes: 10080 } });
    expect(screen.queryByTestId("owner-away-error")).toBeNull();
  });

  it("normalizes an unchanged spelling without saving or reporting success", async () => {
    installApi([[]]);
    settingsApi().getSettings.mockResolvedValue({ permissions: { ownerAwayAutoSkipMinutes: 4 } });
    await renderPermissionsTab();
    const input = screen.getByTestId("owner-away-auto-skip");
    fireEvent.change(input, { target: { value: "0004" } });
    fireEvent.blur(input);
    await waitFor(() => expect((screen.getByTestId("owner-away-auto-skip") as HTMLInputElement).value).toBe("4"));
    expect(settingsApi().updateSettings).not.toHaveBeenCalled();
    expect(screen.queryByTestId("owner-away-error")).toBeNull();
  });

  it("renders the normalized number from the save response", async () => {
    installApi([[]]);
    settingsApi().getSettings.mockResolvedValue({ permissions: { ownerAwayAutoSkipMinutes: 4 } });
    settingsApi().updateSettings.mockResolvedValue({ permissions: { ownerAwayAutoSkipMinutes: 8 } });
    await renderPermissionsTab();
    fireEvent.change(screen.getByTestId("owner-away-auto-skip"), { target: { value: "7" } });
    fireEvent.blur(screen.getByTestId("owner-away-auto-skip"));
    await waitFor(() => expect(screen.getByTestId("owner-away-auto-skip")).toHaveValue(8));
    expect(settingsApi().updateSettings).toHaveBeenCalledExactlyOnceWith({ permissions: { ownerAwayAutoSkipMinutes: 7 } });
  });
});

describe("reviewer mode recovery", () => {
  function invalidReviewerResult() {
    return {
      ...reviewerResult("show", "disabled", "deny"),
      fault: {
        kind: "reviewer-mode-invalid" as const,
        filePath: "/ave-home/config/settings.json",
        detail: "private unsupported reviewer value",
      },
    };
  }

  it.each([
    ["en", "llm"], ["en", "disabled"], ["ko", "llm"], ["ko", "disabled"],
  ] as const)("repairs the saved mode with one %s action to %s", async (locale, recoveredMode) => {
    const previousLocale = getLocale();
    setLocale(locale);
    try {
      const api = installApi([[]]);
      api.permission.reviewerDispatch.mockImplementation(async (rawArgs: string) => {
        if (rawArgs === "show") return invalidReviewerResult();
        if (rawArgs === `mode ${recoveredMode}`) return reviewerResult("mode", recoveredMode, "deny");
        throw new Error(`unexpected reviewerDispatch: ${rawArgs}`);
      });
      const settings = window.aveApi as unknown as { getSettings: ReturnType<typeof vi.fn>; updateSettings: ReturnType<typeof vi.fn> };
      settings.getSettings.mockResolvedValue({ permissions: { ownerAwayAutoSkipMinutes: 9 } });

      await renderPermissionsTab();

      expect(screen.getByTestId("reviewer-mode-fault")).toHaveTextContent(locale === "en" ? "Choose a supported permission reviewer setting" : "지원되는 권한 리뷰어 설정을 선택하세요");
      expect(screen.getByTestId("reviewer-mode-fault")).toHaveTextContent(locale === "en" ? "The saved reviewer mode is no longer supported. Automatic review is unavailable until you choose a setting. Your other settings are unchanged." : "저장된 리뷰어 모드는 더 이상 지원되지 않습니다. 설정을 선택하기 전까지 자동 검토를 사용할 수 없습니다. 다른 설정은 유지됩니다.");
      expect(screen.getByTestId("reviewer-mode-repair-llm")).toHaveTextContent(locale === "ko" ? "자동 리뷰 사용" : "Use automatic review");
      expect(screen.getByTestId("reviewer-mode-repair-disabled")).toHaveTextContent(locale === "ko" ? "리뷰 끄기: auto 모드에서도 카드로 확인" : "Turn off review: auto asks with a card");
      const judgeMode = screen.getByLabelText(t("permissionJudge.mode"));
      expect(judgeMode).toBeDisabled();
      expect(judgeMode).toHaveValue("");
      expect(judgeMode).toHaveDisplayValue(locale === "ko" ? "선택 필요" : "Choose a mode");
      expect(judgeMode).toHaveAttribute("aria-describedby", "reviewer-mode-fault");
      expect(document.querySelector('[data-testid^="permissions-load-error"]')).toBeNull();
      expect(screen.getByTestId("owner-away-auto-skip")).toHaveValue(9);
      expect(document.body.textContent).not.toContain("private unsupported reviewer value");
      expect(api.permission.reviewerDispatch.mock.calls.map(([verb]) => verb)).toEqual(["show"]);

      await act(async () => { fireEvent.click(screen.getByTestId(`reviewer-mode-repair-${recoveredMode}`)); });

      expect(api.permission.reviewerDispatch.mock.calls.map(([verb]) => verb)).toEqual(["show", `mode ${recoveredMode}`]);
      expect(screen.queryByTestId("reviewer-mode-fault")).toBeNull();
      expect(screen.getByLabelText(t("permissionJudge.mode"))).toBeEnabled();
      expect(screen.getByLabelText(t("permissionJudge.mode"))).toHaveValue("off");
      expect(screen.getByTestId("owner-away-auto-skip")).toHaveValue(9);
      expect(api.permission.setMode).not.toHaveBeenCalled();
      expect(settings.updateSettings).not.toHaveBeenCalled();
      expect(screen.queryByRole("dialog")).toBeNull();
    } finally {
      setLocale(previousLocale);
    }
  });

  it("saves an unrelated reviewer model without replacing an invalid reviewer mode or evaluator chain", async () => {
    const api = installApi([[]]);
    api.permission.reviewerDispatch.mockResolvedValue(invalidReviewerResult());
    const judgeGet = mockJudgeGet({
      modelOptions: [{ vendor: "claude", model: "available-reviewer" }],
    });
    const judgeSet = vi.fn(async (patch: { model: unknown }) => ({
      ...(await judgeGet()), settings: { ...(await judgeGet()).settings, model: patch.model },
    }));
    Object.assign(api.permission, { judgeGet, judgeSet });
    await renderPermissionsTab();

    const judgeMode = screen.getByLabelText(t("permissionJudge.mode"));
    expect(judgeMode).toBeDisabled();
    expect(judgeMode).toHaveValue("");
    const picker = await screen.findByTestId("permission-reviewer-model");
    fireEvent.keyDown(picker, { key: "ArrowDown" });
    const option = await waitFor(() => {
      const found = [...document.querySelectorAll<HTMLElement>("[role='option']")]
        .find((row) => row.textContent?.includes("available-reviewer"));
      if (!found) throw new Error("chooser not open yet");
      return found;
    });
    option.focus();
    fireEvent.keyDown(option, { key: "Enter" });
    await waitFor(() => expect(judgeSet).toHaveBeenCalledExactlyOnceWith({ model: { vendor: "claude", model: "available-reviewer" } }));
    expect(api.permission.reviewerDispatch.mock.calls.map(([verb]) => verb)).toEqual(["show"]);
    expect(screen.getByTestId("reviewer-mode-fault")).toBeVisible();
    expect(screen.getByLabelText(t("permissionJudge.mode"))).toBeDisabled();
    expect(screen.getByLabelText(t("permissionJudge.mode"))).toHaveValue("");
  });

  it("refreshes the saved repair choice while keeping a reconnect error visible", async () => {
    const api = installApi([[]]);
    let repaired = false;
    api.permission.reviewerDispatch.mockImplementation(async (rawArgs: string) => {
      if (rawArgs === "show") return repaired ? reviewerResult("show", "llm", "deny") : invalidReviewerResult();
      if (rawArgs === "mode llm") {
        repaired = true;
        return { ok: false, error: "reviewer-rewire-failed: private reviewer transport failure" };
      }
      throw new Error(`unexpected reviewerDispatch: ${rawArgs}`);
    });
    await renderPermissionsTab();

    await act(async () => { fireEvent.click(screen.getByTestId("reviewer-mode-repair-llm")); });

    expect(screen.queryByTestId("reviewer-mode-fault")).toBeNull();
    expect(screen.getByText("리뷰어 선택은 저장했지만 리뷰어를 다시 연결하지 못했습니다. 자동 검토는 계속 사용할 수 없습니다.", { exact: false })).toBeVisible();
    expect(api.permission.reviewerDispatch.mock.calls.map(([verb]) => verb)).toEqual(["show", "mode llm", "show"]);
    expect(document.body.textContent).not.toContain("private reviewer transport failure");
    expect(document.querySelector('[data-testid^="permissions-load-error"]')).toBeNull();
    expect(api.permission.setMode).not.toHaveBeenCalled();
  });
});


describe("PermissionsTab rule editor safeguards", () => {
  it.each(["*", "mcp_*", "custom_?"])("requires confirmation before adding wildcard allow %s", async (pattern) => {
    const api = installApi([[]]);
    await renderPermissionsTab();
    fireEvent.change(screen.getByTestId("permissions-rule-pattern-input"), { target: { value: pattern } });
    await act(async () => { fireEvent.click(screen.getByTestId("permissions-rule-add")); });
    expect(api.permission.addRule).not.toHaveBeenCalled();
    expect(screen.getByTestId("permissions-rule-warning").textContent).toContain(pattern === "*" ? "이 규칙은 셸 명령, 파일 변경, 네트워크 요청을 포함한 모든 도구를 일반 승인 없이 허용합니다. 거부 규칙과 매번 새 승인이 필요한 작업은 계속 적용됩니다. 이 광범위한 허용 규칙을 추가할까요?" : "이 허용 규칙은 여러 도구나 작업에 적용되며 앞으로 추가되는 도구에도 적용될 수 있습니다. 일치하는 작업이 일반 승인 없이 실행될 수 있습니다. 이 광범위한 허용 규칙을 추가할까요?");
    await act(async () => { fireEvent.click(screen.getByTestId("permissions-rule-confirm")); });
    expect(api.permission.addRule).toHaveBeenCalledWith(pattern, "allow");
    expect(screen.queryByTestId("permissions-rule-warning")).toBeNull();
  });

  it("invalidates wildcard confirmation when the draft changes", async () => {
    const api = installApi([[]]);
    await renderPermissionsTab();
    const input = screen.getByTestId("permissions-rule-pattern-input");
    fireEvent.change(input, { target: { value: "mcp_*" } });
    await act(async () => { fireEvent.click(screen.getByTestId("permissions-rule-add")); });
    fireEvent.change(input, { target: { value: "*" } });
    expect(screen.queryByTestId("permissions-rule-warning")).toBeNull();
    await act(async () => { fireEvent.keyDown(input, { key: "Enter" }); });
    expect(api.permission.addRule).not.toHaveBeenCalled();
    expect(screen.getByTestId("permissions-rule-warning").textContent).toContain("이 규칙은 셸 명령, 파일 변경, 네트워크 요청을 포함한 모든 도구를 일반 승인 없이 허용합니다. 거부 규칙과 매번 새 승인이 필요한 작업은 계속 적용됩니다. 이 광범위한 허용 규칙을 추가할까요?");
  });

  it("shows invalid patterns beside the input and preserves the draft", async () => {
    const api = installApi([[]]);
    await renderPermissionsTab();
    const input = screen.getByTestId("permissions-rule-pattern-input");
    fireEvent.change(input, { target: { value: "bad name!" } });
    await act(async () => { fireEvent.click(screen.getByTestId("permissions-rule-add")); });
    expect(api.permission.addRule).not.toHaveBeenCalled();
    expect(screen.getByTestId("permissions-rule-input-error").textContent).toBe("영문, 숫자, _, :, ., -, *, ?로 도구 이름이나 패턴을 입력하거나 올바른 명령 규칙을 입력하세요.");
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect((input as HTMLInputElement).value).toBe("bad name!");
  });

  it("marks broad persisted rules and explains duplicates before saving", async () => {
    const api = installApi([[]]);
    api.permission.listScopedRules.mockResolvedValue({ rules: [{ pattern: "mcp_*", action: "allow", scope: "user" }], errors: [] } as never);
    await renderPermissionsTab();
    expect(screen.getByTestId("permissions-rule-broad").textContent).toBe("광범위");
    fireEvent.change(screen.getByTestId("permissions-rule-pattern-input"), { target: { value: "mcp_*" } });
    await act(async () => { fireEvent.click(screen.getByTestId("permissions-rule-add")); });
    expect(api.permission.addRule).not.toHaveBeenCalled();
    expect(screen.getByTestId("permissions-rule-input-error").textContent).toBe("이미 있는 규칙입니다. 패턴이나 동작을 변경하세요.");
  });

  it("offers Ask and saves it without an allow warning", async () => {
    const api = installApi([[]]);
    await renderPermissionsTab();
    fireEvent.change(screen.getByTestId("permissions-rule-pattern-input"), { target: { value: "mcp_*" } });
    fireEvent.click(screen.getByTestId("permissions-rule-action"));
    fireEvent.click(screen.getByRole("option", { name: t("permissionsTab.actionAsk") }));
    await act(async () => { fireEvent.click(screen.getByTestId("permissions-rule-add")); });
    expect(api.permission.addRule).toHaveBeenCalledWith("mcp_*", "ask");
    expect(screen.queryByTestId("permissions-rule-warning")).toBeNull();
  });

  it("keeps a rejected command rule visible with an inline reason", async () => {
    const api = installApi([[]]);
    api.permission.addRule.mockResolvedValueOnce({ ok: false, error: "invalid-rule" } as never);
    await renderPermissionsTab();
    const input = screen.getByTestId("permissions-rule-pattern-input");
    fireEvent.change(input, { target: { value: "Bash(" } });
    await act(async () => { fireEvent.click(screen.getByTestId("permissions-rule-add")); });
    expect(screen.getByTestId("permissions-rule-input-error").textContent).toBe("영문, 숫자, _, :, ., -, *, ?로 도구 이름이나 패턴을 입력하거나 올바른 명령 규칙을 입력하세요.");
    expect((input as HTMLInputElement).value).toBe("Bash(");
  });
});


describe("permission settings modified/reset adapters", () => {
  async function renderEditor() {
    const api = window.aveApi;
    const rendered = render(<SettingsEditorProvider api={api} modifiedOnly><PermissionsTab /></SettingsEditorProvider>);
    await screen.findByTestId("permissions-rule-pattern-input");
    return rendered;
  }

  it("resets the execution mode to the canonical default through its permission channel", async () => {
    const ave = installApi([[]]);
    ave.permission.getMode.mockResolvedValue({ mode: "allow" });
    const { container } = await renderEditor();
    const row = await waitFor(() => {
      const found = container.querySelector<HTMLElement>('[data-setting-registered="true"][data-setting-id="permissions.executionMode"]');
      expect(found).toBeTruthy(); return requiredFixture(found);
    });
    expect(row.dataset.settingModified).toBe("true");
    fireEvent.click(requiredFixture(row.querySelector('button')));
    await waitFor(() => expect(ave.permission.setMode).toHaveBeenCalledExactlyOnceWith("strict"));
    await waitFor(() => expect(container.querySelector('[data-setting-registered="true"][data-setting-id="permissions.executionMode"]')).toBeNull());
    expect(window.aveApi.updateSettings).not.toHaveBeenCalled();
    expect(screen.getByTestId(execModeTestId("strict")).className).toContain("border-primary");
  });

  it("removes only the selected user rule when its modified row is reset", async () => {
    const ave = installApi([[]]);
    const rule = { pattern: "custom_tool", action: "allow" as const, scope: "user" as const };
    let remaining = [rule];
    ave.permission.listScopedRules.mockImplementation(async () => ({ rules: remaining, errors: [] }) as never);
    ave.permission.removeScopedRule.mockImplementation(async () => { remaining = []; return { ok: true }; });
    const { container } = await renderEditor();
    const row = await waitFor(() => {
      const found = container.querySelector<HTMLElement>('[data-setting-registered="true"][data-setting-id^="permissions.rules."]');
      expect(found).toHaveTextContent(rule.pattern); return requiredFixture(found);
    });
    fireEvent.click(requiredFixture(row.querySelector('button')));
    await waitFor(() => expect(ave.permission.removeScopedRule).toHaveBeenCalledExactlyOnceWith(rule));
    await waitFor(() => expect(container.querySelector('[data-setting-registered="true"][data-setting-id^="permissions.rules."]')).toBeNull());
    expect(window.aveApi.updateSettings).not.toHaveBeenCalled();
  });

  it("keeps a refused rule reset marked modified and reports the failed action", async () => {
    const ave = installApi([[]]);
    ave.permission.listScopedRules.mockResolvedValue({ rules: [{ pattern: "custom_tool", action: "allow", scope: "user" }], errors: [] } as never);
    ave.permission.removeScopedRule.mockResolvedValue({ ok: false, error: "remove-failed" } as never);
    const { container } = await renderEditor();
    const row = await waitFor(() => {
      const found = container.querySelector<HTMLElement>('[data-setting-registered="true"][data-setting-id^="permissions.rules."]');
      expect(found).toBeTruthy(); return requiredFixture(found);
    });
    fireEvent.click(requiredFixture(row.querySelector('button')));
    await waitFor(() => expect(row.closest('[data-settings-actions]')).toHaveTextContent("설정 작업을 완료하지 못했습니다. 저장된 설정은 변경되지 않았습니다."));
    expect(row.dataset.settingModified).toBe("true");
    expect(window.aveApi.updateSettings).not.toHaveBeenCalled();
  });

  it("shows an administrator policy as modified with a disabled reset and its reason", async () => {
    const ave = installApi([[]]);
    ave.policy.get.mockResolvedValue(policyGetPayload({ requireExplicitApproval: false, managed: false, source: "admin" }));
    const { container } = await renderEditor();
    const row = await waitFor(() => {
      const found = container.querySelector<HTMLElement>('[data-setting-registered="true"][data-setting-id="policy.requireExplicitApproval"]');
      expect(found).toBeTruthy(); return requiredFixture(found);
    });
    expect(row.querySelector('button')).toBeDisabled();
    expect(row).toHaveTextContent(t("permissionsTab.adminManagedTitle"));
    expect(ave.policy.set).not.toHaveBeenCalled();
    expect(window.aveApi.updateSettings).not.toHaveBeenCalled();
  });

  it("resets a user directory addition through the owning directory command", async () => {
    const ave = installApi([[]]);
    ave.permission.dirDispatch.mockImplementation(async (...[command]: unknown[]) => command === "list"
      ? { ok: true, verb: "list", defaults: ["/workspace/default"], userAdditions: ["/workspace/extra"], effective: ["/workspace/default", "/workspace/extra"] } as never
      : { ok: true, verb: "deny", persisted: [] } as never);
    const { container } = await renderEditor();
    const row = await waitFor(() => {
      const found = container.querySelector<HTMLElement>('[data-setting-registered="true"][data-setting-id^="permissions.directories."]');
      expect(found).toHaveTextContent("/workspace/extra"); return requiredFixture(found);
    });
    fireEvent.click(requiredFixture(row.querySelector('button')));
    await waitFor(() => expect(ave.permission.dirDispatch).toHaveBeenCalledWith("deny /workspace/extra"));
    await waitFor(() => expect(container.querySelector('[data-setting-registered="true"][data-setting-id^="permissions.directories."]')).toBeNull());
    expect(window.aveApi.updateSettings).not.toHaveBeenCalled();
  });
});
