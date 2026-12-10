// @vitest-environment jsdom
import "../../../../../test/renderer/setup.js";
import { describe, expect, it, vi } from "vitest";
import { useState } from "react";
import { fireEvent, render, waitFor } from "@testing-library/react";
import { registerProjectListRefresh } from "../../utils/project-list-signal.js";
import { ComposerProjectSelector } from "../ComposerProjectSelector.js";
import type { ProjectIdentity } from "../../../../shared/project-identity.js";

// PROJECTS[0] is the default project. The project-first shell (owner pick, 2026-11-03) shows it as 기본 프로젝트 in the
// sidebar, so the composer chip and its menu show it the same way.
const PROJECTS: ProjectIdentity[] = [
  { projectRoot: "C:\\Users\\example\\.ave\\workspace", projectName: "default", isDefault: true },
  { projectRoot: "C:\\work\\alpha", projectName: "alpha" },
];

/** Controlled wrapper so the test drives `open` the same way ChatComposerDock does. */
function Harness(props: Partial<Parameters<typeof ComposerProjectSelector>[0]> = {}) {
  const [open, setOpen] = useState(false);
  return (
    <ComposerProjectSelector
      activeProject={PROJECTS[0]}
      projects={PROJECTS}
      onSelectProject={vi.fn()}
      open={open}
      onOpenChange={setOpen}
      {...props}
    />
  );
}

function installWorkspaceMock(pickRoot = vi.fn(async () => ({ ok: true, roots: [], canceled: true }))) {
  const previous = (window as unknown as { ave?: unknown }).ave;
  (window as unknown as { ave?: unknown }).ave = {
    ...(previous && typeof previous === "object" ? previous : {}),
    workspace: { pickRoot },
  };
  return () => {
    (window as unknown as { ave?: unknown }).ave = previous;
  };
}

/** Radix DropdownMenu opens on pointerdown, so fire that before the click (mirrors ChatSidePanel.test.tsx's
 * openLauncherMenu helper). */
function openMenu(trigger: HTMLElement) {
  fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
  fireEvent.click(trigger);
}

