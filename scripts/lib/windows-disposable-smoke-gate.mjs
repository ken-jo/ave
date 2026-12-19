import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { windowsPowerShellEnv, windowsPowerShellPath } from "./windows-powershell-env.mjs";

export const DISPOSABLE_SMOKE_ENV = "AVE_ALLOW_DISPOSABLE_WINDOWS_INSTALLER_SMOKE";

export function assertDisposableSmokeGate(env = process.env) {
  if (env[DISPOSABLE_SMOKE_ENV] !== "1") {
    throw new Error(
      `${DISPOSABLE_SMOKE_ENV}=1 is required because this smoke installs and uninstalls Ave for all users; use only a disposable Windows runner or VM`,
    );
  }
  if (
    env.GITHUB_ACTIONS === "true" &&
    env.RUNNER_OS !== "Windows"
  ) {
    throw new Error(
      "GitHub Actions disposable installer smoke requires RUNNER_OS=Windows",
    );
  }
}

export function assertUninstallDialogReport(report, { gui }) {
  if (report?.error) throw new Error(`dialog observer failed: ${report.error}`);
  if (!Array.isArray(report?.dialogs)) throw new Error("dialog observer returned no dialog list");
  if (report.dialogs.some(dialog => dialog.kind === "data")) {
    throw new Error(`uninstall displayed an unexpected data prompt: ${JSON.stringify(report)}`);
  }
  const confirmations = report.dialogs.filter(dialog => dialog.kind === "confirmation");
  if (gui ? confirmations.length === 0 : report.dialogs.length !== 0) {
    throw new Error(`unexpected uninstall dialogs: ${JSON.stringify(report)}`);
  }
  if (report.dialogs.some(dialog => dialog.visible !== true || dialog.topmost !== true)) {
    throw new Error(`uninstall dialog was not visible and topmost: ${JSON.stringify(report)}`);
  }
}

function runObserverProcess(command, args, { timeoutMs, env = process.env, onStdout } = {}) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error(`invalid process timeout for ${command}: ${timeoutMs}`);
  }
  return new Promise((resolvePromise, reject) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    let graceTimer = null;
    const child = spawn(command, args, {
      env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    const settle = (callback, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (graceTimer !== null) clearTimeout(graceTimer);
      callback(value);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      if (child.pid) {
        const taskkill = join(dirname(dirname(dirname(windowsPowerShellPath()))), "taskkill.exe");
        spawnSync(taskkill, ["/PID", String(child.pid), "/T", "/F"], {
          encoding: "utf8",
          windowsHide: true,
        });
      }
      graceTimer = setTimeout(() => {
        settle(
          reject,
          new Error(`process timed out after ${timeoutMs}ms and did not exit within the 5s termination grace (pid=${child.pid})\n${stdout + stderr}`),
        );
      }, 5_000);
    }, timeoutMs);
    child.stdout?.on("data", chunk => {
      onStdout?.(chunk);
      stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", chunk => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", error => settle(reject, error));
    child.on("close", (code, signal) => {
      const output = stdout + stderr;
      if (timedOut) {
        settle(reject, new Error(`process timed out after ${timeoutMs}ms\n${output}`));
        return;
      }
      if (code !== 0 || signal !== null) {
        settle(reject, new Error(`command failed (code=${code}, signal=${signal}): ${command}\n${output}`));
        return;
      }
      settle(resolvePromise, { code, signal, stdout, stderr, output });
    });
  });
}

export async function observeUninstallDialogs({
  executable,
  ownerSid,
  timeoutMs,
  launch,
  runObserver = runObserverProcess,
}) {
  assertDisposableSmokeGate();
  const directory = mkdtempSync(join(tmpdir(), "ave-uninstall-dialogs-"));
  const finishedPath = join(directory, "finished");
  const reportPath = join(directory, "report.json");
  const requestPath = join(directory, "request.json");
  const deadlineUnixMs = Date.now() + timeoutMs;
  writeFileSync(requestPath, JSON.stringify({
    executable, ownerSid, finishedPath, deadlineUnixMs,
  }));
  let ready;
  const readiness = new Promise(resolveReady => { ready = resolveReady; });
  let output = "";
  const observer = runObserver(windowsPowerShellPath(), [
    "-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
    "-File", fileURLToPath(new URL("./observe-windows-uninstall-dialogs.ps1", import.meta.url)),
    "-RequestPath", requestPath, "-ReportPath", reportPath,
  ], {
    timeoutMs, env: windowsPowerShellEnv(),
    onStdout(chunk) {
      output += chunk.toString("utf8");
      if (output.includes("AVE_UNINSTALL_DIALOG_OBSERVER_READY")) ready();
    },
  });
  try {
    let result;
    let launchError;
    try {
      await Promise.race([readiness, observer.then(() => { throw new Error("Dialog observer exited before launch"); })]);
      result = await launch(deadlineUnixMs);
    } catch (error) { launchError = error; }
    finally { writeFileSync(finishedPath, "finished"); }
    await observer;
    if (launchError) throw launchError;
    const report = JSON.parse(readFileSync(reportPath, "utf8").replace(/^\uFEFF/, ""));
    return { result, report };
  } finally { rmSync(directory, { recursive: true, force: true }); }
}
