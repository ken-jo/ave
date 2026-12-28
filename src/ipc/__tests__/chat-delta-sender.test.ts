import { expect, it } from "vitest";
import { createChatDeltaSender } from "../chat-delta-sender.js";
import { createLiveTurnFrames } from "../live-turn-frames.js";
import { desktopTurnQueue, desktopTurnStream } from "../../boot/desktop-turn-stream.js";
import {
  createPlatformConversationEventSink, createPlatformConversationTimeline, createPlatformTurnId,
} from "../../engine/conversation-platform-protocol.js";

type Frame = Record<string, unknown>;
const chunk = (text: string, more: Frame = {}): Frame => ({ streamId: 1, type: "text_delta", text, ...more });

it("sends the leading delta immediately and only joins matching queued fragments", async () => {
  const output: Frame[] = [];
  const sender = createChatDeltaSender<string>((group, channel, frame) => output.push({ group, channel, ...frame }));
  sender.send("g", "c", chunk("first"), true);
  expect(output.map(f => f.text)).toEqual(["first"]);
  sender.send("g", "c", chunk("a"), true);
  sender.send("g", "c", chunk("b"), true);
  sender.send("g", "c", chunk("c", { roundIndex: 1 }), true);
  sender.send("g", "c", chunk("d", { roundIndex: 1 }), true);
  sender.send("g", "c", chunk("e", { streamId: 2 }), true);
  sender.send("g", "c", chunk("f", { streamId: 2 }), true);
  sender.send("other", "c", chunk("g", { streamId: 2 }), true);
  sender.send("other", "alt", chunk("h", { streamId: 2 }), true);
  sender.send("other", "alt", chunk("i", { streamId: 2 }), true);
  sender.send("other", "alt", chunk("j", { streamId: 2, extra: "keep" }), true);
  expect(output.map(f => f.text)).toEqual(["first", "ab", "c", "d", "e", "f", "g", "h", "i", "j"]);
  expect(output.at(-1)?.extra).toBe("keep");
  sender.send("other", "c", chunk("k"), true);
  sender.send("other", "c", chunk("l"), true);
  await Promise.resolve();
  expect(output.at(-1)?.text).toBe("l");
});

it("flushes at replacement, approval, terminal and replay boundaries without mutating saved frames", async () => {
  const frames: Frame[] = [];
  const sender = createChatDeltaSender<string>((_group, _channel, frame) => frames.push(frame));
  const turn = createLiveTurnFrames();
  const show = (frame: Frame) => {
    turn.note(frame);
    sender.send("g", "c", frame, true);
  };
  for (const type of ["text_replaced", "permission_review", "assistant_round", "tool_start", "error", "done"]) {
    const first = chunk("first", { type: "reasoning_delta" });
    show(first);
    show(chunk("a", { type: "reasoning_delta" }));
    show(chunk("b", { type: "reasoning_delta" }));
    show({ type, streamId: 1 });
    expect(first.text).toBe("first");
    expect(frames.slice(-3).map(f => f.text ?? f.type)).toEqual(["first", "ab", type]);
  }
  for (const text of ["one", "two", "three"]) show(chunk(text));
  sender.flush();
  expect(turn.current()?.frames.at(-1)?.text).toBe("onetwothree");
  const delivered = frames.length;
  await Promise.resolve();
  expect(frames).toHaveLength(delivered);
});

it("keeps an isolated frame synchronous and drains a wire burst before the queue goes idle", async () => {
  const timeline = createPlatformConversationTimeline();
  const output: unknown[] = [];
  const sender = createChatDeltaSender<string>((_group, _channel, frame) => output.push(frame.text));
  const flags: boolean[] = [];
  const stop = desktopTurnStream("main", timeline, {}, (channel, frame, moreQueued) => {
    flags.push(moreQueued);
    sender.send("g", channel, frame, moreQueued);
  });
  const queue = desktopTurnQueue("main", state => { sender.flush(); output.push((state as { running: boolean }).running); });
  const post = createPlatformConversationEventSink(timeline, { conversationId: "one", turnId: createPlatformTurnId(7) });
  const delta = (text: string) => post({ kind: "assistant.text.delta", text });
  delta("solo");
  await Promise.resolve();
  expect(output).toEqual(["solo"]);
  delta("first"); delta("a"); delta("b");
  queue({ sessionId: "one", running: false, held: false, revision: 1, snapshot: { generation: "g", rows: [], paused: false, retired: false } });
  delta("other");
  await new Promise(resolve => setImmediate(resolve));
  expect(flags).toEqual([false, true, true, true, false]);
  expect(output).toEqual(["solo", "first", "ab", false, "other"]);
  stop();
});
