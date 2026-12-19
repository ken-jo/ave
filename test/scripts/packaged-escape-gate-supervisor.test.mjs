import assert from "node:assert/strict";
import childProcess, { execFileSync, spawn, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { connect } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { ownPosixControl, reportGatePhase, runGateFilesystem, runWithGateLog, startGateWorker, superviseGate } from "../../scripts/lib/packaged-escape-gate-supervisor.mjs";

import { windowsJobLauncherPath } from "../../scripts/prepare-windows-job.mjs";

function creationTime(pid) {
  assert(Number.isSafeInteger(pid) && pid > 0);
  const script = `$ErrorActionPreference = 'Stop'
    $item = [System.Diagnostics.Process]::GetProcesses() | Where-Object Id -EQ ${pid}
    if ($item) {
      try { $item.StartTime.ToFileTimeUtc() }
      catch { if (!$item.HasExited) { throw } }
    }`;
  return execFileSync("powershell.exe", [
    "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64"),
  ], { encoding: "utf8", timeout: 5_000, windowsHide: true }).trim();
}

async function childFixture(mode, directory) {
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30_000)"], {
    stdio: ["ignore", "inherit", "inherit"], windowsHide: true,
  });
  const created = creationTime(child.pid);
  assert.match(created, /^\d+$/);
  writeFileSync(join(directory, "descendant.json"), JSON.stringify({ pid: child.pid, created }));
  reportGatePhase({ phase: "descendant holding output open", budget: "probe" });
  if (mode === "root-exits") process.exit(7);
  // Fill the runner's unread pipe and then keep the job open until the phase deadline.
  for (let index = 0; index < 128; index += 1) process.stdout.write("x".repeat(16_384));
}

async function supervisorFixture(mode, directory) {
  process.exitCode = await runWithGateLog(async (write) => {
    const receipt = join(directory, "receipt");
    const jobLauncher = fileURLToPath(new URL(`../../${windowsJobLauncherPath().replaceAll("\\", "/")}`, import.meta.url));
    const worker = startGateWorker(fileURLToPath(import.meta.url), ["--worker-fixture", mode, directory], {
      env: process.env, jobLauncher, receipt,
    });
    await superviseGate(worker, { stepMs: 10_000, phaseMs: { probe: 1_500 }, receipt, write });
  });
}

function fakeWorker() {
  return Object.assign(new EventEmitter(), {
    pid: 123,
    exitCode: null,
    signalCode: null,
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    unref() {},
  });
}

