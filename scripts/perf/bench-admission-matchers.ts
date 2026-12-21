/**
 * Replay the admission checks of a 30-round read, grep, shell and edit turn.
 * Each batch is one observed synchronous locality decision. No tools are executed.
 * Run with bun scripts/perf/bench-admission-matchers.ts --json
 */
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { PathEffect } from "../../src/permissions/allowed-directories.js";

const SEED = 0x5eed;
const WARMUP = 2;
const ITERATIONS = 11;

// Count actual factory calls without a production counter or a dependency on the optimization.
declare const Bun: {
  plugin(plugin: { name: string; setup(build: {
    onLoad(options: { filter: RegExp }, load: (args: { path: string }) => { loader: "ts"; contents: string }): void;
  }): void }): void;
};
const counts = { builds: 0 };
Object.assign(globalThis, { admissionBench: counts });
Bun.plugin({
  name: "admission-builds",
  setup(build) {
    build.onLoad({ filter: /[\\/]permissions[\\/]sensitive-paths\.ts$/ }, ({ path }) => {
      const source = readFileSync(path, "utf8");
      const contents = source.replace(/export function createAdmissionDeniedPathMatcher\([^\n]+\{\n/u, "$&  globalThis.admissionBench.builds++;\n");
      if (contents === source) throw new Error("Admission matcher factory not found");
      return { loader: "ts", contents };
    });
  },
});

const scratch = realpathSync(mkdtempSync(join(tmpdir(), "admission-")));
try {
  const home = join(scratch, "home");
  const ave = join(home, ".ave");
  const project = join(home, "work", SEED.toString(16));
  const file = join(project, "model.ts");
  process.env.HOME = home;
  process.env.AVE_HOME = ave;
  process.env.XDG_CACHE_HOME = join(home, ".cache");
  mkdirSync(ave, { recursive: true });
  mkdirSync(project, { recursive: true });
  writeFileSync(file, "export const value = 0;\n");

  const { configureHostResources } = await import("../../src/main/host-resources.js");
  configureHostResources({ resourcePath: resolve("resources"), isPackaged: false });
  const { withLocalityDecision } = await import("../../src/shared/local-path-io.js");
  const { caseFoldForMatch, isAdmissionDeniedPath } = await import("../../src/permissions/sensitive-paths.js");
  const { createShellPathCanonicalizer } = await import("../../src/tools/shell-path-policy.js");
  const cwd = caseFoldForMatch(project);
  const directories = [project, ave, tmpdir(), resolve(tmpdir(), ".."), project]
    .flatMap(path => [caseFoldForMatch(path), caseFoldForMatch(path)]);
  const batches: { effect: PathEffect; paths: readonly string[]; shell?: boolean }[] = [];
  const roots = { effect: "write", paths: directories } as const;
  const pair = { effect: "write", paths: [cwd, cwd] } as const;
  for (let round = 0; round < 30; round++) {
    const tool = round % 4;
    batches.push(roots, roots);
    if (tool === 2) {
      batches.push(roots, { effect: "read", paths: [cwd, cwd], shell: true }, { effect: "write", paths: [cwd], shell: true }, pair);
      continue;
    }
    const effect = tool === 3 ? "write" : "read";
    const target = tool === 1 ? project : file;
    const scope = { effect, paths: [caseFoldForMatch(target)] } as const;
    batches.push(scope, pair, scope);
    if (effect === "read" && round > 0) batches.push(pair);
    batches.push({ effect, paths: [target, target] });
    if (effect === "read") batches.push({ effect, paths: [target, target] });
  }

  const samples: number[] = [];
  const builds = new Set<number>();
  for (let iteration = -WARMUP; iteration < ITERATIONS; iteration++) {
    counts.builds = 0;
    let calls = 0;
    const start = performance.now();
    for (const batch of batches) {
      withLocalityDecision(() => {
        const canonicalize = batch.shell ? createShellPathCanonicalizer() : undefined;
        for (const path of batch.paths) {
          if (isAdmissionDeniedPath(path, batch.effect, canonicalize) !== null) throw new Error("Unexpected admission denial");
          calls++;
        }
      });
    }
    const elapsed = performance.now() - start;
    if (calls !== 905 || counts.builds === 0) throw new Error("Incomplete admission trace");
    if (iteration >= 0) {
      samples.push(elapsed);
      builds.add(counts.builds);
    }
  }
  if (builds.size !== 1) throw new Error("Unstable admission matcher count");
  const ordered = samples.toSorted((a, b) => a - b);
  const percentile = (p: number) => ordered[Math.ceil(p * ordered.length) - 1];
  const result = {
    seed: SEED, warmup: WARMUP, iterations: ITERATIONS, decisions: batches.length, calls: 905,
    builds: [...builds][0], medianMs: percentile(0.5), p90Ms: percentile(0.9), samples,
  };
  console.log(process.argv.includes("--json") ? JSON.stringify(result) : result);
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
