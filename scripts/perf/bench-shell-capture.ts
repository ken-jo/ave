/** Run with bun scripts/perf/bench-shell-capture.ts --json [--base <base checkout>] for alternating pairs. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, write } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { ToolOutputArtifactStore } from "../../src/memory/tool-output-artifact-store.js";

if (process.versions.bun) {
  const run = spawnSync("node", ["--import", "tsx", ...process.argv.slice(1)], { stdio: "inherit" });
  if (run.error) throw run.error;
  process.exit(run.status ?? 1);
}

const SESSION = "6eb01b95-755a-454a-9e53-59b203a41f70";
const TOOL = "burst";
const SEED = 0x5eed;
const ITERATIONS = 9;
const baseIndex = process.argv.indexOf("--base");
const revisions = [{ revision: "head", Store: ToolOutputArtifactStore }];
if (baseIndex !== -1) {
  const root = process.argv[baseIndex + 1];
  assert.ok(root && !root.startsWith("--"), "Expected a base checkout after --base");
  const url = pathToFileURL(resolve(root, "src/memory/tool-output-artifact-store.ts"));
  const base: typeof import("../../src/memory/tool-output-artifact-store.js") = await import(url.href);
  assert.notEqual(base.ToolOutputArtifactStore, ToolOutputArtifactStore, "Expected a separate base checkout");
  revisions.unshift({ revision: "base", Store: base.ToolOutputArtifactStore });
}

async function measure(mib: number, chunkBytes: number) {
  const bytes = Buffer.alloc(mib * 1024 * 1024);
  let seed = SEED;
  for (let i = 0; i < bytes.length; i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    bytes[i] = 32 + ((seed >>> 24) % 95);
  }
  const text = bytes.toString("utf8");
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const sides = revisions.map(({ revision, Store }) => ({ revision, Store, samples: [] as number[], writes: 0 }));
  async function captureOnce(side: (typeof sides)[number], countWrites: boolean) {
    const root = mkdtempSync(join(tmpdir(), "shell-capture-"));
    try {
      const store = new side.Store(root);
      // Count real payload writes separately so timed captures use the production writer.
      if (countWrites) {
        store._writeForTest = (fd, buffer, offset, length, position) => new Promise((resolve, reject) => {
          side.writes++;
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
      return elapsed;
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
  for (const side of sides) {
    await captureOnce(side, true);
    assert.ok(side.writes > 0);
    await captureOnce(side, false);
  }
  for (let pair = 0; pair < ITERATIONS; pair++) {
    for (const side of pair % 2 === 0 ? sides : sides.toReversed()) {
      side.samples.push(await captureOnce(side, false));
    }
  }
  return sides.map(({ revision, samples, writes }) => {
    const sorted = samples.toSorted((a, b) => a - b);
    return {
      revision, mib, chunkBytes, writes, capturedBytes: bytes.length, sha256,
      medianMs: sorted[Math.floor(sorted.length / 2)], p90Ms: sorted[Math.ceil(sorted.length * 0.9) - 1], samples,
    };
  });
}

const rows = [await measure(1, 1024), await measure(4, 1024), await measure(4, 65_536)].flat();
if (process.argv.includes("--json")) {
  console.log(JSON.stringify({ platform: process.platform, arch: process.arch, node: process.version, seed: SEED, rows }));
} else {
  console.table(rows.map(({ revision, mib, chunkBytes, writes, medianMs, p90Ms }) =>
    ({ revision, mib, chunkBytes, writes, medianMs, p90Ms })));
}
