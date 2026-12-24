/** The connections page: one list, three tabs that add to it, and pairing. */
// @vitest-environment jsdom
import "../../../../../test/renderer/setup.js";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ArtifactShareSnapshot } from "../../../../shared/artifact-share.js";
import type { OwnComputersApi, OwnComputersSnapshot } from "../../../../shared/own-computers.js";
import type { TailnetSharingSnapshot } from "../../../../shared/tailnet-sharing.js";
import type { AveApi } from "../../types.js";
import { RemoteSurfacesTab } from "../RemoteSurfacesTab.js";

const EMPTY: OwnComputersSnapshot = { available: [], outgoing: [], incoming: [], work: [], jobs: [], workers: [], projects: [], asking: null, request: null, environmentRequest: null };
const REQUEST = { id: "request-1", name: "laptop", digits: "482913" };
const STUDIO = { id: "i1", name: "studio", lastUsedAt: Date.now(), use: null };
const PROJECTS = [{ id: "p1", name: "shop-api", path: "/work/shop-api" }, { id: "p2", name: "reports", path: "/work/reports" }];

async function open(first: OwnComputersSnapshot | null, { sharing, telegram = false, localApi = false, localApiRuns = localApi, sectionTarget }: {
  sharing?: TailnetSharingSnapshot; telegram?: boolean; localApi?: boolean; localApiRuns?: boolean; sectionTarget?: string;
} = {}) {
  let current = first;
  let changed: (() => void) | undefined;
  const done = async () => ({ ok: true as const });
  const own = {
    snapshot: vi.fn(async () => current ? { ok: true as const, snapshot: current } : { ok: false as const, error: "own-computers-unavailable" }),
    ask: vi.fn(done), cancel: vi.fn(done), allow: vi.fn(done), decline: vi.fn(done), cut: vi.fn(done),
    open: vi.fn<OwnComputersApi["open"]>(done), allowEnvironment: vi.fn(done), declineEnvironment: vi.fn(done),
    allowWork: vi.fn(done), endWork: vi.fn(done), stopJob: vi.fn(done),
    undoJob: vi.fn<OwnComputersApi["undoJob"]>(done),
    giveWork: vi.fn(done), givenJobs: vi.fn(async () => []), stopGivenJob: vi.fn(done), closeGivenJob: vi.fn(done), leaveWork: vi.fn(done),
    onChanged: (handler: () => void) => { changed = handler; return () => { changed = undefined; }; },
  } satisfies OwnComputersApi;
  const revokePairing = vi.fn(done);
  const disconnect = vi.fn(done);
  const never = () => () => undefined;
  const api = {
    ownComputers: own,
    tailnetSharing: { snapshot: async () => sharing ? { ok: true, snapshot: sharing } : { ok: false, error: "tailnet-sharing-disabled" }, revokePairing, onChanged: never },
    telegramConnection: { snapshot: async () => ({ ok: true, snapshot: { state: telegram ? "active" : "disconnected", pairing: telegram ? { id: "t1" } : null, botUsername: null } }), disconnect, onChanged: never },
    tailnetObserver: { snapshot: async () => ({ ok: false, error: "tailnet-observer-unavailable" }) },
    getSettings: async () => ({ marketplace: { installedMessagingConnections: null }, system: { localApiServer: localApi }, features: {} }),
    getAppInfo: async () => ({ bootLocalApi: localApiRuns }), envForcedSettings: async () => [], onSettingsUpdated: never,
  } as unknown as AveApi;
  render(<RemoteSurfacesTab api={api} sectionTarget={sectionTarget ?? null} />);
  if (sectionTarget === undefined) await screen.findByTestId("connection-list");
  return { own, revokePairing, disconnect, show: async (next: Partial<OwnComputersSnapshot>) => {
    current = { ...(current ?? EMPTY), ...next };
    await act(async () => { changed?.(); });
  } };
}
const tab = (name: string) => screen.getByRole("tab", { name });
const goTo = (name: string) => fireEvent.mouseDown(tab(name), { button: 0 });
const answerDialog = async (name: string) => {
  const dialog = await screen.findByTestId("connection-question");
  const text = dialog.textContent ?? "";
  fireEvent.click(within(dialog).getByRole("button", { name }));
  return text;
};

