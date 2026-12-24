import "../../../../../test/renderer/setup.js";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getLocale, setLocale, t } from "../../../../i18n/runtime.js";
import type { ArtifactShareApi, ArtifactShareSnapshot, ArtifactShareStartResult } from "../../../../shared/artifact-share.js";
import { NGROK_INSTALL_GUIDANCE, NGROK_INSTALL_PAGES } from "../../../../shared/ngrok-setup.js";
import { windowControlsPlacement } from "../../../../shared/shell-geometry.js";
import { TooltipProvider } from "../../../../components/ui/tooltip.js";
import { NgrokInstallGuide } from "../../components/NgrokInstallGuide.js";
import { terminalPlatform } from "../../components/terminal-keys.js";
import { ToolbarStatusIndicator } from "../../components/ToolbarStatusIndicator.js";
import { handleTerminalAtRequests } from "../../utils/app-shell-requests.js";
import { fileManagerRevealKey } from "../../utils/file-manager-reveal-key.js";
import { ArtifactShareDialog } from "../ArtifactShareDialog.js";
import { ShareArtifactButtons } from "../ShareArtifactButtons.js";
import { renderedMarkdownContent } from "../share-markdown.js";
import { useShareStatusItem } from "../use-share-status-item.js";

let snapshot: ArtifactShareSnapshot;
let changed: () => void;
const start = vi.fn<ArtifactShareApi["start"]>();
const stop = vi.fn(async () => undefined);
const stopOther = vi.fn(async () => undefined);
const ngrokInstalled = vi.fn(async () => true);
const writeText = vi.fn(async (_text: string) => undefined);
const openExternalUrl = vi.fn(async () => undefined);
let localeBeforeTest = getLocale();

const RUNNING = { state: "running", title: "Page", url: "https://made-up.example/s/abc/", endsAt: 0 } as const;

function show(next: ArtifactShareSnapshot) {
  snapshot = next;
  act(() => changed());
}

function StatusSign() {
  const item = useShareStatusItem();
  return <TooltipProvider><ToolbarStatusIndicator items={item ? [item] : []} /></TooltipProvider>;
}

function Surface() {
  return <><ShareArtifactButtons title="Page" content={() => ({ kind: "html", html: "<p>x</p>" })} /><StatusSign /><ArtifactShareDialog /></>;
}

beforeEach(() => {
  localeBeforeTest = getLocale();
  setLocale("ko");
  snapshot = { state: "idle" };
  changed = () => undefined;
  ngrokInstalled.mockResolvedValue(true);
  start.mockResolvedValue({ ok: true });
  Object.assign(window, { aveApi: { openExternalUrl, artifactShare: {
    snapshot: async () => snapshot, start, stop, stopOther, ngrokInstalled,
    onChanged: (handler: () => void) => { changed = handler; return () => undefined; },
  } satisfies ArtifactShareApi } });
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
});

afterEach(() => {
  setLocale(localeBeforeTest);
  vi.clearAllMocks();
});

async function openSetup(mode: "private" | "public" = "private") {
  render(<Surface />);
  fireEvent.click(screen.getByTestId(`share-artifact-${mode}`));
  return screen.findByTestId("artifact-share-dialog");
}

async function refuse(result: ArtifactShareStartResult) {
  start.mockResolvedValueOnce(result);
  fireEvent.click(screen.getByTestId("artifact-share-start"));
  await waitFor(() => expect(start).toHaveBeenCalled());
}

