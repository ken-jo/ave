// @vitest-environment jsdom
import "../../../../../test/renderer/setup.js";
import { act, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { GivenJob, GiveWorkResult, OwnComputersApi, OwnComputersSnapshot, SentJob } from "../../../../shared/own-computers.js";
import { clearComposerDrafts, parkComposerDraft, takeComposerDraft } from "../../state/composer-draft-store.js";
import { useGivenWork } from "../../hooks/use-given-work.js";
import type { AveApi } from "../../types.js";
import { GivenJobCard, WorkerChoice } from "../GivenWork.js";

const JOB: SentJob = { id: "there", phase: "running", note: "read_file", refused: [], result: null };
const GIVEN: GivenJob = { id: "here", conversationId: "c1", computerId: "o1", computerName: "office", folder: { id: "f1", name: "shop-api" }, text: "Run the tests", createdAt: 0, job: JOB, reached: true };
const OFFICE: OwnComputersSnapshot["workers"][number] = { computerId: "o1", way: "tailscale", name: "office", state: "connected", folders: [{ id: "f1", name: "shop-api" }, { id: "f2", name: "reports" }] };

describe("a job card", () => {
  function show(given: GivenJob, onUseResult = vi.fn(() => true)) {
    const api = { stopGivenJob: vi.fn(async () => ({ ok: true as const })), closeGivenJob: vi.fn(async () => ({ ok: false as const, error: "own-computers-rejected" })) };
    render(<GivenJobCard given={given} api={api as unknown as OwnComputersApi} onUseResult={onUseResult} />);
    return { api, onUseResult };
  }

  it("shows the step and stops the job", async () => {
    const { api } = show(GIVEN);
    expect(screen.getByRole("heading")).toHaveTextContent("office에서 하는 중shop-api");
    expect(screen.getByRole("status")).toHaveTextContent("파일 읽기");
    expect(screen.queryByRole("button", { name: "닫기" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "중단" }));
    await waitFor(() => expect(api.stopGivenJob).toHaveBeenCalledWith("here"));
  });

  it("says that no progress arrives while the computer cannot be reached, and can be put away", async () => {
    const { api } = show({ ...GIVEN, reached: false });
    expect(screen.getByRole("status")).toHaveTextContent("office에 닿지 않아 진행을 받지 못합니다");
    expect(screen.getByRole("button", { name: "중단" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "닫기" }));
    await waitFor(() => expect(api.closeGivenJob).toHaveBeenCalledWith("here"));
    expect(await screen.findByRole("alert")).toBeInTheDocument();
  });

  it.each([null, JOB])("asks at once when the person does not want to wait", async (job) => {
    let answer = () => {};
    const askNow = vi.fn(() => new Promise<{ ok: true }>((resolve) => { answer = () => resolve({ ok: true }); }));
    render(<GivenJobCard given={{ ...GIVEN, job, reached: false }} api={{ askNow } as unknown as OwnComputersApi} onUseResult={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "다시 시도" }));
    expect(askNow).toHaveBeenCalledExactlyOnceWith("o1");
    expect(screen.getByRole("button", { name: "확인하는 중…" })).toBeDisabled();
    await act(async () => { answer(); });
    expect(screen.getByRole("button", { name: "다시 시도" })).toBeEnabled();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("takes the new key of a computer whose address leads nowhere", async () => {
    const connectNgrok = vi.fn(async () => ({ ok: true as const }));
    render(<GivenJobCard given={{ ...GIVEN, job: null, reached: false }} worker={{ ...OFFICE, way: "ngrok", state: "offline", isGone: true }} api={{ connectNgrok } as unknown as OwnComputersApi} onUseResult={vi.fn()} />);
    expect(screen.getByRole("status")).toHaveTextContent("그 컴퓨터가 닫혀 있거나 주소가 바뀌었습니다. 그 컴퓨터의 새 연결 키를 넣어 주세요.");
    fireEvent.click(screen.getByRole("button", { name: "연결 키 입력" }));
    const dialog = await screen.findByTestId("connect-by-key-dialog");
    fireEvent.change(within(dialog).getByRole("textbox"), { target: { value: "key host" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "연결" }));
    await waitFor(() => expect(connectNgrok).toHaveBeenCalledExactlyOnceWith("key host"));
    await waitFor(() => expect(screen.queryByTestId("connect-by-key-dialog")).toBeNull());
  });

  it.each([[null, "office에 보내는 중"], [JOB, "office에서 하는 중"]])("says of an open job that the other computer refuses, not that it is out of reach", (job, title) => {
    const card = (state: "ended" | "offline") => <GivenJobCard given={{ ...GIVEN, job, reached: false }} worker={{ ...OFFICE, way: "ngrok", state }} api={{} as OwnComputersApi} onUseResult={vi.fn()} />;
    const { rerender } = render(card("ended"));
    expect(screen.getByRole("heading")).toHaveTextContent(title);
    expect(screen.getByRole("status")).toHaveTextContent("지금은 받지 않음 · 그 컴퓨터에서 끊었다면 새 연결 키가 필요합니다");
    expect(screen.getByRole("button", { name: "닫기" })).toBeEnabled();
    rerender(card("offline"));
    expect(screen.getByRole("status")).toHaveTextContent("office에 닿지 않아");
  });

  it.each(["not-paired", "not-permitted"] as const)("does not wait with a job that was never confirmed once it is %s, and gives it anew or drops it", async (failure) => {
    const api = { closeGivenJob: vi.fn(async () => ({ ok: true as const })) };
    const onGiveAgain = vi.fn();
    const card = (again?: () => void) => <GivenJobCard given={{ ...GIVEN, job: null, failure }} api={api as unknown as OwnComputersApi} onGiveAgain={again} onUseResult={vi.fn()} />;
    const { rerender } = render(card());
    expect(screen.getByRole("heading")).toHaveTextContent("office에 맡기지 못했습니다");
    expect(screen.getByRole("status")).toHaveTextContent("연결이나 허용이 끝났고, office에서 이 일을 받았다는 답이 없었습니다. 다시 허용하거나 새로 연결하면 다시 맡길 수 있습니다.");
    expect(screen.queryByRole("button", { name: "다시 맡기기" })).toBeNull();
    expect(screen.getByRole("button", { name: "닫기" })).toBeEnabled();
    rerender(card(onGiveAgain));
    fireEvent.click(screen.getByRole("button", { name: "다시 맡기기" }));
    expect(onGiveAgain).toHaveBeenCalledOnce();
    await waitFor(() => expect(api.closeGivenJob).toHaveBeenCalledWith("here"));
  });

  it("shows the result as text with what was refused, and hands it to the message box once", () => {
    const { onUseResult } = show({ ...GIVEN, job: { ...JOB, phase: "done", note: null, result: "<b>Fixed</b> 3", refused: ["write_file", "write_file"] } });
    expect(screen.getByTestId("given-job-result")).toHaveTextContent("<b>Fixed</b> 3");
    expect(screen.getByText("거부된 작업 2개")).toBeInTheDocument();
    // What a person calls it, once.
    expect(screen.getAllByRole("listitem").map((item) => item.textContent)).toEqual(["파일 쓰기"]);
    fireEvent.click(screen.getByRole("button", { name: "대화에 넣기" }));
    expect(onUseResult).toHaveBeenCalledWith("office에서 한 일의 결과:\n\n<b>Fixed</b> 3");
    expect(screen.getByRole("button", { name: "입력창에 넣음" })).toBeDisabled();
  });

  it("keeps the offer when the message box had no room", () => {
    show({ ...GIVEN, job: { ...JOB, phase: "done", note: null, result: "Fixed" } }, vi.fn(() => false));
    fireEvent.click(screen.getByRole("button", { name: "대화에 넣기" }));
    expect(screen.getByRole("button", { name: "대화에 넣기" })).toBeEnabled();
  });
});

describe("choosing who does the work", () => {
  it("keeps the connection that is over apart from the new one to the same computer", () => {
    const old = { ...OFFICE, way: "ngrok" as const };
    render(<WorkerChoice choice={{ workers: [{ ...old, computerId: "o2" }], worker: old, folder: null, gone: "not-permitted", choose: vi.fn() }} onlyText refusal={null} />);
    const who = screen.getByRole("combobox", { name: "누가 합니까" });
    expect(within(who).getAllByRole("option").map((option) => option.textContent).slice(1)).toEqual(["office · ngrok", "office · ngrok · 연결 끊김"]);
    expect(screen.getByRole("alert")).toHaveTextContent("새 연결 키로 다시 연결했다면 여기서 다시 고르세요");
  });

  it("tells one computer over both ways apart, and does not say of a closed one that it is off", () => {
    const over = (computerId: string, way: "tailscale" | "ngrok", state: "connected" | "offline" | "ended") => ({ ...OFFICE, computerId, way, state });
    const workers = [OFFICE, over("g1", "ngrok", "connected"), over("o2", "tailscale", "offline"), over("g2", "ngrok", "offline"), over("g3", "ngrok", "ended")];
    render(<WorkerChoice choice={{ workers, worker: workers[4] ?? null, folder: null, gone: null, choose: vi.fn() }} onlyText refusal={null} />);
    const who = screen.getByRole("combobox", { name: "누가 합니까" });
    expect(within(who).getAllByRole("option").map((option) => option.textContent).slice(1)).toEqual(["office", "office · ngrok", "office · 꺼져 있음", "office · ngrok · 닿지 않음", "office · ngrok · 지금은 받지 않음"]);
    expect(screen.getByRole("status")).toHaveTextContent("지금은 받지 않음 · 그 컴퓨터에서 끊었다면 새 연결 키가 필요합니다");
  });

  async function hook(answer: GiveWorkResult, workers = [OFFICE]) {
    const giveWork = vi.fn(async () => answer);
    let current: readonly OwnComputersSnapshot["workers"][number][] = workers;
    let changed: () => void = () => undefined;
    const link = { readable: true };
    const api = { ownComputers: {
      snapshot: async () => link.readable ? { ok: true, snapshot: { workers: current } } : { ok: false, error: "own-computers-rejected" }, givenJobs: async () => [], giveWork,
      onChanged: (handler: () => void) => { changed = handler; return () => undefined; },
    } } as unknown as AveApi;
    const view = renderHook(({ id }) => useGivenWork(api, id), { initialProps: { id: "c1" } });
    await waitFor(() => expect(view.result.current.choice.workers).toHaveLength(workers.length));
    return { ...view, giveWork, link, replace: async (next: typeof current) => { current = next; await act(async () => changed()); } };
  }

  it("starts with this computer, sends to the chosen one and folder, and returns what was refused", async () => {
    const { result, giveWork } = await hook({ ok: false, error: "folder-gone" });
    expect(result.current.choice.worker).toBeNull();
    await act(async () => { await result.current.give("Hello"); });
    expect(giveWork).not.toHaveBeenCalled();
    act(() => result.current.choice.choose("o1"));
    expect(result.current.choice.folder?.id).toBe("f1");
    act(() => result.current.choice.choose("o1", "f2"));
    await act(async () => { expect(await result.current.give("Hello")).toMatchObject({ text: "Hello", error: "folder-gone" }); });
    expect(giveWork).toHaveBeenCalledWith("c1", "o1", "f2", "Hello");
    render(<WorkerChoice choice={result.current.choice} onlyText refusal={result.current.refusal} />);
    expect(screen.getByRole("alert")).toHaveTextContent("이 폴더를 더는 허용하지 않습니다");
  });

  it("starts with this computer again in another conversation", async () => {
    const { result, rerender } = await hook({ ok: true });
    act(() => result.current.choice.choose("o1"));
    rerender({ id: "c2" });
    await waitFor(() => expect(result.current.choice.worker).toBeNull());
  });

  it("leaves what was refused in its own conversation when another one is shown by then", async () => {
    clearComposerDrafts();
    const { result, rerender, giveWork, unmount } = await hook({ ok: true });
    for (const leave of [() => rerender({ id: "c2" }), unmount]) {
      rerender({ id: "c1" });
      await waitFor(() => expect(result.current.choice.workers).toHaveLength(1));
      act(() => result.current.choice.choose("o1"));
      let answer: (value: GiveWorkResult) => void = () => undefined;
      giveWork.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
      const given = result.current.give("Run the tests");
      leave();
      parkComposerDraft("c1", "And then");
      await act(async () => { answer({ ok: false, error: "refused" }); await expect(given).resolves.toBeNull(); });
      expect(takeComposerDraft("c1").text).toBe("Run the tests\n\nAnd then");
      expect(takeComposerDraft("c2").text).toBe("");
    }
  });

  it("keeps the chosen computer and says so when its permission ends, until the person chooses again", async () => {
    const { result, replace, link } = await hook({ ok: true });
    act(() => result.current.choice.choose("o1", "f2"));
    link.readable = false;
    await replace([]);
    expect(result.current.choice).toMatchObject({ workers: [OFFICE], worker: OFFICE, gone: null });
    link.readable = true;
    await replace([]);
    await waitFor(() => expect(result.current.choice.gone).toBe("not-permitted"));
    const view = render(<WorkerChoice choice={result.current.choice} onlyText refusal={null} />);
    expect(screen.getByRole("alert")).toHaveTextContent("office에서 더는 일을 받지 않습니다");
    expect(screen.getByRole("combobox", { name: "누가 합니까" })).toHaveDisplayValue("office");
    fireEvent.change(screen.getByRole("combobox", { name: "누가 합니까" }), { target: { value: "" } });
    expect(result.current.choice).toMatchObject({ worker: null, gone: null });
    view.rerender(<WorkerChoice choice={result.current.choice} onlyText refusal={null} />);
    expect(screen.queryByTestId("worker-choice")).toBeNull();
  });

  it("does not move the work to another folder when the chosen one is taken back", async () => {
    const { result, replace } = await hook({ ok: true });
    act(() => result.current.choice.choose("o1", "f2"));
    await replace([{ ...OFFICE, folders: [{ id: "f1", name: "shop-api" }] }]);
    await waitFor(() => expect(result.current.choice.gone).toBe("folder-gone"));
    render(<WorkerChoice choice={result.current.choice} onlyText refusal={null} />);
    expect(screen.getByRole("alert")).toHaveTextContent("이 폴더를 더는 허용하지 않습니다");
    expect(screen.getByRole("combobox", { name: "폴더" })).toHaveDisplayValue("reports");
    fireEvent.change(screen.getByRole("combobox", { name: "폴더" }), { target: { value: "f1" } });
    expect(result.current.choice).toMatchObject({ gone: null, folder: { id: "f1" } });
  });

  it("says what goes along, and why nothing can be handed over", () => {
    const choice = { workers: [OFFICE], worker: OFFICE, folder: { id: "f1", name: "shop-api" }, gone: null, choose: vi.fn() };
    const view = render(<WorkerChoice choice={choice} onlyText refusal={null} />);
    expect(screen.getByRole("status")).toHaveTextContent("글만 보냅니다");
    view.rerender(<WorkerChoice choice={choice} onlyText={false} refusal={null} />);
    expect(screen.getByRole("status")).toHaveTextContent("첨부를 빼거나");
    const off = { ...OFFICE, state: "offline" as const };
    view.rerender(<WorkerChoice choice={{ ...choice, workers: [off], worker: off }} onlyText refusal={null} />);
    expect(screen.getByRole("status")).toHaveTextContent("닿지 않거나 꺼져 있어 맡길 수 없습니다");
    fireEvent.change(screen.getByRole("combobox", { name: "누가 합니까" }), { target: { value: "" } });
    expect(choice.choose).toHaveBeenCalledWith(null);
    view.rerender(<WorkerChoice choice={{ ...choice, workers: [], worker: null }} onlyText refusal={null} />);
    expect(screen.queryByTestId("worker-choice")).toBeNull();
  });
});
