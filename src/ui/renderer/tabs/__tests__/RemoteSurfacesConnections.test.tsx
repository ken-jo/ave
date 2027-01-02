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

const EMPTY: OwnComputersSnapshot = { tailscale: true, ngrok: null, available: [], outgoing: [], incoming: [], work: [], jobs: [], workers: [], projects: [], asking: null, request: null, environmentRequest: null };
const REQUEST = { id: "request-1", name: "laptop", digits: "482913" };
const STUDIO = { id: "i1", way: "tailscale" as const, folders: [], isNew: false, name: "studio", lastUsedAt: Date.now(), use: null };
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
    openNgrok: vi.fn<OwnComputersApi["openNgrok"]>(done), closeNgrok: vi.fn<OwnComputersApi["closeNgrok"]>(done), newNgrokKey: vi.fn<OwnComputersApi["newNgrokKey"]>(done), dropNgrokKey: vi.fn(done),
    connectNgrok: vi.fn<OwnComputersApi["connectNgrok"]>(done), noticedNgrok: vi.fn(done),
    allowWork: vi.fn(done), endWork: vi.fn(done), stopJob: vi.fn(done),
    undoJob: vi.fn<OwnComputersApi["undoJob"]>(done),
    giveWork: vi.fn(done), givenJobs: vi.fn(async () => []), stopGivenJob: vi.fn(done), closeGivenJob: vi.fn(done), leaveWork: vi.fn(done), askNow: vi.fn(done),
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
    const { own } = await open({ ...EMPTY, outgoing: [{ id: "o1", way: "tailscale", name: "office", state: "connected", isOld: false, origin: "https://office.example.ts.net" }] });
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
    await show({ asking: null, outgoing: [{ id: "o1", way: "tailscale", name: "office", state: "connected", isOld: false, origin: null }] });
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
    await open({ ...EMPTY, tailscale: false, available: null });
    expect(screen.getByTestId("connection-list")).toHaveTextContent("전에 Tailscale로 연결한 컴퓨터가 있다면 연결은 남아 있고");
    goTo("원격 연결");
    expect(await screen.findByText("Tailscale 설정 필요")).toBeInTheDocument();
    expect(screen.queryByTestId("own-computers-add")).toBeNull();
    expect(screen.getByTestId("connection:tailnet:toggle")).toHaveAttribute("aria-expanded", "false");
  });
});

