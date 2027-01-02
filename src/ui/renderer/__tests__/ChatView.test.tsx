/** Render through App because ChatView requires its chat context. */
import "../../../../test/renderer/setup.js";
import { describe, it, expect, vi, afterEach } from "vitest";
import { act, cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { renderApp } from "../../../../test/renderer/render-app.js";
import { deferred, focusTile, splitIntoNTiles, submitChatMessage, toggleTileMaximized } from "../../../../test/renderer/helpers.js";
import { MOCK_DEFAULT_SESSION_ID, MOCK_DEFAULT_SETTINGS } from "../../../../test/renderer/mock-ave-api.js";
import { fakeLlmSettings } from "../../../shared/__tests__/fake-llm-settings.js";
import { legacyChatSink } from "../../../__tests__/support/legacy-chat-sink.js";
import { TEST_IDS, testIdSelector } from "../../../shared/test-ids.js";
import { SUGGESTIONS_SESSION_ID } from "../../../shared/suggestions-session.js";
import { t } from "../../../i18n/runtime.js";
import { formatFileMentionReference } from "../../../shared/file-mention-reference.js";
import { bindTranscriptSelection, TranscriptSelection } from "../state/transcript-selection.js";
import * as transcriptWindow from "../hooks/use-transcript-window.js";

function installDeterministicScrollMetrics(initialScrollHeight = 2400, clientHeight = 600) {
  const descriptors = {
    scrollHeight: Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollHeight"),
    clientHeight: Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientHeight"),
    scrollTop: Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollTop"),
  };
  let assignedScrollTop = 0;
  let scrollHeight = initialScrollHeight;
  Object.defineProperty(HTMLElement.prototype, "scrollHeight", {
    configurable: true,
    get: () => scrollHeight,
  });
  Object.defineProperty(HTMLElement.prototype, "clientHeight", {
    configurable: true,
    get: () => clientHeight,
  });
  Object.defineProperty(HTMLElement.prototype, "scrollTop", {
    configurable: true,
    get: () => assignedScrollTop,
    set: (value: number) => {
      assignedScrollTop = value;
    },
  });
  return {
    get assignedScrollTop() {
      return assignedScrollTop;
    },
    setAssignedScrollTop(value: number) {
      assignedScrollTop = value;
    },
    /** Simulates the transcript growing (a newly appended entry) without moving scrollTop. */
    setScrollHeight(value: number) {
      scrollHeight = value;
    },
    restore() {
      for (const [key, descriptor] of Object.entries(descriptors)) {
        if (descriptor) {
          Object.defineProperty(HTMLElement.prototype, key, descriptor);
        } else {
          delete (HTMLElement.prototype as unknown as Record<string, unknown>)[key];
        }
      }
    },
  };
}

describe("ChatView", () => {
  it("keeps the mounted transcript idle during draft edits", async () => {
    const sessionId = "sess-typing";
    // Flush initial session and schedule hydration before measuring the first keystroke.
    const { container } = await act(async () => renderApp({
      hasApiKey: true,
      history: {
        sessionId,
        messages: [
          { index: 0, role: "user", content: "First question" },
          { index: 1, role: "assistant", content: "First reply" },
        ],
      },
      mainActiveState: { mainActiveSessionId: sessionId, mainActiveMode: "resume", updatedAt: "2026-05-16T00:00:00.000Z" },
    }));
    await waitFor(() => expect(container.textContent).toContain("First reply"));
    const textarea = container.querySelector("textarea");
    if (!textarea) throw new Error("Missing composer");
    const pass = vi.spyOn(transcriptWindow, "useTranscriptWindow");
    try {
      for (const value of ["m", "mo", "more", ""]) {
        fireEvent.change(textarea, { target: { value } });
        expect(textarea.value).toBe(value);
      }
      expect(pass).not.toHaveBeenCalled();
    } finally {
      pass.mockRestore();
    }
  });

  it("mounts without crashing", async () => {
    const { container } = await renderApp();
    expect(container).toBeTruthy();
  });

  it("shows API key prompt when hasApiKey is false", async () => {
    const { container, api } = await renderApp({ hasApiKey: false });

    // The prompt is a chip in the composer's reserved strip — it must NOT live in the scrolling transcript, where its height
    // decentered the composer.
    await waitFor(() => {
      expect(container.textContent).toContain("API 키 설정 필요");
    });
    const chip = container.querySelector('[data-testid="composer-api-key-chip"]') as HTMLElement | null;
    expect(chip).not.toBeNull();
    expect(chip?.closest(".ave-chat-scroll")).toBeNull();

    // Both of the retired card's destinations survive, one click deeper.
    fireEvent.click(chip!);
    const marketplaceButton = await waitFor(() => {
      const button = document.querySelector<HTMLElement>('[data-testid="composer-api-key-chip:marketplace"]');
      expect(button).not.toBeNull();
      return button!;
    });
    expect(document.querySelector('[data-testid="composer-api-key-chip:settings"]')).not.toBeNull();
    expect(marketplaceButton.textContent).toContain("마켓플레이스 열기");

    fireEvent.click(marketplaceButton);
    await waitFor(() => {
      expect(container.querySelector('[data-testid="git-marketplace"]')).not.toBeNull();
    });
  });

  it("renders empty-state message when no entries", async () => {
    const { container } = await renderApp({ hasApiKey: true });
    await waitFor(() => {
      expect(container.textContent).toContain("Ave 에이전트가 준비되었습니다");
    });
  });

  it("does not show the preview rail trigger when there are no artifacts", async () => {
    const { container } = await renderApp({ hasApiKey: true });
    await waitFor(() => {
      expect(container.textContent).toContain("Ave 에이전트가 준비되었습니다");
    });
    expect(container.querySelector('[data-testid="chat-preview-rail"]')).toBeNull();
  });

  it("keeps the message queue test hook closed when AVE_E2E is set without dev mode", async () => {
    delete (window as unknown as { __ave_message_queue_store__?: unknown }).__ave_message_queue_store__;
    await renderApp({ hasApiKey: true, aveEnv: { isDev: false, isE2E: true } });

    expect((window as unknown as { __ave_message_queue_store__?: unknown }).__ave_message_queue_store__).toBeUndefined();
  });

  it("exposes the message queue test hook only for dev e2e runtime", async () => {
    delete (window as unknown as { __ave_message_queue_store__?: unknown }).__ave_message_queue_store__;
    await renderApp({ hasApiKey: true, aveEnv: { isDev: true, isE2E: true } });

    await waitFor(() => {
      expect((window as unknown as { __ave_message_queue_store__?: unknown }).__ave_message_queue_store__).toBeDefined();
    });
  });

  it("uses the stable scoped chat scroll surface", async () => {
    const { container } = await renderApp({ hasApiKey: true });
    await waitFor(() => {
      const scrollRoot = container.querySelector(".ave-chat-scroll");
      expect(scrollRoot).not.toBeNull();
      expect(scrollRoot?.querySelector("[data-radix-scroll-area-viewport]")).not.toBeNull();
    });
  });

  it("restores chat scroll position after navigating away and back", async () => {
    const scrollMetrics = installDeterministicScrollMetrics();
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      cb(0);
      return 1;
    });
    vi.stubGlobal("cancelAnimationFrame", vi.fn());

    try {
      const { container } = await renderApp({
        currentSession: "sess-scroll-restore",
        mainActiveState: {
          mainActiveSessionId: "sess-scroll-restore",
          mainActiveMode: "resume",
          updatedAt: new Date().toISOString(),
        },
        history: {
          sessionId: "sess-scroll-restore",
          messages: [
            { index: 0, role: "user", content: "스크롤 복원 질문" },
            { index: 1, role: "assistant", content: "스크롤 복원 답변" },
          ],
        },
      });

      const viewport = await waitFor(() => {
        expect(container.textContent).toContain("스크롤 복원 답변");
        const el = container.querySelector(".ave-chat-scroll [data-radix-scroll-area-viewport]");
        expect(el).not.toBeNull();
        return el as HTMLElement;
      });

      await waitFor(() => expect(scrollMetrics.assignedScrollTop).toBe(2400));

      scrollMetrics.setAssignedScrollTop(720);
      await act(async () => {
        fireEvent.scroll(viewport);
      });

      await act(async () => {
        fireEvent.click(container.querySelector('[data-testid="sidebar-settings"]')!);
      });
      await waitFor(() =>
        expect(container.querySelector("[data-settings-layout]")).toBeTruthy(),
      );

      await act(async () => {
        fireEvent.click(container.querySelector(testIdSelector(TEST_IDS.viewPathBack))!);
      });

      await waitFor(() => {
        expect(container.querySelector(".ave-chat-scroll [data-radix-scroll-area-viewport]")).not.toBeNull();
        expect(scrollMetrics.assignedScrollTop).toBe(720);
      });
    } finally {
      scrollMetrics.restore();
    }
  });

  it("delivers and consumes suggestions only in the owning tile", async () => {
    const { container, api, emitChatStream } = await renderApp();
    const [primary, secondary] = await splitIntoNTiles(container, 2);
    if (!primary || !secondary) throw new Error("Expected two chat tiles");
    const compose = (tile: typeof primary) =>
      within(tile.element).getByTestId<HTMLTextAreaElement>(TEST_IDS.composerTextarea);
    const ghost = (tile: typeof primary) =>
      within(tile.element).queryByTestId("suggested-replies-ghost");
    const sink = (tile: typeof primary, streamId: number) =>
      legacyChatSink((_channel, frame) => emitChatStream(frame, tile.chatGroupId), { streamId });
    const first = sink(primary, 1);
    const second = sink(secondary, 2);
    await waitFor(() => expect(compose(primary)).toBeEnabled());

    act(() => {
      first({ kind: "turn.completed" });
      second({ kind: "turn.completed" });
      first({ kind: "suggestions.updated", reply: "Primary follow-up" });
    });
    expect(ghost(primary)).toHaveTextContent("Primary follow-up");
    expect(ghost(secondary)).toBeNull();
    fireEvent.keyDown(compose(secondary), { key: "Tab" });
    expect(compose(secondary)).toHaveValue("");
    fireEvent.keyDown(compose(primary), { key: "Tab" });
    expect(compose(primary)).toHaveValue("Primary follow-up");

    act(() => second({ kind: "suggestions.updated", reply: "Secondary follow-up" }));
    expect(ghost(secondary)).toHaveTextContent("Secondary follow-up");
    await act(async () => {
      fireEvent.change(compose(primary), { target: { value: "" } });
    });
    const next = sink(primary, 3);
    act(() => {
      next({ kind: "turn.completed" });
      next({ kind: "suggestions.updated", reply: "Another primary follow-up" });
    });
    expect(ghost(primary)).toHaveTextContent("Another primary follow-up");
    await focusTile(primary);
    await submitChatMessage(primary.element, "Next primary question");
    expect(api.chatSend).toHaveBeenCalledOnce();
    expect(compose(primary)).toHaveValue("");
    expect(ghost(secondary)).toHaveTextContent("Secondary follow-up");
    act(() => next({ kind: "suggestions.updated", reply: "Delayed primary follow-up" }));
    expect(ghost(primary)).toBeNull();
    fireEvent.keyDown(compose(secondary), { key: "Tab" });
    expect(compose(secondary)).toHaveValue("Secondary follow-up");
  });

  it("hides the empty-state hint while suggested replies are visible", async () => {
    const { container, emitChatStream } = await renderApp({ hasApiKey: true });
    await waitFor(() => {
      expect(container.textContent).toContain("Ave 에이전트가 준비되었습니다");
    });

    await act(async () => {
      emitChatStream({ type: "done", streamId: 1 });
      emitChatStream({
        type: "suggested_replies",
        streamId: 1,
        reply: "다음 작업 진행",
      });
    });

    await waitFor(() => {
      expect(container.querySelector('[data-testid="suggested-replies-ghost"]')).not.toBeNull();
      expect(container.textContent).not.toContain("Ave 에이전트가 준비되었습니다");
      const textarea = container.querySelector(testIdSelector(TEST_IDS.composerTextarea)) as HTMLTextAreaElement | null;
      expect(textarea?.getAttribute("placeholder")).toBe("");
    });
  });

  it("keeps tasks first in the action row and the context ring beside the turn control", async () => {
    const { container, emitSessionTasksChanged } = await renderApp({
      hasApiKey: true,
      history: {
        sessionId: "sess-tasks-dock",
        messages: [
          { index: 0, role: "user", content: "할 일 만들어 줘" },
          { index: 1, role: "assistant", content: "만들었습니다" },
        ],
      },
      mainActiveState: {
        mainActiveSessionId: "sess-tasks-dock",
        mainActiveMode: "resume",
        updatedAt: "2026-05-16T00:00:00.000Z",
      },
    });
    await waitFor(() => {
      expect(container.querySelector('[data-testid="composer-frame"]')).not.toBeNull();
    });
    act(() => {
      emitSessionTasksChanged({
        sessionId: "sess-tasks-dock",
        items: [
          { id: "t1", content: "첫 번째", status: "in_progress" },
          { id: "t2", content: "두 번째", status: "pending" },
        ],
      });
    });
    await waitFor(() => {
      const chip = container.querySelector('[data-testid="session-tasks-panel"]');
      const frame = container.querySelector('[data-testid="composer-frame"]');
      const queueDock = container.querySelector('[data-testid="composer-queue-dock"]');
      const statusRow = container.querySelector('[data-testid="iab-status-row"]');
      const ring = container.querySelector('[data-testid="iab-status-ring"]');
      expect(chip).not.toBeNull();
      expect(queueDock?.contains(chip)).toBe(false);
      expect(frame?.contains(chip)).toBe(true);
      expect(statusRow?.contains(chip)).toBe(true);
      expect(statusRow?.firstElementChild).toBe(chip);
      expect(ring).not.toBeNull();
      expect(frame?.contains(ring)).toBe(true);
      expect(within(container).getByTestId("iab-trailing").firstElementChild).toBe(ring);
    });
  });

  it("aligns the queue dock with the composer gutter", async () => {
    const { container } = await renderApp({ hasApiKey: true });
    await waitFor(() => {
      const dock = container.querySelector('[data-testid="composer-queue-dock"]');
      expect(dock).not.toBeNull();
      expect(dock).toHaveClass("w-full");
      expect(dock?.className).toContain("px-3");
    });
  });

  it("keeps the empty composer dock in the reading column", async () => {
    const { container } = await renderApp({ hasApiKey: true });

    await waitFor(() => {
      expect(container.textContent).toContain("Ave 에이전트가 준비되었습니다");
      const dock = container.querySelector('[data-testid="composer-queue-dock"]');
      expect(dock).not.toBeNull();
      expect(dock).toHaveClass("mx-auto");
      expect(dock).toHaveClass("max-w-(--reading-column-max)");
    });
  });

  it("keeps the empty composer bottom-docked with project selector when an API key is required", async () => {
    const { container } = await renderApp({ hasApiKey: false });

    await waitFor(() => {
      // The no-key affordance is a zero-height chip in the composer's reserved strip, NOT a transcript card.
      expect(container.textContent).toContain("API 키 설정 필요");
      expect(container.querySelector('[data-testid="composer-api-key-chip"]')).not.toBeNull();
      const composerDock = container.querySelector("[data-composer-placement]");
      expect(composerDock).not.toBeNull();
      // One placement: an empty conversation does not lift the composer.
      expect(composerDock).toHaveAttribute("data-composer-placement", "bottom");
      expect(composerDock?.className ?? "").not.toMatch(/\bmb-\[clamp/);
      expect(container.querySelector('[data-testid="composer-project-selector-slot"]')).not.toBeNull();
      // Suggested tasks need a usable composer; with no key they stay hidden.
      expect(container.querySelector('[data-testid="suggested-tasks"]')).toBeNull();
      expect(container.querySelector(testIdSelector(TEST_IDS.composerTextarea))).not.toBeNull();
      const sendButton = container.querySelector('[data-testid="composer-send-button"]') as HTMLButtonElement | null;
      expect(sendButton?.disabled).toBe(true);
    });
  });

  it("shows suggested tasks on an empty conversation and fills the composer on click", async () => {
    const { container } = await renderApp({ hasApiKey: true });
    const card = await waitFor(() => {
      const el = container.querySelector<HTMLElement>('[data-testid="suggested-task"][data-task-id="files-explain-project"]');
      expect(el).not.toBeNull();
      return el!;
    });
    const dock = container.querySelector("[data-composer-placement]");
    expect(dock).toHaveAttribute("data-composer-placement", "bottom");
    fireEvent.click(card);
    const textarea = container.querySelector(testIdSelector(TEST_IDS.composerTextarea)) as HTMLTextAreaElement;
    await waitFor(() => {
      expect(textarea.value).toBe(t("suggestedTasks.filesExplainProjectPrompt"));
    });
    // Filling is not sending: the conversation is still empty.
    expect(container.querySelector('[data-testid="suggested-tasks"]')).not.toBeNull();
  });

  it("restores the empty-conversation affordances when a new chat follows a turn that suggested replies", async () => {
    const { container, api, emitChatStream } = await renderApp({ hasApiKey: true });
    const dock = () => container.querySelector("[data-composer-placement]");

    await waitFor(() => {
      expect(dock()).toHaveAttribute("data-composer-placement", "bottom");
      expect(container.querySelector('[data-testid="composer-project-selector-slot"]')).not.toBeNull();
      expect(container.querySelector('[data-testid="suggested-tasks"]')).not.toBeNull();
    });

    // Turn end. A suggestion ghost takes over the empty conversation: the new-chat affordances step aside while it is on
    // screen.
    await act(async () => {
      emitChatStream({ type: "done", streamId: 1 });
      emitChatStream({ type: "suggested_replies", streamId: 1, reply: "다음 작업 진행" });
    });
    await waitFor(() => {
      expect(container.querySelector('[data-testid="composer-project-selector-slot"]')).toBeNull();
      expect(container.querySelector('[data-testid="suggested-tasks"]')).toBeNull();
    });
    expect(dock()).toHaveAttribute("data-composer-placement", "bottom");

    // A new conversation restores the empty composer affordances.
    const newChat = container.querySelector('[data-testid="sidebar-new-chat"]') as HTMLElement | null;
    expect(newChat).not.toBeNull();
    api.chatGetHistory.mockResolvedValue({ sessionId: "fresh-after-suggested-replies", messages: [] });
    await act(async () => {
      fireEvent.click(newChat!);
    });

    await waitFor(() => {
      expect(dock()).toHaveAttribute("data-composer-placement", "bottom");
      expect(container.querySelector('[data-testid="composer-project-selector-slot"]')).not.toBeNull();
      expect(container.querySelector('[data-testid="suggested-tasks"]')).not.toBeNull();
      expect(container.querySelector('[data-testid="suggested-replies-ghost"]')).toBeNull();
    });
    act(() => emitChatStream({ type: "suggested_replies", streamId: 1, reply: "Previous conversation" }));
    expect(container.querySelector('[data-testid="suggested-replies-ghost"]')).toBeNull();
  });

  it("does not render the no-key chip once a key (or keyless readiness) resolves", async () => {
    const { container } = await renderApp({ hasApiKey: true });

    await waitFor(() => {
      expect(container.querySelector(testIdSelector(TEST_IDS.composerTextarea))).not.toBeNull();
    });
    expect(container.querySelector('[data-testid="composer-api-key-chip"]')).toBeNull();
  });

  it("allows keyless OpenAI-compatible endpoints with a configured base URL to send", async () => {
    const llm = fakeLlmSettings({
      provider: "openai-compatible",
      model: "Qwen3.6-35B-A3B-NVFP4",
    });
    llm.vendors["openai-compatible"].baseUrl = "http://localhost:8000/v1";
    const { container, api } = await renderApp({
      hasApiKey: false,
      settings: { ...MOCK_DEFAULT_SETTINGS, llm },
    });

    await waitFor(() => {
      expect(container.textContent).toContain("Ave 에이전트가 준비되었습니다");
      expect(container.textContent).not.toContain("API 키 설정 필요");
    });
    const apiKeyChecksBeforeSend = api.hasApiKey.mock.calls.length;

    await submitChatMessage(container, "keyless endpoint smoke");

    await waitFor(() => {
      expect(api.chatSend).toHaveBeenCalledWith(
        "keyless endpoint smoke",
        [],
        "user-keyboard",
        expect.objectContaining({ inputOrigin: "user-keyboard" }),
        undefined,
        { expectedSessionId: MOCK_DEFAULT_SESSION_ID, sendRequestId: expect.any(String) },
      );
    });
    expect(api.hasApiKey.mock.calls.length).toBe(apiKeyChecksBeforeSend);
  });

  it("keeps an active conversation in the same reading-column layout", async () => {
    const { container } = await renderApp({
      hasApiKey: true,
      history: {
        sessionId: "sess-active-dock",
        messages: [
          { index: 0, role: "user", content: "활성 대화 질문" },
          { index: 1, role: "assistant", content: "활성 대화 답변" },
        ],
      },
      mainActiveState: {
        mainActiveSessionId: "sess-active-dock",
        mainActiveMode: "resume",
        updatedAt: "2026-05-16T00:00:00.000Z",
      },
    });

    await waitFor(() => {
      expect(container.textContent).toContain("활성 대화 답변");
    });

    const dock = container.querySelector('[data-testid="composer-queue-dock"]');
    const transcript = container.querySelector('[data-testid="chat-transcript-log"]');
    expect(dock).not.toBeNull();
    expect(dock).toHaveClass("w-full", "mx-auto", "max-w-(--reading-column-max)");
    expect(transcript).toHaveClass("chat-reading-column", "max-w-(--reading-column-max)");
  });

  it("renders assistant text after stream text_delta event", async () => {
    const { container, emitChatStream } = await renderApp({ hasApiKey: true });
    await act(async () => {
      emitChatStream({ type: "text_delta", text: "안녕하세요" });
    });
    await waitFor(() => {
      expect(container.textContent).toContain("안녕하세요");
    });
  });

  it("shows permission reviewer progress and attaches the verdict to the tool row", async () => {
    const { container, emitChatStream } = await renderApp({ hasApiKey: true });
    await submitChatMessage(container, "규정 찾아줘");
    await act(async () => {
      emitChatStream({
        type: "permission_review",
        reviewStatus: "reviewing",
        name: "internal_kb_query",
        toolCategory: "network",
        source: "plugin",
        groupId: "g-review",
        toolUseId: "t-review",
        displayOrder: 0,
        approvalPurpose: {
          text: "사용자 요청에 따라 규정 찾아줘 작업을 수행합니다.",
          source: "conversation",
          confidence: "sufficient",
        },
      });
    });

    await waitFor(() => {
      const card = container.querySelector('[data-testid="permission-review-status-card"]');
      expect(card).not.toBeNull();
      expect(card?.getAttribute("data-status")).toBe("reviewing");
      expect(container.textContent).toContain("권한 검토중...");
    });

    await act(async () => {
      emitChatStream({
        type: "permission_review",
        reviewStatus: "needs_approval",
        name: "internal_kb_query",
        toolCategory: "network",
        source: "plugin",
        groupId: "g-review",
        toolUseId: "t-review",
        displayOrder: 0,
        verdictLevel: "high",
        reason: "external send",
      });
    });

    await waitFor(() => {
      const card = container.querySelector('[data-testid="permission-review-status-card"]');
      expect(card?.getAttribute("data-status")).toBe("needs_approval");
      expect(container.textContent).toContain("높은 위험 · 승인 필요");
      expect(container.textContent).not.toContain("권한 검토중...");
    });

    await act(async () => {
      emitChatStream({
        type: "tool_start",
        name: "internal_kb_query",
        groupId: "g-review",
        toolUseId: "t-review",
      });
    });

    await waitFor(() => {
      const card = container.querySelector('[data-testid="permission-review-status-card"]');
      expect(card).not.toBeNull();
      expect(card?.getAttribute("data-variant")).toBe("attached");
      expect(card?.getAttribute("data-status")).toBe("needs_approval");
    });
  });

  it("keeps the verdict on the tool row after the tool completes", async () => {
    const { container, emitChatStream } = await renderApp({ hasApiKey: true });
    await submitChatMessage(container, "자동 승인 확인");

    await act(async () => {
      emitChatStream({
        type: "permission_review",
        reviewStatus: "auto_approved",
        name: "safe_tool",
        toolCategory: "read",
        source: "plugin",
        groupId: "g-attached",
        toolUseId: "t-attached",
        displayOrder: 0,
        verdictLevel: "low",
      });
    });
    await waitFor(() => {
      expect(container.querySelector('[data-testid="permission-review-status-card"]')?.getAttribute("data-variant")).toBe("standalone");
    });

    await act(async () => {
      emitChatStream({
        type: "tool_start",
        name: "safe_tool",
        groupId: "g-attached",
        toolUseId: "t-attached",
      });
      emitChatStream({
        type: "tool_end",
        name: "safe_tool",
        groupId: "g-attached",
        toolUseId: "t-attached",
        result: "done",
      });
    });

    await waitFor(() => {
      const card = container.querySelector('[data-testid="permission-review-status-card"]');
      expect(card).not.toBeNull();
      expect(card?.getAttribute("data-variant")).toBe("attached");
      expect(card?.getAttribute("data-status")).toBe("auto_approved");
    });
  });

  it("keeps permission reviewer status on stream done without a tool start", async () => {
    const { container, emitChatStream } = await renderApp({ hasApiKey: true });
    await submitChatMessage(container, "상태 정리 확인");
    await act(async () => {
      emitChatStream({
        type: "permission_review",
        reviewStatus: "auto_approved",
        name: "safe_tool",
        toolCategory: "write",
        source: "plugin",
        groupId: "g-done",
        toolUseId: "t-done",
        verdictLevel: "low",
      });
    });
    await waitFor(() => {
      expect(container.querySelector('[data-testid="permission-review-status-card"]')).not.toBeNull();
    });

    await act(async () => {
      emitChatStream({ type: "done" });
    });

    await waitFor(() => {
      const card = container.querySelector('[data-testid="permission-review-status-card"]');
      expect(card).not.toBeNull();
      expect(card?.getAttribute("data-status")).toBe("auto_approved");
    });
  });

  it("keeps permission reviewer status on stream error", async () => {
    const { container, emitChatStream } = await renderApp({ hasApiKey: true });
    await submitChatMessage(container, "오류 정리 확인");
    await act(async () => {
      emitChatStream({
        type: "permission_review",
        reviewStatus: "failed",
        name: "risky_tool",
        toolCategory: "network",
        source: "plugin",
        groupId: "g-error",
        toolUseId: "t-error",
        reason: "reviewer failed",
      });
    });
    await waitFor(() => {
      expect(container.querySelector('[data-testid="permission-review-status-card"]')).not.toBeNull();
    });

    const errorMessage = "오류가 발생했습니다: reviewer failed";
    await act(async () => {
      emitChatStream({ type: "error", error: errorMessage, systemNotice: "stream-error" });
    });

    await waitFor(() => {
      const bodies = container.querySelectorAll('[data-testid="assistant-message-body"]');
      expect(bodies).toHaveLength(1);
      expect(bodies[0]?.textContent).toBe(errorMessage);
    });

    // A settled error is grouped for inspection, but it is not a completed turn. The verdict remains available after expanding
    // that group.
    expect(container.querySelector('[data-testid="work-group"]')?.textContent).not.toContain("작업 완료");
    await act(async () => {
      fireEvent.click(container.querySelector('[data-testid="work-group"] button')!);
    });

    await waitFor(() => {
      const card = container.querySelector('[data-testid="permission-review-status-card"]');
      expect(card).not.toBeNull();
      expect(card?.getAttribute("data-status")).toBe("failed");
    });
  });

  it("updates expanded WorkGroup permission-review fields when status stays unchanged", async () => {
    const { container, emitChatStream } = await renderApp({ hasApiKey: true });
    await submitChatMessage(container, "권한 검토 revision 확인");

    await act(async () => {
      emitChatStream({
        type: "permission_review",
        reviewStatus: "needs_approval",
        name: "first_permission_tool",
        toolCategory: "network",
        source: "plugin",
        groupId: "g-review-revision",
        toolUseId: "t-review-revision",
        displayOrder: 0,
        verdictLevel: "medium",
        approvalPurpose: {
          text: "첫 번째 승인 목적",
          source: "conversation",
          confidence: "sufficient",
        },
      });
      emitChatStream({ type: "text_delta", text: "권한 확인 후 답변합니다" });
      emitChatStream({
        type: "assistant_round",
        text: "권한 확인 후 답변합니다",
        thought: "",
        stopReason: "end_turn",
        hasToolCalls: false,
      });
    });

    await waitFor(() => {
      expect(container.textContent).toContain("작업 완료");
      expect(container.textContent).toContain("권한 확인 후 답변합니다");
      expect(container.textContent).not.toContain("첫 번째 승인 목적");
    });

    await act(async () => {
      fireEvent.click(container.querySelector("[data-testid=\"work-group\"] button")!);
    });

    await waitFor(() => {
      // The waiting verdict is drawn as the tool row it will join: the tool by its display name, its raw name on hover.
      expect(container.querySelector('[title="first_permission_tool"]')).not.toBeNull();
      expect(container.textContent).toContain("익스텐션");
      expect(container.textContent).toContain("첫 번째 승인 목적");
    });

    await act(async () => {
      emitChatStream({
        type: "permission_review",
        reviewStatus: "needs_approval",
        name: "second_permission_tool",
        toolCategory: "network",
        source: "builtin",
        groupId: "g-review-revision",
        toolUseId: "t-review-revision",
        displayOrder: 0,
        verdictLevel: "medium",
        approvalPurpose: {
          text: "두 번째 승인 목적",
          source: "conversation",
          confidence: "sufficient",
        },
      });
    });

    await waitFor(() => {
      expect(container.querySelector('[title="second_permission_tool"]')).not.toBeNull();
      expect(container.textContent).not.toContain("익스텐션");
      expect(container.textContent).toContain("두 번째 승인 목적");
      expect(container.querySelector('[title="first_permission_tool"]')).toBeNull();
      expect(container.textContent).not.toContain("첫 번째 승인 목적");
    });
  });

  it("Ctrl+C on input element does NOT call preventDefault (Issue 2 fix)", async () => {
    const { container, emitChatStream } = await renderApp({ hasApiKey: true });
    // Start streaming so the Ctrl+C handler is active
    await act(async () => {
      emitChatStream({ type: "text_delta", text: "streaming..." });
    });
    await waitFor(() => expect(container.textContent).toContain("streaming..."));

    const textarea = container.querySelector("textarea") as HTMLTextAreaElement;
    expect(textarea).toBeTruthy();

    // Focus the textarea so it is the active element
    textarea.focus();

    // Simulate Ctrl+C on window while textarea has focus — guard must allow native copy
    let defaultPrevented = false;
    await act(async () => {
      const event = new KeyboardEvent("keydown", {
        key: "c",
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      });
      // Dispatch on textarea so event.target is the input element
      textarea.dispatchEvent(event);
      defaultPrevented = event.defaultPrevented;
    });

    // The handler must NOT call preventDefault when target is an editable element
    expect(defaultPrevented).toBe(false);
  });

  it("leaves Ctrl+C to a selection whose rows left the page while an answer streams, and stops the answer without one", async () => {
    const { container, api } = await renderApp({ hasApiKey: true });
    const abort = vi.fn(async () => ({ ok: true }));
    Object.assign(api, { chatAbort: abort });
    api.chatSend.mockImplementationOnce(() => deferred<{ ok: true }>().promise);
    await submitChatMessage(container, "question");
    const list = document.createElement("div");
    document.body.append(list);
    Object.defineProperty(list, "clientHeight", { value: 600 });
    const selection = new TranscriptSelection();
    selection.anchor = selection.focus = { turn: 0, offset: 0 };
    selection.retained = true;
    const release = bindTranscriptSelection(list, () => [], "s", undefined, vi.fn(), selection, vi.fn(), vi.fn(), () => ({ text: "", html: "" }));
    try {
      await act(async () => { fireEvent.keyDown(document.body, { key: "c", ctrlKey: true }); });
      expect(abort).not.toHaveBeenCalled();
    } finally {
      release?.();
      list.remove();
    }
    await act(async () => { fireEvent.keyDown(document.body, { key: "c", ctrlKey: true }); });
    expect(abort).toHaveBeenCalledTimes(1);
  });

  it("Enter key on textarea calls chatSend", async () => {
    const { container, api } = await renderApp({ hasApiKey: true });
    await waitFor(() => expect(api.getSettings).toHaveBeenCalled());
    const textarea = container.querySelector("textarea") as HTMLTextAreaElement;
    expect(textarea).toBeTruthy();
    await act(async () => {
      fireEvent.change(textarea, { target: { value: "test message" } });
    });
    await act(async () => {
      fireEvent.keyDown(textarea, { key: "Enter", code: "Enter" });
    });
    await waitFor(() => expect(api.chatSend).toHaveBeenCalled());
  });

  it("shows the WorkGroup progress immediately after send before model events arrive", async () => {
    const pendingSend = deferred<{ ok: true }>();
    const { container, api } = await renderApp({ hasApiKey: true });
    api.chatSend.mockImplementationOnce(async () => pendingSend.promise);

    await submitChatMessage(container, "바로 진행 상태 확인");

    await waitFor(() => expect(api.chatSend).toHaveBeenCalled());
    await waitFor(() => {
      expect(container.querySelector('[data-testid="work-group"]')?.textContent).toContain("생각 중...");
    });
    expect(container.querySelectorAll('[data-testid="assistant-message-body"]')).toHaveLength(0);

    await act(async () => {
      pendingSend.resolve({ ok: true });
      await pendingSend.promise;
    });
  });

  it("does not render a standalone Thinking assistant body before stream output", async () => {
    const pendingSend = deferred<{ ok: true }>();
    const { container, api, emitChatStream } = await renderApp({ hasApiKey: true });
    api.chatSend.mockImplementationOnce(async () => pendingSend.promise);

    await submitChatMessage(container, "대기 상태 확인");

    await waitFor(() => expect(api.chatSend).toHaveBeenCalled());
    await act(async () => {
      emitChatStream({ type: "llm_status", phase: "attempt", attempt: 1 });
    });
    const assistantBodies = Array.from(container.querySelectorAll('[data-testid="assistant-message-body"]'));
    expect(assistantBodies).toHaveLength(0);

    await act(async () => {
      pendingSend.resolve({ ok: true });
      await pendingSend.promise;
    });
  });

  it("does not send while IME composition is active", async () => {
    const { container, api } = await renderApp({ hasApiKey: true });
    await waitFor(() => expect(api.getSettings).toHaveBeenCalled());
    const textarea = container.querySelector("textarea") as HTMLTextAreaElement;
    expect(textarea).toBeTruthy();

    await act(async () => {
      fireEvent.change(textarea, { target: { value: "한" } });
      fireEvent.compositionStart(textarea);
      fireEvent.keyDown(textarea, { key: "Enter", code: "Enter" });
    });

    expect(api.chatSend).not.toHaveBeenCalled();
    expect(textarea.value).toBe("한");
  });

  it("collapses pre-final assistant work and tools into one turn WorkGroup", async () => {
    const { container, emitChatStream } = await renderApp({ hasApiKey: true });
    await submitChatMessage(container, "일정 확인");
    await act(async () => {
      // Round 1 — text + tool_use
      emitChatStream({ type: "text_delta", text: "첫번째 답변입니다" });
      emitChatStream({
        type: "assistant_round",
        text: "첫번째 답변입니다",
        thought: "",
        stopReason: "tool_use",
        hasToolCalls: true,
      });
      emitChatStream({
        type: "tool_start",
        name: "calendar_list",
        groupId: "g1",
        toolUseId: "t1",
      });
      emitChatStream({
        type: "tool_end",
        name: "calendar_list",
        groupId: "g1",
        toolUseId: "t1",
        result: "__calendar_result__",
        isError: false,
      });
      // Round 2 — final answer + end_turn
      emitChatStream({ type: "text_delta", text: "두번째 답변입니다" });
      emitChatStream({
        type: "assistant_round",
        text: "두번째 답변입니다",
        thought: "",
        stopReason: "end_turn",
        hasToolCalls: false,
      });
      emitChatStream({ type: "done" });
    });
    await waitFor(() => {
      expect(container.textContent).toContain("작업 완료");
      expect(container.textContent).not.toContain("calendar list");
      expect(container.textContent).not.toContain("__calendar_result__");
      expect(container.textContent).toContain("두번째 답변입니다");
      expect(container.textContent).not.toContain("첫번째 답변입니다");
    });

    await act(async () => {
      fireEvent.click(container.querySelector("[data-testid=\"work-group\"] button")!);
    });

    await waitFor(() => {
      expect(container.textContent).toContain("첫번째 답변입니다");
      expect(container.textContent).toContain("calendar list");
      expect(container.textContent).not.toContain("__calendar_result__");
    });

    const toolButton = Array.from(container.querySelectorAll("button")).find((button) =>
      button.textContent?.includes("calendar list"),
    ) as HTMLButtonElement | undefined;
    expect(toolButton).toBeTruthy();
    await act(async () => {
      fireEvent.click(toolButton!);
    });
    await waitFor(() => {
      expect(container.textContent).toContain("__calendar_result__");
    });
  });

  it("updates expanded WorkGroup content when a same-length tool result changes", async () => {
    const { container, emitChatStream } = await renderApp({ hasApiKey: true });
    await submitChatMessage(container, "도구 결과 갱신 확인");

    await act(async () => {
      emitChatStream({ type: "text_delta", text: "도구를 확인합니다" });
      emitChatStream({
        type: "assistant_round",
        text: "도구를 확인합니다",
        thought: "",
        stopReason: "tool_use",
        hasToolCalls: true,
      });
      emitChatStream({
        type: "tool_start",
        name: "calendar_list",
        groupId: "g-same-length",
        toolUseId: "t-same-length",
        input: { query: "today" },
        source: "plugin",
        toolCategory: "read",
        pluginId: "meeting",
      });
      emitChatStream({
        type: "tool_end",
        name: "calendar_list",
        groupId: "g-same-length",
        toolUseId: "t-same-length",
        result: "alpha",
        isError: false,
        source: "plugin",
        toolCategory: "read",
        pluginId: "meeting",
        durationMs: 100,
      });
    });

    await waitFor(() => {
      expect(container.textContent).toMatch(/작업\s*1단계/);
    });

    const toolButton = Array.from(container.querySelectorAll("button")).find((button) =>
      button.textContent?.includes("calendar list"),
    ) as HTMLButtonElement | undefined;
    expect(toolButton).toBeTruthy();
    await act(async () => {
      fireEvent.click(toolButton!);
    });
    await waitFor(() => {
      expect(container.textContent).toContain("alpha");
    });

    await act(async () => {
      emitChatStream({
        type: "tool_end",
        name: "calendar_list",
        groupId: "g-same-length",
        toolUseId: "t-same-length",
        result: "bravo",
        isError: false,
        source: "plugin",
        toolCategory: "read",
        pluginId: "meeting",
        durationMs: 110,
      });
    });

    await waitFor(() => {
      expect(container.textContent).toContain("bravo");
      expect(container.textContent).not.toContain("alpha");
    });
  });

  it("does not carry expanded WorkGroup state across loaded sessions", async () => {
    const now = new Date().toISOString();
    const messagesFor = (toolName: string, resultText: string, finalText: string) => [
      { index: 0, role: "user", content: "작업 흐름 확인" },
      {
        index: 1,
        role: "assistant",
        content: "",
        thought: "세션 전환 작업 계획",
        toolCalls: [{ id: "tool-1", name: toolName, input: { q: "today" } }],
      },
      { index: 2, role: "tool_result", toolUseId: "tool-1", toolName, content: resultText },
      { index: 3, role: "assistant", content: finalText },
    ];

    const { container, api } = await renderApp({
      currentSession: "current-session",
      sessions: [
        { id: "current-session", modifiedAt: now, title: "현재 대화" },
        { id: "other-session", modifiedAt: now, title: "다른 대화" },
      ],
      mainActiveState: {
        mainActiveSessionId: "current-session",
        mainActiveMode: "resume",
        updatedAt: now,
      },
      history: {
        sessionId: "current-session",
        messages: messagesFor("current_session_probe", "current-session-result", "현재 최종"),
      },
      historyBySession: {
        "other-session": {
          messages: messagesFor("other_session_probe", "other-session-result", "다른 최종"),
        },
      },
    });

    await waitFor(() => {
      expect(container.textContent).toContain("현재 최종");
      expect(container.textContent).toContain("작업 완료");
      expect(container.textContent).not.toContain("current session probe");
    });

    await act(async () => {
      fireEvent.click(container.querySelector("[data-testid=\"work-group\"] button")!);
    });

    await waitFor(() => {
      expect(container.textContent).toContain("current session probe");
    });

    const sessionButton = Array.from(document.querySelectorAll("button")).find((button) =>
      button.textContent?.includes("다른 대화"),
    ) as HTMLButtonElement | undefined;
    expect(sessionButton).toBeTruthy();

    await act(async () => {
      fireEvent.click(sessionButton!);
    });

    await waitFor(() => {
      expect(api.chatSessionHistory).toHaveBeenCalledWith("other-session");
      expect(container.textContent).toContain("다른 최종");
      expect(container.textContent).not.toContain("current session probe");
      expect(container.textContent).not.toContain("other session probe");
    });

    await act(async () => {
      fireEvent.click(container.querySelector("[data-testid=\"work-group\"] button")!);
    });

    await waitFor(() => {
      expect(container.textContent).toContain("other session probe");
      expect(container.textContent).not.toContain("current session probe");
    });
  });

  it.each([360, 1200])("opens a saved file location directly in a workspace preview tab at %s pixels", async (canvasWidth) => {
    const sessionId = "file-location-session";
    const reference = { path: "src/example.ts", startLine: 700, endLine: 701, turnId: "source-turn" };
    const { container } = await renderApp({
      canvasWidth,
      workspaceRoots: [{ path: "/workspace/project", isDefault: true }],
      currentSession: sessionId,
      mainActiveState: { mainActiveSessionId: sessionId, mainActiveMode: "resume", updatedAt: new Date().toISOString() },
      history: { sessionId, projectRoot: "/workspace/project", projectName: "project", messages: [{ index: 0, role: "user", content: `Inspect ${formatFileMentionReference(1, reference)} please.` }] },
    });
    vi.mocked(window.ave.preview.readFile).mockResolvedValue({ ok: true, content: "selected line\nnext line", path: reference.path });
    const chip = await waitFor(() => within(container).getByRole("button", { name: "src/example.ts:700-701" }));
    await act(async () => fireEvent.click(chip));
    await waitFor(() => {
      expect(window.ave.preview.readFile).toHaveBeenCalledWith(reference.path, { offset: 699, limit: 2, workspaceRoot: "/workspace/project" });
      expect(container.querySelector('[data-testid="file-preview-line-700"]')?.textContent).toContain("selected line");
    });
    expect(container.querySelector(testIdSelector(TEST_IDS.chatSidePanel))).not.toBeNull();
    expect(container.querySelector('[data-testid="chat-side-panel-launcher"]')).toBeNull();
    await waitFor(() => {
      const panel = container.querySelector('[data-testid="chat-side-panel-motion"]');
      expect(panel?.getAttribute("aria-hidden")).toBe("false");
      expect(panel?.getAttribute("data-panel-mode")).toBe(canvasWidth === 360 ? "overlay" : "docked");
    });
  });

  it("keeps the selected project for reloaded file locations opened from the sidebar", async () => {
    const sessionId = "sidebar-file-location-session";
    const projectRoot = "/workspace/selected-project";
    const first = { path: "src/first.ts", startLine: 3, endLine: 4, turnId: "source-turn" };
    const second = { path: "src/second.ts", startLine: 7, endLine: 8, turnId: "source-turn" };
    const { container } = await renderApp({
      workspaceRoots: [{ path: "/workspace/default", isDefault: true }, { path: projectRoot, isDefault: false }],
      currentSession: sessionId,
      sessions: [{ id: sessionId, modifiedAt: new Date().toISOString(), projectRoot, projectName: "selected-project" }],
      mainActiveState: { mainActiveSessionId: sessionId, mainActiveMode: "resume", updatedAt: new Date().toISOString() },
      history: { sessionId, projectRoot, projectName: "selected-project", messages: [{ index: 0, role: "user", content: `${formatFileMentionReference(1, first)} ${formatFileMentionReference(2, second)}` }] },
    });
    vi.mocked(window.ave.preview.readFile).mockResolvedValue({ ok: true, content: "selected line\nnext line", lineCount: 2 });
    const panelToggle = await waitFor(() => {
      expect(within(container).getByRole("button", { name: "src/first.ts:3-4" })).toBeTruthy();
      return container.querySelector(testIdSelector(TEST_IDS.panePanelToggle)) as HTMLButtonElement;
    });
    await act(async () => fireEvent.click(panelToggle));
    const fileLauncher = await waitFor(() => within(container).getByTestId("chat-side-panel-launcher-file-browser"));
    await act(async () => fireEvent.click(fileLauncher));
    await waitFor(() => expect(window.ave.preview.readFile).toHaveBeenCalledWith(`${projectRoot}/${first.path}`, { offset: 2, limit: 2, workspaceRoot: projectRoot }));
    await act(async () => fireEvent.click(within(container).getByTestId("chat-side-panel-file-filter-session")));
    const sourceFolder = await within(container).findByRole("treeitem", { name: /^src/ });
    await act(async () => fireEvent.click(sourceFolder));
    const secondFile = await within(container).findByRole("treeitem", { name: /second.ts/ });
    await act(async () => fireEvent.click(secondFile));
    await waitFor(() => expect(window.ave.preview.readFile).toHaveBeenCalledWith(`${projectRoot}/${second.path}`, { offset: 6, limit: 2, workspaceRoot: projectRoot }));
    expect(container.querySelector('[data-testid="chat-side-panel-file-preview"]')?.textContent).not.toContain(projectRoot);
  });

  it("keeps the preview rail closed by default and opens it without unmounting chat scroll", async () => {
    const now = new Date().toISOString();
    const { container } = await renderApp({
      currentSession: "preview-session",
      mainActiveState: {
        mainActiveSessionId: "preview-session",
        mainActiveMode: "resume",
        updatedAt: now,
      },
      history: {
        sessionId: "preview-session",
        messages: [
          { index: 0, role: "user", content: "프리뷰 확인" },
          {
            index: 1,
            role: "assistant",
            content: "",
            thought: "파일을 읽고 결과를 확인합니다.",
            toolCalls: [
              {
                id: "preview-tool",
                name: "read_file",
                input: { path: "C:\\workspace\\ave\\report.md" },
              },
            ],
          },
          {
            index: 2,
            role: "tool_result",
            toolUseId: "preview-tool",
            toolName: "read_file",
            content: "# Report\nPreview content",
          },
          { index: 3, role: "assistant", content: "프리뷰 가능한 파일이 있습니다." },
        ],
      },
    });

    await waitFor(() => {
      expect(container.textContent).toContain("프리뷰 가능한 파일이 있습니다.");
      expect(container.querySelector(".ave-chat-scroll [data-radix-scroll-area-viewport]")).not.toBeNull();
    });

    const openButton = await waitFor(() => {
      const button = container.querySelector(testIdSelector(TEST_IDS.panePanelToggle)) as HTMLButtonElement | null;
      expect(button).not.toBeNull();
      return button!;
    });
    expect(container.querySelector('[data-testid="chat-preview-rail"]')).toBeNull();

    await act(async () => {
      fireEvent.click(openButton);
    });

    await waitFor(() => {
      expect(container.querySelector(testIdSelector(TEST_IDS.chatSidePanel))).not.toBeNull();
      expect(container.querySelector('[data-testid="chat-preview-rail"]')).not.toBeNull();
      expect(container.querySelector(".ave-chat-scroll [data-radix-scroll-area-viewport]")).not.toBeNull();
    });
    expect(container.querySelector(testIdSelector(TEST_IDS.chatViewRoot))?.className).toContain("flex-row");
    expect(container.querySelector(testIdSelector(TEST_IDS.chatViewRoot))?.className).not.toContain("lg:pr-96");
    expect(container.querySelector('[data-testid="chat-main-column"]')).not.toBeNull();
    const sidePanelClassName = container.querySelector(testIdSelector(TEST_IDS.chatSidePanel))?.className ?? "";
    expect(sidePanelClassName).toContain("relative");
    expect(sidePanelClassName).not.toContain("absolute");
    expect(sidePanelClassName).not.toContain("lg:relative");
    const previewCloseButtons = Array.from(container.querySelectorAll('button[aria-label="사이드 패널 닫기"]'));
    expect(previewCloseButtons.some((button) => button.className.includes("absolute inset-0"))).toBe(false);
    // Content-driven tabs: the panel opens EMPTY to the launcher (no default tabs). Opening the file-browser tab from the
    // launcher then shows the file.
    const launcher = container.querySelector('[data-testid="chat-side-panel-launcher"]') as HTMLElement | null;
    expect(launcher).not.toBeNull();
    const fileLauncher = container.querySelector('[data-testid="chat-side-panel-launcher-file-browser"]') as HTMLButtonElement | null;
    expect(fileLauncher).not.toBeNull();
    await act(async () => {
      fireEvent.click(fileLauncher!);
    });
    await waitFor(() => {
      expect(container.textContent).toContain("report.md");
    });
    expect(container.querySelector('[data-testid="input-action-bar"]')).not.toBeNull();
  });

  it("opening a conversation that once ran sub-agents does not open the panel or the sub-agent tab", async () => {
    const { container } = await renderApp({
      hasApiKey: true,
      history: {
        sessionId: MOCK_DEFAULT_SESSION_ID,
        messages: [{ index: 0, role: "user", content: "어제 서브에이전트를 돌린 대화" }],
        restoredSubAgents: [
          { spawnId: "from-disk", childSessionId: "child-1", title: "어제의 조사", modifiedAt: "2026-09-03T00:00:00.000Z" },
        ],
      },
    });
    await waitFor(() => expect(container.textContent).toContain("어제 서브에이전트를 돌린 대화"));
    // Give the restore a turn to land before asserting nothing opened.
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(container.querySelector('[data-testid="chat-side-panel-tab-subagent"]')).toBeNull();
    expect(container.querySelector('[data-testid="chat-side-panel-subagent-viewer"]')).toBeNull();

    // The rows are there for the user who asks: the launcher opens the list.
    await act(async () => {
      fireEvent.click(container.querySelector(testIdSelector(TEST_IDS.panePanelToggle))!);
    });
    const subagentLauncher = await waitFor(() => {
      const button = container.querySelector('[data-testid="chat-side-panel-launcher-subagent"]') as HTMLButtonElement | null;
      expect(button).not.toBeNull();
      return button!;
    });
    await act(async () => { fireEvent.click(subagentLauncher); });
    await waitFor(() => expect(container.textContent).toContain("어제의 조사"));
  });

  it("a live sub-agent registers a tab without opening the panel, scoped to its conversation", async () => {
    const OTHER = "sess-other";
    const { container, emitAgentSpawnEvent } = await renderApp({
      hasApiKey: true,
      sessions: [
        { id: MOCK_DEFAULT_SESSION_ID, title: "서브에이전트 대화", modifiedAt: new Date(2, 0, 2).toISOString() },
        { id: OTHER, title: "조용한 대화", modifiedAt: new Date(2, 0, 1).toISOString() },
      ],
      history: { sessionId: MOCK_DEFAULT_SESSION_ID, messages: [{ index: 0, role: "user", content: "여기서 스폰" }] },
      historyBySession: { [OTHER]: { sessionId: OTHER, messages: [{ index: 0, role: "user", content: "여기엔 없음" }] } },
    });
    await waitFor(() => expect(container.textContent).toContain("여기서 스폰"));

    await act(async () => {
      emitAgentSpawnEvent({ spawnId: "live-now", type: "start", taskState: "TASK_STATE_SUBMITTED", title: "지금 조사", parentSessionId: MOCK_DEFAULT_SESSION_ID });
    });
    expect(container.querySelector(testIdSelector(TEST_IDS.panePanelToggle))?.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(container.querySelector(testIdSelector(TEST_IDS.panePanelToggle)) as HTMLElement);
    await waitFor(() => expect(container.querySelector('[data-testid="chat-side-panel-tab-subagent"]')).not.toBeNull());

    await act(async () => {
      fireEvent.click(container.querySelector(`[data-testid="sidebar-session-${OTHER}"]`)!);
    });
    await waitFor(() => expect(container.textContent).toContain("여기엔 없음"));
    // The other conversation never spawned anything: no sub-agent tab rides along.
    await waitFor(() => expect(container.querySelector('[data-testid="chat-side-panel-tab-subagent"]')).toBeNull());
  });

  it("keeps an unsent draft with its conversation across session switches", async () => {
    const OTHER = "sess-draft-other";
    const { container } = await renderApp({
      hasApiKey: true,
      sessions: [
        { id: MOCK_DEFAULT_SESSION_ID, title: "초안 대화", modifiedAt: new Date(2, 0, 2).toISOString() },
        { id: OTHER, title: "다른 대화", modifiedAt: new Date(2, 0, 1).toISOString() },
      ],
      history: { sessionId: MOCK_DEFAULT_SESSION_ID, messages: [{ index: 0, role: "user", content: "첫 대화 내용" }] },
      historyBySession: { [OTHER]: { sessionId: OTHER, messages: [{ index: 0, role: "user", content: "다른 대화 내용" }] } },
    });
    await waitFor(() => expect(container.textContent).toContain("첫 대화 내용"));
    const textarea = () => container.querySelector(testIdSelector(TEST_IDS.composerTextarea)) as HTMLTextAreaElement;
    fireEvent.change(textarea(), { target: { value: "아직 보내지 않은 초안" } });
    expect(textarea().value).toBe("아직 보내지 않은 초안");

    await act(async () => {
      fireEvent.click(container.querySelector(`[data-testid="sidebar-session-${OTHER}"]`)!);
    });
    await waitFor(() => expect(container.textContent).toContain("다른 대화 내용"));
    // The draft was written for the first conversation: it must not follow the tile.
    expect(textarea().value).toBe("");

    await act(async () => {
      fireEvent.click(container.querySelector(`[data-testid="sidebar-session-${MOCK_DEFAULT_SESSION_ID}"]`)!);
    });
    await waitFor(() => expect(container.textContent).toContain("첫 대화 내용"));
    await waitFor(() => expect(textarea().value).toBe("아직 보내지 않은 초안"));
  });

  it("leaves an idle source draft intact and opens a fresh group", async () => {
    const { container, api } = await renderApp({ hasApiKey: true });
    const textarea = () => container.querySelector(testIdSelector(TEST_IDS.composerTextarea)) as HTMLTextAreaElement;
    await waitFor(() => expect(textarea()).not.toBeNull());
    fireEvent.change(textarea(), { target: { value: "프로젝트 고르기 전에 쓴 질문" } });

    const destination = api.chatGroup("group-2");
    destination.chatNew.mockResolvedValue({ ok: true });
    destination.chatGetHistory.mockResolvedValue({ sessionId: "sess-beside-draft", messages: [] });
    await act(async () => {
      fireEvent.click(container.querySelector('[data-testid="sidebar-new-chat"]')!);
    });
    const fresh = within(within(container).getByTestId("pane-cell:group-2"));
    expect(fresh.getByTestId(TEST_IDS.composerTextarea)).toHaveFocus();
    expect(fresh.getByTestId(TEST_IDS.composerTextarea)).toHaveValue("");
    expect(destination.chatNew).toHaveBeenCalledOnce();
    expect(api.chatNew).not.toHaveBeenCalled();
    expect(textarea().value).toBe("프로젝트 고르기 전에 쓴 질문");
  });

  it("does not carry text into a later switch when the new chat never got its id", async () => {
    const OTHER = "sess-after-failed-refresh";
    const { container, api } = await renderApp({
      hasApiKey: true,
      sessions: [
        { id: MOCK_DEFAULT_SESSION_ID, title: "빈 대화", modifiedAt: new Date(2, 0, 2).toISOString() },
        { id: OTHER, title: "다른 대화", modifiedAt: new Date(2, 0, 1).toISOString() },
      ],
      historyBySession: { [OTHER]: { sessionId: OTHER, messages: [{ index: 0, role: "user", content: "다른 대화 내용" }] } },
    });
    const textarea = () => container.querySelector(testIdSelector(TEST_IDS.composerTextarea)) as HTMLTextAreaElement;
    await waitFor(() => expect(textarea()).not.toBeNull());
    fireEvent.change(textarea(), { target: { value: "빈 대화용 초안" } });

    const destination = api.chatGroup("group-2");
    destination.chatGetHistory.mockRejectedValue(new Error("history unavailable"));
    await act(async () => {
      fireEvent.click(container.querySelector('[data-testid="sidebar-new-chat"]')!);
    });
    await waitFor(() => expect(destination.chatNew).toHaveBeenCalled());
    await act(async () => {});

    await act(async () => {
      fireEvent.click(container.querySelector(`[data-testid="sidebar-session-${OTHER}"]`)!);
    });
    await waitFor(() => expect(container.textContent).toContain("다른 대화 내용"));
    expect(textarea().value).toBe("");
  });

  it("keeps a source transcript and draft visible when New Chat opens beside it", async () => {
    const { container, api } = await renderApp({
      hasApiKey: true,
      history: { sessionId: MOCK_DEFAULT_SESSION_ID, messages: [{ index: 0, role: "user", content: "이전 대화" }] },
    });
    await waitFor(() => expect(container.textContent).toContain("이전 대화"));
    const textarea = () => container.querySelector(testIdSelector(TEST_IDS.composerTextarea)) as HTMLTextAreaElement;
    fireEvent.change(textarea(), { target: { value: "이전 대화용 초안" } });

    const destination = api.chatGroup("group-2");
    destination.chatNew.mockResolvedValue({ ok: true });
    destination.chatGetHistory.mockResolvedValue({ sessionId: "sess-after-nonempty", messages: [] });
    await act(async () => {
      fireEvent.click(container.querySelector('[data-testid="sidebar-new-chat"]')!);
    });
    expect(api.chatNew).not.toHaveBeenCalled();
    expect(textarea().value).toBe("이전 대화용 초안");
    expect(within(within(container).getByTestId("pane-cell:group-2")).getByTestId(TEST_IDS.composerTextarea)).toHaveFocus();
  });

  it.each([
    { busyCount: 1, maximized: true },
    { busyCount: 1, maximized: false },
    { busyCount: 3, maximized: true },
    { busyCount: 3, maximized: false },
  ])("opens an empty chat and sends with $busyCount busy chats (maximized: $maximized)", async ({ busyCount, maximized }) => {
    const previousText = "History in the idle tile";
    const freshId = "session-fresh";
    const { container, api, emitChatQueueRunning } = await renderApp({
      hasApiKey: true,
      history: { sessionId: MOCK_DEFAULT_SESSION_ID, messages: [{ index: 0, role: "user", content: previousText }] },
    });
    const tiles = await splitIntoNTiles(container, busyCount + 1);
    const [idle, ...busy] = tiles;
    const active = busy.at(-1);
    if (!idle || !active) throw new Error("Expected an idle tile and a focused busy tile");
    const held = deferred<{ ok: true }>();
    for (const tile of busy) {
      await focusTile(tile);
      api.chatSend.mockReturnValueOnce(held.promise);
      const pane = within(tile.element);
      fireEvent.change(pane.getByTestId(TEST_IDS.composerTextarea), { target: { value: `Hold ${tile.chatGroupId}` } });
      await act(async () => { fireEvent.click(pane.getByTestId("composer-send-button"));
        emitChatQueueRunning(tile.chatGroupId, true);
      });
      expect(pane.getByTestId("composer-cancel-button")).toBeInTheDocument();
    }
    if (maximized) await toggleTileMaximized(active);
    api.chatNew.mockImplementationOnce(async () => {
      api.chatGetHistory.mockResolvedValue({ sessionId: freshId, messages: [] });
      return { ok: true };
    });

    await act(async () => { fireEvent.click(within(container).getByTestId("sidebar-new-chat")); });

    expect(within(container).getAllByTestId(/^pane-cell:/)).toHaveLength(busyCount + 1);
    expect(idle.element).toBeVisible();
    const fresh = within(idle.element);
    expect(fresh.getByTestId("pane")).toHaveAttribute("data-focused", "true");
    expect(fresh.queryByText(previousText)).toBeNull();
    fireEvent.change(fresh.getByTestId(TEST_IDS.composerTextarea), { target: { value: "First message for the fresh chat" } });
    await act(async () => { fireEvent.click(fresh.getByTestId("composer-send-button")); });
    expect(api.chatSend.mock.lastCall?.[0]).toBe("First message for the fresh chat");
    expect(api.chatSend.mock.lastCall?.[5]).toMatchObject({ expectedSessionId: freshId });
    expect(api.chatGroupRelease).not.toHaveBeenCalled();
    for (const tile of busy) {
      const stop = within(tile.element).getByTestId("composer-cancel-button");
      if (maximized) expect(stop).toBeInTheDocument();
      else expect(stop).toBeVisible();
      expect(api.chatGroup(tile.chatGroupId).chatGroupRelease).not.toHaveBeenCalled();
    }
    await act(async () => { held.resolve({ ok: true }); });
  });

  it.each(["streaming-active", "queue-not-empty"])("uses a fresh group when the focused tile reset refuses with %s", async (error) => {
    const sourceId = "live-primary-before-new-chat";
    const history = deferred<{ sessionId: string; messages: Array<{ index: number; role: string; content: string }> }>();
    const { container, api } = await renderApp({
      hasApiKey: true,
      history: history.promise,
      sessions: [{ id: sourceId, title: "Live primary", modifiedAt: new Date(2026, 0, 1).toISOString() }],
    });
    const launcher = within(container).getByTestId("sidebar-new-chat");
    await waitFor(() => expect(launcher).toBeEnabled());
    await act(async () => {
      history.resolve({ sessionId: sourceId, messages: [{ index: 0, role: "user", content: "Unique live primary transcript" }] });
    });
    const primary = within(within(container).getByTestId("pane-cell:main"));
    await primary.findByText("Unique live primary transcript");
    await waitFor(() => expect(within(container).getByTestId(`sidebar-session-${sourceId}`)).toHaveAttribute("aria-current", "page"));
    expect(primary.getByTestId(TEST_IDS.composerTextarea)).toHaveValue("");
    const freshGroup = api.chatGroup("group-2");
    freshGroup.chatGetHistory.mockResolvedValue({ sessionId: "session-group-2", messages: [] });
    freshGroup.chatNew.mockResolvedValue({ ok: true });
    api.chatNew.mockResolvedValueOnce({ ok: false, error });

    await act(async () => { fireEvent.click(launcher); });

    expect(api.chatNew).toHaveBeenCalledOnce();
    expect(freshGroup.chatNew).toHaveBeenCalledOnce();
    const fresh = within(within(container).getByTestId("pane-cell:group-2"));
    await waitFor(() => expect(fresh.getByTestId(TEST_IDS.composerTextarea)).toHaveFocus());
    fireEvent.change(fresh.getByTestId(TEST_IDS.composerTextarea), { target: { value: "New session question" } });
    await act(async () => { fireEvent.click(fresh.getByTestId("composer-send-button")); });
    expect(freshGroup.chatSend.mock.lastCall?.[5]).toMatchObject({ expectedSessionId: "session-group-2" });
  });

  it("keeps the source session when queue submission feedback is delayed", async () => {
    const { container, api, emitChatQueueRunning } = await renderApp({ hasApiKey: true });
    const app = within(container);
    const source = within(app.getByTestId("pane-cell:main"));
    const input = source.getByTestId(TEST_IDS.composerTextarea);
    await waitFor(() => expect(input).toBeEnabled());
    const pending = deferred<void>();
    const submit = api.chatQueueInput.getMockImplementation();
    if (!submit) throw new Error("Missing host queue fixture");
    api.chatQueueInput.mockImplementation(async (command) => {
      if (command.kind === "add") await pending.promise;
      return submit(command);
    });
    const fresh = api.chatGroup("group-2");
    fresh.chatGetHistory.mockResolvedValue({ sessionId: "fresh-beside-queued-source", messages: [] });
    fresh.chatNew.mockResolvedValue({ ok: true });

    await act(async () => { emitChatQueueRunning("main", true); });
    fireEvent.change(input, { target: { value: "Unacknowledged queued draft" } });
    fireEvent.keyDown(input, { key: "Enter", code: "Enter", altKey: true });
    expect(input).toHaveValue("");
    expect(api.chatQueueInput).toHaveBeenCalledWith(expect.objectContaining({ kind: "add" }), expect.objectContaining({ inputOrigin: "user-keyboard" }));
    await act(async () => { emitChatQueueRunning("main", false); });
    expect(source.queryByTestId("message-queue-row-text")).toBeNull();
    try {
      await act(async () => { fireEvent.click(app.getByTestId("sidebar-new-chat")); });
      expect(api.chatNew).not.toHaveBeenCalled();
      expect(fresh.chatNew).toHaveBeenCalledOnce();
    } finally {
      await act(async () => { pending.resolve(); });
    }
    expect(await source.findByText("Unacknowledged queued draft")).toBeInTheDocument();
  });

  it.each(["verified", "refused"])("settles an All Projects launch that is %s after a repeat", async (outcome) => {
    const { container, api } = await renderApp({
      hasApiKey: true,
      settings: { ...MOCK_DEFAULT_SETTINGS, system: { closeBehavior: "hide-to-tray", projectSelection: { kind: "all" } } },
      workspaceRoots: [{ path: "/ws", isDefault: true }, { path: "/proj-b", isDefault: false }],
    });
    const app = within(container);
    const body = within(document.body);
    const input = within(app.getByTestId("pane-cell:main")).getByTestId(TEST_IDS.composerTextarea);
    await waitFor(() => expect(input).toBeEnabled());
    fireEvent.change(input, { target: { value: "Existing draft" } });
    const verification = deferred<{ sessionId: string; messages: [] }>();
    const allocation = deferred<{ ok: false; error: string }>();
    const group = api.chatGroup("group-2");
    if (outcome === "verified") {
      group.chatNew.mockResolvedValue({ ok: true });
      group.chatGetHistory.mockReturnValueOnce(verification.promise);
    } else {
      group.chatNew.mockReturnValueOnce(allocation.promise);
    }
    const user = userEvent.setup();
    const launcher = app.getByTestId("sidebar-new-chat");
    await user.click(launcher);
    await user.click(await body.findByTestId("project-picker-project-proj-b"));
    expect(input).toHaveAttribute("readonly");
    await waitFor(() => expect(body.queryByTestId("project-picker")).toBeNull());
    await user.click(launcher);
    expect.soft(body.queryByTestId("project-picker")).toBeNull();

    if (outcome === "verified") {
      await act(async () => { verification.resolve({ sessionId: "verified-after-picker-repeat", messages: [] }); });
      expect(group.chatGroupRelease).not.toHaveBeenCalled();
      expect(within(app.getByTestId("pane-cell:group-2")).getByTestId(TEST_IDS.composerTextarea)).toHaveFocus();
    } else {
      await act(async () => { allocation.resolve({ ok: false, error: "project-not-allowed" }); });
      expect(group.chatGroupRelease).toHaveBeenCalledOnce();
      expect(input).toHaveFocus();
    }
    expect(group.chatNew).toHaveBeenCalledOnce();
    expect(input).not.toHaveAttribute("readonly");
    expect(input).toHaveValue("Existing draft");
  });

  it.each(["sidebar", "All Projects", "keyboard", "composer shortcut", "project row", "native menu", "composer selector"] as const)(
    "shares the pending request and restores refused focus from %s", async (entry) => {
      const allProjects = entry === "All Projects" || entry === "project row" || entry === "native menu";
      const { container, api, chooseNativeMenuCommand } = await renderApp({
        hasApiKey: true,
        nativeContextMenu: true,
        settings: {
          ...MOCK_DEFAULT_SETTINGS,
          system: { closeBehavior: "hide-to-tray", projectSelection: allProjects ? { kind: "all" } : { kind: "root", root: "/proj-b" } },
        },
        workspaceRoots: [{ path: "/ws", isDefault: true }, { path: "/proj-b", isDefault: false }],
      });
      const app = within(container);
      const body = within(document.body);
      const source = within(app.getByTestId("pane-cell:main"));
      const input = source.getByTestId<HTMLTextAreaElement>(TEST_IDS.composerTextarea);
      await waitFor(() => expect(input).toBeEnabled());
      fireEvent.change(input, { target: { value: "Keep this draft" } });
      const group = api.chatGroup("group-2");
      const allocation = deferred<{ ok: false; error: "project-not-allowed" }>();
      group.chatNew.mockReturnValueOnce(allocation.promise);
      const user = userEvent.setup();
      const launcher = app.getByTestId("sidebar-new-chat");
      const menu = () => app.getByTestId("sidebar-project-menu-proj-b");

      switch (entry) {
        case "sidebar":
          await user.click(launcher);
          break;
        case "All Projects":
          await user.click(launcher);
          await user.click(await body.findByTestId("project-picker-project-proj-b"));
          break;
        case "keyboard":
          launcher.focus();
          await user.keyboard("{Enter}");
          break;
        case "composer shortcut": {
          const label = t("commandActions.newChat");
          const draft = `Keep this draft /${label.split(" ")[0]}`;
          fireEvent.change(input, { target: { value: draft } });
          input.setSelectionRange(draft.length, draft.length);
          fireEvent.keyUp(input);
          const shortcutMenu = within(await body.findByTestId("inline-slash-menu"));
          const shortcut = await shortcutMenu.findByText(label);
          const index = shortcutMenu.getAllByRole("option").findIndex((option) => option.contains(shortcut));
          expect(index).toBeGreaterThanOrEqual(0);
          input.focus();
          await user.keyboard(`${"{ArrowDown}".repeat(index)}{Enter}`);
          break;
        }
        case "project row":
          await user.click(app.getByTestId("sidebar-project-new-proj-b"));
          break;
        case "native menu":
          await user.click(menu());
          await act(async () => { chooseNativeMenuCommand("project.new-chat"); });
          break;
        case "composer selector": {
          await user.click(source.getByTestId("composer-project-selector-trigger"));
          const named = body.getAllByTestId("composer-project-selector-item").find((item) => item.textContent !== "기본 프로젝트");
          if (!named) throw new Error("Missing named project item");
          await user.click(named);
          break;
        }
      }
      expect(group.chatNew).toHaveBeenCalledOnce();
      expect(input).toHaveAttribute("readonly");

      await user.click(launcher);
      if (allProjects) {
        expect(body.queryByTestId("project-picker")).toBeNull();
        await user.click(menu());
        await act(async () => { chooseNativeMenuCommand("project.new-chat"); });
      } else {
        expect(source.queryByTestId("composer-project-selector-trigger")).toBeNull();
      }
      expect(group.chatNew).toHaveBeenCalledOnce();
      expect(app.queryByTestId("pane-cell:group-2")).toBeNull();

      await act(async () => { allocation.resolve({ ok: false, error: "project-not-allowed" }); });
      expect(input).toHaveFocus();
      expect(input).not.toHaveAttribute("readonly");
      expect(input).toHaveValue(entry === "composer shortcut" ? "Keep this draft " : "Keep this draft");
      expect(group.chatGroupRelease).toHaveBeenCalledOnce();
    },
  );

  it("discards typing while opening beside a busy chat and sends only after verified focus", async () => {
    const { container, api, emitChatQueueRunning } = await renderApp({ hasApiKey: true, aveEnv: { isDev: true, isE2E: true } });
    const app = within(container);
    const sourcePane = app.getByTestId("pane-cell:main");
    const source = within(sourcePane);
    const sourceInput = source.getByTestId(TEST_IDS.composerTextarea);
    const launcher = app.getByTestId("sidebar-new-chat");
    const user = userEvent.setup();
    const held = deferred<{ ok: true }>();
    api.chatSend.mockReturnValueOnce(held.promise);
    await submitChatMessage(sourcePane, "Keep the source turn running");
    await act(async () => { emitChatQueueRunning("main", true); });
    await source.findByTestId("composer-cancel-button");
    await submitChatMessage(sourcePane, "Already queued in the source");
    const queuedRows = () => source.getAllByTestId("message-queue-row-text").map(row => row.textContent);
    expect(queuedRows()).toEqual(["Already queued in the source"]);

    const history = deferred<{ sessionId: string; messages: [] }>();
    const freshGroup = api.chatGroup("group-2");
    freshGroup.chatNew.mockResolvedValue({ ok: true });
    freshGroup.chatGetHistory.mockReturnValueOnce(history.promise);

    const draft = "Only for the new chat";
    launcher.focus();
    fireEvent.click(launcher);
    await user.keyboard(`${draft}{Enter}`);
    expect(app.queryByTestId("pane-cell:group-2")).toBeNull();
    expect(sourceInput).toHaveFocus();
    expect(sourceInput).toHaveAttribute("readonly");
    expect(sourceInput).toHaveAttribute("placeholder", "새 대화를 여는 중…");
    expect(sourceInput).toHaveValue("");
    expect(queuedRows()).toEqual(["Already queued in the source"]);

    await act(async () => { history.resolve({ sessionId: "fresh-beside-busy", messages: [] }); });
    const destination = within(app.getByTestId("pane-cell:group-2"));
    const destinationInput = destination.getByTestId(TEST_IDS.composerTextarea);
    expect(destinationInput).toHaveValue("");
    expect(destinationInput).toHaveFocus();
    await user.keyboard("Verified destination only{Enter}");
    expect(sourceInput).toHaveValue("");
    expect(queuedRows()).toEqual(["Already queued in the source"]);
    expect(api.chatSend.mock.calls.filter(([input]) => input !== "Verified destination only")).toHaveLength(1);
    expect(freshGroup.chatSend).toHaveBeenCalledOnce();
    expect(freshGroup.chatSend.mock.lastCall?.[0]).toBe("Verified destination only");
    expect(freshGroup.chatSend.mock.lastCall?.[5]).toMatchObject({ expectedSessionId: "fresh-beside-busy" });
    await act(async () => { held.resolve({ ok: true }); });
  });

  it("opens and focuses one fresh tile after a double-click with three busy chats", async () => {
    const { container, api, emitChatQueueRunning } = await renderApp({ hasApiKey: true });
    const app = within(container);
    const tiles = await splitIntoNTiles(container, 3);
    const held = deferred<{ ok: true }>();
    for (const tile of tiles) {
      await focusTile(tile);
      api.chatSend.mockReturnValueOnce(held.promise);
      await submitChatMessage(tile.element, `Hold ${tile.chatGroupId}`);
      await act(async () => { emitChatQueueRunning(tile.chatGroupId, true); });
      expect(within(tile.element).getByTestId("composer-cancel-button")).toBeVisible();
    }
    const history = deferred<{ sessionId: string; messages: [] }>();
    const destination = api.chatGroup("group-4");
    destination.chatNew.mockResolvedValue({ ok: true });
    destination.chatGetHistory.mockReturnValueOnce(history.promise);
    api.chatGroup.mockClear();

    await userEvent.setup().dblClick(app.getByTestId("sidebar-new-chat"));
    expect(app.getAllByTestId(/^pane-cell:/)).toHaveLength(3);
    expect(destination.chatNew).toHaveBeenCalledOnce();
    expect(destination.chatGetHistory).toHaveBeenCalledOnce();
    expect(api.chatGroup.mock.calls).toEqual([["group-4"]]);

    await act(async () => { history.resolve({ sessionId: "verified-after-double-click", messages: [] }); });
    const fresh = within(app.getByTestId("pane-cell:group-4")).getByTestId(TEST_IDS.composerTextarea);
    expect(fresh).toHaveFocus();
    expect(destination.chatGroupRelease).not.toHaveBeenCalled();
    await act(async () => { held.resolve({ ok: true }); });
  });

  it("discards activation-time input on refusal and keeps the source queue usable", async () => {
    const { container, api, emitChatQueueRunning } = await renderApp({ hasApiKey: true, aveEnv: { isDev: true, isE2E: true } });
    const app = within(container);
    const pane = app.getByTestId("pane-cell:main");
    const source = within(pane);
    const input = source.getByTestId(TEST_IDS.composerTextarea);
    const launcher = app.getByTestId("sidebar-new-chat");
    const destination = api.chatGroup("group-2");
    const turn = deferred<{ ok: true }>();
    const allocation = deferred<{ ok: false; error: string }>();
    api.chatSend.mockReturnValueOnce(turn.promise);
    destination.chatNew.mockReturnValueOnce(allocation.promise);
    await submitChatMessage(pane, "Source is working");
    await act(async () => { emitChatQueueRunning("main", true); });
    await submitChatMessage(pane, "Already queued");
    const queuedRows = () => source.getAllByTestId("message-queue-row-text").map(row => row.textContent);
    launcher.focus();
    await act(async () => {
      fireEvent.click(launcher);
      fireEvent.change(input, { target: { value: "Discard immediately" } });
      fireEvent.keyDown(input, { key: "Enter" });
      fireEvent.click(launcher);
    });
    expect(destination.chatNew).toHaveBeenCalledOnce();
    expect(input).toHaveFocus();
    expect(input).toHaveAttribute("readonly");
    expect(input).toHaveValue("");
    expect(queuedRows()).toEqual(["Already queued"]);
    await act(async () => { allocation.resolve({ ok: false, error: "project-not-allowed" }); });
    expect(input).toHaveFocus();
    expect(input).not.toHaveAttribute("readonly");
    const user = userEvent.setup();
    await user.keyboard("{Enter}");
    expect(queuedRows()).toEqual(["Already queued"]);
    expect(api.chatSend).toHaveBeenCalledOnce();
    await user.keyboard("Fresh source draft{Enter}");
    expect(queuedRows()).toEqual(["Already queued", "Fresh source draft"]);
    await act(async () => { turn.resolve({ ok: true }); });
  });

  const imageClipboard = () => {
    const image = new File(["image bytes"], "clipboard.png", { type: "image/png" });
    return { files: [], items: [{ kind: "file", type: image.type, getAsFile: () => image }], getData: () => "" };
  };
  const savedClipboardImage = {
    ok: true, path: "/tmp/ave-clipboard.png", dataUrl: "data:image/png;base64,aW1hZ2U=",
    width: 10, height: 10, bytes: 5, mimeType: "image/png",
  };

  it("keeps composition and image paste out of the beside gate", async () => {
    const { container, api } = await renderApp({ hasApiKey: true });
    const app = within(container);
    const pane = app.getByTestId("pane-cell:main");
    const source = within(pane);
    const input = source.getByTestId(TEST_IDS.composerTextarea);
    const launcher = app.getByTestId("sidebar-new-chat");
    const turn = deferred<{ ok: true }>();
    const verification = deferred<{ sessionId: string; messages: [] }>();
    api.chatSend.mockReturnValueOnce(turn.promise);
    const save = vi.fn(async () => savedClipboardImage);
    Object.assign(window.ave, { attach: { ...window.ave.attach, release: vi.fn(async () => ({ ok: true })), saveClipboardImage: save } });
    await submitChatMessage(pane, "Keep the source active");
    const destination = api.chatGroup("group-2");
    destination.chatGetHistory.mockReturnValueOnce(verification.promise);
    await act(async () => { fireEvent.click(launcher); });
    const clipboardData = imageClipboard();
    expect(input).toHaveFocus();
    expect(input).toHaveAttribute("readonly");
    expect(input).toHaveAccessibleName(t("composer.inputLabel"));
    await act(async () => {
      fireEvent.compositionStart(input);
      fireEvent.change(input, { target: { value: "입력" } });
      fireEvent.paste(input, { clipboardData });
      fireEvent.compositionEnd(input, { data: "입력" });
    });
    expect(save).not.toHaveBeenCalled();
    expect(input).toHaveValue("");
    expect(source.getByTestId(TEST_IDS.composerTextarea)).toBe(input);
    await act(async () => { verification.resolve({ sessionId: "verified-after-composition", messages: [] }); });
    const fresh = within(app.getByTestId("pane-cell:group-2")).getByTestId(TEST_IDS.composerTextarea);
    expect(fresh).toHaveFocus();
    expect(fresh).toHaveValue("");
    fireEvent.paste(fresh, { clipboardData });
    await waitFor(() => expect(fresh).toHaveValue("[Image #1] "));
    expect(save).toHaveBeenCalledOnce();
    expect(input).toHaveValue("");
    await act(async () => { turn.resolve({ ok: true }); });
  });

  it("leaves an active source composition in place when New Chat is invoked", async () => {
    const { container, api } = await renderApp({ hasApiKey: true });
    const app = within(container);
    const input = app.getByTestId(TEST_IDS.composerTextarea);
    await waitFor(() => expect(input).toBeEnabled());
    input.focus();
    fireEvent.compositionStart(input);
    await act(async () => { fireEvent.click(app.getByTestId("sidebar-new-chat")); });
    expect(input).toHaveFocus();
    expect(input).not.toHaveAttribute("readonly");
    expect(input).toHaveValue("");
    expect(api.chatNew).not.toHaveBeenCalled();
    expect(api.chatGroup).not.toHaveBeenCalled();
    fireEvent.compositionEnd(input, { data: "완료" });
  });

  it.each(["", "Keep my source draft"])("keeps a pending clipboard image on its original session with draft %j", async (draft) => {
    const { container, api } = await renderApp({ hasApiKey: true });
    const app = within(container);
    const source = within(app.getByTestId("pane-cell:main"));
    const input = source.getByTestId<HTMLTextAreaElement>(TEST_IDS.composerTextarea);
    await waitFor(() => expect(input).toBeEnabled());
    const saved = deferred<typeof savedClipboardImage>();
    const save = vi.fn(() => saved.promise);
    Object.assign(window.ave, { attach: { ...window.ave.attach, release: vi.fn(async () => ({ ok: true })), saveClipboardImage: save } });
    fireEvent.paste(input, { clipboardData: imageClipboard() });
    await waitFor(() => expect(save).toHaveBeenCalledOnce());
    fireEvent.change(input, { target: { value: draft } });
    input.setSelectionRange(draft.length, draft.length);
    const verification = deferred<{ sessionId: string; messages: [] }>();
    const destination = api.chatGroup("group-2");
    destination.chatNew.mockResolvedValue({ ok: true });
    destination.chatGetHistory.mockReturnValueOnce(verification.promise);
    await act(async () => { fireEvent.click(app.getByTestId("sidebar-new-chat")); });
    expect(api.chatNew).not.toHaveBeenCalled();
    expect(destination.chatNew).toHaveBeenCalledOnce();
    await act(async () => { saved.resolve(savedClipboardImage); });
    expect(input).toHaveValue(`${draft}[Image #1] `);
    expect(input).toHaveAttribute("readonly");
    await act(async () => { verification.resolve({ sessionId: "fresh-after-image", messages: [] }); });
    const fresh = within(app.getByTestId("pane-cell:group-2")).getByTestId(TEST_IDS.composerTextarea);
    expect(fresh).toHaveFocus();
    expect(fresh).toHaveValue("");
    expect(input).toHaveValue(`${draft}[Image #1] `);
  });

  it("keeps draft text typed during verification and sends it only to the new session", async () => {
    const { container, api } = await renderApp({
      hasApiKey: true,
      history: { sessionId: MOCK_DEFAULT_SESSION_ID, messages: [{ index: 0, role: "user", content: "Original chat" }] },
    });
    const chat = within(container);
    await chat.findByText("Original chat");
    const history = deferred<{ sessionId: string; messages: [] }>();
    api.chatGetHistory.mockReturnValueOnce(history.promise);
    await act(async () => { fireEvent.click(chat.getByTestId("sidebar-new-chat")); });

    const textarea = chat.getByTestId(TEST_IDS.composerTextarea);
    const draft = "This belongs to the next chat";
    expect(textarea).toBeEnabled();
    fireEvent.change(textarea, { target: { value: draft } });
    await act(async () => { fireEvent.keyDown(textarea, { key: "Enter", code: "Enter" }); });
    expect(chat.getByTestId("composer-send-button")).toBeDisabled();
    expect(api.chatSend).not.toHaveBeenCalled();

    await act(async () => { history.resolve({ sessionId: "fresh-draft-session", messages: [] }); });
    expect(textarea).toHaveValue(draft);
    await waitFor(() => expect(textarea).toHaveFocus());
    await act(async () => { fireEvent.click(chat.getByTestId("composer-send-button")); });
    expect(api.chatSend).toHaveBeenCalledOnce();
    expect(api.chatSend.mock.lastCall?.[0]).toBe(draft);
    expect(api.chatSend.mock.lastCall?.[5]).toMatchObject({ expectedSessionId: "fresh-draft-session" });
  });

  it("reconciles a lost reset reply without applying its opening draft", async () => {
    const { container, api } = await renderApp({
      hasApiKey: true,
      history: { sessionId: MOCK_DEFAULT_SESSION_ID, messages: [{ index: 0, role: "user", content: "Before the uncertain reset" }] },
    });
    const app = within(container);
    await app.findByText("Before the uncertain reset");
    const { requestNewChatDraft } = await import("../chat-draft-request.js");
    api.chatNew.mockRejectedValueOnce(new Error("Reset reply lost"));
    api.chatGetHistory.mockResolvedValueOnce({ sessionId: "reconciled-after-lost-reply", messages: [] });
    await act(async () => { requestNewChatDraft("Opening reserved for a verified reset"); });
    const pane = app.getByTestId("pane-cell:main");
    const primary = within(pane);
    expect(primary.getByTestId("status-toast")).toBeVisible();
    expect(primary.getByTestId(TEST_IDS.composerTextarea)).toHaveValue("");
    expect(primary.getByTestId(TEST_IDS.composerTextarea)).toHaveFocus();
    expect(primary.queryByText("Before the uncertain reset")).toBeNull();
    expect(api.chatNew).toHaveBeenCalledOnce();
    await submitChatMessage(pane, "Send to the reconciled binding");
    expect(api.chatSend.mock.lastCall?.[5]).toMatchObject({ expectedSessionId: "reconciled-after-lost-reply" });
  });

  it("keeps a file dropped before New Chat while the drop settles during verification", async () => {
    const { container, api } = await renderApp({ hasApiKey: true });
    const chat = within(container);
    const file = { path: "/tmp/review-notes.txt", name: "review-notes.txt", ext: ".txt", bytes: 8, isImage: false };
    const redemption = deferred<{ ok: true; files: typeof file[] }>();
    const attach = {
      redeemDrop: vi.fn(() => redemption.promise),
      release: vi.fn(async () => ({ ok: true })),
    };
    Object.assign(window.ave, { attach });
    vi.stubGlobal("aveDrop", { prepareFileDrop: vi.fn(async () => ({ ok: true, token: "review-token", rejected: [] })) });
    await waitFor(() => expect(chat.getByTestId("iab-attach-button")).toBeEnabled());
    const primary = within(chat.getByTestId("pane-cell:main"));
    const textarea = primary.getByTestId(TEST_IDS.composerTextarea);
    await act(async () => { fireEvent.paste(textarea, { clipboardData: { files: [new File(["notes"], file.name)], items: [], getData: () => "" } }); });
    expect(attach.redeemDrop).toHaveBeenCalledOnce();
    const history = deferred<{ sessionId: string; messages: [] }>();
    api.chatGetHistory.mockReturnValueOnce(history.promise);
    const freshGroup = api.chatGroup("group-2");
    freshGroup.chatGetHistory.mockReturnValueOnce(history.promise);
    await act(async () => { fireEvent.click(chat.getByTestId("sidebar-new-chat")); });
    await act(async () => { redemption.resolve({ ok: true, files: [file] }); });
    expect(primary.getByTestId("attachment-chip")).toBeVisible();
    await act(async () => { history.resolve({ sessionId: "fresh-after-pending-file", messages: [] }); });
    expect(primary.getByTestId("attachment-chip")).toBeVisible();
    expect(attach.release).not.toHaveBeenCalledWith([file.path]);
    expect(chat.getByTestId("pane-cell:group-2")).toBeVisible();
  });

  it("retries confirmation without creating another chat when live history remains stale", async () => {
    const { container, api } = await renderApp({
      hasApiKey: true,
      history: { sessionId: MOCK_DEFAULT_SESSION_ID, messages: [{ index: 0, role: "user", content: "Original conversation" }] },
    });
    const chat = within(container);
    await chat.findByText("Original conversation");
    const launcher = chat.getByTestId("sidebar-new-chat");
    await act(async () => { fireEvent.click(launcher); });
    expect(chat.getByTestId("status-toast-message")).toHaveTextContent(t("app.newChatVerificationFailed"));
    const textarea = chat.getByTestId(TEST_IDS.composerTextarea);
    fireEvent.change(textarea, { target: { value: "Keep this draft through retry" } });
    expect(chat.getByTestId("composer-send-button")).toBeDisabled();

    api.chatGetHistory.mockResolvedValue({ sessionId: "fresh-after-retry", messages: [] });
    await act(async () => { fireEvent.click(chat.getByTestId("status-toast-action")); });
    expect(api.chatNew).toHaveBeenCalledOnce();
    expect(chat.queryByTestId("status-toast")).toBeNull();
    expect(textarea).toHaveValue("Keep this draft through retry");
    expect(chat.getByTestId("composer-send-button")).toBeEnabled();
    expect(api.chatSend).not.toHaveBeenCalled();
  });

  it("keeps New Chat usable across completed turns, refuses four busy panes visibly and recovers", async () => {
    const { container, api, emitChatQueueRunning, emitChatStream } = await renderApp({
      hasApiKey: true,
      history: { sessionId: MOCK_DEFAULT_SESSION_ID, messages: [{ index: 0, role: "user", content: "Original conversation" }] },
    });
    const app = within(container);
    await app.findByText("Original conversation");
    const launcher = app.getByTestId("sidebar-new-chat");
    const launch = async () => { await act(async () => { fireEvent.click(launcher); }); };
    const send = async (pane: HTMLElement, input: string) => {
      const composer = within(pane);
      fireEvent.change(composer.getByTestId(TEST_IDS.composerTextarea), { target: { value: input } });
      await act(async () => { fireEvent.click(composer.getByTestId("composer-send-button")); });
    };
    const finishTurns = async () => { await act(async () => { emitChatStream({ type: "done" }); }); };
    const primary = within(container).getByTestId("pane-cell:main");
    for (let version = 1; version <= 10; version += 1) {
      const id = `sequential-${version}`;
      api.chatGetHistory.mockResolvedValue({ sessionId: id, messages: [] });
      await launch();
      await send(primary, `Message ${version}`);
      expect(api.chatSend.mock.lastCall?.[5]).toMatchObject({ expectedSessionId: id });
      await finishTurns();
    }
    expect(api.chatGroup).not.toHaveBeenCalled();

    const [idle, ...busy] = await splitIntoNTiles(container, 4);
    if (!idle) throw new Error("Primary pane missing");
    const held = deferred<{ ok: true }>();
    for (const tile of busy) {
      await focusTile(tile);
      api.chatSend.mockReturnValueOnce(held.promise);
      await send(tile.element, `Hold ${tile.chatGroupId}`);
      await act(async () => { emitChatQueueRunning(tile.chatGroupId, true); });
    }
    api.chatGetHistory.mockResolvedValue({ sessionId: "fresh-with-three-busy", messages: [] });
    await launch();
    expect(within(idle.element).getByTestId("pane")).toHaveAttribute("data-focused", "true");
    expect(api.chatNew.mock.lastCall?.[1]).toEqual({ preserveResumeTarget: true });
    for (const tile of busy) expect(within(tile.element).getByTestId("composer-cancel-button")).toBeVisible();

    api.chatSend.mockReturnValueOnce(held.promise);
    await send(idle.element, "Make the fourth chat busy");
    await act(async () => { emitChatQueueRunning("main", true, "fresh-with-three-busy"); });
    const calls = api.chatNew.mock.calls.length;
    const user = userEvent.setup();
    launcher.focus();
    await user.keyboard("{Enter}");
    const current = within(idle.element);
    expect(current.getByTestId("status-toast")).toBeVisible();
    expect(current.getByTestId("status-toast-message")).toHaveTextContent(t("app.newChatAllSlotsBusy", { count: 4 }));
    expect(current.getByTestId("pane")).toHaveAttribute("data-focused", "true");
    expect(current.getByTestId("composer-cancel-button")).toBeVisible();
    expect(api.chatNew).toHaveBeenCalledTimes(calls);
    const sourceInput = current.getByTestId(TEST_IDS.composerTextarea);
    expect(sourceInput).toHaveFocus();
    expect(app.getByTestId("notification-bell")).toHaveAccessibleName(/알림 1개$/);
    await user.keyboard(" x");
    expect(sourceInput).toHaveValue(" x");
    expect(app.getByTestId("notification-bell")).toHaveAccessibleName(/알림 1개$/);
    expect(api.chatNew).toHaveBeenCalledTimes(calls);
    fireEvent.change(sourceInput, { target: { value: "" } });
    await act(async () => { fireEvent.click(current.getByTestId("status-toast-dismiss")); });
    expect(current.queryByTestId("status-toast")).toBeNull();
    expect(current.getByTestId(TEST_IDS.composerTextarea)).toHaveFocus();

    await launch();
    expect(current.getByTestId("status-toast")).toBeVisible();
    await act(async () => { held.resolve({ ok: true }); });
    await finishTurns();
    await act(async () => {
      for (const tile of [idle, ...busy]) emitChatQueueRunning(tile.chatGroupId, false);
    });
    expect(current.queryByTestId("status-toast")).toBeNull();
    api.chatGetHistory.mockResolvedValue({ sessionId: "fresh-after-all-turns", messages: [] });
    await launch();
    await send(idle.element, "Send after capacity recovers");
    expect(api.chatSend.mock.lastCall?.[5]).toMatchObject({ expectedSessionId: "fresh-after-all-turns" });
  });

  it("reopens the idle primary loop if three other panes are busy and the primary pane is closed", async () => {
    const { container, api, emitChatQueueRunning } = await renderApp({ hasApiKey: true });
    const [primary, ...busy] = await splitIntoNTiles(container, 4);
    if (!primary) throw new Error("Primary tile missing");
    const held = deferred<{ ok: true }>();
    for (const tile of busy) {
      api.chatSend.mockReturnValueOnce(held.promise);
      await submitChatMessage(tile.element, `Hold ${tile.chatGroupId}`);
      await act(async () => { emitChatQueueRunning(tile.chatGroupId, true); });
    }
    await act(async () => { fireEvent.click(within(primary.element).getByTestId("pane-close")); });
    const source = busy.at(-1);
    if (!source) throw new Error("Busy tile missing");
    await focusTile(source);

    api.chatGroup("group-5").chatNew.mockResolvedValue({ ok: false, error: "chat-group-limit-reached" });
    api.chatGetHistory.mockResolvedValueOnce({ sessionId: "retained-primary", messages: [] });
    api.chatGetHistory.mockResolvedValue({ sessionId: "reopened-primary", messages: [] });
    await act(async () => { fireEvent.click(within(container).getByTestId("sidebar-new-chat")); });

    const reopened = within(container).getByTestId("pane-cell:main");
    expect(within(reopened).getByTestId("pane")).toHaveAttribute("data-focused", "true");
    for (const tile of busy) expect(within(tile.element).getByTestId("composer-cancel-button")).toBeVisible();
    await submitChatMessage(reopened, "Send to the reopened slot");
    expect(api.chatSend.mock.lastCall?.[5]).toMatchObject({ expectedSessionId: "reopened-primary" });
    await act(async () => { held.resolve({ ok: true }); });
  });

  it("chooses another destination when a hidden spare holds queued input", async () => {
    const { container, api } = await renderApp({ hasApiKey: true });
    const [spare, busy] = await splitIntoNTiles(container, 2);
    if (!spare || !busy) throw new Error("Expected a spare and a busy pane");
    await act(async () => {
      const snapshot = await api.chatQueueInput({ kind: "snapshot" });
      if (!snapshot.ok) throw new Error("Primary queue unavailable");
      expect(await api.chatQueueInput({
        kind: "add", mode: "queue", text: "Keep this queued message with the spare", generation: snapshot.snapshot.generation,
      })).toMatchObject({ ok: true });
    });
    const held = deferred<{ ok: true }>();
    api.chatSend.mockReturnValueOnce(held.promise);
    await submitChatMessage(busy.element, "Hold the second pane");
    await toggleTileMaximized(busy);
    const next = api.chatGroup("group-3");
    next.chatNew.mockResolvedValue({ ok: true });

    await act(async () => { fireEvent.click(within(container).getByTestId("sidebar-new-chat")); });
    expect(api.chatNew).not.toHaveBeenCalled();
    expect(next.chatNew).toHaveBeenCalledOnce();
    expect(within(container).getByTestId("pane-cell:group-3")).toBeVisible();
    expect(within(spare.element).getByTestId("message-queue-row-text")).toHaveTextContent("Keep this queued message with the spare");
    await act(async () => { held.resolve({ ok: true }); });
  });

  it("leaves a rejected hidden spare and the focused running chat where they were", async () => {
    const previous = "History in the spare";
    const { container, api, emitChatQueueRunning } = await renderApp({
      hasApiKey: true,
      history: { sessionId: MOCK_DEFAULT_SESSION_ID, messages: [{ index: 0, role: "user", content: previous }] },
    });
    const [spare, busy] = await splitIntoNTiles(container, 2);
    if (!spare || !busy) throw new Error("Expected both panes");
    const held = deferred<{ ok: true }>();
    api.chatSend.mockReturnValueOnce(held.promise);
    const active = within(busy.element);
    fireEvent.change(active.getByTestId(TEST_IDS.composerTextarea), { target: { value: "Keep running" } });
    await act(async () => { fireEvent.click(active.getByTestId("composer-send-button")); });
    await act(async () => { emitChatQueueRunning(busy.chatGroupId, true); });
    await toggleTileMaximized(busy);

    const create = deferred<{ ok: false; error: string }>();
    api.chatNew.mockReturnValueOnce(create.promise);
    await act(async () => { fireEvent.click(within(container).getByTestId("sidebar-new-chat")); });
    expect(active.getByTestId("pane")).toHaveAttribute("data-focused", "true");
    expect(spare.element).not.toBeVisible();
    expect(active.getByTestId(TEST_IDS.composerTextarea)).toHaveAttribute("readonly");

    await act(async () => { create.resolve({ ok: false, error: "project-not-allowed" }); });
    expect(active.getByTestId("status-toast")).toBeVisible();
    expect(active.getByTestId(TEST_IDS.composerTextarea)).toBeEnabled();
    expect(active.getByTestId("pane")).toHaveAttribute("data-focused", "true");
    expect(active.getByTestId("composer-cancel-button")).toBeVisible();
    expect(within(spare.element).getByText(previous)).toBeInTheDocument();
    expect(spare.element).not.toBeVisible();
    await act(async () => { held.resolve({ ok: true }); });
  });

  it("cancels a pending reveal when a sidebar navigation takes ownership", async () => {
    const other = "selected-while-new-chat-pending";
    const { container, api } = await renderApp({
      hasApiKey: true,
      sessions: [{ id: other, title: "Other", modifiedAt: new Date(2026, 0, 1).toISOString() }],
      historyBySession: { [other]: { sessionId: other, messages: [{ index: 0, role: "user", content: "Selected conversation" }] } },
    });
    const app = within(container);
    const source = within(app.getByTestId("pane-cell:main"));
    const input = source.getByTestId(TEST_IDS.composerTextarea);
    fireEvent.change(input, { target: { value: "Keep in the original session" } });
    const destination = api.chatGroup("group-2");
    const verification = deferred<{ sessionId: string; messages: [] }>();
    destination.chatGetHistory.mockReturnValueOnce(verification.promise);
    await act(async () => { fireEvent.click(app.getByTestId("sidebar-new-chat")); });
    expect(input).toHaveAttribute("readonly");
    await act(async () => { fireEvent.click(app.getByTestId(`sidebar-session-${other}`)); });
    await app.findByText("Selected conversation");
    await act(async () => { verification.resolve({ sessionId: "unrevealed-session", messages: [] }); });
    expect(app.queryByTestId("pane-cell:group-2")).toBeNull();
    expect(destination.chatGroupRelease).toHaveBeenCalledOnce();
    expect(input).not.toHaveAttribute("readonly");
  });

  it("unlocks the current draft when the host refuses New Chat", async () => {
    const { container, api } = await renderApp({
      hasApiKey: true,
      history: { sessionId: MOCK_DEFAULT_SESSION_ID, messages: [{ index: 0, role: "user", content: "Current conversation" }] },
    });
    await waitFor(() => expect(container.textContent).toContain("Current conversation"));
    const textarea = () => within(container).getByTestId(TEST_IDS.composerTextarea);
    fireEvent.change(textarea(), { target: { value: "An unsent draft" } });

    const create = deferred<{ ok: false; error: string }>();
    api.chatGroup("group-2").chatNew.mockReturnValueOnce(create.promise);
    await act(async () => { fireEvent.click(within(container).getByTestId("sidebar-new-chat")); });
    expect(textarea()).toHaveAttribute("readonly");

    await act(async () => { create.resolve({ ok: false, error: "project-not-allowed" }); });
    expect(container.textContent).toContain("Current conversation");
    expect(textarea()).not.toHaveAttribute("readonly");
    expect(textarea()).toHaveFocus();
    expect(textarea()).toHaveValue("An unsent draft");
    expect(within(container).getByTestId("composer-send-button")).toBeEnabled();
  });

  it("does not reconstruct sub-agent rows from loaded parent history", async () => {
    const now = new Date().toISOString();
    const { container } = await renderApp({
      currentSession: "subagent-session",
      mainActiveState: {
        mainActiveSessionId: "subagent-session",
        mainActiveMode: "resume",
        updatedAt: now,
      },
      history: {
        sessionId: "subagent-session",
        messages: [
          { index: 0, role: "user", content: "서브에이전트 히스토리 확인" },
          {
            index: 1,
            role: "assistant",
            content: "",
            thought: "검색 서브에이전트를 실행합니다.",
            toolCalls: [
              {
                id: "spawn-tool-1",
                name: "agent_spawn",
                input: { title: "인덱서 조사", instructions: "관련 파일을 찾아줘" },
              },
            ],
          },
          {
            index: 2,
            role: "tool_result",
            toolUseId: "spawn-tool-1",
            toolName: "agent_spawn",
            content: JSON.stringify({ summary: "관련 파일 3개 확인", toolCallCount: 4, turnCount: 2 }),
          },
          { index: 3, role: "assistant", content: "서브에이전트 실행이 완료되었습니다." },
        ],
      },
    });

    await waitFor(() => {
      expect(container.textContent).toContain("서브에이전트 실행이 완료되었습니다.");
    });

    // Parent transcript history is not a sub-agent SOT. The normal WorkGroup remains visible, but the sub-agent rail is
    // populated only by live agent-spawn events from the current runtime.
    const workGroupToggle = await waitFor(() => {
      const button = container.querySelector('[data-testid="work-group"] button') as HTMLButtonElement | null;
      expect(button).not.toBeNull();
      return button!;
    });
    await act(async () => {
      fireEvent.click(workGroupToggle);
    });
    expect(container.querySelector('[data-testid="chat-side-panel-subagent-viewer"]')).toBeNull();

    await act(async () => {
      fireEvent.click(container.querySelector(testIdSelector(TEST_IDS.panePanelToggle))!);
    });
    const subagentLauncher = await waitFor(() => {
      const button = container.querySelector('[data-testid="chat-side-panel-launcher-subagent"]') as HTMLButtonElement | null;
      expect(button).not.toBeNull();
      return button!;
    });
    await act(async () => {
      fireEvent.click(subagentLauncher);
    });
    await waitFor(() => {
      expect(container.querySelector('[data-testid="chat-side-panel-subagent-viewer"]')).toBeNull();
      expect(container.querySelector('[data-testid="chat-side-panel-subagent-empty"]')).not.toBeNull();
      expect(container.textContent).not.toContain("인덱서 조사");
    });
  });

  it("clears draft attachment preview artifacts when switching sessions", async () => {
    const now = new Date().toISOString();
    const { container, api } = await renderApp({
      currentSession: "session-a",
      sessions: [
        { id: "session-a", modifiedAt: now, title: "Session A" },
        { id: "session-b", modifiedAt: now, title: "Session B" },
      ],
      mainActiveState: {
        mainActiveSessionId: "session-a",
        mainActiveMode: "resume",
        updatedAt: now,
      },
      history: {
        sessionId: "session-a",
        messages: [
          { index: 0, role: "user", content: "A 질문" },
          { index: 1, role: "assistant", content: "A 답변" },
        ],
      },
      historyBySession: {
        "session-b": {
          messages: [
            { index: 0, role: "user", content: "B 질문" },
            { index: 1, role: "assistant", content: "B 답변" },
          ],
        },
      },
    });
    const ave = window.ave as unknown as {
      attach: {
        openFile: ReturnType<typeof vi.fn>;
        readImage: ReturnType<typeof vi.fn>;
        saveClipboardImage: ReturnType<typeof vi.fn>;
        openExternal: ReturnType<typeof vi.fn>;
        release: ReturnType<typeof vi.fn>;
      };
    };
    ave.attach = {
      release: vi.fn(async () => ({ ok: true })),
      openFile: vi.fn(async () => ({
        canceled: false,
        rejected: [],
        files: [
          {
            path: "C:\\workspace\\draft-only.md",
            name: "draft-only.md",
            ext: "md",
            bytes: 512,
            isImage: false,
          },
        ],
      })),
      readImage: vi.fn(async () => ({ ok: false, error: "not image" })),
      saveClipboardImage: vi.fn(async () => ({ ok: false })),
      openExternal: vi.fn(async () => ({ ok: true })),
    };

    await waitFor(() => {
      expect(container.textContent).toContain("A 답변");
      expect(container.querySelector('[data-testid="chat-preview-rail"]')).toBeNull();
    });

    await act(async () => {
      fireEvent.click(container.querySelector('[data-testid="iab-attach-button"]')!);
    });

    await waitFor(() => {
      expect(container.textContent).toContain("[File #1]");
      expect(container.querySelector(testIdSelector(TEST_IDS.panePanelToggle))).not.toBeNull();
    });

    await act(async () => {
      fireEvent.click(container.querySelector(testIdSelector(TEST_IDS.panePanelToggle))!);
    });

    await waitFor(() => {
      expect(container.querySelector('[data-testid="chat-preview-rail"]')).not.toBeNull();
    });
    // Content-driven tabs: open the file-browser tab from the launcher to view the draft attachment in the file tree.
    await act(async () => {
      fireEvent.click(container.querySelector('[data-testid="chat-side-panel-launcher-file-browser"]')!);
    });
    await waitFor(() => {
      expect(container.textContent).toContain("draft-only.md");
    });

    const sessionButton = await waitFor(() => {
      const button = Array.from(document.querySelectorAll("button")).find((el) =>
        el.textContent?.includes("Session B"),
      ) as HTMLButtonElement | undefined;
      expect(button).toBeTruthy();
      return button!;
    });

    await act(async () => {
      fireEvent.click(sessionButton);
    });

    await waitFor(() => {
      expect(api.chatSessionHistory).toHaveBeenCalledWith("session-b");
      expect(container.textContent).toContain("B 답변");
      expect(container.querySelector('[data-testid="attachment-chip"]')).toBeNull();
      expect(container.querySelector('[data-testid="attachment-chip-collapsed"]')).toBeNull();
      expect(container.textContent).not.toContain("draft-only.md");
    });
  });

  it("keeps overlay-import tool and final assistant output in the normal chat flow", async () => {
    // Plugin cards are addressed to the Suggestions conversation; it is the one open here.
    const { container, api, emitOverlayShow, emitChatStream } = await renderApp({ hasApiKey: true, currentSession: SUGGESTIONS_SESSION_ID });
    await act(async () => {
      emitOverlayShow({
        id: "plugin:meeting:trigger-1",
        source: { kind: "plugin", pluginId: "meeting", eventId: "trigger-1" },
        title: "meeting-summary",
        summary: "**회의 요약**\n- 액션 확인",
        running: false,
        primaryActionLabel: "확인하기",
        pendingPrompt:
          '<imported-from-proactive source="overlay:meeting-summary">\n회의 요약을 확인해줘\n</imported-from-proactive>',
        createdAt: new Date().toISOString(),
      });
    });

    await waitFor(() => {
      expect(container.textContent).toContain("회의 요약");
      expect(container.querySelector("[data-testid=\"overlay-card-primary-action\"]")).not.toBeNull();
    });

    await act(async () => {
      fireEvent.click(container.querySelector("[data-testid=\"overlay-card-primary-action\"]")!);
    });

    await waitFor(() => {
      expect(api.chatSend).toHaveBeenCalledWith(
        expect.stringContaining("회의 요약을 확인해줘"),
        expect.any(Array),
        "plugin-emitted",
        undefined,
        undefined,
        { expectedSessionId: expect.any(String) },
      );
      // The accepted turn's card shows the staged prompt it ran, as a reload does.
      expect(container.textContent).toContain("overlay:meeting-summary");
      expect(container.textContent).toContain("회의 요약을 확인해줘");
    });

    await act(async () => {
      emitChatStream({ type: "tool_start", name: "meeting_transcript", groupId: "g1", toolUseId: "t1" });
      emitChatStream({
        type: "tool_end",
        name: "meeting_transcript",
        groupId: "g1",
        toolUseId: "t1",
        result: "__meeting_transcript__",
        isError: false,
      });
      emitChatStream({ type: "text_delta", text: "후속 안내입니다" });
      emitChatStream({
        type: "assistant_round",
        text: "후속 안내입니다",
        thought: "",
        stopReason: "end_turn",
        hasToolCalls: false,
      });
      emitChatStream({ type: "done" });
    });

    await waitFor(() => {
      expect(container.textContent).toContain("작업 완료");
      expect(container.textContent).toContain("후속 안내입니다");
      expect(container.textContent).not.toContain("__meeting_transcript__");
    });
  });

  it("treats overlay imports after an existing chat as a separate turn boundary", async () => {
    // Plugin cards are addressed to the Suggestions conversation; it is the one open here.
    const { container, api, emitOverlayShow, emitChatStream } = await renderApp({ hasApiKey: true, currentSession: SUGGESTIONS_SESSION_ID });
    await submitChatMessage(container, "첫 질문");
    await act(async () => {
      emitChatStream({ type: "text_delta", text: "첫 최종 답변" });
      emitChatStream({
        type: "assistant_round",
        text: "첫 최종 답변",
        thought: "",
        stopReason: "end_turn",
        hasToolCalls: false,
      });
      emitChatStream({
        type: "turn_summary",
        turnDurationMs: 1000,
        toolCount: 0,
        cumulativeToolMs: 0,
        tokensIn: 100,
        freshInputTokens: 10,
        tokensOut: 1,
      });
      emitChatStream({ type: "done" });
    });

    await waitFor(() => {
      expect(container.textContent).toContain("첫 최종 답변");
      expect(Array.from(container.querySelectorAll("button")).some((button) =>
        button.textContent?.includes("11"),
      )).toBe(true);
    });

    await act(async () => {
      emitOverlayShow({
        id: "plugin:meeting:trigger-after-chat",
        source: { kind: "plugin", pluginId: "meeting", eventId: "trigger-after-chat" },
        title: "meeting-summary",
        summary: "이전 대화 이후 회의 요약",
        running: false,
        primaryActionLabel: "확인하기",
        pendingPrompt:
          '<imported-from-proactive source="overlay:meeting-summary">\n회의 요약을 확인해줘\n</imported-from-proactive>',
        createdAt: new Date().toISOString(),
      });
    });
    await act(async () => {
      fireEvent.click(container.querySelector("[data-testid=\"overlay-card-primary-action\"]")!);
    });

    await waitFor(() => {
      expect(api.chatSend).toHaveBeenCalledWith(
        expect.stringContaining("회의 요약을 확인해줘"),
        expect.any(Array),
        "plugin-emitted",
        undefined,
        undefined,
        { expectedSessionId: expect.any(String) },
      );
      expect(container.textContent).toContain("overlay:meeting-summary");
    });

    await act(async () => {
      emitChatStream({ type: "tool_start", name: "meeting_transcript", groupId: "g1", toolUseId: "t1" });
      emitChatStream({
        type: "tool_end",
        name: "meeting_transcript",
        groupId: "g1",
        toolUseId: "t1",
        result: "__meeting_transcript__",
        isError: false,
      });
      emitChatStream({ type: "text_delta", text: "overlay 최종 답변" });
      emitChatStream({
        type: "assistant_round",
        text: "overlay 최종 답변",
        thought: "",
        stopReason: "end_turn",
        hasToolCalls: false,
      });
      emitChatStream({
        type: "turn_summary",
        turnDurationMs: 2000,
        toolCount: 1,
        cumulativeToolMs: 300,
        tokensIn: 200,
        freshInputTokens: 20,
        tokensOut: 2,
      });
      emitChatStream({ type: "done" });
    });

    await waitFor(() => {
      const assistantBodies = Array.from(container.querySelectorAll('[data-testid="assistant-message-body"]'));
      expect(assistantBodies.some((body) => body.textContent?.includes("첫 최종 답변"))).toBe(true);
      expect(assistantBodies.some((body) => body.textContent?.includes("overlay 최종 답변"))).toBe(true);
      expect(container.querySelectorAll("[data-testid=\"work-group\"]")).toHaveLength(1);
      const tokenLabels = Array.from(container.querySelectorAll("button"))
        .map((button) => button.textContent ?? "")
        .filter((text) => text.includes("🪙"));
      expect(tokenLabels.some((text) => text.includes("11"))).toBe(true);
      expect(tokenLabels.some((text) => text.includes("22"))).toBe(true);
    });
  });

  it("does not reprice legacy turn summaries that lack serving provider metadata", async () => {
    const { container, emitChatStream } = await renderApp({ hasApiKey: true });
    await submitChatMessage(container, "legacy summary");
    await act(async () => {
      emitChatStream({ type: "text_delta", text: "legacy answer" });
      emitChatStream({
        type: "assistant_round",
        text: "legacy answer",
        thought: "",
        stopReason: "end_turn",
        hasToolCalls: false,
      });
      emitChatStream({
        type: "turn_summary",
        turnDurationMs: 1000,
        toolCount: 0,
        cumulativeToolMs: 0,
        tokensIn: 100,
        freshInputTokens: 10,
        tokensOut: 1,
      });
      emitChatStream({ type: "done" });
    });

    await waitFor(() => {
      expect(container.textContent).toContain("legacy answer");
      const tokenButton = Array.from(container.querySelectorAll("button")).find((button) =>
        button.textContent?.includes("🪙") && button.textContent.includes("11"),
      );
      expect(tokenButton?.getAttribute("aria-disabled")).toBe("true");
    });

    const tokenButton = Array.from(container.querySelectorAll("button")).find((button) =>
      button.textContent?.includes("🪙") && button.textContent.includes("11"),
    );
    expect(tokenButton).toBeTruthy();
    await act(async () => {
      fireEvent.click(tokenButton!);
    });
    expect(container.textContent).not.toMatch(/≈ \$/);
  });

  it("keeps a one-step pre-final assistant round inside WorkGroup", async () => {
    const { container, emitChatStream } = await renderApp({ hasApiKey: true });
    await submitChatMessage(container, "추론 확인");
    await act(async () => {
      // Round 1 — text, finalized as tool_use (no actual tool events follow)
      emitChatStream({ type: "text_delta", text: "첫번째 답변입니다" });
      emitChatStream({
        type: "assistant_round",
        text: "첫번째 답변입니다",
        thought: "",
        stopReason: "tool_use",
        hasToolCalls: false,
      });
      // Round 2 — reasoning phase, then final answer
      emitChatStream({ type: "reasoning_delta", text: "생각 중입니다" });
      emitChatStream({
        type: "assistant_round",
        text: "최종 답변입니다",
        thought: "생각 중입니다",
        stopReason: "end_turn",
        hasToolCalls: false,
      });
      emitChatStream({ type: "done" });
    });
    await waitFor(() => {
      expect(container.textContent).toContain("작업 완료");
      expect(container.textContent).toContain("최종 답변입니다");
      expect(container.textContent).not.toContain("첫번째 답변입니다");
    });

    await act(async () => {
      fireEvent.click(container.querySelector("[data-testid=\"work-group\"] button")!);
    });

    for (const button of Array.from(container.querySelectorAll("button"))) {
      if (button.textContent?.includes("생각 완료")) {
        await act(async () => {
          fireEvent.click(button);
        });
      }
    }

    await waitFor(() => {
      expect(container.textContent).toContain("첫번째 답변입니다");
      expect(container.textContent).toContain("생각 완료");
    });
  });

  it("applies the tools-only processing detail setting on the main transcript", async () => {
    const { container, emitChatStream } = await renderApp({
      hasApiKey: true,
      settings: {
        ...MOCK_DEFAULT_SETTINGS,
        chat: { ...MOCK_DEFAULT_SETTINGS.chat, processingDisplayLevel: "tools" },
      },
    });
    await submitChatMessage(container, "표시 수준 확인");
    await act(async () => {
      emitChatStream({ type: "reasoning_delta", text: "main reasoning" });
      emitChatStream({ type: "text_delta", text: "main intermediate" });
      emitChatStream({
        type: "assistant_round",
        text: "main intermediate",
        thought: "main reasoning",
        stopReason: "tool_use",
        hasToolCalls: true,
      });
      emitChatStream({ type: "tool_start", name: "inspect", groupId: "detail", toolUseId: "detail-tool" });
      emitChatStream({ type: "tool_end", name: "inspect", groupId: "detail", toolUseId: "detail-tool", result: "ok", isError: false });
      emitChatStream({ type: "text_delta", text: "main final" });
      emitChatStream({
        type: "assistant_round",
        text: "main final",
        thought: "",
        stopReason: "end_turn",
        hasToolCalls: false,
      });
      emitChatStream({ type: "done" });
    });

    const workGroupButton = await waitFor(() => {
      const button = container.querySelector<HTMLButtonElement>('[data-testid="work-group"] button');
      expect(button).not.toBeNull();
      return button!;
    });
    fireEvent.click(workGroupButton);

    expect(container.textContent).not.toContain("main reasoning");
    expect(container.textContent).not.toContain("main intermediate");
    expect(container.textContent).toContain("inspect");
    expect(container.textContent).toContain("main final");
  });

  it("keeps completed prior turns visible while a new turn is streaming", async () => {
    const { container, api, emitChatStream } = await renderApp({ hasApiKey: true });
    await submitChatMessage(container, "첫 질문");
    await act(async () => {
      emitChatStream({ type: "reasoning_delta", text: "첫 턴 생각" });
      emitChatStream({ type: "text_delta", text: "첫 최종 답변" });
      emitChatStream({
        type: "assistant_round",
        text: "첫 최종 답변",
        thought: "첫 턴 생각",
        stopReason: "end_turn",
        hasToolCalls: false,
      });
      emitChatStream({ type: "done" });
    });
    await waitFor(() => {
      expect(container.textContent).toContain("첫 최종 답변");
      expect(container.textContent).not.toContain("첫 턴 생각");
    });

    const pendingSend = deferred<{ ok: true }>();
    api.chatSend.mockImplementationOnce(async () => pendingSend.promise);
    await submitChatMessage(container, "둘째 질문");
    await act(async () => {
      emitChatStream({ type: "text_delta", text: "둘째 답변 작성 중" });
    });

    await waitFor(() => {
      expect(container.textContent).toContain("첫 최종 답변");
      expect(container.textContent).toContain("둘째 답변 작성 중");
      expect(container.textContent).toContain("생각 중...");
    });
    await act(async () => {
      pendingSend.resolve({ ok: true });
      await Promise.resolve();
    });
  });

  it("moves a tool_use assistant round into the active WorkGroup before tool events arrive", async () => {
    const { container, api, emitChatStream } = await renderApp({ hasApiKey: true });
    const pendingSend = deferred<{ ok: true }>();
    api.chatSend.mockImplementationOnce(async () => pendingSend.promise);
    await submitChatMessage(container, "직접 도구 호출");
    await act(async () => {
      emitChatStream({ type: "text_delta", text: "도구를 바로 호출하겠습니다" });
      emitChatStream({
        type: "assistant_round",
        text: "도구를 바로 호출하겠습니다",
        thought: "",
        stopReason: "tool_use",
        hasToolCalls: true,
      });
    });

    await waitFor(() => {
      const workGroup = container.querySelector("[data-testid=\"work-group\"]");
      expect(workGroup).toBeTruthy();
      expect(workGroup!.textContent).toContain("생각 중...");
      expect(workGroup!.textContent).toContain("도구를 바로 호출하겠습니다");
    });
    await act(async () => {
      pendingSend.resolve({ ok: true });
      await Promise.resolve();
    });
  });

  it("strips meta markers and renders Markdown for assistant_round text", async () => {
    const { container, emitChatStream } = await renderApp({ hasApiKey: true });
    await submitChatMessage(container, "마크다운 확인");
    await act(async () => {
      emitChatStream({ type: "text_delta", text: "결과는 **정상**입니다.<title>마크다운 렌더링 확인</title>" });
      emitChatStream({
        type: "assistant_round",
        text: "결과는 **정상**입니다.<title>마크다운 렌더링 확인</title>",
        thought: "",
        stopReason: "end_turn",
        hasToolCalls: false,
      });
      emitChatStream({ type: "done" });
    });

    await waitFor(() => {
      expect(container.textContent).toContain("결과는 정상입니다.");
      expect(container.textContent).not.toContain("<title>");
      expect(container.querySelector('[data-testid="assistant-message-body"] strong')?.textContent).toBe("정상");
    });
  });

  // An empty assistant_round text must fall back to accumulated deltas; nullish coalescing would erase the answer.
  it("consumes the draft at an explicitly empty committed round", async () => {
    const { container, emitChatStream } = await renderApp({ hasApiKey: true });
    await act(async () => {
      emitChatStream({ type: "text_delta", text: "This draft is not the committed body." });
      emitChatStream({
        type: "assistant_round",
        text: "",
        thought: "",
        stopReason: "end_turn",
        hasToolCalls: false,
      });
      emitChatStream({ type: "done" });
    });
    await waitFor(() => {
      expect(container.textContent).not.toContain("This draft is not the committed body.");
    });
  });

  it("keeps the accepted final assistant visible when a late delta arrives after end_turn", async () => {
    const { container, emitChatStream } = await renderApp({ hasApiKey: true });
    await submitChatMessage(container, "서브에이전트 병렬 검증");
    const finalText = "병렬 검증 완료했습니다.\n\n결론만 먼저 말하면 인덱서, 미팅, 아웃룩 모두 확인되었습니다.";

    await act(async () => {
      emitChatStream({ type: "text_delta", text: "먼저 도구를 확인하겠습니다" });
      emitChatStream({
        type: "assistant_round",
        text: "먼저 도구를 확인하겠습니다",
        thought: "",
        stopReason: "tool_use",
        hasToolCalls: true,
      });
      emitChatStream({ type: "tool_start", name: "agent_spawn", groupId: "g1", toolUseId: "t1" });
      emitChatStream({
        type: "tool_end",
        name: "agent_spawn",
        groupId: "g1",
        toolUseId: "t1",
        result: "ok",
        isError: false,
      });
      emitChatStream({ type: "text_delta", text: finalText });
      emitChatStream({
        type: "assistant_round",
        text: finalText,
        thought: "",
        stopReason: "end_turn",
        hasToolCalls: false,
      });
      emitChatStream({
        type: "assistant_round",
        text: ".",
        thought: "",
        stopReason: "end_turn",
        hasToolCalls: false,
      });
      emitChatStream({ type: "text_delta", text: "." });
      emitChatStream({ type: "done" });
    });

    await waitFor(() => {
      expect(container.textContent).toContain("병렬 검증 완료했습니다.");
      const assistantBodies = Array.from(container.querySelectorAll('[data-testid="assistant-message-body"]'))
        .map((body) => body.textContent ?? "");
      expect(assistantBodies.some((text) => text.includes("병렬 검증 완료했습니다."))).toBe(true);
      expect(assistantBodies.some((text) => text.trim() === ".")).toBe(false);
    });
  });

  it("hydrates current-session backlog history on mount", async () => {
    const { container } = await renderApp({
      hasApiKey: true,
      history: {
        sessionId: "sess-history",
        messages: [
          { index: 0, role: "user", content: "이전 질문" },
          { index: 1, role: "assistant", content: "이전 답변" },
        ],
      },
      mainActiveState: {
        mainActiveSessionId: "sess-history",
        mainActiveMode: "resume",
        updatedAt: "2026-05-16T00:00:00.000Z",
      },
    });

    await waitFor(() => {
      expect(container.textContent).toContain("이전 질문");
      expect(container.textContent).toContain("이전 답변");
    });
  });

  it("retries refused initial history through the normal resume path", async () => {
    const history = deferred<{ sessionId: string; messages: []; ok?: false; error?: string }>();
    const resumeId = "resume-after-initial-refusal";
    const { container, api } = await renderApp({
      hasApiKey: true,
      history: history.promise,
      mainActiveState: { mainActiveMode: "resume", mainActiveSessionId: resumeId, updatedAt: new Date().toISOString() },
      historyBySession: { [resumeId]: { sessionId: resumeId, messages: [{ index: 0, role: "user", content: "Resume after the retry" }] } },
    });
    const app = within(container);
    api.chatGetHistory.mockResolvedValueOnce({ sessionId: "empty-live-session", messages: [] });
    await act(async () => {
      history.resolve({ ok: false, error: "chat-group-limit-reached", sessionId: "", messages: [] });
    });
    expect(app.getByTestId(TEST_IDS.composerTextarea)).toBeDisabled();
    expect(api.chatSessionResume).not.toHaveBeenCalled();
    const retry = app.getByRole("button", { name: t("app.newChatRetryVerification") });
    await act(async () => { fireEvent.click(retry); });
    await app.findByText("Resume after the retry");
    expect(api.chatSessionResume).toHaveBeenCalledWith(resumeId);
    expect(api.chatNew).not.toHaveBeenCalled();
    await submitChatMessage(app.getByTestId("pane-cell:main"), "Send after initial recovery");
    expect(api.chatSend.mock.lastCall?.[5]).toMatchObject({ expectedSessionId: resumeId });
  });

  it("blocks Send until delayed startup history binds the tile", async () => {
    const history = deferred<{
      sessionId: string;
      messages: Array<{ index: number; role: "user" | "assistant" | "tool_result"; content: string }>;
    }>();
    const { container, api } = await renderApp({
      hasApiKey: true,
      history: history.promise,
    });

    const textarea = container.querySelector("textarea") as HTMLTextAreaElement;
    expect(textarea).toBeTruthy();
    await act(async () => {
      fireEvent.change(textarea, { target: { value: "방금 보낸 질문" } });
      fireEvent.keyDown(textarea, { key: "Enter", code: "Enter" });
    });
    expect(api.chatSend).not.toHaveBeenCalled();

    await act(async () => {
      history.resolve({
        sessionId: "stale-startup-session",
        messages: [
          { index: 0, role: "user", content: "이전 질문" },
          { index: 1, role: "assistant", content: "이전 답변" },
        ],
      });
      await Promise.resolve();
    });

    await within(container).findByText("이전 답변");
    await submitChatMessage(within(container).getByTestId("pane-cell:main"), "바인딩 이후 질문");
    expect(api.chatSend.mock.lastCall?.[5]).toMatchObject({ expectedSessionId: "stale-startup-session" });
  });

  it("keeps standalone reasoning collapsed (header only) DURING and after thinking", async () => {
    const { container, emitChatStream } = await renderApp({ hasApiKey: true });
    await submitChatMessage(container, "생각만 확인");
    await act(async () => {
      emitChatStream({ type: "llm_status", phase: "attempt", attempt: 2, maxAttempts: 5 });
      emitChatStream({ type: "reasoning_delta", text: "완료되면 접혀야 하는 생각" });
    });

    await waitFor(() => {
      // The thinking header shows while streaming, but the reasoning body stays COLLAPSED (no auto-expand) — it reveals only on
      // user click.
      expect(container.textContent).toContain("생각 중...");
      expect(container.textContent?.match(/생각 중\.\.\./g)).toHaveLength(1);
      expect(container.textContent).not.toContain("완료되면 접혀야 하는 생각");
    });

    await act(async () => {
      emitChatStream({ type: "done" });
    });

    await waitFor(() => {
      // After completion the header reads "생각 완료" and the raw thought stays hidden. The legacy "응답이 비어있습니다." placeholder is not
      // rendered.
      expect(container.textContent).toContain("생각 완료");
      expect(container.textContent).not.toContain("응답이 비어있습니다.");
      expect(container.textContent).not.toContain("완료되면 접혀야 하는 생각");
    });
  });

  it("renders ask_user_question in the bottom overlay without scrolling chat history", async () => {
    const { container, emitAskUserQuestion } = await renderApp({ hasApiKey: true });
    // A question can only be asked from inside a turn, so the tile has long since hydrated its conversation by then. Let the
    // mount settle first, or the card would be addressed to a session the tile does not yet hold.
    await act(async () => { await Promise.resolve(); });

    await act(async () => {
      emitAskUserQuestion({
        id: "ask-scroll-1",
        // The tile draws only its own conversation's cards; the mock api hands the main tile its default session.
        sessionId: MOCK_DEFAULT_SESSION_ID,
        createdAt: Date.now(),
        questions: [
          {
            question: "지역 기준을 알려주세요",
            choices: ["서울", "경기"],
          },
        ],
      });
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(container.textContent).toContain("지역 기준을 알려주세요");
      const overlay = container.querySelector(testIdSelector(TEST_IDS.questionOverlay));
      const card = container.querySelector('[data-testid="ask-user-question-card"]');
      expect(overlay).not.toBeNull();
      expect(overlay?.className).not.toContain("pb-3");
      // It takes the composer's corner, the box it stands in for.
      expect(card).toHaveClass("rounded-(--r-outer)", "[--r-outer:var(--composer-radius)]", "border-transparent", "bg-input-bar");
    });
  });

  it("does not prepend previous-day session history into the active conversation", async () => {
    const now = new Date().toISOString();
    const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    const { container } = await renderApp({
      currentSession: "current",
      sessions: [
        { id: "current", modifiedAt: now, title: "현재 대화" },
        { id: "old-yesterday", modifiedAt: yesterday, title: "이전 대화" },
      ],
      history: {
        sessionId: "current",
        messages: [],
      },
      historyBySession: {
        "old-yesterday": {
        messages: [
          { index: 0, role: "user", content: "이전 질문" },
          { index: 1, role: "assistant", content: "이전 답변" },
        ],
        },
      },
    });

    await submitChatMessage(container, "새 질문");

    await waitFor(() => {
      expect(container.querySelector('[data-session-marker-id="old-yesterday"]')).toBeNull();
      expect(container.textContent).not.toContain("이전 질문");
      expect(container.textContent).not.toContain("이전 답변");
    });
  });

  it("auto-continues after branching from a checkpoint when the branch ends with a user turn", async () => {
    const { container, api, emitChatStream } = await renderApp({
      hasApiKey: true,
      currentSession: "sess-source",
      history: {
        sessionId: "sess-source",
        messages: [],
      },
      historyBySession: {
        "sess-branch-1": {
          messages: [
            { index: 0, role: "user", content: "마지막 질문" },
          ],
        },
      },
    });
    api.chatBranchFromCheckpoint.mockResolvedValueOnce({
      newSessionId: "sess-branch-1",
      lastMessageRole: "user",
      shouldAutoContinue: true,
      branchContinuation: "grant-1",
    });

    await act(async () => {
      emitChatStream({
        type: "compact_notice",
        removedMessages: 37,
        freedTokens: 1200,
        trigger: "auto-compact",
        compactNum: 2,
      });
    });

    const forkButton = await waitFor(() => {
      const button = container.querySelector('[data-testid="ck-btn-fork"]') as HTMLButtonElement | null;
      expect(button).not.toBeNull();
      return button!;
    });
    await act(async () => {
      fireEvent.click(forkButton);
    });

    await waitFor(() => {
      // The click's token goes with the branch request; the auto-continue spends the grant main returned for it.
      expect(api.chatBranchFromCheckpoint).toHaveBeenCalledWith("sess-source", 2, expect.objectContaining({ inputOrigin: "user-keyboard" }));
      expect(api.chatSessionResume).toHaveBeenCalledWith("sess-branch-1");
      expect(api.chatSessionHistory).toHaveBeenCalledWith("sess-branch-1");
      expect(api.chatContinueLastUser).toHaveBeenCalledWith("sess-branch-1", { branchContinuation: "grant-1" });
      expect(api.chatRetryEffort).not.toHaveBeenCalled();
      expect(container.textContent).toContain("마지막 질문");
      expect(container.textContent).toContain("이 지점부터 다시 시작했습니다. 마지막 질문에 대한 답변을 이어서 생성합니다.");
    });
  });

  it("does not auto-continue a branch the host gave no continuation grant, and announces only the fork", async () => {
    const { container, api, emitChatStream } = await renderApp({
      hasApiKey: true,
      currentSession: "sess-source",
      history: {
        sessionId: "sess-source",
        messages: [],
      },
      historyBySession: {
        "sess-branch-1": {
          messages: [
            { index: 0, role: "user", content: "마지막 질문" },
          ],
        },
      },
    });
    api.chatBranchFromCheckpoint.mockResolvedValueOnce({
      newSessionId: "sess-branch-1",
      lastMessageRole: "user",
      shouldAutoContinue: true,
    });

    await act(async () => {
      emitChatStream({
        type: "compact_notice",
        removedMessages: 37,
        freedTokens: 1200,
        trigger: "auto-compact",
        compactNum: 2,
      });
    });

    const forkButton = await waitFor(() => {
      const button = container.querySelector('[data-testid="ck-btn-fork"]') as HTMLButtonElement | null;
      expect(button).not.toBeNull();
      return button!;
    });
    await act(async () => {
      fireEvent.click(forkButton);
    });

    await waitFor(() => {
      expect(api.chatBranchFromCheckpoint).toHaveBeenCalledWith("sess-source", 2, expect.objectContaining({ inputOrigin: "user-keyboard" }));
      expect(api.chatSessionResume).toHaveBeenCalledWith("sess-branch-1");
      expect(api.chatSessionHistory).toHaveBeenCalledWith("sess-branch-1");
      expect(container.textContent).toContain("마지막 질문");
      expect(container.textContent).toContain("새 분기를 시작했습니다");
    });
    expect(api.chatContinueLastUser).not.toHaveBeenCalled();
    expect(container.textContent).not.toContain("이어서 생성합니다");
  });

  it("does not create a checkpoint branch while a turn is streaming", async () => {
    const { container, api, emitChatStream } = await renderApp({
      hasApiKey: true,
      currentSession: "sess-source",
      history: {
        sessionId: "sess-source",
        messages: [],
      },
    });

    await act(async () => {
      emitChatStream({
        type: "compact_notice",
        removedMessages: 12,
        freedTokens: 800,
        trigger: "auto-compact",
        compactNum: 3,
      });
      emitChatStream({ type: "text_delta", text: "응답 작성 중" });
    });

    const forkButton = await waitFor(() => {
      const button = container.querySelector('[data-testid="ck-btn-fork"]') as HTMLButtonElement | null;
      expect(button).not.toBeNull();
      return button!;
    });
    await act(async () => {
      fireEvent.click(forkButton);
    });

    await waitFor(() => {
      expect(api.chatBranchFromCheckpoint).not.toHaveBeenCalled();
      expect(api.chatSessionResume).not.toHaveBeenCalledWith("sess-branch-1");
      expect(container.textContent).toContain("응답이 끝난 뒤 이 시점에서 다시 시작할 수 있습니다");
    });
  });

  it("places bulk-loaded history at the bottom without smooth replay scrolling", async () => {
    const scrollMetrics = installDeterministicScrollMetrics();
    const scrollToSpy = vi.fn();
    Object.defineProperty(HTMLElement.prototype, "scrollTo", {
      configurable: true,
      value: scrollToSpy,
    });
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      cb(0);
      return 1;
    });
    vi.stubGlobal("cancelAnimationFrame", vi.fn());

    try {
      const { container } = await renderApp({
        mainActiveState: {
          mainActiveSessionId: MOCK_DEFAULT_SESSION_ID,
          mainActiveMode: "resume",
          updatedAt: new Date().toISOString(),
        },
        history: {
          sessionId: MOCK_DEFAULT_SESSION_ID,
          messages: [
            { index: 0, role: "user", content: "오래된 질문" },
            { index: 1, role: "assistant", content: "마지막 답변" },
          ],
        },
      });

      await waitFor(() => {
        expect(container.textContent).toContain("마지막 답변");
        expect(scrollMetrics.assignedScrollTop).toBe(2400);
      });
      expect(scrollToSpy).not.toHaveBeenCalled();
    } finally {
      scrollMetrics.restore();
    }
  });

  it("follows a streamed answer to the bottom at once, without a smooth scroll", async () => {
    const scrollMetrics = installDeterministicScrollMetrics();
    const scrollToSpy = vi.fn();
    Object.defineProperty(HTMLElement.prototype, "scrollTo", {
      configurable: true,
      value: scrollToSpy,
    });
    const rafCallbacks: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      rafCallbacks.push(cb);
      return rafCallbacks.length;
    });
    vi.stubGlobal("cancelAnimationFrame", vi.fn((id: number) => {
      rafCallbacks[id - 1] = () => undefined;
    }));

    try {
      const { container, emitChatStream } = await renderApp({ hasApiKey: true });
      await submitChatMessage(container, "긴 답변 줘");
      await act(async () => {
        while (rafCallbacks.length > 0) {
          rafCallbacks.shift()?.(0);
        }
      });
      rafCallbacks.length = 0;
      scrollToSpy.mockClear();
      scrollMetrics.setAssignedScrollTop(1800);

      await act(async () => {
        emitChatStream({ type: "text_delta", text: "첫 문단" });
        emitChatStream({ type: "text_delta", text: "\n\n두 번째 문단이 같은 assistant entry에 추가됩니다." });
      });

      await waitFor(() => expect(container.textContent).toContain("두 번째 문단"));
      expect(scrollMetrics.assignedScrollTop).toBe(2400);
      expect(scrollToSpy).not.toHaveBeenCalled();
    } finally {
      scrollMetrics.restore();
    }
  });

  it("keeps following the bottom when an appended entry grows the transcript below the fold", async () => {
    const scrollMetrics = installDeterministicScrollMetrics();
    const rafCallbacks: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      rafCallbacks.push(cb);
      return rafCallbacks.length;
    });
    vi.stubGlobal("cancelAnimationFrame", vi.fn((id: number) => {
      rafCallbacks[id - 1] = () => undefined;
    }));

    try {
      const { container, emitChatStream } = await renderApp({ hasApiKey: true });
      await submitChatMessage(container, "긴 답변 줘");
      await act(async () => {
        while (rafCallbacks.length > 0) {
          rafCallbacks.shift()?.(0);
        }
      });

      // Park the reader at the bottom the way a real scroll would: gap 0.
      const viewport = container.querySelector(".ave-chat-scroll [data-radix-scroll-area-viewport]");
      expect(viewport).not.toBeNull();
      scrollMetrics.setAssignedScrollTop(1800);
      await act(async () => {
        fireEvent.scroll(viewport as Element);
      });
      rafCallbacks.length = 0;

      // Appending tall content must retain bottom pinning even before scrollTop catches up.
      await act(async () => {
        scrollMetrics.setScrollHeight(3200);
        emitChatStream({ type: "text_delta", text: "새로 삽입된 어시스턴트 엔트리" });
      });
      await waitFor(() => expect(container.textContent).toContain("새로 삽입된 어시스턴트 엔트리"));

      await act(async () => {
        while (rafCallbacks.length > 0) {
          rafCallbacks.shift()?.(0);
        }
      });

      expect(scrollMetrics.assignedScrollTop).toBe(3200);
      expect(container.querySelector('[data-testid="jump-to-bottom"]')).toBeNull();
    } finally {
      scrollMetrics.restore();
    }
  });

  it("re-pins the chat bottom when a pinned viewport resizes after first layout", async () => {
    const scrollMetrics = installDeterministicScrollMetrics();
    const rafCallbacks: FrameRequestCallback[] = [];
    const resizeCallbacks: ResizeObserverCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      rafCallbacks.push(cb);
      return rafCallbacks.length;
    });
    vi.stubGlobal("cancelAnimationFrame", vi.fn((id: number) => {
      rafCallbacks[id - 1] = () => undefined;
    }));
    const originalWindowResizeObserver = window.ResizeObserver;
    class TestResizeObserver {
      constructor(callback: ResizeObserverCallback) {
        resizeCallbacks.push(callback);
      }
      observe = vi.fn();
      unobserve = vi.fn();
      disconnect = vi.fn();
    }
    Object.defineProperty(window, "ResizeObserver", {
      configurable: true,
      value: TestResizeObserver,
    });

    try {
      const { container } = await renderApp({
        mainActiveState: {
          mainActiveSessionId: "sess-resize-bottom",
          mainActiveMode: "resume",
          updatedAt: new Date().toISOString(),
        },
        history: {
          sessionId: "sess-resize-bottom",
          messages: [
            { index: 0, role: "user", content: "첫 질문" },
            { index: 1, role: "assistant", content: "첫 답변" },
          ],
        },
      });

      await waitFor(() => {
        expect(container.textContent).toContain("첫 답변");
        expect(resizeCallbacks.length).toBeGreaterThan(0);
      });
      await act(async () => {
        while (rafCallbacks.length > 0) {
          rafCallbacks.shift()?.(0);
        }
      });
      expect(scrollMetrics.assignedScrollTop).toBe(2400);

      scrollMetrics.setAssignedScrollTop(1600);
      rafCallbacks.length = 0;
      await act(async () => {
        for (const callback of resizeCallbacks) {
          callback([], {} as ResizeObserver);
        }
      });
      expect(rafCallbacks.length).toBeGreaterThan(0);
      await act(async () => {
        while (rafCallbacks.length > 0) {
          rafCallbacks.shift()?.(0);
        }
      });
      expect(scrollMetrics.assignedScrollTop).toBe(2400);
    } finally {
      scrollMetrics.restore();
      Object.defineProperty(window, "ResizeObserver", {
        configurable: true,
        value: originalWindowResizeObserver,
      });
    }
  });

  // Group reasoning and tools as work while keeping the final answer visible.
  it("keeps reasoning bucketed in WorkGroup while assistant text stays visible (reasoning+tool+end_turn)", async () => {
    const { container, emitChatStream } = await renderApp({ hasApiKey: true });
    await submitChatMessage(container, "오늘 일정");
    await act(async () => {
      // reasoning phase
      emitChatStream({ type: "reasoning_delta", text: "사용자 질문을 분석합니다" });
      // tool call
      emitChatStream({ type: "tool_start", name: "calendar_list", groupId: "g1", toolUseId: "t1" });
      emitChatStream({ type: "tool_end", name: "calendar_list", groupId: "g1", toolUseId: "t1", result: "__calendar_result__", isError: false });
      // final assistant round
      emitChatStream({ type: "text_delta", text: "오늘 일정 정리해드릴게요" });
      emitChatStream({
        type: "assistant_round",
        text: "오늘 일정 정리해드릴게요",
        thought: "사용자 질문을 분석합니다",
        stopReason: "end_turn",
        hasToolCalls: false,
      });
      emitChatStream({ type: "done" });
    });
    await waitFor(() => {
      // Final assistant text must be visible
      expect(container.textContent).toContain("오늘 일정 정리해드릴게요");
      // Reasoning and tool results are one completed WorkGroup and collapse together.
      expect(container.textContent).toContain("작업 완료");
      expect(container.textContent).not.toContain("calendar list");
      expect(container.textContent).not.toContain("__calendar_result__");
    });
    await act(async () => {
      fireEvent.click(container.querySelector("[data-testid=\"work-group\"] button")!);
    });
    await waitFor(() => {
      expect(container.textContent).toContain("calendar list");
      expect(container.textContent).not.toContain("__calendar_result__");
    });
    const toolButton = Array.from(container.querySelectorAll("button")).find((button) =>
      button.textContent?.includes("calendar list"),
    ) as HTMLButtonElement | undefined;
    expect(toolButton).toBeTruthy();
    await act(async () => {
      fireEvent.click(toolButton!);
    });
    await waitFor(() => {
      expect(container.textContent).toContain("__calendar_result__");
    });
  });

  it("replays persisted pre-final assistant work as one collapsed turn WorkGroup", async () => {
    const { container } = await renderApp({
      hasApiKey: true,
      history: {
        sessionId: "sess-work-order",
        messages: [
          { index: 0, role: "user", content: "작업 순서 확인" },
          {
            index: 1,
            role: "assistant",
            content: "",
            thought: "첫 번째 검색 계획",
            toolCalls: [{ id: "t1", name: "web_search", input: { q: "Ave" } }],
          },
          { index: 2, role: "tool_result", toolUseId: "t1", toolName: "web_search", content: "검색 결과" },
          { index: 3, role: "assistant", content: "중간 확인 내용은 사용자에게 보여야 합니다." },
          {
            index: 4,
            role: "assistant",
            content: "",
            thought: "두 번째 도구 결과를 검증",
            toolCalls: [{ id: "t2", name: "web_fetch", input: { url: "https://example.com" } }],
          },
          { index: 5, role: "tool_result", toolUseId: "t2", toolName: "web_fetch", content: "본문" },
          { index: 6, role: "assistant", content: "최종 답변입니다." },
        ],
      },
      mainActiveState: {
        mainActiveSessionId: "sess-work-order",
        mainActiveMode: "resume",
        updatedAt: "2026-05-16T00:00:00.000Z",
      },
    });

    await waitFor(() => {
      const transcriptText = container.textContent ?? "";
      expect(transcriptText).toContain("작업 완료");
      expect(transcriptText).toContain("최종 답변입니다.");
      expect(transcriptText).not.toContain("웹 검색");
      expect(transcriptText).not.toContain("검색 결과");
      expect(transcriptText).not.toContain("웹 페이지 가져오기");
      expect(transcriptText).not.toContain("본문");
      expect(transcriptText).not.toContain("중간 확인 내용은 사용자에게 보여야 합니다.");
      expect(container.querySelectorAll("[data-testid=\"work-group\"]")).toHaveLength(1);
    });

    await act(async () => {
      fireEvent.click(container.querySelector("[data-testid=\"work-group\"] button")!);
    });

    await waitFor(() => {
      const transcriptText = container.textContent ?? "";
      const middle = transcriptText.indexOf("중간 확인 내용은 사용자에게 보여야 합니다.");
      const final = transcriptText.indexOf("최종 답변입니다.");
      expect(transcriptText).not.toContain("첫 번째 검색 계획");
      expect(transcriptText).not.toContain("두 번째 도구 결과를 검증");
      expect(transcriptText).toContain("웹 검색");
      expect(transcriptText).toContain("웹 페이지 가져오기");
      expect(transcriptText).not.toContain("검색 결과");
      expect(transcriptText).not.toContain("본문");
      expect(middle).toBeGreaterThanOrEqual(0);
      expect(final).toBeGreaterThan(middle);
    });

    const toolButtons = Array.from(container.querySelectorAll("button"));
    const searchToolButton = toolButtons.find((button) => button.textContent?.includes("웹 검색")) as HTMLButtonElement | undefined;
    const fetchToolButton = toolButtons.find((button) => button.textContent?.includes("웹 페이지 가져오기")) as HTMLButtonElement | undefined;
    expect(searchToolButton).toBeTruthy();
    expect(fetchToolButton).toBeTruthy();
    await act(async () => {
      fireEvent.click(searchToolButton!);
      fireEvent.click(fetchToolButton!);
    });

    await waitFor(() => {
      const transcriptText = container.textContent ?? "";
      expect(transcriptText).toContain("검색 결과");
      expect(transcriptText).toContain("본문");
    });
  });

  it("keeps pre-final search matches collapsed while preserving final highlight", async () => {
    const { container } = await renderApp({
      hasApiKey: true,
      history: {
        sessionId: "sess-search-rings",
        messages: [
          { index: 0, role: "user", content: "검색 링 확인" },
          {
            index: 1,
            role: "assistant",
            content: "",
            thought: "첫 번째 작업",
            toolCalls: [{ id: "t1", name: "web_search", input: { q: "needle" } }],
          },
          { index: 2, role: "tool_result", toolUseId: "t1", toolName: "web_search", content: "검색 결과" },
          { index: 3, role: "assistant", content: "needle 중간 답변은 계속 보여야 합니다." },
          {
            index: 4,
            role: "assistant",
            content: "",
            thought: "두 번째 작업",
            toolCalls: [{ id: "t2", name: "web_fetch", input: { url: "https://example.com" } }],
          },
          { index: 5, role: "tool_result", toolUseId: "t2", toolName: "web_fetch", content: "본문" },
          { index: 6, role: "assistant", content: "needle 최종 답변입니다." },
        ],
      },
      mainActiveState: {
        mainActiveSessionId: "sess-search-rings",
        mainActiveMode: "resume",
        updatedAt: "2026-05-16T00:00:00.000Z",
      },
    });

    await waitFor(() => {
      expect(container.textContent).toContain("needle 최종 답변입니다.");
      expect(container.textContent).not.toContain("needle 중간 답변은 계속 보여야 합니다.");
    });

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "f", ctrlKey: true, bubbles: true, cancelable: true }));
    });
    const input = await waitFor(() => {
      const el = container.querySelector('input[placeholder="대화·세션·핀·루틴·메모리 검색..."]') as HTMLInputElement | null;
      expect(el).toBeTruthy();
      return el;
    });
    await act(async () => {
      fireEvent.change(input, { target: { value: "needle" } });
    });

    await waitFor(() => {
      expect(container.textContent).toContain("1/2");
    });

    const assistantBodies = Array.from(container.querySelectorAll('[data-testid="assistant-message-body"]'));
    const finalBody = assistantBodies.find((el) => el.textContent?.includes("최종 답변")) as HTMLElement | undefined;
    const finalRingWrapper = finalBody?.parentElement?.parentElement;

    // A match is a tint laid over the entry's own ground (a background-image layer), never a drawn ring.
    expect(finalRingWrapper?.className).toContain("bg-linear-to-b from-primary/(--opacity-subtle) to-primary/(--opacity-subtle)");
    expect(finalRingWrapper?.className).not.toMatch(/(?:^|\s)ring-/);
  });

});