it("speaks of the opened computer in its window", async () => {
  window.history.replaceState(null, "", "/environment/?aveWindow=remote");
  try {
    start.mockResolvedValue({ ok: false, error: "not-signed-in" });
    render(<Surface />);
    await userEvent.click(screen.getByTestId("share-artifact-private"));
    const dialog = screen.getByTestId("artifact-share-dialog");
    expect(dialog.textContent).toContain(t("artifactShare.relayFromAfar"));
    await userEvent.click(screen.getByTestId("artifact-share-start"));
    expect((await screen.findByTestId("artifact-share-sign-in")).textContent).toContain(t("ngrokSetup.signInNeededFromAfar"));
    start.mockResolvedValue({ ok: false, error: "not-installed" });
    await userEvent.click(screen.getByTestId("artifact-share-start"));
    const guide = await screen.findByTestId("ngrok-install-guide");
    expect(guide.textContent).toContain(t("ngrokSetup.installTitleFromAfar"));
    expect(guide.textContent).toContain(t("ngrokSetup.restartHintFromAfar"));
    expect(dialog.textContent).not.toContain("이 컴퓨터");
  } finally {
    window.history.replaceState(null, "", "/");
  }
});

describe.each([
  { laptop: "Macintosh; Intel Mac OS X 10_15_7", platform: "win32", keyboard: "darwin", reveal: "folderView.revealExplorer" },
  { laptop: "Windows NT 10.0; Win64; x64", platform: "darwin", keyboard: "win32", reveal: "folderView.revealFinder" },
] as const)("a $platform computer opened from a laptop with $laptop", ({ laptop, platform, keyboard, reveal }) => {
  const own = window.avePlatform;
  beforeEach(() => {
    window.history.replaceState(null, "", "/environment/?aveWindow=remote");
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue(laptop);
    window.avePlatform = { platform, isDarwin: platform === "darwin", windowControls: windowControlsPlacement(platform) };
  });
  afterEach(() => {
    window.history.replaceState(null, "", "/");
    vi.restoreAllMocks();
    window.avePlatform = own;
  });

  it("installs ngrok the way of the opened computer", async () => {
    const openPage = vi.spyOn(window.aveApi, "openExternalUrl").mockResolvedValue(undefined as never);
    render(<NgrokInstallGuide checking={false} onCheckAgain={() => {}} />);
    const guide = screen.getByTestId("ngrok-install-guide");
    const offered = NGROK_INSTALL_GUIDANCE.commands.flatMap((entry, commandIndex) =>
      within(guide).queryByTestId(`ngrok-setup:run-command:${commandIndex}`) ? [entry] : []);
    expect(offered).toEqual([expect.objectContaining({ platforms: [platform] })]);
    expect(guide.textContent).toContain(offered[0]!.command);
    await userEvent.click(within(guide).getByRole("button", { name: t("ngrokSetup.openDownloadPage") }));
    expect(openPage).toHaveBeenLastCalledWith(NGROK_INSTALL_PAGES[platform].download);
  });

  it("names the opened computer's file manager and keeps the laptop's terminal keys", () => {
    expect(fileManagerRevealKey()).toBe(reveal);
    expect(terminalPlatform()).toBe(keyboard);
  });
});

