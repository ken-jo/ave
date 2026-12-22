import { expect, it, vi } from "vitest";
import { CHANNELS } from "../../contract/app-contract.js";
import { LoopbackTransport } from "../../core-protocol/loopback-transport.js";
import {
  createPlatformConversationEventSink, createPlatformConversationTimeline, createPlatformTurnId, type PlatformConversationEvent,
} from "../../engine/conversation-platform-protocol.js";
import { desktopTurnQueue, desktopTurnStream } from "../desktop-turn-stream.js";

type Frame = Record<string, unknown>;
const settled = () => new Promise(resolve => setImmediate(resolve));

function openStream(loop: Parameters<typeof desktopTurnStream>[0] = "main") {
  const timeline = createPlatformConversationTimeline();
  const frames: Frame[] = [];
  const stop = desktopTurnStream(loop, timeline, { includeAnswerSucceeded: true }, (channel, payload) => { frames.push({ channel, ...payload }); });
  const turn = (conversationId: string, streamId: number) =>
    createPlatformConversationEventSink(timeline, { conversationId, turnId: createPlatformTurnId(streamId) });
  return { timeline, frames, stop, turn };
}

const tool = { name: "read_file", groupId: "g", toolUseId: "t", displayOrder: 0, source: undefined };
const ANSWER: PlatformConversationEvent[] = [
  { kind: "turn.started" },
  { kind: "user.message", origin: "user-keyboard", ownerDetail: { text: "question\u2028two", messageId: "row" } },
  { kind: "tool.started", tool, ownerDetail: { input: { path: "a", limit: undefined } } },
  { kind: "tool.completed", tool, isError: false, durationMs: 1, ownerDetail: { result: "ok", uiPayload: undefined } },
  ...Array.from({ length: 500 }, (_, index) => ({ kind: "assistant.text.delta" as const, text: `${index} ` })),
  { kind: "turn.completed", ownerDetail: { answerMessageId: "answer" } },
];

it("delivers every event of a turn once, in order, as turn/event frames", async () => {
  const wire = vi.spyOn(LoopbackTransport.prototype, "send");
  try {
    const { frames, turn } = openStream();
    const send = turn("one", 7);
    for (const event of ANSWER) send(event);
    // Nothing reaches the window in the core's own stack.
    expect(frames).toEqual([]);
    await settled();

    expect(frames.map(frame => frame.type)).toEqual([
      "user_message", "tool_start", "tool_end", ...Array.from({ length: 500 }, () => "text_delta"), "done",
    ]);
    expect(frames.filter(frame => frame.type === "text_delta").map(frame => frame.text).join("")).toBe(
      Array.from({ length: 500 }, (_, index) => `${index} `).join(""));
    expect(frames[0]).toMatchObject({ channel: CHANNELS.chat.stream, streamId: 7, text: "question\u2028two" });
    expect(frames.at(-1)).toMatchObject({ answerSucceeded: { conversationId: "one", turnId: "local-stream/7", messageId: "answer" } });
    const messages = wire.mock.calls.map(([frame]) => JSON.parse(frame) as { method: string; params: { loop: string; threadId: string; seq: number } });
    expect(new Set(messages.map(message => message.method))).toEqual(new Set(["turn/event"]));
    const [first] = messages;
    expect(first).toMatchObject({ params: { loop: "main", threadId: "one" } });
    expect(messages.map(message => message.params.seq)).toEqual(ANSWER.map((_, index) => (first?.params.seq ?? Number.NaN) + index));
  } finally { wire.mockRestore(); }
});

it("keeps two sessions that stream at once apart", async () => {
  const main = openStream();
  const pane = openStream("pane:1:tab");
  const first = main.turn("one", 1);
  const second = pane.turn("two", 1);
  for (const send of [first, second]) send({ kind: "turn.started" });
  for (let index = 0; index < 50; index += 1) {
    first({ kind: "assistant.text.delta", text: `a${index}` });
    second({ kind: "assistant.text.delta", text: `b${index}` });
  }
  second({ kind: "turn.error", ownerDetail: { message: "failed" } });
  second({ kind: "turn.completed" });
  first({ kind: "turn.completed" });
  await settled();
  expect(main.frames.map(({ text, type }) => text ?? type)).toEqual([...Array.from({ length: 50 }, (_, index) => `a${index}`), "done"]);
  expect(pane.frames.map(({ text, type }) => text ?? type)).toEqual([...Array.from({ length: 50 }, (_, index) => `b${index}`), "error", "done"]);
});

it("keeps streaming after an event that cannot be sent", async () => {
  const { frames, turn } = openStream();
  const send = turn("one", 1);
  send({ kind: "assistant.text.delta", text: Number.NaN as unknown as string });
  send({ kind: "assistant.text.delta", text: "next" });
  await settled();
  expect(frames).toMatchObject([{ type: "text_delta", text: "next" }]);
});

it("ends with its subscription, and shows the last frame before the queue goes idle", async () => {
  const order: unknown[] = [];
  const timeline = createPlatformConversationTimeline();
  const stop = desktopTurnStream("side", timeline, {}, (_channel, payload) => { order.push(payload.type); });
  const queue = desktopTurnQueue("side", state => { order.push((state as { running: boolean }).running); });
  const send = createPlatformConversationEventSink(timeline, { conversationId: "one", turnId: createPlatformTurnId(1) });
  send({ kind: "turn.completed" });
  queue({ sessionId: "one", running: false, held: false, revision: 1, snapshot: { generation: "g", rows: [], paused: false, retired: false } });
  await settled();
  expect(order).toEqual(["done", false]);
  stop();
  send({ kind: "turn.completed" });
  await settled();
  expect(order).toHaveLength(2);
});

it("only logs a frame or a queue state whose window is gone, and still delivers the next", async () => {
  // The delivery runs after the core's publish returned, so a throw there would end the process.
  const uncaught = vi.fn();
  const earlier = process.listeners("uncaughtException");
  process.removeAllListeners("uncaughtException");
  process.on("uncaughtException", uncaught);
  try {
    let gone = true;
    const shown: unknown[] = [];
    const show = (value: unknown) => { if (gone) throw new Error("Object has been destroyed"); shown.push(value); };
    const timeline = createPlatformConversationTimeline();
    const stop = desktopTurnStream("main", timeline, {}, (_channel, payload) => { show(payload.type); });
    const queue = desktopTurnQueue("main", state => { show((state as { revision: number }).revision); });
    const send = createPlatformConversationEventSink(timeline, { conversationId: "one", turnId: createPlatformTurnId(1) });
    const publish = (revision: number) => queue({
      sessionId: "one", running: false, held: false, revision, snapshot: { generation: "g", rows: [], paused: false, retired: false },
    });
    send({ kind: "assistant.text.delta", text: "lost" });
    await settled();
    expect(uncaught, "turn/event").not.toHaveBeenCalled();
    publish(1);
    await settled();
    expect(uncaught, "turn/queue").not.toHaveBeenCalled();
    gone = false;
    send({ kind: "assistant.text.delta", text: "next" });
    publish(2);
    await settled();
    expect(shown).toEqual(["text_delta", 2]);
    stop();
  } finally {
    process.removeAllListeners("uncaughtException");
    for (const listener of earlier) process.on("uncaughtException", listener);
  }
});
