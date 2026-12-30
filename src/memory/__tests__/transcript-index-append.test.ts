import { randomUUID } from "node:crypto";
import { readdirSync, statSync, truncateSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { question, SESSION_ID, transcriptFixture } from "../../__tests__/support/transcript-index.js";
import { ensureIndex, readTurns, release } from "../transcript-index.js";
import { SESSION_LIMIT } from "../transcript-index-format.js";

const fixture = transcriptFixture();

it.each([false, true])("indexes large reordered tool results from a split UTF-8 row (legacy replay %s)", async legacy => {
  const { write, build, path } = fixture();
  const result = (toolUseId: string, n: number) => ({
    role: "tool_result", content: "가".repeat(n), toolUseId, meta: { messageId: toolUseId },
  });
  const calls = { role: "assistant", content: "", toolCalls: [{ id: "a" }, { id: "b" }], meta: { messageId: "calls" } };
  const first = legacy ? { role: "user", content: "first" } : question("first");
  const a = result("a", 32768), b = result("b", 400000);
  write([first, calls, b, a]);
  const snapshot = await build();
  expect(snapshot.stats.sourceBytes).toBe(statSync(path).size * (legacy ? 2 : 1));
  const page = await readTurns(snapshot, { kind: "latest" });
  expect(page.messages.slice(1)).toEqual([calls, a, b]);
});

it("extends durable history through live partial updates and journal retirement", async () => {
  const { sessions, build } = fixture();
  const rows = [question("first"), question("second")];
  await sessions.saveSession(SESSION_ID, rows);
  const idle = await build();
  const partial = (content: string) => sessions.writeTurnPartial(SESSION_ID, 1,
    { messageId: "answer", content, updatedAt: 2 });
  await sessions.beginTurnJournal(SESSION_ID, 1);
  try {
    await partial("early");
    rows.push(question("last"));
    expect(await sessions.appendSessionProgress(SESSION_ID, rows)).toBe("appended");
    const live = await build();
    expect(live).toMatchObject({ generation: idle.generation, commit: idle.commit + 1, stats: { fullScans: 0 } });
    await partial("later");
    expect((await readTurns(live, { kind: "latest" })).messages).toEqual(rows);
    expect((await build()).commit).toBe(live.commit);
    rows.push({ role: "assistant", content: "committed", meta: { messageId: "answer" } });
    expect(await sessions.appendSessionProgress(SESSION_ID, rows)).toBe("appended");
    const final = await build();
    expect(final).toMatchObject({ generation: idle.generation, commit: live.commit + 1, stats: { fullScans: 0 } });
    expect((await readTurns(final, { kind: "latest" })).messages).toEqual(rows);
  } finally {
    sessions.endTurnJournal(SESSION_ID);
    await sessions.clearTurnJournal(SESSION_ID);
  }
  expect(await build()).toMatchObject({ generation: idle.generation, commit: idle.commit + 2 });
});

it("retires only unreferenced segments after the last reader leaves", async () => {
  const { sessions, build, dir } = fixture();
  const rows = [question("first")];
  await sessions.saveSession(SESSION_ID, rows);
  const first = await build();
  const store = join(dir, "transcript-index");
  const folder = join(store, readdirSync(store)[0]);
  const segments = () => readdirSync(folder).filter(name => name.startsWith("s-"));
  const original = segments();
  expect(original).toHaveLength(1);
  rows.push(question("second"));
  await sessions.appendSessionProgress(SESSION_ID, rows);
  const second = await build();
  expect(segments()).toContain(original[0]);
  release(first);
  release(second);
  rows.push(question("third"));
  await sessions.appendSessionProgress(SESSION_ID, rows);
  const next = await build();
  expect(next.stats.treeVisits).toBeGreaterThan(0);
  expect(next.stats.reclaimVisits).toBe(0);
  expect(segments()).toHaveLength(1);
  expect((await readTurns(next, { kind: "latest" })).messages).toEqual(rows);
});

it("reclaims a replaced generation before reserving append quota once its last reader leaves", async () => {
  const { sessions, build, dir } = fixture();
  await sessions.saveSession(SESSION_ID, [question("old")]);
  const first = await build();
  const second = await build();
  const store = join(dir, "transcript-index");
  const folder = join(store, readdirSync(store)[0]);
  const segment = readdirSync(folder).find(name => name.startsWith("s-"));
  if (!segment) throw new Error("Missing old segment");
  const rows = [question("new")];
  await sessions.saveSession(SESSION_ID, rows);
  const current = await build();
  expect(current.generation).not.toBe(first.generation);
  release(first);
  rows.push(question("while-pinned"));
  expect(await sessions.appendSessionProgress(SESSION_ID, rows)).toBe("appended");
  const pinned = await build();
  expect(pinned).toMatchObject({ generation: current.generation, commit: 2 });
  expect(readdirSync(folder)).toContain(segment);
  // Account for a full store without allocating a large transcript.
  truncateSync(join(folder, segment), SESSION_LIMIT);
  rows.push(question("next"));
  expect(await sessions.appendSessionProgress(SESSION_ID, rows)).toBe("appended");
  await expect(build()).rejects.toMatchObject({ code: "resource" });
  expect(readdirSync(folder)).toContain(segment);
  release(second);
  const next = await build();
  expect(next).toMatchObject({ generation: current.generation, commit: 3, stats: { fullScans: 0, reclaimVisits: 0 } });
  expect(readdirSync(folder)).not.toContain(segment);
  expect((await readTurns(next, { kind: "latest" })).messages).toEqual(rows);
});

it("reclaims a released generation after resident eviction while its replacement stays pinned", async () => {
  const { sessions, build, dir } = fixture();
  await sessions.saveSession(SESSION_ID, [question("old")]);
  const old = await build();
  const store = join(dir, "transcript-index");
  const folder = join(store, readdirSync(store)[0]);
  const segments = () => readdirSync(folder).filter(name => name.startsWith("s-"));
  const [original] = segments();
  const rows = [question("new")];
  await sessions.saveSession(SESSION_ID, rows);
  const replacement = await build();
  expect(replacement.generation).not.toBe(old.generation);
  const [current] = segments().filter(name => name !== original);
  const sessionId = randomUUID();
  await sessions.saveSession(sessionId, [question("other")]);
  release(await ensureIndex({ repository: sessions, sessionId, _residentLimitForTest: 1 }));
  expect(segments()).toContain(original);
  release(old);
  truncateSync(join(folder, original), SESSION_LIMIT);
  rows.push(question("next"));
  expect(await sessions.appendSessionProgress(SESSION_ID, rows)).toBe("appended");
  const next = await build();
  expect(next.generation).not.toBe(replacement.generation);
  expect(segments()).not.toContain(original);
  expect(segments()).toContain(current);
  expect((await readTurns(next, { kind: "latest" })).messages).toEqual(rows);
});

it("advances one commit without replaying the prefix", async () => {
  const { sessions, build } = fixture();
  const rows = Array.from({ length: 2000 }, (_, i) => question(String(i)));
  await sessions.saveSession(SESSION_ID, rows);
  const prior = await build();
  expect(await sessions.appendSessionProgress(SESSION_ID, [...rows, question("last")])).toBe("appended");
  const next = await build();
  expect(next.generation).toBe(prior.generation);
  expect(next.commit).toBe(prior.commit + 1);
  expect(next.stats.fullScans).toBe(0);
  expect((await readTurns(next, { kind: "latest" }, 1)).messages).toEqual([question("last")]);
});

it("reserves a new durable claimant before retaining a synthesized prefix", async () => {
  const { sessions, build } = fixture();
  const rows = [question("a"), question("a"), question("b")];
  await sessions.saveSession(SESSION_ID, rows);
  const prior = await build();
  const { messages } = await readTurns(prior, { kind: "latest" });
  const claim = question((messages[1] as ReturnType<typeof question>).meta.messageId);
  expect(await sessions.appendSessionProgress(SESSION_ID, [...rows, claim])).toBe("appended");
  const next = await build();
  expect(next.generation).not.toBe(prior.generation);
  const page = await readTurns(next, { kind: "latest" });
  expect(page.messages[1]).not.toEqual(messages[1]);
  expect(page.messages.at(-1)).toEqual(claim);
});

it("reopens an active tool batch and reconciles a contiguous receipt chain", async () => {
  const { sessions, build } = fixture();
  const result = (toolUseId: string) => ({ role: "tool_result", content: toolUseId, toolUseId, meta: { messageId: toolUseId } });
  const calls = { role: "assistant", content: "", toolCalls: [{ id: "a" }, { id: "b" }], meta: { messageId: "calls" } };
  const prefix = [question("first"), question("next"), calls];
  await sessions.saveSession(SESSION_ID, [...prefix, result("b")]);
  const initial = await build();
  const ordered = [...prefix, result("a"), result("b")];
  expect(await sessions.appendSessionProgress(SESSION_ID, ordered)).toBe("appended");
  expect(await sessions.appendSessionProgress(SESSION_ID, [...ordered, question("final")])).toBe("appended");
  const updated = await build();
  expect(updated.generation).toBe(initial.generation);
  expect(updated.commit).toBe(initial.commit + 1);
  const page = await readTurns(updated, { kind: "latest" });
  expect(page.messages).toEqual([...ordered, question("final")]);
  expect(page.rows.slice(3, 5)).toMatchObject([{ group: 2, order: 0 }, { group: 2, order: 1 }]);
});
