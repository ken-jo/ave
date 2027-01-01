import "../../../../test/renderer/setup.js";
import { describe, it, expect, vi, afterEach } from "vitest";
import { act, fireEvent, render, waitFor } from "@testing-library/react";
import ReactMarkdown from "react-markdown";
import { MARKDOWN_REMARK_PLUGINS } from "../utils/markdown-plugins.js";
import { TooltipProvider } from "../../../components/ui/tooltip.js";
import { AnswerForCopy, AnswerStoppingContext, AssistantCard } from "../components/AssistantCard.js";
import type { ChatEntry } from "../../../lib/chat-stream-state.js";
import { PaneChatNavigationProvider } from "../context/PaneChatNavigationContext.js";

type AssistantEntry = Extract<ChatEntry, { kind: "assistant" }>;

function makeEntry(overrides: Partial<AssistantEntry> = {}): AssistantEntry {
  return {
    kind: "assistant",
    text: "line1\nline2\nline3",
    streaming: false,
    ...overrides,
  };
}

function renderCard(entry: AssistantEntry) {
  return render(
    <TooltipProvider>
      <AssistantCard entry={entry} />
    </TooltipProvider>,
  );
}

describe("AssistantCard — slash command newline fix", () => {
  it("does not render an empty streaming placeholder before model text arrives", () => {
    const { container } = renderCard(makeEntry({ text: "", streaming: true }));
    expect(container.querySelector("[data-testid='assistant-message-body']")).toBeNull();
    expect(container.textContent).not.toContain("응답을 작성하는 중");
    expect(container.textContent).not.toMatch(/\bAve\b/);
  });

  it("renders streaming content without a pre-response Ave title", () => {
    const { container } = renderCard(makeEntry({ text: "부분 응답", streaming: true }));
    expect(container.textContent).toContain("부분 응답");
    expect(container.textContent).not.toMatch(/\bAve\b.*RESPONDING|Ave 응답/i);
  });

  it("renders Markdown for route=command entries", () => {
    const { container } = renderCard(makeEntry({ text: "표 제목은 **진하게** 표시", route: "command" }));
    const body = container.querySelector("[data-testid='assistant-message-body']");
    expect(body).not.toBeNull();
    expect(body!.className).toContain("whitespace-pre-wrap");
    const strong = body!.querySelector("strong");
    expect(strong).not.toBeNull();
    expect(strong!.textContent).toBe("진하게");
  });

  it("does NOT apply whitespace-pre-wrap for regular LLM entries (uses ReactMarkdown)", () => {
    const { container } = renderCard(makeEntry());
    const body = container.querySelector("[data-testid='assistant-message-body']");
    expect(body).not.toBeNull();
    expect(body!.className).toContain("overflow-y-visible");
    expect(body!.className).toContain("max-h-none");
    // ReactMarkdown renders a <p> tag; whitespace-pre-wrap div should be absent
    const prewrap = body!.querySelector(".whitespace-pre-wrap");
    expect(prewrap).toBeNull();
  });

  it("renders multi-line command output through Markdown", () => {
    const text = "/help 출력:\n\n- /new — 새 대화\n- /sessions — 목록";
    const { container } = renderCard(makeEntry({ text, route: "command" }));
    expect(container.textContent).toContain("/new — 새 대화");
    expect(container.textContent).toContain("/sessions — 목록");
    expect(container.querySelector("li")).not.toBeNull();
  });

  it("preserves single newlines in plain command output", () => {
    const { container } = renderCard(makeEntry({ text: "line1\nline2\nline3", route: "command" }));
    const body = container.querySelector("[data-testid='assistant-message-body']");
    expect(body!.querySelectorAll("br")).toHaveLength(2);
    expect(body!.textContent).toContain("line1");
    expect(body!.textContent).toContain("line2");
    expect(body!.textContent).toContain("line3");
  });

  it("keeps Markdown rendering when search is active + route=command", () => {
    const { container } = renderCard(
      makeEntry({ text: "표 제목은 **진하게** 표시", route: "command" }),
      "표",
    );
    const body = container.querySelector("[data-testid='assistant-message-body']");
    expect(body!.querySelector("strong")?.textContent).toBe("진하게");
  });

  it("keeps Markdown rendering when search is active + no route", () => {
    const { container } = renderCard(
      makeEntry({ text: "결과는 **정상**입니다." }),
      "결과",
    );
    const body = container.querySelector("[data-testid='assistant-message-body']");
    expect(body!.querySelector("strong")?.textContent).toBe("정상");
  });

  it("renders Korean postposition-adjacent bold markers as Markdown", () => {
    const text = "먼저 **오늘 뉴스 헤드라인**을 **어떤 범위(국내/국제/IT·경제)**로 모을지 확인할게요.";
    const { container } = renderCard(makeEntry({ text }));
    const strongTexts = Array.from(container.querySelectorAll("strong")).map((el) => el.textContent);
    expect(strongTexts).toEqual(["오늘 뉴스 헤드라인", "어떤 범위(국내/국제/IT·경제)"]);
    expect(container.textContent).not.toContain("**");
  });

  it("does NOT strikethrough single-tilde ranges like 7~12℃ (singleTilde:false)", () => {
    const text = "최저 7~12℃ / 최고 14~19℃";
    const { container } = renderCard(makeEntry({ text }));
    expect(container.querySelector("del")).toBeNull();
    expect(container.querySelector("s")).toBeNull();
    expect(container.textContent).toContain("7~12℃");
    expect(container.textContent).toContain("14~19℃");
  });

  it("still renders double-tilde strikethrough ~~text~~ (GFM standard)", () => {
    const text = "this is ~~struck~~ text";
    const { container } = renderCard(makeEntry({ text }));
    const del = container.querySelector("del");
    expect(del).not.toBeNull();
    expect(del!.textContent).toBe("struck");
  });
});

