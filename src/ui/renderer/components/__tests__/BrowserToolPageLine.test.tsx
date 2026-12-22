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

const MOVED_URL = "https://ko.example/wiki/%ED%95%9C%EA%B8%80";

async function windowWithTab(rendererTabId: string | null, tab: { owner?: string; url?: string } = {}) {
  const state: BrowserTabControlState = { revision: 1, tabs: rendererTabId === null ? [] : [{ tabId: "tab-2", rendererTabId, kind: "embedded",
    url: tab.url ?? MOVED_URL, title: "", mode: "human", owner: { sessionId: tab.owner ?? "s1" }, lease: null, generation: 1,
    openerTabId: null } as unknown as BrowserTabControlState["tabs"][number]] };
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
    const moved = fenceBrowserContent({ tabId: "tab-2", url: MOVED_URL, title: "" });
    render(<BrowserToolPageLines sessionId="s1" groups={turn({ name: "browser_tab_new", result: OPENED }, { name: "browser_navigate", result: moved })} trail={new Map()} />);
    expect(screen.getAllByTestId("browser-tool-page-line").map((line) => line.textContent)).toEqual(["https://ko.example/wiki/한글"]);
    fireEvent.click(screen.getByRole("button", { name: "페이지 보기" }));
    expect(selectTab).toHaveBeenCalledWith("browser:7");
  });

  it("follows the page as the agent moves inside it, so 페이지 보기 stays", async () => {
    // A click or another page action reports the address the page is at now; the line still comes only from the call
    // that opened the page, but expects the tab at the latest reported address.
    const selectTab = await windowWithTab("browser:7");
    const clicked = fenceBrowserContent({ tabId: "tab-2", url: MOVED_URL, title: "한글" });
    render(<BrowserToolPageLines sessionId="s1" groups={turn({ name: "browser_tab_new", result: OPENED }, { name: "browser_click", result: clicked })} trail={new Map()} />);
    expect(screen.getAllByTestId("browser-tool-page-line").map((line) => line.textContent)).toEqual(["한글"]);
    fireEvent.click(screen.getByRole("button", { name: "페이지 보기" }));
    expect(selectTab).toHaveBeenCalledWith("browser:7");
  });

  it("does not list a page only a non-opening action reported", async () => {
    await windowWithTab("browser:7");
    const view = render(<BrowserToolPageLines sessionId="s1" groups={turn({ name: "browser_click", result: fenceBrowserContent({ tabId: "tab-2", url: MOVED_URL }) })} trail={new Map()} />);
    expect(view.queryByTestId("browser-tool-page-line")).toBeNull();
  });

  it("keeps naming a page that is closed or is no longer this conversation's, without the action", async () => {
    // Tab handles restart at tab-1 on every app start, so an id alone can name another conversation's page, or this
    // conversation's later page at another address. Only the owner and the address together say it is still that page.
    for (const tab of [null, { owner: "s2" }, { url: "https://other.example/" }] as const) {
      __resetBrowserTabBridgeForTest();
      const selectTab = await windowWithTab(tab === null ? null : "browser:7", tab ?? {});
      const view = render(<BrowserToolPageLines sessionId="s1" groups={turn({ name: "browser_navigate", result: fenceBrowserContent({ tabId: "tab-2", url: MOVED_URL, title: "한글" }) })} trail={new Map()} />);
      expect(view.getByTestId("browser-tool-page-line").textContent).toBe("한글");
      expect(view.queryByRole("button", { name: "페이지 보기" })).toBeNull();
      expect(selectTab).not.toHaveBeenCalled();
      view.unmount();
    }
  });

  it("names a spoofing address by its real host", async () => {
    await windowWithTab(null);
    const spoof = fenceBrowserContent({ tabId: "tab-2", url: "https://google.com%EF%BC%8Fsecure@evil.example/", title: "" });
    render(<BrowserToolPageLines sessionId="s1" groups={turn({ name: "browser_tab_new", result: spoof })} trail={new Map()} />);
    expect(screen.getByTestId("browser-tool-page-line").textContent).toBe("https://evil.example/");
  });

  it("draws nothing for a failed call or for a tool that opens no page", async () => {
    await windowWithTab("browser:7");
    for (const [name, result, status] of [
      ["browser_tab_new", OPENED, "error"],
      ["browser_snapshot", OPENED, "done"],
      ["browser_tab_new", "{\"tabId\":\"tab-2\"}", "done"],
    ] as const) {
      const view = render(<BrowserToolPageLines sessionId="s1" groups={turn({ name, result, status })} trail={new Map()} />);
      expect(view.queryByTestId("browser-tool-page-line")).toBeNull();
      view.unmount();
    }
  });

  it("names the page a browser_execute script opened and follows later scripts inside it", async () => {
    const selectTab = await windowWithTab("browser:7");
    const opened = fenceBrowserContent({ done: "browser_execute", calls: 2, tabId: "tab-2", url: "https://ko.example/wiki/%EC%84%B8%EC%A2%85", title: "세종 - 백과", opened: true });
    const clicked = fenceBrowserContent({ done: "browser_execute", calls: 1, tabId: "tab-2", url: MOVED_URL, title: "한글" });
    render(<BrowserToolPageLines sessionId="s1" groups={turn({ name: "browser_execute", result: opened }, { name: "browser_execute", result: clicked })} trail={new Map()} />);
    expect(screen.getAllByTestId("browser-tool-page-line").map((line) => line.textContent)).toEqual(["한글"]);
    fireEvent.click(screen.getByRole("button", { name: "페이지 보기" }));
    expect(selectTab).toHaveBeenCalledWith("browser:7");
  });

  it("does not list a page a browser_execute script only acted in", async () => {
    await windowWithTab("browser:7");
    const acted = fenceBrowserContent({ done: "browser_execute", calls: 1, tabId: "tab-2", url: MOVED_URL, title: "한글" });
    const view = render(<BrowserToolPageLines sessionId="s1" groups={turn({ name: "browser_execute", result: acted })} trail={new Map()} />);
    expect(view.queryByTestId("browser-tool-page-line")).toBeNull();
  });
});
