import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

const OUTPUT_LIMIT = 4_000;

const PHASE_PREFIX = "[gate phase] ";
const JOB_STOP_MS = 6_000;
const FILESYSTEM_MS = 3_000;
const FILESYSTEM_WORKER = fileURLToPath(new URL("./packaged-escape-gate-filesystem.mjs", import.meta.url));

// The parent can exit even if the filesystem never completes the operation.
export function runGateFilesystem(operation, path, input, timeoutMs = FILESYSTEM_MS) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [FILESYSTEM_WORKER, operation, path], {
      stdio: ["pipe", "pipe", "pipe"], windowsHide: true,
    });
    let output = "";
    let stderr = "";
    const deadline = setTimeout(() => {
      child.kill("SIGKILL");
      child.stdin.destroy();
      child.stdout.destroy();
      child.stderr.destroy();
      child.unref();
      reject(Object.assign(new Error(`${operation} filesystem operation timed out after ${timeoutMs}ms`), {
        code: "GATE_FILESYSTEM_TIMEOUT",
      }));
    }, timeoutMs);
    child.stdin.on("error", () => {});
    child.stdin.end(input);
    child.stdout.on("data", (chunk) => { output = (output + chunk).slice(-OUTPUT_LIMIT); });
    child.stderr.on("data", (chunk) => { stderr = (stderr + chunk).slice(-OUTPUT_LIMIT); });
    child.once("error", (error) => {
      clearTimeout(deadline);
      reject(error);
    });
    child.once("close", (code) => {
      clearTimeout(deadline);
      if (code === 0) resolve(output);
      else reject(new Error(`${operation} filesystem operation failed (exit=${code})\n${stderr}`));
    });
  });
}

export function reportGatePhase(message) {
  process.stderr.write(`${PHASE_PREFIX}${JSON.stringify(message)}\n`);
}

