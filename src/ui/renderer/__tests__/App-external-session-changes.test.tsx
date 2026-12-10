// @vitest-environment jsdom
/** A rename, pin or unread mark made through the app-control API shows up in the sidebar without a reload. */
import "../../../../test/renderer/setup.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, render, waitFor } from "@testing-library/react";
import { App } from "../App.js";
import { makeMockAveApi, makeMockAveNamespace, MOCK_DEFAULT_SESSION_ID } from "../../../../test/renderer/mock-ave-api.js";
import type { ChatSessionsDeletedEvent, WorkspaceRootRemovedEvent } from "../../../shared/app-control-events.js";

describe("App — conversation changes made outside the renderer", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("refetches the conversation list and pins when main says rows changed", async () => {
    const { api } = makeMockAveApi({});
    const { ns } = makeMockAveNamespace();
    let changed: (() => void) | undefined;
    api.onChatSessionsChanged.mockImplementation((handler: () => void) => {
      changed = handler;
      return () => { changed = undefined; };
    });
    vi.stubGlobal("aveApi", api);
    vi.stubGlobal("ave", ns);
    (window as unknown as { aveApi: unknown }).aveApi = api;
    (window as unknown as { ave: unknown }).ave = ns;
    render(<App />);

    await waitFor(() => expect(changed).toBeDefined());
    await waitFor(() => expect(api.chatSessions).toHaveBeenCalled());
    await waitFor(() => expect(api.starredList).toHaveBeenCalled());
    const sessionsBefore = api.chatSessions.mock.calls.length;
    const starredBefore = api.starredList.mock.calls.length;

    act(() => changed?.());

    await waitFor(() => expect(api.chatSessions.mock.calls.length).toBeGreaterThan(sessionsBefore));
    await waitFor(() => expect(api.starredList.mock.calls.length).toBeGreaterThan(starredBefore));
  });

  function renderWith(roots?: Array<{ path: string; isDefault: boolean }>) {
    const { api } = makeMockAveApi({});
    const { ns } = makeMockAveNamespace(roots ? { workspaceRoots: roots } : {});
    let deleted: ((event: ChatSessionsDeletedEvent) => void) | undefined;
    let removed: ((event: WorkspaceRootRemovedEvent) => void) | undefined;
    api.onChatSessionsDeleted.mockImplementation((handler: (event: ChatSessionsDeletedEvent) => void) => {
      deleted = handler;
      return () => { deleted = undefined; };
    });
    api.onWorkspaceRootRemoved.mockImplementation((handler: (event: WorkspaceRootRemovedEvent) => void) => {
      removed = handler;
      return () => { removed = undefined; };
    });
    vi.stubGlobal("aveApi", api);
    vi.stubGlobal("ave", ns);
    (window as unknown as { aveApi: unknown }).aveApi = api;
    (window as unknown as { ave: unknown }).ave = ns;
    render(<App />);
    return { api, ns, deleted: () => deleted, removed: () => removed };
  }

  it("restarts the tile that held a conversation deleted from outside, and leaves the tile for one it did not hold", async () => {
    const rendered = renderWith();
    await waitFor(() => expect(rendered.deleted()).toBeDefined());
    await waitFor(() => expect(rendered.api.chatMainActiveState).toHaveBeenCalled());
    rendered.api.chatNew.mockClear();

    await act(async () => { rendered.deleted()?.({ sessions: [{ sessionId: "sess-elsewhere", wasLoaded: false }] }); });
    expect(rendered.api.chatNew).not.toHaveBeenCalled();

    await act(async () => { rendered.deleted()?.({ sessions: [{ sessionId: MOCK_DEFAULT_SESSION_ID, wasLoaded: true }] }); });
    await waitFor(() => expect(rendered.api.chatNew).toHaveBeenCalledTimes(1));
  });

  it("refetches the project list when main says a project was removed from outside", async () => {
    const rendered = renderWith([{ path: "/ws", isDefault: true }, { path: "/work/alice-app", isDefault: false }]);
    await waitFor(() => expect(rendered.removed()).toBeDefined());
    await waitFor(() => expect(rendered.ns.workspace.listRoots).toHaveBeenCalled());
    const before = rendered.ns.workspace.listRoots.mock.calls.length;

    await act(async () => { rendered.removed()?.({ root: "/work/alice-app" }); });

    await waitFor(() => expect(rendered.ns.workspace.listRoots.mock.calls.length).toBeGreaterThan(before));
  });
});
