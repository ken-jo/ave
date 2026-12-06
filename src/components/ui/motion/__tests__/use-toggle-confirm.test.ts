// @vitest-environment jsdom
import "../../../../../test/renderer/setup.js";
import { renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { useToggleConfirm } from "../use-toggle-confirm.js";

describe("useToggleConfirm", () => {
  it("never pulses a value that was already on when the owner mounted", () => {
    const { result, rerender } = renderHook(({ on }) => useToggleConfirm(on), { initialProps: { on: true } });
    expect(result.current).toBe(false);
    rerender({ on: true });
    expect(result.current).toBe(false);
  });

  it("pulses when the user turns it on, stops when it turns off, and pulses again on the next turn-on", () => {
    const { result, rerender } = renderHook(({ on }) => useToggleConfirm(on), { initialProps: { on: false } });
    expect(result.current).toBe(false);
    rerender({ on: true });
    expect(result.current).toBe(true);
    rerender({ on: false });
    expect(result.current).toBe(false);
    rerender({ on: true });
    expect(result.current).toBe(true);
  });

  it("pulses a restored value that the user turned off and on again", () => {
    const { result, rerender } = renderHook(({ on }) => useToggleConfirm(on), { initialProps: { on: true } });
    rerender({ on: false });
    rerender({ on: true });
    expect(result.current).toBe(true);
  });
});
