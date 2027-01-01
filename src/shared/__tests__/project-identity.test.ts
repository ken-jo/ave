import { afterEach, describe, expect, it, vi } from "vitest";
import { setProcessPlatform } from "../../__tests__/support/process-platform.js";
import {
  findWorkspaceProject,
  projectRootEquals,
  workspaceRootsToProjects,
  type ProjectIdentity,
} from "../project-identity.js";

describe("workspaceRootsToProjects", () => {
  it("deduplicates the same canonical root", () => {
    const projects = workspaceRootsToProjects(
      "C:\\work\\default",
      [
        { path: "C:\\work\\client\\app", isDefault: false },
        { path: "c:/work/client/app/", isDefault: false },
      ],
      "default",
    );

    expect(projects).toHaveLength(2);
    expect(projects[1]?.projectRoot).toBe("C:\\work\\client\\app");
  });

  it("keeps distinct same-basename roots and adds the shortest unique parent suffix", () => {
    const projects = workspaceRootsToProjects(
      "/work/default",
      [
        { path: "/work/client/app", isDefault: false },
        { path: "/work/server/app", isDefault: false },
      ],
      "default",
    );

    expect(projects.filter((project) => !project.isDefault).map((project) => project.projectName)).toEqual([
      "app \u2014 client",
      "app \u2014 server",
    ]);
  });

  it("only expands the labels whose immediate parent still collides", () => {
    const projects = workspaceRootsToProjects(
      "/work/default",
      [
        { path: "/work/one/shared/app", isDefault: false },
        { path: "/work/two/shared/app", isDefault: false },
        { path: "/work/three/solo/app", isDefault: false },
      ],
      "default",
    );

    expect(projects.filter((project) => !project.isDefault).map((project) => project.projectName)).toEqual([
      "app \u2014 one/shared",
      "app \u2014 two/shared",
      "app \u2014 solo",
    ]);
  });

  it("excludes the default project from display-name collision grouping", () => {
    const projects = workspaceRootsToProjects(
      "/workspace/app",
      [{ path: "/client/app", isDefault: false }],
      "default",
    );

    expect(projects.map((project) => project.projectName)).toEqual(["app", "app"]);
  });
});

describe("workspace project reconciliation", () => {
  const defaultProject: ProjectIdentity = {
    projectRoot: "/workspace/default",
    projectName: "default",
    isDefault: true,
  };
  const authorizedProject: ProjectIdentity = {
    projectRoot: "/workspace/client/app",
    projectName: "app \u2014 client",
  };
  const projects = [defaultProject, authorizedProject];

  it("returns the current authorized entry instead of stale display data", () => {
    const staleSelection = {
      projectRoot: "/workspace/client/app/",
      projectName: "old label",
    };

    expect(findWorkspaceProject(projects, staleSelection)).toBe(authorizedProject);
  });
});

describe("projectRootEquals", () => {
  const cases: Array<[left: string, right: string, windows: boolean, elsewhere: boolean]> = [
    ["/work/app", "/work/app/", true, true],
    ["/", "//", true, true],
    ["/work/App", "/work/app", false, false],
    ["C:\\Work\\App", "c:/work/app/", true, false],
    ["\\\\server\\Share\\app", "//SERVER/share/app", true, false],
    ["/work/one\\Two", "/work/one/two", true, false],
    ["//Host/share", "//host/share", true, false],
    ["", "", false, false],
  ];
  const system = process.platform;
  afterEach(() => {
    vi.unstubAllGlobals();
    setProcessPlatform(system);
  });

  it.each(cases)("%j and %j: on Windows %s, elsewhere %s", (left, right, windows, elsewhere) => {
    for (const [platform, same] of [["win32", windows], ["darwin", elsewhere], ["linux", elsewhere]] as const) {
      setProcessPlatform(platform);
      expect(projectRootEquals(left, right), platform).toBe(same);
    }
  });

  it("follows the computer a window opened, not the one that draws it", () => {
    setProcessPlatform("win32");
    vi.stubGlobal("avePlatform", { platform: "linux" });
    expect(projectRootEquals("/work/one\\Two", "/work/one/two")).toBe(false);
    setProcessPlatform("linux");
    vi.stubGlobal("avePlatform", { platform: "win32" });
    expect(projectRootEquals("C:\\Work", "c:/work")).toBe(true);
  });

  it("reads the system from the browser where there is neither bridge nor process", () => {
    vi.stubGlobal("process", undefined);
    vi.stubGlobal("navigator", { userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)" });
    expect(projectRootEquals("C:\\Work", "c:/work")).toBe(true);
    vi.stubGlobal("navigator", { userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)" });
    expect(projectRootEquals("/work/one\\Two", "/work/one/two")).toBe(false);
  });
});
