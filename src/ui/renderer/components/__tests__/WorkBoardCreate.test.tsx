// @vitest-environment jsdom
/** The add dialog shows a refusal code from the store as its text, and any other reason as sent. */
import "../../../../../test/renderer/setup.js";
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { WorkItemCreateDialog } from "../WorkBoardPanel.js";
import { t } from "../../../../i18n/runtime.js";
import { en } from "../../../../i18n/messages/en.js";
import { ko } from "../../../../i18n/messages/ko.js";
import type { AveApi } from "../../types.js";

afterEach(() => cleanup());

async function submit(reason: string): Promise<{ error: string; onCreated: () => void; onClose: () => void }> {
  const api = { addWorkBoardItem: vi.fn(async () => ({ status: "invalid" as const, reason })) } as unknown as AveApi;
  const onCreated = vi.fn();
  const onClose = vi.fn();
  render(<WorkItemCreateDialog api={api} onClose={onClose} onCreated={onCreated} />);
  fireEvent.change(screen.getByTestId("work-board-create-title"), { target: { value: "Work" } });
  fireEvent.click(screen.getByTestId("work-board-create-submit"));
  return { error: (await screen.findByTestId("work-board-create-error")).textContent ?? "", onCreated, onClose };
}

it("says in words that no item was added while no row id can be issued, and stays open", async () => {
  const { error, onCreated, onClose } = await submit("work-item-ids-unavailable");
  expect(error).toBe(t("reasonCodes.work-item-ids-unavailable"));
  expect(onCreated).not.toHaveBeenCalled();
  expect(onClose).not.toHaveBeenCalled();
});

it("says in words that item numbers have run out, and stays open", async () => {
  const { error, onCreated, onClose } = await submit("work-item-ids-exhausted");
  expect(error).toBe(t("reasonCodes.work-item-ids-exhausted"));
  expect(onCreated).not.toHaveBeenCalled();
  expect(onClose).not.toHaveBeenCalled();
});

it("says the number must be set back in both files, the work board file and the workflow run file, in each language", () => {
  // A new id is above the run file's floor and above every id the board file shows: a number left in either one keeps ids exhausted.
  expect(en["reasonCodes.work-item-ids-exhausted"]).toMatch(/until that number is set back in both files, the work board file and the workflow run file\.$/);
  expect(ko["reasonCodes.work-item-ids-exhausted"]).toContain("작업 보드 파일과 워크플로 실행 파일 두 곳 모두에서 그 번호를 되돌리기 전까지는");
});

it("says in words that a damaged board file was left as it is, and stays open", async () => {
  const { error, onCreated, onClose } = await submit("work-board-file-not-set-aside");
  expect(error).toBe(t("reasonCodes.work-board-file-not-set-aside"));
  expect(onCreated).not.toHaveBeenCalled();
  expect(onClose).not.toHaveBeenCalled();
});

it("says in words that no item is added before the legacy board copy is finished, and stays open", async () => {
  const { error, onCreated, onClose } = await submit("work-board-copy-pending");
  expect(error).toBe(t("reasonCodes.work-board-copy-pending"));
  expect(onCreated).not.toHaveBeenCalled();
  expect(onClose).not.toHaveBeenCalled();
});

it("shows any other refusal as the store sent it", async () => {
  expect((await submit("title exceeds 200 chars")).error).toBe("title exceeds 200 chars");
});

it("picks the priority on the segmented value track: a recess, the chosen one on its raised plate, no hairlines", () => {
  render(<WorkItemCreateDialog api={{} as AveApi} onClose={vi.fn()} onCreated={vi.fn()} />);
  const option = (p: string) => screen.getByTestId(`work-board-priority-${p}`);
  const group = option("high").closest("[role=radiogroup]");
  if (!(group instanceof HTMLElement)) throw new Error("no priority track");
  expect(group.getAttribute("data-depth")).toBe("sink");
  expect(group.getAttribute("data-depth-role")).toBe("track");
  expect(group.querySelector("[data-selection-plate]")?.getAttribute("data-depth")).toBe("raise");
  for (const p of ["high", "medium", "low"]) {
    expect(option(p).getAttribute("role"), p).toBe("radio");
    expect(option(p).className.split(/\s+/).filter((token) => /^(?:border|ring-|shadow)/.test(token)), p).toEqual([]);
  }
  const checked = () => ["high", "medium", "low"].filter((p) => option(p).getAttribute("aria-checked") === "true");
  expect(checked().length).toBe(1);
  fireEvent.click(option("low"));
  expect(checked()).toEqual(["low"]);
  fireEvent.keyDown(option("low"), { key: "ArrowLeft" });
  expect(checked()).toEqual(["medium"]);
});

// The hint says an empty date means no deadline, so the date starts empty and an untouched form adds no deadline.
it("adds no deadline when the person leaves the date untouched", async () => {
  const addWorkBoardItem = vi.fn(async (_input: unknown) => ({ status: "invalid" as const, reason: "stop" }));
  render(<WorkItemCreateDialog api={{ addWorkBoardItem } as unknown as AveApi} onClose={vi.fn()} onCreated={vi.fn()} />);
  expect((screen.getByTestId("work-board-create-due") as HTMLInputElement).value).toBe("");
  fireEvent.change(screen.getByTestId("work-board-create-title"), { target: { value: "Work" } });
  fireEvent.click(screen.getByTestId("work-board-create-submit"));
  await screen.findByTestId("work-board-create-error");
  expect(addWorkBoardItem).toHaveBeenCalledTimes(1);
  expect(addWorkBoardItem.mock.calls[0]?.[0]).not.toHaveProperty("due_at");
});
