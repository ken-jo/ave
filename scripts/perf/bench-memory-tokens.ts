/**
 * Memory token cost over a 40-turn scripted session (memory E4 + M0), offline, through the real prompt code.
 *
 *   bun scripts/perf/bench-memory-tokens.ts [--json] [--iterations=7]
 *
 * Each session seeds the 200 notes of `scripts/perf/fixtures/memory-recall.json` with `MemoryManager.saveMemory` into a
 * scratch Ave home under `.tmp-lane/`, binds project alpha on a real `SystemPromptBuilder`, and plays 40 user turns
 * (the fixture's queries interleaved with short filler replies, in a fixed order). Per turn it does what the query loop
 * does for a user row: `turnContextItems(input)` → `renderTurnContext(items, turnContextBaseline(hostContextBaseline(rows)))`
 * → `hostPartsPatch`, stored on the row, so the next turn diffs against history exactly as production does. It also
 * builds the system prompt each turn.
 *
 * Variants: consolidation off or on (on = an overview written up front through `upsertConsolidatedMemoryIfUnchanged`
 * with fixed text, as the consolidation service would after its model call), each with and without one global
 * `saveMemory` at turn 20; turns 22 and 26 ask about that note in every variant, so its history cost shows. The background
 * consolidation service is not re-run after the save.
 *
 * Measured per session: system-prompt memory source (source 7) size, how often its bytes change and how often the whole
 * system prompt's bytes change (each change is a prompt-cache break, since the system prompt is one cache breakpoint),
 * memory characters and estimated tokens appended to history, memory re-sends, "no notes are relevant" notices, mean
 * selected notes and tokens per turn, and turn-context assembly wall time. Prompt text never leaves the process: only
 * sizes and change counts are printed.
 */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { WARMUP, REPO_ROOT, cliOptions, prepareScratchAveHome, round, stats } from "./memory-bench-support.js";

interface FixtureNote { key: string; scope: "global" | "alpha" | "beta"; title: string; content: string }
interface FixtureQuery { text: string }
interface Fixture { notes: FixtureNote[]; queries: FixtureQuery[] }

const TURNS = 40;
const SAVE_AT_TURN = 20;
const FILLER = ["고마워", "ok, thanks", "좋아, 계속해", "sounds good"];
/** Turns that ask about the note saved mid-session, so its effect on history shows; every variant plays them. */
const FOLLOW_SAVE_TURNS = new Map([[22, "분기 목표 회의 언제로 옮겼지?"], [26, "그 분기 목표 회의 요일 다시 알려줘"]]);
const SAVED_TITLE = "세션 중 저장한 메모";
const SAVED_CONTENT = "사용자는 이번 분기 목표 회의를 화요일 오후로 옮겼다.";
const OVERVIEW_TEXT = "Long-term overview: the user prefers Korean replies, short answers and Neovim; project rules cover tests, deploys and migrations.";

const { json, iterations } = cliOptions();
const fixture = JSON.parse(readFileSync(join(REPO_ROOT, "scripts", "perf", "fixtures", "memory-recall.json"), "utf8")) as Fixture;
const scratch = prepareScratchAveHome("bench-memory-tokens");
const { MemoryManager } = await import("../../src/memory/memory-manager.js");
const { SystemPromptBuilder } = await import("../../src/prompts/system-prompt-builder.js");
const { renderTurnContext } = await import("../../src/prompts/turn-context.js");
const { hostContextBaseline, hostPartsPatch, turnContextBaseline } = await import("../../src/engine/turn/host-parts.js");
const { ToolRegistry } = await import("../../src/tools/registry.js");
const { estimateTokens } = await import("../../src/shared/token-estimate.js");
type GenericMessage = import("../../src/engine/llm/types.js").GenericMessage;

/** Fixed script: three fixture queries, then one filler reply, repeated. */
const script: string[] = [];
for (let index = 0, query = 0; script.length < TURNS; index += 1) {
  if (index % 4 === 3) script.push(FILLER[(index >> 2) % FILLER.length] ?? "ok");
  else script.push(fixture.queries[(query++ * 7) % fixture.queries.length]?.text ?? "ok");
}
for (const [turn, text] of FOLLOW_SAVE_TURNS) script[turn] = text;

const sha = (text: string): string => createHash("sha256").update(text).digest("hex");

