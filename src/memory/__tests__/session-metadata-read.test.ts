import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { knownMetadata, openForPerson } from "../session-metadata-read.js";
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
  // The next save replaces it, with one copy beside it.
  await sessions.markMainActiveResume(CHAT);
  expect(sessions.loadMainActiveSessionState()?.mainActiveSessionId).toBe(CHAT);
  await sessions.markMainActiveFresh();
  expect(readdirSync(file("")).filter(name => name.includes(".damaged"))).toEqual([".active-session.json.damaged.bak"]);
  expect(readFileSync(file(".active-session.json.damaged.bak"), "utf8")).toBe("{ cut off");
});

it("opens a chat with a damaged record for the person, keeps a copy, and the record works again", async () => {
  const { sessions, file } = repository();
  await sessions.saveSession(CHAT, [{ role: "user", content: "hello" }]);
  await sessions.saveSessionMetadata(CHAT, { sessionKind: "main", projectRoot: "/p/a" });
  const record = file(`${CHAT}.meta.json`);
  const damaged = '{"sessionKind":"main","projectRoot":"/p/a';
  writeFileSync(record, damaged);
  const open = async () => knownMetadata(sessions.readSessionMetadataStrict(CHAT));
  // Anybody else is refused, and told what helps.
  await expect(open()).rejects.toMatchObject({ code: "session-damaged" });
  await expect(sessions.updateSessionMetadata(CHAT, (current) => ({ ...current, title: "t" }))).rejects.toThrow();
  expect(readFileSync(record, "utf8")).toBe(damaged);

  const { opened, savedDetailsCopy } = await openForPerson(sessions, CHAT, open);
  expect(opened?.projectRoot).toBeUndefined();
  expect(readFileSync(savedDetailsCopy ?? "", "utf8")).toBe(damaged);
  await sessions.updateSessionMetadata(CHAT, (current) => ({ ...current, sessionKind: "main", title: "named" }));
  expect(await open()).toMatchObject({ sessionKind: "main", title: "named" });
  // Told once.
  expect(await openForPerson(sessions, CHAT, open)).not.toHaveProperty("savedDetailsCopy");
});

it("does not open a chat whose record cannot be read now, and leaves everything as it is", async () => {
  const { sessions, file } = repository();
  await sessions.saveSession(CHAT, [{ role: "user", content: "hello" }]);
  const record = file(`${CHAT}.meta.json`);
  makeUnreadable(record);
  const open = async () => knownMetadata(sessions.readSessionMetadataStrict(CHAT));
  await expect(openForPerson(sessions, CHAT, open)).rejects.toMatchObject({ code: "session-unreadable" });
  expect(readdirSync(record)).toEqual([]);
  expect(existsSync(file(CHAT))).toBe(false);
});

it("leaves a damaged record alone when no copy of it can be kept", async () => {
  const { sessions, file } = repository();
  await sessions.saveSession(CHAT, [{ role: "user", content: "hello" }]);
  const record = file(`${CHAT}.meta.json`);
  writeFileSync(record, "{ cut off");
  rmSync(file(CHAT), { recursive: true, force: true });
  writeFileSync(file(CHAT), "in the way");
  const open = async () => knownMetadata(sessions.readSessionMetadataStrict(CHAT));
  await expect(openForPerson(sessions, CHAT, open)).rejects.toMatchObject({ code: "session-unreadable" });
  expect(readFileSync(record, "utf8")).toBe("{ cut off");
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
