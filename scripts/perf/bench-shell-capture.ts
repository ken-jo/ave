/** Run with bun scripts/perf/bench-shell-capture.ts --json on each revision. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, write } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ToolOutputArtifactStore } from "../../src/memory/tool-output-artifact-store.js";

if (process.versions.bun) {
  const run = spawnSync("node", ["--import", "tsx", ...process.argv.slice(1)], { stdio: "inherit" });
  if (run.error) throw run.error;
  process.exit(run.status ?? 1);
}

const SESSION = "6eb01b95-755a-454a-9e53-59b203a41f70";
const TOOL = "burst";
const SEED = 0x5eed;
const ITERATIONS = 7;

async function measure(mib: number, chunkBytes: number) {
  const bytes = Buffer.alloc(mib * 1024 * 1024);
  let seed = SEED;
  for (let i = 0; i < bytes.length; i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    bytes[i] = 32 + ((seed >>> 24) % 95);
  }
  const text = bytes.toString("utf8");
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const samples: number[] = [];
  let writes = 0;
  for (let trial = -1; trial <= ITERATIONS; trial++) {
    const root = mkdtempSync(join(tmpdir(), "shell-capture-"));
    try {
      const store = new ToolOutputArtifactStore(root);
      // Count real payload writes separately so timed captures use the production writer.
      if (trial === -1) {
        store._writeForTest = (fd, buffer, offset, length, position) => new Promise((resolve, reject) => {
          writes++;
          write(fd, buffer, offset, length, position, (error, written) => {
            if (error) reject(error);
            else resolve(written);
          });
        });
      }
      const start = performance.now();
      const capture = store.start(SESSION, TOOL);
      for (let offset = 0; offset < bytes.length; offset += chunkBytes) {
        if (!capture.append(bytes.subarray(offset, offset + chunkBytes))) await capture.waitForDrain();
      }
      const info = await capture.finish();
      const elapsed = performance.now() - start;
      assert.equal(info.status, "complete");
      assert.equal(info.observedBytes, bytes.length);
      assert.equal(info.capturedBytes, bytes.length);
      assert.equal(info.capturedChars, text.length);
      assert.equal(info.sha256, sha256);
      assert.equal(store.read(SESSION, TOOL, info), text);
      if (trial > 0) samples.push(elapsed);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
  assert.ok(writes > 0);
  const sorted = samples.toSorted((a, b) => a - b);
  return {
    mib, chunkBytes, writes, capturedBytes: bytes.length, sha256,
    medianMs: sorted[Math.floor(sorted.length / 2)], p90Ms: sorted[Math.ceil(sorted.length * 0.9) - 1], samples,
  };
}

const rows = [await measure(1, 1024), await measure(4, 1024), await measure(4, 65_536)];
if (process.argv.includes("--json")) {
  console.log(JSON.stringify({ platform: process.platform, arch: process.arch, node: process.version, seed: SEED, rows }));
} else {
  console.table(rows.map(({ mib, chunkBytes, writes, medianMs, p90Ms }) => ({ mib, chunkBytes, writes, medianMs, p90Ms })));
}
