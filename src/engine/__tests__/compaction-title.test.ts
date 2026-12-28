import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { DEFAULT_SETTINGS } from "../../data/settings-defaults.js";
import { MemoryManager } from "../../memory/memory-manager.js";
import { MemoryReviewerService } from "../../memory/memory-reviewer-service.js";
import { getLlmVendorSettings } from "../../shared/llm-vendor-defaults.js";
import { ConversationLoop, type ConversationLoopDeps } from "../conversation-loop.js";
import type { GenericMessage } from "../llm/types.js";
import { SUMMARY_TEMPLATE_HEADERS_V1 } from "../structured-compact.js";
import { makeConversationLoopDeps, makeConversationLoopMemoryManager } from "./conversation-loop-test-helpers.js";
import { answeredModelList } from "../../shared/__tests__/fake-llm-settings.js";

const dirs: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) await cleanupTmpDir(dir);
});

// Compaction rewrites the transcript as [boundary, kept tail], so the first request leaves the file. An untitled conversation keeps
// the title its first request gave it, through this and every later compaction.
it("keeps an untitled conversation's first-request title through real compactions", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ave-compaction-title-"));
  dirs.push(dir);
  const real = new MemoryManager({ aveDir: dir });
  const history: GenericMessage[] = Array.from({ length: 40 }, (_, index) => ({
    role: index % 2 === 0 ? "user" : "assistant",
    content: index === 0 ? "결제 버그 고치기" : `message ${index} ${"x".repeat(200)}`,
  }));
  const memoryManager = { ...makeConversationLoopMemoryManager(history), sessions: real.sessions } as unknown as ConversationLoopDeps["memoryManager"];
  const deps = makeConversationLoopDeps({ memoryManager, memoryReviewer: new MemoryReviewerService({ resolveActiveChatOneShot: () => null }) });
  const llm = structuredClone(DEFAULT_SETTINGS.llm);
  llm.provider = "claude";
  llm.vendors.claude = { ...getLlmVendorSettings(llm.vendors, "claude"), model: "chat-model", contextWindow: 4_096 };
  llm.modelListCache = answeredModelList("claude", undefined, undefined, "chat-model");
  const get = deps.settingsService.get.bind(deps.settingsService);
  deps.settingsService = { ...deps.settingsService, get: (key: string) => key === "llm" ? llm : get(key as never) } as ConversationLoopDeps["settingsService"];
  const loop = new ConversationLoop(deps);
  loop.provider = { vendor: "claude", async *streamTurn() { yield { type: "message_complete", stopReason: "end_turn" }; } };
  loop.history.restore(history);
  await real.sessions.saveSession(loop.sessionId, history);
  vi.spyOn(loop, "generateCompactionText").mockResolvedValue(SUMMARY_TEMPLATE_HEADERS_V1.map((header) => `## ${header}\nsummary`).join("\n\n"));
  expect(real.sessions.getSessionListEntry(loop.sessionId)?.title).toBe("결제 버그 고치기");

  const save = vi.spyOn(real.sessions, "saveSession");
  async function compactAndCheckTitle(compactNum: number) {
    await expect(loop.manualCompact({})).resolves.toMatchObject({ compacted: true });
    // The command returns before the transcript write settles. Wait for this
    // particular write so a previous boundary cannot satisfy the second check.
    expect(save).toHaveBeenCalledTimes(compactNum);
    await save.mock.results[compactNum - 1]?.value;
    const stored = real.sessions.loadSession(loop.sessionId) as GenericMessage[] | null;
    expect(stored?.filter(message => message.meta?.compactBoundary)).toMatchObject([{ meta: { compactNum } }]);
    expect(stored?.some(message => message.content === "결제 버그 고치기")).toBe(false);
    expect(real.sessions.getSessionListEntry(loop.sessionId)?.title).toBe("결제 버그 고치기");
  }

  await compactAndCheckTitle(1);
  loop.history.restore([...loop.history.getMessages(), ...history.slice(1)]);
  await compactAndCheckTitle(2);
  expect(loop.compactNum).toBe(2);
  real.sessions.closeSearchIndex();
});
