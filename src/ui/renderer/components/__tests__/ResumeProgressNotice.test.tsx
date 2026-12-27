// @vitest-environment jsdom
import "../../../../../test/renderer/setup.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import { WorkGroupWithView as WorkGroup } from "../../../../__tests__/support/transcript-controls.js";
import { LOADING_REVEAL_DELAY_MS } from "../../../../components/ui/loader.js";
import { setLocale } from "../../../../i18n/runtime.js";
import type { ResumeProgress } from "../../../../shared/compact-status.js";
import { ResumeProgressNotice } from "../ResumeProgressNotice.js";
import { ResumeInProgressContext } from "../transcript-log-context.js";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  setLocale("ko");
});

describe("conversation resume status", () => {
  it("delays the opening notice and removes it as soon as the session settles", () => {
    vi.useFakeTimers();
    setLocale("ko");
    const view = render(<ResumeProgressNotice opening progress={undefined} />);
    expect(screen.queryByRole("status")).toBeNull();
    act(() => { vi.advanceTimersByTime(LOADING_REVEAL_DELAY_MS); });
    expect(screen.getByRole("status")).toHaveTextContent("대화를 여는 중…");
    expect(screen.getByRole("status").querySelector("[data-loader]")).toBeTruthy();
    view.rerender(<ResumeProgressNotice opening={false} progress={undefined} />);
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("announces each stage once instead of duplicating the active thinking header", () => {
    setLocale("ko");
    const stage = (progress?: ResumeProgress) => (
      <>
        <ResumeInProgressContext.Provider value={!!progress}>
          <WorkGroup stepCount={0} streaming revision="start">{null}</WorkGroup>
        </ResumeInProgressContext.Provider>
        <ResumeProgressNotice opening={false} progress={progress} />
      </>
    );
    const view = render(stage());
    expect(screen.getByText("생각 중...")).toBeVisible();
    for (const [progress, label] of [
      [{ stage: "reading" }, "대화 기록을 읽는 중…"],
      [{ stage: "planning" }, "요약할 범위를 정하는 중…"],
      [{ stage: "summarizing", current: 2, total: 3 }, "최근 대화 요약 중 (2/3)"],
      [{ stage: "merging" }, "요약을 합치는 중…"],
      [{ stage: "archiving" }, "원본 대화를 보관하는 중…"],
      [{ stage: "ready" }, "이어서 답변을 준비하는 중…"],
    ] as const) {
      view.rerender(stage(progress));
      expect(screen.getByRole("status")).toHaveTextContent(label);
      expect(screen.queryByText("생각 중...")).toBeNull();
      expect(view.container.querySelectorAll("[data-loader]")).toHaveLength(1);
    }
    view.rerender(stage());
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.getByText("생각 중...")).toBeVisible();
  });

  it("wraps a long label and omits invalid block counts", () => {
    setLocale("en");
    const view = render(<ResumeProgressNotice opening={false} progress={{ stage: "summarizing", current: 1, total: 3 }} />);
    expect(screen.getByText("Summarizing recent messages (1/3)")).toHaveClass("min-w-0", "whitespace-normal");
    view.rerender(<ResumeProgressNotice opening={false} progress={{ stage: "summarizing", current: 4, total: 3 }} />);
    expect(screen.getByRole("status")).toHaveTextContent("Summarizing recent messages…");
  });
});
