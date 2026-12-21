// bun scripts/perf/bench-glob-early-stop.ts --json
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SEED = 17;
const ITERATIONS = 7;
const root = realpathSync(mkdtempSync(join(tmpdir(), "ave-glob-")));
let reads = 0;
let stats = 0;
const instrumented = {
  ...fs,
  readdir: new Proxy(fs.readdir, {
    apply(target, receiver, args) {
      reads++;
      return Reflect.apply(target, receiver, args);
    },
  }),
  stat: new Proxy(fs.stat, {
    apply(target, receiver, args) {
      stats++;
      return Reflect.apply(target, receiver, args);
    },
  }),
};
const { mock } = require("bun:test") as { mock: { module(name: string, factory: () => typeof instrumented): void } };
mock.module("node:fs/promises", () => instrumented);

function summary(values: number[]) {
  values.sort((a, b) => a - b);
  return { median: values[Math.floor(values.length / 2)], p90: values[Math.ceil(values.length * 0.9) - 1] };
}

try {
  const { GlobFilesTool } = await import("../../src/tools/file-tools.js");
  const { sealReadTargets } = await import("../../src/permissions/target-seal.js");
  const expected: string[] = [];
  for (let i = 0; i < 200; i++) {
    const dir = `dir-${String(i).padStart(3, "0")}`;
    mkdirSync(join(root, dir));
    for (let j = 0; j < 50; j++) {
      const name = `file-${String((j * SEED) % 50).padStart(2, "0")}.ts`;
      writeFileSync(join(root, dir, name), "x");
      expected.push(`${dir}/${name}`);
    }
  }
  expected.sort();
  const tool = new GlobFilesTool();
  const ctx = { cwd: root, extraAllowedDirectories: [], metadata: {}, fileTargetSeal: sealReadTargets([root]) };
  const pattern = "**/*.ts";
  const rows = [];
  for (const limit of [20, 200]) {
    const page = expected.slice(0, limit).join("\n");
    const samples = [];
    for (let i = 0; i <= ITERATIONS; i++) {
      reads = stats = 0;
      const start = performance.now();
      const result = await tool.execute({ path: root, pattern, limit }, ctx);
      const ms = performance.now() - start;
      const [header, ...paths] = result.output.split("\n");
      if (result.isError || !header.split("\t").includes("truncated") || paths.join("\n") !== page) {
        throw new Error(`Unexpected page at limit ${limit}: ${header}`);
      }
      if (reads < 2 || stats < limit + 1) throw new Error("Missing walk counters");
      if (i > 0) samples.push({ ms, reads, stats });
    }
    rows.push({
      limit,
      wallMs: summary(samples.map(s => s.ms)),
      readdir: summary(samples.map(s => s.reads)),
      stat: summary(samples.map(s => s.stats)),
      samples,
    });
  }
  console.log(JSON.stringify({ seed: SEED, files: expected.length, rows }, null, process.argv.includes("--json") ? 0 : 2));
} finally {
  rmSync(root, { recursive: true, force: true });
}
