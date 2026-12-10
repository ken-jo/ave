// @vitest-environment jsdom
import "../../../../test/renderer/setup.js";
import { afterEach, expect, it, vi } from "vitest";
import { act, render, waitFor } from "@testing-library/react";
import { App } from "../App.js";
import { makeMockAveApi, makeMockAveNamespace } from "../../../../test/renderer/mock-ave-api.js";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

// A deleted task takes its stage sessions with it, so the conversation list reads again instead of keeping rows that open nothing.
it("reads the conversation list again when a work-board item is deleted", async () => {
  const { api, emitWorkBoardItemChanged } = makeMockAveApi({});
  const { ns } = makeMockAveNamespace();
  vi.stubGlobal("aveApi", api);
  vi.stubGlobal("ave", ns);
  (window as unknown as { aveApi: unknown }).aveApi = api;
  (window as unknown as { ave: unknown }).ave = ns;
  render(<App />);
  await waitFor(() => expect(api.chatSessions).toHaveBeenCalled());
  const updated = vi.mocked(api.chatSessions).mock.calls.length;
  await act(async () => { emitWorkBoardItemChanged({ itemId: 4, change: "updated", changedAt: "x" }); });
  const removed = vi.mocked(api.chatSessions).mock.calls.length;
  await act(async () => { emitWorkBoardItemChanged({ itemId: 4, change: "removed", changedAt: "x" }); });
  await waitFor(() => expect(vi.mocked(api.chatSessions).mock.calls.length).toBeGreaterThan(removed));
  expect(removed).toBe(updated);
});
