import { describe, expect, it, vi } from "vitest";
import { assignPaneSideTabs, parseMainLayout, savedPanelTabs, type MainLayoutSnapshot } from "../main-layout.js";

const LIMITS = { maxPanes: 4, primaryPaneId: "main" };
const ROOT = "/Users/example/.ave/workspace";

function layout(): MainLayoutSnapshot {
  return {
    version: 3,
    tree: {
      kind: "split",
      axis: "row",
      children: [{ kind: "leaf", chatGroupId: "main" }, { kind: "leaf", chatGroupId: "group-3" }],
      sizes: [0.5, 0.5],
    },
    focusedId: "group-3",
    surfaces: { "group-3": { kind: "terminal", tabId: "terminal:0000000a-4", ordinal: 2, cwd: "/work/repo", url: null, projectRoot: ROOT } },
    panelOpenIds: ["main"],
    thumbnailOpenIds: ["group-3"],
    panels: {},
    sideTabs: { main: [{ kind: "browser", tabId: "browser:0000000a-5", ordinal: 1, cwd: null, url: "https://example.com/a" }] },
    openSurfaces: [{ kind: "terminal", tabId: "terminal:0000000a-4", ordinal: 2, cwd: "/work/repo", url: null, projectRoot: ROOT }],
  };
}

function refused(mutate: (raw: Record<string, any>) => void): string {
  const raw = structuredClone(layout()) as unknown as Record<string, any>;
  mutate(raw);
  const parsed = parseMainLayout(raw, LIMITS);
  if (parsed.ok) throw new Error("expected a refusal");
  return parsed.reason;
}

