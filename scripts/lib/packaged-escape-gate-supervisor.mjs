import { spawn } from "node:child_process";
import { join } from "node:path";

const OUTPUT_LIMIT = 4_000;

async function stopOwnedProcesses(worker, browserPid) {
  if (process.platform === "win32") {
    if (worker.exitCode === null && worker.signalCode === null && worker.pid) {
      const killer = spawn(join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe"),
        ["/PID", String(worker.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
      try {
        await new Promise((resolve, reject) => {
          const deadline = setTimeout(() => {
            killer.kill("SIGKILL");
            killer.unref();
            reject(new Error("taskkill exceeded its 5s deadline"));
          }, 5_000);
          killer.once("error", (error) => {
            clearTimeout(deadline);
            reject(error);
          });
          killer.once("exit", (code) => {
            clearTimeout(deadline);
            if (code === 0) resolve();
            else reject(new Error(`taskkill exited with code ${code}`));
          });
        });
      } catch (error) {
        if (worker.exitCode === null && worker.signalCode === null) worker.kill("SIGKILL");
        throw error;
      }
    }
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

export function superviseGate(worker, { stepMs, phaseMs, stop = stopOwnedProcesses, write = (chunk) => process.stdout.write(chunk) }) {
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
    worker.on("message", (message) => {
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
    });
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
      finish(code === 0 ? undefined : new Error(`worker failed in ${phase} (exit=${code}, signal=${signal}); boot logs=${bootLogs}\n${stderr}`));
    });
  });
}
