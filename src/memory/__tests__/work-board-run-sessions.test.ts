import { toSessionListRow } from "../session-repository.js";
// Derive work-board item identity from host-written origin once so all session-list consumers agree.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryManager } from "../memory-manager.js";
import { sessionFamilyOf } from "../session-repository.js";
import {
  isSessionFamily,
  SESSION_FAMILIES,
  type SessionFamily,
} from "../../shared/session-lookup.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import {
  parseWorkBoardOriginSessionId,
  workBoardOriginSessionId,
} from "../../shared/work-board-types.js";

const MAIN = "aaaaaaaa-1111-2222-3333-444444444444";
const RUN = "bbbbbbbb-1111-2222-3333-444444444444";
const BRIEFING = "cccccccc-1111-2222-3333-444444444444";
const CHAT_CHILD = "dddddddd-1111-2222-3333-444444444444";

describe("work-board origin id", () => {
  it("round-trips an item id and rejects everything that is not one", () => {
    expect(workBoardOriginSessionId(12)).toBe("work-board:12");
    expect(parseWorkBoardOriginSessionId(workBoardOriginSessionId(12))).toBe(12);
    expect(parseWorkBoardOriginSessionId("work-board:0")).toBeNull();
    expect(parseWorkBoardOriginSessionId("work-board:-1")).toBeNull();
    expect(parseWorkBoardOriginSessionId("work-board:7x")).toBeNull();
    expect(parseWorkBoardOriginSessionId("work-board:")).toBeNull();
    expect(parseWorkBoardOriginSessionId("work-board-briefing:daily")).toBeNull();
    expect(parseWorkBoardOriginSessionId(MAIN)).toBeNull();
    expect(parseWorkBoardOriginSessionId(undefined)).toBeNull();
    expect(parseWorkBoardOriginSessionId(12)).toBeNull();
  });
});

describe("listSessions with workBoardRuns", () => {
  let dir: string;
  let mm: MemoryManager;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "ave-work-board-runs-"));
    mm = new MemoryManager({ aveDir: dir });
    await mm.sessions.saveSession(MAIN, [{ role: "user", content: "hello" }]);
    await mm.sessions.saveSessionMetadata(MAIN, { sessionKind: "main" });
    await mm.sessions.saveSession(RUN, [{ role: "user", content: "run" }]);
    await mm.sessions.saveSessionMetadata(RUN, {
      sessionKind: "subagent",
      originSessionId: workBoardOriginSessionId(12),
      spawnId: "spawn-run",
      subAgentTitle: "Execute: 월간 보고서",
    });
    await mm.sessions.saveSession(BRIEFING, [{ role: "user", content: "briefing" }]);
    await mm.sessions.saveSessionMetadata(BRIEFING, {
      sessionKind: "subagent",
      originSessionId: "work-board-briefing:daily",
      spawnId: "spawn-briefing",
    });
    await mm.sessions.saveSession(CHAT_CHILD, [{ role: "user", content: "child" }]);
    await mm.sessions.saveSessionMetadata(CHAT_CHILD, {
      sessionKind: "subagent",
      originSessionId: MAIN,
      spawnId: "spawn-child",
    });
  });

  afterEach(async () => {
    await cleanupTmpDir(dir);
  });

  it("returns only the sub-agent sessions an item spawned, each naming its item", () => {
    const runs = mm.sessions.listSessions({ kind: "subagent", workBoardRuns: true });
    expect(runs.map((entry) => entry.id)).toEqual([RUN]);
    expect(runs[0]?.workBoardItemId).toBe(12);
    expect(runs[0]?.sessionKind).toBe("subagent");
  });

  it("excludes item runs and briefings before limiting ordinary child conversations", () => {
    expect(mm.sessions.listSessions({ kind: "subagent", workBoardRuns: false }).map((entry) => entry.id).sort()).toEqual([CHAT_CHILD]);
  });

  it("filters direct children before the page limit and discovers parents without reading summaries", async () => {
    await mm.sessions.saveSessionMetadata(CHAT_CHILD, { sessionKind: "subagent", originSessionId: MAIN, projectRoot: "/project" });
    const summaries = vi.spyOn(mm.sessions as unknown as { readSessionSummary: (id: string) => unknown }, "readSessionSummary");
    const listing = mm.sessions.createSidebarListing();
    expect(listing.hasChildren({ id: MAIN, projectRoot: "/project" })).toBe(true);
    expect(listing.hasChildren({ id: MAIN, projectRoot: "/other" })).toBe(false);
    expect(listing.hasChildren({ id: MAIN })).toBe(false);
    expect(summaries).not.toHaveBeenCalled();
    expect(mm.sessions.listSessionsPage({ kind: "subagent", workBoardRuns: false, originSessionId: MAIN, limit: 1 }).map((row) => row.id)).toEqual([CHAT_CHILD]);
    expect(summaries.mock.calls.map(([id]) => id)).toEqual([CHAT_CHILD]);
    summaries.mockClear();
    expect(mm.sessions.listSessionsPage({ kind: "subagent", workBoardRuns: false, originSessionId: CHAT_CHILD, limit: 1 })).toEqual([]);
    expect(summaries).not.toHaveBeenCalled();
    summaries.mockRestore();
  });

  it("pages the same way as the other listings", () => {
    const page = mm.sessions.listSessionsPage({ kind: "subagent", workBoardRuns: true, limit: 5 });
    expect(page.map((entry) => entry.id)).toEqual([RUN]);
    expect(page[0]?.workBoardItemId).toBe(12);
  });

  it("does not change the default main listing", () => {
    const main = mm.sessions.listSessions();
    expect(main.map((entry) => entry.id)).toEqual([MAIN]);
    expect(main[0]).not.toHaveProperty("workBoardItemId");
  });

  it("lists every sub-agent session without the flag, and only the run carries an item id", () => {
    const all = mm.sessions.listSessions({ kind: "subagent" });
    expect(new Set(all.map((entry) => entry.id))).toEqual(new Set([RUN, BRIEFING, CHAT_CHILD]));
    expect(all.find((entry) => entry.id === RUN)?.workBoardItemId).toBe(12);
    expect(all.find((entry) => entry.id === BRIEFING)).not.toHaveProperty("workBoardItemId");
    expect(all.find((entry) => entry.id === CHAT_CHILD)).not.toHaveProperty("workBoardItemId");
  });
});