describe("ComposerProjectSelector", () => {
  it("names the default project the way the sidebar does when a new chat starts in it", () => {
    const restore = installWorkspaceMock();
    try {
      const { getByTestId } = render(<Harness activeProject={PROJECTS[0]} />);
      const trigger = getByTestId("composer-project-selector-trigger");
      expect(trigger.textContent).toContain("기본 프로젝트");
      expect(trigger.textContent).not.toContain("프로젝트 선택");
      expect(trigger.getAttribute("data-selected")).toBe("true");
    } finally {
      restore();
    }
  });

  it("uses the shell's project name, including a user label", () => {
    const restore = installWorkspaceMock();
    try {
      const { getByTestId } = render(<Harness activeProject={PROJECTS[1]} projectName={(project) => `label:${project.projectName}`} />);
      expect(getByTestId("composer-project-selector-trigger").textContent).toContain("label:alpha");
    } finally {
      restore();
    }
  });

  it("shows a muted 'Select project' placeholder when no project is active at all (undefined)", () => {
    const restore = installWorkspaceMock();
    try {
      const { getByTestId } = render(<Harness activeProject={undefined} />);
      const trigger = getByTestId("composer-project-selector-trigger");
      // Test runtime defaults to the ko locale (see other tests' Korean strings in this codebase's suites) — "프로젝트 선택" is
      // composerProjectSelector.selectProjectPlaceholder's ko value.
      expect(trigger.textContent).toContain("프로젝트 선택");
      expect(trigger.getAttribute("data-selected")).toBe("false");
    } finally {
      restore();
    }
  });

  it("shows the real project name once an explicit (non-default) project is active", () => {
    const restore = installWorkspaceMock();
    try {
      const { getByTestId } = render(<Harness activeProject={PROJECTS[1]} />);
      const trigger = getByTestId("composer-project-selector-trigger");
      expect(trigger.textContent).toContain("alpha");
      expect(trigger.textContent).not.toContain("Select project");
      expect(trigger.getAttribute("data-selected")).toBe("true");
    } finally {
      restore();
    }
  });

  it("opens an upward (side=top) menu listing every project the sidebar lists, the default one included", async () => {
    const restore = installWorkspaceMock();
    try {
      const { getByTestId, getAllByTestId } = render(<Harness />);
      openMenu(getByTestId("composer-project-selector-trigger"));
      await waitFor(() => {
        const menu = getByTestId("composer-project-selector-menu");
        expect(menu).toBeTruthy();
        expect(menu.getAttribute("data-side")).toBe("top");
      });
      const items = getAllByTestId("composer-project-selector-item");
      expect(items.map((item) => item.textContent)).toEqual(["기본 프로젝트", "alpha"]);
    } finally {
      restore();
    }
  });

  it("selecting a project calls onSelectProject with that project's identity and closes the menu", async () => {
    const restore = installWorkspaceMock();
    try {
      const onSelectProject = vi.fn();
      const { getByTestId, queryByTestId, getAllByTestId } = render(
        <Harness onSelectProject={onSelectProject} />,
      );
      openMenu(getByTestId("composer-project-selector-trigger"));
      await waitFor(() => expect(getByTestId("composer-project-selector-menu")).toBeTruthy());

      const items = getAllByTestId("composer-project-selector-item");
      fireEvent.click(items[1]!);

      expect(onSelectProject).toHaveBeenCalledWith({ projectRoot: "C:\\work\\alpha", projectName: "alpha" });
      await waitFor(() => {
        expect(queryByTestId("composer-project-selector-menu")?.getAttribute("data-state")).not.toBe("open");
      });
    } finally {
      restore();
    }
  });

  it("'add new project' invokes workspace.pickRoot and switches to the newly added root", async () => {
    const pickRoot = vi.fn(async () => ({
      ok: true,
      added: "C:\\work\\beta",
      roots: [
        { path: "C:\\Users\\example\\.ave\\workspace", isDefault: true },
        { path: "C:\\work\\alpha", isDefault: false },
        { path: "C:\\work\\beta", isDefault: false },
      ],
    }));
    const restore = installWorkspaceMock(pickRoot);
    try {
      const onSelectProject = vi.fn();
      const onRefreshProjects = vi.fn();
      const unregister = registerProjectListRefresh(onRefreshProjects);
      const { getByTestId } = render(<Harness onSelectProject={onSelectProject} />);
      openMenu(getByTestId("composer-project-selector-trigger"));
      await waitFor(() => expect(getByTestId("composer-project-selector-menu")).toBeTruthy());
      fireEvent.click(getByTestId("composer-project-selector-add"));

      await waitFor(() => expect(pickRoot).toHaveBeenCalled());
      await waitFor(() => expect(onRefreshProjects).toHaveBeenCalled());
      unregister();
      await waitFor(() =>
        expect(onSelectProject).toHaveBeenCalledWith({ projectRoot: "C:\\work\\beta", projectName: "beta" }),
      );
    } finally {
      restore();
    }
  });

  it("surfaces the adjacency-warning acknowledgement flow before adding", async () => {
    const pickRoot = vi.fn(async (opts?: { ackToken?: string }) => {
      if (opts?.ackToken) {
        return { ok: true, added: "C:\\sensitive-adjacent", roots: [{ path: "C:\\sensitive-adjacent", isDefault: false }] };
      }
      return {
        ok: true,
        requiresAcknowledgement: true,
        pendingPath: "C:\\sensitive-adjacent",
        ackToken: "tok-1",
        warnings: ["adjacent to a sensitive directory"],
      };
    });
    const restore = installWorkspaceMock(pickRoot);
    try {
      const onSelectProject = vi.fn();
      const { getByTestId } = render(<Harness onSelectProject={onSelectProject} />);
      openMenu(getByTestId("composer-project-selector-trigger"));
      await waitFor(() => expect(getByTestId("composer-project-selector-menu")).toBeTruthy());
      fireEvent.click(getByTestId("composer-project-selector-add"));

      await waitFor(() => expect(getByTestId("composer-project-selector-root-warning")).toBeTruthy());
      fireEvent.click(getByTestId("composer-project-selector-root-warning-confirm"));

      await waitFor(() => expect(pickRoot).toHaveBeenCalledWith({ ackToken: "tok-1" }));
      await waitFor(() =>
        expect(onSelectProject).toHaveBeenCalledWith({ projectRoot: "C:\\sensitive-adjacent", projectName: "sensitive-adjacent" }),
      );
    } finally {
      restore();
    }
  });
});
