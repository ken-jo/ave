import { afterEach, beforeEach, vi } from "vitest";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, writeFileSync } from "node:fs";
import { createTmpDirTracker } from "./tmp-dir-teardown.js";
import { SessionRepository } from "../../memory/session-repository.js";
import { ensureIndex, release, type Snapshot } from "../../memory/transcript-index.js";

export const SESSION_ID = "aaaaaaaa-1111-4222-8333-444444444444";
export function question(messageId: string) {
  return { role: "user", content: messageId, meta: { messageId } };
}

export function transcriptFixture() {
  const tracker = createTmpDirTracker();
  const pinned: Snapshot[] = [];
  let sessions: SessionRepository;
  let dir: string;
  beforeEach(() => {
    vi.stubEnv("AVE_TRANSCRIPT_INDEX", "1");
    dir = tracker.track(mkdtempSync(join(tmpdir(), "transcript-index-")));
    sessions = new SessionRepository({ aveDir: dir });
  });
  afterEach(() => {
    pinned.splice(0).forEach(release);
    sessions.closeSearchIndex();
    vi.unstubAllEnvs();
    return tracker.cleanup();
  });
  return () => {
    const path = join(dir, "sessions", `${SESSION_ID}.jsonl`);
    const scope = { repository: sessions, sessionId: SESSION_ID };
    return {
      dir, path, sessions, scope,
      write(rows: unknown[]) {
        writeFileSync(path, rows.map(row => `${JSON.stringify(row)}\r\n`).join(""));
      },
      async build(signal?: AbortSignal, progress?: (bytes: number) => void) {
        const snapshot = await ensureIndex(scope, signal, progress);
        pinned.push(snapshot);
        return snapshot;
      },
    };
  };
}
