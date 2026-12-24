// @vitest-environment jsdom
import "../../../../../test/renderer/setup.js";
import { act, render, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { installMockAveApi } from "../../../../../test/renderer/mock-ave-api.js";
import { CrashNotice } from "../CrashNotice.js";

const useBannerNotice = vi.hoisted(() => vi.fn());
vi.mock("../../context/NotificationHistoryContext.js", () => ({ useBannerNotice }));

describe("CrashNotice", () => {
  beforeEach(() => useBannerNotice.mockClear());

  it("adds one entry after a crash", async () => {
    const api = installMockAveApi();
    vi.mocked(api.getErrorReportContext).mockResolvedValue({ ok: true, context: { version: "0.17.0", platform: "darwin", osVersion: "15.5", arch: "arm64", lines: [] } });
    render(<CrashNotice />);
    await waitFor(() => expect(useBannerNotice).toHaveBeenLastCalledWith("previous-crash", expect.objectContaining({ severity: "info" })));
    expect(vi.mocked(api.getErrorReportContext).mock.calls).toEqual([["crash-notice"]]);
    const notice = useBannerNotice.mock.lastCall?.[1];
    act(() => notice.onClear());
    expect(vi.mocked(api.getErrorReportContext).mock.lastCall).toEqual(["crash-notice-settled"]);
    vi.mocked(api.getErrorReportContext).mockClear();
    await act(async () => notice.actions[0].run());
    expect(api.getErrorReportContext).toHaveBeenCalledWith("crash-notice-settled");
  });

  it("adds none after a normal end", async () => {
    const api = installMockAveApi();
    render(<CrashNotice />);
    await waitFor(() => expect(api.getErrorReportContext).toHaveBeenCalled());
    await act(async () => undefined);
    expect(useBannerNotice).toHaveBeenLastCalledWith("previous-crash", null);
  });
});
