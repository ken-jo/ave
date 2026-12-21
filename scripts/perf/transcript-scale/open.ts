import { strict as assert } from "node:assert";
import { statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { serialize } from "node:v8";
import { ConversationHistory } from "../../../src/engine/conversation-history.js";
import { resetAndResume } from "../../../src/engine/turn/session.js";
import { handleChatSessionHistory } from "../../../src/ipc/handlers/chat.js";
import { SessionRepository } from "../../../src/memory/session-repository.js";
import { MIB, SESSION_ID, sessionPath, STRIDE } from "./fixture.js";
import { ITERATIONS, summarize } from "./results.js";

export async function measureOpen(home: string) {
  const expected = statSync(sessionPath(home)).size / STRIDE * 4;
  const sessions = new SessionRepository({ aveDir: home });
  const deps = { memoryManager: { sessions }, systemPromptBuilder: {} };

  async function once(i: number) {
    // Start with an empty outgoing session. Keep real restoration, token accounting and history projection.
    const lease = { sessionId: "bbbbbbbb-1111-4222-8333-000000000000" };
    const loop = {
      deps, history: new ConversationHistory(), sessionStartFiredFor: null, sessionId: lease.sessionId,
      sessionMetaForLifecycle: () => ({}), assertSessionTransitionLease: (value: unknown) => assert.equal(value, lease),
      replaceSessionIdentity(id: string) { this.sessionId = id; },
      resetSessionModelOverride: async () => {}, gitIgnoreVerdicts: new Map(), sessionActivatedPluginIds: new Set(),
      rememberCachedChatRequest() {}, rebindTracer() {},
    };
    global.gc?.();
    const before = process.memoryUsage();
    const start = performance.now();
    const result = await resetAndResume(
      loop as unknown as Parameters<typeof resetAndResume>[0], SESSION_ID,
      lease as Parameters<typeof resetAndResume>[2],
    );
    const resumed = performance.now();
    assert(result.ok);
    assert.equal(loop.history.length, expected);
    const reply = handleChatSessionHistory(deps as Parameters<typeof handleChatSessionHistory>[0], SESSION_ID);
    const end = performance.now();
    const peakRssMiB = process.resourceUsage().maxRSS / 1024;
    assert(reply.ok);
    assert.equal(reply.messages.length, expected);
    const ipcBytes = serialize(reply).byteLength;
    global.gc?.();
    const heapDeltaMiB = (process.memoryUsage().heapUsed - before.heapUsed) / MIB;
    assert.equal(loop.history.length, reply.messages.length);
    if (i === 0) writeFileSync(join(home, "response.json"), JSON.stringify(reply));
    return { openMs: end - start, resumeMs: resumed - start, historyMs: end - resumed, peakRssMiB, heapDeltaMiB, ipcBytes };
  }

  const samples = [];
  try {
    for (let i = -1; i < ITERATIONS; i++) {
      try {
        samples.push(await once(i));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ERR_STRING_TOO_LONG") throw error;
        samples.push({ error: "ERR_STRING_TOO_LONG" });
      }
    }
    return summarize(samples);
  } finally {
    sessions.closeSearchIndex();
  }
}
