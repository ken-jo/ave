import { expect, it } from "vitest";
import { question, transcriptFixture } from "../../__tests__/support/transcript-index.js";
import { BROWSER_CONTENT_FENCE_OPEN, BROWSER_TOOL } from "../../shared/browser-tools.js";
import { scheduleRunKey } from "../../shared/routines-types.js";
import { locate, readTurns } from "../transcript-index.js";

const fixture = transcriptFixture();

it("follows a previous cursor through reversed results", async () => {
  const { write, build } = fixture();
  const result = (toolUseId: string) => ({ role: "tool_result", toolUseId, content: toolUseId, meta: { messageId: toolUseId } });
  write([question("first"), { role: "assistant", content: "", toolCalls: [{ id: "a" }, { id: "b" }] },
    result("b"), result("a"), question("second")]);
  const snapshot = await build();
  const latest = await readTurns(snapshot, { kind: "latest" }, 1);
  const page = await readTurns(snapshot, { kind: "before", cursor: latest.before }, 1);
  expect(page.messages.slice(2)).toEqual([result("a"), result("b")]);
});

it("resolves absolute ids and traverses every boundary in both directions", async () => {
  const { write, build } = fixture();
  const input = Array.from({ length: 31 }, (_, i) => question(String(i)));
  write(input);
  const snapshot = await build();
  for (let limit = 1; limit <= input.length; limit++) {
    let page = await readTurns(snapshot, { kind: "latest" }, limit);
    while (page.start) {
      const previous = await readTurns(snapshot, { kind: "before", cursor: page.before }, limit);
      expect(previous.end).toBe(page.start);
      expect(previous.messages).toEqual(input.slice(previous.start, page.start));
      const next = await readTurns(snapshot, { kind: "after", cursor: previous.after }, limit);
      expect(next.messages).toEqual(input.slice(page.start, page.start + limit));
      page = previous;
    }
    const i = limit * 17 % input.length;
    const address = await locate(snapshot, { messageId: String(i) });
    if (address.kind !== "address") throw new Error("Missing message");
    expect(address.ordinal).toBe(i);
    expect((await readTurns(snapshot, { kind: "around", cursor: address.cursor }, 1)).messages).toEqual([input[i]]);
  }
  expect(await locate(snapshot, { messageId: "unknown" })).toEqual({ kind: "gone" });
}, 30000);

it("keeps an off-page call and the ordered verdicts linked to the same group", async () => {
  const { write, build } = fixture();
  const call = { role: "assistant", content: "", toolCalls: [{ id: "tool" }] };
  const result = (status: string) => ({ role: "tool_result", toolUseId: "tool", content: "done",
    meta: { permissionReview: { status } } });
  write([question("first"), call, question("second"), result("reviewing"), result("auto_approved")]);
  const snapshot = await build();
  const page = await readTurns(snapshot, { kind: "latest" }, 1);
  expect(page.dependencies).toMatchObject([{ ordinal: 1, group: 1, message: call }]);
  const previous = await readTurns(snapshot, { kind: "before", cursor: page.before }, 1);
  expect(previous.dependencies).toMatchObject([
    { ordinal: 3, group: 1, review: true, message: result("reviewing") },
    { ordinal: 4, group: 1, review: true, message: result("auto_approved") },
  ]);
});

it("keeps hidden prompts inside a turn and rejects foreign snapshot cursors", async () => {
  const { write, build } = fixture();
  write([question("a"), { role: "user", content: "again", meta: { reasoningNudge: true } }, question("b")]);
  const a = await build();
  const b = await build();
  const page = await readTurns(a, { kind: "latest" }, 1);
  expect(page.start).toBe(1);
  await expect(readTurns(b, { kind: "before", cursor: page.before })).rejects.toMatchObject({ code: "cursor" });
  expect(await locate(a, { kind: "user", rank: 1 })).toMatchObject({ turn: 1, ordinal: 2 });
});

it("locates later durable occurrences without assigning a duplicate display identity", async () => {
  const { write, build } = fixture();
  write([question("same"), question("other"), question("same")]);
  const snapshot = await build();
  expect(await locate(snapshot, { messageId: "same" })).toMatchObject({ ordinal: 0 });
  const address = await locate(snapshot, { messageId: "same", occurrence: 1 });
  expect(address).toMatchObject({ ordinal: 2, turn: 2 });
  if (address.kind !== "address") throw new Error("Missing duplicate");
  const page = await readTurns(snapshot, { kind: "around", cursor: address.cursor }, 1);
  expect(page.messages[0]).toMatchObject({ meta: { messageId: expect.stringMatching(/^row-/) } });
});

it("keeps same-time schedule ties in source order after all equally dated messages", async () => {
  const { write, build } = fixture();
  const run = { routineId: "daily", firedAt: "2026-01-01T00:00:00Z", status: "done" };
  const schedule = { kind: "schedule-run", id: scheduleRunKey(run.routineId, run.firedAt), recordedAt: 5, run };
  const dated = (messageId: string, createdAt: number) => ({ ...question(messageId), meta: { messageId, createdAt } });
  write([dated("one", 5), dated("two", 9), dated("three", 10),
    { ...schedule, title: "first" }, { ...schedule, title: "second" }]);
  const snapshot = await build();
  const target = await locate(snapshot, { turn: 1 });
  if (target.kind !== "address") throw new Error("Missing turn");
  const page = await readTurns(snapshot, { kind: "around", cursor: target.cursor }, 1);
  expect(page.schedules.map(item => item.title)).toEqual(["first", "second"]);
});

it("locates the latest reported address only within the same run and tab lifetime", async () => {
  const { write, build } = fixture();
  const result = (toolName: string, toolUseId: string) => ({
    role: "tool_result", toolName, toolUseId, meta: { messageId: toolUseId },
    content: `${BROWSER_CONTENT_FENCE_OPEN}\nnotice\n${JSON.stringify({ tabId: "t", url: `https://example.test/${toolUseId}` })}`,
  });
  write([{ ...question("open"), meta: { createdAt: 5, messageId: "open" } }, result(BROWSER_TOOL.tabNew, "a"),
    question("continue"), result(BROWSER_TOOL.click, "b"), result(BROWSER_TOOL.tabNew, "c")]);
  const snapshot = await build();
  expect(await locate(snapshot, { tab: "t", opener: 1, runStartedAt: 5 })).toMatchObject({ ordinal: 3 });
  expect(await locate(snapshot, { tab: "t", opener: 1, runStartedAt: 6 })).toEqual({ kind: "gone" });
});
