// However a turn ends, its search row is written once afterwards, and nothing is left for the next start to repair.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { setImmediate as nextTick } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deferred } from "../../__tests__/support/deferred.js";
import { useTempDirs } from "../../__tests__/test-helpers.js";
import { userKeyboardTurn } from "../../__tests__/support/user-keyboard-turn.js";
import { MemoryManager } from "../../memory/memory-manager.js";
import { SessionRepository } from "../../memory/session-repository.js";
import { SessionSearchIndex } from "../../memory/session-search-index.js";
import { ConversationLoop } from "../conversation-loop.js";
import type { LLMProvider, StreamEvent, StreamTurnParams } from "../llm/types.js";
import { makeBasicConversationLoopDeps } from "./support/conversation-loop-fixtures.js";

describe("the search row of a conversation turn", () => {
  const makeDir = useTempDirs("ave-turn-search-row-");
  let aveDir: string;
  let memory: MemoryManager;
  let loop: ConversationLoop;

  beforeEach(async () => {
    aveDir = makeDir();
    memory = new MemoryManager({ aveDir, createSessionRepository: (dir) => new SessionRepository({ aveDir: dir }) });
    await memory.sessions.verifyOrRebuildSearchIndex();
    loop = new ConversationLoop(makeBasicConversationLoopDeps({ memoryManager: memory }));
  });
  afterEach(() => {
    memory.sessions.closeSearchIndex();
    vi.restoreAllMocks();
  });

  const answerWith = (stream: (input: StreamTurnParams) => AsyncIterable<StreamEvent>) => {
    (loop as { provider: LLMProvider | null }).provider = { vendor: "openai", streamTurn: stream };
  };
  const ask = (text: string) => loop.runTurn(text, undefined, undefined, { ...userKeyboardTurn() });

  /** Watches index writes from the first model request on, and checks what the ended turn left. */
  async function expectRowAfter(turn: () => Promise<unknown>, words: string[]): Promise<void> {
    const upserts = vi.spyOn(SessionSearchIndex.prototype, "upsertSessionAdmitted");
    await turn();
    await nextTick();
    expect(upserts).toHaveBeenCalledOnce();
    expect(existsSync(join(aveDir, "sessions", ".search-repair.json"))).toBe(false);
    for (const word of words) expect(memory.sessions.searchSessions(word)).toHaveLength(1);
    expect(upserts).toHaveBeenCalledOnce();
  }

  it("is written once after a finished answer", async () => {
    answerWith(async function* () {
      yield { type: "text_delta", text: "a complete reply" };
      yield { type: "message_complete", stopReason: "end_turn" };
    });
    await expectRowAfter(() => ask("plan the budget"), ["budget", "complete reply"]);
  });

  it("is written after Stop", async () => {
    const streaming = deferred<void>();
    answerWith(async function* ({ abortSignal }) {
      yield { type: "text_delta", text: "partial reply" };
      streaming.resolve();
      await new Promise<void>((resolve) => abortSignal?.addEventListener("abort", () => resolve(), { once: true }));
      abortSignal?.throwIfAborted();
    });
    await expectRowAfter(async () => {
      const turn = ask("plan the budget");
      await streaming.promise;
      loop.abortCurrentTurn();
      await turn;
    }, ["budget"]);
  });

  it("is written after a provider error", async () => {
    answerWith(async function* () {
      yield { type: "text_delta", text: "partial reply" };
      throw new Error("synthetic provider failure");
    });
    await expectRowAfter(() => ask("plan the budget"), ["budget"]);
  });

  it("is written when the next turn takes over at once", async () => {
    const streaming = deferred<void>();
    let round = 0;
    answerWith(async function* ({ abortSignal }) {
      round += 1;
      if (round > 1) {
        yield { type: "text_delta", text: "second reply" };
        yield { type: "message_complete", stopReason: "end_turn" };
        return;
      }
      streaming.resolve();
      await new Promise<void>((resolve) => abortSignal?.addEventListener("abort", () => resolve(), { once: true }));
      abortSignal?.throwIfAborted();
    });
    const first = ask("plan the budget");
    await streaming.promise;
    loop.abortCurrentTurn();
    await first;
    await ask("draft the changelog");
    await nextTick();
    expect(existsSync(join(aveDir, "sessions", ".search-repair.json"))).toBe(false);
    for (const word of ["budget", "changelog", "second reply"]) expect(memory.sessions.searchSessions(word)).toHaveLength(1);
  });
});
