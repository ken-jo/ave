/**
 * Perf: browser code mode (`browser_execute`) on the host, with a fake page.
 *
 * Measures where a browser_execute run spends host time and what the model-facing browser tools cost in prompt size.
 *
 * Legs:
 *  - `phases-<route>`: one cold run straight through `runBrowserCodeInChild`, split from outside the function into
 *    spawn (start → onConfinement: admission plus the holder or process launch), boot (onConfinement → first browser
 *    call: child boot, ready frame, parse and interpreter start), inner calls (time inside the fake dispatch) and tail
 *    (last call → resolved: interpreter tail, done frame and the verified release).
 *  - `tool-<route>`: a sequence of five executes (SCRIPTS) through the real model tool (`createBrowserTools` → browser_execute
 *    → lazy executors → child), with a fixed GAP_MS pause between executes that stands in for the model's own time
 *    between requests. Host overhead = execute wall time minus time inside the fake page calls. The counted proxy is
 *    the number of process spawns observed per execute.
 *  - `description`: bytes and estimated tokens of the browser_search and browser_execute tool definitions (name,
 *    description and JSON schema) per locale, and of the system-prompt browser guidance.
 *
 * Routes: `none` (no offline holder: the plain separate child) and, on macOS with the holder route built by
 * `bun run test:prepare`, `seatbelt` (the offline Seatbelt holder). Each route reports `unmeasured` with a reason when
 * it cannot run here.
 *
 * The fake page answers every browser.* call after INNER_CALL_MS with a fixed fenced result. The post-run page
 * thumbnail goes to a fake capture that returns after PREVIEW_FAKE_MS; a real capturePage cost is not modelled.
 *
 * The bench uses only interfaces present on base 89aaf04bb0, so it runs unchanged on the base and on later heads.
 *
 * Usage: bun scripts/perf/bench-webuse-code-mode.ts [--json] [--route none|seatbelt|all] [--iterations N]
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { loadavg, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { performance } from "node:perf_hooks";

const WARMUP = 1;
const DEFAULT_ITERATIONS = 7;
const GAP_MS = 1_000;
const INNER_CALL_MS = 5;
const PREVIEW_FAKE_MS = 0;
const SEED = 0x5eed_1063;
const SESSION_ID = "bench-webuse-session";
const PAGE_URL = "http://127.0.0.1:18765/form";

const argv = process.argv.slice(2);
const asJson = argv.includes("--json");
const routeArg = argv.includes("--route") ? argv[argv.indexOf("--route") + 1] : "all";
const iterations = argv.includes("--iterations") ? Number(argv[argv.indexOf("--iterations") + 1]) : DEFAULT_ITERATIONS;
if (!Number.isInteger(iterations) || iterations < 1) throw new Error("--iterations must be a positive integer");
if (routeArg !== "none" && routeArg !== "seatbelt" && routeArg !== "all") throw new Error("--route must be none, seatbelt or all");

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const root = realpathSync(mkdtempSync(join(tmpdir(), "ave-bench-webuse-")));
const mainDir = join(root, "main");
mkdirSync(mainDir, { recursive: true });
mkdirSync(join(root, "home"), { recursive: true });
process.env.AVE_HOME = join(root, "home");
process.env.LOG_LEVEL ??= "silent";

// The child runs on Electron's own Node, as in the app: the bench process itself is Bun.
const electronBinary = createRequire(join(repo, "package.json"))("electron") as unknown as string;
process.execPath = electronBinary;

// Bun refuses realpath on a root-only file such as /etc/sudoers with EACCES, where Node resolves it. The Seatbelt floor
// capture resolves such protected paths, so resolve the parent and keep the name, which is what Node returns for a
// file that is not itself a link.
{
  const fs = createRequire(import.meta.url)("node:fs") as typeof import("node:fs");
  const native = fs.realpathSync.native;
  fs.realpathSync.native = ((path: Parameters<typeof native>[0], options?: Parameters<typeof native>[1]) => {
    try {
      return native(path, options);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EACCES" || typeof path !== "string") throw error;
      return join(native(resolve(path, ".."), options) as string, basename(path));
    }
  }) as typeof native;
}

// The bench runs only under Bun; the repository has no Bun type package, so declare the two runtime calls it uses.
interface BenchPluginBuild {
  onLoad(options: { filter: RegExp }, load: (args: { path: string }) => { loader: "ts"; contents: string } | Promise<{ loader: "ts"; contents: string }>): void;
}
declare const Bun: {
  plugin(plugin: { name: string; setup(build: BenchPluginBuild): void }): void;
  file(path: string): { text(): Promise<string> };
};

type BenchGlobals = typeof globalThis & { __benchSpawns?: string[]; __benchConfined?: boolean };
const g = globalThis as BenchGlobals;
g.__benchSpawns = [];
const spawnCount = (): number => g.__benchSpawns?.length ?? 0;
g.__benchConfined = false;

// Point the runtime paths at the bench bundle, let the bench pick the holder admission, and count process spawns.
Bun.plugin({
  name: "bench-webuse-code-mode",
  setup(build) {
    build.onLoad({ filter: /src\/main\/main-paths\.ts$/ }, () => ({
      loader: "ts",
      contents: [
        `import { resolve } from "node:path";`,
        `export { resolveRuntimePathsFromModuleUrl } from "./runtime-paths.js";`,
        `export const mainDir = ${JSON.stringify(mainDir)};`,
        `export const projectRoot = ${JSON.stringify(repo)};`,
        `export function runtimeAssetPath(...segments: string[]): string { return resolve(${JSON.stringify(root)}, ...segments); }`,
      ].join("\n"),
    }));
    build.onLoad({ filter: /src\/main\/browser\/browser-code-holder-admission\.ts$/ }, () => ({
      loader: "ts",
      contents: [
        `export type BrowserCodeHolderUnavailableReason = "offline-holder-inactive";`,
        `export function browserCodeHolderUnavailableReason(): BrowserCodeHolderUnavailableReason | undefined {`,
        `  return (globalThis as { __benchConfined?: boolean }).__benchConfined ? undefined : "offline-holder-inactive";`,
        `}`,
      ].join("\n"),
    }));
    build.onLoad({ filter: /src\/main\/managed-child-processes\.ts$/ }, async (args) => {
      const source = await Bun.file(args.path).text();
      const importLine = /import \{ spawn, ([^}]*)\} from "node:child_process";\n/u;
      if (!importLine.test(source)) throw new Error("bench: managed-child-processes spawn import changed; update the spawn counter");
      return {
        loader: "ts",
        contents: source.replace(importLine, (_line, rest: string) => [
          `import { spawn as benchRealSpawn, ${rest}} from "node:child_process";`,
          `const spawn = ((...spawnArgs: Parameters<typeof benchRealSpawn>) => {`,
          `  ((globalThis as { __benchSpawns?: string[] }).__benchSpawns ??= []).push(String(spawnArgs[0]));`,
          `  return (benchRealSpawn as (...a: unknown[]) => ReturnType<typeof benchRealSpawn>)(...spawnArgs);`,
          `}) as typeof benchRealSpawn;`,
          ``,
        ].join("\n")),
      };
    });
  },
});

const { buildBrowserCodeSandboxChild } = await import("../../src/__tests__/support/browser-code-sandbox-bundle.js");
await buildBrowserCodeSandboxChild(mainDir);

const { runBrowserCodeInChild } = await import("../../src/main/browser/browser-code-sandbox-process.js");
const { createBrowserTools } = await import("../../src/tools/browser-tools.js");
const { fenceBrowserReadContent } = await import("../../src/tools/browser-tools-execute.js");
const { browserWorkflowGuidance } = await import("../../src/tools/browser-code-reference.js");
const { estimateTokens } = await import("../../src/shared/token-estimate.js");
const { setLocale, getLocale } = await import("../../src/i18n/index.js");
const { loadLocaleMessages } = await import("../../src/i18n/messages/index.js");
await loadLocaleMessages("ko");
const { endSessionScopedPermissions } = await import("../../src/permissions/session-scope-end.js");

// Fixed synthetic scripts: a form fill (14 calls) like task T1, and a one-call read like a follow-up check.
function seededValues(seed: number, count: number): string[] {
  let state = seed >>> 0;
  return Array.from({ length: count }, () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return `v${(state % 100_000).toString(36)}`;
  });
}
const FORM_VALUES = seededValues(SEED, 10);
const FORM_SCRIPT = [
  `const opened = await browser.tabNew({ url: ${JSON.stringify(PAGE_URL)} });`,
  `const tabId = opened.header.tabId;`,
  `await browser.snapshot({ tabId, interactive: true });`,
  ...FORM_VALUES.map((value, index) => `await browser.type({ tabId, ref: "e${index + 1}", text: ${JSON.stringify(value)} });`),
  `await browser.click({ tabId, ref: "e11" });`,
  `const text = await browser.readText({ tabId });`,
  `return { tabId, length: text.body.length };`,
].join("\n");
const READ_SCRIPT = `const text = await browser.readText({ tabId: "tab-1" }); return text.body.slice(0, 40);`;
const SCRIPTS = [FORM_SCRIPT, READ_SCRIPT, READ_SCRIPT, FORM_SCRIPT, READ_SCRIPT];

const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

function quantile(sorted: number[], q: number): number {
  if (sorted.length === 0) return Number.NaN;
  return sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)] ?? Number.NaN;
}
function stats(values: number[]): { median: number; p90: number; n: number } {
  const sorted = [...values].sort((a, b) => a - b);
  return { median: Math.round(quantile(sorted, 0.5) * 10) / 10, p90: Math.round(quantile(sorted, 0.9) * 10) / 10, n: sorted.length };
}

const pageResult = fenceBrowserReadContent({ tabId: "tab-1", url: PAGE_URL, title: "Bench form" }, "Bench page body ".repeat(20));

// --- description leg ----------------------------------------------------------------------------------------------
const benchTab = { windowId: 1, guest: { id: 7, getURL: () => PAGE_URL, isDestroyed: () => false } };
const deps = {
  windowIdForHostedSession: (sessionId: string) => sessionId === SESSION_ID ? 1 : null,
  liveOriginSessionId: () => undefined,
  opensAgentTabs: () => true,
  pickUploadFiles: async () => null,
  loadActions: async () => ({
    capturePreview: async () => {
      if (PREVIEW_FAKE_MS > 0) await sleep(PREVIEW_FAKE_MS);
      return undefined;
    },
  }),
  tabs: {
    tabActionAccess: () => undefined,
    workingBrowserTab: () => ({ ok: false, error: "no working tab" }),
    defaultBrowserTab: () => ({ ok: false, error: "no default tab" }),
    liveTabInWindow: () => benchTab,
  },
} as unknown as Parameters<typeof createBrowserTools>[0];

function definitionSize(tool: { name: string; description: string; inputSchema?: unknown; jsonSchema?: unknown }) {
  const definition = JSON.stringify({ name: tool.name, description: tool.description, input_schema: tool.inputSchema ?? tool.jsonSchema });
  return { bytes: Buffer.byteLength(definition, "utf8"), descriptionBytes: Buffer.byteLength(tool.description, "utf8"), tokens: estimateTokens(definition) };
}

const previousLocale = getLocale();
const description: Record<string, unknown> = {};
for (const locale of ["en", "ko"] as const) {
  setLocale(locale);
  const tools = createBrowserTools(deps) as unknown as Array<{ name: string; description: string; inputSchema?: unknown; jsonSchema?: unknown }>;
  const sizes = Object.fromEntries(tools.map((tool) => [tool.name, definitionSize(tool)]));
  const guidance = browserWorkflowGuidance();
  description[locale] = {
    tools: sizes,
    toolsTotalBytes: Object.values(sizes).reduce((sum, size) => sum + size.bytes, 0),
    toolsTotalTokens: Object.values(sizes).reduce((sum, size) => sum + size.tokens, 0),
    guidanceBytes: Buffer.byteLength(guidance, "utf8"),
    guidanceTokens: estimateTokens(guidance),
    // A description that changes between calls breaks the prompt cache: build it twice and compare.
    stable: JSON.stringify((createBrowserTools(deps) as unknown as Array<{ description: string }>).map((tool) => tool.description))
      === JSON.stringify(tools.map((tool) => tool.description)),
  };
}
setLocale(previousLocale);
const executeTool = (createBrowserTools(deps) as unknown as Array<{ name: string; execute: (raw: unknown, ctx: unknown) => Promise<{ output: string; isError: boolean }> }>)
  .find((tool) => tool.name === "browser_execute");
if (!executeTool) throw new Error("browser_execute is missing");
const runExecute = executeTool.execute;

// --- routes -----------------------------------------------------------------------------------------------------
interface RouteSetup { release(): Promise<void> }

async function setupSeatbelt(): Promise<RouteSetup | string> {
  if (process.platform !== "darwin") return "the Seatbelt holder exists only on macOS";
  const { isContainerHolderRouteEnabled } = await import("../../src/shared/container-platform.js");
  if (!isContainerHolderRouteEnabled("darwin")) return "the macOS holder route is off in this build";
  const base = realpathSync.native(mkdtempSync(join("/private/tmp", "ave-bench-holder-")));
  process.env.AVE_TEST_SANDBOX_BASE = base;
  const { currentMxcRuntimeHost, establishMxcRuntimeRoot, _forgetMxcRuntimeRootForTest } = await import("../../src/permissions/mxc-runtime-root.js");
  const { startEgressRelayService, stopEgressRelayService } = await import("../../src/permissions/egress-relay/relay.js");
  const { verifyHolderSweepHelper } = await import("../../src/permissions/holder-label-sweep.js");
  const { setMacHolderCapability } = await import("../../src/permissions/sandbox-capability.js");
  const { __setProvenSeatbeltHolderRouteForTest } = await import("../../src/permissions/seatbelt-holder-boot.js");
  const { closeHeldHolderLeases, measureSeatbeltHolderLaunchers } = await import("../../src/permissions/seatbelt-holder-launch.js");
  const cache = currentMxcRuntimeHost().cacheHome;
  try {
    establishMxcRuntimeRoot();
    const helper = verifyHolderSweepHelper(join(repo, "resources"));
    const launchers = measureSeatbeltHolderLaunchers();
    startEgressRelayService({ ask: async () => false });
    __setProvenSeatbeltHolderRouteForTest({ helper, launchers });
    setMacHolderCapability({ state: "ready" });
  } catch (error) {
    _forgetMxcRuntimeRootForTest(cache);
    rmSync(base, { recursive: true, force: true });
    return `the holder route could not be set up (${error instanceof Error ? error.message : String(error)}); run bun run test:prepare`;
  }
  return {
    release: async () => {
      await closeHeldHolderLeases();
      await stopEgressRelayService();
      __setProvenSeatbeltHolderRouteForTest(undefined);
      setMacHolderCapability({ state: "unavailable", reason: "bench finished" } as never);
      _forgetMxcRuntimeRootForTest(cache);
      rmSync(base, { recursive: true, force: true });
    },
  };
}

async function phaseRun(script: string) {
  let confinedAt = 0;
  let firstCallAt = 0;
  let lastCallEnd = 0;
  let innerMs = 0;
  let confinement = "";
  const spawnsBefore = spawnCount();
  const started = performance.now();
  await runBrowserCodeInChild({
    code: script,
    onConfinement: (value) => { confinedAt = performance.now(); confinement = value; },
    dispatch: async () => {
      const callStart = performance.now();
      if (firstCallAt === 0) firstCallAt = callStart;
      await sleep(INNER_CALL_MS);
      lastCallEnd = performance.now();
      innerMs += lastCallEnd - callStart;
      return { ok: true as const, result: { ok: true, isError: false, header: { tabId: "tab-1", url: PAGE_URL }, body: "x", raw: "", hasImage: false } };
    },
  });
  const ended = performance.now();
  return {
    confinement,
    spawnMs: confinedAt - started,
    bootMs: firstCallAt - confinedAt,
    innerMs,
    tailMs: ended - lastCallEnd,
    totalMs: ended - started,
    spawns: spawnCount() - spawnsBefore,
  };
}

async function toolSequence() {
  const executes: Array<{ wallMs: number; innerMs: number; overheadMs: number; isError: boolean }> = [];
  const spawnsBefore = spawnCount();
  for (const [index, script] of SCRIPTS.entries()) {
    if (index > 0) await sleep(GAP_MS);
    let innerMs = 0;
    const ctx = {
      metadata: { sessionId: SESSION_ID },
      runBrowserCodeCall: async (_tool: string, _args: unknown, _signal?: AbortSignal, onActing?: () => void) => {
        const callStart = performance.now();
        onActing?.();
        await sleep(INNER_CALL_MS);
        innerMs += performance.now() - callStart;
        return { content: pageResult, isError: false };
      },
    };
    const started = performance.now();
    const result = await runExecute({ code: script }, ctx);
    const wallMs = performance.now() - started;
    if (result.isError) throw new Error(`bench execute failed: ${result.output.slice(0, 300)}`);
    executes.push({ wallMs, innerMs, overheadMs: wallMs - innerMs, isError: result.isError });
  }
  const spawns = spawnCount() - spawnsBefore;
  return { executes, spawns };
}

async function measureRoute(route: "none" | "seatbelt") {
  let setup: RouteSetup | undefined;
  if (route === "seatbelt") {
    const ready = await setupSeatbelt();
    if (typeof ready === "string") return { route, unmeasured: ready };
    setup = ready;
  }
  g.__benchConfined = route === "seatbelt";
  try {
    const phases: Array<Awaited<ReturnType<typeof phaseRun>>> = [];
    for (let i = 0; i < WARMUP + iterations; i += 1) {
      const run = await phaseRun(FORM_SCRIPT);
      if (i >= WARMUP) phases.push(run);
    }
    const firstOverhead: number[] = [];
    const laterOverhead: number[] = [];
    const sequenceOverhead: number[] = [];
    const spawnsPerExecute: number[] = [];
    for (let i = 0; i < WARMUP + iterations; i += 1) {
      const sequence = await toolSequence();
      // End the session between sequences, so every sequence starts as a fresh conversation would.
      endSessionScopedPermissions(SESSION_ID, undefined);
      await sleep(200);
      if (i < WARMUP) continue;
      firstOverhead.push(sequence.executes[0]?.overheadMs ?? Number.NaN);
      laterOverhead.push(...sequence.executes.slice(1).map((execute) => execute.overheadMs));
      sequenceOverhead.push(sequence.executes.reduce((sum, execute) => sum + execute.overheadMs, 0));
      spawnsPerExecute.push(sequence.spawns / SCRIPTS.length);
    }
    return {
      route,
      confinement: phases[0]?.confinement,
      phases: {
        spawnMs: stats(phases.map((run) => run.spawnMs)),
        bootMs: stats(phases.map((run) => run.bootMs)),
        innerMs: stats(phases.map((run) => run.innerMs)),
        tailMs: stats(phases.map((run) => run.tailMs)),
        totalMs: stats(phases.map((run) => run.totalMs)),
        spawnsPerRun: stats(phases.map((run) => run.spawns)),
      },
      tool: {
        firstExecuteOverheadMs: stats(firstOverhead),
        laterExecuteOverheadMs: stats(laterOverhead),
        sequenceOverheadMs: stats(sequenceOverhead),
        spawnsPerExecute: stats(spawnsPerExecute),
      },
    };
  } finally {
    g.__benchConfined = false;
    await setup?.release();
  }
}

const loadBefore = loadavg()[0];
const routes = routeArg === "all" ? (["none", "seatbelt"] as const) : ([routeArg] as const);
const results = [];
for (const route of routes) results.push(await measureRoute(route));
const report = {
  bench: "webuse-code-mode",
  host: `${process.platform}-${process.arch}`,
  load1: { before: Math.round(loadBefore * 10) / 10, after: Math.round(loadavg()[0] * 10) / 10 },
  config: { warmup: WARMUP, iterations, sequence: SCRIPTS.length, gapMs: GAP_MS, innerCallMs: INNER_CALL_MS, previewFakeMs: PREVIEW_FAKE_MS, seed: SEED },
  description,
  routes: results,
};
rmSync(root, { recursive: true, force: true });

if (asJson) {
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
} else {
  console.log(`webuse code mode bench (${report.host}, load1 ${report.load1.before} → ${report.load1.after})`);
  for (const [locale, sizes] of Object.entries(description)) console.log(`description ${locale}: ${JSON.stringify(sizes)}`);
  for (const route of results) console.log(JSON.stringify(route));
}
process.exit(0);
