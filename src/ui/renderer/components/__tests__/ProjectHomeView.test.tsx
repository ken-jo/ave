// @vitest-environment jsdom
import "../../../../../test/renderer/setup.js";
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { ProjectHomeView, type ProjectHomeSurface } from "../ProjectHomeView.js";
import type { ProjectIdentity } from "../../../../shared/project-identity.js";

const DEFAULT: ProjectIdentity = { projectRoot: "/Users/example/.ave/workspace", projectName: "workspace", isDefault: true };
const SHOP: ProjectIdentity = { projectRoot: "/Users/example/shop", projectName: "shop" };
const BOOK: ProjectIdentity = { projectRoot: "/Users/example/book", projectName: "book" };
const SURFACES: ProjectHomeSurface[] = [
  { tabId: "terminal:0000000a-1", label: "Terminal 1", projectRoot: SHOP.projectRoot },
  { tabId: "browser:0000000a-2", label: "Web 2", projectRoot: BOOK.projectRoot },
];
const nameOf = (project: ProjectIdentity) => project.isDefault ? "Default project" : project.projectName;

describe("ProjectHomeView", () => {
  it("names the project and its path, lists only its open surfaces, and opens one on click", () => {
    const onOpenSurface = vi.fn();
    render(
      <ProjectHomeView project={SHOP} projects={[DEFAULT, SHOP, BOOK]} projectName={nameOf} surfaces={SURFACES}
        onOpenSurface={onOpenSurface} onOpenView={vi.fn()} />,
    );
    expect(screen.getByTestId("project-home-title").textContent).toBe("shop");
    expect(screen.getByTestId("project-home-path").textContent).toBe("/Users/example/shop");
    expect(screen.queryByTestId("project-home-surface-browser:0000000a-2")).toBeNull();
    fireEvent.click(screen.getByTestId("project-home-surface-terminal:0000000a-1"));
    expect(onOpenSurface).toHaveBeenCalledWith("terminal:0000000a-1");
  });

  it("says when nothing is open, and links to the work board and memory", () => {
    const onOpenView = vi.fn();
    render(
      <ProjectHomeView project={DEFAULT} projects={[DEFAULT, SHOP]} projectName={nameOf} surfaces={SURFACES}
        onOpenSurface={vi.fn()} onOpenView={onOpenView} />,
    );
    expect(screen.getByTestId("project-home-title").textContent).toBe("Default project");
    expect(screen.getByTestId("project-home-surfaces").textContent).toContain("열린 터미널이나 페이지가 없습니다");
    fireEvent.click(screen.getByTestId("project-home-open-work-board"));
    fireEvent.click(screen.getByTestId("project-home-open-memory"));
    expect(onOpenView.mock.calls).toEqual([["work-board"], ["memory"]]);
  });

  it("says no project has anything open in the all-projects view, rather than 'this project'", () => {
    render(
      <ProjectHomeView project={undefined} projects={[DEFAULT, SHOP]} projectName={nameOf} surfaces={[]}
        onOpenSurface={vi.fn()} onOpenView={vi.fn()} />,
    );
    expect(screen.getByTestId("project-home-surfaces").textContent).toContain("어느 프로젝트에도 열린 터미널이나 페이지가 없습니다");
  });

  it("groups every project's open surfaces under its name in the all-projects view", () => {
    render(
      <ProjectHomeView project={undefined} projects={[DEFAULT, SHOP, BOOK]} projectName={nameOf} surfaces={SURFACES}
        onOpenSurface={vi.fn()} onOpenView={vi.fn()} />,
    );
    const list = screen.getByTestId("project-home-surfaces").textContent ?? "";
    expect(list.indexOf("shop")).toBeLessThan(list.indexOf("Terminal 1"));
    expect(list.indexOf("book")).toBeLessThan(list.indexOf("Web 2"));
    expect(list).not.toContain("Default project");
  });

  it("draws the title zone's actions only when they are handed in, as plain buttons that start a chat or a work item", () => {
    const onNewChat = vi.fn();
    const onNewWorkItem = vi.fn();
    const { rerender } = render(
      <ProjectHomeView project={SHOP} projects={[SHOP]} projectName={nameOf} surfaces={[]} onOpenSurface={vi.fn()} onOpenView={vi.fn()} />,
    );
    expect(screen.queryByTestId("project-home-actions")).toBeNull();
    rerender(
      <ProjectHomeView project={SHOP} projects={[SHOP]} projectName={nameOf} surfaces={[]} onOpenSurface={vi.fn()} onOpenView={vi.fn()}
        onNewChat={onNewChat} onNewWorkItem={onNewWorkItem} />,
    );
    expect(screen.getByTestId("project-home-new-chat").textContent).toBe("새 대화");
    expect(screen.getByTestId("project-home-new-work").textContent).toBe("작업 추가");
    fireEvent.click(screen.getByTestId("project-home-new-chat"));
    fireEvent.click(screen.getByTestId("project-home-new-work"));
    expect(onNewChat).toHaveBeenCalledTimes(1);
    expect(onNewWorkItem).toHaveBeenCalledTimes(1);
  });

  it("lays out option A: the start band beside the recent chats, then 확인 필요, 자리 비운 사이 and 앞으로 24시간, then the routines, then what is open", () => {
    render(
      <ProjectHomeView project={SHOP} projects={[SHOP]} projectName={nameOf} surfaces={[]} onOpenSurface={vi.fn()} onOpenView={vi.fn()}
        start={<p>start</p>} recentChats={<p>chats</p>} workApprovals={<p>stack</p>} away={<p>away</p>} nextDay={<p>next</p>} routines={<p>routines</p>} />,
    );
    const home = screen.getByTestId("project-home");
    // The header, then the rows in order; no period control any more (the recent chats are every project's newest).
    expect([...home.children].map((child) => child.getAttribute("data-testid"))).toEqual([
      "project-home-header", "project-home-row-start", "project-home-planes", "project-home-routines", "project-home-surfaces",
    ]);
    expect(screen.queryByTestId("project-home-period")).toBeNull();
    expect([...screen.getByTestId("project-home-row-start").children].map((child) => child.textContent)).toEqual(["start", "chats"]);
    expect([...screen.getByTestId("project-home-planes").children].map((child) => child.textContent)).toEqual(["stack", "away", "next"]);
    // The rows collapse to one column on a narrow pane: they size by the home's own width, not the window's.
    expect(home.className).toContain("@container/home");
    expect(screen.getByTestId("project-home-row-start").className).toContain("grid-cols-1");
    expect(screen.getByTestId("project-home-row-start").className).toContain("@3xl/home:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]");
    expect(screen.getByTestId("project-home-planes").className).toContain("@4xl/home:grid-cols-3");
    for (const id of ["project-home-start", "project-home-recent", "project-home-away", "project-home-next-day", "project-home-routines"]) {
      expect(screen.getByTestId(id).className).toContain("shadow-(--depth-plane)");
    }
  });

  it("draws a row only with something to put in it", () => {
    render(
      <ProjectHomeView project={SHOP} projects={[SHOP]} projectName={nameOf} surfaces={[]} onOpenSurface={vi.fn()} onOpenView={vi.fn()}
        routines={<p>routines</p>} />,
    );
    expect(screen.queryByTestId("project-home-row-start")).toBeNull();
    expect(screen.queryByTestId("project-home-planes")).toBeNull();
    expect(screen.getByTestId("project-home-routines").textContent).toBe("routines");
  });

  it("puts its parts on plates: the plane's shadow, no border", () => {
    render(
      <ProjectHomeView project={SHOP} projects={[SHOP]} projectName={nameOf} surfaces={[]} onOpenSurface={vi.fn()} onOpenView={vi.fn()}
        workApprovals={<p>stack</p>} />,
    );
    for (const id of ["project-home-surfaces", "project-home-work-approvals"]) {
      const plate = screen.getByTestId(id);
      expect(plate.className).toContain("shadow-(--depth-plane)");
      expect(plate.className).not.toMatch(/(?:^|\s)border(?:\s|$)/);
    }
  });

  it("draws the work-approvals mount point only when the stack is handed to it", () => {
    const { rerender } = render(
      <ProjectHomeView project={SHOP} projects={[SHOP]} projectName={nameOf} surfaces={[]} onOpenSurface={vi.fn()} onOpenView={vi.fn()} />,
    );
    expect(screen.queryByTestId("project-home-work-approvals")).toBeNull();
    rerender(
      <ProjectHomeView project={SHOP} projects={[SHOP]} projectName={nameOf} surfaces={[]} onOpenSurface={vi.fn()} onOpenView={vi.fn()}
        workApprovals={<p>stack</p>} />,
    );
    expect(screen.getByTestId("project-home-work-approvals").textContent).toBe("stack");
  });
});