describe("pairing", () => {
  it("shows the digits of a request above the tabs, answers for that one, and lands on the list", async () => {
    const { own, show } = await open({ ...EMPTY, request: REQUEST });
    goTo("A2A 연결");
    const card = () => within(screen.getByTestId("own-computer-request"));
    expect(card().getByTestId("own-computer-digits")).toHaveTextContent("482 913");
    fireEvent.click(card().getByRole("button", { name: "허용" }));
    await waitFor(() => expect(own.allow).toHaveBeenCalledWith("request-1"));
    await waitFor(() => expect(tab("연결 관리")).toHaveAttribute("aria-selected", "true"));
    await show({ request: { ...REQUEST, id: "request-2", digits: "000111" } });
    expect(card().getByTestId("own-computer-digits")).toHaveTextContent("000 111");
    fireEvent.click(card().getByRole("button", { name: "거절" }));
    await waitFor(() => expect(own.decline).toHaveBeenCalledWith("request-2"));
  });

  it("says what a pairing allows, also when it opens this whole computer", async () => {
    await open({ ...EMPTY, request: REQUEST });
    const card = () => screen.getByTestId("own-computer-request");
    expect(card()).toHaveTextContent("허용하면 laptop에서 이 컴퓨터의 모든 대화를 보고, 승인하고, 터미널을 쓸 수 있습니다.");
  });

  it("asks once more before a paired computer opens this whole one", async () => {
    const { own, show } = await open({ ...EMPTY, incoming: [STUDIO], environmentRequest: { id: "i1", name: "studio" } });
    const card = () => within(screen.getByTestId("own-computer-environment-request"));
    card().getByText("허용하면 studio에서 이 컴퓨터의 모든 대화를 보고, 승인하고, 터미널을 쓸 수 있습니다.");
    fireEvent.click(card().getByRole("button", { name: "거절" }));
    await waitFor(() => expect(own.declineEnvironment).toHaveBeenCalledWith("i1"));
    await waitFor(() => expect(card().getByRole("button", { name: "허용" })).toBeEnabled());
    fireEvent.click(card().getByRole("button", { name: "허용" }));
    await waitFor(() => expect(own.allowEnvironment).toHaveBeenCalledWith("i1"));
    await show({ environmentRequest: null });
    expect(screen.queryByTestId("own-computer-environment-request")).toBeNull();
  });

  it("opens a computer in Ave, and says what to do when it must be allowed there first", async () => {
    const { own } = await open({ ...EMPTY, outgoing: [{ id: "o1", name: "office", state: "connected", origin: "https://office.example.ts.net" }] });
    own.open.mockResolvedValueOnce({ ok: false, error: "needs-consent" });
    const press = () => fireEvent.click(screen.getByRole("button", { name: "office 열기" }));
    press();
    expect(await screen.findByRole("alert")).toHaveTextContent("office에서 먼저 허용해야 합니다. 그 컴퓨터의 설정 › 연결에서 허용한 뒤 열기를 다시 누르세요.");
    press();
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    expect(own.open.mock.calls).toEqual([["o1"], ["o1"]]);
  });

  it("asks a computer from the list, shows the digits, and withdraws on cancel", async () => {
    const { own, show } = await open({ ...EMPTY, available: [
      { nodeId: "n1", name: "office", online: true, paired: false },
      { nodeId: "n2", name: "attic", online: false, paired: false },
      { nodeId: "n3", name: "studio", online: true, paired: true },
    ] });
    goTo("원격 연결");
    fireEvent.click(screen.getByTestId("own-computers-add"));
    const dialog = within(await screen.findByTestId("own-computers-dialog"));
    expect(dialog.getByRole("button", { name: /attic/ })).toBeDisabled();
    expect(dialog.getByRole("button", { name: /studio/ })).toBeDisabled();
    fireEvent.click(dialog.getByRole("button", { name: /office/ }));
    await waitFor(() => expect(own.ask).toHaveBeenCalledWith("n1"));
    await show({ asking: { name: "office", digits: "007042", failure: null } });
    expect(dialog.getByTestId("own-computer-digits")).toHaveTextContent("007 042");
    fireEvent.click(dialog.getByRole("button", { name: "취소" }));
    await waitFor(() => expect(own.cancel).toHaveBeenCalledOnce());
  });

  it("closes by itself once the other computer allowed it, and shows the list", async () => {
    const { show } = await open({ ...EMPTY, available: [{ nodeId: "n1", name: "office", online: true, paired: false }] });
    goTo("원격 연결");
    fireEvent.click(screen.getByTestId("own-computers-add"));
    fireEvent.click(await screen.findByRole("button", { name: /office/ }));
    await show({ asking: { name: "office", digits: "007042", failure: null } });
    await show({ asking: null, outgoing: [{ id: "o1", name: "office", state: "connected", origin: null }] });
    await waitFor(() => expect(screen.queryByTestId("own-computers-dialog")).toBeNull());
    expect(tab("연결 관리")).toHaveAttribute("aria-selected", "true");
  });

  it("says why a request ended and goes back to the list of computers", async () => {
    const { own, show } = await open({ ...EMPTY, asking: { name: "office", digits: null, failure: "declined" } });
    expect(await screen.findByRole("alert")).toHaveTextContent("office에서 거절했습니다.");
    fireEvent.click(screen.getByRole("button", { name: "뒤로" }));
    await waitFor(() => expect(own.cancel).toHaveBeenCalledOnce());
    await show({ asking: null, available: [{ nodeId: "n1", name: "office", online: true, paired: false }] });
    expect(screen.getByRole("button", { name: /office/ })).toBeEnabled();
  });

  it("points to the Tailscale setup while it is missing", async () => {
    await open(null);
    goTo("원격 연결");
    expect(screen.queryByTestId("own-computers-add")).toBeNull();
    expect(screen.getByTestId("connection:tailnet:toggle")).toHaveAttribute("aria-expanded", "false");
  });
});

