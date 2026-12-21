/** Run with bun scripts/perf/bench-core-a1.ts --json. Use the native session index in the measured process. */
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { arch, platform, tmpdir } from "node:os";
import { join } from "node:path";

if (process.versions.bun) {
  const run = spawnSync("node", ["--import", "tsx", ...process.argv.slice(1)], { stdio: "inherit" });
  if (run.error) throw run.error;
  process.exit(run.status ?? 1);
}

const seed = 0x5eed;
const sessionCount = 500;
const iterations = 15;
const home = mkdtempSync(join(tmpdir(), "session-store-"));
process.env.AVE_HOME = home;
const { SessionRepository } = await import("../../src/memory/session-repository.js");
const { handleChatGetHistory } = await import("../../src/ipc/handlers/chat.js");

class MeasuredStore extends SessionRepository {
  reads = 0;
  override loadSession(id: string) {
    this.reads++;
    return super.loadSession(id);
  }
}

function summarize(values: number[]) {
  const ordered = values.toSorted((a, b) => a - b);
  return { median: ordered[Math.floor(values.length / 2)], p90: ordered[Math.ceil(values.length * 0.9) - 1] };
}

const sessions = new MeasuredStore({ aveDir: home });
const sessionId = (i: number) => `aaaaaaaa-1111-4222-8333-${(i + seed).toString(16).padStart(12, "0")}`;
const id = sessionId(0);
const title = "Synthetic conversation";
const rows = Array.from({ length: 200 }, (_, i) => ({
  role: i % 2 ? "assistant" : "user",
  content: i === 0 ? title : `sample ${seed + i} ${"text ".repeat(16)}`,
  meta: { messageId: `row-${i}` },
}));
const deps = {
  memoryManager: { sessions },
  conversationLoop: {
    getHistory: () => ({ getMessages: () => rows }),
    getSessionId: () => id, getSessionKind: () => "main",
    getSessionRoutineId: () => undefined, getSessionRoutineTitle: () => undefined,
    getSessionProjectRoot: () => undefined, getSessionProjectName: () => undefined,
    getSessionProjectIsDefault: () => false,
  },
} as unknown as Parameters<typeof handleChatGetHistory>[0];

try {
  const fixture = `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`;
  for (let i = 0; i < sessionCount; i++) {
    writeFileSync(join(home, "sessions", `${sessionId(i)}.jsonl`), fixture);
  }
  for (let i = 1; i <= 5; i++) await sessions.saveCheckpointSnapshot(id, i, rows);
  const saves: number[] = [];
  const lookups: number[] = [];
  const reads: number[] = [];
  for (let i = 0; i <= iterations; i++) {
    rows[199].content = `revision${seed + i}`;
    const start = performance.now();
    await sessions.saveSession(id, rows);
    const saved = performance.now();
    sessions.reads = 0;
    const history = handleChatGetHistory(deps);
    const end = performance.now();
    if (history.sessionTitle !== title || history.messages.length !== rows.length) throw new Error("History mismatch");
    if (i > 0) {
      saves.push(saved - start);
      lookups.push(end - saved);
      reads.push(sessions.reads);
    }
    if (!sessions.searchSessions(rows[199].content).some((hit) => hit.sessionId === id)) throw new Error("Index mismatch");
  }
  const result = { host: [platform(), arch(), process.version], seed, sessionCount, iterations, warmups: 1,
    saveMs: summarize(saves), historyMs: summarize(lookups), historyTranscriptLoads: summarize(reads) };
  console.log(JSON.stringify(result, null, process.argv.includes("--json") ? 0 : 2));
} finally {
  sessions.closeSearchIndex();
  rmSync(home, { recursive: true, force: true });
}
