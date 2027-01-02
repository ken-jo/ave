import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { SessionRepository } from "../session-repository.js";

const CHAT = "3b5f0a52-7c0e-4f0e-9a53-2f4d1f0f7a10";

function repository() {
  const aveDir = mkdtempSync(join(tmpdir(), "metadata-read-"));
  const sessions = new SessionRepository({ aveDir });
  onTestFinished(async () => {
    sessions.closeSearchIndex();
    await cleanupTmpDir(aveDir);
  });
  return { sessions, file: (name: string) => join(aveDir, "sessions", name) };
}

/** A folder in the file's place: there, and no read of it succeeds. */
function makeUnreadable(path: string): void {
  rmSync(path, { force: true });
  mkdirSync(path);
}

it("does not take a state file it cannot read for a window that had no chat open", async () => {
  const { sessions, file } = repository();
  await sessions.saveSession(CHAT, [{ role: "user", content: "hello" }]);
  await sessions.markMainActiveResume(CHAT);
  expect(sessions.loadMainActiveSessionState()?.mainActiveSessionId).toBe(CHAT);
  makeUnreadable(file(".active-session.json"));
  expect(() => sessions.loadMainActiveSessionState()).toThrow();
  rmSync(file(".active-session.json"), { recursive: true });
  writeFileSync(file(".active-session.json"), "{ cut off");
  expect(sessions.loadMainActiveSessionState()).toBeNull();
});

it("keeps the search row's project while the record cannot be read", async () => {
  const { sessions, file } = repository();
  await sessions.saveSession(CHAT, [{ role: "user", content: "zanzibar plan" }]);
  await sessions.saveSessionMetadata(CHAT, { sessionKind: "main", projectRoot: "/p/a" });
  const found = () => {
    const hits = sessions.searchSessions("zanzibar", { projectRoot: "/p/a" });
    return Array.isArray(hits) ? hits.map((hit) => hit.sessionId) : hits;
  };
  expect(found()).toEqual([CHAT]);
  makeUnreadable(file(`${CHAT}.meta.json`));
  await sessions.saveSession(CHAT, [{ role: "user", content: "zanzibar plan" }, { role: "assistant", content: "noted" }]);
  expect(found()).toEqual([CHAT]);
});

it("finds a pane's chat again after its record could not be read once", async () => {
  const { sessions, file } = repository();
  await sessions.saveSession(CHAT, [{ role: "user", content: "hello" }]);
  const record = JSON.stringify({ sessionKind: "main", paneTabId: "tab-1" });
  makeUnreadable(file(`${CHAT}.meta.json`));
  expect(sessions.findPaneSession("tab-1")).toBeUndefined();
  rmSync(file(`${CHAT}.meta.json`), { recursive: true });
  writeFileSync(file(`${CHAT}.meta.json`), record);
  expect(sessions.findPaneSession("tab-1")).toBe(CHAT);
});
