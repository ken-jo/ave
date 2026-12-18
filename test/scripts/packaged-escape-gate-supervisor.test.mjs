import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { superviseGate } from "../../scripts/lib/packaged-escape-gate-supervisor.mjs";

function fakeWorker() {
  return Object.assign(new EventEmitter(), {
    pid: 123,
    exitCode: null,
    signalCode: null,
    connected: true,
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    disconnect() { this.connected = false; },
    unref() {},
  });
}

test("the control deadline rejects when the child never reports readiness", { timeout: 1_000 }, async () => {
  const worker = fakeWorker();
  const requests = [];
  const result = superviseGate(worker, {
    stepMs: 5_000,
    phaseMs: { control: 20 },
    stop: (...args) => requests.push(args),
    write: () => {},
  });
  worker.stderr.write('[gate phase] {"phase":"control inspector handshake","budget":"control","bootLogs":"profile/logs"}\n');
  worker.stdout.write("boot began\n");
  worker.stderr.write("2026-01-01T00:00:00Z pw:browser <laun");
  worker.stderr.write("ched> pid=456\nlast control stderr\n");
  await assert.rejects(result, /control timed out after 20ms; phase=control inspector handshake;.*worker=123, control=456.*boot logs=profile\/logs[\s\S]*boot began[\s\S]*last control stderr/);
  assert.deepEqual(requests, [[worker, 456]]);
  assert.equal(worker.stdout.destroyed && worker.stderr.destroyed, true);
  assert.equal(worker.connected, false);
});

test("the step deadline rejects if output stays open after worker exit", { timeout: 1_000 }, async () => {
  const worker = fakeWorker();
  const requests = [];
  const result = superviseGate(worker, {
    stepMs: 20,
    phaseMs: {},
    stop: (...args) => requests.push(args),
    write: () => {},
  });
  worker.stderr.write('[gate phase] {"phase":"scratch cleanup"}\n');
  worker.exitCode = 0;
  worker.emit("exit", 0);
  await assert.rejects(result, /gate timed out after 20ms; phase=scratch cleanup;.*worker=none/);
  assert.deepEqual(requests, [[worker, undefined]]);
});
