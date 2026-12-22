/**
 * Core-split S0 baseline: how long one scripted turn holds the host event loop (design §7.1 M1, M6).
 *
 *   bun scripts/perf/bench-main-blocking.ts [--json] [--iterations=7]
 *
 * Boots the real windowless service graph in-process (createNodeBootHost + createWindowlessHost) on a throwaway
 * HOME, Ave home and user-data folder, then runs the same turn per iteration through `runStreamedTurn`, the entry the
 * desktop chat handler uses:
 *   - a scripted model (no network) asks for 20 tool calls, one per round, cycling read_file, grep_files, bash
 *     (`echo`) and write_file over a 1,000-file fixture project, then answers "done";
 *   - the conversation already holds 200 messages, reseeded before every iteration;
 *   - written files are removed before every iteration, so every turn does the same work.
 * The event-loop delay comes from the same trace the app writes under AVE_PERF_TRACE=1 (src/lib/event-loop-trace.ts).
 *
 * Differences from the desktop main process, all deliberate and reported in the JSON `setup` block:
 *   - The windowless graph has no renderer, so the bench gives the approval gate a stand-in renderer that answers every
 *     card with allow-once, and marks the conversation's approval surface interactive, as the desktop graph does.
 *     Cards per turn is the counted proxy.
 *   - Outbound network goes to a refused local proxy port, so boot never reaches a real service.
 *   - The bash calls run on the host route when the in-process container shell is unavailable (the JSON records the
 *     route the approval cards carried), so the bash time is not the contained-shell M6 figure on such hosts.
 *   - Bun and Electron's Node fill the delay histogram differently; compare bench runs only with bench runs.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { cpus, platform, release, tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";

const args = process.argv.slice(2);
const option = (name: string, fallback: number): number => {
  const raw = args.find((arg) => arg.startsWith(`--${name}=`))?.split("=")[1];
  return raw === undefined ? fallback : Number(raw);
};
const json = args.includes("--json");
const ITERATIONS = option("iterations", 7);
const WARMUP = 1;
const SEED = 0x5eed_c0de;
const FOLDERS = 20;
const FILES_PER_FOLDER = 50;
const SESSION_MESSAGES = 200;
const TOOL_CALLS = 20;
const TOOL_CYCLE = ["read_file", "grep_files", "bash", "write_file"] as const;
type ToolKind = (typeof TOOL_CYCLE)[number];

if (!Number.isInteger(ITERATIONS) || ITERATIONS < 7) throw new Error("bench-main-blocking: --iterations must be an integer of at least 7");

const root = realpathSync(mkdtempSync(join(tmpdir(), "ave-bench-main-blocking-")));
const home = join(root, "ave-home");
const userData = join(root, "user-data");
const project = join(root, "project");
const outDir = join(project, "out");
mkdirSync(join(home, "secrets"), { recursive: true, mode: 0o700 });
const keyFile = join(home, "secrets", "headless-key");
writeFileSync(keyFile, randomBytes(32), { mode: 0o600 });
// Everything the graph resolves from the user's home or profile lands in the throwaway root.
process.env.HOME = root;
process.env.USERPROFILE = root;
process.env.AVE_HOME = home;
process.env.AVE_USER_DATA_DIR = userData;
process.env.LOG_LEVEL = "error";
// Port 9 on loopback refuses the connection: boot-time fetches fail fast instead of reaching a real service.
process.env.HTTPS_PROXY = "http://127.0.0.1:9";
process.env.HTTP_PROXY = "http://127.0.0.1:9";
delete process.env.NO_PROXY;
delete process.env.no_proxy;

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

const folderName = (folder: number): string => `pkg${String(folder).padStart(2, "0")}`;
const fileName = (file: number): string => `mod${String(file).padStart(2, "0")}.ts`;

function buildFixture(): void {
  const random = mulberry32(SEED);
  for (let folder = 0; folder < FOLDERS; folder += 1) {
    const dir = join(project, folderName(folder));
    mkdirSync(dir, { recursive: true });
    for (let file = 0; file < FILES_PER_FOLDER; file += 1) {
      const lines: string[] = [];
      const count = 20 + Math.floor(random() * 40);
      for (let line = 0; line < count; line += 1) {
        lines.push(`export const value${line} = ${Math.floor(random() * 1_000_000)}; // filler text for search`);
      }
      // Each grep call looks for one marker that exists in exactly one file.
      if (file === folder) lines.push(`export const marker${folder} = true;`);
      writeFileSync(join(dir, fileName(file)), `${lines.join("\n")}\n`);
    }
  }
}

function seededSession(): { role: "user" | "assistant"; content: string }[] {
  const random = mulberry32(SEED + 1);
  const words = ["build", "check", "file", "module", "test", "result", "change", "review", "update", "value"];
  return Array.from({ length: SESSION_MESSAGES }, (_, index) => {
    const text = Array.from({ length: 60 }, () => words[Math.floor(random() * words.length)]).join(" ");
    return { role: index % 2 === 0 ? "user" as const : "assistant" as const, content: `${index}: ${text}` };
  });
}

interface ScriptedCall { kind: ToolKind; input: Record<string, unknown>; expect: (result: string) => boolean }

function scriptedCall(index: number): ScriptedCall {
  const kind = TOOL_CYCLE[index % TOOL_CYCLE.length];
  if (kind === undefined) throw new Error(`bench-main-blocking: no tool for call ${index}`);
  const folder = index % FOLDERS;
  switch (kind) {
    case "read_file": {
      const path = join(project, folderName(folder), fileName((index * 7) % FILES_PER_FOLDER));
      return { kind, input: { path }, expect: (result) => result.startsWith(path) && result.includes("(lines ") };
    }
    case "grep_files":
      return { kind, input: { pattern: `marker${folder}\\b`, path: project }, expect: (result) => result.startsWith("Searched ") && result.includes(`${folderName(folder)}/${fileName(folder)}`) };
    case "bash":
      return { kind, input: { command: `echo step-${index}` }, expect: (result) => result.trim() === `step-${index}` };
    case "write_file": {
      const path = join(outDir, `w${index}.ts`);
      return { kind, input: { path, content: `export const written${index} = ${index};\n` }, expect: (result) => result.includes("\"bytes\":") && result.includes(`w${index}.ts`) };
    }
  }
}

function quantile(values: readonly number[], q: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  const value = sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1))];
  if (value === undefined) throw new Error("bench-main-blocking: no measured iterations");
  return value;
}
const toTenths = (value: number): number => Math.round(value * 10) / 10;
const spread = (values: readonly number[]) => ({ median: toTenths(quantile(values, 0.5)), p90: toTenths(quantile(values, 0.9)) });

buildFixture();
const session = seededSession();
const calls = Array.from({ length: TOOL_CALLS }, (_, index) => scriptedCall(index));

const { configureHostResources } = await import("../../src/main/host-resources.js");
const { projectRoot } = await import("../../src/main/main-paths.js");
const { acquireHostInstanceLock } = await import("../../src/main/host-instance-lock.js");
const { createNodeBootHost } = await import("../../src/boot/node-host-runtime.js");
const { createWindowlessHost } = await import("../../src/main/windowless-host.js");
const { approvalSurfaceResolver } = await import("../../src/boot/approval-surface.js");
const { desktopApprovalCardPresenters } = await import("../../src/main/desktop-approval-presentation.js");
const { installApprovalCardPresenters } = await import("../../src/permissions/approval-presentation.js");
const { attachApprovalSurface } = await import("../../src/main/approval-surfaces.js");
const { updateApprovalSurface } = await import("../../src/permissions/approval-surface-registry.js");
const { IPC_APPROVAL_REQUEST } = await import("../../src/permissions/approval-gate.js");
const { runStreamedTurn } = await import("../../src/ipc/handlers/chat-stream.js");
const { createLegacyStreamProjector } = await import("../../src/api/platform-conversation-legacy-adapter.js");
const { mintUserKeyboardIntent, receiveUserKeyboardIntent } = await import("../../src/shared/keyboard-intent.js");
const { createEventLoopTrace } = await import("../../src/lib/event-loop-trace.js");
type StreamEvent = import("../../src/engine/llm/types.js").StreamEvent;
type GenericMessage = import("../../src/engine/llm/types.js").GenericMessage;

const resources = { resourcePath: join(projectRoot, "resources"), isPackaged: false };
configureHostResources(resources);
await acquireHostInstanceLock();
const bootStarted = performance.now();
const host = await createNodeBootHost({ ...resources, userDataPath: userData, keyFilePath: keyFile });
const runtime = await createWindowlessHost(projectRoot, host);
const bootMs = performance.now() - bootStarted;
const { services } = runtime;
const loop = services.conversationLoop;

// The stand-in renderer: the approval gate delivers each card here and the "user" answers allow-once on the next
// microtask, through the same fresh-identity path the desktop renderer uses.
interface ApprovalCard { id: string; nonce: string; hmac: string; toolName: string; commandRoute?: { kind: string; reason?: string } }
const gate = services.approvalGate as unknown as {
  resolveSurface: unknown;
  headlessDenied: unknown;
  resolveWithFreshIdentity(id: string, answer: Record<string, unknown>, surface: unknown): Promise<unknown>;
};
const loopInternals = loop as unknown as { deps: { approvalSurface?: string }; sessionProjectRoot: string | null };
// Every private field the bench writes must already exist: a rename must fail here, not quietly add a new property
// that nothing reads (which would leave the headless approval path in place and measure refusals).
const requiredFields: [object, string, string][] = [
  [gate, "resolveSurface", "ApprovalGate"],
  [gate, "headlessDenied", "ApprovalGate"],
  [gate, "resolveWithFreshIdentity", "ApprovalGate"],
  [loopInternals, "deps", "ConversationLoop"],
  [loopInternals.deps ?? {}, "approvalSurface", "ConversationLoop.deps"],
  [loopInternals, "sessionProjectRoot", "ConversationLoop"],
];
for (const [owner, field, ownerName] of requiredFields) {
  if (!(field in owner)) throw new Error(`bench-main-blocking: ${ownerName}.${field} no longer exists; update the bench wiring before measuring`);
}
const rendererFailures: string[] = [];
let cardsThisTurn = 0;
const bashRoutes = new Set<string>();
const renderer = {
  id: 1,
  isDestroyed: () => false,
  isCrashed: () => false,
  once: () => renderer,
  on: () => renderer,
  off: () => renderer,
  removeListener: () => renderer,
  send: (channel: string, card: ApprovalCard) => {
    if (channel !== IPC_APPROVAL_REQUEST) return;
    cardsThisTurn += 1;
    if (card.toolName === "bash") bashRoutes.add(card.commandRoute ? `${card.commandRoute.kind}:${card.commandRoute.reason ?? ""}` : "none");
    queueMicrotask(() => {
      gate.resolveWithFreshIdentity(card.id, { requestId: card.id, choice: "allow-once", nonce: card.nonce, hmac: card.hmac }, { surface: keyboardSurface, frame: "main" }).then(
        (decision) => { if (decision === null) rendererFailures.push(`${card.toolName}: the gate refused the stand-in renderer's answer`); },
        (error: unknown) => { rendererFailures.push(`${card.toolName}: ${String(error)}`); },
      );
    });
  },
};
installApprovalCardPresenters(desktopApprovalCardPresenters);
gate.resolveSurface = approvalSurfaceResolver();
gate.headlessDenied = undefined;
loopInternals.deps.approvalSurface = "interactive";
loopInternals.sessionProjectRoot = project;
const keyboardSurface = attachApprovalSurface(renderer as unknown as import("electron").WebContents, renderer.id).surface;
updateApprovalSurface({ kind: "attach", sessionId: loop.getSessionId(), surface: keyboardSurface });

// The scripted model: one tool call per round, then text. Round gaps (model asks -> next request) are timed per tool.
let callIndex = 0;
let lastAskAt = 0;
let lastAskKind: ToolKind | null = null;
const gaps: Record<ToolKind, number[]> = { read_file: [], grep_files: [], bash: [], write_file: [] };
loop.provider = {
  vendor: "openai",
  async *streamTurn(): AsyncIterable<StreamEvent> {
    const now = performance.now();
    if (lastAskKind !== null) gaps[lastAskKind].push(now - lastAskAt);
    const call = calls[callIndex];
    if (call) {
      callIndex += 1;
      yield { type: "tool_call", id: `bench-${callIndex}`, name: call.kind, input: call.input };
      lastAskKind = call.kind;
      lastAskAt = performance.now();
      yield { type: "message_complete", stopReason: "tool_use" };
      return;
    }
    lastAskKind = null;
    yield { type: "text_delta", text: "done" };
    yield { type: "message_complete", stopReason: "end_turn" };
  },
} as typeof loop.provider;

async function runOneTurn() {
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  loop.history.restore(session as GenericMessage[]);
  callIndex = 0;
  lastAskKind = null;
  cardsThisTurn = 0;
  rendererFailures.length = 0;
  for (const kind of TOOL_CYCLE) gaps[kind].length = 0;
  const record = mintUserKeyboardIntent({ inputOrigin: "user-keyboard", userActivation: true }, loop.getSessionId(), "Run the scripted steps.", keyboardSurface);
  const userKeyboardIntent = receiveUserKeyboardIntent(record, loop.getSessionId(), "Run the scripted steps.", keyboardSurface);
  let frames = 0;
  const trace = createEventLoopTrace("main");
  trace.start();
  const started = performance.now();
  const project = createLegacyStreamProjector();
  const result = await runStreamedTurn(loop, "Run the scripted steps.", event => { if (project({ conversationId: "bench", event })) frames += 1; }, {
    inputOrigin: "user-keyboard",
    userKeyboardIntent,
  });
  const wallMs = performance.now() - started;
  const delay = trace.finish("scripted-turn");
  if (rendererFailures.length > 0) throw new Error(`bench-main-blocking: approval answers failed: ${rendererFailures.join("; ")}`);
  if (result.text !== "done" || result.toolCalls.length !== TOOL_CALLS) {
    throw new Error(`bench-main-blocking: turn ended early (text=${JSON.stringify(result.text)}, calls=${result.toolCalls.length}, stop=${result.stopReason ?? "none"})`);
  }
  result.toolCalls.forEach((call, index) => {
    const scripted = calls[index];
    if (scripted === undefined || call.name !== scripted.kind || !scripted.expect(call.result)) {
      throw new Error(`bench-main-blocking: call ${index} (${call.name}) did not produce real output: ${call.result.slice(0, 200)}`);
    }
  });
  return { wallMs, delay, frames, cards: cardsThisTurn, gaps: Object.fromEntries(TOOL_CYCLE.map((kind) => [kind, [...gaps[kind]]])) as Record<ToolKind, number[]> };
}

try {
  for (let index = 0; index < WARMUP; index += 1) await runOneTurn();
  const measured: Awaited<ReturnType<typeof runOneTurn>>[] = [];
  for (let index = 0; index < ITERATIONS; index += 1) measured.push(await runOneTurn());
  const cards = [...new Set(measured.map((run) => run.cards))];
  const first = measured[0];
  if (first === undefined) throw new Error("bench-main-blocking: no measured iterations");
  const report = {
    bench: "main-blocking",
    seed: SEED,
    warmup: WARMUP,
    iterations: ITERATIONS,
    host: { platform: platform(), release: release(), cpu: cpus()[0]?.model ?? "unknown", cores: cpus().length },
    runtime: first.delay.runtime,
    resolutionMs: first.delay.resolutionMs,
    setup: {
      graph: "createWindowlessHost (real services), stand-in renderer answering allow-once, approval surface interactive",
      fixtureFiles: FOLDERS * FILES_PER_FOLDER,
      sessionMessages: SESSION_MESSAGES,
      toolCalls: TOOL_CALLS,
      bashRoutes: [...bashRoutes],
      bootMs: Math.round(bootMs),
    },
    ...(args.includes("--samples") && { samples: measured.map(({ wallMs, delay, frames }) => ({
      wallMs, p50Ms: delay.p50Ms, p99Ms: delay.p99Ms, maxMs: delay.maxMs, frames,
    })) }),
    turnWallMs: spread(measured.map((run) => run.wallMs)),
    eventLoopDelay: {
      p50Ms: spread(measured.map((run) => run.delay.p50Ms)),
      p99Ms: spread(measured.map((run) => run.delay.p99Ms)),
      maxMs: spread(measured.map((run) => run.delay.maxMs)),
      worstMaxMs: toTenths(Math.max(...measured.map((run) => run.delay.maxMs))),
      samplesPerTurn: spread(measured.map((run) => run.delay.samples)),
    },
    roundGapMs: Object.fromEntries(TOOL_CYCLE.map((kind) => [kind, spread(measured.flatMap((run) => run.gaps[kind]))])) as Record<ToolKind, ReturnType<typeof spread>>,
    cardsPerTurn: cards.length === 1 ? cards[0] : cards,
    framesPerTurn: spread(measured.map((run) => run.frames)),
  };
  if (json) console.log(JSON.stringify(report, null, 2));
  else {
    console.log(`turn wall: median ${report.turnWallMs.median} ms, p90 ${report.turnWallMs.p90} ms (${report.runtime})`);
    console.log(`event-loop delay p50 ${report.eventLoopDelay.p50Ms.median} ms, p99 ${report.eventLoopDelay.p99Ms.median} ms, max ${report.eventLoopDelay.maxMs.median} ms (medians over ${ITERATIONS} turns; worst max ${report.eventLoopDelay.worstMaxMs} ms)`);
    for (const kind of TOOL_CYCLE) console.log(`round gap ${kind}: median ${report.roundGapMs[kind].median} ms, p90 ${report.roundGapMs[kind].p90} ms`);
    console.log(`approval cards per turn: ${JSON.stringify(report.cardsPerTurn)}; bash route: ${report.setup.bashRoutes.join(", ") || "no card"}`);
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}
// The graph's shutdown path closes an undici dispatcher Bun does not implement; the bench owns no other process.
process.exit(0);
