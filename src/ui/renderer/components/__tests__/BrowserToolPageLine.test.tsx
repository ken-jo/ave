// @vitest-environment jsdom
import "../../../../../test/renderer/setup.js";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fenceBrowserContent } from "../../../../tools/browser-tools-execute.js";
import type { BrowserTabControlState } from "../../../../shared/browser-surface.js";
import type { AveApi } from "../../types.js";
import { __resetBrowserTabBridgeForTest, registerBrowserTabHost } from "../../preview/agent-browser-bridge.js";
import type { ChatEntry } from "../../../../lib/chat-stream-state.js";
import { BrowserToolPageLines } from "../BrowserToolPageLine.js";

const OPENED = fenceBrowserContent({ tabId: "tab-2", url: "https://ko.example/wiki/%EC%84%B8%EC%A2%85", title: "세종 - 백과", openedBy: "agent" });

async function windowWithTab(rendererTabId: string | null) {
  const state: BrowserTabControlState = { revision: 1, tabs: rendererTabId === null ? [] : [{ tabId: "tab-2", rendererTabId, kind: "embedded",
    mode: "human", owner: { sessionId: "s1" }, lease: null, generation: 1, openerTabId: null } as unknown as BrowserTabControlState["tabs"][number]] };
  const api = { browserTabs: { onTabOp: () => () => undefined, onControl: () => () => undefined, getState: async () => state } } as unknown as AveApi;
  const selectTab = vi.fn();
  registerBrowserTabHost(api, { sessionId: () => "s1", hasTab: (id) => id === rendererTabId, selectTab, closeTab: vi.fn() });
  await act(async () => { await Promise.resolve(); });
  return selectTab;
}

afterEach(() => { cleanup(); __resetBrowserTabBridgeForTest(); });

function turn(...tools: Array<{ name: string; result: string; status?: "done" | "error" }>): ChatEntry[] {
  return [{ kind: "tool_group", groupId: "g1", groupIds: ["g1"], status: "done",
    tools: tools.map((tool, index) => ({ toolUseId: `t${index}`, displayOrder: index, startedAt: 0, input: {}, status: "done", ...tool })) } as ChatEntry];
}

describe("BrowserToolPageLines", () => {
  it("names the page the agent opened and shows it with one click", async () => {
    const selectTab = await windowWithTab("browser:7");
    // Opening the page and then moving it lists it once, under its latest name.
    const moved = fenceBrowserContent({ tabId: "tab-2", url: "https://ko.example/wiki/%ED%95%9C%EA%B8%80", title: "" });
    render(<BrowserToolPageLines groups={turn({ name: "browser_tab_new", result: OPENED }, { name: "browser_navigate", result: moved })} />);
    expect(screen.getAllByTestId("browser-tool-page-line").map((line) => line.textContent)).toEqual(["https://ko.example/wiki/한글"]);
    fireEvent.click(screen.getByRole("button", { name: "페이지 보기" }));
    expect(selectTab).toHaveBeenCalledWith("browser:7");
  });

  it("draws nothing once the page is closed, for a failed call, or for a tool that opens no page", async () => {
    await windowWithTab(null);
    const closed = render(<BrowserToolPageLines groups={turn({ name: "browser_tab_new", result: OPENED })} />);
    expect(closed.queryByTestId("browser-tool-page-line")).toBeNull();
    closed.unmount();
    __resetBrowserTabBridgeForTest();
    await windowWithTab("browser:7");
    for (const [name, result, status] of [
      ["browser_tab_new", OPENED, "error"],
      ["browser_snapshot", OPENED, "done"],
      ["browser_tab_new", "{\"tabId\":\"tab-2\"}", "done"],
    ] as const) {
      const view = render(<BrowserToolPageLines groups={turn({ name, result, status })} />);
      expect(view.queryByTestId("browser-tool-page-line")).toBeNull();
      view.unmount();
    }
  });
});
