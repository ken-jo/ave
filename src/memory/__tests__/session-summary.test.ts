import { appendFileSync, mkdtempSync, renameSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, assert, expect, it, vi } from "vitest";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { getLocale, loadLocaleMessages, setLocale } from "../../i18n/index.js";
import { handleChatSessions } from "../../ipc/handlers/chat.js";
import * as jsonl from "../../lib/jsonl-record-file.js";
import { type Checkpoint, SessionRepository } from "../session-repository.js";
import * as journal from "../session-turn-journal.js";
import { storedMetadata } from "../../__tests__/support/stored-metadata.js";

vi.mock("node:fs", async original => ({ ...await original<typeof import("node:fs")>() }));

const ID = "aaaaaaaa-1111-4222-8333-444444444444";
const OTHER = "bbbbbbbb-1111-4222-8333-444444444444";
const CHECKPOINT: Checkpoint = {
  id: "checkpoint", triggeredAt: "2026-01-01T00:00:00Z", trigger: "auto-compact",
  ctxUsageAtTrigger: 0.9, summary: null, messageCountAtTrigger: 1, compactNum: 1,
};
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
  vi.restoreAllMocks();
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
async function expectParity(expectedTranscripts?: string[]) {
  const fresh = new SessionRepository({ aveDir: home });
  try {
    const parse = vi.spyOn(jsonl, "parseJsonlLines");
    const actual = await sidebar(sessions);
    if (expectedTranscripts) expect(parse.mock.calls.map(([raw]) => raw)).toEqual(expectedTranscripts);
    parse.mockRestore();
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

it("rechecks bounded page order when a candidate changes during metadata reads", () => {
  const ids = [ID, OTHER, ...["c", "d", "e"].map(letter => ID.replace("aaaaaaaa", letter.repeat(8)))];
  const time = new Date("2026-01-02T00:00:00Z");
  for (const [i, id] of ids.entries()) {
    writeFileSync(path(id), line(id));
    const modified = new Date(time.getTime() - 1000 * i);
    utimesSync(path(id), modified, modified);
  }
  vi.spyOn(sessions, "readSessionMetadataStrict").mockImplementationOnce(() => {
    const newer = new Date(time.getTime() + 1000);
    utimesSync(path(OTHER), newer, newer);
    return storedMetadata(null);
  });
  const page = sessions.listSessionsPage({ limit: 2 });
  expect(page.map(row => row.id)).toEqual([OTHER, ID]);
  expect(sessions.listSessionsPage({ limit: 1, before: time, beforeId: ID })[0]?.id).toBe(ids[2]);
});

it("shares only in-flight file ranking and rechecks scope, ties and cursors per list", async () => {
  const ids = [ID, OTHER, ...["c", "d", "e"].map(letter => ID.replace("aaaaaaaa", letter.repeat(8)))];
  const stamp = new Date("2026-01-02T00:00:00Z");
  for (const id of ids) {
    writeFileSync(path(id), line(id));
    utimesSync(path(id), stamp, stamp);
  }
  const alpha = join(home, "alpha");
  const beta = join(home, "beta");
  await sessions.saveSessionMetadata(ids[4], { projectRoot: alpha });
  await sessions.saveSessionMetadata(ids[3], { projectRoot: beta });
  const probes = vi.spyOn(fs, "stat");
  const [first, second] = await Promise.all([sessions.prepareSessionListPage(2), sessions.prepareSessionListPage(2)]);
  expect(probes.mock.calls.filter(([name]) => String(name).endsWith(".jsonl"))).toHaveLength(ids.length);
  assert(first);
  expect(first({ projectRoot: alpha, limit: 2 }).map(row => row.id)).toEqual([ids[4]]);
  assert(second);
  expect(second({ projectRoot: beta, limit: 2 }).map(row => row.id)).toEqual([ids[3]]);
  probes.mockClear();
  const next = await sessions.prepareSessionListPage(2);
  expect(probes.mock.calls.filter(([name]) => String(name).endsWith(".jsonl"))).toHaveLength(ids.length);
  assert(next);
  expect(next({ limit: 2, before: stamp, beforeId: ids[3] }).map(row => row.id)).toEqual([ids[2], OTHER]);
});

it("rechecks page order after ranking and never returns an entry from a replaced path", async () => {
  for (const id of [OTHER, ID.replace("aaaaaaaa", "cccccccc")]) writeFileSync(path(id), line(id));
  const latest = new Date("2030-01-01T00:00:00Z");
  utimesSync(path(ID), latest, latest);
  const read = await sessions.prepareSessionListPage(1);
  expect(read).toBeTypeOf("function");
  const older = new Date("2020-01-01T00:00:00Z");
  utimesSync(path(ID), older, older);
  assert(read);
  expect(read({ limit: 1 })).toEqual(sessions.listSessionsPage({ limit: 1 }));
  const another = await sessions.prepareSessionListPage(1);
  const incoming = ID.replace("aaaaaaaa", "dddddddd");
  renameSync(path(ID), path(incoming));
  utimesSync(path(incoming), latest, latest);
  assert(another);
  expect(another({ limit: 1 }).map(row => row.id)).toEqual([incoming]);
});

it("reranks after a concurrent rename and reads the replacement's current metadata in IPC", async () => {
  const incoming = ID.replace("aaaaaaaa", "dddddddd");
  const older = ID.replace("aaaaaaaa", "cccccccc");
  for (const id of [OTHER, older]) writeFileSync(path(id), line(id));
  await sessions.saveSessionMetadata(incoming, { title: "Current" });
  const stamp = new Date("2030-01-01T00:00:00Z");
  utimesSync(path(older), stamp, stamp);
  const probe = fs.stat;
  vi.spyOn(fs, "stat").mockImplementationOnce((...args) => {
    renameSync(path(older), path(incoming));
    return probe(...args);
  });
  const deps = {
    memoryManager: { sessions },
    conversationLoop: { getSessionId: () => ID },
  } as unknown as Parameters<typeof handleChatSessions>[0];
  const page = await handleChatSessions(deps, { limit: 1 });
  expect(page.sessions).toMatchObject([{ id: incoming, title: "Current" }]);
});

it("does not accept an inventory failure as an empty list", async () => {
  for (const id of [OTHER, ID.replace("aaaaaaaa", "cccccccc")]) writeFileSync(path(id), line(id));
  const refused = Object.assign(new Error("denied"), { code: "EACCES" });
  vi.spyOn(fs, "stat").mockImplementationOnce((...args) => {
    const done = args.at(-1) as (error: NodeJS.ErrnoException) => void;
    queueMicrotask(() => done(refused));
  });
  await expect(sessions.prepareSessionListPage(1)).rejects.toBe(refused);
  const fresh = await sessions.prepareSessionListPage(1);
  assert(fresh);
  expect(fresh({ limit: 1 })).toEqual(sessions.listSessionsPage({ limit: 1 }));
});

it("shares only current summaries between single entries and list pages", async () => {
  const first = sessions.listSessionsPage()[0];
  const parse = vi.spyOn(jsonl, "parseJsonlLines");
  expect(sessions.getSessionListEntry(ID)).toEqual(first);
  expect(parse).not.toHaveBeenCalled();

  appendFileSync(path(ID), line("New preview"));
  const updated = sessions.getSessionListEntry(ID);
  expect(updated?.preview).toBe("New preview");
  expect(sessions.listSessionsPage()[0]).toEqual(updated);
  expect(parse).toHaveBeenCalledTimes(1);
  parse.mockRestore();

  await sessions.writeTurnPartial(ID, 2, { messageId: "partial", content: "Pending", updatedAt: 2 });
  expect(sessions.getSessionListEntry(ID)?.preview).toBe("Pending");
  sessions.clearTurnJournal(ID);
  expect(sessions.getSessionListEntry(ID)?.preview).toBe("New preview");
});

it("reuses checkpointed summaries with an original user row but still reads current scope and title", async () => {
  const alpha = join(home, "alpha");
  const beta = join(home, "beta");
  const metadata = join(home, "sessions", `${ID}.meta.json`);
  const move = (projectRoot: string, title: string) =>
    writeFileSync(metadata, JSON.stringify({ checkpoints: [CHECKPOINT], projectRoot, title }));
  await sessions.saveCheckpointSnapshot(ID, 1, [{ role: "user", content: "Recovered" }]);
  move(alpha, "Before");
  const first = sessions.listSessionsPage({ projectRoot: alpha })[0];
  expect(first).toMatchObject({ title: "Before", preview: "First" });
  const parse = vi.spyOn(jsonl, "parseJsonlLines");
  expect(sessions.getSessionListEntry(ID)).toEqual(first);
  move(beta, "After");
  expect(sessions.listSessionsPage({ projectRoot: alpha })).toEqual([]);
  expect(sessions.listSessionsPage({ projectRoot: beta })[0]).toMatchObject({ title: "After", preview: "First" });
  expect(parse).not.toHaveBeenCalled();

  // A summary marker alone cannot prevent a checkpoint from restoring the last user.
  writeFileSync(path(ID), JSON.stringify({ role: "user", content: "Summary", meta: { compactBoundary: true } }));
  expect(sessions.getSessionListEntry(ID)?.preview).toBe("Recovered");
  writeFileSync(path(ID), "");
  await sessions.saveCheckpointSnapshot(ID, 1, [{ role: "user", content: "Replaced" }]);
  expect(sessions.listSessionsPage({ projectRoot: beta })[0]?.preview).toBe("Replaced");
});

it("reads only changed transcripts across appends, title edits, replacements and deletes", async () => {
  writeFileSync(path(OTHER), line("Stable"));
  await expectParity();
  await expectParity([]);

  appendFileSync(path(ID), line("Next"));
  await expectParity([line("First") + line("Next")]);
  await sessions.updateSessionRowFields(ID, { title: "Renamed" });
  await expectParity([]);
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

// Publish a prepared file after the list has checked eligibility but before recovery reads it.
function publishDuringTranscriptRead(file: string) {
  const staged = `${file}.pending`;
  renameSync(file, staged);
  const parse = jsonl.parseJsonlLines;
  vi.spyOn(jsonl, "parseJsonlLines").mockImplementationOnce((raw) => {
    renameSync(staged, file);
    return parse(raw);
  });
}

it("forgets checkpoint metadata published and retired during the transcript read", async () => {
  writeFileSync(path(ID), "");
  await sessions.saveCheckpointSnapshot(ID, 1, [{ role: "user", content: "Recovered" }]);
  await sessions.saveSessionMetadata(ID, { checkpoints: [CHECKPOINT] });
  const metadata = join(home, "sessions", `${ID}.meta.json`);
  publishDuringTranscriptRead(metadata);
  const load = sessions.loadCheckpointSnapshot.bind(sessions);
  vi.spyOn(sessions, "loadCheckpointSnapshot").mockImplementationOnce((id, compactNum) => {
    unlinkSync(metadata);
    return load(id, compactNum);
  });
  expect(sessions.listSessionsPage()[0]?.preview).toBe("Recovered");
  const fresh = sessions.getSessionListEntry(ID);
  expect(fresh?.preview).not.toBe("Recovered");
  expect(sessions.listSessionsPage()[0]).toEqual(fresh);
});

it("forgets an orphan journal published and retired during the transcript read", async () => {
  await sessions.writeTurnPartial(ID, 1, { messageId: "partial", content: "Pending", updatedAt: 2 });
  publishDuringTranscriptRead(journal.turnInflightPath(join(home, "sessions"), ID));
  const parse = journal.parseTurnInflightRecord;
  vi.spyOn(journal, "parseTurnInflightRecord").mockImplementationOnce((raw) => {
    sessions.clearTurnJournal(ID);
    return parse(raw);
  });
  expect(sessions.listSessionsPage()[0]?.preview).toBe("Pending");
  const fresh = sessions.getSessionListEntry(ID);
  expect(fresh?.preview).toBe("First");
  expect(sessions.listSessionsPage()[0]).toEqual(fresh);
});

it("reads live and orphaned journals on every refresh and forgets retired partials", async () => {
  await expectParity();
  await sessions.beginTurnJournal(ID, 1);
  try {
    await sessions.writeTurnPartial(ID, 1, { messageId: "partial", content: "Pending", updatedAt: 2 });
    expect((await expectParity([line("First")]))?.preview).toBe("First");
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
    await sessions.saveSessionMetadata(ID, { checkpoints: [CHECKPOINT] });
    await expectParity();
    for (const content of ["Recovered", "Replaced"]) {
      await sessions.saveCheckpointSnapshot(ID, 1, [{ role: "user", content }]);
      expect(sessions.getSessionListEntry(ID)?.preview).toBe(content);
      expect((await expectParity())?.preview).toBe(content);
    }
    await sessions.saveSessionMetadata(ID, { checkpoints: [] });
    expect((await expectParity())?.preview).not.toBe("Replaced");
  } finally {
    setLocale(locale);
  }
});
