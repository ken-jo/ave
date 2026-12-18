import { fork, spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";

const OUTPUT_LIMIT = 4_000;

const PHASE_PREFIX = "[gate phase] ";
const JOB_STOP_MS = 6_000;

export function reportGatePhase(message) {
  process.stderr.write(`${PHASE_PREFIX}${JSON.stringify(message)}\n`);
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
  return fork(script, args, { detached: true, env, silent: true });
}

function verifyJobCleanup(receipt) {
  if (readFileSync(receipt, "utf8") !== "0") {
    throw new Error(`Windows job cleanup unconfirmed (no empty-job receipt at ${receipt})`);
  }
}

async function stopOwnedProcesses(worker, browserPid, receipt) {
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
    verifyJobCleanup(receipt);
    return;
  }
  if (browserPid) {
    // The control launcher creates a process group for its own child.
    try { process.kill(-browserPid, "SIGKILL"); } catch (error) {
      if (error.code !== "ESRCH") throw error;
    }
  }
  // The worker and its direct run-as-node probe share this process group.
  if (worker.pid) {
    try { process.kill(-worker.pid, "SIGKILL"); } catch (error) {
      if (error.code !== "ESRCH") throw error;
    }
  }
}

export function superviseGate(worker, { stepMs, phaseMs, receipt, stop = (child, controlPid) => stopOwnedProcesses(child, controlPid, receipt), write = (chunk) => process.stdout.write(chunk) }) {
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
        await stop(worker, browserPid);
      } catch (stopError) {
        error.message += `\ntermination failed: ${stopError.message}`;
      } finally {
        worker.stdout.destroy();
        worker.stderr.destroy();
        if (worker.connected) worker.disconnect();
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
    worker.once("close", (code, signal) => {
      if (expiring) return;
      if (receipt) {
        try {
          verifyJobCleanup(receipt);
        } catch (error) {
          finish(new Error(`${error.message}; phase=${phase}; boot logs=${bootLogs}\n${stderr}`));
          return;
        }
      }
      finish(code === 0 ? undefined : new Error(`worker failed in ${phase} (exit=${code}, signal=${signal}); boot logs=${bootLogs}\n${stderr}`));
    });
  });
}
