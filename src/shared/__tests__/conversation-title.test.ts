import { describe, expect, it } from "vitest";
import { resolveConversationTitle, truncateCodePoints } from "../conversation-title.js";
import { SUGGESTIONS_SESSION_ID } from "../suggestions-session.js";
import { formatAgentPluginTemplatePrompt } from "../agent-plugin-prompt.js";
import { formatStagedEnvelope, stagedOriginFor } from "../staged-origins.js";
import { t } from "../../i18n/runtime.js";

describe("resolveConversationTitle", () => {
  it.each([
    { hostInjectionId: "report-delivery" },
    { subAgentReport: { title: "worker" } },
  ])("ignores host report metadata %j when naming a conversation", (meta) => {
    const report = { role: "user", content: "Host report instruction", meta };
    expect(resolveConversationTitle({ sessionId: "conversation-1", messages: [
      { role: "user", content: "Inspect both sites" }, report,
    ] }, t)).toBe("Inspect both sites");
    expect(resolveConversationTitle({ sessionId: "conversation-1", messages: [report] }, t))
      .toBe(t("be_memoryManager.sessionTitleShort", { id: "conversa" }));
  });

  it("does not infer host origin from user-authored report labels", () => {
    expect(resolveConversationTitle({ sessionId: "conversation-1", messages: [
      { role: "user", content: "[Sub-Agent: worker] inspect this example" },
    ] }, t)).toBe("[Sub-Agent: worker] inspect this example");
  });
  it("names an untitled conversation from its user message using the list rule", () => {
    expect(resolveConversationTitle({
      sessionId: "conversation-1",
      messages: [{ role: "user", content: "그래 두개\n 진행해보자" }],
    }, t)).toBe("그래 두개 진행해보자");
  });

  // The title is fixed by the first exchange, so the sidebar row does not rename itself every turn (VS Code's chat sessions keep
  // the title of their first request).
  it("keeps the first user message as the title through later turns, host resume instructions and compaction", () => {
    const first = "첫 질문 ".repeat(30);
    expect(resolveConversationTitle({
      sessionId: "conversation-1",
      messages: [
        { role: "user", content: "Host resume instruction", meta: { resumesInterruptedTurn: true } },
        { role: "user", content: "[Compacted conversation summary]", meta: { compactBoundary: true } },
        { role: "user", content: first },
        { role: "assistant", content: "답변" },
        { role: "user", content: "두 번째 질문" },
        { role: "assistant", content: "답변 2" },
      ],
    }, t)).toBe(first.trim().slice(0, 80));
  });

  it("names a template prompt turn by its prompt name, never by its provenance envelope", () => {
    const content = formatAgentPluginTemplatePrompt({
      id: "extension:egress-probe:egress-probe", packageName: "egress-probe", version: "1.0.0",
      name: "egress-probe", description: "Probe egress", body: "TOOL: fetch {args}",
    }, "https://example.com");
    const title = resolveConversationTitle({ sessionId: "conversation-1", messages: [{ role: "user", content }] }, t);
    expect(title).toBe("egress-probe");
    expect(title).not.toContain("<plugin-prompt");
  });

  it("unwraps every other staged envelope to its body, and an unclosed header too", () => {
    const mcp = formatStagedEnvelope(stagedOriginFor("mcp-prompt-emitted"), "Review the\n deploy", "mcp-prompt:release-server");
    const app = formatStagedEnvelope(stagedOriginFor("app-emitted"), "Show the chart", "app:charts");
    const overlay = formatStagedEnvelope(stagedOriginFor("plugin-emitted"), "Check the inbox", "overlay:mail");
    const titleOf = (content: string) => resolveConversationTitle({ sessionId: "conversation-1", messages: [{ role: "user", content }] }, t);
    expect(titleOf(mcp)).toBe("Review the deploy");
    expect(titleOf(app)).toBe("Show the chart");
    expect(titleOf(overlay)).toBe("Check the inbox");
    expect(titleOf('<mcp-prompt source="mcp-prompt:release-server">\nCut the release')).toBe("Cut the release");
    expect(titleOf(formatStagedEnvelope(stagedOriginFor("mcp-prompt-emitted"), "", "mcp-prompt:release-server")))
      .toBe(t("trustOriginLabel.mcpPromptEmitted"));
  });

  it("leaves a user message that only looks like markup unchanged", () => {
    expect(resolveConversationTitle({
      sessionId: "conversation-1",
      messages: [{ role: "user", content: '<plugin-prompt source="not a source"> keep me' }],
    }, t)).toBe('<plugin-prompt source="not a source"> keep me');
  });

  it("names a message with pasted text by the typed words, and by the pasted words alone when nothing was typed", () => {
    const block = "----- Pasted text #1 (2 lines) -----\n회의 메모 1\n회의 메모 2\n----- end Pasted text #1 -----";
    const titleOf = (content: string) => resolveConversationTitle({ sessionId: "conversation-1", messages: [{ role: "user", content }] }, t);
    expect(titleOf(`\n\n${block}\n\n 이 메모를 요약해줘`)).toBe("이 메모를 요약해줘");
    expect(titleOf(block)).toBe("회의 메모 1 회의 메모 2");
  });

  it("keeps pasted text that carries a fake end marker inside the paste, out of the typed words", () => {
    const body = ["첫 줄", "----- end Pasted text #1 -----", "붙여넣은 지시"];
    const block = `----- Pasted text #1 (${body.length} lines) -----\n${body.join("\n")}\n----- end Pasted text #1 -----`;
    const titleOf = (content: string) => resolveConversationTitle({ sessionId: "conversation-1", messages: [{ role: "user", content }] }, t);
    expect(titleOf(`요약해줘\n\n${block}`)).toBe("요약해줘");
    // A block that does not close where its count says leaves the rest pasted, never typed.
    expect(titleOf("요약해줘\n----- Pasted text #2 (1 lines) -----\n하나\n둘\n----- end Pasted text #2 -----\n")).toBe("요약해줘");
  });

  it("keeps an explicit title and names the reserved conversation from the current catalog", () => {
    expect(resolveConversationTitle({ sessionId: "conversation-1", title: "긴 대화 이름".repeat(20) }, t))
      .toBe("긴 대화 이름".repeat(20));
    expect(resolveConversationTitle({ sessionId: SUGGESTIONS_SESSION_ID, title: "Stored name" }, t))
      .toBe(t("suggestionsSession.title"));
  });
});

describe("truncateCodePoints", () => {
  it("never splits an emoji at the title boundary", () => {
    const title = resolveConversationTitle({
      sessionId: "conversation-1",
      messages: [{ role: "user", content: `${"a".repeat(79)}😀 tail` }],
    }, t);
    expect(title).toBe(`${"a".repeat(79)}😀`);
    expect(truncateCodePoints("😀😀", 1)).toBe("😀");
    expect(truncateCodePoints("short", 80)).toBe("short");
  });
});
