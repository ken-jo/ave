// Time from a conversation event in the engine to its renderer frame, on a long answer.
import { createPlatformConversationEventSink, createPlatformConversationTimeline, createPlatformTurnId } from "../../src/engine/conversation-platform-protocol.js";

const EVENTS = 20_000;
const adapter = await import("../../src/api/platform-conversation-legacy-adapter.js");
const stream = await import("../../src/boot/desktop-turn-stream.js" as string).catch(() => undefined);

async function run(): Promise<number> {
  const timeline = createPlatformConversationTimeline();
  let frames = 0;
  let finish: () => void = () => undefined;
  const done = new Promise<void>(resolve => { finish = resolve; });
  const count = () => { if (++frames === EVENTS) finish(); };
  if (stream) stream.desktopTurnStream("main", timeline, {}, count);
  else adapter.createPlatformConversationLegacyStreamAdapter(timeline).subscribe(count);
  const send = createPlatformConversationEventSink(timeline, { conversationId: "bench", turnId: createPlatformTurnId(1) });
  send({ kind: "turn.started" });
  const started = performance.now();
  for (let index = 0; index < EVENTS; index += 1) {
    send({ kind: "assistant.text.delta", text: "a streamed piece of the answer " });
    // A provider delivers each piece in its own task turn.
    if (index % 50 === 0) await Promise.resolve();
  }
  await done;
  return (performance.now() - started) / EVENTS;
}

await run();
const samples: number[] = [];
for (let index = 0; index < 7; index += 1) samples.push(await run());
samples.sort((left, right) => left - right);
const result = { item: "turn-stream", events: EVENTS, protocolFramesPerEvent: stream ? 1 : 0, medianMsPerEvent: samples[3], p90MsPerEvent: samples[6] };
console.log(process.argv.includes("--json") ? JSON.stringify(result) : result);
