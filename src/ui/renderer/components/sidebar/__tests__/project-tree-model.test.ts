import { describe, expect, it } from "vitest";
import type { SessionSummary } from "../../../hooks/use-sessions.js";
import type { SidebarSurface } from "../../../hooks/use-sidebar-items.js";
import { bucketEntries, expandedParentIds, groupProjectRows, indexTreeSessions, nestSessionEntries, rememberSessionBranch, SESSION_BRANCH_MEMORY, sessionBranchExpanded, sessionHasRowsBelow, TREE_RECENT_LIMIT, treeEntries, type SessionBranches, type TreeEntry } from "../project-tree-model.js";

const NOW = Date.parse("2026-11-05T12:00:00Z");
const DAY = 86_400_000;
const session = (id: string, daysAgo: number): SessionSummary =>
  ({ id, title: id, modifiedAt: new Date(NOW - daysAgo * DAY).toISOString() }) as SessionSummary;
const surface = (tabId: string): SidebarSurface =>
  ({ tabId, kind: "terminal", ordinal: 1, url: null, boundSessionIds: [], faviconDataUrl: null }) as SidebarSurface;

describe("project tree model", () => {
  it("groups rows in input order, matching Windows aliases and preserving unlisted roots under the default", () => {
    const home = { projectName: "Home", projectRoot: "/home", isDefault: true };
    const drive = { projectName: "Drive", projectRoot: "D:\\Work" };
    const posix = { projectName: "Other", projectRoot: "/Other" };
    const rows = ["d:/work/", "/other", undefined, "/Other", "D:/WORK", "/home", "/deleted"];
    const group = groupProjectRows([home, drive, posix], rows, (root) => root);
    expect(group(home)).toEqual(["/other", undefined, "/home", "/deleted"]);
    expect(group(drive)).toEqual(["d:/work/", "D:/WORK"]);
    expect(group(posix)).toEqual(["/Other"]);
    const alias = { ...home, isDefault: false };
    const overlapping = groupProjectRows([home, drive, posix, alias], rows, (root) => root);
    expect(overlapping(home)).toEqual(group(home));
    expect(overlapping(alias)).toEqual(["/home"]);
  });

  it("resolves a selected project ahead of its open-project snapshot without losing default orphans", () => {
    const home = { projectRoot: "/home", projectName: "Home", isDefault: true };
    const drive = { projectRoot: "D:/work", projectName: "Work" };
    const rows = [{ ...session("drive", 0), projectRoot: "D:\\WORK\\" }, session("orphan", 1)];
    const first = indexTreeSessions([home], rows);
    expect(first.sessionsOf(drive)).toEqual([rows[0]]);
    expect(first.sessionsOf(home)).toEqual(rows);
    const next = indexTreeSessions([home, drive], rows);
    expect(next.sessionsOf(home)).toEqual([rows[1]]);
    expect(next.sessionsOf(drive)).toEqual([rows[0]]);
    expect(next.roots.has("orphan")).toBe(true);
  });

  it("interleaves conversations and surfaces by recency, pinned conversations first", () => {
    const at: Record<string, number> = { "terminal:0000000a-1": NOW - 2 * DAY, "browser:0000000a-2": NOW - 9 * DAY };
    const entries = treeEntries({
      sessions: [session("old", 20), session("new", 1), session("pinned", 30), session("mid", 3)],
      surfaces: [surface("terminal:0000000a-1"), surface("browser:0000000a-2")],
      isPinned: (id) => id === "pinned",
      surfaceAt: (tabId) => at[tabId]!,
    });
    expect(entries.map((entry) => entry.key)).toEqual([
      "session:pinned", "session:new", "surface:terminal:0000000a-1", "session:mid", "surface:browser:0000000a-2", "session:old",
    ]);
  });

  it("files every unpinned row, whatever its age, under one 최근 대화 header, with pinned rows under their own header first", () => {
    const isPinned = (id: string) => id === "p";
    const entries = treeEntries({ sessions: [session("p", 40), session("a", 1), session("b", 10), session("c", 11), session("d", 50)], surfaces: [], isPinned, surfaceAt: () => NOW });
    expect(bucketEntries(entries, isPinned).map(({ bucket, entries: rows }) => [bucket, rows.map((row) => row.key)])).toEqual([
      ["pinned", ["session:p"]],
      ["recent", ["session:a", "session:b", "session:c", "session:d"]],
    ]);
  });

  it("shows five recent rows before the more row", () => {
    expect(TREE_RECENT_LIMIT).toBe(5);
  });

  it("refuses a conversation whose time cannot be read", () => {
    expect(() => treeEntries({ sessions: [{ id: "x", title: "x", modifiedAt: "soon" } as SessionSummary], surfaces: [], isPinned: () => false, surfaceAt: () => NOW }))
      .toThrow("session-time-invalid");
  });
});

