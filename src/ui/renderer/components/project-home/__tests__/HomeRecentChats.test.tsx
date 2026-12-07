// @vitest-environment jsdom
import "../../../../../../test/renderer/setup.js";
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { ProjectIdentity } from "../../../../../shared/project-identity.js";
import type { SessionSummary } from "../../../hooks/use-sessions.js";
import { HomeRecentChats, recentChats } from "../HomeRecentChats.js";

const NOW = new Date(2026, 11, 7, 14, 20);
const DEFAULT: ProjectIdentity = { projectRoot: "/work/default", projectName: "default", isDefault: true };
const SHOP: ProjectIdentity = { projectRoot: "/work/shop", projectName: "shop" };

const chat = (id: string, hoursAgo: number, patch: Partial<SessionSummary> = {}): SessionSummary => ({
  id, title: `chat ${id}`, modifiedAt: new Date(NOW.getTime() - hoursAgo * 3_600_000).toISOString(),
  sessionKind: "chat", family: "main", projectRoot: SHOP.projectRoot, ...patch,
} as SessionSummary);

const SESSIONS = [
  chat("a", 1), chat("b", 3), chat("c", 30), chat("d", 2, { archivedAt: NOW.toISOString() }),
  chat("e", 0.5, { family: "side-chat" } as Partial<SessionSummary>), chat("f", 0.2, { projectRoot: "/work/other" }), chat("g", 5),
];

describe("recentChats", () => {
  it("keeps this project's live main chats changed inside the period, newest first, at most three", () => {
    expect(recentChats({ sessions: SESSIONS, project: SHOP, projects: [DEFAULT, SHOP], period: "today", now: NOW }).map((each) => each.id))
      .toEqual(["a", "b", "g"]);
    expect(recentChats({ sessions: [chat("c", 30)], project: SHOP, projects: [DEFAULT, SHOP], period: "today", now: NOW })).toEqual([]);
    expect(recentChats({ sessions: [chat("c", 30)], project: SHOP, projects: [DEFAULT, SHOP], period: "week", now: NOW }).map((each) => each.id))
      .toEqual(["c"]);
  });

  it("lists every project's chats in the all-projects home", () => {
    expect(recentChats({ sessions: SESSIONS, project: undefined, projects: [DEFAULT, SHOP], period: "today", now: NOW }).map((each) => each.id))
      .toEqual(["f", "a", "b"]);
  });
});

describe("HomeRecentChats", () => {
  it("draws each chat as a flat chip with the base hairline that steps aside for the hover raise, and opens it", () => {
    const onOpenSession = vi.fn();
    // The time label reads the wall clock, like the sidebar's rows.
    render(<HomeRecentChats loaded chats={[chat("a", 0, { modifiedAt: new Date(Date.now() - 3_600_000).toISOString() })]} onOpenSession={onOpenSession} />);
    const chip = screen.getByTestId("home-recent-chat");
    expect(chip.textContent).toContain("chat a");
    expect(chip.textContent).toContain("1시간");
    const classes = chip.className.split(/\s+/);
    expect(classes).toEqual(expect.arrayContaining(["ave-press", "ave-press-ghost", "border", "border-border", "hover:border-transparent"]));
    // A ghost button is flat at rest: no depth marks, and no hover ground of its own to override the raise.
    expect(chip.getAttribute("data-depth")).toBeNull();
    expect(classes.some((name) => name.startsWith("hover:bg-"))).toBe(false);
    fireEvent.click(chip);
    expect(onOpenSession).toHaveBeenCalledWith("a");
  });

  it("says it is loading until the session list arrives, not that there are no chats", async () => {
    const view = render(<HomeRecentChats loaded={false} chats={[]} onOpenSession={vi.fn()} />);
    expect(view.getByTestId("home-recent-chats-waiting").getAttribute("aria-busy")).toBe("true");
    expect((await view.findByTestId("home-recent-chats-loading")).textContent).toBe("대화를 불러오는 중…");
    expect(view.queryByTestId("home-recent-chats-empty")).toBeNull();
  });

  it("says so when the period has no chats", () => {
    render(<HomeRecentChats loaded chats={[]} onOpenSession={vi.fn()} />);
    expect(screen.getByTestId("home-recent-chats-empty").textContent).toBe("이 기간에 대화가 없습니다.");
  });
});
