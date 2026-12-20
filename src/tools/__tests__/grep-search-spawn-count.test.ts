// How many search processes grep_files starts. An attended search lets one search of the tree shortlist the files whose
// contents match and starts a bound search only for those; a scheduled search must not read a file's contents before the
// candidate is authorized, so its tree search lists names only and every admitted name gets its own bound search.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const spawned = vi.hoisted(() => ({ args: [] as string[][] }));

vi.mock("../../main/managed-child-processes.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../main/managed-child-processes.js")>();
  const spawnManaged = ((...args: Parameters<typeof actual.spawnManaged>) => {
    spawned.args.push([...(args[1] ?? [])]);
    return actual.spawnManaged(...args);
  }) as typeof actual.spawnManaged;
  return { ...actual, spawnManaged };
});

const { GrepFilesInputSchema, searchWithRipgrep } = await import("../grep-search.js");

const CANDIDATES = 40;
let workDir: string;

beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), "ave-grep-spawns-"));
  mkdirSync(join(workDir, "src"));
  for (let index = 0; index < CANDIDATES; index += 1) {
    writeFileSync(join(workDir, "src", `f${String(index).padStart(3, "0")}.ts`), `export const value${index} = ${index};\n`);
  }
  writeFileSync(join(workDir, "src", "f017.ts"), "export const rareNeedle = 1;\n");
  spawned.args.length = 0;
});

afterEach(() => {
  rmSync(workDir, { recursive: true, force: true });
});

const isBound = (args: string[]): boolean => args.at(-1) === "-";
const treeSearches = (): string[][] => spawned.args.filter((args) => !isBound(args));

describe("grep_files search processes", () => {
  it.each(["content", "files_with_matches", "count"] as const)(
    "starts one tree search and one bound search for one matching file among many in %s mode (attended)",
    async (outputMode) => {
      const result = await searchWithRipgrep(workDir, GrepFilesInputSchema.parse({ pattern: "rareNeedle", outputMode }), undefined);
      expect(result.isError).toBe(false);
      expect(result.output).toContain(join(workDir, "src", "f017.ts"));
      expect(spawned.args).toHaveLength(2);
      const [tree] = treeSearches();
      expect(tree).toContain("rareNeedle");
      expect(tree).not.toContain("--files");
    },
  );

  it("lists names only and searches every admitted candidate's bytes when scheduled", async () => {
    const result = await searchWithRipgrep(workDir, GrepFilesInputSchema.parse({ pattern: "rareNeedle" }), undefined,
      undefined, undefined, () => true);
    expect(result.isError).toBe(false);
    expect(result.output).toContain(join(workDir, "src", "f017.ts"));
    // One empty-input compile of the pattern, one names-only listing, one bound search per candidate.
    expect(spawned.args).toHaveLength(CANDIDATES + 2);
    const trees = treeSearches();
    expect(trees).toHaveLength(1);
    expect(trees[0]).toContain("--files");
    expect(trees[0]).toContain("--no-ignore");
    expect(trees[0]).not.toContain("rareNeedle");
  });
});
