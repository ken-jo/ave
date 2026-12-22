/** Run with bun scripts/perf/bench-turn-repeated-work.ts --json. Includes transcript durability and search.
 * The provider, shell output and card answers are scripted. All file edits stay inside the fixture.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { WebContents } from "electron";
import type { ApprovalRequest } from "../../src/permissions/approval-gate.js";
import type { StreamEvent } from "../../src/engine/llm/types.js";

const root = mkdtempSync(join(tmpdir(), "ave-rounds-"));
const home = join(root, "home");
const ave = join(home, ".ave");
const project = join(home, "work", "alpha");
const file = join(project, "model.ts");
Object.assign(process.env, { HOME: home, AVE_HOME: ave, LOG_LEVEL: "warn", AVE_DEV_PREFLIGHT_OVERRIDE: "350000" });
for (const path of [project, join(ave, "permissions", "project-rules")]) mkdirSync(path, { recursive: true, mode: 0o700 });

const SEED = 20261221;
const id = (n: number) => `00000000-0000-4000-8000-${String(SEED + n).padStart(12, "0")}`;
const sessionId = id(0);
const rows = Array.from({ length: 500 }, (_, i) => [
  { role: "user", content: `Check project module ${i} for changes. ${"Read the configuration and review its dependencies. ".repeat(2)}` },
  { role: "assistant", content: "I will read the current source and check its dependencies.",
    toolCalls: [{ name: "read_file", id: `old${i}`, input: { path: `module${i}.ts` } }] },
  { role: "tool_result", toolUseId: `old${i}`, toolName: "read_file",
    content: "export const build = (config) => normalize(config);\n".repeat(12) + i },
  { role: "assistant", content: `The configuration passed review for module ${i}. ${"Keep the existing interfaces and configuration unchanged. ".repeat(3)}` },
]).flat().map((row, i) => ({ ...row, meta: { messageId: id(i + 1), createdAt: 1770000000000 + i } }));

const calls = Array.from({ length: 30 }, (_, i) => {
  const j = Math.floor(i / 4);
  return [
    { name: "read_file", input: { path: file } },
    { name: "grep_files", input: { pattern: "value", path: project, include: "*.ts" } },
    { name: "bash", input: { command: "echo ready" } },
    { name: "edit_file", input: { path: file, oldText: `value = ${j};`, newText: `value = ${j + 1};` } },
  ][i % 4];
});

// Time the same synchronous entry points on both revisions, without adding probes to the host.
declare const Bun: { plugin(plugin: { name: string; setup(builder: {
  onLoad(options: { filter: RegExp }, load: (args: { path: string }) => { contents: string; loader: "ts" }): void;
}): void }): void };
let totals: number[] = [];
let times = { history: 0, results: 0, schedule: 0, search: 0 };
let counts = { history: 0, results: 0, schedule: 0, search: 0 };
Object.assign(globalThis, {
  measureTurnWork(key: keyof typeof times, run: () => number) {
    const start = performance.now();
    const value = run();
    times[key] += performance.now() - start;
    counts[key]++;
    if (key === "history" || key === "results") totals.push(value);
    return value;
  },
});
Bun.plugin({
  name: "turn-timing",
  setup(builder) {
    builder.onLoad({ filter: /[\\/]src[\\/]engine[\\/]auto-compact\.ts$/ }, ({ path }) => ({
      contents: readFileSync(path, "utf8").replace("export function estimateMessagesTokens(", "function measuredEstimate(")
        + `\nexport function estimateMessagesTokens(messages, route, key = "history") {
          return globalThis.measureTurnWork(key, () => measuredEstimate(messages, route));
        }`,
      loader: "ts",
    }));
    builder.onLoad({ filter: /[\\/]src[\\/]engine[\\/]turn[\\/]tool-exposure\.ts$/ }, ({ path }) => ({
      contents: readFileSync(path, "utf8").replace(
        "estimateMessagesTokens(toolResultMessages)",
        'estimateMessagesTokens(toolResultMessages, undefined, "results")',
      ),
      loader: "ts",
    }));
  },
});

async function main() {
  const { configureHostResources } = await import("../../src/main/host-resources.js");
  const { setAveHomeConfigurationOwner } = await import("../../src/shared/ave-home-configuration-access.js");
  const { ensureAveHomePrivate } = await import("../../src/shared/ave-home.js");
  const { migrateAveHomeConfiguration } = await import("../../src/shared/ave-home-configuration.js");
  const { evaluateAveHomeTrustAtBoot } = await import("../../src/shared/ave-home-trust.js");
  const { writeAuthorityFileAtomicAtPath } = await import("../../src/main/storage/feature-namespace.js");
  const { permissionsFilePath } = await import("../../src/permissions/permissions-store.js");
  const { userApprovalFilePath } = await import("../../src/permissions/user-approval-store.js");
  configureHostResources({ resourcePath: join(process.cwd(), "resources"), isPackaged: false });
  setAveHomeConfigurationOwner({ hasSingleInstanceLock: () => true });
  migrateAveHomeConfiguration(ave, ensureAveHomePrivate(ave));
  evaluateAveHomeTrustAtBoot(ave);
  const stamp = "2026-01-01T00:00:00.000Z";
  const rules = Array.from({ length: 200 }, (_, i) => ({ pattern: `Bash(echo fixture${i})`, action: "allow" }));
  const approvals = Object.fromEntries(rules.map((_, i) => [`builtin:file_write:fixture:${i}`, {
    toolName: "file_write", args: "{}", source: "builtin", decision: "allow", scope: "persistent", createdAt: stamp,
    revokedAt: null, verdictAtApproval: "medium", nlJustification: null,
  }]));
  await writeAuthorityFileAtomicAtPath(permissionsFilePath(), `${JSON.stringify({ version: 1, mode: "allow", rules, updatedAt: stamp })}\n`);
  await writeAuthorityFileAtomicAtPath(userApprovalFilePath(), `${JSON.stringify({ approvals })}\n`);
  const { installModelCatalog } = await import("../../src/shared/model-catalog/active.js");
  installModelCatalog(await (await import("../../src/core/model-catalog/bundled.js")).loadBundledModelCatalog());
  const { ConversationLoop } = await import("../../src/engine/conversation-loop.js");
  const { MemoryReviewerService } = await import("../../src/memory/memory-reviewer-service.js");
  const { ToolRegistry } = await import("../../src/tools/registry.js");
  const { PermissionManager } = await import("../../src/permissions/permission-manager.js");
  const { MemoryManager } = await import("../../src/memory/memory-manager.js");
  const { SystemPromptBuilder } = await import("../../src/prompts/system-prompt-builder.js");
  const { FallbackProvider } = await import("../../src/engine/llm/vercel/fallback-chain.js");
  const { mintUserKeyboardIntent, receiveUserKeyboardIntent } = await import("../../src/shared/keyboard-intent.js");
  const { ApprovalGate } = await import("../../src/permissions/approval-gate.js");
  const { attachApprovalSurface } = await import("../../src/main/approval-surfaces.js");
  const { installApprovalCardPresenters } = await import("../../src/permissions/approval-presentation.js");
  installApprovalCardPresenters((await import("../../src/main/desktop-approval-presentation.js")).desktopApprovalCardPresenters);
  const { BashTool } = await import("../../src/tools/shell-tools.js");
  const { ReadFileTool, GrepFilesTool, EditFileTool } = await import("../../src/tools/file-tools.js");
  const { SettingsService } = await import("../../src/data/settings-store.js");
  const { DEFAULT_SETTINGS } = await import("../../src/data/settings-defaults.js");
  const { PostTurnHookChain } = await import("../../src/hooks/post-turn-hook-chain.js");
  const settings = Object.assign(Object.create(SettingsService.prototype), {
    settings: structuredClone(DEFAULT_SETTINGS), getSecret: () => null, patch: () => {}, setSecret: () => {}, deleteSecret: () => {},
  });
  settings.settings.llm.provider = "claude";
  settings.settings.llm.vendors.claude.model = "claude-sonnet-4-5";
  Object.assign(settings.settings.chat, { autoCompact: true, progressNudgeRounds: 0 });
  const memory = new MemoryManager({ aveDir: ave });
  memory.load();
  const notes = JSON.parse(readFileSync("scripts/perf/fixtures/memory-recall.json", "utf8")).notes;
  for (const note of notes) await memory.saveMemory(note.title, note.content, {
    ...(note.scope === "global" ? {} : { projectRoot: join(home, "work", note.scope), projectName: note.scope }),
    kind: "fact", source: "user",
  }, "user");
  const repo = memory.sessions;
  const pending = new Set<Promise<void>>();
  const save = repo.saveSession.bind(repo);
  repo.saveSession = (...args) => {
    const task = save(...args);
    pending.add(task);
    void task.finally(() => pending.delete(task));
    return task;
  };
  for (const [method, key] of [["listScheduleRunRecords", "schedule"], ["indexSessionForSearch", "search"]] as const) {
    const target = repo as unknown as Record<string, (...args: unknown[]) => unknown>;
    const original = target[method].bind(repo);
    target[method] = (...args) => {
      const start = performance.now();
      const result = original(...args);
      times[key] += performance.now() - start;
      counts[key]++;
      return result;
    };
  }
  const registry = new ToolRegistry();
  const shell = new BashTool();
  Object.defineProperty(shell, "execute", { value: async () => ({ output: "ready\n", isError: false }) });
  for (const tool of [new ReadFileTool(), new GrepFilesTool(), shell, new EditFileTool()]) registry.register(tool);
  const builder = new SystemPromptBuilder({ memoryManager: memory, toolRegistry: registry });
  writeFileSync(join(project, "AGENTS.md"), "Keep tests local.\n");

  async function trial() {
    let answers = 0;
    const attachment = attachApprovalSurface({
      isDestroyed: () => false,
      send: (_channel: string, card: ApprovalRequest) => {
        if (card?.nonce) queueMicrotask(() => {
          const decision = gate.resolveFromDesktopRenderer(card.id, {
            choice: "allow-once", requestId: card.id, nonce: card.nonce, hmac: card.hmac,
          }, attachment.surface);
          if (decision?.choice === "allow-once") answers++;
        });
      },
    } as WebContents, 1);
    const gate = new ApprovalGate(attachment.surface);
    try {
      const sample = await runTurn(gate, attachment.surface);
      if (!answers) throw new Error("No approval reached the registered surface");
      return { ...sample, answers };
    } finally {
      attachment.detach();
    }
  }

  async function runTurn(gate: InstanceType<typeof ApprovalGate>, keyboardSurface: import("../../src/core-protocol/messages.js").CoreSurfaceRef) {
    writeFileSync(file, "export const value = 0;\n");
    await save(sessionId, rows);
    const manager = new PermissionManager(permissionsFilePath());
    await manager.loadRulesFromFile();
    const loop = new ConversationLoop({
      approvalGate: gate, settingsService: settings, systemPromptBuilder: builder, memoryManager: memory,
      postTurnHookChain: new PostTurnHookChain({ memoryManager: memory, settingsService: settings }),
      memoryReviewer: new MemoryReviewerService({ resolveActiveChatOneShot: () => null }),
      toolRegistry: registry, permissionManager: manager,
      skillMemory: { trackTurn: () => {}, recallForCurrentTurn: () => "" },
      getDefaultProject: () => ({ projectRoot: project, projectName: "alpha" }),
      networkFetch: async () => { throw new Error("Unexpected network request"); },
    } as never);
    let round = 0;
    const provider = {
      vendor: "claude",
      async *streamTurn(): AsyncIterable<StreamEvent> {
        const i = round++;
        if (i < calls.length) {
          yield { type: "tool_call", id: `toolu_${i}`, ...calls[i] };
          yield { type: "message_complete", stopReason: "tool_use", usage: { inputTokens: 160000 + i * 80, outputTokens: 20 } };
        } else {
          for (let k = 0; k < 100; k++) yield { type: "text_delta", text: "done " };
          yield { type: "message_complete", stopReason: "end_turn", usage: { inputTokens: 164000, outputTokens: 100 } };
        }
      },
    };
    (loop as unknown as { provider: unknown }).provider = new FallbackProvider(provider as never, [], () => "");
    await loop.loadSession(sessionId);
    await Promise.all(pending);
    const text = "Review the project configuration and update the model value.";
    const record = mintUserKeyboardIntent({ inputOrigin: "user-keyboard", userActivation: true }, sessionId, text, keyboardSurface);
    const intent = receiveUserKeyboardIntent(record, sessionId, text, keyboardSurface);
    let succeeded = 0;
    totals = [];
    times = { history: 0, results: 0, schedule: 0, search: 0 };
    counts = { ...times };
    const start = performance.now();
    await loop.runTurn(text, {
      onToolEnd: (_name, _output, error) => { if (!error) succeeded++; },
    }, undefined, { inputOrigin: "user-keyboard", userKeyboardIntent: intent } as never);
    await Promise.all(pending);
    const wall = performance.now() - start;
    if (round !== 31 || succeeded !== 30 || repo.loadSession(sessionId)?.length !== 2062 ||
      !repo.searchSessions("dependencies").length || counts.history !== 35 || counts.results !== 31 ||
      !readFileSync(file, "utf8").includes("value = 7;")) {
      throw new Error(JSON.stringify({ round, succeeded, counts, tokens: totals[0], hits: repo.searchSessions("dependencies").length }));
    }
    return { ms: { ...times, estimates: times.history + times.results, wall }, counts: { ...counts }, totals: [...totals] };
  }
  await trial();
  const samples: Awaited<ReturnType<typeof trial>>[] = [];
  for (let i = 0; i < 7; i++) samples.push(await trial());
  repo.closeSearchIndex();
  const ms = Object.fromEntries(Object.keys(samples[0].ms).map((key) => {
    const sorted = samples.map((sample) => sample.ms[key as keyof typeof sample.ms]).sort((a, b) => a - b);
    return [key, { median: sorted[3], p90: sorted[6] }];
  }));
  console.log(JSON.stringify({ seed: SEED, ms, samples }, null, process.argv.includes("--json") ? 0 : 2));
}

try {
  await main();
} finally {
  rmSync(root, { recursive: true, force: true });
}
