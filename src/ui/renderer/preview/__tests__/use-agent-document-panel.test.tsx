import { act, renderHook, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useAgentDocumentPanel } from "../use-agent-document-panel.js";
import { useWorkspaceTabs } from "../workspace-tabs.js";
import { openDocumentInPanel } from "../agent-document-bridge.js";
import type { ChatPreviewTarget } from "../preview-targets.js";

const path = "/workspace/book.xlsx";
const existing: ChatPreviewTarget = { id: "existing-file", kind: "file", path, title: "book.xlsx", sourceLabel: "read_document", createdOrder: 0, canOpenExternal: false };
afterEach(() => { document.body.replaceChildren(); vi.restoreAllMocks(); });

function mount(options: { initialTargets?: ChatPreviewTarget[]; allowOpen?: boolean } = {}) {
  const element = document.createElement("div"); document.body.append(element);
  vi.spyOn(element, "getClientRects").mockReturnValue([{}] as unknown as DOMRectList);
  const addTarget = vi.fn();
  const hook = renderHook(({ sessionId }: { sessionId: string }) => {
    const workspaceTabs = useWorkspaceTabs();
    const [targets, setTargets] = useState<ChatPreviewTarget[]>(options.initialTargets ?? []);
    const [panelVisible, setPanelVisible] = useState(false);
    const pageOpener = useAgentDocumentPanel({ api: undefined, sessionId, workspaceTabs, targets,
      panelVisible, panelHidden: false, element: () => element,
      addTarget: (_sessionId, target) => { addTarget(target); setTargets((previous) => [...previous, target]); },
      openPanel: () => { if (options.allowOpen !== false) setPanelVisible(true); },
    });
    return { pageOpener, workspaceTabs, panelVisible, targets };
  }, { initialProps: { sessionId: "one" } });
  return { ...hook, addTarget, element };
}

describe("agent document panel commit", () => {
  it("selects a fixture file target and only acknowledges after the panel and tab selection commit", async () => {
    const hook = mount();
    let opened!: Promise<boolean>;
    act(() => { opened = openDocumentInPanel(path, "one", Date.now() + 1000); });
    expect(await opened).toBe(true);
    expect(hook.result.current.panelVisible).toBe(true);
    expect(hook.result.current.targets).toContainEqual(expect.objectContaining({ path, kind: "file" }));
    expect(hook.result.current.workspaceTabs.tabs).toHaveLength(1);
    hook.unmount();
  });
  it("reuses an existing pinned file tab", async () => {
    const hook = mount({ initialTargets: [existing] });
    act(() => hook.result.current.workspaceTabs.openPinned({ source: "preview", targetId: existing.id }));
    const id = hook.result.current.workspaceTabs.activeTabId;
    let opened!: Promise<boolean>;
    act(() => { opened = openDocumentInPanel(path, "one", Date.now() + 1000); });
    expect(await opened).toBe(true);
    expect(hook.result.current.workspaceTabs.activeTabId).toBe(id);
    expect(hook.result.current.workspaceTabs.tabs).toHaveLength(1);
    expect(hook.addTarget).not.toHaveBeenCalled();
    hook.unmount();
  });
  it("does not claim success while the panel stays hidden and cleans the pending wait on a session switch", async () => {
    const hook = mount({ allowOpen: false });
    let opened!: Promise<boolean>, settled = false;
    act(() => { opened = openDocumentInPanel(path, "one", Date.now() + 1000).then((value) => { settled = true; return value; }); });
    await Promise.resolve(); expect(settled).toBe(false);
    hook.rerender({ sessionId: "two" });
    expect(await opened).toBe(false);
    hook.unmount();
  });
  it("cleans a pending wait when the request expires", async () => {
    const hook = mount({ allowOpen: false });
    let opened!: Promise<boolean>;
    act(() => { opened = openDocumentInPanel(path, "one", Date.now() + 30); });
    await waitFor(async () => expect(await opened).toBe(false));
    hook.unmount();
  });
});