describe("sub-agent conversation branches", () => {
  const entries = (rows: SessionSummary[]) => treeEntries({ sessions: rows, surfaces: [], isPinned: () => false, surfaceAt: () => NOW });
  const child = (id: string, originSessionId: string, projectRoot?: string): SessionSummary => ({ ...session(id, 0), family: "subagent", sessionKind: "subagent", originSessionId, projectRoot });

  it("keeps children with an older parent across recency buckets and pagination", () => {
    const nested = nestSessionEntries(entries([child("child", "parent"), session("other", 1), session("parent", 40)]));
    expect(nested.map((entry) => entry.key)).toEqual(["session:other", "session:parent"]);
    expect(nested[1]).toMatchObject({ children: [{ session: { id: "child" } }] });
  });

  it("keeps deleted-parent, cross-project and self-parent children at top level", () => {
    const nested = nestSessionEntries(entries([session("parent", 1), child("orphan", "deleted"), child("other-project", "parent", "/workspace/other"), child("self", "self")]));
    expect(nested).toHaveLength(4);
    expect(nested.every((entry) => entry.kind !== "session" || entry.children?.length === 0)).toBe(true);
  });

  it("keeps sibling order when several branches join an already visited ancestor", () => {
    const rows = [child("a", "mid"), child("b", "mid"), child("mid", "root"), child("c", "root"), session("root", 3)];
    const nested = nestSessionEntries(entries(rows));
    expect(nested).toMatchObject([{ key: "session:root", children: [
      { key: "session:mid", children: [{ key: "session:a" }, { key: "session:b" }] },
      { key: "session:c", children: [] },
    ] }]);
  });

  it("keeps malformed cycles reachable", () => {
    const nested = nestSessionEntries(entries([child("one", "two"), child("two", "one")]));
    expect(nested).toHaveLength(1);
    expect(nested[0]).toMatchObject({ children: [{ children: [] }] });
  });

  it("retains ordinary descendants when breaking a malformed ancestor cycle", () => {
    const nested = nestSessionEntries(entries([child("leaf", "one"), child("one", "two"), child("two", "one")]));
    expect(nested).toHaveLength(1);
    expect(nested[0]).toMatchObject({ session: { id: "one" }, children: [{ session: { id: "leaf" } }, { session: { id: "two" } }] });
  });

  it("defaults to collapsed away from the parent and expands for selection, running descendants or user choice", () => {
    const [branch] = nestSessionEntries(entries([session("parent", 2), child("child", "parent"), child("grandchild", "child")]));
    if (branch?.kind !== "session") throw new Error("missing-parent");
    expect(sessionBranchExpanded(branch, "other", () => false)).toBe(false);
    expect(sessionBranchExpanded(branch, "parent", () => false)).toBe(true);
    expect(sessionBranchExpanded(branch, "other", () => false, true)).toBe(true);
    expect(sessionBranchExpanded(branch, "parent", () => false, false)).toBe(false);
    expect(sessionBranchExpanded(branch, "grandchild", () => false, false)).toBe(true);
    expect(sessionBranchExpanded(branch, "other", (id) => id === "grandchild", false)).toBe(true);
  });
});