describe("sharing an artifact", () => {
  it("offers private first, then public, and starts nothing by itself", async () => {
    render(<Surface />);
    expect(screen.getAllByRole("button").map((button) => button.textContent)).toEqual(["프라이빗으로 공유하기", "퍼블릭으로 공유하기"]);
    fireEvent.click(screen.getByTestId("share-artifact-private"));
    await screen.findByTestId("artifact-share-dialog");
    expect(start).not.toHaveBeenCalled();
  });

  it("starts what was on screen at the click, for an hour unless another time is chosen", async () => {
    const dialog = await openSetup();
    expect(dialog).toHaveTextContent(t("artifactShare.privateAudience"));
    fireEvent.click(screen.getByTestId("artifact-share-start"));
    await waitFor(() => expect(start).toHaveBeenCalledWith({ mode: "private", minutes: 60, title: "Page", content: { kind: "html", html: "<p>x</p>" } }));
  });

  it("can stay open until it is stopped, and says so before the start and while it runs", async () => {
    const dialog = await openSetup();
    expect(screen.queryByTestId("artifact-share-until-stopped")).toBeNull();
    fireEvent.click(within(dialog).getByRole("radio", { name: "끌 때까지" }));
    expect(screen.getByTestId("artifact-share-until-stopped")).toHaveTextContent("중지하거나 Ave를 끝낼 때까지 열려 있습니다.");
    fireEvent.click(screen.getByTestId("artifact-share-start"));
    await waitFor(() => expect(start).toHaveBeenCalledWith(expect.objectContaining({ minutes: null })));
    show({ ...RUNNING, mode: "private", number: "012345", endsAt: null });
    await waitFor(() => expect(screen.getByTestId("artifact-share-dialog")).toHaveTextContent("프라이빗 공유 중 · 끌 때까지"));
  });

  it.each(["private", "public"] as const)("says before a %s share who can see it, that it passes through ngrok and that the address of this computer shows", async (mode) => {
    const dialog = await openSetup(mode);
    expect(within(dialog).getByTestId("artifact-share-audience")).toHaveTextContent(mode === "public" ? "링크를 가진 사람은 누구나 볼 수 있습니다." : "링크와 임시 번호 6자리를 둘 다 아는 사람만 볼 수 있습니다.");
    expect(dialog).toHaveTextContent("이 페이지는 ngrok 서버를 거쳐 전달되고, 받는 사람이 이 컴퓨터의 인터넷 주소(IP)를 알 수 있습니다.");
    expect(start).not.toHaveBeenCalled();
  });

  it("shows the link and the number apart, each with its own copy button", async () => {
    await openSetup();
    show({ ...RUNNING, mode: "private", number: "012345", endsAt: Date.now() + 42 * 60_000 });
    expect(await screen.findByTestId("artifact-share-number")).toHaveTextContent("012 345");
    fireEvent.click(screen.getByTestId("artifact-share-number-copy"));
    await waitFor(() => expect(writeText).toHaveBeenLastCalledWith("012345"));
    fireEvent.click(screen.getByTestId("artifact-share-link-copy"));
    await waitFor(() => expect(writeText).toHaveBeenLastCalledWith(RUNNING.url));
    expect(screen.getByTestId("artifact-share-dialog")).toHaveTextContent(t("artifactShare.visitHint"));
    fireEvent.click(screen.getByTestId("artifact-share-dialog-stop"));
    expect(stop).toHaveBeenCalled();
  });

  it("offers a new number after ten wrong ones", async () => {
    await openSetup();
    show({ state: "ended", mode: "private", title: "Page", reason: "too-many-tries" });
    expect(await screen.findByTestId("artifact-share-ended")).toHaveTextContent("10번");
    fireEvent.click(screen.getByTestId("artifact-share-again"));
    fireEvent.click(await screen.findByTestId("artifact-share-start"));
    await waitFor(() => expect(start).toHaveBeenCalledTimes(1));
  });

  it("gives this system's install command and pages when ngrok is missing, and goes on after the check", async () => {
    ngrokInstalled.mockResolvedValue(false);
    const opened = vi.fn();
    const stopHandling = handleTerminalAtRequests(opened);
    await openSetup();
    const guide = await screen.findByTestId("ngrok-install-guide");
    const commands = NGROK_INSTALL_GUIDANCE.commands.map(({ command }) => command).filter((command) => guide.textContent?.includes(command));
    expect(commands).toHaveLength(1);
    expect(screen.queryByTestId("artifact-share-start")).toBeNull();
    fireEvent.click(screen.getByTestId("ngrok-setup:check-again"));
    await waitFor(() => expect(start).toHaveBeenCalledTimes(1));
    expect(opened).not.toHaveBeenCalled();
    stopHandling();
  });

  it("shows ngrok's own sign-in command to copy, with no way to run it, and tries again", async () => {
    await openSetup();
    await refuse({ ok: false, error: "not-signed-in" });
    const help = await screen.findByTestId("artifact-share-sign-in");
    expect(help).toHaveTextContent("ngrok config add-authtoken <토큰>");
    expect(within(help).getAllByRole("button")).toHaveLength(1);
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.getByTestId("artifact-share-start")).toHaveTextContent(t("subscriptionProvidersSection.checkAgain"));
    fireEvent.click(screen.getByTestId("artifact-share-start"));
    await waitFor(() => expect(start).toHaveBeenCalledTimes(2));
  });

  it("names the feature that uses ngrok and offers to end that one", async () => {
    await openSetup();
    await refuse({ ok: false, error: "in-use", usedBy: "worker-link" });
    expect(await screen.findByTestId("artifact-share-failure")).toHaveTextContent("작업자 연결이 ngrok을 쓰고 있습니다");
    fireEvent.click(screen.getByRole("button", { name: "작업자 연결 끝내기" }));
    await waitFor(() => expect(stopOther).toHaveBeenCalledTimes(1));
    expect(await screen.findByTestId("artifact-share-start")).toBeTruthy();
  });

  it.each([
    ["Cancel", () => fireEvent.click(screen.getByRole("button", { name: t("artifactShare.cancel") }))],
    ["Escape", () => fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" })],
  ])("cancels a start that is still under way on %s", async (_way, close) => {
    await openSetup();
    let settle: (result: ArtifactShareStartResult) => void = () => undefined;
    start.mockReturnValueOnce(new Promise((resolve) => { settle = resolve; }));
    fireEvent.click(screen.getByTestId("artifact-share-start"));
    close();
    await waitFor(() => expect(screen.queryByTestId("artifact-share-dialog")).toBeNull());
    expect(stop).toHaveBeenCalledTimes(1);
    await act(async () => settle({ ok: false, error: "start-failed" }));
  });
});

