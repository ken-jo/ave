/**
 * Shared setup for the memory benchmarks (bench-memory-*.ts).
 *
 * Every memory bench runs on a scratch Ave home under the worktree's `.tmp-lane/`, never on the real one: call
 * `prepareScratchAveHome` before importing any `src/` module, because prompt and memory code resolve the home at call time
 * from `AVE_HOME`. Load `src/` modules afterwards with `await import(...)`.
 */
import { mkdirSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const WARMUP = 1;

export function cliOptions(): { json: boolean; iterations: number } {
  const args = process.argv.slice(2);
  const raw = args.find((arg) => arg.startsWith("--iterations="))?.split("=")[1];
  const iterations = raw === undefined ? 7 : Number(raw);
  if (!Number.isInteger(iterations) || iterations < 1) throw new Error(`--iterations must be a positive integer, got ${raw}`);
  return { json: args.includes("--json"), iterations };
}

/** A fresh scratch root under `.tmp-lane/`; AVE_HOME points at `<root>/home`. */
export function prepareScratchAveHome(bench: string): { root: string; aveHome: string; cleanup: () => void } {
  const root = join(REPO_ROOT, ".tmp-lane", `${bench}-${process.pid}`);
  rmSync(root, { recursive: true, force: true });
  const aveHome = join(root, "home");
  mkdirSync(aveHome, { recursive: true });
  process.env.AVE_HOME = aveHome;
  return { root, aveHome, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

export function stats(values: readonly number[]): { median: number; p90: number } {
  const sorted = [...values].sort((a, b) => a - b);
  const at = (q: number): number => {
    const value = sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)];
    if (value === undefined) throw new Error("memory bench: no measured samples");
    return value;
  };
  return { median: at(0.5), p90: at(0.9) };
}

export const round = (value: number, digits = 3): number => Number(value.toFixed(digits));

/**
 * Count the note-file opens the memory manager makes, by wrapping `openReadOnlyFileSync` (the only read primitive
 * `memory-manager.ts` opens note files with) through Bun's module mock. Must run before `memory-manager.ts` is imported.
 * The wrapper adds one counter increment per open, which is noise next to the open itself.
 */
export async function installReadCounter(): Promise<{ reset: () => void; count: () => number }> {
  const authorityPath = join(REPO_ROOT, "src", "shared", "ave-home-authority.ts");
  const bunTest = (await import("bun:test" as string)) as { mock: { module: (path: string, factory: () => unknown) => void } };
  const real = (await import(authorityPath)) as Record<string, unknown> & {
    openReadOnlyFileSync: (path: string, options?: { noFollow: true }) => number;
  };
  const original = real.openReadOnlyFileSync;
  const others = { ...real };
  let opens = 0;
  bunTest.mock.module(authorityPath, () => ({
    ...others,
    openReadOnlyFileSync: (path: string, options?: { noFollow: true }) => {
      opens += 1;
      return original(path, options);
    },
  }));
  return { reset: () => { opens = 0; }, count: () => opens };
}