describe("ChatView — userApprovalHit disclosure history", () => {
  const APPROVAL_HIT = '[data-testid="notification-history-row"][data-notice-id^="approval-memory-hit:"]';
  type HitCb = (payload: {
    toolName: string;
    scope: "session" | "persistent";
    verdictAtApproval: "low" | "medium" | "high";
  }) => void;

  async function setupWithCallback() {
    const { container, unmount } = await renderApp({ hasApiKey: true });
    const onHitMock = window.ave.permission.onUserApprovalHit as unknown as ReturnType<typeof vi.fn>;
    await waitFor(() => expect(onHitMock).toHaveBeenCalled());
    const fire = onHitMock.mock.calls[0]?.[0] as HitCb;
    expect(typeof fire).toBe("function");
    const openBell = async () => {
      await act(async () => {
        fireEvent.click(container.querySelector('[data-testid="notification-bell"]') as HTMLButtonElement);
      });
      await waitFor(() => expect(document.querySelector('[data-testid="notification-center"]')).not.toBeNull());
    };
    const hit = (tier: "low" | "medium" | "high") => document.querySelector<HTMLElement>(
      `[data-testid="notification-history-row"][data-notice-id="approval-memory-hit:${tier}"]`,
    );
    return { container, unmount, fire, openBell, hit };
  }

  it("records the tool, scope and verdict in the bell without a floating notice", async () => {
    const { container, fire, openBell, hit } = await setupWithCallback();
    await act(async () => {
      fire({ toolName: "fs_write", scope: "persistent", verdictAtApproval: "low" });
    });
    expect(container.querySelector('[data-testid="status-toast"]')).toBeNull();
    expect(container.querySelector('[data-testid="notification-bell"]')).toHaveAccessibleName(/알림 1개$/);
    await openBell();
    const row = hit("low");
    expect(row?.textContent).toContain("권한 메모리 적용");
    expect(row?.textContent).toContain("fs_write");
    expect(row?.textContent).toContain("영구");
    expect(row?.textContent).toContain("LOW");
    expect(container.querySelector('[data-testid="notification-bell"]')).toHaveAccessibleName(/알림 0개$/);
  });

  it("session-scope hits show the session label", async () => {
    const { fire, openBell, hit } = await setupWithCallback();
    await act(async () => {
      fire({ toolName: "bash_run", scope: "session", verdictAtApproval: "medium" });
    });
    await openBell();
    expect(hit("medium")?.textContent).toContain("세션");
    expect(hit("medium")?.textContent).not.toContain("영구");
    expect(hit("medium")?.textContent).toContain("MEDIUM");
  });

  it("verdict tiers retain their severity and a reuse is never an error", async () => {
    const { fire, openBell, hit } = await setupWithCallback();
    const cases: Array<["low" | "medium" | "high", string]> = [
      ["low", "success"], ["medium", "warning"], ["high", "warning"],
    ];
    for (const [verdict] of cases) {
      await act(async () => {
        fire({ toolName: `tool_${verdict}`, scope: "session", verdictAtApproval: verdict });
      });
    }
    await openBell();
    for (const [verdict, severity] of cases) {
      expect(hit(verdict)?.textContent).toContain(`tool_${verdict}`);
      expect(hit(verdict)?.getAttribute("data-severity"), `verdict=${verdict}`).toBe(severity);
    }
  });

  it("clearing a low reuse removes its history without suppressing later occurrences", async () => {
    const { container, fire, openBell, hit } = await setupWithCallback();
    await act(async () => {
      fire({ toolName: "fs_read", scope: "session", verdictAtApproval: "low" });
    });
    await openBell();
    expect(document.querySelector('[data-testid="status-toast-suppress"]')).toBeNull();
    await act(async () => {
      const row = hit("low");
      if (!row) throw new Error("Missing low reuse history");
      fireEvent.click(within(row).getByTestId("notification-history-clear"));
    });
    expect(hit("low")).toBeNull();
    await act(async () => {
      fireEvent.keyDown(within(document.body).getByTestId("notification-center"), { key: "Escape" });
    });
    await waitFor(() => expect(document.querySelector('[data-testid="notification-center"]')).toBeNull());
    await act(async () => {
      fire({ toolName: "fs_read_again", scope: "session", verdictAtApproval: "low" });
    });
    expect(container.querySelector('[data-testid="notification-bell"]')).toHaveAccessibleName(/알림 1개$/);
    await openBell();
    expect(hit("low")?.textContent).toContain("fs_read_again");
  });

  it("HIGH verdict stays in history until cleared and never expires", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const { fire, openBell, hit } = await setupWithCallback();
      await act(async () => {
        fire({ toolName: "fs_write_sensitive", scope: "session", verdictAtApproval: "high" });
      });
      await openBell();
      expect(hit("high")?.getAttribute("data-severity")).toBe("warning");
      await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
      expect(hit("high")?.textContent).toContain("fs_write_sensitive");
      await act(async () => {
        const row = hit("high");
        if (!row) throw new Error("Missing high reuse history");
        fireEvent.click(within(row).getByTestId("notification-history-clear"));
      });
      expect(hit("high")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("announces a reuse politely while the visible history is not live", async () => {
    const { container, fire, openBell, hit } = await setupWithCallback();
    await act(async () => {
      fire({ toolName: "fs_read", scope: "persistent", verdictAtApproval: "low" });
    });
    const polite = [...container.querySelectorAll('[data-testid="notice-live-polite"]')].map((el) => el.textContent ?? "");
    const assertive = [...container.querySelectorAll('[data-testid="notice-live-assertive"]')].map((el) => el.textContent ?? "");
    expect(polite.some((text) => text.includes("fs_read"))).toBe(true);
    expect(assertive.some((text) => text.includes("fs_read"))).toBe(false);
    await openBell();
    expect(hit("low")?.getAttribute("role")).toBeNull();
    expect(hit("low")?.closest("[aria-live]")).toBeNull();
  });

  it("drops a malformed payload through the structural guard", async () => {
    const { fire, openBell } = await setupWithCallback();
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await act(async () => {
        fire({ toolName: "fs_write", scope: "session", verdictAtApproval: null as unknown as "low" });
      });
      await openBell();
      expect(document.querySelector(APPROVAL_HIT)).toBeNull();
      expect(warnSpy).toHaveBeenCalled();
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("shows a newer low hit first while retaining the earlier high notice", async () => {
    const { fire, openBell, hit } = await setupWithCallback();
    await act(async () => {
      fire({ toolName: "risky_tool", scope: "session", verdictAtApproval: "high" });
      fire({ toolName: "safe_tool", scope: "session", verdictAtApproval: "low" });
    });
    await openBell();
    expect(hit("high")?.textContent).toContain("risky_tool");
    expect(hit("low")?.textContent).toContain("safe_tool");
    expect([...document.querySelectorAll(APPROVAL_HIT)].map((row) => row.getAttribute("data-notice-id")))
      .toEqual(["approval-memory-hit:low", "approval-memory-hit:high"]);
  });

  it("a subsequent hit replaces the previous record for its verdict tier", async () => {
    const { fire, openBell, hit } = await setupWithCallback();
    await act(async () => {
      fire({ toolName: "first_tool", scope: "session", verdictAtApproval: "low" });
      fire({ toolName: "second_tool", scope: "persistent", verdictAtApproval: "low" });
    });
    await openBell();
    expect(document.querySelectorAll(APPROVAL_HIT)).toHaveLength(1);
    expect(hit("low")?.textContent).toContain("second_tool");
    expect(hit("low")?.textContent).not.toContain("first_tool");
  });

  it("unmounting with open history cleans up without state warnings", async () => {
    const { fire, openBell, unmount } = await setupWithCallback();
    await act(async () => {
      fire({ toolName: "fs_write", scope: "session", verdictAtApproval: "medium" });
    });
    await openBell();
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      unmount();
      expect(document.querySelector('[data-testid="notification-center"]')).toBeNull();
      expect(consoleErrorSpy).not.toHaveBeenCalled();
    } finally {
      consoleErrorSpy.mockRestore();
    }
  });
});

describe("ChatView — reviewer suggestion", () => {
  type SuggestionCb = (payload: {
    reason: "allow-always" | "repeat-allow";
    allowCount: number;
    allowAlwaysCount: number;
    threshold: number;
    windowMs: number;
  }) => void;

  it("draws nothing until an approval card is up to carry it", async () => {
    // The offer belongs where the user is already deciding, so it has no surface of its own in the window: with no card up it
    // appears nowhere, and the hook goes on holding it for the next one.
    const { container, api } = await renderApp({ hasApiKey: true });
    const onSuggestionMock = window.ave.permission.onReviewSuggestion as unknown as ReturnType<typeof vi.fn>;
    await waitFor(() => expect(onSuggestionMock).toHaveBeenCalled());
    const fire = onSuggestionMock.mock.calls[0]?.[0] as SuggestionCb;

    await act(async () => {
      fire({
        reason: "repeat-allow",
        allowCount: 3,
        allowAlwaysCount: 0,
        threshold: 3,
        windowMs: 300000,
      });
    });

    expect(container.querySelector('[data-testid="reviewer-suggestion-band"]')).toBeNull();
  });
});

describe("ChatView composer — an image on a model that cannot read one", () => {
  it("disables the send button and says why, instead of asking at send time", async () => {
    // The send path refuses this turn rather than dropping the image parts, so
    // the composer must not present it as sendable. The button alone would say
    // nothing about which of the composer's several gates closed, and Enter
    // would go quiet with no visible reason.
    const { container } = await renderApp({
      hasApiKey: true,
      settings: {
        ...MOCK_DEFAULT_SETTINGS,
        llm: fakeLlmSettings({ provider: "openai", model: "gpt-3.5-turbo" }),
      },
    });
    (window.ave as unknown as { attach: unknown }).attach = {
      openFile: vi.fn(async () => ({
        canceled: false,
        rejected: [],
        files: [{ path: "C:/work/diagram.png", name: "diagram.png", ext: "png", bytes: 4, isImage: true }],
      })),
      readImage: vi.fn(async () => ({
        ok: true,
        dataUrl: "data:image/png;base64,AAAA",
        mimeType: "image/png",
        width: 2,
        height: 2,
        bytes: 4,
      })),
      saveClipboardImage: vi.fn(async () => ({ ok: false })),
      release: vi.fn(async () => ({ ok: true })),
      openExternal: vi.fn(async () => ({ ok: true })),
    };

    // The attach button mounts before the composer's inputs are ready (settings
    // load, subscription-runtime probe) and is natively disabled until then; a
    // click on the disabled button is dropped, so wait for the enabled state,
    // not merely for the element.
    const attachButton = await waitFor(() => {
      const el = container.querySelector('[data-testid="iab-attach-button"]') as HTMLButtonElement | null;
      expect(el).not.toBeNull();
      expect(el!.disabled).toBe(false);
      return el!;
    }, { timeout: 5_000 });
    await act(async () => {
      fireEvent.click(attachButton);
    });

    const hint = await waitFor(() => {
      const el = container.querySelector('[data-testid="composer-vision-unsupported-hint"]');
      expect(el).not.toBeNull();
      return el as HTMLElement;
    }, { timeout: 5_000 });
    expect(hint.textContent).toContain("gpt-3.5-turbo");
    const sendButton = container.querySelector('[data-testid="composer-send-button"]') as HTMLButtonElement;
    expect(sendButton.disabled).toBe(true);
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  // Unmount while the window bridge is still there: the composer gives its attachments back to main as it goes.
  cleanup();
  vi.unstubAllGlobals();
});
