import { mkdtempSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { LARGE_SESSION_BYTES } from "../session-history-page.js";
import { SessionRepository } from "../session-repository.js";
import { WindowsSessionRepository } from "../session-repository-win32.js";

const ID = "aaa55555-1111-4222-8333-444444444444";
const OTHER = "bbb55555-1111-4222-8333-444444444444";

it.each([["ordinary", SessionRepository], ["policy-aware", WindowsSessionRepository]] as const)(
  "keeps ordinary matches while rebuilding a %s index with a paged conversation", async (_kind, Repository) => {
    const aveDir = mkdtempSync(join(tmpdir(), "large-search-"));
    const sessions = new Repository({ aveDir });
    onTestFinished(async () => { sessions.closeSearchIndex(); await cleanupTmpDir(aveDir); });
    const path = join(aveDir, "sessions", `${ID}.jsonl`);
    writeFileSync(path, JSON.stringify({ role: "user", content: "missing text" }));
    truncateSync(path, LARGE_SESSION_BYTES);
    writeFileSync(join(aveDir, "sessions", `${OTHER}.jsonl`), JSON.stringify({ role: "user", content: "normal answer" }));
    const load = vi.spyOn(sessions, "loadSession");
    await sessions.verifyOrRebuildSearchIndex();
    expect(sessions.searchSessions("normal")).toMatchObject([{ sessionId: OTHER }]);
    expect(load).not.toHaveBeenCalledWith(ID);
    if (!(sessions instanceof WindowsSessionRepository)) return;
    const reopened = new WindowsSessionRepository({ aveDir });
    onTestFinished(() => reopened.closeSearchIndex());
    expect(await reopened.searchSessionsWithCurrentPolicy("normal")).toMatchObject([{ sessionId: OTHER }]);
    expect(await reopened.searchSessionsWithCurrentPolicy("missing")).toEqual({ unanswered: "unavailable" });
    expect(await reopened.searchSessionsWithCurrentPolicy("xy", { kind: "routine" })).toEqual([]);
    expect(await reopened.searchSessionsWithCurrentPolicy("xy", { projectRoot: aveDir })).toEqual([]);
    expect(await reopened.searchSessionsWithCurrentPolicy("xy", { projectRoot: aveDir, includeUnscoped: true }))
      .toEqual({ unanswered: "unavailable" });
    truncateSync(path, 0);
    await reopened.saveSession(ID, [{ role: "user", content: "restored" }]);
    expect(await reopened.searchSessionsWithCurrentPolicy("restored")).toMatchObject([{ sessionId: ID }]);
    expect(await reopened.searchSessionsWithCurrentPolicy("missing")).toEqual([]);
  },
);
