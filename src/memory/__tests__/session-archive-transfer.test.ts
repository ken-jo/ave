import { hash } from "node:crypto";
import { existsSync, linkSync, mkdtempSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { writeUtf8FileAtomic } from "../../lib/atomic-file.js";
import * as authority from "../../shared/ave-home-authority.js";
import { regularTranscript } from "../large-session-resume.js";
import { archiveAndPublish, recoverArchiveTransfer } from "../session-archive-transfer.js";
import { pendingArchiveLink } from "../session-archive-recovery.js";

const id = "088212fa-3210-4109-ad81-64724825446b";
const original = '{"role":"user","content":"original"}\n';
const first = { role: "user", content: "summary" };
const compact = `${JSON.stringify(first)}\n`;

function setup() {
  const home = mkdtempSync(join(tmpdir(), "ave-transfer-"));
  const sessions = join(home, "sessions");
  const root = join(sessions, ".checkpoints");
  mkdirSync(join(root, id), { recursive: true });
  const path = join(sessions, `${id}.jsonl`);
  const intent = join(root, `${id}.transfer`);
  const snapshot = join(root, id, "1.jsonl");
  writeFileSync(path, original);
  onTestFinished(async () => { vi.restoreAllMocks(); await cleanupTmpDir(home); });
  const input = {
    home, root, id, path, version: regularTranscript(path), digest: hash("sha256", original),
    number: 1, end: 8, first, schedules: [], validate: () => {},
    publish: () => writeUtf8FileAtomic(path, compact),
  };
  return { input, path, snapshot, intent, recover: () => recoverArchiveTransfer(home, root, id) };
}

it.each(["staged", "linked", "rolled back"])("recovers the original when interrupted while %s", async (stage) => {
  const { input, path, snapshot, intent, recover } = setup();
  let recorded = "";
  await expect(archiveAndPublish({ ...input, validate() {
    recorded = readFileSync(intent, "utf8");
    throw new Error("stop");
  } })).rejects.toThrow("stop");
  // Recreate each durable state without running the normal catch handler.
  writeFileSync(intent, recorded);
  if (stage !== "staged") linkSync(path, snapshot);
  if (stage === "rolled back") unlinkSync(snapshot);
  await recover();
  expect(readFileSync(path, "utf8")).toBe(original);
  expect(statSync(path).nlink).toBe(1);
  expect(existsSync(snapshot) || existsSync(intent)).toBe(false);
});

it("retains the original and a transfer with a duplicate escaped key", async () => {
  const { input, path, intent, recover } = setup();
  let corrupt = "";
  await expect(archiveAndPublish({ ...input, validate() {
    corrupt = readFileSync(intent, "utf8").replace("{", '{"compact\\u004eum":1,');
    throw new Error("stop");
  } })).rejects.toThrow("stop");
  writeFileSync(intent, corrupt);
  await expect(recover()).rejects.toThrow();
  expect(readFileSync(intent, "utf8")).toBe(corrupt);
  expect(readFileSync(path, "utf8")).toBe(original);
});

it("rolls back a failed publication without losing the original", async () => {
  const { input, path, snapshot, intent } = setup();
  await expect(archiveAndPublish({ ...input, publish: async () => {
    expect(statSync(snapshot).nlink).toBe(2);
    throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
  } })).rejects.toThrow("disk full");
  expect(regularTranscript(path).ino).toEqual(input.version.ino);
  expect(readFileSync(path, "utf8")).toBe(original);
  expect(existsSync(snapshot) || existsSync(intent)).toBe(false);
});

it("does not discard the snapshot on a post-rename error and accepts an appended turn", async () => {
  const { input, path, snapshot, intent } = setup();
  await expect(archiveAndPublish({ ...input, publish: async () => {
    await input.publish();
    throw new Error("unconfirmed directory sync");
  } })).resolves.toMatchObject({ end: 8 });
  writeFileSync(path, compact + original);
  expect(existsSync(intent)).toBe(false);
  expect(readFileSync(snapshot, "utf8")).toBe(original);
  expect(pendingArchiveLink(input.root, id, path, 0)?.compactNum).toBe(1);
});

it("never replaces an existing checkpoint", async () => {
  const { input, path, snapshot, intent } = setup();
  writeFileSync(snapshot, "older");
  await expect(archiveAndPublish(input)).rejects.toMatchObject({ code: "EEXIST" });
  expect(readFileSync(path, "utf8")).toBe(original);
  expect(readFileSync(snapshot, "utf8")).toBe("older");
  expect(existsSync(intent)).toBe(false);
});

it("preserves the independent copy path on filesystems without links", async () => {
  const { input, path, snapshot, intent } = setup();
  const bind = authority.bindAveHomeFiles;
  vi.spyOn(authority, "bindAveHomeFiles").mockImplementation((...args) => ({
    ...bind(...args), link: async () => { throw Object.assign(new Error("unsupported"), { code: "EXDEV" }); },
  }));
  await archiveAndPublish(input);
  expect(regularTranscript(snapshot).ino).not.toBe(input.version.ino);
  expect(readFileSync(snapshot, "utf8")).toBe(original);
  expect(existsSync(intent)).toBe(false);
  expect(pendingArchiveLink(input.root, id, path, 0)?.compactNum).toBe(1);
});
