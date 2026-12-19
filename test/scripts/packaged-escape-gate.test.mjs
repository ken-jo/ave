import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const gate = new URL("../../scripts/packaged-escape-gate.mjs", import.meta.url);

const fixture = process.argv[2];
const mode = process.argv[3] ?? "cleanup";
if (fixture === "--launch-fixture") {
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (context.parentURL === gate.href && specifier === "playwright") {
        const source = `
          export const _electron = { async launch() {
            if (${mode === "handshake"}) {
              process.stderr.write("2026-01-01T00:00:00Z pw:browser <launched> pid=456\\n");
            }
            await new Promise(() => setInterval(() => {}, 1_000));
          } };`;
        return { url: `data:text/javascript,${encodeURIComponent(source)}`, shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
  });
  Object.defineProperty(process, "platform", { value: "linux" });
  process.argv.splice(2, 2, "--gate-worker", "--target", "linux");
  await import(gate.href);
} else if (fixture === "--timeout-fixture") {
  const supervisor = new URL("../../scripts/lib/packaged-escape-gate-supervisor.mjs", import.meta.url);
  const modules = {
    "./lib/packaged-escape-gate-supervisor.mjs": `
      import childProcess, { spawn } from "node:child_process";
      import { EventEmitter } from "node:events";
      import { syncBuiltinESMExports } from "node:module";
      import { Server } from "node:net";
      import { PassThrough } from "node:stream";
      import {
        ownPosixControl as listen, runGateFilesystem as filesystem, superviseGate as supervise,
      } from ${JSON.stringify(supervisor.href)};
      export { reportGatePhase, runWithGateLog } from ${JSON.stringify(supervisor.href)};
      const mode = ${JSON.stringify(mode)};
      const cleanupError = new Error("POSIX control cleanup unconfirmed");
      export async function runGateFilesystem(operation, ...args) {
        if (operation !== "discover") return filesystem(operation, ...args);
        if (mode !== "discovery") return JSON.stringify("fixture");
        const original = spawn;
        childProcess.spawn = () => ({
          stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
          once() {}, kill() {}, unref() {},
        });
        syncBuiltinESMExports();
        try {
          return await filesystem(operation, args[0], args[1], 20);
        } finally {
          childProcess.spawn = original;
          syncBuiltinESMExports();
        }
      }
      export function ownPosixControl(executable, timeoutMs) {
        if (mode === "cleanup" || mode === "discovery") return { stop: async () => { throw cleanupError; } };
        if (mode !== "listener") return { stop: async () => {} };
        if (!Number.isFinite(timeoutMs)) throw new Error("listener started outside the watchdog");
        Server.prototype.listen = function () { return this; };
        return listen(executable, 20);
      }
      export function startGateWorker(script, args, { env }) {
        if (mode === "launch" || mode === "handshake") {
          return spawn(process.execPath, [${JSON.stringify(fileURLToPath(import.meta.url))}, "--launch-fixture", mode], {
            env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
          });
        }
        const worker = Object.assign(new EventEmitter(), {
          stdout: new PassThrough(), stderr: new PassThrough(), unref() {},
        });
        queueMicrotask(() => worker.stderr.write('[gate phase] {"phase":"control boot","budget":"control"}\\n'));
        return worker;
      }
      export const superviseGate = (worker, options) =>
        supervise(worker, {
          ...options,
          stop: () => { if (worker.kill) worker.kill("SIGKILL"); },
          phaseMs: { control: mode === "handshake" ? 100 : 20 },
        });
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
  process.argv.splice(2, 2, "--target", "linux");
  await import(gate.href);
} else {
  test("the watchdog names each startup stall", () => {
    const directory = mkdtempSync(join(tmpdir(), "ave-escape-startup-"));
    try {
      const results = [];
      for (const phase of ["discovery", "listener", "launch", "handshake"]) {
        const result = spawnSync(process.execPath, [fileURLToPath(import.meta.url), "--timeout-fixture", phase], {
          env: { ...process.env, TEMP: directory, TMP: directory, TMPDIR: directory },
          encoding: "utf8", timeout: 8_000, windowsHide: true,
        });
        assert.equal(result.status, 1, result.stderr);
        results.push(result.stdout.match(/timed out[^\n]*phase=([^;\n]+)/)?.[1]);
      }
      assert.deepEqual(results, ["executable discovery", "listener startup", "control launch", "control inspector handshake"]);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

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
