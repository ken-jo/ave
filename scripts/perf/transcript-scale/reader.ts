import { strict as assert } from "node:assert";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { MIB, SESSION_ID, sessionPath, STRIDE } from "./fixture.js";
import { ITERATIONS } from "./results.js";

const ROLES = ["user", "assistant", "tool_result", "assistant"];

// Each invocation runs in a dedicated process so the I/O counters and peak RSS belong to the reader.
export async function measureReader(home: string, full: boolean) {
  const path = sessionPath(home);
  let wholeReads = 0;
  let maxRead = 0;
  let readCalls = 0;
  let readBytes = 0;
  const { readFileSync, readSync } = fs;
  fs.readFileSync = ((...args: Parameters<typeof readFileSync>) => {
    if (args[0] === path) wholeReads++;
    return readFileSync(...args);
  }) as typeof readFileSync;
  fs.readSync = ((...args: Parameters<typeof readSync>) => {
    const size = readSync(...args);
    readCalls++;
    readBytes += size;
    maxRead = Math.max(maxRead, size);
    return size;
  }) as typeof readSync;
  syncBuiltinESMExports();
  const { SessionRepository } = await import("../../../src/memory/session-repository.js");
  const sessions = new SessionRepository({ aveDir: home });

  const bytes = fs.statSync(path).size;
  assert(bytes > 0 && bytes % STRIDE === 0);
  const expected = bytes / STRIDE * 4;
  const bounded = !full && "scanSession" in sessions;
  const samples = [];
  for (let i = -1; i < ITERATIONS; i++) {
    global.gc?.();
    wholeReads = maxRead = readCalls = readBytes = 0;
    let count = 0;
    function check(value: unknown) {
      const row = value as { role: string; meta: { messageId: string; createdAt: number } };
      if (row.meta.messageId !== `m${count}` || row.meta.createdAt !== 1700000000000 + count || row.role !== ROLES[count % 4]) {
        throw new Error(`Unexpected row at ${count}`);
      }
      count++;
    }
    let failure: string | undefined;
    const start = performance.now();
    try {
      if (bounded) {
        sessions.scanSession(SESSION_ID, { onMessage: check });
      } else {
        const messages = sessions.loadSession(SESSION_ID);
        assert(messages);
        messages.forEach(check);
      }
      assert.equal(count, expected);
    } catch (error) {
      if (bounded || (error as NodeJS.ErrnoException).code !== "ERR_STRING_TOO_LONG") throw error;
      failure = "ERR_STRING_TOO_LONG";
    }
    const ms = performance.now() - start;
    if (bounded) {
      assert.equal(wholeReads, 0);
      assert(maxRead > 0 && maxRead <= MIB);
      assert.equal(readBytes, bytes);
    }
    samples.push({ i, ms, count, wholeReads, readCalls, readBytes, maxRead, failure, peakMiB: process.resourceUsage().maxRSS / 1024 });
  }

  sessions.closeSearchIndex();
  return { bounded, bytes, expected, samples };
}