export async function ownPosixControl(executable) {
  const token = randomBytes(32).toString("hex");
  let control;
  let stopping;
  const connections = new Set();
  const server = createServer((socket) => {
    connections.add(socket);
    socket.once("close", () => connections.delete(socket));
    socket.on("error", () => socket.destroy());
    socket.setTimeout(1_000, () => socket.destroy());
    let request = "";
    function authenticate(chunk) {
      request += chunk.toString();
      if (request.length < token.length) return;
      if (request !== token || control || stopping) return socket.destroy();
      control = socket;
      socket.removeListener("data", authenticate);
      socket.setTimeout(0);
      socket.write("1");
    }
    socket.on("data", authenticate);
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return {
    env: {
      AVE_GATE_CONTROL_PORT: String(server.address().port),
      AVE_GATE_CONTROL_TOKEN: token,
      AVE_GATE_EXECUTABLE: executable,
    },
    stop() {
      stopping ??= new Promise((resolve, reject) => {
        const deadline = setTimeout(() => {
          control?.destroy();
          reject(new Error("POSIX control cleanup unconfirmed"));
        }, JOB_STOP_MS);
        server.close(() => {
          clearTimeout(deadline);
          resolve();
        });
        for (const socket of connections) {
          if (socket === control) socket.end();
          else socket.destroy();
        }
      });
      return stopping;
    },
  };
}

export function startGateWorker(script, args, { env, jobLauncher, receipt }) {
  if (jobLauncher) {
    writeFileSync(receipt, "", { flag: "wx" });
    const worker = spawn(jobLauncher, ["--receipt", receipt, process.execPath, script, ...args], {
      env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true,
    });
    worker.stdin.on("error", () => {});
    return worker;
  }
  return spawn(process.execPath, [script, ...args], {
    detached: true, env, stdio: ["ignore", "pipe", "pipe"],
  });
}

async function verifyJobCleanup(receipt) {
  if (await runGateFilesystem("receipt", receipt) !== "0") {
    throw new Error(`Windows job cleanup unconfirmed (no empty-job receipt at ${receipt})`);
  }
}

async function stopOwnedProcesses(worker, receipt) {
  if (receipt) {
    // Owner EOF requests termination and an empty-job receipt even after the command exits.
    if (worker.exitCode === null && worker.signalCode === null) {
      await new Promise((resolve, reject) => {
        const deadline = setTimeout(() => {
          worker.kill("SIGKILL");
          reject(new Error("Windows job cleanup unconfirmed (launcher exceeded its deadline)"));
        }, JOB_STOP_MS);
        worker.once("exit", () => {
          clearTimeout(deadline);
          resolve();
        });
        worker.stdin.end();
      });
    }
    await verifyJobCleanup(receipt);
    return;
  }
  // The detached spawn creates our worker's group. Once its leader exits, the
  // numeric group ID is no longer an ownership proof. Control PIDs are log data.
  if (worker.pid && worker.exitCode === null && worker.signalCode === null) {
    try { process.kill(-worker.pid, "SIGKILL"); } catch (error) {
      if (error.code !== "ESRCH") throw error;
    }
  }
}

// The runner's output sink may block synchronous writes on Windows. Give it
// a separate process and never wait indefinitely for that process to drain.
export async function runWithGateLog(run) {
  const relay = spawn(process.execPath, ["-e", "process.stdin.pipe(process.stdout)"], {
    stdio: ["pipe", "inherit", "ignore"], windowsHide: true,
  });
  relay.on("error", () => {});
  relay.stdin.on("error", () => {});
  let closed = false;
  relay.once("close", () => { closed = true; });
  const write = (chunk) => {
    if (!relay.stdin.destroyed && relay.stdin.writableLength < 64 * 1024) relay.stdin.write(chunk);
  };
  let code = 0;
  let diagnostic = "";
  try {
    await run(write);
  } catch (error) {
    code = 1;
    diagnostic = `[packaged-escape-gate] FAILED: ${error.message}\n`;
    try {
      const file = await runGateFilesystem("save", tmpdir(), diagnostic);
      diagnostic += `[packaged-escape-gate] saved diagnostic: ${file}\n`;
    } catch (writeError) {
      diagnostic += `[packaged-escape-gate] diagnostic file write failed: ${writeError.message}\n`;
    }
  }
  if (!closed) {
    await new Promise((resolve) => {
      const deadline = setTimeout(() => {
        relay.kill("SIGKILL");
        relay.stdin.destroy();
        relay.unref();
        resolve();
      }, 1_000);
      relay.once("close", () => {
        clearTimeout(deadline);
        resolve();
      });
      relay.stdin.end(diagnostic);
    });
  }
  return code;
}

export function superviseGate(worker, {
  stepMs, phaseMs, receipt, control, stop = (child) => stopOwnedProcesses(child, receipt), write, onControlLaunch,
}) {
  return new Promise((resolve, reject) => {
    let phase = "worker setup";
    let bootLogs = "(none yet)";
    let launchedAt;
    let browserPid;
    let probePid;
    let phaseTimer;
    let stdout = "";
    let stderr = "";
    let partialLine = "";
    let settled = false;
    let expiring = false;

    function finish(error) {
      if (settled) return;
      settled = true;
      clearTimeout(stepTimer);
      clearTimeout(phaseTimer);
      if (error) reject(error);
      else resolve();
    }

    async function expire(limit, ms) {
      if (settled || expiring) return;
      expiring = true;
      clearTimeout(stepTimer);
      clearTimeout(phaseTimer);
      const workerPid = worker.exitCode === null && worker.signalCode === null ? worker.pid : null;
      const error = new Error(
        `${limit} timed out after ${ms}ms; phase=${phase}; live or last observed child pids: worker=${workerPid ?? "none"}, control=${browserPid ?? "none"}, probe=${probePid ?? "none"}; boot logs=${bootLogs}; control boot start=${launchedAt ?? "unknown"}\nlast stdout:\n${stdout || "(empty)"}\nlast stderr:\n${stderr || "(empty)"}`,
      );
      try {
        await Promise.all([stop(worker), control?.stop()]);
      } catch (stopError) {
        error.message += `\ntermination failed: ${stopError.message}`;
      } finally {
        worker.stdout.destroy();
        worker.stderr.destroy();
        worker.unref();
        finish(error);
      }
    }

    const stepTimer = setTimeout(() => expire("gate", stepMs), stepMs);
    function updatePhase(message) {
      if (expiring) return;
      phase = message.phase;
      bootLogs = message.bootLogs ?? bootLogs;
      launchedAt = message.launchedAt ?? launchedAt;
      if (message.launchedAt !== undefined) onControlLaunch?.(message.launchedAt);
      if ("probePid" in message) probePid = message.probePid;
      if (message.budget) {
        clearTimeout(phaseTimer);
        const ms = phaseMs[message.budget];
        if (ms) phaseTimer = setTimeout(() => expire(message.budget, ms), ms);
      }
    }
    worker.stdout.on("data", (chunk) => {
      stdout = (stdout + chunk).slice(-OUTPUT_LIMIT);
      write(chunk);
    });
    worker.stderr.on("data", (chunk) => {
      stderr = (stderr + chunk).slice(-OUTPUT_LIMIT);
      // Track the control launcher before its inspector handshake returns.
      const lines = (partialLine + chunk).split("\n");
      partialLine = lines.pop().slice(-OUTPUT_LIMIT);
      for (const line of lines) {
        if (line.startsWith(PHASE_PREFIX)) {
          try {
            updatePhase(JSON.parse(line.slice(PHASE_PREFIX.length)));
          } catch {
            // A partial or malformed record is retained in the stderr diagnostics.
          }
          continue;
        }
        const launched = line.match(/^\d{4}-\d{2}-\d{2}T[0-9:.]+Z pw:browser <launched> pid=(\d+)\s*$/);
        const exited = line.match(/^\d{4}-\d{2}-\d{2}T[0-9:.]+Z pw:browser \[pid=(\d+)\] <process did exit:/);
        if (launched) browserPid = Number(launched[1]);
        if (exited && Number(exited[1]) === browserPid) browserPid = undefined;
      }
    });
    worker.once("error", (error) => {
      if (!expiring) finish(error);
    });
    worker.once("exit", () => {
      control?.stop().catch(() => {});
    });
    worker.once("close", async (code, signal) => {
      if (expiring) return;
      clearTimeout(stepTimer);
      clearTimeout(phaseTimer);
      try {
        await control?.stop();
      } catch (error) {
        finish(error);
        return;
      }
      if (expiring) return;
      if (receipt) {
        try {
          await verifyJobCleanup(receipt);
        } catch (error) {
          if (code !== 0 || error.code !== "GATE_FILESYSTEM_TIMEOUT") {
            finish(new Error(`${error.message}; phase=${phase}; boot logs=${bootLogs}\n${stderr}`));
            return;
          }
          write(`[packaged-escape-gate] warning: ${error.message}\n`);
        }
      }
      finish(code === 0 ? undefined : new Error(`worker failed in ${phase} (exit=${code}, signal=${signal}); boot logs=${bootLogs}\n${stderr}`));
    });
  });
}
