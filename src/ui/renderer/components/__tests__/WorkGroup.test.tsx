// @vitest-environment jsdom
import "../../../../../test/renderer/setup.js";
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { WorkGroupWithView as WorkGroup } from "../../../../__tests__/support/transcript-controls.js";
import { setLocale } from "../../../../i18n/runtime.js";

describe("WorkGroup step count", () => {
  afterEach(() => { setLocale("ko"); });

  it.each([
    ["en", 1, "1 step"],
    ["en", 2, "2 steps"],
    ["ko", 1, "1단계"],
    ["ko", 2, "2단계"],
  ] as const)("renders %s with %i steps as %s", (locale, count, label) => {
    setLocale(locale);
    render(<WorkGroup stepCount={count} streaming={false} revision="step-count"><div>detail</div></WorkGroup>);
    expect(screen.getByText(label, { exact: true })).toBeVisible();
  });
});

describe("WorkGroup memo boundary", () => {
  afterEach(() => cleanup());

  it("keeps historical groups stable when only rebuilt children identity changes", () => {
    let childRenders = 0;
    function Child({ label }: { label: string }) {
      childRenders += 1;
      return <div>{label}</div>;
    }

    const view = render(
      <WorkGroup stepCount={1} streaming={false} revision="stable">
        <Child label="first" />
      </WorkGroup>,
    );

    fireEvent.click(screen.getByRole("button"));
    expect(screen.getByText("first")).toBeTruthy();
    expect(childRenders).toBe(1);

    view.rerender(
      <WorkGroup stepCount={1} streaming={false} revision="stable">
        <Child label="rebuilt" />
      </WorkGroup>,
    );

    expect(screen.getByText("first")).toBeTruthy();
    expect(screen.queryByText("rebuilt")).toBeNull();
    expect(childRenders).toBe(1);

    view.rerender(
      <WorkGroup stepCount={1} streaming={false} revision="changed">
        <Child label="rebuilt" />
      </WorkGroup>,
    );

    expect(screen.getByText("rebuilt")).toBeTruthy();
    expect(childRenders).toBe(2);
  });

  it("collapses settled work when the forced display ends", () => {
    const view = render(
      <WorkGroup stepCount={1} streaming revision="streaming" forceOpen>
        <div>transient review</div>
      </WorkGroup>,
    );

    expect(screen.getByText("transient review")).toBeTruthy();

    view.rerender(
      <WorkGroup stepCount={1} streaming={false} revision="settled-forced" forceOpen>
        <div>transient review</div>
      </WorkGroup>,
    );
    expect(screen.getByText("transient review")).toBeTruthy();

    view.rerender(
      <WorkGroup stepCount={1} streaming={false} revision="settled-unforced">
        <div>transient review</div>
      </WorkGroup>,
    );
    expect(screen.queryByText("transient review")).toBeNull();
  });

  it("summarizes settled work with a localized completion duration", () => {
    render(
      <WorkGroup stepCount={3} streaming={false} revision="completed" turnDurationMs={72_000} completed>
        <div>completed detail</div>
      </WorkGroup>,
    );

    const header = screen.getByRole("button");
    expect(header.textContent).toContain("작업 완료 1분 12초");
    expect(header.textContent).not.toContain("단계");
  });
});
