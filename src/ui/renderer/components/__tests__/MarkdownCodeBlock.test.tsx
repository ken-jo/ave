// @vitest-environment jsdom
import "../../../../../test/renderer/setup.js";
import type { ComponentProps } from "react";
import { fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { t } from "../../../../i18n/runtime.js";
import type { HighlightedTree } from "../../hooks/use-highlighted-code.js";
import { MarkdownCodeBlock } from "../MarkdownCodeBlock.js";

type PreHastNode = ComponentProps<typeof MarkdownCodeBlock>["node"];

const useHighlightedCodeMock = vi.hoisted(() =>
  vi.fn<(language: string | undefined, code: string) => HighlightedTree | null>(() => null),
);
vi.mock("../../hooks/use-highlighted-code.js", () => ({
  useHighlightedCode: (language: string | undefined, code: string) => useHighlightedCodeMock(language, code),
}));

function makeTrackedPreNode(className: string | readonly unknown[] | undefined, text: string) {
  let childrenReads = 0;
  const codeNode = {
    type: "element",
    tagName: "code",
    properties: className === undefined ? {} : { className },
    children: [{ type: "text", value: text }],
  };
  const preNode: Record<string, unknown> = { type: "element", tagName: "pre" };
  Object.defineProperty(preNode, "children", {
    enumerable: true,
    get() {
      childrenReads += 1;
      return [codeNode];
    },
  });
  return {
    node: preNode as unknown as PreHastNode,
    getChildrenReads: () => childrenReads,
  };
}

function makeTrackedHighlightTree(tokens: readonly { className?: readonly string[]; text: string }[]) {
  let childrenReads = 0;
  const children = tokens.map((token) =>
    token.className
      ? {
          type: "element",
          tagName: "span",
          properties: { className: token.className },
          children: [{ type: "text", value: token.text }],
        }
      : { type: "text", value: token.text },
  );
  const tree: Record<string, unknown> = { type: "root" };
  Object.defineProperty(tree, "children", {
    enumerable: true,
    get() {
      childrenReads += 1;
      return children;
    },
  });
  return {
    tree: tree as unknown as HighlightedTree,
    getChildrenReads: () => childrenReads,
  };
}

afterEach(() => {
  useHighlightedCodeMock.mockReset();
});

describe("MarkdownCodeBlock", () => {
  it("avoids re-walking unchanged AST metadata and highlighted trees across copy toggles and streaming re-parses", async () => {
    const writeText = vi.fn(() => Promise.resolve());
    const previousClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    try {
      const source = "const value = 42;";
      const firstTree = makeTrackedHighlightTree([
        { className: ["hljs-keyword", "non-hljs-ignored"], text: "const" },
        { text: " value = " },
        { className: ["hljs-number"], text: "42" },
        { text: ";" },
      ]);
      useHighlightedCodeMock.mockReturnValue(firstTree.tree);

      const firstPre = makeTrackedPreNode(["language-ts", "extra-class"], `${source}\n`);
      const view = render(
        <MarkdownCodeBlock node={firstPre.node}>
          <code className="language-ts extra-class">{`${source}\n`}</code>
        </MarkdownCodeBlock>,
      );

      expect(view.getByTestId("markdown-code-language")).toHaveTextContent("ts");
      const pre = view.container.querySelector("pre");
      expect(pre).toHaveAttribute("data-highlighted", "true");
      const code = pre?.querySelector("code");
      expect(code).toHaveClass("language-ts", "extra-class");
      expect(code?.querySelector(".hljs-keyword")).toHaveTextContent("const");
      expect(code?.querySelector(".non-hljs-ignored")).toBeNull();
      expect(code?.textContent).toBe(`${source}\n`);

      // Single pass over pre.children and highlighted.children on initial mount.
      expect(firstPre.getChildrenReads()).toBe(1);
      expect(firstTree.getChildrenReads()).toBe(1);

      // Clicking Copy flips copied state and re-renders with the same node and highlighted tree.
      fireEvent.click(view.getByTestId("markdown-code-copy"));
      await waitFor(() => expect(view.getByTestId("markdown-code-copy")).toHaveTextContent(t("assistantCard.codeCopied")));
      expect(writeText).toHaveBeenCalledWith(source);
      expect(firstPre.getChildrenReads()).toBe(1);
      expect(firstTree.getChildrenReads()).toBe(1);

      // Simulating a streaming re-parse: ReactMarkdown supplies a fresh AST node for the same fence, while
      // useHighlightedCode returns the same memoized tree.
      const reparsedPre = makeTrackedPreNode(["language-ts", "extra-class"], `${source}\n`);
      view.rerender(
        <MarkdownCodeBlock node={reparsedPre.node}>
          <code className="language-ts extra-class">{`${source}\n`}</code>
        </MarkdownCodeBlock>,
      );
      expect(reparsedPre.getChildrenReads()).toBe(1);
      expect(firstTree.getChildrenReads()).toBe(1);

      // When the highlighted tree changes (e.g. an actively streaming fence grows), spans update once.
      const nextSource = `${source}\nconst next = 7;`;
      const nextTree = makeTrackedHighlightTree([
        { className: ["hljs-keyword"], text: "const" },
        { text: " value = 42;\n" },
        { className: ["hljs-keyword"], text: "const" },
        { text: " next = 7;" },
      ]);
      useHighlightedCodeMock.mockReturnValue(nextTree.tree);
      const grownPre = makeTrackedPreNode(["language-ts"], `${nextSource}\n`);
      view.rerender(
        <MarkdownCodeBlock node={grownPre.node}>
          <code className="language-ts">{`${nextSource}\n`}</code>
        </MarkdownCodeBlock>,
      );
      expect(firstTree.getChildrenReads()).toBe(1);
      expect(nextTree.getChildrenReads()).toBe(1);
      expect(view.container.querySelector("pre code")?.textContent).toBe(`${nextSource}\n`);
    } finally {
      if (previousClipboard) Object.defineProperty(navigator, "clipboard", previousClipboard);
      else Reflect.deleteProperty(navigator, "clipboard");
    }
  });

  it("extracts language from string className and renders plain children while unhighlighted", () => {
    useHighlightedCodeMock.mockReturnValue(null);
    const trackedPre = makeTrackedPreNode("language-  language-python  custom", "print(1)\n");
    const view = render(
      <MarkdownCodeBlock node={trackedPre.node}>
        <code className="language-python">{"print(1)\n"}</code>
      </MarkdownCodeBlock>,
    );

    expect(view.getByTestId("markdown-code-language")).toHaveTextContent("python");
    expect(useHighlightedCodeMock).toHaveBeenCalledWith("python", "print(1)");
    expect(view.container.querySelector("pre")).not.toHaveAttribute("data-highlighted");
    expect(view.container.querySelector("pre code")).toHaveTextContent("print(1)");
    expect(trackedPre.getChildrenReads()).toBe(1);
  });
});
