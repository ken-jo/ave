// @vitest-environment jsdom
import "../../../../../../test/renderer/setup.js";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HomeStartBand } from "../HomeStartBand.js";
import type { StartChip } from "../start-chips.js";

const NOW = new Date(2026, 11, 7, 14, 20).getTime();
const CHIPS: StartChip[] = [
  { kind: "routine-failing", routineId: "deps", title: "설치 스크립트 점검", streak: 3 },
  { kind: "approvals", count: 2, oldestArrivedAt: new Date(NOW - 40 * 60_000).toISOString() },
  { kind: "away", summary: { since: new Date(NOW - 86_400_000).toISOString(), completed: 5, failed: 1, needsYou: 2, partial: false } },
  { kind: "latest-chat", sessionId: "s1", title: "릴리즈 노트", modifiedAt: new Date(NOW - 10 * 60_000).toISOString() },
];

describe("HomeStartBand", () => {
  afterEach(() => vi.useRealTimers());

  it("draws each chip with its reason, and a chip fills the input without starting anything", () => {
    vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
    const onStart = vi.fn(async () => true);
    render(<HomeStartBand chips={CHIPS} inDefaultProject={false} now={NOW} onStart={onStart} onContinueChat={vi.fn()} />);
    const chips = screen.getAllByTestId("home-start-chip");
    expect(chips.map((chip) => chip.textContent)).toEqual([
      "\"설치 스크립트 점검\" 루틴이 실패하는 원인을 찾아 고쳐 줘3회 연속 실패",
      "대기 중인 확인 2건을 같이 살펴보자가장 오래된 건 40분 전 도착",
      "자리 비운 사이 끝난 일과 실패한 일을 요약해 줘자리 비운 사이 8건",
      "\"릴리즈 노트\" 대화에서 하던 일을 이어서 하자최근 대화 · 10분",
    ]);
    fireEvent.click(chips[1] as HTMLElement);
    const input = screen.getByTestId("home-start-input") as HTMLInputElement;
    expect(input.value).toBe("대기 중인 확인 2건을 같이 살펴보자");
    expect(document.activeElement).toBe(input);
    expect(onStart).not.toHaveBeenCalled();
  });

  it("reopens the latest chat with a draft in its own composer, not a new chat, and sends nothing", () => {
    const onStart = vi.fn(async () => true);
    const onContinueChat = vi.fn();
    render(<HomeStartBand chips={CHIPS} inDefaultProject={false} now={NOW} onStart={onStart} onContinueChat={onContinueChat} />);
    fireEvent.click(screen.getAllByTestId("home-start-chip")[3] as HTMLElement);
    expect(onContinueChat).toHaveBeenCalledWith("s1", "하던 일을 이어서 하자.");
    expect((screen.getByTestId("home-start-input") as HTMLInputElement).value).toBe("");
    expect(onStart).not.toHaveBeenCalled();
  });

  it("says a single failure and an approval count with no arrival time plainly", () => {
    render(<HomeStartBand
      chips={[{ kind: "routine-failing", routineId: "a", title: "A", streak: 1 }, { kind: "approvals", count: 1, oldestArrivedAt: null }]}
      inDefaultProject={false}
      now={NOW}
      onStart={vi.fn(async () => true)}
      onContinueChat={vi.fn()}
    />);
    expect(screen.getAllByTestId("home-start-chip").map((chip) => chip.textContent)).toEqual([
      "\"A\" 루틴이 실패하는 원인을 찾아 고쳐 줘최근 실행 실패",
      "대기 중인 확인 1건을 같이 살펴보자1건 대기",
    ]);
  });

  it("is the input alone when nothing is offered", () => {
    render(<HomeStartBand chips={[]} inDefaultProject={false} now={NOW} onStart={vi.fn(async () => true)} onContinueChat={vi.fn()} />);
    expect(screen.queryByTestId("home-start-chips")).toBeNull();
    expect(screen.getByRole("textbox", { name: "이 프로젝트의 새 대화" })).toBeTruthy();
  });

  it("starts a chat with what was typed, empties the input once it opened, and keeps the text when it was refused", async () => {
    const onStart = vi.fn(async (_text: string) => false);
    render(<HomeStartBand chips={[]} inDefaultProject now={NOW} onStart={onStart} onContinueChat={vi.fn()} />);
    const input = screen.getByRole("textbox", { name: "기본 프로젝트의 새 대화" }) as HTMLInputElement;
    const submit = screen.getByTestId("home-start-submit") as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    fireEvent.change(input, { target: { value: "  배포 점검해 줘 " } });
    await act(async () => { fireEvent.click(submit); });
    expect(onStart).toHaveBeenLastCalledWith("배포 점검해 줘");
    expect(input.value).toBe("  배포 점검해 줘 ");
    onStart.mockImplementation(async () => true);
    await act(async () => { fireEvent.submit(input.closest("form") as HTMLFormElement); });
    expect(onStart).toHaveBeenCalledTimes(2);
    expect(input.value).toBe("");
  });
});