describe("the sign of a running share", () => {
  it.each([["private", "프라이빗 공유 중 · 42분 남음"], ["public", "퍼블릭 공유 중 · 42분 남음"]] as const)("says that a %s share runs and for how long still, and can stop it", async (mode, label) => {
    render(<Surface />);
    show({ ...RUNNING, mode, endsAt: Date.now() + 42 * 60_000 });
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: new RegExp(label, "u") }));
    await user.click(await screen.findByTestId("artifact-share-stop"));
    expect(stop).toHaveBeenCalled();
  });

  it("does not call a share closed whose address is still open, and can stop it again", async () => {
    const dialog = await openSetup();
    show({ state: "stop-failed", mode: "private", title: "Page" });
    await waitFor(() => expect(dialog).toHaveTextContent("링크 주소가 아직 열려 있습니다"));
    expect(screen.queryByTestId("artifact-share-ended")).toBeNull();
    fireEvent.click(screen.getByTestId("artifact-share-dialog-stop"));
    expect(stop).toHaveBeenCalledTimes(1);
    fireEvent.click(within(dialog).getByRole("button", { name: "닫기" }));
    expect(await screen.findByText("ngrok이 아직 끝나지 않았습니다")).toBeInTheDocument();
  });

  it("says that a share ended by itself, also when the window was closed", async () => {
    render(<Surface />);
    show({ state: "ended", mode: "public", title: "Page", reason: "expired" });
    expect(await screen.findByRole("button", { name: new RegExp(t("artifactShare.endedTitle"), "u") })).toBeTruthy();
  });
});

describe("a rendered Markdown document", () => {
  it("is copied without the window's controls and with its drawings", () => {
    const container = document.createElement("div");
    container.innerHTML = '<div class="markdown-body"><h1 data-testid="x">Plan</h1><button>복사</button><p><a href="docs/x.md">more</a> <a href="#plan">up</a></p><iframe srcdoc="<svg><text>flow</text></svg>"></iframe></div>';
    const content = renderedMarkdownContent(container);
    expect(content?.kind).toBe("markdown");
    const html = content?.kind === "markdown" ? content.html : "";
    expect(html).toContain("<h1>Plan</h1>");
    expect(html).toContain("<svg>");
    expect(html).toContain('<a>more</a> <a href="#plan">up</a>');
    expect(html).not.toMatch(/button|iframe|data-testid/u);
    expect(container.querySelector("button")).not.toBeNull();
  });
});
