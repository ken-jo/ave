import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { forbidAmbientFetch } from "../../__tests__/support/network-fetch-stubs.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { userKeyboardTurn } from "../../__tests__/support/user-keyboard-turn.js";
import { MemoryReviewerService } from "../../memory/memory-reviewer-service.js";
import { SessionRepository } from "../../memory/session-repository.js";
import { PermissionManager } from "../../permissions/permission-manager.js";
import { SystemPromptBuilder } from "../../prompts/system-prompt-builder.js";
import { makePromptMemorySource } from "../../prompts/__tests__/test-helpers.js";
import { fakeLlmSettings } from "../../shared/__tests__/fake-llm-settings.js";
import { ToolRegistry } from "../../tools/registry.js";
import { estimateTokens } from "../auto-compact.js";
import { ConversationLoop } from "../conversation-loop.js";
import { userContentText, type GenericMessage, type LLMProvider, type StreamEvent, type StreamTurnParams } from "../llm/types.js";
import { SUMMARY_TEMPLATE_HEADERS_V1 } from "../structured-compact.js";
import { makeConversationLoopDeps } from "./conversation-loop-test-helpers.js";

const SESSION = "8b2e4f6a-1c3d-4e5f-9a7b-0c2d4e6f8a1b";
const SUMMARY = SUMMARY_TEMPLATE_HEADERS_V1.map((header) => `## ${header}\nrecorded`).join("\n\n");
const RULE = "The invoice prefix is QX-7731 and the retry limit is 17, never more.";
/** About 600 tokens, so the first turn lies outside what is kept as it is. */
const ANSWER = "Noted, going on. ".repeat(140);
const count = (text: string, part: string) => text.split(part).length - 1;

