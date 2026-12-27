/**
 * The contract lists the engine's conversation event kinds as a closed union.
 * A kind added to (or removed from) the engine fails this file's type check,
 * and the runtime list below, until the contract lists it too.
 */
import { describe, expect, it } from "vitest";
import type { PlatformConversationEvent } from "../../engine/conversation-platform-protocol.js";
import type { CoreConversationEventKind } from "../messages.js";

type EngineKind = PlatformConversationEvent["kind"];
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;

// Fails to compile in either direction of drift.
const sameKinds: Same<EngineKind, CoreConversationEventKind> = true;

// Keyed by both unions: a missing or extra key is a type error, so this list is exhaustive.
const ENGINE_KINDS: Record<EngineKind, true> = {
  "turn.started": true,
  "user.message": true,
  "assistant.reasoning.delta": true,
  "assistant.text.delta": true,
  "assistant.text.replaced": true,
  "assistant.round.completed": true,
  "tool.started": true,
  "tool.completed": true,
  "tool.output.delta": true,
  "permission.reviewed": true,
  "turn.error": true,
  "permission.mode.changed": true,
  "compaction.started": true,
  "resume.progress": true,
  "compaction.failed": true,
  "compaction.recovery.exhausted": true,
  "compaction.completed": true,
  "usage.reported": true,
  "model.status": true,
  "model.fallback": true,
  "guidance.applied": true,
  "guidance.dropped": true,
  "loop.decision": true,
  "suggestions.updated": true,
  "turn.completed": true,
  "privacy.redacted": true,
};
const CONTRACT_KINDS: Record<CoreConversationEventKind, true> = ENGINE_KINDS;

describe("conversation event kinds", () => {
  it("match the engine's union exactly", () => {
    expect(sameKinds).toBe(true);
    expect(Object.keys(CONTRACT_KINDS).sort()).toEqual(Object.keys(ENGINE_KINDS).sort());
    expect(Object.keys(ENGINE_KINDS)).toHaveLength(26);
  });
});
