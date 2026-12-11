import "./setup.js";
import { describe, it, expect, vi, afterEach, onTestFinished } from "vitest";
import { act, fireEvent, waitFor } from "@testing-library/react";
import { renderApp } from "./render-app.js";
import { endAnimation, submitChatMessage } from "./helpers.js";
import { MOCK_DEFAULT_SESSION_ID } from "./mock-ave-api.js";
import { TEST_IDS, testIdSelector } from "../../src/shared/test-ids.js";
import { SUGGESTIONS_SESSION_ID } from "../../src/shared/suggestions-session.js";

describe("App smoke (Phase 1 infra)", () => {
  it("renders App without crash", async () => {
    const { container, api } = await renderApp();
    expect(container).toBeTruthy();
    await waitFor(() => expect(api.getSettings).toHaveBeenCalled());
  });

  it("subscribes to onChatStream on mount", async () => {
    const { api } = await renderApp();
    await waitFor(() => expect(api.onChatStream).toHaveBeenCalled());
  });

  it("OverlayCard appears when onRoutineFired fires", async () => {
    // Routine cards belong to Suggestions; open that conversation for this fixture.
    const { container, emitRoutineFired } = await renderApp({ currentSession: SUGGESTIONS_SESSION_ID });
    await act(async () => {
      emitRoutineFired({
        id: "schedule-daily",
        trigger: "schedule",
        firedAt: new Date().toISOString(),
        title: "Daily schedule",
        summary: "smoke summary",
      });
    });
    await waitFor(() => {
      expect(container.querySelector('[data-testid="routine-card"]')).toBeTruthy();
    });
  });

  it("Ctrl+F keydown opens unified search with fresh sessions and starred data", async () => {
    const { api } = await renderApp();
    await waitFor(() => expect(api.chatSessions).toHaveBeenCalled());
    api.chatSessions.mockClear();
    api.starredList.mockClear();
    await act(async () => {
      fireEvent.keyDown(window, { key: "f", ctrlKey: true });
    });
    await waitFor(() => expect(api.chatSessions).toHaveBeenCalledTimes(1));
    expect(api.starredList).toHaveBeenCalledTimes(1);
  });

  it("lists a fresh conversation once its turn is under way, before the turn ends", async () => {
    // The conversation is stored with its title when main accepts the turn; the list is read, not pushed, so the turn's own
    // frames re-read it until the conversation appears, instead of the header and the list saying 새 대화 until the turn ends.
    const { api, emitChatStream } = await renderApp();
    await waitFor(() => expect(api.chatSessions).toHaveBeenCalled());
    api.chatSessions.mockClear();
    await act(async () => {
      emitChatStream({ type: "tool_start", sessionId: MOCK_DEFAULT_SESSION_ID, toolName: "browser_tab_new", toolUseId: "t-1" });
    });
    await waitFor(() => expect(api.chatSessions).toHaveBeenCalled());
  });

  it("re-reads the list at most three times for a conversation the list never shows", async () => {
    const { api, emitChatStream } = await renderApp();
    await waitFor(() => expect(api.chatSessions).toHaveBeenCalled());
    api.chatSessions.mockClear();
    for (let index = 0; index < 6; index++) {
      await act(async () => {
        emitChatStream({ type: "tool_start", sessionId: MOCK_DEFAULT_SESSION_ID, toolName: "browser_tab_new", toolUseId: `t-${index}` });
      });
    }
    await waitFor(() => expect(api.chatSessions).toHaveBeenCalledTimes(3));
  });

  it("stops re-reading once the conversation is listed", async () => {
    const { api, emitChatStream } = await renderApp({ sessions: [{ id: MOCK_DEFAULT_SESSION_ID, modifiedAt: "2026-12-11T00:00:00.000Z" }] });
    await waitFor(() => expect(api.chatSessions).toHaveBeenCalled());
    await act(async () => { await Promise.resolve(); });
    api.chatSessions.mockClear();
    await act(async () => {
      emitChatStream({ type: "tool_start", sessionId: MOCK_DEFAULT_SESSION_ID, toolName: "browser_tab_new", toolUseId: "t-1" });
    });
    expect(api.chatSessions).not.toHaveBeenCalled();
  });

  it("spends nothing on another pane's turn while this pane's own turn runs", async () => {
    // Two turns run at once: this pane's (stream 1) and another pane's (stream 2). Frames that name no conversation carry
    // their stream; only this pane's own stream may spend this pane's re-reads.
    const { container, api, emitChatStream } = await renderApp();
    await waitFor(() => expect(api.getSettings).toHaveBeenCalled());
    api.chatSend.mockImplementationOnce(() => new Promise(() => undefined));
    await submitChatMessage(container, "ask");
    await waitFor(() => expect(api.chatSend).toHaveBeenCalled());
    await act(async () => { emitChatStream({ type: "text_delta", streamId: 1, text: "a" }); });
    await act(async () => { await Promise.resolve(); });
    api.chatSessions.mockClear();
    for (let index = 0; index < 4; index++) {
      await act(async () => { emitChatStream({ type: "tool_start", streamId: 2, toolName: "browser_tab_new", toolUseId: `other-${index}` }); });
    }
    expect(api.chatSessions).not.toHaveBeenCalled();
  });

  it("re-reads for an unnamed frame of its own running turn", async () => {
    const { container, api, emitChatStream } = await renderApp();
    await waitFor(() => expect(api.getSettings).toHaveBeenCalled());
    api.chatSend.mockImplementationOnce(() => new Promise(() => undefined));
    await submitChatMessage(container, "ask");
    await waitFor(() => expect(api.chatSend).toHaveBeenCalled());
    await act(async () => { emitChatStream({ type: "text_delta", streamId: 1, text: "a" }); });
    await act(async () => { await Promise.resolve(); });
    api.chatSessions.mockClear();
    await act(async () => { emitChatStream({ type: "tool_start", streamId: 1, toolName: "browser_tab_new", toolUseId: "own-1" }); });
    await waitFor(() => expect(api.chatSessions).toHaveBeenCalledTimes(1));
  });

  it("spends no re-read on a frame that names no conversation while this chat runs no turn", async () => {
    // A frame without a session id belongs to whichever turn is running; a chat that is not running one is not its owner.
    const { api, emitChatStream } = await renderApp();
    await waitFor(() => expect(api.chatSessions).toHaveBeenCalled());
    api.chatSessions.mockClear();
    await act(async () => { emitChatStream({ type: "tool_start", toolName: "browser_tab_new", toolUseId: "t-1" }); });
    expect(api.chatSessions).not.toHaveBeenCalled();
  });

  it("opens settings inline from the API key prompt", async () => {
    const { container, api } = await renderApp({ hasApiKey: false });
    await waitFor(() => expect(api.getSettings).toHaveBeenCalled());
    await waitFor(() => expect(container.textContent).toContain("API 키 설정 필요"));

    // Open the chip popover to reach settings; the action is not a transcript card.
    const chip = container.querySelector<HTMLElement>('[data-testid="composer-api-key-chip"]');
    expect(chip).toBeTruthy();
    await act(async () => {
      fireEvent.click(chip!);
    });

    const settingsButton = await waitFor(() => {
      const button = document.querySelector<HTMLElement>('[data-testid="composer-api-key-chip:settings"]');
      expect(button).toBeTruthy();
      return button!;
    });
    expect(settingsButton.textContent).toContain("설정 열기");

    await act(async () => {
      fireEvent.click(settingsButton);
    });

    await waitFor(() =>
      expect(container.querySelector("[data-settings-layout]")).toBeTruthy(),
    );
    expect(api.chatSend).not.toHaveBeenCalled();
  });

  it("addStarred / listStarred mock surface is spy-able", async () => {
    const { api } = await renderApp();
    const entry = { messageIndex: 3, role: "assistant", text: "hi", sessionId: "s1" };
    await api.addStarred(entry);
    expect(api.addStarred).toHaveBeenCalledWith(entry);
    const list = await api.listStarred();
    expect(Array.isArray(list)).toBe(true);
  });

  it("reports tool activity in the work panel — compact on the launcher, in full on the activity tab — and never in the header", async () => {
    const { container, api, emitChatStream } = await renderApp();
    await waitFor(() => expect(api.getSettings).toHaveBeenCalled());

    await act(async () => {
      emitChatStream({
        type: "tool_start",
        name: "read_file",
        groupId: "g1",
        toolUseId: "t1",
        toolCategory: "read",
        input: { path: "C:\\tmp\\readme.md" },
      });
      emitChatStream({
        type: "tool_end",
        name: "read_file",
        groupId: "g1",
        toolUseId: "t1",
        toolCategory: "read",
        result: "ok",
      });
    });

    const header = container.querySelector('[data-testid="pane-header"]');
    expect(header).toBeTruthy();
    expect(header?.textContent).not.toContain("도구 활동");
    expect(container.querySelector('[data-testid="tool-activity-open-tab"]')).toBeFalsy();

    await act(async () => {
      fireEvent.click(container.querySelector(testIdSelector(TEST_IDS.panePanelToggle))!);
    });
    const launcherActivity = await waitFor(() => {
      const found = container.querySelector('[data-testid="chat-side-panel-launcher-tool-activity"]');
      expect(found).toBeTruthy();
      return found!;
    });
    expect(launcherActivity.textContent).toContain("읽은 파일");
    expect(launcherActivity.textContent).toContain("변경된 파일");
    expect(launcherActivity.textContent).toContain("호출한 도구");
    expect(launcherActivity.querySelector('[data-testid^="tool-activity-item-read:t1:"]')?.textContent).toContain("readme.md");

    await act(async () => {
      fireEvent.click(launcherActivity.querySelector('[data-testid="tool-activity-open-tab"]')!);
    });
    expect(container.querySelector('[data-testid="chat-side-panel-tab-activity"]')).toBeTruthy();
    const workspace = container.querySelector('[data-testid="chat-side-panel-activity-workspace"]');
    expect(workspace?.textContent).toContain("read_file");
    expect(workspace?.querySelectorAll('[data-testid="chat-side-panel-activity-tool-row"]')).toHaveLength(1);
  });

  it("opens and closes the side panel inside a narrow canvas", async () => {
    // The app opens the motion gate two frames after its first paint (MotionReadyGate, mounted by renderer.tsx, not by App);
    // until then a surface leaves at once. Open it as the app would, and name the exit keyframes the stylesheet names, since
    // jsdom loads no stylesheet: the closing panel then stays for its slide out like it does in the app.
    document.documentElement.dataset.motion = "ready";
    const realStyle = window.getComputedStyle.bind(window);
    const computed = vi.spyOn(window, "getComputedStyle").mockImplementation((element) => {
      const style = realStyle(element);
      if (!element.className.toString().includes("animate-exit-dock")) return style;
      return new Proxy(style, {
        get: (target, key) => {
          if (key === "animationName") return "ave-exit-dock";
          const value = Reflect.get(target, key) as unknown;
          return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
        },
      });
    });
    onTestFinished(() => {
      computed.mockRestore();
      delete document.documentElement.dataset.motion;
    });
    const { container, api, emitChatStream } = await renderApp({ shellWidth: 600, canvasWidth: 600 });
    await waitFor(() => expect(api.getSettings).toHaveBeenCalled());

    await act(async () => {
      emitChatStream({
        type: "tool_start",
        name: "read_file",
        groupId: "g1",
        toolUseId: "t1",
        toolCategory: "read",
        input: { path: "C:\\tmp\\readme.md" },
      });
      emitChatStream({
        type: "tool_end",
        name: "read_file",
        groupId: "g1",
        toolUseId: "t1",
        toolCategory: "read",
        result: "ok",
      });
    });

    // Toggle direction follows the panel's horizontal axis.
    const panelToggle = () => container.querySelector(testIdSelector(TEST_IDS.panePanelToggle))!;
    expect(panelToggle().querySelector("svg.lucide-panel-right-open")).toBeTruthy();

    await act(async () => {
      fireEvent.click(panelToggle());
    });
    expect(panelToggle().querySelector("svg.lucide-panel-right-close")).toBeTruthy();
    await waitFor(() =>
      expect(
        container.querySelector('[data-testid="chat-side-panel-motion"]')?.getAttribute("aria-hidden"),
      ).toBe("false"),
    );
    expect(container.querySelector(testIdSelector(TEST_IDS.chatSidePanel))).toBeTruthy();

    await act(async () => {
      fireEvent.click(container.querySelector(testIdSelector(TEST_IDS.panePanelToggle))!);
    });
    // Held through its exit: still mounted with the panel inside, hidden from assistive tech and out of reach.
    const closingMotion = container.querySelector<HTMLElement>('[data-testid="chat-side-panel-motion"]');
    if (!closingMotion) throw new Error("the closing panel left before its exit played");
    expect(closingMotion.dataset.motion).toBe("exit");
    expect(closingMotion.getAttribute("aria-hidden")).toBe("true");
    expect(closingMotion.inert).toBe(true);
    expect(container.querySelector(testIdSelector(TEST_IDS.chatSidePanel))).toBeTruthy();
    // Gone once the exit ends.
    endAnimation(closingMotion);
    expect(container.querySelector('[data-testid="chat-side-panel-motion"]')).toBeNull();
  });

  it("takes the work panel away with its conversation, rather than latching invisible state", async () => {
    const { container, api } = await renderApp();
    await waitFor(() => expect(api.getSettings).toHaveBeenCalled());
    api.chatNew.mockImplementationOnce(async () => {
      api.chatGetHistory.mockResolvedValue({ sessionId: "fresh-panel-session", messages: [] });
      return { ok: true };
    });

    await act(async () => {
      fireEvent.click(container.querySelector(testIdSelector(TEST_IDS.panePanelToggle))!);
    });
    await waitFor(() => expect(container.querySelector(testIdSelector(TEST_IDS.chatSidePanel))).toBeTruthy());

    // Views without a conversation hide its work panel and toggle.
    await act(async () => {
      fireEvent.click(container.querySelector('[data-testid="sidebar-settings"]')!);
    });
    await waitFor(() =>
      expect(container.querySelector("[data-settings-layout]")).toBeTruthy(),
    );
    // Hide conversation surfaces without unmounting so running turns keep their stream subscription.
    expect(
      container.querySelector('[data-testid="chat-surface"]')?.getAttribute("data-visible"),
    ).toBe("false");
    expect(
      container.querySelector(testIdSelector(TEST_IDS.chatSidePanel))?.closest('[data-testid="chat-surface"]'),
    ).toBeTruthy();

    await act(async () => {
      fireEvent.click(container.querySelector('[data-testid="sidebar-new-chat"]')!);
    });
    await waitFor(() => {
      expect(container.querySelector("[data-settings-layout]")).toBeFalsy();
      expect(
        container.querySelector('[data-testid="chat-surface"]')?.getAttribute("data-visible"),
      ).toBe("true");
      expect(container.querySelector(testIdSelector(TEST_IDS.chatSidePanel))).toBeTruthy();
    });
    expect(container.querySelector(testIdSelector(TEST_IDS.panePanelToggle))?.getAttribute("aria-pressed")).toBe("true");
  });

  it("does not duplicate primary sidebar navigation in the right action panel", async () => {
    const { container, api } = await renderApp();
    await waitFor(() => expect(api.getSettings).toHaveBeenCalled());

    expect(container.textContent).not.toContain("최근 세션");
    expect(container.textContent).not.toContain("연결된 액션");
    expect(container.textContent).not.toContain("플러그인 뷰");
    expect(container.textContent).not.toContain("워크 보드");
  });

});

