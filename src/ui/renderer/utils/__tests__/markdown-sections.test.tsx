import "../../../../../test/renderer/setup.js";
import { describe, expect, it } from "vitest";
import { render } from "@testing-library/react";
import ReactMarkdown from "react-markdown";
import { MARKDOWN_REMARK_PLUGINS } from "../markdown-plugins.js";
import { markdownSectionStarts } from "../markdown-sections.js";

const html = (text: string) =>
  render(<ReactMarkdown remarkPlugins={MARKDOWN_REMARK_PLUGINS}>{text}</ReactMarkdown>).container.innerHTML;
const sections = (text: string) => {
  const starts = markdownSectionStarts(text);
  return starts.map((start, index) => text.slice(start, starts[index + 1]));
};

const words = `${"plain words ".repeat(24)}\n\n`;
const BLOCKS = [
  words, words, words, words, words, words, words, words,
  "## Heading\n\n",
  "See [a file](src/a.ts) and `Map<string, T>`\n\n",
  "- one\n- two\n\n",
  "1. Run:\n   ```sh\n   # step\n\n   go\n   ```\n\n",
  "- item\n\n  ```ts\n  x\n\n## not in the item\n  ```\n\n",
  "- ```\n  open in an item\n\n",
  "```ts\nconst a: { [key: string]: T } = b<T>();\n\n# not a heading\n\nwords\n```\n\n",
  "```\nclosed by an indented fence\n   ```\n\n",
  "```js``` is inline code\n\n",
  "~~~\n```\n\n## not a heading\n~~~\n\n",
  "| a | b |\n| --- | --- |\n| 1 | 2 |\n\n",
  "3. three\n\nbetween\n\n4. four\n\n",
  "[later] and a note[^1]\n\n",
  "[later]: https://example.invalid/\n\n",
  "[^1]: details\n\n    more details\n\n",
  "> [quoted]: https://example.invalid/\n\n",
  "<div>\n```\n\n",
  "<!-- open\n\n## hidden\n\nhidden\n\n-->\n\n",
  "- <!-- open\n\n  text\n\n",
];

describe("markdownSectionStarts", () => {
  it("gives the document of a single parser at every cut of a growing answer", () => {
    let seed = 7;
    const random = (limit: number) => {
      seed = (seed * 1_103_515_245 + 12_345) & 0x7fffffff;
      return (seed >>> 8) % limit;
    };
    let split = 0;
    for (let round = 0; round < 60; round++) {
      const text = Array.from({ length: 8 + random(8) }, () => BLOCKS[random(BLOCKS.length)]).join("");
      for (const shown of [text.slice(0, 1 + random(text.length)), text]) {
        const parts = sections(shown);
        if (parts.length > 1) split++;
        expect(parts.map(html).join("\n"), JSON.stringify(shown)).toBe(html(shown));
      }
    }
    expect(split).toBeGreaterThan(20);
  });

  it("keeps a fence open when a no-break space follows its closing marker", () => {
    const text = `\`\`\`\ncode\n\`\`\`\u00a0\n\n${words}\n\n## still code\n\n${words}\n`;
    expect(sections(text).map(html).join("\n")).toBe(html(text));
  });

  it("closes sections after links, generics and finished fences", () => {
    const parts = [
      `## Link\n\n- [a file](src/a.ts) ${words}`,
      `## Code\n\n\`\`\`ts\nconst a: { [key: string]: T } = b<T>();\n\n# comment\n\`\`\`\n\n- ${words}`,
      `## Steps\n\n1. Run:\n   \`\`\`sh\n   go\n   \`\`\`\n2. ${words}`,
      "Last words",
    ];
    expect(sections(parts.join(""))).toEqual(parts);
  });
});
