import { strict as assert } from "node:assert";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { MIB, SESSION_ID, sessionPath, STRIDE } from "./fixture.js";
import { ITERATIONS } from "./results.js";

const ROLES = ["user", "assistant", "tool_result", "assistant"];

function unexpectedRecovery(): never {
  throw new Error("Expected a complete benchmark fixture with unique stored IDs");
}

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
  // The comparison harness is also copied into revisions that predate the scanner.
  const scanner = !full && fs.statSync(new URL("../../../src/memory/session-scan.ts", import.meta.url), { throwIfNoEntry: false })
    ? await import("../../../src/memory/session-scan.js") : undefined;
  const sessions = scanner ? undefined : new (await import("../../../src/memory/session-repository.js")).SessionRepository({ aveDir: home });

  const bytes = fs.statSync(path).size;
  assert(bytes > 0 && bytes % STRIDE === 0);
  const expected = bytes / STRIDE * 4;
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
      if (scanner) {
        // The generated rows have durable IDs, no journal and no capture references.
        scanner.scanSessionRows({
          path, sessionId: SESSION_ID, journal: null, normalizeCapture: row => row,
          deriveId: unexpectedRecovery, legacyId: unexpectedRecovery,
        }, { onMessage: check });
      } else {
        assert(sessions);
        const messages = sessions.loadSession(SESSION_ID);
        assert(messages);
        messages.forEach(check);
      }
      assert.equal(count, expected);
    } catch (error) {
      if (scanner || (error as NodeJS.ErrnoException).code !== "ERR_STRING_TOO_LONG") throw error;
      failure = "ERR_STRING_TOO_LONG";
    }
    const ms = performance.now() - start;
    if (scanner) {
      assert.equal(wholeReads, 0);
      assert(maxRead > 0 && maxRead <= MIB);
      assert.equal(readBytes, bytes);
    }
    samples.push({ i, ms, count, wholeReads, readCalls, readBytes, maxRead, failure, peakMiB: process.resourceUsage().maxRSS / 1024 });
  }

  sessions?.closeSearchIndex();
  return { bounded: !!scanner, bytes, expected, samples };
}