// Owner decision 2026-12-11: pages and terminals a conversation created sit under it; ones the user opened stay at the root.
describe("surfaces under the conversation that created them", () => {
  const child = (id: string, originSessionId: string): SessionSummary => ({ ...session(id, 0), family: "subagent", sessionKind: "subagent", originSessionId });
  const paneChat = (id: string, paneTabId: string): SessionSummary => ({ ...session(id, 0), family: "side-chat", paneTabId });
  const created = (tabId: string, sessionId: string, directParentSessionId?: string, kind: "browser" | "terminal" = "browser"): SidebarSurface =>
    ({ ...surface(tabId), kind, creator: { sessionId, ...(directParentSessionId ? { directParentSessionId } : {}) } }) as SidebarSurface;
  const nest = (sessions: SessionSummary[], surfaces: SidebarSurface[]) => nestSessionEntries(treeEntries({ sessions, surfaces, isPinned: () => false, surfaceAt: () => NOW }), {
    paneSurfaceOf: (each) => each.family === "side-chat" ? each.paneTabId : undefined,
  });
  const keys = (entries: readonly TreeEntry[]): unknown[] => entries.map((entry) => entry.kind === "session" && entry.children?.length
    ? [entry.key, keys(entry.children)]
    : entry.key);

  it("puts an agent's pages and terminals under its conversation, and leaves the user's at the root", () => {
    const nested = nest([session("a", 1), session("b", 2)], [
      created("browser:1", "a"), created("terminal:2", "a", undefined, "terminal"), surface("browser:user"),
    ]);
    expect(keys(nested)).toEqual(["surface:browser:user", ["session:a", ["surface:browser:1", "surface:terminal:2"]], "session:b"]);
  });

  it("puts a sub-agent's page under the sub-agent, and under its parent when the sub-agent is not listed", () => {
    expect(keys(nest([session("b", 1), child("sub", "b")], [created("browser:3", "sub", "b")])))
      .toEqual([["session:b", [["session:sub", ["surface:browser:3"]]]]]);
    expect(keys(nest([session("b", 1)], [created("browser:3", "sub", "b")])))
      .toEqual([["session:b", ["surface:browser:3"]]]);
  });

  it("keeps a surface at the root when its creator is not listed, or would place it under its own pane chat", () => {
    expect(keys(nest([session("a", 1)], [created("browser:4", "gone")]))).toEqual(["surface:browser:4", "session:a"]);
    // A pane chat that loaded its own blank page created it; nesting there would hide both rows inside each other.
    const nested = nest([paneChat("pane", "browser:5"), child("pane-sub", "pane")], [created("browser:5", "pane"), created("browser:6", "pane-sub", "pane")]);
    expect(keys(nested)).toContain("surface:browser:5");
    expect(JSON.stringify(keys(nested))).toContain("surface:browser:6");
  });

  it("takes no place among the recent rows: only the roots are counted", () => {
    const surfaces = Array.from({ length: 8 }, (_, index) => created(`browser:${index}`, "a"));
    const nested = nest([session("a", 1), session("b", 2)], surfaces);
    expect(nested.map((entry) => entry.key)).toEqual(["session:a", "session:b"]);
    expect(nested.length).toBeLessThan(TREE_RECENT_LIMIT);
  });

  it("expands a conversation whose page or terminal is shown, as it does for a selected or running sub-agent", () => {
    const [branch] = nest([session("a", 1), child("sub", "a")], [created("browser:7", "sub", "a"), created("terminal:8", "a", undefined, "terminal")]);
    if (branch?.kind !== "session") throw new Error("missing-parent");
    expect(sessionBranchExpanded(branch, "other", () => false)).toBe(false);
    expect(sessionBranchExpanded(branch, "other", () => false, false, (tabId) => tabId === "terminal:8")).toBe(true);
    expect(sessionBranchExpanded(branch, "other", () => false, false, (tabId) => tabId === "browser:7")).toBe(true);
    const sub = branch.children?.find((entry) => entry.key === "session:sub");
    if (sub?.kind !== "session") throw new Error("missing-sub");
    expect(sessionBranchExpanded(sub, "other", () => false, undefined, (tabId) => tabId === "browser:7")).toBe(true);
  });
});

describe("session branch memory", () => {
  it("keeps the newest choices within its bound and sends the selection, then open branches newest first", () => {
    let branches: SessionBranches = {};
    for (let index = 0; index < 150; index += 1) branches = rememberSessionBranch(branches, `parent-${index}`, index % 3 !== 0);
    expect(Object.keys(branches)).toHaveLength(SESSION_BRANCH_MEMORY);
    expect(branches["parent-99"]).toBeUndefined();
    branches = rememberSessionBranch(branches, "parent-100", true);
    expect(Object.keys(branches).at(-1)).toBe("parent-100");
    const sent = expandedParentIds(branches, "selected");
    expect(sent.slice(0, 3)).toEqual(["selected", "parent-100", "parent-149"]);
    expect(sent).not.toContain("parent-147");
    expect(sent.length).toBeLessThanOrEqual(SESSION_BRANCH_MEMORY + 1);
  });

  it("finds rows below a conversation by the tree's parent rules: sub-agents, and pages it created or its panel holds", () => {
    const sub: SessionSummary = { ...session("sub", 0), family: "subagent", sessionKind: "subagent", originSessionId: "starter" };
    const rows = [session("lone", 1), session("starter", 2), sub, session("creator", 3), session("owner", 4)];
    const surfaces = [{ creator: { sessionId: "creator" } }, { creator: { sessionId: "unlisted", directParentSessionId: "unlisted-too" }, panelOwner: "owner" }];
    expect(["lone", "starter", "creator", "owner", "sub", "unlisted"].filter((id) => sessionHasRowsBelow(id, rows, surfaces))).toEqual(["starter", "creator", "owner"]);
  });
});
