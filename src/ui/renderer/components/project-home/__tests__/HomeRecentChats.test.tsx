// @vitest-environment jsdom
import "../../../../../../test/renderer/setup.js";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SUGGESTIONS_SESSION_ID } from "../../../../../shared/suggestions-session.js";
import type { ProjectIdentity } from "../../../../../shared/project-identity.js";
import type { SessionSummary } from "../../../hooks/use-sessions.js";
import { chatProject, HomeRecentChats, latestChat, recentChats } from "../HomeRecentChats.js";

const NOW = new Date(2026, 11, 7, 14, 20);
const DEFAULT: ProjectIdentity = { projectRoot: "/work/default", projectName: "default", isDefault: true };
const SHOP: ProjectIdentity = { projectRoot: "/work/shop", projectName: "shop" };
const INFRA: ProjectIdentity = { projectRoot: "/work/infra", projectName: "infra" };
const PROJECTS = [DEFAULT, SHOP, INFRA];

const chat = (id: string, hoursAgo: number, patch: Partial<SessionSummary> = {}): SessionSummary => ({
  id, title: `chat ${id}`, modifiedAt: new Date(NOW.getTime() - hoursAgo * 3_600_000).toISOString(),
  sessionKind: "chat", family: "main", projectRoot: SHOP.projectRoot, ...patch,
} as SessionSummary);

const SESSIONS = [
  chat("a", 1), chat("b", 3, { projectRoot: INFRA.projectRoot }), chat("c", 300), chat("d", 2, { archivedAt: NOW.toISOString() }),
  chat("e", 0.5, { family: "side-chat" } as Partial<SessionSummary>), chat("f", 0.2, { projectRoot: "/work/other" }), chat("g", 5),
  chat("h", 6, { projectRoot: undefined }), chat("i", 7), chat("j", 8),
];

afterEach(() => vi.useRealTimers());

describe("recentChats", () => {
  it("keeps every project's live main chats, newest first, whatever their age, at most a sidebar group's first page", () => {
    expect(recentChats(SESSIONS).map((session) => session.id)).toEqual(["f", "a", "b", "g", "h", "i"]);
  });

  it("leaves out a routine run's chat and the suggestions session, as the latest-chat start does", () => {
    const withOthers = [chat("run", 0.1, { routineId: "review" } as Partial<SessionSummary>), chat(SUGGESTIONS_SESSION_ID, 0.05), ...SESSIONS];
    expect(recentChats(withOthers).map((session) => session.id)).toEqual(["f", "a", "b", "g", "h", "i"]);
  });

  it("names the project a chat belongs to by the sidebar's rule: its open project, else the default project", () => {
    expect(chatProject({ projectRoot: "/work/shop/" }, PROJECTS)).toBe(SHOP);
    expect(chatProject({ projectRoot: undefined }, PROJECTS)).toBe(DEFAULT);
    // A root no open project holds falls to the default project, as in the sidebar.
    expect(chatProject({ projectRoot: "/work/other" }, PROJECTS)).toBe(DEFAULT);
  });

  it("finds the newest live chat in one project, or in any for the all-projects home", () => {
    expect(latestChat(SESSIONS, INFRA, PROJECTS)?.id).toBe("b");
    expect(latestChat(SESSIONS, SHOP, PROJECTS)?.id).toBe("a");
    expect(latestChat(SESSIONS, undefined, PROJECTS)?.id).toBe("f");
    expect(latestChat([], SHOP, PROJECTS)).toBeUndefined();
    // A chat a routine run opened, and the reserved suggestions session, are not offered to continue.
    expect(latestChat([chat("run", 0.1, { routineId: "review" } as Partial<SessionSummary>), chat(SUGGESTIONS_SESSION_ID, 0.05), ...SESSIONS], SHOP, PROJECTS)?.id).toBe("a");
  });
});

describe("HomeRecentChats", () => {
  const label = (session: SessionSummary) => chatProject(session, PROJECTS)?.projectName;

  it("lists each chat with its project and when it changed, and opens it", () => {
    vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
    const onOpenSession = vi.fn();
    render(<HomeRecentChats loaded failed={false} chats={recentChats(SESSIONS)} projectLabel={label} onOpenSession={onOpenSession} />);
    expect(screen.getByRole("heading", { name: "최근 대화" })).toBeTruthy();
    expect(screen.getByText("전체 프로젝트")).toBeTruthy();
    const rows = screen.getAllByTestId("home-recent-chat");
    expect(rows.map((row) => row.getAttribute("data-session-id"))).toEqual(["f", "a", "b", "g", "h", "i"]);
    expect(rows[2]?.querySelector('[data-testid="home-recent-chat-project"]')?.textContent).toBe("infra");
    expect(rows[1]?.textContent).toContain("1시간");
    fireEvent.click(rows[2] as HTMLElement);
    expect(onOpenSession).toHaveBeenCalledWith("b");
  });

  it("says it is loading until the session list arrives, not that there are no chats", async () => {
    vi.useFakeTimers();
    render(<HomeRecentChats loaded={false} failed={false} chats={[]} projectLabel={label} onOpenSession={vi.fn()} />);
    expect(screen.queryByTestId("home-recent-chats-empty")).toBeNull();
    await act(async () => { vi.advanceTimersByTime(1000); });
    expect(screen.getByTestId("home-recent-chats-loading")).toBeTruthy();
  });

  it("says a failed read rather than an empty list, and says so beside chats it still has", () => {
    const { rerender } = render(<HomeRecentChats loaded={false} failed chats={[]} projectLabel={label} onOpenSession={vi.fn()} />);
    expect(screen.getByTestId("home-recent-chats-error").textContent).toBe("대화 목록을 읽지 못했습니다.");
    expect(screen.queryByTestId("home-recent-chats-empty")).toBeNull();
    rerender(<HomeRecentChats loaded failed chats={recentChats(SESSIONS)} projectLabel={label} onOpenSession={vi.fn()} />);
    expect(screen.getByTestId("home-recent-chats-error")).toBeTruthy();
    expect(screen.getAllByTestId("home-recent-chat")).toHaveLength(6);
  });

  it("says so when there are no chats at all", () => {
    render(<HomeRecentChats loaded failed={false} chats={[]} projectLabel={label} onOpenSession={vi.fn()} />);
    expect(screen.getByTestId("home-recent-chats-empty").textContent).toBe("아직 대화가 없습니다.");
  });
});