describe("Settings inline at every width", () => {
  it("renders Settings inline, marks the sidebar item active, and returns home", async () => {
    const { container, api } = await renderApp();
    await waitFor(() => expect(api.getSettings).toHaveBeenCalled());

    const sidebarSettings = container.querySelector(
      '[data-testid="sidebar-settings"]',
    ) as HTMLElement | null;
    expect(sidebarSettings).toBeTruthy();

    await act(async () => {
      fireEvent.click(sidebarSettings!);
    });

    await waitFor(() =>
      expect(container.querySelector("[data-settings-layout]")).toBeTruthy(),
    );
    expect(
      container
        .querySelector('[data-testid="sidebar-settings"]')
        ?.getAttribute("aria-current"),
    ).toBe("page");

    await act(async () => {
      fireEvent.click(container.querySelector('[data-testid="sidebar-settings"]')!);
    });
    expect(container.querySelector("[data-settings-layout]")).toBeTruthy();

    await act(async () => {
      fireEvent.click(container.querySelector(testIdSelector(TEST_IDS.viewPathBack))!);
    });
    await waitFor(() =>
      expect(container.querySelector("[data-settings-layout]")).toBeFalsy(),
    );
  });

  it("renders Settings inline on a narrow canvas", async () => {
    const { container, api } = await renderApp({ shellWidth: 600, canvasWidth: 600 });
    await waitFor(() => expect(api.getSettings).toHaveBeenCalled());

    await act(async () => {
      fireEvent.click(container.querySelector('[data-testid="sidebar-settings"]')!);
    });

    await waitFor(() =>
      expect(container.querySelector("[data-settings-layout]")).toBeTruthy(),
    );
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("sub-agent frames per tile", () => {
  it("a tile keeps the frames of the conversation it shows and drops the others", async () => {
    const { container, emitAgentSpawnEvent } = await renderApp({
      history: { sessionId: MOCK_DEFAULT_SESSION_ID, messages: [{ role: "user", content: "kept" }] },
    });
    await waitFor(() => expect(container.querySelector(testIdSelector(TEST_IDS.composerTextarea))).toBeTruthy());

    const panelToggle = container.querySelector(testIdSelector(TEST_IDS.panePanelToggle));
    if (!panelToggle) throw new Error("Missing activity panel toggle");
    fireEvent.click(panelToggle);
    await act(async () => {
      emitAgentSpawnEvent({ spawnId: "theirs", type: "start", taskState: "TASK_STATE_SUBMITTED", title: "Theirs", parentSessionId: "another-tile", childSessionId: "sub-theirs" });
    });
    expect(container.querySelector('[data-testid="chat-side-panel-subagent-row"]')).toBeNull();

    await act(async () => {
      emitAgentSpawnEvent({ spawnId: "mine", type: "start", taskState: "TASK_STATE_SUBMITTED", title: "Mine", parentSessionId: MOCK_DEFAULT_SESSION_ID, childSessionId: "sub-mine" });
    });
    await waitFor(() =>
      expect(container.querySelectorAll('[data-testid="chat-side-panel-subagent-row"]')).toHaveLength(1),
    );
    expect(container.querySelector('[data-testid="chat-side-panel-subagent-row"]')?.textContent).toContain("Mine");
  });
});