describe("the list", () => {
  it("offers both ways to add while nothing is connected", async () => {
    await open(EMPTY);
    fireEvent.click(screen.getByRole("button", { name: "A2A 연결 추가" }));
    expect(tab("A2A 연결")).toHaveAttribute("aria-selected", "true");
    goTo("연결 관리");
    fireEvent.click(await screen.findByRole("button", { name: "원격 연결 추가" }));
    expect(tab("원격 연결")).toHaveAttribute("aria-selected", "true");
  });

  it("says what a computer has open here, and what cutting it ends", async () => {
    const { own, show } = await open({ ...EMPTY, incoming: [{ ...STUDIO, use: { connected: true, conversations: true, terminals: 2 } }] });
    const row = () => screen.getByTestId("connection-list");
    expect(row()).toHaveTextContent("지금 사용 중 · 대화 열림 · 터미널 2개 열림");
    await show({ incoming: [{ ...STUDIO, use: { connected: false, conversations: false, terminals: 1 } }] });
    expect(row()).toHaveTextContent("터미널 1개 열림");
    expect(row()).not.toHaveTextContent("사용 중");
    await show({ incoming: [{ ...STUDIO, use: { connected: false, conversations: true, terminals: 0 } }] });
    expect(row()).toHaveTextContent("대화 진행 중");
    fireEvent.click(screen.getByRole("button", { name: "studio 원격 연결 끊기" }));
    expect(await answerDialog("끊기")).toContain("거기서 시작한 대화 차례가 중단됩니다");
    await waitFor(() => expect(own.cut).toHaveBeenLastCalledWith("i1"));
  });

  it("opens a computer only while it is on, and says before cutting that the work connection ends too", async () => {
    const { own } = await open({ ...EMPTY,
      outgoing: [
        { id: "o1", name: "office", state: "connected", origin: "https://office.example.ts.net" },
        { id: "o2", name: "attic", state: "offline", origin: "https://attic.example.ts.net" },
        { id: "o3", name: "cellar", state: "ended", origin: null },
      ],
      workers: [{ computerId: "o1", name: "office", folders: [{ id: "f1", name: "shop-api" }], state: "connected" }, { computerId: "o2", name: "attic", folders: [{ id: "f2", name: "notes" }], state: "offline" }],
      incoming: [STUDIO],
      work: [{ computerId: "i1", folders: ["reports"] }],
    });
    expect(screen.getByRole("button", { name: "attic 열기" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "office 열기" }));
    expect(own.open).toHaveBeenCalledWith("o1");
    fireEvent.click(screen.getByRole("button", { name: "office 원격 연결 끊기" }));
    expect(own.cut).not.toHaveBeenCalled();
    expect(await answerDialog("끊기")).toContain("A2A 연결과 맡긴 일도 함께 끝납니다");
    await waitFor(() => expect(own.cut).toHaveBeenLastCalledWith("o1"));
    // Ended over there: there is nothing left to ask about.
    expect(screen.queryByRole("button", { name: "cellar 열기" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "cellar 지우기" }));
    await waitFor(() => expect(own.cut).toHaveBeenLastCalledWith("o3"));
    fireEvent.click(screen.getByRole("button", { name: "attic 원격 연결 끊기" }));
    expect(await answerDialog("끊기")).toContain("거기서 하던 일은 그 컴퓨터에서도 끊을 때까지 계속됩니다");
    fireEvent.click(screen.getByRole("button", { name: "office A2A 연결 끊기" }));
    expect(await answerDialog("끊기")).not.toContain("닿지 않아");
    await waitFor(() => expect(own.leaveWork).toHaveBeenCalledWith("o1"));
    fireEvent.click(screen.getByRole("button", { name: "attic A2A 연결 끊기" }));
    expect(await answerDialog("끊기")).toContain("지금은 attic에 닿지 않아, 거기서 하던 일은 다시 닿을 때까지 계속됩니다");
    fireEvent.click(screen.getByRole("button", { name: "studio A2A 연결 끊기" }));
    await answerDialog("끊기");
    await waitFor(() => expect(own.endWork).toHaveBeenCalledWith("i1"));
  });

  it.each([
    [true, true, "켜짐 · 이 컴퓨터 안의 프로그램만"],
    [false, true, "아직 켜져 있음 · 다시 시작하면 꺼집니다"],
    [true, false, "꺼짐 · 다시 시작하면 켜집니다"],
  ])("lists the local API by what runs (saved: %s, running: %s)", async (localApi, localApiRuns, text) => {
    await open(EMPTY, { localApi, localApiRuns });
    expect(screen.getByTestId("connection-list")).toHaveTextContent(text);
    expect(screen.queryByText("연결된 것이 없습니다")).toBeNull();
  });

  it("lists phones with the end of their share, Telegram, and the local API", async () => {
    const phone = (id: string, label: string) => ({ id, label, actorFingerprint: "0123456789ab", state: "active" as const, expiresAt: null, lastSeenAt: null, claimedAt: null });
    const share = (pairingId: string, expiresAt: number | null) => ({ id: `s-${pairingId}`, pairingId, isCurrentConversation: true, actorFingerprint: "0123456789ab", permission: "observe" as const, expiresAt });
    const { revokePairing, disconnect } = await open(EMPTY, {
      telegram: true, localApi: true,
      sharing: { invitations: [], pairings: [phone("a", "phone"), phone("b", "tablet"), phone("c", "watch")], shares: [share("a", null), share("b", Date.now() + 60_000)] },
    });
    const list = screen.getByTestId("connection-list");
    expect(list).toHaveTextContent("phone원격 연결 · 이 컴퓨터를 엶대화 공유 중 · 끌 때까지");
    expect(list).toHaveTextContent(/tablet원격 연결 · 이 컴퓨터를 엶대화 공유 중 · .+까지/);
    expect(list).toHaveTextContent("watch원격 연결 · 이 컴퓨터를 엶지금 공유한 대화 없음");
    fireEvent.click(screen.getByRole("button", { name: "phone 원격 연결 끊기" }));
    await answerDialog("끊기");
    await waitFor(() => expect(revokePairing).toHaveBeenCalledWith("a"));
    fireEvent.click(screen.getByRole("button", { name: "Telegram 개인 DM 기타 연결 끊기" }));
    await answerDialog("끊기");
    await waitFor(() => expect(disconnect).toHaveBeenCalledOnce());
    fireEvent.click(screen.getByRole("button", { name: /^로컬 API.* 보기$/ }));
    expect(tab("기타 연결")).toHaveAttribute("aria-selected", "true");
    expect(screen.getByText(/연결된 것 2개는/)).toBeInTheDocument();
  });

  it("stops work done here, and undoes what a finished job changed", async () => {
    const job = { computerId: "i1", computer: "studio", folder: "reports", undoable: 0 };
    const { own } = await open({ ...EMPTY, incoming: [STUDIO], work: [{ computerId: "i1", folders: ["reports"] }], jobs: [
      { ...job, id: "j1", title: "Sum up June", state: "running" },
      { ...job, id: "j2", title: "Fix the total", state: "over", undoable: 2 },
    ] });
    fireEvent.click(screen.getByRole("button", { name: "Sum up June 중단" }));
    await waitFor(() => expect(own.stopJob).toHaveBeenCalledWith("j1"));
    own.undoJob.mockResolvedValueOnce({ ok: false, error: "changed" });
    fireEvent.click(screen.getByRole("button", { name: "Fix the total 되돌리기" }));
    await answerDialog("되돌리기");
    expect(await screen.findByRole("alert")).toHaveTextContent("그 뒤에 다시 바뀐 파일이 있어");
    fireEvent.click(screen.getByRole("button", { name: "Fix the total 되돌리기" }));
    await answerDialog("되돌리기");
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    expect(own.undoJob).toHaveBeenLastCalledWith("j2");
  });
});

