// @vitest-environment jsdom
import "../../../../../../test/renderer/setup.js";
import { expect, it, vi } from "vitest";
import { renderHook } from "@testing-library/react";
import { useStatusBarNotifications } from "../use-status-bar-notifications.js";
import { sanitizeToastField } from "../toast-field.js";
import type { AveApi } from "../../../types.js";

// Main already caps a body at 80 code points and marks the cut with "…". The bell must show that mark, or a cut text reads
// as finished words ("…SECRET-CODE): age").
it("keeps the cut mark main put on a capped body", () => {
  let deliver: ((payload: unknown) => void) | undefined;
  const api = { onNotificationToast: (cb: (payload: unknown) => void) => { deliver = cb; return () => {}; } } as unknown as AveApi;
  const receiveToast = vi.fn((_id: string, _input: { message: string }) => "id");
  renderHook(() => useStatusBarNotifications({ api, receiveToast, pushToast: vi.fn() }));
  const body = `${"가".repeat(79)}😀…`;
  deliver?.({ id: "main:1", createdAt: 1, kind: "turn-end", title: "응답 완료", body });
  expect(receiveToast.mock.calls[0]?.[1].message).toBe(`응답 완료: ${body}`);
});

it("cuts a field on a code point and marks the cut", () => {
  expect(sanitizeToastField(`ab😀cd`, 3)).toBe("ab😀…");
  expect(sanitizeToastField("abc", 3)).toBe("abc");
});