describe("a page the conversation made", () => {
  const payload = { kind: "ave.render_html" as const, title: "보고서", html: "<p>x</p>", warnings: [] };
  const own: ChatPreviewTarget = { id: "html:own", kind: "html", title: "보고서", sourceLabel: "builtin", createdOrder: 3, toolUseId: "own", payload };
  const shown = (hook: ReturnType<typeof mount>) => {
    const { tabs, activeTabId } = hook.result.current.workspaceTabs;
    return tabs.find((tab) => tab.id === activeTabId)?.content ?? null;
  };
  const field = (surface: string) => {
    const dock = document.createElement("div"); dock.dataset.composerSurface = surface;
    const input = document.createElement("textarea"); dock.append(input); document.body.append(dock); input.focus();
    return input;
  };

  it("opens in its tab on a click, and fronts that tab the next time", () => {
    const hook = mount({ initialTargets: [own] });
    act(() => hook.result.current.pageOpener.open("own", payload));
    expect(shown(hook)).toEqual({ source: "preview", targetId: "html:own" });
    expect(hook.result.current.panelVisible).toBe(true);
    act(() => hook.result.current.workspaceTabs.addTab("browser"));
    act(() => hook.result.current.pageOpener.open("own", payload));
    expect(shown(hook)).toEqual({ source: "preview", targetId: "html:own" });
    expect(hook.result.current.workspaceTabs.tabs).toHaveLength(2);
    expect(hook.addTarget).not.toHaveBeenCalled();
  });

  it("opens a page of the side chat or a sub-agent too, which the conversation's own list lacks", () => {
    const hook = mount();
    act(() => hook.result.current.pageOpener.open("theirs", payload));
    expect(hook.result.current.targets).toEqual([expect.objectContaining({ id: "html:theirs", kind: "html", title: "보고서", payload })]);
    expect(shown(hook)).toEqual({ source: "preview", targetId: "html:theirs" });
  });

  it("takes only the tab of an earlier page that opened by itself", () => {
    const page = (id: string): ChatPreviewTarget => ({ ...own, id: `html:${id}`, toolUseId: id });
    const hook = mount({ initialTargets: ["first", "second", "clicked", "last"].map(page).concat(existing) });
    const { result } = hook;
    const contents = () => result.current.workspaceTabs.tabs.map(({ content }) => content?.source === "preview" ? content.targetId : content?.url);
    const finish = (id: string) => act(() => result.current.pageOpener.openFinished(id, payload, "one"));
    act(() => result.current.workspaceTabs.openInEphemeral({ source: "browser", url: "https://a.example/" }));
    finish("first");
    expect(contents()).toEqual(["https://a.example/", "html:first"]);
    finish("second");
    expect(contents()).toEqual(["https://a.example/", "html:second"]);
    // A file or site the person opens leaves the page alone, too.
    act(() => result.current.workspaceTabs.openInEphemeral({ source: "preview", targetId: existing.id }));
    expect(contents()).toEqual([existing.id, "html:second"]);
    // Asked for with the button, the page stays.
    act(() => result.current.pageOpener.open("second", payload));
    finish("last");
    expect(contents()).toEqual([existing.id, "html:second", "html:last"]);
    // Picked from the panel's list, it stays as well.
    act(() => result.current.workspaceTabs.openInEphemeral({ source: "preview", targetId: "html:last" }));
    finish("clicked");
    expect(contents()).toEqual([existing.id, "html:second", "html:last", "html:clicked"]);
  });

  it("opens by itself when it is finished, and leaves the caret in the message box", () => {
    const hook = mount({ initialTargets: [own] });
    const messageBox = field("main");
    act(() => hook.result.current.pageOpener.openFinished("own", payload, "one"));
    expect(shown(hook)).toEqual({ source: "preview", targetId: "html:own" });
    expect(document.activeElement).toBe(messageBox);
  });

  it.each<[string, string | undefined, (hook: ReturnType<typeof mount>) => void]>([
    ["for another conversation", "two", () => undefined],
    ["for a transcript without a conversation", undefined, () => undefined],
    ["in a chat that is behind another view", "one", (hook) => hook.element.setAttribute("inert", "")],
    ["while the person types in the side chat", "one", () => { field("side"); }],
  ])("does not open by itself %s", (_when, sessionId, arrange) => {
    const hook = mount({ initialTargets: [own] });
    arrange(hook);
    act(() => hook.result.current.pageOpener.openFinished("own", payload, sessionId));
    expect(hook.result.current.workspaceTabs.tabs).toEqual([]);
    expect(hook.result.current.panelVisible).toBe(false);
  });
});
