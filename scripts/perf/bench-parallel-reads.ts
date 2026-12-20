/**
 * Perf item 4: independent read-only calls from one model turn.
 *
 * Runs one executor batch (one model turn) of N read_file calls through the real ToolExecutor and
 * PermissionManager, and reports wall time. Scenarios:
 *   - fake-delay-N4 / fake-delay-N8: read_file whose handler first sleeps a fixed FAKE_DELAY_MS;
 *   - real-read-N8: real read_file calls on fixed synthetic local files, no added delay.
 * The counted proxy is the peak number of handlers in flight at once.
 *
 * The bench only uses the stock read_file tool definition, so it runs unchanged on the base and on
 * the head: whatever the executor decides about read_file is what gets measured.
 *
 * Usage: bun scripts/perf/bench-parallel-reads.ts [--json]
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";

const FAKE_DELAY_MS = 50;
const WARMUP = 1;
const ITERATIONS = 7;
const SEED = 0x5eed_0004;
const REAL_FILE_BYTES = 256 * 1024;

const root = realpathSync(mkdtempSync(join(tmpdir(), "ave-bench-parallel-reads-")));
const home = join(root, "home");
const project = join(root, "project");
mkdirSync(home, { recursive: true });
mkdirSync(project, { recursive: true });
process.env.AVE_HOME = home;
// Keep stdout for the report: the host logger writes to stdout below "warn".
process.env.LOG_LEVEL ??= "warn";

// Deterministic file contents: a small LCG seeded with SEED.
function seededText(seed: number, bytes: number): string {
  let state = seed >>> 0;
  const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789 ";
  let out = "";
  for (let i = 0; i < bytes; i += 1) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    out += (i % 80 === 79) ? "\n" : alphabet[state % alphabet.length];
  }
  return out;
}
for (let i = 0; i < 8; i += 1) writeFileSync(join(project, `file-${i}.txt`), seededText(SEED + i, REAL_FILE_BYTES));

const { ToolExecutor } = await import("../../src/tools/executor.js");
const { ToolRegistry } = await import("../../src/tools/registry.js");
const { ReadFileTool } = await import("../../src/tools/file-tools.js");
const { PermissionManager } = await import("../../src/permissions/permission-manager.js");

interface Scenario { name: string; calls: number; delayMs: number }
const SCENARIOS: Scenario[] = [
  { name: "fake-delay-N4", calls: 4, delayMs: FAKE_DELAY_MS },
  { name: "fake-delay-N8", calls: 8, delayMs: FAKE_DELAY_MS },
  { name: "real-read-N8", calls: 8, delayMs: 0 },
];

function quantile(sorted: number[], q: number): number {
  const index = Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1);
  return sorted[Math.max(0, index)];
}

async function runScenario(scenario: Scenario) {
  const tool = new ReadFileTool();
  const execute = tool.execute.bind(tool);
  let inFlight = 0;
  let peak = 0;
  // Wrap only the handler: the permission pipeline in front of it is the real one.
  Object.defineProperty(tool, "execute", {
    value: async (...args: Parameters<typeof execute>) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      try {
        if (scenario.delayMs > 0) await new Promise((resolve) => setTimeout(resolve, scenario.delayMs));
        return await execute(...args);
      } finally {
        inFlight -= 1;
      }
    },
  });
  const registry = new ToolRegistry();
  registry.register(tool);
  const manager = new PermissionManager(join(root, `${scenario.name}-permissions.json`));
  const executor = new ToolExecutor(registry, undefined, manager);
  const times: number[] = [];
  const peaks: number[] = [];
  for (let iteration = 0; iteration < WARMUP + ITERATIONS; iteration += 1) {
    peak = 0;
    const toolUses = Array.from({ length: scenario.calls }, (_, i) => ({
      id: `${scenario.name}-${iteration}-${i}`,
      name: "read_file",
      input: { path: join(project, `file-${i % 8}.txt`) },
    }));
    const startedAt = performance.now();
    const results = await executor.executeAll(toolUses, {
      sessionId: `bench-${scenario.name}`,
      executionCwd: project,
      permissionContext: { trustOrigin: "user-keyboard" },
    });
    const elapsed = performance.now() - startedAt;
    const failed = results.filter((result) => result.is_error);
    if (failed.length > 0) throw new Error(`${scenario.name}: ${failed.length} call(s) failed: ${failed[0].content.slice(0, 300)}`);
    if (results.map((result) => result.tool_use_id).join() !== toolUses.map((use) => use.id).join()) {
      throw new Error(`${scenario.name}: results out of order`);
    }
    if (iteration >= WARMUP) {
      times.push(elapsed);
      peaks.push(peak);
    }
  }
  const sorted = [...times].sort((a, b) => a - b);
  return {
    scenario: scenario.name,
    calls: scenario.calls,
    handlerDelayMs: scenario.delayMs,
    iterations: ITERATIONS,
    medianMs: Number(quantile(sorted, 0.5).toFixed(1)),
    p90Ms: Number(quantile(sorted, 0.9).toFixed(1)),
    peakInFlight: Math.max(...peaks),
  };
}

try {
  const rows = [];
  for (const scenario of SCENARIOS) rows.push(await runScenario(scenario));
  if (process.argv.includes("--json")) {
    console.log(JSON.stringify({ bench: "parallel-reads", seed: SEED, rows }, null, 2));
  } else {
    for (const row of rows) {
      console.log(`${row.scenario}: median ${row.medianMs} ms, p90 ${row.p90Ms} ms, peak in flight ${row.peakInFlight}`);
    }
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}
process.exit(0);