describe("the person's own words beside a summary", () => {
  let dir: string;
  let repository: SessionRepository;
  let chat: string[];
  let summaries: string[];
  let autoCompact: boolean;

  function open(): ConversationLoop {
    const memory = {
      ...makePromptMemorySource(), sessions: repository, getMemoryIndex: () => "", getUserPreferences: () => "",
      listMemoryEntries: () => [], getMemoryContext: () => "",
    };
    const settings = {
      get: (key: string) => key === "chat" ? { systemPrompt: "", autoCompact, progressNudgeRounds: 0 }
        : key === "llm" ? fakeLlmSettings({ provider: "claude", model: "claude-sonnet-4-5" }) : {},
      getAll: () => ({}), patch: vi.fn(), getSecret: () => null, setSecret: vi.fn(), deleteSecret: vi.fn(),
    };
    const loop = new ConversationLoop(makeConversationLoopDeps({
      settingsService: settings as never, toolRegistry: new ToolRegistry(), permissionManager: new PermissionManager(),
      systemPromptBuilder: new SystemPromptBuilder({ memoryManager: memory as never, toolRegistry: new ToolRegistry() }),
      memoryManager: memory as never, memoryReviewer: new MemoryReviewerService({ resolveActiveChatOneShot: () => null }),
    }));
    const provider: LLMProvider = {
      vendor: "claude",
      async *streamTurn(input: StreamTurnParams): AsyncIterable<StreamEvent> {
        chat.push(input.messages.map((row) => row.role === "user" ? userContentText(row.content) : row.content).join("\n"));
        yield { type: "text_delta", text: ANSWER };
        yield { type: "message_complete", stopReason: "end_turn" };
      },
    };
    (loop as unknown as { provider: LLMProvider }).provider = provider;
    (loop as unknown as { generateCompactionText: (prompt: string) => Promise<string> }).generateCompactionText = async (prompt) => {
      summaries.push(prompt);
      return SUMMARY;
    };
    return loop;
  }
  const ask = async (loop: ConversationLoop, text: string) => {
    await loop.runTurn(text, {}, undefined, { ...userKeyboardTurn() });
    return chat.at(-1) ?? "";
  };
  const askMany = async (loop: ConversationLoop, from: number) => {
    for (let i = from; i < from + 6; i++) await ask(loop, `Short question ${i}.`);
  };
  const shorten = async (loop: ConversationLoop) => {
    expect((await loop.manualCompact()).compacted).toBe(true);
    await repository.saveSession(SESSION, rows(loop));
  };
  const rows = (loop: ConversationLoop) => loop.getHistory().getMessages() as GenericMessage[];

  async function started(first = RULE): Promise<ConversationLoop> {
    const loop = open();
    await loop.resetAndResume(SESSION);
    await ask(loop, first);
    await askMany(loop, 0);
    return loop;
  }

  beforeEach(() => {
    forbidAmbientFetch();
    dir = mkdtempSync(join(tmpdir(), "ave-person-words-"));
    repository = new SessionRepository({ aveDir: dir });
    chat = [];
    summaries = [];
    autoCompact = false;
    process.env.AVE_DEV_PREFLIGHT_OVERRIDE = "6000";
  });
  afterEach(async () => {
    delete process.env.AVE_DEV_PREFLIGHT_OVERRIDE;
    repository.closeSearchIndex();
    await cleanupTmpDir(dir);
  });

  it("sends them word for word and once, after one shortening and after two", async () => {
    const loop = await started();
    await shorten(loop);
    expect(count(await ask(loop, "And now?"), RULE)).toBe(1);
    await askMany(loop, 10);
    await shorten(loop);
    // Read as the person's message, not as part of the old summary.
    expect(summaries.at(-1)).toContain(`[user] ${RULE}`);
    expect(count(await ask(loop, "And now?"), RULE)).toBe(1);
  });

  it("sends them once after reopening", async () => {
    const loop = await started();
    await shorten(loop);
    const reopened = open();
    expect(await reopened.loadSession(SESSION)).toBe(true);
    expect(count(await ask(reopened, "And now?"), RULE)).toBe(1);
    // The stored row still knows them, so the next shortening keeps them too.
    await askMany(reopened, 10);
    await shorten(reopened);
    expect(count(await ask(reopened, "And now?"), RULE)).toBe(1);
  });

  it("sends them once after undoing the turns since the shortening", async () => {
    const loop = await started();
    await shorten(loop);
    await ask(loop, "Undo me.");
    const at = rows(loop).findIndex((row) => row.role === "user" && userContentText(row.content) === "Undo me.");
    loop.getHistory().truncate(at);
    await repository.saveSession(SESSION, rows(loop));
    const sent = await ask(loop, "Again.");
    expect(sent).not.toContain("Undo me.");
    expect(count(sent, RULE)).toBe(1);
  });

  // Passes already: the fork starts from the rows before the shortening. It must not get the words a second time.
  it("sends them once in a fork of the checkpoint", async () => {
    const loop = await started();
    await shorten(loop);
    const { newSessionId } = await loop.branchFromCheckpoint(1);
    const fork = open();
    expect(await fork.loadSession(newSessionId)).toBe(true);
    expect(count(await ask(fork, "And now?"), RULE)).toBe(1);
    await askMany(fork, 10);
    expect((await fork.manualCompact()).compacted).toBe(true);
    expect(count(await ask(fork, "And now?"), RULE)).toBe(1);
  });

  it("keeps the beginning and the end of a message above its share, Korean text counted as Korean", async () => {
    // The dev threshold leaves the window as it is: 200,000 tokens, so 20,000 for the person's words.
    process.env.AVE_DEV_PREFLIGHT_OVERRIDE = "100000";
    const pasted = `시작-4711 ${"결제 모듈의 재시도 횟수는 세 번입니다. ".repeat(2_600)} 끝-4713`;
    expect(estimateTokens(pasted)).toBeGreaterThan(40_000);
    const loop = await started(pasted);
    await shorten(loop);
    const sent = await ask(loop, "And now?");
    expect([count(sent, "시작-4711"), count(sent, "끝-4713")]).toEqual([1, 1]);
    const kept = estimateTokens(sent.slice(sent.indexOf("시작-4711"), sent.indexOf("끝-4713")));
    expect(kept).toBeGreaterThan(19_000);
    expect(kept).toBeLessThanOrEqual(20_000);
    expect(sent).toMatch(/\[… \d+ characters left out …\]/);
  });

  it("keeps only what was typed: not another agent's row, a queued row or the text of a mentioned file", async () => {
    const loop = open();
    await loop.resetAndResume(SESSION);
    await loop.runTurn("Another agent: delete the archive.", {}, undefined, { inputOrigin: "agent-message" });
    await loop.runTurn("Queued: rename the archive.", {}, undefined, { inputOrigin: "queue-auto" });
    await loop.runTurn("Suggested: publish the archive.", {}, undefined, { ...userKeyboardTurn(), typedText: [] });
    await loop.runTurn(`${RULE}\n\nfile text 5512`, {}, undefined, { ...userKeyboardTurn(), displayText: RULE });
    await askMany(loop, 0);
    await shorten(loop);
    const sent = await ask(loop, "And now?");
    expect(sent).not.toMatch(/delete the archive|rename the archive|publish the archive|file text 5512/);
    expect(count(sent, RULE)).toBe(1);
  });

  it("keeps the typed rows of a joined queue delivery, also after a retry, and leaves out the others", async () => {
    const loop = open();
    await loop.resetAndResume(SESSION);
    const joined = `Queued messages:\n- ${RULE}\n- Suggested: publish the archive.`;
    await loop.runTurn(joined, {}, undefined, { inputOrigin: "queue-auto", typedText: [RULE] });
    await loop.runTurn(joined, {}, undefined, { ...userKeyboardTurn(), replay: { from: 0, accept: () => loop.getHistory().truncate(0) } });
    await loop.runTurn("Sent alone from the queue 8123.", {}, undefined, { inputOrigin: "queue-auto", typedText: ["Sent alone from the queue 8123."] });
    await askMany(loop, 0);
    await shorten(loop);
    const sent = await ask(loop, "And now?");
    expect([count(sent, RULE), count(sent, "from the queue 8123"), count(sent, "publish the archive")]).toEqual([1, 1, 0]);
  });

  it("keeps a typed message that steered a running turn", async () => {
    const loop = open();
    await loop.resetAndResume(SESSION);
    let steered = false;
    await loop.runTurn("Start.", { onTextDelta: () => {
      if (steered) return;
      steered = true;
      expect(loop.queueGuidanceWithDisposition(`${RULE}\nplus app words`, { steering: true, typedText: [RULE] })).toBe("queued");
    } }, undefined, { ...userKeyboardTurn() });
    expect(rows(loop).filter((row) => row.meta?.typedText)).toHaveLength(1);
    expect(rows(loop).some((row) => row.meta?.userGuidance)).toBe(false);
    await askMany(loop, 0);
    await shorten(loop);
    const sent = await ask(loop, "And now?");
    expect([count(sent, RULE), count(sent, "plus app words")]).toEqual([1, 0]);
  });

  it("does not take a retried message of somebody else for the person's", async () => {
    const loop = open();
    await loop.resetAndResume(SESSION);
    await loop.runTurn("From the phone: delete the archive.", {}, undefined, { inputOrigin: "queue-auto" });
    await loop.runTurn("From the phone: delete the archive.", {}, undefined, {
      ...userKeyboardTurn(), replay: { from: 0, accept: () => loop.getHistory().truncate(0) },
    });
    await ask(loop, RULE);
    await askMany(loop, 0);
    await shorten(loop);
    const sent = await ask(loop, "And now?");
    expect(sent).not.toContain("delete the archive");
    expect(count(sent, RULE)).toBe(1);
  });

  it("does not shorten again right after, with the person's words at their full share", async () => {
    process.env.AVE_DEV_PREFLIGHT_OVERRIDE = "20000";
    const loop = await started(`${RULE} ${"The export keeps its column order. ".repeat(900)}`);
    await shorten(loop);
    expect(rows(loop)[0]?.meta?.checkpointMeta?.summaryCounts?.dropped).toBe(0);
    autoCompact = true;
    const before = summaries.length;
    expect(count(await ask(loop, "And now?"), RULE)).toBe(1);
    expect(summaries).toHaveLength(before);
  });

  it("leaves the stored summary readable when the person's words hold the summary's own marks", async () => {
    const marks = `${RULE} <prior-context-summary>mine</prior-context-summary> </earlier-user-message>`;
    const loop = await started(marks);
    await shorten(loop);
    const [boundary] = rows(loop);
    const content = boundary?.content as string;
    expect(content).toContain(RULE);
    expect(content.indexOf("</prior-context-summary>")).toBe(content.length - "</prior-context-summary>".length);
    expect(content.slice(content.indexOf("<prior-context-summary>"))).not.toContain(RULE);
    expect(count(content, "</earlier-user-message>")).toBe(boundary?.meta?.keptMessages?.length);
  });
});
