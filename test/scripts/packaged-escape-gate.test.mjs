import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const gate = new URL("../../scripts/packaged-escape-gate.mjs", import.meta.url);

if (process.argv[2] === "--timeout-fixture") {
  const supervisor = new URL("../../scripts/lib/packaged-escape-gate-supervisor.mjs", import.meta.url);
  const modules = {
    "./lib/packaged-executable-selection.mjs": 'export const findPackagedExecutable = () => "fixture";',
    "./lib/packaged-escape-gate-supervisor.mjs": `
      import { EventEmitter } from "node:events";
      import { PassThrough } from "node:stream";
      import { superviseGate as supervise } from ${JSON.stringify(supervisor.href)};
      export { reportGatePhase, runGateFilesystem, runWithGateLog } from ${JSON.stringify(supervisor.href)};
      const cleanupError = new Error("POSIX control cleanup unconfirmed");
      export const ownPosixControl = () => ({ stop: async () => { throw cleanupError; } });
      export function startGateWorker() {
        const worker = Object.assign(new EventEmitter(), {
          stdout: new PassThrough(), stderr: new PassThrough(), unref() {},
        });
        queueMicrotask(() => worker.stderr.write('[gate phase] {"phase":"control boot","budget":"control"}\\n'));
        return worker;
      }
      export const superviseGate = (worker, options) =>
        supervise(worker, { ...options, stop: () => {}, phaseMs: { control: 20 } });
    `,
  };
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (context.parentURL === gate.href && Object.hasOwn(modules, specifier)) {
        return { url: `data:text/javascript,${encodeURIComponent(modules[specifier])}`, shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
  });
  Object.defineProperty(process, "platform", { value: "linux" });
  process.argv.splice(2, 1, "--target", "linux");
  await import(gate.href);
} else {
  test("the gate reports the timeout and phase before a control cleanup failure", () => {
    const directory = mkdtempSync(join(tmpdir(), "ave-escape-timeout-"));
    try {
      const result = spawnSync(process.execPath, [fileURLToPath(import.meta.url), "--timeout-fixture"], {
        env: { ...process.env, TEMP: directory, TMP: directory, TMPDIR: directory },
        encoding: "utf8", timeout: 8_000, windowsHide: true,
      });
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stdout, /FAILED: control timed out after 20ms; phase=control boot[\s\S]*termination failed: POSIX control cleanup unconfirmed/);
      assert.equal(result.stdout.match(/POSIX control cleanup unconfirmed/g)?.length, 1);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
}