const [fixture, mode, directory] = process.argv.slice(2);
if (fixture === "--worker-fixture") await childFixture(mode, directory);
else if (fixture === "--supervisor-fixture") await supervisorFixture(mode, directory);
else if (fixture === "--redaction-fixture") {
  const [releaseDir, otherValue, trailingValue] = process.argv.slice(3);
  process.exitCode = await runWithGateLog(async (write) => {
    const home = join(homedir(), "private", "control.log");
    write(Buffer.from(`streamed path=${home.slice(0, 5)}`));
    write(Buffer.from(`${home.slice(5)}\n`));
    write(`release=${releaseDir}, option=${otherValue}\n`);
    write(`before [${releaseDir}${trailingValue}] after\n`);
    write("pid=76543, worker=65432\n");
    write('{"pid":123,"phase":"launch"}\n');
    throw new Error(`release=${resolve(releaseDir)}\n`
      + JSON.stringify({
        hostname: "unrelated-runner.example", pid: 87654, home, temp: tmpdir(), releaseDir,
        details: [`embedded [${releaseDir}${trailingValue}]`, { option: `flag=${otherValue}`, pid: 98765 }],
      }));
  }, ["--release-dir", releaseDir, `--option=${otherValue}`]);
}
else if (fixture === "--posix-worker") {
  const wrapper = fileURLToPath(new URL("../../scripts/lib/packaged-escape-gate-control.mjs", import.meta.url));
  const launcher = spawn(process.execPath, [wrapper, "-e", "console.log(process.pid); setInterval(() => {}, 1000)"], {
    detached: true,
    stdio: ["ignore", "pipe", "inherit"],
  });
  launcher.stdout.once("data", (chunk) => {
    writeFileSync(join(directory, "group.json"), JSON.stringify([launcher.pid, Number(chunk)]));
    const reportLaunch = () => reportGatePhase({ phase: "control running", budget: "control" });
    reportLaunch();
    if (mode === "root-exits") process.exit(7);
  });
}
else {
  for (const [releaseDir, trailingValue] of [
    ["pid", "=941"],
    ["worker", "=941"],
    [String.raw`C:\Private pid=123 Builds\Ave\release`, ""],
    ["pid=123 Private Builds", ""],
    ["Restricted Notes pid", "=941"],
    ["Confidential Archive", ""],
  ]) {
    test(`CI diagnostics redact paths and logger identity but the local failure retains them (${releaseDir})`, async () => {
      const directory = mkdtempSync(join(tmpdir(), "ave-escape-redaction-"));
      try {
        const otherValue = "private option value";
        const result = spawnSync(process.execPath, [
          fileURLToPath(import.meta.url), "--redaction-fixture", releaseDir, otherValue, trailingValue,
        ], {
          env: { ...process.env, TEMP: directory, TMP: directory, TMPDIR: directory },
          encoding: "utf8", timeout: 8_000, windowsHide: true,
        });
        assert.equal(result.status, 1, result.stderr);
        assert.match(result.stdout, /streamed path=<home>[\\/]/);
        assert.match(result.stdout, /"home":"<home>/);
        assert.match(result.stdout, /"temp":"<temp>"/);
        const output = result.stdout.replaceAll("<argument>", "<redacted>");
        const embedded = /before \[([^\n]*)\] after/.exec(output);
        assert(embedded, "CI output must preserve the text surrounding the embedded argument");
        const payload = embedded[1].replaceAll("<redacted>", "");
        // Every substring of length three or more contains a three-character substring.
        for (let index = 0; index <= releaseDir.length - 3; index += 1) {
          assert(!payload.includes(releaseDir.slice(index, index + 3)), "CI output contains an argument fragment");
        }
        assert.doesNotMatch(payload, /\d/);
        assert.equal(embedded[1], trailingValue ? "<redacted>=<redacted>" : "<redacted>");
        const pidField = releaseDir === "pid" ? "<redacted>" : "pid";
        const workerField = releaseDir === "worker" ? "<redacted>" : "worker";
        assert(output.split("\n").includes(`${pidField}=<redacted>, ${workerField}=<redacted>`));
        assert.match(output, /release=<redacted>, option=<redacted>/);
        assert.match(output, /FAILED: release=<redacted>/);
        const jsonLines = result.stdout.split(/\r?\n/).filter((line) => line.startsWith("{"));
        assert.equal(jsonLines.length, 2);
        const [launch, failureDiagnostic] = jsonLines.map((line) => JSON.parse(line));
        assert.deepEqual(launch, { phase: "launch" });
        assert.deepEqual(failureDiagnostic, {
          home: failureDiagnostic.home,
          temp: "<temp>",
          releaseDir: "<redacted>",
          details: ["<redacted>", { option: "<redacted>" }],
        });
        for (const privateText of [homedir(), directory, "hostname", "unrelated-runner.example", "87654", "98765", "failure.log"]) {
          assert(!result.stdout.includes(privateText), "CI output contains private diagnostic text");
        }
        const [diagnostic] = readdirSync(directory);
        const failure = readFileSync(join(directory, diagnostic, "failure.log"), "utf8");
        assert(failure.includes(JSON.stringify(join(homedir(), "private", "control.log"))));
        assert.match(failure, /"hostname":"unrelated-runner.example"/);
        assert(failure.includes(releaseDir));
        assert(failure.includes(otherValue));
      } finally {
        await runGateFilesystem("remove", directory);
      }
    });
  }

  test("a stuck receipt read cannot hold the supervisor open", {
    skip: process.platform === "win32", timeout: 2_000,
  }, async (context) => {
    const directory = mkdtempSync(join(tmpdir(), "ave-escape-fs-"));
    const receipt = join(directory, "receipt");
    try {
      const fifo = spawnSync("mkfifo", [receipt], { encoding: "utf8" });
      if (fifo.status !== 0 && /Operation not supported/.test(fifo.stderr)) {
        context.skip("temporary filesystem has no FIFO support");
        return;
      }
      assert.equal(fifo.status, 0, fifo.stderr);
      await assert.rejects(runGateFilesystem("receipt", receipt, undefined, 200), {
        code: "GATE_FILESYSTEM_TIMEOUT",
      });
    } finally {
      await runGateFilesystem("remove", directory);
    }
  });

  test("the supervisor rejects a zero exit when the empty-job receipt read times out", {
    timeout: 5_000,
  }, async (context) => {
    const reader = Object.assign(fakeWorker(), { stdin: new PassThrough(), kill: context.mock.fn() });
    const spawnReader = context.mock.method(childProcess, "spawn", () => reader);
    syncBuiltinESMExports();
    try {
      const worker = fakeWorker();
      const verdict = superviseGate(worker, {
        stepMs: 1_000, phaseMs: {}, receipt: "fixture-receipt", write: () => {},
      });
      worker.exitCode = 0;
      worker.emit("close", 0);
      await assert.rejects(verdict, /receipt filesystem operation timed out.*phase=worker setup/);
      assert.equal(spawnReader.mock.callCount(), 1);
      assert.deepEqual(spawnReader.mock.calls[0].arguments[1].slice(1), ["receipt", "fixture-receipt"]);
      assert.equal(reader.kill.mock.calls[0].arguments[0], "SIGKILL");
    } finally {
      spawnReader.mock.restore();
      syncBuiltinESMExports();
    }
  });

  test("boot diagnostics extract the readiness timestamp from production logs", async () => {
    const directory = mkdtempSync(join(tmpdir(), "ave-escape-boot-"));
    try {
      writeFileSync(join(directory, "ave-2026-01-01.log"), '{"time":123,"msg":"boot: ready (1 tools, 2 plugins, 3 mcp)"}\n');
      assert.equal(await runGateFilesystem("boot", directory), "123");
    } finally {
      await runGateFilesystem("remove", directory);
    }
  });

  test("POSIX cleanup reports a live group after its owner disconnects without signaling it", {
    skip: process.platform === "win32", timeout: 8_000,
  }, async (context) => {
    const control = await ownPosixControl(process.execPath);
    const groupId = 456;
    const socket = connect({ host: "127.0.0.1", port: Number(control.env.AVE_GATE_CONTROL_PORT) });
    const kill = context.mock.method(process, "kill", (pid, signal) => {
      assert.equal(pid, -groupId);
      assert.equal(signal, 0);
    });
    try {
      socket.write(`${control.env.AVE_GATE_CONTROL_TOKEN} ${groupId}\n`);
      for await (const chunk of socket) {
        assert.equal(chunk.toString(), "1");
        socket.end();
      }
      await assert.rejects(control.stop(), /cleanup unconfirmed: process group still present; ownership unconfirmed, signal skipped/);
      assert(kill.mock.callCount() > 0);
    } finally {
      socket.destroy();
      await control.stop().catch(() => {});
    }
  });

  for (const scenario of ["deadline", "root-exits"]) {
    test(`POSIX control group is reaped when the ${scenario} scenario fails`, {
      skip: process.platform === "win32", timeout: 10_000,
    }, async () => {
      const directory = mkdtempSync(join(tmpdir(), "ave-escape-posix-"));
      const control = await ownPosixControl(process.execPath);
      try {
        const worker = startGateWorker(fileURLToPath(import.meta.url), ["--posix-worker", scenario, directory], {
          env: { ...process.env, ...control.env },
        });
        await assert.rejects(
          superviseGate(worker, { stepMs: 3_000, phaseMs: { control: 100 }, control, write: () => {} }),
          scenario === "root-exits" ? /exit=7/ : /control timed out/,
        );
        const [pgid, controlPid] = JSON.parse(readFileSync(join(directory, "group.json"), "utf8"));
        assert(Number.isSafeInteger(pgid) && pgid > 0);
        assert(Number.isSafeInteger(controlPid) && controlPid > 0);
        assert.throws(() => process.kill(-pgid, 0), { code: "ESRCH" });
      } finally {
        await control.stop();
      }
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
    assert.deepEqual(requests, [[worker]]);
    assert.equal(worker.stdout.destroyed && worker.stderr.destroyed, true);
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
    assert.deepEqual(requests, [[worker]]);
  });

  for (const scenario of ["deadline", "root-exits"]) {
    test(`Windows job reaps the pipe holder when the ${scenario} scenario fails`, {
      skip: process.platform !== "win32", timeout: 22_000,
    }, async () => {
      const directory = mkdtempSync(join(tmpdir(), "ave-escape-regression-"));
      const supervisor = spawn(process.execPath, [fileURLToPath(import.meta.url), "--supervisor-fixture", scenario, directory], {
        env: { ...process.env, TEMP: directory, TMP: directory, TMPDIR: directory },
        stdio: ["ignore", "pipe", "ignore"], windowsHide: true,
      });
      try {
        // Leave stdout unread to reproduce a stalled runner log consumer.
        const exit = await new Promise((resolve, reject) => {
          const bound = setTimeout(() => reject(new Error("supervisor exceeded 15 seconds")), 15_000);
          supervisor.once("error", (error) => {
            clearTimeout(bound);
            reject(error);
          });
          supervisor.once("exit", (code) => {
            clearTimeout(bound);
            resolve(code);
          });
        });
        const { pid, created } = JSON.parse(readFileSync(join(directory, "descendant.json"), "utf8"));
        assert.notEqual(creationTime(pid), created, `original descendant ${pid} is still alive`);
        assert.equal(exit, 1);
        assert.equal(readFileSync(join(directory, "receipt"), "utf8"), "0");
        const [diagnostic] = readdirSync(directory).filter((name) => name.startsWith("ave-escape-diagnostic-"));
        const failure = readFileSync(join(directory, diagnostic, "failure.log"), "utf8");
        assert.match(failure, /descendant holding output open/);
        assert.match(failure, scenario === "deadline" ? /probe timed out after 1500ms/ : /exit=7/);
      } finally {
        if (supervisor.exitCode === null && supervisor.signalCode === null) supervisor.kill("SIGKILL");
        supervisor.stdout.destroy();
      }
    });
  }
}
