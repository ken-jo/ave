import { expect, it, vi } from "vitest";
import { streamedKeyboardTurn } from "../../../__tests__/support/user-keyboard-turn.js";
import type { PlatformConversationEvent } from "../../../engine/conversation-platform-protocol.js";
import { runStreamedTurn } from "../chat-stream.js";
import { makeLoop, turnOptions } from "./chat-stream-test-helpers.js";

const settingsService = { get: () => ({ piiRedactEnabled: true }) } as never;
const SECRET = "alice@example.com";

function record() {
  const events: PlatformConversationEvent[] = [];
  return { events, kinds: () => events.map(event => event.kind), sink: (event: PlatformConversationEvent) => { events.push(event); } };
}

it.each([
  ["a schedule waking an open chat", { inputOrigin: "agent-message", hostSubmitted: true }],
  ["a goal revival", { inputOrigin: "queue-auto", continuesGoal: true, hostSubmitted: true }],
  ["a sub-agent report", { inputOrigin: "agent-message", hostInjectionId: "report" }],
  ["a command-line turn", { inputOrigin: "user-keyboard" }],
] as const)("redacts %s before the model or any surface sees it", async (_name, options) => {
  const { loop, runTurn } = makeLoop();
  const { events, kinds, sink } = record();
  const attachments = [{ type: "text" as const, text: `also ${SECRET}` }];
  await runStreamedTurn(loop, `Write to ${SECRET}`, sink, { settingsService, ...options, attachments, displayText: `To ${SECRET}` });
  expect(JSON.stringify([runTurn.mock.calls, events])).not.toContain(SECRET);
  expect(turnOptions(runTurn).displayText).toMatch(/^To /u);
  expect(events[0]).toMatchObject({ kind: "privacy.redacted", count: 2 });
  expect(kinds().slice(-3)).toEqual(["turn.started", "user.message", "turn.completed"]);
});

it("proves the keyboard on the redacted input, once", async () => {
  const { loop, runTurn } = makeLoop();
  const { kinds, sink } = record();
  await runStreamedTurn(loop, `Write to ${SECRET}`, sink, { ...streamedKeyboardTurn(loop), settingsService });
  expect(turnOptions(runTurn).userKeyboardIntent).toBeDefined();
  expect(kinds().filter(kind => kind === "privacy.redacted")).toHaveLength(1);
});

it.each([
  ["proof is missing", "keyboard-intent-unavailable"], ["proof belongs to another session", "keyboard-intent-mismatch"],
])("sends nothing and keeps history when the keyboard %s", async (mismatch, code) => {
  const { loop, runTurn } = makeLoop();
  const { events, sink } = record();
  const { keyboard } = streamedKeyboardTurn(loop);
  const accept = vi.fn();
  await expect(runStreamedTurn(loop, `Write to ${SECRET}`, sink, {
    settingsService, inputOrigin: "user-keyboard", replay: { from: 0, replacesMessageId: "row", accept },
    keyboard: mismatch === "proof is missing" ? { ...keyboard, intent: undefined } : { ...keyboard, sessionId: "other" },
  })).rejects.toMatchObject({ name: "InputAttestationError", code });
  expect(events).toEqual([]);
  expect(accept).not.toHaveBeenCalled();
  expect(runTurn).not.toHaveBeenCalled();
});

it.each([true, false])("reports a replay's redaction after the cut, and when none is made (accepted: %s)", async (accepted) => {
  const { loop, runTurn } = makeLoop();
  const { events, sink } = record();
  const order: string[] = [];
  runTurn.mockImplementationOnce(async (...args) => {
    if (accepted) (args[3] as { replay: { accept(): void } }).replay.accept();
    return { text: "", toolCalls: [], route: "default", stopReason: "end_turn" };
  });
  await runStreamedTurn(loop, `Write to ${SECRET}`, event => { order.push(event.kind); sink(event); }, {
    ...streamedKeyboardTurn(loop), settingsService,
    replay: { from: 0, replacesMessageId: "row", accept: () => { order.push("cut"); } },
  });
  expect(order).toEqual(accepted
    ? ["turn.started", "cut", "privacy.redacted", "user.message", "turn.completed"]
    : ["turn.started", "privacy.redacted", "turn.completed"]);
  expect(JSON.stringify(events)).not.toContain(SECRET);
});
