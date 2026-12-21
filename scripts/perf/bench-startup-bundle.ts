/**
 * After build:main, run bun scripts/perf/bench-startup-bundle.ts --json.
 * Parse the emitted static graph in a fresh process per sample. Never link or
 * evaluate application code. Bytes include the actual host's pin banners.
 */
import { execFileSync } from "node:child_process";
import { REPO_ROOT, WARMUP, cliOptions, stats } from "./memory-bench-support.js";

const { json, iterations } = cliOptions();
const probe = `
  import { readFileSync } from "node:fs";
  import { dirname, resolve } from "node:path";
  import { SourceTextModule } from "node:vm";

  const files = new Set([resolve("dist/src/main/main.js")]);
  let bytes = 0;
  const start = performance.now();
  for (const file of files) {
    const source = readFileSync(file);
    bytes += source.length;
    const module = new SourceTextModule(source.toString("utf8"), { identifier: file });
    for (const specifier of module.dependencySpecifiers) {
      if (specifier.startsWith(".")) files.add(resolve(dirname(file), specifier));
    }
  }
  console.log(JSON.stringify({ bytes, files: files.size, wallMs: performance.now() - start }));
`;

function sample(): { bytes: number; files: number; wallMs: number } {
  return JSON.parse(execFileSync("node", [
    "--experimental-vm-modules", "--random-seed=42", "--input-type=module", "-e", probe,
  ], { cwd: REPO_ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }));
}

for (let i = 0; i < WARMUP; i++) sample();
const samples = Array.from({ length: iterations }, sample);
const result = {
  warmup: WARMUP, iterations,
  hostInitialBytes: stats(samples.map(s => s.bytes)),
  initialFiles: stats(samples.map(s => s.files)),
  readAndParseMs: stats(samples.map(s => s.wallMs)),
};
console.log(json ? JSON.stringify(result) : result);