async function session(variant: { consolidation: boolean; saveMidSession: boolean }, runIndex: number) {
  const aveDir = join(scratch.root, "sessions", `${variant.consolidation ? "on" : "off"}-${variant.saveMidSession ? "save" : "nosave"}-${runIndex}`);
  mkdirSync(aveDir, { recursive: true });
  const manager = new MemoryManager({ aveDir });
  manager.load();
  const project = { projectRoot: join(scratch.root, "projects", "alpha"), projectName: "alpha" };
  for (const note of fixture.notes) {
    const scope = note.scope === "global" ? {} : { projectRoot: join(scratch.root, "projects", note.scope), projectName: note.scope };
    await manager.saveMemory(note.title, note.content, { ...scope, kind: "fact", source: "user" }, "user");
  }
  if (variant.consolidation) {
    for (const scope of [{}, project]) {
      const result = await manager.upsertConsolidatedMemoryIfUnchanged(manager.getConsolidationSnapshot(scope), OVERVIEW_TEXT);
      if (result.status !== "updated") throw new Error(`consolidation overview not written: ${result.status}`);
    }
  }
  const builder = new SystemPromptBuilder({ memoryManager: manager, toolRegistry: new ToolRegistry() });
  builder.setProjectContext(project);
  const memorySource = () => [
    manager.getPromptUserPreferences(),
    manager.getPromptMemoryIndex(),
    manager.getPromptLongTermMemoryOverview(project),
  ].join("\u0000");
  // The resident memory sections (preferences, index, overview) travel as turn-context items, not a system prompt source.
  const view = { toolScope: null, sessionId: null, rolePrompt: null };
  const residentKeys = new Set(["preferences", "memoryIndex", "memoryOverview"]);
  const memorySourceChars = () => builder.turnContextItems(view, undefined, null)
    .filter((item) => residentKeys.has(item.key))
    .reduce((chars, item) => chars + item.text.length, 0);

  const rows: GenericMessage[] = [];
  let memoryChars = 0;
  let memoryTokens = 0;
  let resends = 0;
  let clearedNotices = 0;
  let selectedNotes = 0;
  let selectedTokens = 0;
  let turnContextChars = 0;
  const memorySourceChangeTurns: number[] = [];
  const systemPromptChangeTurns: number[] = [];
  let previousMemorySource = sha(memorySource());
  let previousPrompt = sha(builder.build());
  const sourceSizes: number[] = [memorySourceChars()];
  const assemblyMs: number[] = [];
  for (const [turn, input] of script.entries()) {
    if (variant.saveMidSession && turn === SAVE_AT_TURN) {
      await manager.saveMemory(SAVED_TITLE, SAVED_CONTENT, { kind: "fact", source: "user" }, "user");
    }
    const prompt = sha(builder.build());
    if (prompt !== previousPrompt) systemPromptChangeTurns.push(turn);
    previousPrompt = prompt;
    const source = sha(memorySource());
    if (source !== previousMemorySource) memorySourceChangeTurns.push(turn);
    previousMemorySource = source;
    sourceSizes.push(memorySourceChars());

    const row: GenericMessage = { role: "user", content: input };
    rows.push(row);
    const start = performance.now();
    const items = builder.turnContextItems(view, { text: input, previousTurns: [] }, null);
    const rendered = renderTurnContext(items, turnContextBaseline(hostContextBaseline(rows)));
    assemblyMs.push(performance.now() - start);
    const selection = manager.selectRelevantMemories(input, { ...project, includeUnscoped: false });
    selectedNotes += selection.entries.length;
    selectedTokens += selection.usedTokens;
    if (rendered.text !== undefined) {
      turnContextChars += rendered.text.length;
      const patch = hostPartsPatch(row, [rendered.text], rendered.emitted);
      if (patch) row.meta = { ...(row.meta ?? {}), ...patch };
    }
    const emittedMemory = rendered.emitted.memory;
    if (emittedMemory !== undefined) {
      if (emittedMemory === "") {
        clearedNotices += 1;
        const notice = "No saved memory notes are relevant to this turn; earlier notes may not apply.";
        memoryChars += notice.length;
        memoryTokens += estimateTokens(notice);
      } else {
        resends += 1;
        memoryChars += emittedMemory.length;
        memoryTokens += estimateTokens(emittedMemory);
      }
    }
    rows.push({ role: "assistant", content: "ok" });
  }
  return {
    memorySourceCharsStart: sourceSizes[0] ?? 0,
    memorySourceCharsEnd: sourceSizes[sourceSizes.length - 1] ?? 0,
    memorySourceCharsMin: Math.min(...sourceSizes),
    memorySourceChanges: memorySourceChangeTurns.length,
    memorySourceChangeTurns: memorySourceChangeTurns.join(","),
    systemPromptChanges: systemPromptChangeTurns.length,
    systemPromptChangeTurns: systemPromptChangeTurns.join(","),
    memoryCharsAppended: memoryChars,
    memoryTokensAppended: memoryTokens,
    memoryResends: resends,
    clearedNotices,
    turnContextCharsAppended: turnContextChars,
    meanSelectedNotes: round(selectedNotes / TURNS, 2),
    meanSelectedTokens: round(selectedTokens / TURNS, 1),
    assemblyMs,
  };
}

try {
  const variants = [
    { name: "consolidation-off", consolidation: false, saveMidSession: false },
    { name: "consolidation-on", consolidation: true, saveMidSession: false },
    { name: "consolidation-off+save@20", consolidation: false, saveMidSession: true },
    { name: "consolidation-on+save@20", consolidation: true, saveMidSession: true },
  ];
  const rows: Record<string, unknown>[] = [];
  for (const variant of variants) {
    for (let run = 0; run < WARMUP; run += 1) await session(variant, -1 - run);
    const runs = [];
    for (let run = 0; run < iterations; run += 1) runs.push(await session(variant, run));
    const first = runs[0];
    if (!first) throw new Error("no measured sessions");
    // Counts are deterministic; fail loudly if a run differs instead of reporting a misleading median.
    for (const other of runs) {
      for (const key of ["memorySourceChangeTurns", "systemPromptChangeTurns", "memoryCharsAppended", "clearedNotices", "memoryResends"] as const) {
        if (other[key] !== first[key]) throw new Error(`${variant.name}: ${key} differs between runs (${first[key]} vs ${other[key]})`);
      }
    }
    const { assemblyMs: _assembly, ...counts } = first;
    const time = stats(runs.flatMap((run) => run.assemblyMs));
    rows.push({ variant: variant.name, turns: TURNS, ...counts, turnContextMedianMs: round(time.median), turnContextP90Ms: round(time.p90) });
  }
  const report = { turns: TURNS, saveAtTurn: SAVE_AT_TURN, warmup: WARMUP, iterations, rows };
  if (json) console.log(JSON.stringify(report, null, 2));
  else for (const row of rows) console.log(Object.entries(row).map(([key, value]) => `${key}=${value}`).join(" "));
} finally {
  scratch.cleanup();
}
process.exit(0);
