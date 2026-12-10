// @vitest-environment jsdom
/** A rename, pin or unread mark made through the app-control API shows up in the sidebar without a reload. */
import "../../../../test/renderer/setup.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, render, waitFor } from "@testing-library/react";
import { App } from "../App.js";
import { makeMockAveApi, makeMockAveNamespace } from "../../../../test/renderer/mock-ave-api.js";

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
});