describe("parseMainLayout", () => {
  it("round-trips creator and pane-chat facts without storing live control", () => {
    const saved = layout();
    saved.sideTabs.main![0]!.binding = { owner: { sessionId: "c0000000-0000-4000-8000-000000000001", directParentSessionId: "c0000000-0000-4000-8000-000000000002" }, paneSessionId: "pane-chat" };
    saved.surfaces["group-3"]!.binding = { paneSessionId: "terminal-chat" };
    expect(parseMainLayout(saved)).toEqual({ ok: true, layout: saved });
    expect(refused((raw) => { raw.sideTabs.main[0].binding = { owner: { sessionId: "x", directParentSessionId: "x" } }; })).toMatch(/binding.owner is invalid/);
    expect(refused((raw) => { raw.sideTabs.main[0].binding = { lease: {} }; })).toMatch(/binding is invalid/);
    expect(refused((raw) => { raw.surfaces["group-3"].binding = { owner: { sessionId: "x" } }; })).toMatch(/binding.owner is invalid/);
  });
  it("accepts a well-formed layout as it is", () => {
    expect(parseMainLayout(layout())).toEqual({ ok: true, layout: layout() });
  });

  it("restores layouts saved before session thumbnails with the column closed", () => {
    const raw = structuredClone(layout()) as unknown as Record<string, unknown>;
    delete raw.thumbnailOpenIds;
    expect(parseMainLayout(raw)).toEqual({ ok: true, layout: { ...layout(), thumbnailOpenIds: [] } });
  });

  it("deduplicates the panes with open session thumbnails", () => {
    expect(parseMainLayout({ ...layout(), thumbnailOpenIds: ["group-3", "group-3"] }))
      .toEqual({ ok: true, layout: layout() });
  });

  it("refuses a layout whole, naming the rule it broke", () => {
    expect(parseMainLayout("nope")).toEqual({ ok: false, reason: "the layout is not an object" });
    expect(refused((raw) => { raw.version = 1; })).toBe("version 1 is not 3 or 2");
    expect(refused((raw) => { raw.tree.sizes = [0.7, 0.7]; })).toMatch(/sizes sum to 1\.4/);
    expect(refused((raw) => { raw.tree.sizes = [1]; })).toMatch(/one size per child/);
    expect(refused((raw) => { raw.tree.axis = "diagonal"; })).toMatch(/axis "diagonal"/);
    expect(refused((raw) => { raw.tree.children[1].chatGroupId = "main"; })).toMatch(/pane main appears twice/);
    expect(refused((raw) => { raw.tree.children[1].chatGroupId = "../x"; })).toMatch(/is not a pane id/);
    expect(refused((raw) => { raw.tree.children[0].chatGroupId = "group-2"; })).toMatch(/no main pane/);
    expect(refused((raw) => { raw.focusedId = "group-9"; })).toMatch(/focusedId names pane "group-9"/);
    expect(refused((raw) => { raw.surfaces["group-3"].tabId = "browser:0000000a-4"; })).toMatch(/not a terminal tab id/);
    expect(refused((raw) => { raw.surfaces["group-3"].cwd = "relative/dir"; })).toMatch(/cwd must be null or a terminal's absolute path/);
    expect(refused((raw) => { raw.sideTabs.main[0].url = "file:///etc/passwd"; })).toMatch(/url must be http or https/);
    expect(refused((raw) => { raw.sideTabs.main[0].tabId = "terminal:0000000a-4"; raw.sideTabs.main[0].kind = "terminal"; raw.sideTabs.main[0].url = null; })).toMatch(/terminal:0000000a-4 is used twice/);
    expect(refused((raw) => { raw.panelOpenIds = ["group-7"]; })).toMatch(/panelOpenIds names pane "group-7"/);
    expect(refused((raw) => { raw.thumbnailOpenIds = ["group-7"]; })).toMatch(/thumbnailOpenIds names pane "group-7"/);
    expect(refused((raw) => { raw.thumbnailOpenIds = null; })).toBe("thumbnailOpenIds is not a list of pane ids");
    expect(refused((raw) => { raw.thumbnailOpenIds = [7]; })).toBe("thumbnailOpenIds is not a list of pane ids");
    expect(refused((raw) => { raw.surfaces = { "group-8": raw.surfaces["group-3"] }; })).toMatch(/surfaces names pane "group-8"/);
  });

  it("keeps first-class tabs no pane shows, and refuses the layout over any entry that breaks a rule, naming it", () => {
    const hidden = { kind: "browser", tabId: "browser:0000000a-6", ordinal: 2, cwd: null, url: "https://example.com/b", projectRoot: ROOT } as const;
    const windows = { kind: "terminal", tabId: "terminal:0000000a-7", ordinal: 3, cwd: "C:\\work\\repo", url: null, projectRoot: "C:\\work" } as const;
    const shown = layout().surfaces["group-3"]!;
    const saved = { ...layout(), openSurfaces: [shown, hidden, windows] };
    expect(parseMainLayout(saved, LIMITS)).toEqual({ ok: true, layout: saved });
    const listing = (...entries: unknown[]) => (raw: Record<string, any>) => { raw.openSurfaces = entries; };
    expect(refused(listing(hidden, { ...hidden, ordinal: 9 }))).toBe("openSurfaces[1].tabId browser:0000000a-6 is listed twice");
    expect(refused(listing({ ...windows, cwd: "relative\\dir" }))).toBe("openSurfaces[0].cwd must be null or a terminal's absolute path");
    expect(refused(listing({ ...shown, kind: "browser", tabId: "browser:0000000a-4" }))).toBe("openSurfaces[0].cwd must be null or a terminal's absolute path");
    expect(refused(listing({ ...shown, kind: "browser" }))).toBe("openSurfaces[0].tabId \"terminal:0000000a-4\" is not a browser tab id");
    expect(refused(listing({ ...layout().sideTabs.main![0], projectRoot: ROOT }))).toBe("openSurfaces[0].tabId browser:0000000a-5 is also a side tab");
    expect(refused(listing("junk"))).toBe("openSurfaces[0] is not an object");
    expect(refused(listing({ ...hidden, tabId: "browser:0000000a-8", projectRoot: undefined }))).toBe("openSurfaces[0].projectRoot must be an absolute path");
    expect(refused(listing({ ...shown, projectRoot: "/elsewhere" }))).toBe("openSurfaces[0].projectRoot differs from the pane showing terminal:0000000a-4");
    expect(refused((each) => { each.openSurfaces = {}; })).toBe("openSurfaces is not a list");
    expect(refused((each) => { delete each.openSurfaces; })).toBe("openSurfaces is not a list");
  });

  it("keeps a surface's last-used time, and drops one that is not a time in milliseconds with a warning, keeping the surface", () => {
    const hidden = { kind: "browser", tabId: "browser:0000000a-6", ordinal: 2, cwd: null, url: "https://example.com/b", projectRoot: ROOT, usedAt: 1_762_300_000_000 } as const;
    const saved = { ...layout(), openSurfaces: [hidden] };
    expect(parseMainLayout(saved, LIMITS)).toEqual({ ok: true, layout: saved });
    const { usedAt: _dropped, ...untimed } = hidden;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      for (const bad of [-1, 1.5, Number.NaN, "1762300000000", null]) {
        warn.mockClear();
        expect(parseMainLayout({ ...layout(), openSurfaces: [{ ...hidden, usedAt: bad }] }, LIMITS)).toEqual({ ok: true, layout: { ...layout(), openSurfaces: [untimed] } });
        expect(warn).toHaveBeenCalledWith(expect.stringContaining("dropped openSurfaces[0].usedAt"));
      }
    } finally {
      warn.mockRestore();
    }
  });

  it("accepts a Windows drive path as a terminal's directory", () => {
    const saved = layout();
    saved.surfaces["group-3"] = { ...saved.surfaces["group-3"]!, kind: "terminal", cwd: "D:/work/repo", url: null };
    expect(parseMainLayout(saved, LIMITS)).toEqual({ ok: true, layout: saved });
    expect(refused((raw) => { raw.surfaces["group-3"].cwd = "C:relative"; })).toMatch(/cwd must be null or a terminal's absolute path/);
  });

  it("round-trips all four main surface kinds, each stamped with its project", () => {
    const plugin = { kind: "plugin", tabId: "plugin:0000000a-8", ordinal: 1, projectRoot: ROOT, pluginId: "meeting-notes", viewId: "board", title: "회의록" } as const;
    const folder = { kind: "folder", tabId: "folder:0000000a-9", ordinal: 1, projectRoot: "D:\\work", path: "D:\\work\\src", selection: "D:\\work\\src\\a.ts" } as const;
    const page = { kind: "browser", tabId: "browser:0000000a-6", ordinal: 2, cwd: null, url: "https://example.com/b", projectRoot: ROOT } as const;
    const saved: MainLayoutSnapshot = { ...layout(), surfaces: { ...layout().surfaces, main: plugin }, openSurfaces: [...layout().openSurfaces, plugin, folder, page] };
    expect(parseMainLayout(saved, LIMITS)).toEqual({ ok: true, layout: saved });
    expect(parseMainLayout({ ...saved, openSurfaces: [...saved.openSurfaces, { ...folder, tabId: "folder:0000000a-10", selection: null }] }, LIMITS).ok).toBe(true);
    expect(refused((raw) => { raw.surfaces.main = { ...plugin, viewId: "a:b" }; })).toMatch(/surfaces.main.viewId/);
    expect(refused((raw) => { raw.surfaces.main = { ...plugin, title: "" }; })).toMatch(/surfaces.main.title/);
    expect(refused((raw) => { raw.surfaces.main = { ...folder, path: "src" }; })).toMatch(/surfaces.main.path/);
    expect(refused((raw) => { raw.surfaces.main = { ...folder, selection: 3 }; })).toMatch(/surfaces.main.selection/);
    expect(refused((raw) => { raw.surfaces.main = { ...plugin, tabId: "folder:0000000a-8" }; })).toMatch(/not a plugin tab id/);
  });

  it("requires a project on every main surface and keeps it off side tabs", () => {
    expect(refused((raw) => { delete raw.surfaces["group-3"].projectRoot; })).toMatch(/surfaces.group-3.projectRoot must be an absolute path/);
    expect(refused((raw) => { raw.surfaces["group-3"].projectRoot = "workspace"; })).toMatch(/surfaces.group-3.projectRoot must be an absolute path/);
    expect(refused((raw) => { raw.sideTabs.main[0].projectRoot = ROOT; })).toMatch(/sideTabs.main\[0\].projectRoot/);
    expect(refused((raw) => { raw.sideTabs.main[0] = { kind: "folder", tabId: "folder:0000000a-5", ordinal: 1, path: ROOT, selection: null }; })).toMatch(/sideTabs.main\[0\].kind "folder" is not terminal or browser/);
    const saved = layout();
    saved.surfaces["group-3"]!.projectRoot = "C:\\Users\\example\\.ave\\workspace";
    saved.openSurfaces[0]!.projectRoot = "C:\\Users\\example\\.ave\\workspace";
    expect(parseMainLayout(saved, LIMITS)).toEqual({ ok: true, layout: saved });
  });

  it("checks only the shape without the window's limits", () => {
    const raw = structuredClone(layout()) as unknown as Record<string, any>;
    raw.tree.children[0].chatGroupId = "group-2";
    raw.panelOpenIds = [];
    raw.sideTabs = {};
    expect(parseMainLayout(raw).ok).toBe(true);
    expect(parseMainLayout(raw, LIMITS)).toEqual({ ok: false, reason: "the tree has no main pane" });
  });

  it("keeps each conversation's work panel under its session id, and refuses a bad key or a tab kept twice", () => {
    const panelTerminal = { kind: "terminal", tabId: "terminal:0000000a-11", ordinal: 4, cwd: "/work/b", url: null } as const;
    const saved: MainLayoutSnapshot = { ...layout(), panels: { "session-b": [panelTerminal] } };
    expect(parseMainLayout(saved, LIMITS)).toEqual({ ok: true, layout: saved });
    expect(savedPanelTabs(saved).map((tab) => tab.tabId)).toEqual(["terminal:0000000a-11", "browser:0000000a-5"]);
    expect(refused((raw) => { raw.panels = []; })).toBe("panels is not an object");
    expect(refused((raw) => { delete raw.panels; })).toBe("panels is not an object");
    expect(refused((raw) => { raw.panels = { "": [] }; })).toBe('panels key "" is not a session id');
    expect(refused((raw) => { raw.panels = { "a\nb": [] }; })).toMatch(/panels key .* is not a session id/);
    expect(refused((raw) => { raw.panels = { "session-b": [{ ...panelTerminal, tabId: "terminal:0000000a-4" }] }; })).toMatch(/terminal:0000000a-4 is used twice/);
    expect(refused((raw) => { raw.panels = { "session-b": [{ ...panelTerminal, projectRoot: ROOT }] }; })).toMatch(/panels.session-b\[0\].projectRoot/);
  });

  it("reads a version 2 layout as version 3: its pane side tabs wait for their pane's conversation", () => {
    // A layout as version 2 wrote it (the shape this file's fixture had on main before version 3).
    const v2 = {
      version: 2,
      tree: { kind: "split", axis: "row", children: [{ kind: "leaf", chatGroupId: "main" }, { kind: "leaf", chatGroupId: "group-3" }], sizes: [0.5, 0.5] },
      focusedId: "group-3",
      surfaces: { "group-3": { kind: "terminal", tabId: "terminal:0000000a-4", ordinal: 2, cwd: "/work/repo", url: null, projectRoot: ROOT } },
      panelOpenIds: ["main"],
      thumbnailOpenIds: ["group-3"],
      sideTabs: {
        main: [{ kind: "browser", tabId: "browser:0000000a-5", ordinal: 1, cwd: null, url: "https://example.com/a" }],
        "group-3": [{ kind: "terminal", tabId: "terminal:0000000a-6", ordinal: 3, cwd: "/work/repo", url: null }],
      },
      openSurfaces: [{ kind: "terminal", tabId: "terminal:0000000a-4", ordinal: 2, cwd: "/work/repo", url: null, projectRoot: ROOT }],
    };
    const parsed = parseMainLayout(v2, LIMITS);
    if (!parsed.ok) throw new Error(parsed.reason);
    expect(parsed.layout).toEqual({ ...v2, version: 3, panels: {} });
    expect(parseMainLayout({ ...v2, panels: {} }, LIMITS)).toEqual({ ok: false, reason: "a version 2 layout has no panels" });
    // The migration: the main pane shows conversation A, group-3 has not shown one yet.
    const { panels, unresolved } = assignPaneSideTabs(parsed.layout.sideTabs, (paneId) => paneId === "main" ? "session-a" : undefined);
    expect(panels).toEqual({ "session-a": v2.sideTabs.main });
    expect(unresolved).toEqual({ "group-3": v2.sideTabs["group-3"] });
    // Once group-3 shows conversation A too, its tabs follow A's own panel; nothing is dropped.
    expect(assignPaneSideTabs(unresolved, () => "session-a", panels).panels).toEqual({ "session-a": [...v2.sideTabs.main, ...v2.sideTabs["group-3"]] });
    // An empty session id is not a conversation.
    expect(assignPaneSideTabs(unresolved, () => "").unresolved).toEqual(unresolved);
  });

  it("refuses more panes than the canvas holds", () => {
    const leaves = ["main", "group-2", "group-3", "group-4", "group-5"].map((chatGroupId) => ({ kind: "leaf", chatGroupId }));
    expect(refused((raw) => {
      raw.tree = { kind: "split", axis: "row", children: leaves, sizes: [0.2, 0.2, 0.2, 0.2, 0.2] };
      raw.focusedId = "main";
      raw.surfaces = {};
      raw.sideTabs = {};
    })).toMatch(/5 panes, more than 4/);
  });
});
