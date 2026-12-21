/** Run with bun scripts/perf/bench-sidebar-summary.ts --json. */
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { arch, platform, tmpdir } from "node:os";
import { join } from "node:path";

if (process.versions.bun) {
  const run = spawnSync("node", ["--import", "tsx", ...process.argv.slice(1)], { stdio: "inherit" });
  if (run.error) throw run.error;
  process.exit(run.status ?? 1);
}

const home = mkdtempSync(join(tmpdir(), "sidebar-summary-"));
process.env.AVE_HOME = home;
const { SessionRepository } = await import("../../src/memory/session-repository.js");
const { handleChatSessions } = await import("../../src/ipc/handlers/chat.js");
const { SESSION_FAMILIES } = await import("../../src/shared/session-lookup.js");

const seed = 0;
const iterations = 9;
const sessionId = (i: number) => `aaaaaaaa-1111-4222-8333-${String(seed + i).padStart(12, "0")}`;
const transcript = (i: number) => join(home, "sessions", `${sessionId(i)}.jsonl`);
const question = "Please check the module and confirm the behavior. ".repeat(2);
const answer = "**Summary**\n\n- Fixed the issue in the module.\n- Verified the output against fixtures.\n\n".repeat(5);
const rows = Array.from({ length: 2000 }, (_, i) => {
  const meta = { messageId: `row-${i}` };
  const start = i - i % 4;
  const id = `use-${start}`;
  switch (i % 4) {
    case 0:
      return { role: "user", content: `Row ${i} ${question}`, meta };
    case 1:
      return { role: "assistant", content: "Reading module", toolCalls: [{ id, name: "read_file", input: { path: `mod${start}.ts` } }], meta };
    case 2:
      return { role: "tool_result", toolUseId: id, toolName: "read_file", content: `export const item = ${start}; // example line of code\n`.repeat(60), meta };
    default:
      return { role: "assistant", content: `Row ${i} ${answer}`, meta };
  }
});
const lines = rows.map((row) => `${JSON.stringify(row)}\n`);
const long = lines.join("");
const short = lines.slice(0, 200).join("");

class MeasuredStore extends SessionRepository {
  derivations = 0;
  protected override deriveSessionSummary(id: string, messages: unknown[] | null) {
    this.derivations++;
    return super.deriveSessionSummary(id, messages);
  }
}

function stats(values: number[]) {
  const sorted = values.toSorted((a, b) => a - b);
  return { median: sorted[Math.floor(sorted.length / 2)], p90: sorted[Math.ceil(sorted.length * 0.9) - 1] };
}

async function measure(longCount: number) {
  const sessions = new MeasuredStore({ aveDir: home });
  const deps = {
    memoryManager: { sessions },
    conversationLoop: { getSessionId: () => sessionId(0) },
  } as unknown as Parameters<typeof handleChatSessions>[0];
  for (let i = 0; i < 100; i++) {
    writeFileSync(transcript(i), (i < longCount ? long : short).replace("Row 0 ", `Session ${i} `));
    writeFileSync(join(home, "sessions", `${sessionId(i)}.meta.json`), JSON.stringify({ sessionKind: "main", title: `Test ${i}` }));
  }
  const query = { families: [...SESSION_FAMILIES], limit: 100, sidebar: { rootLimit: 10, expandedParentIds: [] } };
  const warm = { ms: [] as number[], derivations: [] as number[] };
  const changed = { ms: [] as number[], derivations: [] as number[] };
  try {
    for (let i = -1; i < iterations; i++) {
      for (const sample of [warm, changed]) {
        if (sample === changed) {
          const row = { role: "assistant", content: `update ${i}`, meta: { messageId: `update-${i}` } };
          appendFileSync(transcript(0), `${JSON.stringify(row)}\n`);
        }
        sessions.derivations = 0;
        const start = performance.now();
        const page = structuredClone(await handleChatSessions(deps, query));
        const elapsed = performance.now() - start;
        assert.equal(page.sessions.length, 100);
        assert.equal(page.sidebar?.rows.length, 10);
        if (i >= 0 || sample === changed) {
          assert.equal(page.sessions.find((row) => row.id === sessionId(0))?.preview, `update ${sample === changed ? i : i - 1}`);
        }
        if (i >= 0) {
          sample.ms.push(elapsed);
          sample.derivations.push(sessions.derivations);
        }
      }
    }
    return {
      longCount, shortCount: 100 - longCount,
      warm: { ms: stats(warm.ms), derivations: stats(warm.derivations) },
      changed: { ms: stats(changed.ms), derivations: stats(changed.derivations) },
    };
  } finally {
    sessions.closeSearchIndex();
  }
}

try {
  const results = [await measure(100), await measure(20)];
  console.log(JSON.stringify({
    host: [platform(), arch(), process.version], seed, iterations, warmups: 1,
    longBytes: Buffer.byteLength(long), shortBytes: Buffer.byteLength(short), results,
  }, null, process.argv.includes("--json") ? 0 : 2));
} finally {
  rmSync(home, { recursive: true, force: true });
}
