import { appendFileSync, mkdtempSync, renameSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { getLocale, loadLocaleMessages, setLocale } from "../../i18n/index.js";
import { handleChatSessions } from "../../ipc/handlers/chat.js";
import { SessionRepository } from "../session-repository.js";

const ID = "aaaaaaaa-1111-4222-8333-444444444444";
const OTHER = "bbbbbbbb-1111-4222-8333-444444444444";
let home: string;
let sessions: SessionRepository;
const path = (id: string) => join(home, "sessions", `${id}.jsonl`);
const line = (content: string) => `${JSON.stringify({ role: "user", content })}\n`;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "session-summary-"));
  sessions = new SessionRepository({ aveDir: home });
  writeFileSync(path(ID), line("First"));
});

afterEach(async () => {
  sessions.closeSearchIndex();
  await cleanupTmpDir(home);
});

async function sidebar(store: SessionRepository) {
  const deps = {
    memoryManager: { sessions: store },
    conversationLoop: { getSessionId: () => ID },
  } as unknown as Parameters<typeof handleChatSessions>[0];
  return handleChatSessions(deps, { families: ["main"], sidebar: { rootLimit: 10, expandedParentIds: [] } });
}

// A new repository reads the same files without any prior summaries.
async function expectParity() {
  const fresh = new SessionRepository({ aveDir: home });
  try {
    const actual = await sidebar(sessions);
    expect(JSON.stringify(actual)).toBe(JSON.stringify(await sidebar(fresh)));
    return actual.sessions[0];
  } finally {
    fresh.closeSearchIndex();
  }
}

function cachedIds() {
  const store = sessions as unknown as { sessionSummaries: ReadonlyMap<string, unknown> };
  expect(store.sessionSummaries).toBeInstanceOf(Map);
  return [...store.sessionSummaries.keys()];
}

it("reads only changed transcripts across appends, title edits, replacements and deletes", async () => {
  writeFileSync(path(OTHER), line("Stable"));
  const load = vi.spyOn(sessions, "loadSession");
  await expectParity();
  load.mockClear();
  await expectParity();
  expect(load).not.toHaveBeenCalled();

  appendFileSync(path(ID), line("Next"));
  await expectParity();
  expect(load).toHaveBeenCalledExactlyOnceWith(ID);
  await sessions.updateSessionRowFields(ID, { title: "Renamed" });
  load.mockClear();
  await expectParity();
  expect(load).not.toHaveBeenCalled();
  expect(sessions.listSessionsPage().find((entry) => entry.id === ID)).toMatchObject({ title: "Renamed", preview: "Next" });

  const stamp = new Date("2026-01-01T00:00:00Z");
  utimesSync(path(ID), stamp, stamp);
  await expectParity();
  const replacement = `${path(ID)}.new`;
  writeFileSync(replacement, line("First") + line("Last"));
  utimesSync(replacement, stamp, stamp);
  renameSync(replacement, path(ID));
  await expectParity();
  expect(sessions.listSessionsPage().find((entry) => entry.id === ID)?.preview).toBe("Last");

  await sessions.deleteSession(ID);
  expect(cachedIds()).toEqual([OTHER]);
  expect((await expectParity())?.id).toBe(OTHER);
});

it("reconciles external renames and deletions even when the cursor excludes every row", async () => {
  await expectParity();
  renameSync(path(ID), path(OTHER));
  expect((await expectParity())?.id).toBe(OTHER);
  expect(cachedIds()).toEqual([OTHER]);
  writeFileSync(path(ID), line("New"));
  unlinkSync(path(OTHER));
  expect(sessions.listSessionsPage({ before: new Date(0) })).toEqual([]);
  expect(cachedIds()).toEqual([]);
  expect((await expectParity())?.title).toBe("New");
});

it("reads live and orphaned journals on every refresh and forgets retired partials", async () => {
  await expectParity();
  const load = vi.spyOn(sessions, "loadSession");
  await sessions.beginTurnJournal(ID, 1);
  try {
    await sessions.writeTurnPartial(ID, 1, { messageId: "partial", content: "Pending", updatedAt: 2 });
    expect((await expectParity())?.preview).toBe("First");
    expect(load).toHaveBeenCalledExactlyOnceWith(ID);
  } finally {
    sessions.endTurnJournal(ID);
  }
  expect((await expectParity())?.preview).toBe("Pending");
  await sessions.writeTurnPartial(ID, 1, { messageId: "partial", content: "Revised", updatedAt: 3 });
  expect((await expectParity())?.preview).toBe("Revised");
  sessions.clearTurnJournal(ID);
  expect((await expectParity())?.preview).toBe("First");
});

it("tracks checkpoint recovery and localized empty summaries without transcript changes", async () => {
  const locale = getLocale();
  try {
    writeFileSync(path(ID), "");
    setLocale("en");
    const english = await expectParity();
    await loadLocaleMessages("ko");
    setLocale("ko");
    expect((await expectParity())?.preview).not.toBe(english?.preview);
    await sessions.saveSessionMetadata(ID, { checkpoints: [{
      id: "checkpoint", triggeredAt: "2026-01-01T00:00:00Z", trigger: "auto-compact",
      ctxUsageAtTrigger: 0.9, summary: null, messageCountAtTrigger: 1, compactNum: 1,
    }] });
    await expectParity();
    for (const content of ["Recovered", "Replaced"]) {
      await sessions.saveCheckpointSnapshot(ID, 1, [{ role: "user", content }]);
      expect((await expectParity())?.preview).toBe(content);
    }
    await sessions.saveSessionMetadata(ID, { checkpoints: [] });
    expect((await expectParity())?.preview).not.toBe("Replaced");
  } finally {
    setLocale(locale);
  }
});
