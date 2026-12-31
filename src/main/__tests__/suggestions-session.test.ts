// Staging suggestions must synchronously create the conversation without replacing an existing transcript.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, statSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryManager } from "../../memory/memory-manager.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { SUGGESTIONS_SESSION_ID } from "../../shared/suggestions-session.js";
import { ensureSuggestionsSession, stageInSuggestionsSession } from "../suggestions-session.js";
import { handleChatSessionHistory } from "../../ipc/handlers/chat.js";

let dir: string;
let mm: MemoryManager;

const transcript = () => join(mm.getDir(), "sessions", `${SUGGESTIONS_SESSION_ID}.jsonl`);

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ave-suggestions-session-"));
  mm = new MemoryManager({ aveDir: dir });
});

afterEach(async () => {
  await cleanupTmpDir(dir);
});

describe("the dedicated Suggestions conversation", () => {
  it("is created on demand as an empty, listed main conversation, with no stored name", async () => {
    expect(mm.sessions.hasSessionTranscript(SUGGESTIONS_SESSION_ID)).toBe(false);
    await stageInSuggestionsSession(mm);
    expect(mm.sessions.loadSession(SUGGESTIONS_SESSION_ID)).toEqual([]);
    const row = mm.sessions.listSessions().find((session) => session.id === SUGGESTIONS_SESSION_ID);
    expect(row?.sessionKind).toBe("main");
    // Its name is rendered from the catalog by its id, never stored.
    expect(mm.sessions.hasSessionMetadataFile(SUGGESTIONS_SESSION_ID)).toBe(false);
  });

  it("opens through the real session-history read, with no metadata yet", async () => {
    await mm.sessions.touchSessionTranscript(SUGGESTIONS_SESSION_ID, { bump: false });
    const history = handleChatSessionHistory({ memoryManager: mm } as never, SUGGESTIONS_SESSION_ID);
    expect(history).toMatchObject({ ok: true, sessionKind: "main", messages: [] });
  });

  it("never replaces a transcript the user already has there", async () => {
    await mm.sessions.saveSession(SUGGESTIONS_SESSION_ID, [{ role: "user", content: "kept" }]);
    await stageInSuggestionsSession(mm);
    await ensureSuggestionsSession(mm);
    expect(mm.sessions.loadSession(SUGGESTIONS_SESSION_ID)).toEqual([
      expect.objectContaining({ role: "user", content: "kept" }),
    ]);
  });

  it("rises in the list when a suggestion arrives, and stays put on a snapshot pull", async () => {
    await ensureSuggestionsSession(mm);
    const past = new Date("2026-01-01T00:00:00.000Z");
    utimesSync(transcript(), past, past);

    await ensureSuggestionsSession(mm);
    expect(statSync(transcript()).mtime.getTime()).toBe(past.getTime());

    await stageInSuggestionsSession(mm);
    expect(statSync(transcript()).mtime.getTime()).toBeGreaterThan(past.getTime());
  });

  it("refuses an id that is not a session id", () => {
    expect(() => mm.sessions.touchSessionTranscript("../escape", { bump: true })).toThrow(/invalid sessionId/);
  });
});