describe("an artifact shared by link", () => {
  afterEach(() => { Reflect.deleteProperty(window, "aveApi"); });

  it.each<[string, ArtifactShareSnapshot, string]>([
    ["runs", { state: "running", mode: "public", title: "Report", url: "https://made-up.example", endsAt: null }, "퍼블릭 공유 중 · 끌 때까지"],
    ["did not end", { state: "stop-failed", mode: "private", title: "Report" }, "ngrok이 아직 끝나지 않았습니다"],
  ])("is in the list with a way to stop it while it %s", async (_name, first, detail) => {
    let current = first;
    let changed = () => {};
    const stop = vi.fn(async () => { current = { state: "ended", mode: "public", title: "Report", reason: "stopped" }; changed(); });
    Object.assign(window, { aveApi: { artifactShare: { snapshot: async () => current, stop, onChanged: (handler: () => void) => { changed = handler; return () => {}; } } } });
    await open(EMPTY);
    await waitFor(() => expect(screen.getByTestId("connection-list")).toHaveTextContent(`Report링크로 공유${detail}`));
    expect(screen.queryByRole("button", { name: "원격 연결 추가" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Report 중단" }));
    expect(stop).toHaveBeenCalledOnce();
    await waitFor(() => expect(screen.getByTestId("connection-list")).not.toHaveTextContent("Report"));
  });
});

describe("permitting work", () => {
  it("needs a folder, sends who and where, and lands on the list", async () => {
    const { own } = await open({ ...EMPTY, incoming: [STUDIO, { ...STUDIO, id: "i2", name: "laptop" }], projects: PROJECTS, work: [{ computerId: "i1", folders: ["reports"] }] });
    goTo("A2A 연결");
    fireEvent.click(await screen.findByTestId("grant-work"));
    const dialog = within(await screen.findByTestId("grant-work-dialog"));
    // The one that is permitted already is not offered again.
    expect(dialog.getAllByRole("radio")).toHaveLength(1);
    fireEvent.click(dialog.getByRole("button", { name: "허용" }));
    expect(dialog.getByRole("alert")).toHaveTextContent("폴더를 하나 이상");
    fireEvent.click(dialog.getByRole("checkbox", { name: "shop-api" }));
    fireEvent.click(dialog.getByRole("button", { name: "허용" }));
    await waitFor(() => expect(own.allowWork).toHaveBeenCalledWith("i2", ["p1"]));
    await waitFor(() => expect(tab("연결 관리")).toHaveAttribute("aria-selected", "true"));
  });

  it.each([["Windows NT 10.0", true], ["Macintosh", false]] as const)("says on %s whether programs in the user folder start", async (platform, isTold) => {
    vi.spyOn(window.navigator, "userAgent", "get").mockReturnValue(platform);
    await open({ ...EMPTY, incoming: [STUDIO], projects: PROJECTS });
    goTo("A2A 연결");
    fireEvent.click(await screen.findByTestId("grant-work"));
    const text = (await screen.findByTestId("grant-work-dialog")).textContent ?? "";
    expect(text.includes("사용자 폴더에 설치된 프로그램은 맡긴 일에서 실행되지 않습니다")).toBe(isTold);
    vi.restoreAllMocks();
  });

  it("says what has to come first while no computer of the person's opens this one", async () => {
    await open(EMPTY);
    goTo("A2A 연결");
    expect(await screen.findByText(/먼저 이 컴퓨터를 원격 연결에 추가하세요/)).toBeInTheDocument();
    expect(screen.queryByTestId("grant-work")).toBeNull();
  });
});

it.each([["remote-own-computers", "연결 관리"], ["remote-environment", "원격 연결"], ["remote-work", "A2A 연결"], ["remote-messaging-connections", "기타 연결"]])("opens the tab of %s at once", async (section, name) => {
  await open(EMPTY, { sectionTarget: section });
  expect(tab(name)).toHaveAttribute("aria-selected", "true");
  expect(document.querySelector(`[data-settings-section="${section}"]`)).not.toBeNull();
});
