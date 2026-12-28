import { mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { sessionStorePath } from "../../shared/session-store-path.js";
import { SessionRepository } from "../session-repository.js";

const first = "aaaaaaaa-1111-4222-8333-000000000001";
const second = "aaaaaaaa-1111-4222-8333-000000000002";
const browser = "browser:w-7";
const terminal = "terminal:w-8";

function fixture() {
  const aveDir = mkdtempSync(join(tmpdir(), "ave-pane-index-"));
  const sessions = new SessionRepository({ aveDir });
  onTestFinished(async () => {
    sessions.closeSearchIndex();
    await cleanupTmpDir(aveDir);
  });
  const stamp = (id: string, seconds: number) => utimesSync(join(sessionStorePath(aveDir), `${id}.jsonl`), seconds, seconds);
  for (const id of [first, second]) {
    const path = join(sessionStorePath(aveDir), id);
    writeFileSync(`${path}.jsonl`, JSON.stringify({ role: "user", content: id }));
    writeFileSync(`${path}.meta.json`, JSON.stringify({ paneTabId: browser }));
    stamp(id, 1000);
  }
  return { sessions, stamp };
}

it("updates only the previous pane when a session moves, detaches, is restored or is deleted", async () => {
  const { sessions, stamp } = fixture();
  stamp(first, 2000);
  expect(sessions.findPaneSession(browser)).toBe(first);
  await sessions.saveSessionMetadata(first, { paneTabId: terminal });
  expect(sessions.findPaneSession(browser)).toBe(second);
  expect(sessions.findPaneSession(terminal)).toBe(first);
  await sessions.saveSessionMetadata(first, { paneTabId: "" });
  expect(sessions.findPaneSession(terminal)).toBeUndefined();
  await sessions.saveSessionMetadata(first, { paneTabId: browser });
  expect(sessions.findPaneSession(browser)).toBe(first);
  await sessions.updateSessionRowFields(first, { archivedAt: "2026-12-20T00:00:00Z" });
  expect(sessions.findPaneSession(browser)).toBe(second);
  await sessions.saveSessionMetadata(first, { paneTabId: terminal });
  expect(sessions.findPaneSession(terminal)).toBe(first);
  await sessions.deleteSession(first);
  expect(sessions.findPaneSession(terminal)).toBeUndefined();
  expect(sessions.findPaneSession(browser)).toBe(second);
});

it("preserves same-pane insertion order on equal timestamps and refreshes transcript timestamps on lookup", async () => {
  const { sessions, stamp } = fixture();
  const winner = sessions.findPaneSession(browser);
  if (!winner) throw new Error("Expected a pane session");
  const other = winner === first ? second : first;
  await sessions.saveSessionMetadata(winner, { paneTabId: browser });
  expect(sessions.findPaneSession(browser)).toBe(other);
  stamp(winner, 2000);
  expect(sessions.findPaneSession(browser)).toBe(winner);
});