it("says that the connections could not be read, and not that Tailscale is missing", async () => {
  await open(null);
  expect(screen.getByRole("alert")).toHaveTextContent("연결을 읽지 못했습니다");
  goTo("원격 연결");
  await screen.findByTestId("connection:tailnet:toggle");
  expect(screen.queryByText("Tailscale 설정 필요")).toBeNull();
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
        { id: "o1", way: "tailscale", name: "office", state: "connected", isOld: false, origin: "https://office.example.ts.net" },
        { id: "o2", way: "tailscale", name: "attic", state: "offline", isOld: false, origin: "https://attic.example.ts.net" },
        { id: "o3", way: "tailscale", name: "cellar", state: "ended", isOld: false, origin: null },
      ],
      workers: [{ computerId: "o1", way: "tailscale", name: "office", folders: [{ id: "f1", name: "shop-api" }], state: "connected" }, { computerId: "o2", way: "tailscale", name: "attic", folders: [{ id: "f2", name: "notes" }], state: "offline" }],
      incoming: [STUDIO],
      work: [{ computerId: "i1", way: "tailscale", folders: ["reports"] }],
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

  it("says that a cut connection was not saved, and only then", async () => {
    const { disconnect } = await open(EMPTY, { telegram: true });
    for (const [error, text] of [["ended-not-saved", "지금은 끊었지만 저장하지 못했습니다. Ave를 다시 시작하면 다시 연결될 수 있습니다."], ["telegram-connection-unavailable", "처리하지 못했습니다. 다시 시도하세요."]] as const) {
      disconnect.mockResolvedValueOnce({ ok: false, error } as never);
      fireEvent.click(screen.getByRole("button", { name: "Telegram 개인 DM 기타 연결 끊기" }));
      await answerDialog("끊기");
      expect(await screen.findByText(text)).toBeInTheDocument();
    }
  });

  it("lists phones with the end of their share, Telegram, and the local API", async () => {
    const phone = (id: string, label: string) => ({ id, label, actorFingerprint: "0123456789ab", state: "active" as const, expiresAt: null, lastSeenAt: null, claimedAt: null });
    const share = (pairingId: string, expiresAt: number | null) => ({ id: `s-${pairingId}`, pairingId, isCurrentConversation: true, actorFingerprint: "0123456789ab", permission: "observe" as const, expiresAt });
    const { revokePairing, disconnect } = await open(EMPTY, {
      telegram: true, localApi: true,
      sharing: { invitations: [], pairings: [phone("a", "phone"), phone("b", "tablet"), phone("c", "watch")], shares: [share("a", null), share("b", Date.now() + 60_000)] },
    });
    const list = screen.getByTestId("connection-list");
    expect(list).toHaveTextContent("phone원격 연결 · 이 컴퓨터를 엶Tailscale대화 공유 중 · 끌 때까지");
    expect(list).toHaveTextContent(/tablet원격 연결 · 이 컴퓨터를 엶Tailscale대화 공유 중 · .+까지/);
    expect(list).toHaveTextContent("watch원격 연결 · 이 컴퓨터를 엶Tailscale지금 공유한 대화 없음");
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
    const { own } = await open({ ...EMPTY, incoming: [STUDIO], work: [{ computerId: "i1", way: "tailscale", folders: ["reports"] }], jobs: [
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
    const { own } = await open({ ...EMPTY, incoming: [STUDIO, { ...STUDIO, id: "i2", name: "laptop" }], projects: PROJECTS, work: [{ computerId: "i1", way: "tailscale", folders: ["reports"] }] });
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

describe("the way over ngrok", () => {
  type Ngrok = NonNullable<OwnComputersSnapshot["ngrok"]>;
  const NGROK: Ngrok = { state: "closed", installed: true, failure: null, until: null, key: null, moved: [], folders: PROJECTS.map(({ id, name }) => ({ id, name })) };
  const OPEN: Ngrok = { ...NGROK, state: "open", until: Date.now() + 60 * 60_000 };
  const LINE = "0000-1111 made-up.example";
  const STUDIO_NGROK = { ...STUDIO, id: "g1", way: "ngrok" as const, folders: ["reports"] };
  const REJECTED = { ok: false as const, error: "own-computers-rejected" };
  const pending = <T,>() => {
    let settle: (value: T) => void = () => undefined;
    const promise = new Promise<T>((resolve) => { settle = resolve; });
    return { promise, settle: (value: T) => act(async () => { settle(value); }) };
  };
  const grantDialog = async (first: Partial<OwnComputersSnapshot> = {}) => {
    const page = await open({ ...EMPTY, ngrok: NGROK, projects: PROJECTS, ...first });
    goTo("A2A 연결");
    fireEvent.click(await screen.findByTestId("grant-work"));
    return { ...page, dialog: within(await screen.findByTestId("grant-work-dialog")) };
  };
  const list = () => screen.getByTestId("connection-list");

  it("offers no key where no tunnel can be started", async () => {
    await open({ ...EMPTY, incoming: [STUDIO], projects: PROJECTS });
    goTo("A2A 연결");
    fireEvent.click(await screen.findByTestId("grant-work"));
    expect(within(await screen.findByTestId("grant-work-dialog")).queryByRole("radio", { name: /다른 컴퓨터/ })).toBeNull();
    expect(screen.queryByTestId("enter-work-key")).toBeNull();
  });

  it("opens for the chosen time, makes a key for the chosen folders and shows it until it is used", async () => {
    const { own, show, dialog } = await grantDialog();
    fireEvent.click(dialog.getByRole("button", { name: "열고 키 만들기" }));
    expect(dialog.getByRole("alert")).toHaveTextContent("폴더를 하나 이상");
    expect(own.openNgrok).not.toHaveBeenCalled();
    fireEvent.click(dialog.getByRole("checkbox", { name: "reports" }));
    fireEvent.click(dialog.getByRole("radio", { name: "24시간" }));
    const opening = pending<{ ok: true }>();
    own.openNgrok.mockReturnValueOnce(opening.promise);
    fireEvent.click(dialog.getByRole("button", { name: "열고 키 만들기" }));
    expect(own.openNgrok).toHaveBeenCalledWith(24);
    expect(await dialog.findByRole("status")).toHaveTextContent("여는 중");
    expect(dialog.getByTestId("grant-work-submit")).toBeDisabled();
    await show({ ngrok: { ...OPEN, key: { line: LINE, until: Date.now() + 600_000, isRenewal: false } } });
    await opening.settle({ ok: true });
    await waitFor(() => expect(own.newNgrokKey).toHaveBeenCalledWith(["p2"]));
    const key = within(await screen.findByTestId("work-key-dialog"));
    expect(key.getByTestId("work-key-line")).toHaveTextContent(LINE);
    expect(key.getByText(/^기다리는 중 · (10:00|9:\d\d) 남음$/)).toBeInTheDocument();
    expect(key.queryByRole("link")).toBeNull();
    await show({ ngrok: OPEN, incoming: [{ ...STUDIO_NGROK, isNew: true }] });
    await waitFor(() => expect(screen.queryByTestId("work-key-dialog")).toBeNull());
    expect(tab("연결 관리")).toHaveAttribute("aria-selected", "true");
  });

  it("offers the key by itself when opening outlasted the press", async () => {
    const { own, show, dialog } = await grantDialog();
    fireEvent.click(dialog.getByRole("checkbox", { name: "reports" }));
    const opening = pending<{ ok: true }>();
    own.openNgrok.mockReturnValueOnce(opening.promise);
    own.newNgrokKey.mockResolvedValueOnce({ ok: false, error: "user-keyboard-required" });
    fireEvent.click(dialog.getByRole("button", { name: "열고 키 만들기" }));
    await show({ ngrok: OPEN });
    await opening.settle({ ok: true });
    const make = await dialog.findByRole("button", { name: "키 만들기" });
    expect(dialog.queryByRole("alert")).toBeNull();
    expect(dialog.getByText(/^열려 있음 · .+까지$/)).toBeInTheDocument();
    fireEvent.click(make);
    await waitFor(() => expect(own.newNgrokKey).toHaveBeenCalledTimes(2));
    expect(own.openNgrok).toHaveBeenCalledOnce();
    expect(await screen.findByTestId("work-key-dialog")).toBeInTheDocument();
  });

  it("gives up an opening when the dialog is closed, and makes no key afterwards", async () => {
    const { own, show, dialog } = await grantDialog();
    fireEvent.click(dialog.getByRole("checkbox", { name: "reports" }));
    const opening = pending<{ ok: true }>();
    own.openNgrok.mockReturnValueOnce(opening.promise);
    fireEvent.click(dialog.getByRole("button", { name: "열고 키 만들기" }));
    fireEvent.click(dialog.getByRole("button", { name: "취소" }));
    expect(own.closeNgrok).toHaveBeenCalledOnce();
    // ngrok can take a while to end; until then there is nothing to press.
    await show({ ngrok: { ...NGROK, state: "closing" } });
    fireEvent.click(screen.getByTestId("grant-work"));
    expect(screen.getByRole("status")).toHaveTextContent("닫는 중");
    expect(screen.getByTestId("grant-work-submit")).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "취소" }));
    expect(own.closeNgrok).toHaveBeenCalledOnce();
    await opening.settle({ ok: true });
    expect(own.newNgrokKey).not.toHaveBeenCalled();
    expect(screen.queryByTestId("work-key-dialog")).toBeNull();
  });

  it("shows how to install ngrok, and looks again only when asked", async () => {
    const { own, show, dialog } = await grantDialog({ ngrok: { ...NGROK, installed: false } });
    expect(dialog.getByTestId("ngrok-install-guide")).toBeInTheDocument();
    expect(dialog.queryByTestId("grant-work-submit")).toBeNull();
    const before = own.snapshot.mock.calls.length;
    fireEvent.click(dialog.getByTestId("ngrok-setup:check-again"));
    await waitFor(() => expect(own.snapshot.mock.calls.length).toBeGreaterThan(before));
    await show({ ngrok: NGROK });
    expect(dialog.queryByTestId("ngrok-install-guide")).toBeNull();
    expect(dialog.getByRole("button", { name: "열고 키 만들기" })).toBeEnabled();
    expect(own.openNgrok).not.toHaveBeenCalled();
  });

  it("shows ngrok's own sign-in command, with no field for a token, and tries again", async () => {
    const { own, dialog } = await grantDialog({ ngrok: { ...NGROK, failure: { code: "not-signed-in" } } });
    const help = within(dialog.getByTestId("work-ngrok-sign-in"));
    expect(help.getByText("ngrok config add-authtoken <토큰>")).toBeInTheDocument();
    expect(help.queryByRole("button", { name: /터미널/ })).toBeNull();
    expect(dialog.queryByRole("textbox")).toBeNull();
    fireEvent.click(dialog.getByRole("checkbox", { name: "reports" }));
    own.openNgrok.mockResolvedValueOnce(REJECTED);
    fireEvent.click(dialog.getByRole("button", { name: "다시 확인" }));
    await waitFor(() => expect(own.openNgrok).toHaveBeenCalledWith(8));
    expect(own.newNgrokKey).not.toHaveBeenCalled();
  });

  it.each<[Ngrok["failure"], string]>([
    [{ code: "limit-reached" }, "이 계정으로 켜 둔 다른 ngrok이 있으면 끄고 다시 시도하세요."],
    [{ code: "start-failed" }, "이 컴퓨터를 열지 못했습니다. 다시 시도하세요."],
    [{ code: "in-use", usedBy: "something-new" }, "이 컴퓨터를 열지 못했습니다. 다시 시도하세요."],
  ])("says why it did not open and lets the person try again: %o", async (failure, text) => {
    const { dialog } = await grantDialog({ ngrok: { ...NGROK, failure } });
    expect(dialog.getByTestId("work-ngrok-problem")).toHaveTextContent(text);
    expect(dialog.getByRole("button", { name: "열고 키 만들기" })).toBeEnabled();
  });

  it("stops the artifact share that holds ngrok, and then offers to open", async () => {
    let share: ArtifactShareSnapshot = { state: "running", mode: "public", title: "Report", url: "https://made-up.example", endsAt: null };
    let changed = () => {};
    const stop = vi.fn(async () => { share = { state: "ended", mode: "public", title: "Report", reason: "stopped" }; changed(); });
    Object.assign(window, { aveApi: { artifactShare: { snapshot: async () => share, stop, onChanged: (handler: () => void) => { changed = handler; return () => {}; } } } });
    const { own, dialog } = await grantDialog({ ngrok: { ...NGROK, failure: { code: "in-use", usedBy: "artifact-share" } } });
    expect(await dialog.findByTestId("work-ngrok-problem")).toHaveTextContent("아티팩트 공유가 ngrok을 쓰고 있습니다.");
    fireEvent.click(dialog.getByRole("button", { name: "아티팩트 공유 중지" }));
    expect(await dialog.findByRole("button", { name: "열고 키 만들기" })).toBeEnabled();
    expect(stop).toHaveBeenCalledOnce();
    expect(dialog.queryByTestId("work-ngrok-problem")).toBeNull();
    expect(own.openNgrok).not.toHaveBeenCalled();
    Reflect.deleteProperty(window, "aveApi");
  });

  it("does not call closing again an opening", async () => {
    const { own, dialog } = await grantDialog({ ngrok: { ...NGROK, state: "close-failed" } });
    const closing = pending<{ ok: true }>();
    own.closeNgrok.mockReturnValueOnce(closing.promise);
    fireEvent.click(dialog.getByRole("button", { name: "다시 닫기" }));
    expect(dialog.queryByText(/여는 중/)).toBeNull();
    fireEvent.click(dialog.getByRole("button", { name: "취소" }));
    expect(own.closeNgrok).toHaveBeenCalledOnce();
    await closing.settle({ ok: true });
  });

  it("takes the key away when its time is over, though nothing announces it, and makes the next for the same folders", async () => {
    const until = Date.now() + 600_000;
    const { own, show } = await grantDialog({ ngrok: { ...OPEN, key: { line: LINE, until, isRenewal: false } } });
    fireEvent.click(screen.getByRole("checkbox", { name: "reports" }));
    fireEvent.click(screen.getByRole("button", { name: "키 만들기" }));
    await screen.findByTestId("work-key-line");
    const now = vi.spyOn(Date, "now").mockReturnValue(until + 1);
    await waitFor(() => expect(screen.queryByTestId("work-key-line")).toBeNull(), { timeout: 3_000 });
    expect(screen.getByTestId("work-key-dialog")).toHaveTextContent("이 연결 키는 더 쓸 수 없습니다");
    expect(document.body).not.toHaveTextContent(LINE);
    now.mockRestore();
    await show({ ngrok: OPEN });
    fireEvent.click(screen.getByRole("button", { name: "새 키 만들기" }));
    expect(await screen.findByRole("checkbox", { name: "reports" })).toBeChecked();
    expect(screen.getByRole("radio", { name: /다른 컴퓨터/ })).toBeChecked();
    fireEvent.click(screen.getByRole("button", { name: "키 만들기" }));
    await waitFor(() => expect(own.newNgrokKey.mock.calls).toEqual([[["p2"]], [["p2"]]]));
  });

  it("copies the whole line, finds a waiting key again and discards it", async () => {
    const writeText = vi.fn(async () => undefined);
    vi.stubGlobal("navigator", Object.assign(Object.create(window.navigator), { clipboard: { writeText } }));
    const { own } = await open({ ...EMPTY, ngrok: { ...OPEN, key: { line: LINE, until: Date.now() + 600_000, isRenewal: false } } });
    goTo("A2A 연결");
    fireEvent.click(await screen.findByTestId("show-work-key"));
    fireEvent.click(await screen.findByTestId("work-key-copy"));
    expect(writeText).toHaveBeenCalledWith(LINE);
    fireEvent.click(screen.getByRole("button", { name: "키 없애기" }));
    expect(own.dropNgrokKey).toHaveBeenCalledOnce();
    vi.unstubAllGlobals();
  });

  it.each([
    ["bad-key", "연결 키 모양이 아닙니다"],
    ["refused", "키가 틀렸거나, 이미 썼거나, 시간이 지났습니다"],
    ["offline", "일을 받을 컴퓨터에 닿지 않습니다"],
    ["not-saved", "이 컴퓨터에 연결을 저장하지 못했습니다"],
    ["own-computers-rejected", "이 컴퓨터에서 연결을 시작하지 못했습니다"],
    ["user-keyboard-required", "처리하지 못했습니다. 다시 시도하세요."],
  ])("says what to do after %s, and keeps the line", async (error, text) => {
    const { own } = await open({ ...EMPTY, ngrok: NGROK });
    goTo("A2A 연결");
    fireEvent.click(await screen.findByTestId("enter-work-key"));
    const dialog = within(await screen.findByTestId("connect-by-key-dialog"));
    expect(dialog.getByRole("button", { name: "연결" })).toBeDisabled();
    fireEvent.change(dialog.getByRole("textbox"), { target: { value: LINE } });
    own.connectNgrok.mockResolvedValueOnce({ ok: false, error } as Awaited<ReturnType<OwnComputersApi["connectNgrok"]>>);
    fireEvent.click(dialog.getByRole("button", { name: "연결" }));
    expect(await dialog.findByRole("alert")).toHaveTextContent(text);
    expect(dialog.getByRole("textbox")).toHaveValue(LINE);
    fireEvent.click(dialog.getByRole("button", { name: "연결" }));
    await waitFor(() => expect(screen.queryByTestId("connect-by-key-dialog")).toBeNull());
    expect(own.connectNgrok).toHaveBeenLastCalledWith(LINE);
    expect(tab("연결 관리")).toHaveAttribute("aria-selected", "true");
  });

  it("asks a computer that is out of reach at once, and does not call an old answer connected", async () => {
    const office = { id: "g2", way: "ngrok" as const, name: "office", state: "connected" as const, isOld: false, origin: null };
    const { own, show } = await open({ ...EMPTY, ngrok: OPEN, outgoing: [office] });
    expect(list()).toHaveTextContent("연결됨");
    expect(screen.queryByRole("button", { name: "office에 다시 연결 시도" })).toBeNull();
    await show({ outgoing: [{ ...office, isOld: true }] });
    expect(list()).toHaveTextContent("확인하는 중…");
    expect(list()).not.toHaveTextContent("연결됨");
    for (const state of ["offline", "ended"] as const) {
      await show({ outgoing: [{ ...office, state }] });
      await act(async () => { fireEvent.click(screen.getByRole("button", { name: "office에 다시 연결 시도" })); });
      expect(own.askNow).toHaveBeenLastCalledWith("g2");
    }
    expect(own.askNow).toHaveBeenCalledTimes(2);
  });

  it("says that the address changed, makes a renewing key at a press, and takes both away once it is used", async () => {
    const { own, show } = await open({ ...EMPTY, ngrok: OPEN, incoming: [STUDIO_NGROK] });
    expect(screen.queryByTestId("own-computer-moved")).toBeNull();
    await show({ ngrok: { ...OPEN, moved: ["studio"] } });
    expect(screen.getByTestId("own-computer-moved")).toHaveTextContent("이 컴퓨터의 주소가 바뀌었습니다studio에 새 연결 키를 넣어야 다시 일을 맡길 수 있습니다.");
    expect(own.newNgrokKey).not.toHaveBeenCalled();
    own.newNgrokKey.mockImplementation(async () => {
      await show({ ngrok: { ...OPEN, moved: ["studio"], key: { line: LINE, until: Date.now() + 600_000, isRenewal: true } } });
      return { ok: true };
    });
    await act(async () => { fireEvent.click(screen.getByTestId("renew-work-key")); });
    expect(own.newNgrokKey).toHaveBeenCalledExactlyOnceWith(null);
    const dialog = await screen.findByTestId("work-key-dialog");
    expect(within(dialog).getByTestId("work-key-line")).toHaveTextContent(LINE);
    expect(dialog).toHaveTextContent("이미 연결한 컴퓨터만 쓸 수 있습니다. 허용한 폴더는 그대로입니다.");
    expect(dialog).not.toHaveTextContent("이 키를 가진 사람은");
    await show({ ngrok: OPEN });
    await waitFor(() => expect(screen.queryByTestId("work-key-dialog")).toBeNull());
    expect(screen.queryByTestId("own-computer-moved")).toBeNull();
  });

  it.each([true, false])("says that an ordinary key replaces the folders of a connected computer, if there is one (%s)", async (isConnected) => {
    const note = "이미 연결한 컴퓨터에 쓰면 허용한 폴더가 지금 고른 폴더로 바뀝니다.";
    const said = (id: string) => screen.getByTestId(id).textContent?.includes(note);
    await open({ ...EMPTY, ngrok: { ...OPEN, key: { line: LINE, until: Date.now() + 600_000, isRenewal: false } }, incoming: isConnected ? [STUDIO_NGROK] : [] });
    goTo("A2A 연결");
    fireEvent.click(screen.getByTestId("grant-work"));
    expect(said("grant-work-dialog")).toBe(isConnected);
    fireEvent.click(screen.getByRole("button", { name: "취소" }));
    fireEvent.click(screen.getByTestId("show-work-key"));
    expect(said("work-key-dialog")).toBe(isConnected);
  });

  it("offers a new renewing key when one is over, not a choice of folders", async () => {
    const { own, show } = await open({ ...EMPTY, ngrok: { ...OPEN, moved: ["studio"] }, incoming: [STUDIO_NGROK] });
    await act(async () => { fireEvent.click(screen.getByTestId("renew-work-key")); });
    // Without a key in the answer it is over.
    await show({});
    const dialog = await screen.findByTestId("work-key-dialog");
    await act(async () => { fireEvent.click(within(dialog).getByRole("button", { name: "새 키 만들기" })); });
    expect(own.newNgrokKey.mock.calls).toEqual([[null], [null]]);
    expect(screen.queryByTestId("grant-work-dialog")).toBeNull();
  });

  it("asks for the new key on the row of a computer whose address leads nowhere", async () => {
    await open({ ...EMPTY, ngrok: OPEN, outgoing: [{ id: "g2", way: "ngrok", name: "office", state: "offline", isOld: false, isGone: true, origin: null }] });
    expect(list()).toHaveTextContent("그 컴퓨터가 닫혀 있거나 주소가 바뀌었습니다. 그 컴퓨터의 새 연결 키를 넣어 주세요.");
    fireEvent.click(screen.getByRole("button", { name: "office의 새 연결 키 입력" }));
    expect(await screen.findByTestId("connect-by-key-dialog")).toBeInTheDocument();
  });

  it("says before closing that opening again may need a new key, once a computer is connected", async () => {
    const { show } = await open({ ...EMPTY, ngrok: OPEN });
    expect(list()).not.toHaveTextContent("새 연결 키가 필요할 수 있습니다");
    await show({ incoming: [STUDIO_NGROK] });
    expect(list()).toHaveTextContent("닫았다가 다시 열면 새 연결 키가 필요할 수 있습니다.");
  });

  it("looks again every 15 seconds while a computer is connected over ngrok, and not without one", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const { own, show } = await open({ ...EMPTY, ngrok: OPEN });
      own.snapshot.mockClear();
      await act(async () => { await vi.advanceTimersByTimeAsync(31_000); });
      expect(own.snapshot).not.toHaveBeenCalled();
      await show({ outgoing: [{ id: "g2", way: "ngrok", name: "office", state: "offline", isOld: false, origin: null }] });
      own.snapshot.mockClear();
      await act(async () => { await vi.advanceTimersByTimeAsync(31_000); });
      expect(own.snapshot).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("is one row and one count for each computer, and a cut says that it ends everything", async () => {
    const { own } = await open({ ...EMPTY, ngrok: OPEN,
      incoming: [STUDIO_NGROK], work: [{ computerId: "g1", way: "ngrok", folders: ["reports"] }],
      outgoing: [
        { id: "g2", way: "ngrok", name: "office", state: "connected", isOld: false, origin: null },
        { id: "g3", way: "ngrok", name: "attic", state: "offline", isOld: false, origin: null },
        { id: "g4", way: "ngrok", name: "cellar", state: "ended", isOld: false, origin: null },
      ],
      workers: [{ computerId: "g2", way: "ngrok", name: "office", folders: [{ id: "f1", name: "shop-api" }], state: "connected" }],
    });
    expect(list()).toHaveTextContent("officeA2A 연결 · 일을 맡김ngrok연결됨 · shop-api");
    expect(list()).toHaveTextContent("atticA2A 연결 · 일을 맡김ngrok닿지 않음");
    expect(list()).toHaveTextContent("cellarA2A 연결 · 일을 맡김ngrok지금은 받지 않음");
    expect(list()).toHaveTextContent("studioA2A 연결 · 일을 받음ngrok허용됨 · reports");
    expect(screen.getAllByText("studio")).toHaveLength(1);
    expect(screen.getAllByText("office")).toHaveLength(1);
    for (const [name, id, text] of [
      ["studio", "g1", "studio에서 이 컴퓨터에 일을 맡길 수 없습니다. 다시 받으려면 새 연결 키로 연결해야 합니다.끊기"],
      ["office", "g2", "끊을까요?맡긴 일은 중단됩니다. 다시 맡기려면 그 컴퓨터에서 만든 새 연결 키가 필요합니다.끊기"],
      ["attic", "g3", "끊을까요?다시 맡기려면 그 컴퓨터에서 만든 새 연결 키가 필요합니다. 지금은 attic에 닿지 않습니다. 그쪽에서도 끊을 때까지"],
      ["cellar", "g4", "끊을까요?다시 맡기려면 그 컴퓨터에서 만든 새 연결 키가 필요합니다.끊기"],
    ] as const) {
      fireEvent.click(screen.getByRole("button", { name: `${name} A2A 연결(ngrok) 끊기` }));
      const said = await answerDialog("끊기");
      expect(said).toContain(text);
      expect(said).not.toContain("원격 연결은 그대로");
      await waitFor(() => expect(own.cut).toHaveBeenLastCalledWith(id));
    }
    expect(own.endWork).not.toHaveBeenCalled();
    expect(own.leaveWork).not.toHaveBeenCalled();
    goTo("A2A 연결");
    expect(await screen.findByText(/연결된 것 4개는/)).toBeInTheDocument();
    goTo("원격 연결");
    await screen.findByTestId("connection:tailnet:toggle");
    expect(screen.queryByText(/연결된 것/)).toBeNull();
  });

  it("closes at once, but asks first while a job from there runs", async () => {
    const job = { id: "j1", title: "Sum up June", computerId: "g1", computer: "studio", folder: "reports", undoable: 0, state: "running" as const };
    const { own, show } = await open({ ...EMPTY, ngrok: OPEN, incoming: [STUDIO_NGROK], jobs: [job] });
    const close = () => fireEvent.click(screen.getByRole("button", { name: "이 컴퓨터 닫기" }));
    close();
    expect(own.closeNgrok).not.toHaveBeenCalled();
    expect(await answerDialog("닫기")).toContain("진행 중인 일 1개도 중단합니다");
    await waitFor(() => expect(own.closeNgrok).toHaveBeenCalledOnce());
    await show({ jobs: [] });
    close();
    expect(own.closeNgrok).toHaveBeenCalledTimes(2);
    own.closeNgrok.mockResolvedValueOnce(REJECTED);
    close();
    await show({ ngrok: { ...NGROK, state: "close-failed" } });
    expect(screen.queryByRole("alert")).toBeNull();
    expect(list()).toHaveTextContent("ngrok이 아직 끝나지 않았습니다");
    expect(screen.getByRole("button", { name: "이 컴퓨터 닫기" })).toHaveTextContent("다시 닫기");
    own.closeNgrok.mockResolvedValueOnce({ ok: false, error: "user-keyboard-required" });
    close();
    expect(own.closeNgrok).toHaveBeenCalledTimes(4);
    expect(await screen.findByRole("alert")).toHaveTextContent("처리하지 못했습니다");
  });

  it("opens again for those that are connected, without folders or a key", async () => {
    const { own, show } = await open({ ...EMPTY, ngrok: NGROK, incoming: [STUDIO_NGROK] });
    expect(list()).toHaveTextContent("닫혀 있음");
    fireEvent.click(screen.getByRole("button", { name: "이 컴퓨터 열기" }));
    const dialog = within(await screen.findByTestId("grant-work-dialog"));
    expect(dialog.queryByRole("checkbox")).toBeNull();
    fireEvent.click(dialog.getByRole("radio", { name: "닫을 때까지" }));
    fireEvent.click(dialog.getByRole("button", { name: "열기" }));
    await waitFor(() => expect(own.openNgrok).toHaveBeenCalledWith("until-stopped"));
    await waitFor(() => expect(screen.queryByTestId("grant-work-dialog")).toBeNull());
    expect(own.newNgrokKey).not.toHaveBeenCalled();
    await show({ ngrok: { ...OPEN, until: null } });
    expect(list()).toHaveTextContent("열려 있음 · 닫을 때까지");
  });

  it("names a computer that used a key until the person has seen it, or cuts it", async () => {
    const { own, show } = await open({ ...EMPTY, ngrok: OPEN, incoming: [{ ...STUDIO_NGROK, isNew: true }] });
    const card = () => within(screen.getByTestId("own-computer-paired"));
    card().getByText("studio에서 연결 키로 이 컴퓨터에 연결했습니다");
    card().getByText("맡길 수 있는 폴더: reports. 내가 연결한 컴퓨터가 아니면 끊으세요.");
    expect(own.noticedNgrok).not.toHaveBeenCalled();
    fireEvent.click(card().getByRole("button", { name: "끊기" }));
    await waitFor(() => expect(own.cut).toHaveBeenCalledWith("g1"));
    await waitFor(() => expect(card().getByRole("button", { name: "확인" })).toBeEnabled());
    fireEvent.click(card().getByRole("button", { name: "확인" }));
    await waitFor(() => expect(own.noticedNgrok).toHaveBeenCalledWith("g1"));
    await show({ incoming: [STUDIO_NGROK] });
    expect(screen.queryByTestId("own-computer-paired")).toBeNull();
  });
});
