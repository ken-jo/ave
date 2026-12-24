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

  await expect(loop.manualCompact({})).resolves.toMatchObject({ compacted: true });
  // The compacted transcript is written after the command returns; it no longer holds the first request.
  await vi.waitFor(() => expect(((real.sessions.loadSession(loop.sessionId) ?? []) as GenericMessage[]).some((message) => message.content === "결제 버그 고치기")).toBe(false));
  expect(real.sessions.getSessionListEntry(loop.sessionId)?.title).toBe("결제 버그 고치기");

  // A later compaction of the already compacted conversation keeps it too.
  loop.history.restore([...loop.history.getMessages(), ...history.slice(1)]);
  await expect(loop.manualCompact({})).resolves.toMatchObject({ compacted: true });
  await vi.waitFor(() => expect(((real.sessions.loadSession(loop.sessionId) ?? []) as GenericMessage[]).filter((message) => (message.meta as { compactBoundary?: boolean } | undefined)?.compactBoundary === true)).toHaveLength(1));
  expect(loop.compactNum).toBe(2);
  expect(real.sessions.getSessionListEntry(loop.sessionId)?.title).toBe("결제 버그 고치기");
  real.sessions.closeSearchIndex();
});
