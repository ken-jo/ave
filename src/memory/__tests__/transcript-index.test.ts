import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { question, SESSION_ID, transcriptFixture } from "../../__tests__/support/transcript-index.js";
import { ensureIndex, readTurns } from "../transcript-index.js";

const fixture = transcriptFixture();

it("publishes a missing index and fences a replaced transcript", async () => {
  const { write, build } = fixture();
  write([question("first")]);
  const first = await build();
  expect((await readTurns(first, { kind: "latest" })).messages).toEqual([question("first")]);
  write([question("other")]);
  await expect(readTurns(first, { kind: "latest" })).rejects.toMatchObject({ code: "stale" });
  expect((await build()).generation).not.toBe(first.generation);
});

it("distinguishes disabled, invalid scope and unavailable transcript", async () => {
  const { scope } = fixture();
  await expect(ensureIndex({ ...scope, sessionId: "../bad" })).rejects.toMatchObject({ code: "scope" });
  await expect(ensureIndex(scope)).rejects.toMatchObject({ code: "unavailable" });
  vi.stubEnv("AVE_TRANSCRIPT_INDEX", "0");
  await expect(ensureIndex(scope)).rejects.toMatchObject({ code: "disabled" });
});

it("verifies physical spans across a split character, malformed line and unterminated tail", async () => {
  const { path, build } = fixture();
  const row = question("first");
  const lead = JSON.stringify(row).indexOf("first");
  row.content = `${"x".repeat(1024 * 1024 - lead - 1)}한😀`;
  writeFileSync(path, `${JSON.stringify(row)}\r\n \r\n{bad}\n${JSON.stringify(question("last"))}`);
  const latest = { kind: "latest" } as const;
  expect((await readTurns(await build(), latest)).messages).toEqual([row, question("last")]);
  appendFileSync(path, "\n{\"role\":");
  expect((await readTurns(await build(), latest)).messages).toEqual([row, question("last")]);
});

it("recovers the latest checkpoint user and observes a newly committed partial", async () => {
  const { dir, write, build, sessions } = fixture();
  const snapshots = join(dir, "sessions", ".checkpoints", SESSION_ID);
  mkdirSync(snapshots, { recursive: true });
  const checkpoints = [1, 3].map(compactNum => ({
    id: "checkpoint", triggeredAt: "2026-01-01T00:00:00Z", trigger: "manual", ctxUsageAtTrigger: 0.8,
    summary: null, messageCountAtTrigger: 2, compactNum,
  }));
  writeFileSync(join(dir, "sessions", `${SESSION_ID}.meta.json`), JSON.stringify({ checkpoints }));
  writeFileSync(join(snapshots, "3.jsonl"), JSON.stringify(question("latest")));
  const boundary = { role: "user", content: "summary", meta: { compactBoundary: true, checkpointMeta: {} } };
  const answer = { role: "assistant", content: "partial", meta: { messageId: "p" } };
  write([boundary, answer]);
  await sessions.beginTurnJournal(SESSION_ID, 1);
  try {
    const live = await build();
    expect((await readTurns(live, { kind: "latest" })).messages[1]).toEqual(question("latest"));
    writeFileSync(join(dir, "sessions", SESSION_ID, "turn-inflight.json"),
      JSON.stringify({ v: 1, startedAt: 1, partial: { messageId: "p", content: "partial", updatedAt: 2 } }));
  } finally { sessions.endTurnJournal(SESSION_ID); }
  const page = await readTurns(await build(), { kind: "latest" });
  expect(page.messages.slice(1)).toEqual([question("latest"), answer]);
});
