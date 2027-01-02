// @vitest-environment jsdom
import "../../../../../../test/renderer/setup.js";
import { expect, it, vi } from "vitest";
import { renderHook, waitFor } from "@testing-library/react";
import { t } from "../../../../../i18n/runtime.js";
import type { NoticeInput } from "../../../notification-history.js";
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

it.each([
  ["shown", undefined],
  [null, undefined],
  ["gone", "notificationCenter.copyGone"],
  [new Error("no answer"), "folderView.revealFailed"],
] as const)("asks for the file by the notice's number only (answer: %s)", async (answer, said) => {
  let deliver: ((payload: unknown) => void) | undefined;
  const revealNoticeFile = vi.fn(async () => { if (answer instanceof Error) throw answer; return answer; });
  const api = { onNotificationToast: (cb: (payload: unknown) => void) => { deliver = cb; return () => {}; }, revealNoticeFile } as unknown as AveApi;
  const receiveToast = vi.fn((_id: string, _input: NoticeInput) => "id");
  const pushToast = vi.fn();
  renderHook(() => useStatusBarNotifications({ api, receiveToast, pushToast }));
  deliver?.({ id: "main:1", createdAt: 1, kind: "system", title: "T", body: "B" });
  expect(receiveToast.mock.calls[0]?.[1].action).toBeUndefined();
  deliver?.({ id: "main:2", createdAt: 1, kind: "system", title: "T", body: "B…", detail: "B and more", hasFile: true });
  const row = receiveToast.mock.calls[1]?.[1];
  expect(row).toMatchObject({ title: "T", message: "T: B…", detail: "B and more" });
  row?.action?.run();
  expect(revealNoticeFile).toHaveBeenCalledExactlyOnceWith("main:2");
  await Promise.allSettled([revealNoticeFile.mock.results[0]?.value]);
  if (said) await waitFor(() => expect(pushToast).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message: t(said) })));
  else expect(pushToast).not.toHaveBeenCalled();
});

it("cuts a field on a code point and marks the cut", () => {
  expect(sanitizeToastField(`ab😀cd`, 3)).toBe("ab😀…");
  expect(sanitizeToastField("abc", 3)).toBe("abc");
});
