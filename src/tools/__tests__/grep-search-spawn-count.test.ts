// How many search processes grep_files starts. An attended search lets one search of the tree shortlist the files whose
// contents match and starts a bound search only for those; a scheduled search must not read a file's contents before the
// candidate is authorized, so its tree search lists names only and every admitted name gets its own bound search.
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const spawned = vi.hoisted(() => ({ args: [] as string[][], child: undefined as EventEmitter | undefined }));

vi.mock("../../main/managed-child-processes.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../main/managed-child-processes.js")>();
  const spawnManaged = ((...args: Parameters<typeof actual.spawnManaged>) => {
    spawned.args.push([...(args[1] ?? [])]);
    if (spawned.child !== undefined) spawned.child.emit("asked");
    return (spawned.child as unknown as ReturnType<typeof actual.spawnManaged> | undefined) ?? actual.spawnManaged(...args);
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
  spawned.child = undefined;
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

  it("asks for every file by name and joins those allowed when scheduled", async () => {
    const asked: string[] = [];
    const result = await searchWithRipgrep(workDir, GrepFilesInputSchema.parse({ pattern: "rareNeedle" }), undefined,
      undefined, undefined, (_lexical, path) => { asked.push(path); return true; });
    expect(result.isError).toBe(false);
    expect(result.output).toContain(join(workDir, "src", "f017.ts"));
    // The searched folder and each file in it, once.
    expect(new Set(asked).size).toBe(CANDIDATES + 1);
    expect(asked).toHaveLength(CANDIDATES + 1);
    // One empty-input compile of the pattern, one names-only listing, and a joined search for each window of files.
    expect(spawned.args.length).toBeLessThanOrEqual(2 + 2);
    const trees = treeSearches();
    expect(trees).toHaveLength(1);
    expect(trees[0]).toContain("--files");
    expect(trees[0]).toContain("--no-ignore");
    expect(trees[0]).not.toContain("rareNeedle");
  });

  it.each(["EMFILE", "ENFILE", "EACCES", "EAGAIN", "ENOENT"])("reports a search program that could not be started (%s), and signals nothing for it", async (code) => {
    // As Node returns it: never a pid, and no streams when no descriptor is left. Its `error` follows.
    const kill = vi.fn(() => { throw new Error("signalled a child that never started"); });
    const streams = /^E[MN]FILE$/u.test(code) ? {} : { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() };
    const child = Object.assign(new EventEmitter(), { exitCode: null, signalCode: null, kill, ...streams });
    spawned.child = child;
    // Node reports it after the start was asked for, however long the search took to get there.
    child.once("asked", () => setImmediate(() => {
      child.emit("error", new Error(`spawn ${code}`));
      for (const stream of Object.values(streams)) stream.end();
      child.emit("close", -1, null);
    }));
    const result = await searchWithRipgrep(workDir, GrepFilesInputSchema.parse({ pattern: "rareNeedle" }), undefined);
    expect(result).toMatchObject({ isError: true, output: expect.stringMatching(/could not start ripgrep|spawn E/u) });
    expect(kill).not.toHaveBeenCalled();
  });
});