describe("AssistantCard — live vs restored systemNotice (Issue #2113)", () => {
  function cardRoot(container: HTMLElement): HTMLElement {
    const root = container.querySelector<HTMLElement>("div.group");
    expect(root).not.toBeNull();
    return root!;
  }

  it.each([
    ["context-error", false],
    ["stream-error", false],
    ["operation-error", false],
    ["context-error", true],
    ["stream-error", true],
    ["operation-error", true],
  ] as const)("uses an opaque card surface for %s with restored=%s", (systemNotice, restored) => {
    const { container } = renderCard(makeEntry({
      text: "Model unavailable",
      systemNotice,
      restored,
    }));
    expect(cardRoot(container)).toHaveClass("bg-card");
  });

  it("renders a live stream-error banner with destructive styling and no restored badge", () => {
    const { container } = renderCard(
      makeEntry({ text: "응답 스트림이 끊겼습니다.", systemNotice: "stream-error" }),
    );
    const card = cardRoot(container);
    expect(card.className).toContain("border-destructive");
    expect(card).toHaveClass("bg-card");
    expect(
      container.querySelector("[data-testid='assistant-restored-notice-badge']"),
    ).toBeNull();
  });

  it("labels a session operation refusal separately from a response stream failure", () => {
    const { container } = renderCard(makeEntry({
      text: "This chat is open in another pane.",
      systemNotice: "operation-error",
    }));
    expect(container.textContent).toContain("시스템 알림 — 요청을 완료할 수 없음");
    expect(container.textContent).not.toContain("응답 스트림 오류");
  });

  it("opens the live pane named by an operation refusal", () => {
    const openPaneChat = vi.fn();
    const { getByRole, container } = render(
      <TooltipProvider>
        <PaneChatNavigationProvider value={{
          resolvePane: (tabId) => tabId === "terminal-tab" ? { tabId: "terminal-tab", name: "터미널 1" } : undefined,
          openPaneChat,
        }}>
          <AssistantCard entry={makeEntry({ systemNotice: "operation-error", noticePaneTabId: "terminal-tab" })} />
        </PaneChatNavigationProvider>
      </TooltipProvider>,
    );
    expect(container.textContent).toContain("이 대화는 터미널 1에 열려 있습니다.");
    expect(container.textContent).not.toContain("line1");
    expect(container.textContent).not.toContain("응답 스트림 오류");
    fireEvent.click(getByRole("button", { name: "열기" }));
    expect(openPaneChat).toHaveBeenCalledExactlyOnceWith("terminal-tab");
  });

  it("offers no pane action after the bound surface has closed", () => {
    const { queryByRole } = render(
      <TooltipProvider>
        <PaneChatNavigationProvider value={{ resolvePane: () => undefined, openPaneChat: vi.fn() }}>
          <AssistantCard entry={makeEntry({ systemNotice: "operation-error", noticePaneTabId: "closed-pane-session" })} />
        </PaneChatNavigationProvider>
      </TooltipProvider>,
    );
    expect(queryByRole("button", { name: "열기" })).toBeNull();
  });

  it("softens a restored stream-error banner and shows the previous-session badge", () => {
    const { container } = renderCard(
      makeEntry({
        text: "응답 스트림이 끊겼습니다.",
        systemNotice: "stream-error",
        restored: true,
      }),
    );
    const card = cardRoot(container);
    // Restored banner must NOT reuse the live destructive treatment — that is exactly what made an old error read as a fresh
    // one on session reload.
    expect(card.className).not.toContain("destructive");
    expect(card.className).toContain("border-border");
    expect(card).toHaveClass("bg-card");
    const badge = container.querySelector(
      "[data-testid='assistant-restored-notice-badge']",
    );
    expect(badge).not.toBeNull();
    expect(badge!.textContent?.trim()).not.toBe("");
  });

  it("restored without a systemNotice renders as a plain assistant card", () => {
    const { container } = renderCard(makeEntry({ restored: true }));
    const card = cardRoot(container);
    expect(card.className).not.toContain("destructive");
    expect(card.className).not.toContain("bg-muted");
    expect(
      container.querySelector("[data-testid='assistant-restored-notice-badge']"),
    ).toBeNull();
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("streaming Markdown", () => {
  const opening = `[earlier][target]\n\n${"word ".repeat(900)}\n\n`;
  const show = (text: string, streaming = true) => (
    <TooltipProvider><AssistantCard entry={makeEntry({ text, streaming })} /></TooltipProvider>
  );
  const body = (container: HTMLElement) => {
    const element = container.querySelector<HTMLElement>('[data-testid="assistant-message-body"]');
    if (!element) throw new Error("Expected an assistant message");
    return element;
  };
  afterEach(() => { vi.useRealTimers(); });

  it("strips only a final legacy interruption and leaves whitespace in a fenced block intact", () => {
    const code = `before [Interrupted] after${"\n".repeat(512)}end`;
    const text = `~~~\n${code}\n~~~\t\n\n  [중단됨]\t\n`;
    const view = render(show(text, false));
    expect(body(view.container).querySelector("code")?.textContent?.trimEnd()).toBe(code);
    expect(body(view.container).textContent).not.toContain("[중단됨]");
  });

  it("keeps short prose sections stable when frame batching starts, then bounds further splits", () => {
    const paragraph = `${"a".repeat(254)}\n\n`;
    const parsed: string[] = [];
    const observe = () => (_tree: unknown, file: { value: unknown }) => { parsed.push(String(file.value)); };
    MARKDOWN_REMARK_PLUGINS?.push(observe);
    try {
      const view = render(show(`${paragraph}next`));
      expect(parsed).toEqual([paragraph, "next"]);
      view.rerender(show(`${paragraph.repeat(15)}next`));
      parsed.length = 0;
      const complete = `${paragraph.repeat(20)}end`;
      view.rerender(show(complete));
      expect(parsed).toEqual([paragraph, paragraph.repeat(4), "end"]);
      const streamed = body(view.container).innerHTML;
      view.rerender(show(complete, false));
      expect(body(view.container).innerHTML).toBe(streamed);
    } finally {
      MARKDOWN_REMARK_PLUGINS?.pop();
    }
  });

  it("reuses closed prose while streaming and reparses an edited prefix or final answer", () => {
    const prefix = `${"한국어 **문장**과 English prose. ".repeat(40)}\n\n`;
    const parsed: string[] = [];
    const observe = () => (_tree: unknown, file: { value: unknown }) => { parsed.push(String(file.value)); };
    MARKDOWN_REMARK_PLUGINS?.push(observe);
    try {
      const view = render(show(`${prefix}다음`));
      expect(parsed).toEqual([prefix, "다음"]);
      parsed.length = 0;
      view.rerender(show(`${prefix}다음 문단`));
      expect(parsed).toEqual(["다음 문단"]);
      parsed.length = 0;
      const edited = prefix.replace("English", "revised");
      const complete = `${edited}다음 문단`;
      view.rerender(show(complete));
      expect(parsed).toEqual([edited]);
      const streamed = body(view.container).innerHTML;
      parsed.length = 0;
      view.rerender(show(complete, false));
      expect(parsed).toEqual([complete]);
      expect(body(view.container).innerHTML).toBe(streamed);
    } finally {
      MARKDOWN_REMARK_PLUGINS?.pop();
    }
  });

  it.each([
    ["late link", "See [earlier][id]\n\nMore text.\n\n[id]: https://example.invalid/"],
    ["footnote", "See a note[^1]\n\nOther text.\n\n[^1]: a footnote"],
    ["ordered list", "Items:\n\n3. three\n\n4. four\n\n   - nested"],
    ["continuation", "A paragraph\ncontinued here\n\nLast paragraph"],
    ["HTML", "Text\n\n<!-- unclosed\n\nStill hidden -->"],
    ["definition only", "[id]: https://example.invalid/"],
    ["table", "Name | Value\n--- | ---\nOne | Two"],
  ])("keeps the same GFM document when prose is followed by %s", (_, tail) => {
    const text = `${"An ordinary paragraph.\n\n".repeat(50)}${tail}`;
    const view = render(show(text));
    const whole = render(<ReactMarkdown remarkPlugins={MARKDOWN_REMARK_PLUGINS}>{text}</ReactMarkdown>);
    expect(body(view.container).innerHTML).toBe(whole.container.innerHTML);
  });

  it("reuses completed sections as text grows and matches a single GFM document through completion", () => {
    vi.useFakeTimers();
    const row = "| name | value |\n| --- | ---: |\n| 한국어 | **bold** |";
    const prefix = `## Report\n\n${"one ".repeat(525)}\n\n${row}\n\n${"two ".repeat(525)}\n\n`;
    const initial = `${prefix}### Tail\n\n- first\n- second`;
    const complete = `${initial}\n\n~~old~~ and **new**`;
    const parsed: string[] = [];
    const observe = () => (_tree: unknown, file: { value: unknown }) => { parsed.push(String(file.value)); };
    MARKDOWN_REMARK_PLUGINS?.push(observe);
    try {
      const view = render(show(initial));
      expect(parsed.join("")).toBe(initial);
      parsed.length = 0;
      view.rerender(show(complete));
      act(() => { vi.advanceTimersByTime(70); });
      expect(parsed).toEqual(["### Tail\n\n- first\n- second\n\n~~old~~ and **new**"]);
      const streamed = body(view.container).innerHTML;
      parsed.length = 0;
      view.rerender(show(complete, false));
      expect(parsed).toEqual([]);
      const whole = render(<ReactMarkdown remarkPlugins={MARKDOWN_REMARK_PLUGINS}>{complete}</ReactMarkdown>);
      expect(streamed).toBe(whole.container.innerHTML);
      expect(body(view.container).innerHTML).toBe(streamed);
    } finally {
      MARKDOWN_REMARK_PLUGINS?.pop();
    }
  });

  it("parses only the open section after links, generics and fences", () => {
    vi.useFakeTimers();
    const prefix = `## Report\n\n[file](src/a.ts) ${"one ".repeat(1_100)}\n\n\`\`\`ts\nconst a: { [key: string]: T } = b<T>();\n\`\`\`\n\n`;
    const tail = "## Tail\n\nmore";
    const parsed: string[] = [];
    const observe = () => (_tree: unknown, file: { value: unknown }) => { parsed.push(String(file.value)); };
    MARKDOWN_REMARK_PLUGINS?.push(observe);
    try {
      const view = render(show(`${prefix}${tail}`));
      parsed.length = 0;
      view.rerender(show(`${prefix}${tail} [link](src/b.ts)`));
      act(() => { vi.advanceTimersByTime(70); });
      view.rerender(show(`${prefix}${tail} [link](src/b.ts)`, false));
      expect(parsed).toEqual([`${tail} [link](src/b.ts)`]);
    } finally {
      MARKDOWN_REMARK_PLUGINS?.pop();
    }
  });

  it.each([
    ["reference", "[before][id]", "[id]: https://example.invalid/"],
    ["footnote", "A note[^one]", "[^one]: details"],
    ["HTML block", "<!-- begin", "end -->"],
    ["tilde fence", "~~~", "~~~"],
    ["backtick fence", "```", "```"],
  ])("keeps a %s intact across heading and table boundaries", (_, before, after) => {
    vi.useFakeTimers();
    const table = "| left | right |\n| --- | --- |\n| A | B |";
    const text = `${before}\n\n${"body ".repeat(850)}\n\n## Heading\n\n${table}\n\n${after}`;
    const view = render(show(text));
    const whole = render(<ReactMarkdown remarkPlugins={MARKDOWN_REMARK_PLUGINS}>{text}</ReactMarkdown>);
    const actual = body(view.container);
    const code = whole.container.querySelector("pre code");
    if (code) {
      expect(actual.querySelector("pre code")?.textContent).toBe(code.textContent);
      expect(actual.querySelector("table")).toBeNull();
    } else {
      expect(actual.innerHTML).toBe(whole.container.innerHTML);
    }
  });

  it("uses the latest whole document at a fixed deadline, including references defined after tables and fences", () => {
    vi.useFakeTimers();
    const start = `${opening}| first | second |`;
    const view = render(show(start));
    const table = `${start}\n| --- | --- |\n| a | b |\n\n`;
    view.rerender(show(`${table}\`\`\`\nunclosed`));
    act(() => { vi.advanceTimersByTime(50); });
    const complete = `${table}\`\`\`\nunclosed\n\`\`\`\n\n[target]: https://example.invalid/`;
    view.rerender(show(complete));
    expect(body(view.container).querySelector("table")).toBeNull();
    act(() => { vi.advanceTimersByTime(30); });
    const answer = body(view.container);
    expect(answer.querySelectorAll("td")).toHaveLength(2);
    expect(answer.querySelector("pre code")?.textContent).toContain("unclosed");
    expect(answer.querySelector("a")?.getAttribute("href")).toBe("https://example.invalid/");
    const fresh = render(show(complete));
    expect(answer.innerHTML).toBe(body(fresh.container).innerHTML);
  });

  it("applies replacements immediately and never lets a timer overwrite the final GFM document", () => {
    vi.useFakeTimers();
    const view = render(show(opening));
    view.rerender(show(`${opening}discard this`));
    const revised = `${opening}**replacement**`;
    view.rerender(show(revised));
    expect(body(view.container).querySelector("strong")?.textContent).toBe("replacement");
    const final = `${revised}\n\n~~latest~~\n\n![blocked](https://example.invalid/image.png)`;
    view.rerender(show(final));
    const copy = render(<AnswerForCopy entry={makeEntry({ text: final, streaming: true })} />);
    expect(copy.container.querySelector("del")?.textContent).toBe("latest");
    view.rerender(show(final, false));
    const answer = body(view.container);
    expect(answer.querySelector("del")?.textContent).toBe("latest");
    expect(answer.querySelector("img")).toBeNull();
    const fresh = render(show(final, false));
    expect(answer.innerHTML).toBe(body(fresh.container).innerHTML);
    act(() => { vi.advanceTimersByTime(200); });
    expect(answer.innerHTML).toBe(body(fresh.container).innerHTML);
  });

  it("keeps short streaming links clamped only while incomplete and flushes on interruption", () => {
    vi.useFakeTimers();
    const view = render(show("[docs](https://example.invalid"));
    expect(body(view.container).innerHTML).not.toContain("example.invalid");
    view.rerender(show("[docs](https://example.invalid/)"));
    expect(body(view.container).querySelector("a")?.getAttribute("href")).toBe("https://example.invalid/");
    view.rerender(show(opening));
    const text = `${opening}last words`;
    view.rerender(show(text));
    view.rerender(<TooltipProvider><AssistantCard entry={makeEntry({ text, interrupted: true })} /></TooltipProvider>);
    expect(body(view.container).textContent).toContain("last words");
  });
});

describe("AssistantCard — fenced code block header", () => {
  it("labels the fence language and copies the raw block source", async () => {
    const writeText = vi.fn(() => Promise.resolve());
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    const { getByTestId, findByText } = renderCard(
      makeEntry({ text: "Run this:\n\n```ts\nconst a = 1;\nconsole.log(a);\n```\n" }),
    );
    expect(getByTestId("markdown-code-language").textContent).toBe("ts");
    getByTestId("markdown-code-copy").click();
    expect(writeText).toHaveBeenCalledWith("const a = 1;\nconsole.log(a);");
    // "Copied" confirmation only after the clipboard write resolved.
    await findByText(/Copied|복사됨/);
  });

  it("falls back to a plain-text label when the fence names no language", () => {
    const { getByTestId } = renderCard(makeEntry({ text: "```\nplain\n```" }));
    expect(getByTestId("markdown-code-language").textContent).toMatch(/^(text|텍스트)$/);
  });

  it("leaves inline code without a header", () => {
    const { container } = renderCard(makeEntry({ text: "use `npm test` here" }));
    expect(container.querySelector("[data-testid='markdown-code-block']")).toBeNull();
  });
});

describe("AssistantCard — code block syntax highlighting", () => {
  const SOURCE = "const a = 1; // one\nconsole.log(\"hi\", a);";

  it("highlights a known fence once its grammar loads, keeping the header, copy and exact text", async () => {
    const writeText = vi.fn(() => Promise.resolve());
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    const { container, getByTestId } = renderCard(makeEntry({ text: "```ts\n" + SOURCE + "\n```\n" }));
    const pre = () => container.querySelector("[data-testid='markdown-code-block'] pre") as HTMLElement;
    const before = pre().textContent;

    await waitFor(() => expect(pre().getAttribute("data-highlighted")).toBe("true"), { timeout: 5000 });
    // Same text — spans recolour only — so nothing reflows or changes on copy.
    expect(pre().textContent).toBe(before);
    expect(pre().querySelector("code")?.className).toContain("language-ts");
    expect(pre().querySelector(".hljs-keyword")?.textContent).toBe("const");
    expect(pre().querySelector(".hljs-string")?.textContent).toBe("\"hi\"");
    expect(pre().querySelector(".hljs-comment")?.textContent).toBe("// one");
    // No markup other than classed spans reached the DOM.
    expect(pre().querySelectorAll("code *:not(span)")).toHaveLength(0);
    expect(getByTestId("markdown-code-language").textContent).toBe("ts");
    getByTestId("markdown-code-copy").click();
    expect(writeText).toHaveBeenCalledWith(SOURCE);
  });

  it("leaves a very large fence as plain text", async () => {
    // Warm the grammar on a small block, so the large one is not just waiting for it.
    const small = renderCard(makeEntry({ text: "```ts\n" + SOURCE + "\n```\n" }));
    await waitFor(() => expect(small.container.querySelector("pre")?.getAttribute("data-highlighted")).toBe("true"), { timeout: 5000 });
    small.unmount();

    const big = "const x = 1;\n".repeat(9_000); // ~117 KB
    const { container } = renderCard(makeEntry({ text: "```ts\n" + big + "```\n" }));
    await new Promise((resolve) => setTimeout(resolve, 50));
    const pre = container.querySelector("[data-testid='markdown-code-block'] pre") as HTMLElement;
    expect(pre.getAttribute("data-highlighted")).not.toBe("true");
    expect(pre.querySelector(".hljs-keyword")).toBeNull();
  });

  it("leaves an unknown or missing language as plain text", async () => {
    const { container } = renderCard(makeEntry({ text: "```brainfuck\n+++.\n```\n\n```\nplain\n```" }));
    await new Promise((resolve) => setTimeout(resolve, 50));
    const pres = container.querySelectorAll("[data-testid='markdown-code-block'] pre");
    expect(pres).toHaveLength(2);
    for (const pre of pres) {
      expect(pre.getAttribute("data-highlighted")).toBeNull();
      expect(pre.querySelector("span")).toBeNull();
    }
  });
});

describe("AssistantCard — stop pressed", () => {
  const card = (stopping: boolean, entry: AssistantEntry) => (
    <TooltipProvider><AnswerStoppingContext.Provider value={stopping}><AssistantCard entry={entry} /></AnswerStoppingContext.Provider></TooltipProvider>
  );
  const header = (root: HTMLElement) => root.querySelector('[data-testid="assistant-message-body"]')?.previousElementSibling;

  it("holds the mark's place from the click, out of sight until the turn has ended", () => {
    const view = render(card(false, makeEntry({ streaming: true })));
    expect(header(view.container)).toBeNull();
    view.rerender(card(true, makeEntry({ streaming: true })));
    const place = header(view.container);
    const text = place?.textContent;
    expect(place?.classList.contains("invisible")).toBe(true);
    expect(view.queryByTestId("assistant-interrupted-badge")).toBeNull();
    view.rerender(card(false, makeEntry({ interrupted: true })));
    expect(header(view.container)).toBe(place);
    expect(place?.textContent).toBe(text);
    expect(place?.classList.contains("invisible")).toBe(false);
    expect(view.getByTestId("assistant-interrupted-badge")).toBeTruthy();
  });

  it("leaves finished answers alone", () => {
    const view = render(card(true, makeEntry()));
    expect(header(view.container)).toBeNull();
  });
});