describe("sessionFamilyOf", () => {
  it("names the family from the store the row came out of plus its metadata", () => {
    expect(sessionFamilyOf("main", { sessionKind: "main" })).toBe("main");
    expect(sessionFamilyOf("main", { sessionKind: "routine" })).toBe("routine");
    expect(sessionFamilyOf("side-chat", { sessionKind: "main" })).toBe("side-chat");
    expect(sessionFamilyOf("subagent", { sessionKind: "subagent", workBoardItemId: 12 })).toBe("work-board");
  });

  it("lists an ordinary spawned conversation in its own family", () => {
    expect(sessionFamilyOf("subagent", { sessionKind: "subagent", originSessionId: MAIN })).toBe("subagent");
  });

  it("does not assign the ordinary child family to a briefing origin", () => {
    const briefing = { sessionKind: "subagent" as const, originSessionId: "work-board-briefing:daily" };
    expect(sessionFamilyOf("subagent", briefing)).toBeNull();
  });

  it("has no family for a kind the main store should not be holding", () => {
    expect(sessionFamilyOf("main", { sessionKind: "subagent" })).toBeNull();
  });
});

describe("the family value set", () => {
  it("names every member of the union, once", () => {
    expect([...SESSION_FAMILIES].sort()).toEqual(["main", "routine", "side-chat", "subagent", "work-board"]);
    expect(new Set(SESSION_FAMILIES).size).toBe(SESSION_FAMILIES.length);
  });

  it("admits only a family this host has", () => {
    expect(SESSION_FAMILIES.every(isSessionFamily)).toBe(true);
    // A newer renderer naming a family this host does not have is dropped, not
    // refused — the request stays answerable.
    expect(isSessionFamily("subagent")).toBe(true);
    expect(isSessionFamily(undefined)).toBe(false);
    expect(isSessionFamily("toString")).toBe(false);
  });

  it("cannot be built from a short table", () => {
    // The guarantee an array-built `Set<SessionFamily>` did not give: a member
    // added to the union and forgotten in the value set is a COMPILE error
    // here, not a family the request validator silently drops. Delete a key
    // below and this line stops erroring, which fails the gate.
    // @ts-expect-error - "side-chat" is missing
    const incomplete: Readonly<Record<SessionFamily, true>> = {
      "main": true,
      "routine": true,
      "work-board": true,
      subagent: true,
    };
    expect(Object.keys(incomplete)).toHaveLength(4);
  });
});

describe("originSessionId on a listed row", () => {
  let dir: string;
  let mm: MemoryManager;
  const SIDE = "eeeeeeee-1111-2222-3333-444444444444";

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "ave-session-origin-"));
    mm = new MemoryManager({ aveDir: dir });
    await mm.sessions.saveSession(SIDE, [{ role: "user", content: "side" }]);
    await mm.sessions.saveSessionMetadata(SIDE, { sessionKind: "main", originSessionId: MAIN });
    await mm.sessions.saveSession(MAIN, [{ role: "user", content: "hello" }]);
    await mm.sessions.saveSessionMetadata(MAIN, { sessionKind: "main" });
  });

  afterEach(async () => {
    await cleanupTmpDir(dir);
  });

  it("carries the persisted child origin to the shared preload and renderer row without using fork ancestry", async () => {
    await mm.sessions.saveSessionMetadata(SIDE, { sessionKind: "subagent", originSessionId: MAIN, parentSessionId: "fork-ancestor", subAgentTitle: "Research" });
    const entry = mm.sessions.listSessions({ kind: "subagent" })[0];
    if (!entry) throw new Error("missing-child-session");
    const row = toSessionListRow("subagent", entry);
    expect(row).toMatchObject({ family: "subagent", originSessionId: MAIN, title: "Research" });
    expect(row).not.toHaveProperty("parentSessionId");
  });

  it("carries the conversation a session was started from, and nothing when there is none", () => {
    const rows = mm.sessions.listSessions({ kind: "all" });
    expect(rows.find((entry) => entry.id === SIDE)?.originSessionId).toBe(MAIN);
    expect(rows.find((entry) => entry.id === MAIN)).not.toHaveProperty("originSessionId");
  });
});
