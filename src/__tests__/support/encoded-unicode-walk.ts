import { it, vi } from "vitest";
import type { ShellParserLimits, ShellSyntaxNode } from "../../shared/shell-parser.js";
import { createEncodedUnicodeFixture, splitCodePointChunks, type Dialect, type Position } from "./encoded-unicode-fixtures.js";

// The four layers parse each command up to five times. The parser answers from its arguments alone, so this walk parses a
// command once per token limit and hands the same tree to the later readers, frozen: a reader that changed it would throw.
// The limit is part of the key because it also changes the tree's shape.
// The representatives in `powershell-encoded-unicode.test.ts` walk the same layers with the parser as it is.
vi.mock("../../shared/shell-parser.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../shared/shell-parser.js")>();
  const freeze = (value: unknown): void => {
    if (value === null || typeof value !== "object" || Object.isFrozen(value)) return;
    Object.freeze(value);
    Object.values(value).forEach(freeze);
  };
  let source: string | undefined;
  const trees = new Map<string, ShellSyntaxNode>();
  return {
    ...original,
    parseShellSyntax: (text: string, limits?: ShellParserLimits): ShellSyntaxNode => {
      if (text !== source) {
        trees.clear();
        source = text;
      }
      const key = JSON.stringify(limits) ?? "";
      let tree = trees.get(key);
      if (tree === undefined) {
        tree = original.parseShellSyntax(text, limits);
        freeze(tree);
        trees.set(key, tree);
      }
      return tree;
    },
  };
});

/**
 * One sixth of the code points through all four layers. Windows does not repeat this walk: there, as everywhere,
 * `powershell-encoded-unicode.test.ts` checks every code point at the launcher and the representatives at all four layers.
 */
export function testEncodedUnicodeChunk(dialect: Dialect, position: Position, index: number) {
  const { assertExhaustiveDecisionRejection } = createEncodedUnicodeFixture();
  const chunks = splitCodePointChunks(6);
  const { chunk, points } = chunks[index - 1];
  it.skipIf(process.platform === "win32")(`rejects every assigned code point through exact-rule and checkDetailed decision layers (${dialect}, ${position}, chunk ${chunk}/6)`, () => {
    assertExhaustiveDecisionRejection(dialect, position, points);
  });
}
