import { expect, it } from "vitest";
import { question, SESSION_ID, transcriptFixture } from "../../__tests__/support/transcript-index.js";
import { readTurns } from "../transcript-index.js";

const fixture = transcriptFixture();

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
