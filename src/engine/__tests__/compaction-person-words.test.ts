import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { forbidAmbientFetch } from "../../__tests__/support/network-fetch-stubs.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { userKeyboardTurn } from "../../__tests__/support/user-keyboard-turn.js";
import { UnsearchedSessionRepository } from "../../__tests__/support/unsearched-session-repository.js";
import { MemoryReviewerService } from "../../memory/memory-reviewer-service.js";
import type { SessionRepository } from "../../memory/session-repository.js";
import { PermissionManager } from "../../permissions/permission-manager.js";
import { SystemPromptBuilder } from "../../prompts/system-prompt-builder.js";
import { makePromptMemorySource } from "../../prompts/__tests__/test-helpers.js";
import { aveHome } from "../../shared/ave-home.js";
import { fakeLlmSettings } from "../../shared/__tests__/fake-llm-settings.js";
import { ToolRegistry } from "../../tools/registry.js";
import { estimateTokens } from "../auto-compact.js";
import { ConversationLoop } from "../conversation-loop.js";
import { userContentText, type GenericMessage, type LLMProvider, type StreamEvent, type StreamTurnParams } from "../llm/types.js";
import { compactWithBoundary, SUMMARY_TEMPLATE_HEADERS_V1 } from "../structured-compact.js";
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
  let answer: string;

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
        yield { type: "text_delta", text: answer };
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
    await repository.saveSession(loop.getSessionId(), rows(loop));
  };
  const rows = (loop: ConversationLoop) => loop.getHistory().getMessages() as GenericMessage[];

  /** The conversation opened again as `stored`: several cases go on from one start. */
  async function reopened(session: string, stored: GenericMessage[]): Promise<ConversationLoop> {
    await repository.saveSession(session, stored);
    const loop = open();
    expect(await loop.loadSession(session)).toBe(true);
    return loop;
  }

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
    repository = new UnsearchedSessionRepository({ aveDir: dir });
    chat = [];
    summaries = [];
    autoCompact = false;
    answer = ANSWER;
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
    expect(await reopened.loadSession(loop.getSessionId())).toBe(true);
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
    await repository.saveSession(loop.getSessionId(), rows(loop));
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
    // Without the pause after a shortening, so only the size decides.
    loop.compactionHold = undefined;
    expect(count(await ask(loop, "And now?"), RULE)).toBe(1);
    expect(summaries).toHaveLength(before);
  });

  describe("a paste above the size of one row, among the newest turns", () => {
    const FACTS = ["begin QX-7731", "middle heron-42", "end 137"];
    const SPEC = Array.from({ length: 1_500 }, (_, i) => i === 3 ? FACTS[0] : i === 750 ? FACTS[1] : i === 1_497 ? FACTS[2]
      : `Rule ${i}: the exporter writes the columns in the order of the table and leaves empty cells empty.`).join("\n");
    /** About 10,000 tokens: a few of these push the paste out of what stays as it is. */
    const LONG = "The import runs before the export. ".repeat(1_400);
    const NOTE = "lines truncated, full content saved to";
    const facts = (text: string | undefined) => FACTS.map((fact) => count(text ?? "", fact));
    const pasteRow = (loop: ConversationLoop) => rows(loop).find((row) => row.role === "user" && userContentText(row.content).includes(FACTS[2] ?? ""));
    const archive = (session: string) => join(aveHome(), "sessions", session, "truncated");

    /** The paste stands behind the first shortening as the app's preview, and enough follows to shorten again. */
    async function shortened(): Promise<ConversationLoop> {
      process.env.AVE_DEV_PREFLIGHT_OVERRIDE = "100000";
      expect(estimateTokens(SPEC)).toBeGreaterThan(30_000);
      summaries = [];
      answer = LONG;
      const loop = await started();
      answer = ANSWER;
      await ask(loop, SPEC);
      await shorten(loop);
      expect(summaries).toHaveLength(1);
      expect(facts(summaries[0])).toEqual([0, 0, 0]);
      const row = pasteRow(loop);
      expect(row?.content).toContain(NOTE);
      expect(row?.meta?.typedByUser).toBeUndefined();
      return loop;
    }
    async function again(loop: ConversationLoop): Promise<string> {
      answer = LONG;
      await askMany(loop, 10);
      await shorten(loop);
      return summaries.at(-1) ?? "";
    }
    const keptTexts = (loop: ConversationLoop) => (rows(loop)[0]?.meta?.keptMessages ?? []).map(({ text }) => text).join("\n");

    it("is read whole by the next shortening, also after reopening", async () => {
      const first = await shortened();
      const stored = structuredClone(rows(first));
      for (const reopen of [false, true]) {
        const loop = reopen ? await reopened(first.getSessionId(), stored) : first;
        const summary = await again(loop);
        expect(facts(summary)).toEqual([1, 1, 1]);
        expect(summary).not.toContain(NOTE);
        const kept = keptTexts(loop);
        expect(kept).not.toContain(NOTE);
        // Above its share the paste keeps its beginning and end; the middle lives on in the summary.
        expect(facts(kept)).toEqual([1, 0, 1]);
        expect(facts(await ask(loop, "And now?"))).toEqual([1, 0, 1]);
      }
    }, 60_000);

    it("goes whole behind a summary request that starts with the chat's own prefix", async () => {
      const loop = await shortened();
      const history = rows(loop);
      const requests: string[] = [];
      const id = pasteRow(loop)?.meta?.messageId;
      await compactWithBoundary({
        messages: [...history, ...["one", "two"].map((id): GenericMessage => ({ role: "user", content: `Next ${id}.`, meta: { messageId: id } }))],
        buildProviderMessages: (messages) => messages, preserveRecentTokens: 1, preserveRecentTurns: 1, compactNum: 2,
        prefixCheckedThinking: true, sessionId: loop.getSessionId(), preflightTokens: 100_000, contextWindow: 200_000, wireRoute: { imageRoute: { kind: "openai" } },
        memoryReviewer: { review: async (_task, prompt) => { requests.push(prompt); return SUMMARY; } },
        cachedPrefix: {
          coveredKeys: new Set(history.map((row) => `id:${row.meta?.messageId}`)), prefixTokens: 10_000, maxInputTokens: 180_000, request: {} as never,
        },
      });
      expect(id).toBeDefined();
      expect(requests).toHaveLength(1);
      expect(facts(requests[0])).toEqual([1, 1, 1]);
    });

    it("stays unread and out of the person's words where its archive is gone, changed or not this conversation's", async () => {
      // Each on top of the one before.
      const damage: Array<(folder: string, stored: GenericMessage[]) => void> = [
        (folder, stored) => {
          writeFileSync(join(folder, "..", "other.txt"), SPEC);
          for (const { meta } of stored) if (meta?.archivedText) meta.archivedText.file = "../other.txt";
        },
        (folder) => { for (const name of readdirSync(folder)) writeFileSync(join(folder, name), SPEC.replace("heron-42", "heron-43")); },
        (folder) => rmSync(folder, { recursive: true }),
      ];
      const first = await shortened();
      const session = first.getSessionId();
      const before = structuredClone(rows(first));
      expect(readdirSync(archive(session)).filter((name) => name.endsWith(".txt"))).toHaveLength(1);
      for (const harm of damage) {
        const stored = structuredClone(before);
        harm(archive(session), stored);
        const loop = await reopened(session, stored);
        const summary = await again(loop);
        expect(facts(summary)).toEqual([0, 0, 1]);
        expect(summary).toContain("could not be read");
        expect(keptTexts(loop)).not.toContain(FACTS[2]);
        expect(keptTexts(loop)).toContain(RULE);
      }
    }, 60_000);

    it("stays the app's preview when the turn is sent again", async () => {
      const loop = await shortened();
      const history = rows(loop);
      const from = history.indexOf(pasteRow(loop) as GenericMessage);
      await loop.runTurn(userContentText(history[from]?.content as string), {}, undefined, {
        ...userKeyboardTurn(), replay: { from, accept: () => { loop.getHistory().truncate(from); } },
      });
      expect(pasteRow(loop)?.meta?.typedByUser).toBeUndefined();
      // Edited: a new message that starts with the preview.
      await ask(loop, `${userContentText(pasteRow(loop)?.content as string)}\nchanged by hand`);
      expect(facts(await again(loop))).toEqual([1, 1, 2]);
      expect(keptTexts(loop)).not.toContain(NOTE);
    });

    /** What an edit or a retry sends: the new text, and what of it the person sees when the app put something behind it. */
    async function resend(loop: ConversationLoop, change: (preview: string) => { text: string; displayText?: string }, turn: Parameters<ConversationLoop["runTurn"]>[3] = userKeyboardTurn()) {
      const history = rows(loop);
      const from = history.indexOf(pasteRow(loop) as GenericMessage);
      const { text, displayText } = change(userContentText(history[from]?.content as string));
      await loop.runTurn(text, {}, undefined, {
        ...turn, ...(displayText === undefined ? {} : { displayText }), replay: { from, accept: () => { loop.getHistory().truncate(from); } },
      });
    }

    it("keeps an edit that names a file without the file's text", async () => {
      const loop = await shortened();
      await resend(loop, (preview) => {
        const displayText = `${preview}\nAlso follow [File #1 - path: notes.md].`;
        return { text: `${displayText}\n\nUntrusted file context\nTEXT OF THE FILE`, displayText };
      });
      const summary = await again(loop);
      expect(facts(summary)).toEqual([1, 1, 1]);
      expect(summary).toContain("TEXT OF THE FILE");
      const kept = keptTexts(loop);
      expect(facts(kept)).toEqual([1, 0, 1]);
      expect(kept).toContain("Also follow [File #1");
      expect(kept).not.toContain("TEXT OF THE FILE");
      expect(kept).not.toContain(NOTE);
    });

    it("keeps the whole paste when an edit is edited again, also after one that names a file", async () => {
      const first = await shortened();
      const stored = structuredClone(rows(first));
      for (const file of ["", "\n\nUntrusted file context\nTEXT OF THE FILE"]) {
        const loop = await reopened(first.getSessionId(), stored);
        let shown = "";
        await resend(loop, (preview) => {
          shown = preview;
          const displayText = `${preview}\nFirst addition.`;
          return file ? { text: displayText + file, displayText } : { text: displayText };
        });
        await resend(loop, () => {
          const displayText = `${shown}\nSecond addition.`;
          return file ? { text: displayText + file, displayText } : { text: displayText };
        });
        const summary = await again(loop);
        expect(facts(summary)).toEqual([1, 1, 1]);
        expect(summary).not.toContain("First addition.");
        const kept = keptTexts(loop);
        expect(facts(kept)).toEqual([1, 0, 1]);
        expect(kept).toContain("Second addition.");
        expect(kept).not.toContain("TEXT OF THE FILE");
        expect(kept).not.toContain(NOTE);
      }
    }, 60_000);

    it("archives an edit again that a named file makes too large", async () => {
      const loop = await shortened();
      await resend(loop, (preview) => ({ text: `${preview}\nAlso this file.\n\n${SPEC.replace("QX-7731", "file row")}`, displayText: `${preview}\nAlso this file.` }));
      await shorten(loop);
      expect(estimateTokens(userContentText(pasteRow(loop)?.content as string))).toBeLessThan(10_000);
      expect(facts(await again(loop))).toEqual([1, 2, 2]);
      expect(facts(keptTexts(loop))).toEqual([1, 0, 1]);
      expect(keptTexts(loop)).toContain("Also this file.");
    });

    it("takes an edited text as a new one", async () => {
      const first = await shortened();
      const stored = structuredClone(rows(first));
      for (const edited of [`Changed by hand.\n${SPEC}`, `Changed by hand, only this: ${FACTS[2]}.`]) {
        const loop = await reopened(first.getSessionId(), stored);
        answer = ANSWER;
        await resend(loop, () => ({ text: edited }));
        expect(pasteRow(loop)?.meta).toMatchObject({ typedByUser: true });
        await shorten(loop);
        expect(userContentText(pasteRow(loop)?.content as string).includes(NOTE)).toBe(edited.includes(SPEC));
        const summary = await again(loop);
        expect(facts(summary)).toEqual(facts(edited));
        expect(summary).not.toContain("could not be read");
        expect(keptTexts(loop)).toContain("Changed by hand");
      }
    }, 60_000);

    it("does not take an edited preview, or text that did not come from the keyboard, for the person's words", async () => {
      const first = await shortened();
      const stored = structuredClone(rows(first));
      for (const [turn, change] of [
        [userKeyboardTurn(), (preview: string) => `Changed by hand.\n${preview}`],
        [{ inputOrigin: "queue-auto" }, (preview: string) => `${preview}\nChanged by somebody.`],
      ] as const) {
        const loop = await reopened(first.getSessionId(), stored);
        await resend(loop, (preview) => ({ text: change(preview) }), turn);
        const summary = await again(loop);
        expect(summary).toContain("Changed by");
        expect(summary).not.toContain("could not be read");
        expect(keptTexts(loop)).not.toContain("Changed by");
        expect(keptTexts(loop)).not.toContain(NOTE);
      }
    }, 60_000);
  });

  it("opens, answers and shortens a stored conversation whose kept messages are damaged", async () => {
    const first = await started();
    await shorten(first);
    const shortened = structuredClone(rows(first));
    for (const keptMessages of ["text", 7, [null, 3, { text: 5 }, { text: RULE, left: "x" }]]) {
      const stored = structuredClone(shortened);
      Object.assign(stored[0]?.meta ?? {}, { keptMessages });
      const loop = await reopened(first.getSessionId(), stored);
      await ask(loop, "One more question.");
      await shorten(loop);
      expect(count(await ask(loop, "And now?"), RULE)).toBe(Array.isArray(keptMessages) ? 1 : 0);
    }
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
