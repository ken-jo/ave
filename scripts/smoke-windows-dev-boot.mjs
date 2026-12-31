import { spawn } from "node:child_process";
import { closeSync, mkdtempSync, openSync, writeSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  prepareElectronLaunchArgs,
  prepareElectronLaunchEnv,
} from "./lib/electron-launch-options.mjs";

const INSPECTOR_LINE = /^Debugger listening on (ws:\/\/127\.0\.0\.1:(?!9222\/)[1-9]\d*\/[\da-f-]+)$/u;
const REPOSITORY = fileURLToPath(new URL("..", import.meta.url));

class DevBootFailure extends Error {}

async function withDeadline(promise, timeoutMs, describe) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new DevBootFailure(describe())), timeoutMs);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

function parseLog(line) {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

export async function checkDevBoot(child, requestQuit, {
  bootTimeoutMs = 90_000,
  quitTimeoutMs = 30_000,
  onLine = () => {},
  onRawLine = () => {},
} = {}) {
  const boot = Promise.withResolvers();
  const closed = Promise.withResolvers();
  const failed = Promise.withResolvers();
  const shutdown = new AbortController();
  let interfaceLoaded = false;
  let interfaceDrawn = false;
  let inspectorUrl;
  let quitting = false;
  let mxcRuntimeRoot;
  const outputs = ["stdout", "stderr"].map((stream) => {
    const output = createInterface({ input: child[stream], crlfDelay: Infinity });
    output.on("line", (line) => {
      try {
        onRawLine(stream, line);
      } catch (error) {
        failed.reject(error);
        return;
      }
      const endpoint = stream === "stderr" && INSPECTOR_LINE.exec(line);
      if (endpoint) {
        inspectorUrl = endpoint[1];
      } else {
        const record = parseLog(line);
        if (mxcRuntimeRoot === undefined) {
          if (record?.mxcRuntimeRootState === "available") {
            mxcRuntimeRoot = "available";
          } else if (record?.mxcRuntimeRootState === "unavailable" && record.mxcRuntimeRootReason === "runtime-root-unproved") {
            mxcRuntimeRoot = "unavailable (runtime-root-unproved)";
          }
        }
        if (record?.msg === "main interface loaded" && record.reason === "bootstrap-complete") {
          if (!interfaceLoaded) onLine("main interface loaded (bootstrap-complete)");
          interfaceLoaded = true;
        }
        if (record?.msg === "main interface drawn" && record.reason === "bootstrap-complete") {
          if (!interfaceDrawn) onLine("main interface drawn (bootstrap-complete)");
          interfaceDrawn = true;
        }
        const message = record?.msg;
        if (message === "bootstrap failed" || message === "shutdown cleanup timed out"
          || (message === "failed to load index.html" && record.reason === "bootstrap-complete")) {
          failed.reject(new DevBootFailure(message));
        } else if (typeof message === "string" && message.startsWith("before-quit: shutdown cleanup failed:")) {
          failed.reject(new DevBootFailure("before-quit: shutdown cleanup failed"));
        }
      }
      if (interfaceDrawn && inspectorUrl) boot.resolve(inspectorUrl);
    });
    output.on("error", failed.reject);
    return output;
  });
  child.once("error", failed.reject);
  child.once("close", closed.resolve);
  child.once("exit", (code, signal) => {
    const status = signal ? `signal ${signal}` : `code ${code}`;
    if (!quitting) failed.reject(new DevBootFailure(`Development desktop exited before quit (${status})`));
    else if (code !== 0 || signal) failed.reject(new DevBootFailure(`Development desktop quit with ${status}`));
  });

  try {
    const url = await withDeadline(Promise.race([boot.promise, failed.promise]),
      bootTimeoutMs, () => interfaceLoaded && !interfaceDrawn
        ? "Timed out waiting for development desktop boot: the main window loaded its page but drew nothing"
        : "Timed out waiting for development desktop boot");
    quitting = true;
    const quitAndExit = async () => {
      await requestQuit(url, shutdown.signal);
      await closed.promise;
    };
    await withDeadline(Promise.race([quitAndExit(), failed.promise]),
      quitTimeoutMs, () => "Timed out waiting for development desktop to quit");
  } catch (error) {
    if (error instanceof DevBootFailure) onLine(error.message);
    throw error;
  } finally {
    shutdown.abort();
    for (const output of outputs) output.close();
    onLine(`mxc-runtime-root: ${mxcRuntimeRoot ?? "unknown (not-reported)"}`);
  }
}

async function requestInspectorQuit(url, signal) {
  const socket = new WebSocket(url);
  try {
    await new Promise((resolve, reject) => {
      socket.addEventListener("open", () => socket.send(JSON.stringify({
        id: 1,
        method: "Runtime.evaluate",
        params: {
          awaitPromise: true,
          expression: process.env.AVE_NATIVE_WINDOWS_QUERIES === "1"
            ? `(async (app) => {
              const drive = await globalThis[Symbol.for("ave.e2e.windowsQuery")](true);
              if (!drive) throw new Error("Missing system drive mapping");
              setImmediate(() => app.quit());
            })(require("electron").app)`
            : "((app) => { setImmediate(() => app.quit()); })(require('electron').app)",
          includeCommandLineAPI: true,
        },
      })), { once: true });
      socket.addEventListener("message", ({ data }) => {
        const reply = JSON.parse(data);
        if (reply.id !== 1) return;
        if (reply.error || reply.result?.exceptionDetails || !reply.result) {
          reject(new Error("Inspector rejected the development desktop quit request"));
        } else {
          resolve();
        }
      });
      socket.addEventListener("error", () => reject(new Error("Development desktop inspector connection failed")));
      socket.addEventListener("close", () => reject(new Error("Inspector disconnected before acknowledging quit")));
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  } finally {
    socket.close();
  }
}

export function createDevBootDirectories(jobRoot) {
  if (!jobRoot || !isAbsolute(jobRoot)) {
    throw new Error("Development desktop smoke requires the isolated Windows CI job");
  }
  const root = mkdtempSync(join(jobRoot, "tmp", "ave-dev-boot-"));
  return { root, home: join(root, "home"), profile: join(root, "profile") };
}

async function smokeWindowsDevBoot() {
  if (process.platform !== "win32" || process.env.AVE_CI_REQUIRE_EMPTY_JOB !== "1") {
    throw new Error("Development desktop smoke requires the isolated Windows CI job");
  }
  const { root, home, profile } = createDevBootDirectories(process.env.AVE_CI_JOB_ROOT);
  const env = prepareElectronLaunchEnv({
    ...process.env,
    AVE_HOME: home,
    AVE_LOG_FORMAT: "json",
    LOG_LEVEL: "info",
    NODE_ENV: "development",
  });
  const args = prepareElectronLaunchArgs([
    "--inspect=127.0.0.1:0",
    join(REPOSITORY, "dist/src/main/main.js"),
    `--user-data-dir=${profile}`,
  ], env);
  const log = openSync(join(root, "app.log"), "wx");
  let child;
  try {
    const { default: executable } = await import("electron");
    child = spawn(executable, args, { cwd: REPOSITORY, env, stdio: ["ignore", "pipe", "pipe"] });
    await checkDevBoot(child, requestInspectorQuit, {
      onLine: (line) => console.log(line),
      onRawLine: (stream, line) => writeSync(log, `${stream}: ${line}\n`),
    });
    console.log("Development desktop drew its main interface and exited with code 0.");
  } catch (error) {
    writeSync(log, `${error}\n`);
    throw error;
  } finally {
    // The enclosing job reaps the process tree if the launch or clean quit fails.
    if (child) {
      child.stdout.destroy();
      child.stderr.destroy();
      if (child.exitCode === null && child.signalCode === null) child.kill();
    }
    closeSync(log);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    await smokeWindowsDevBoot();
  } catch {
    console.error("Development desktop smoke failed.");
    process.exitCode = 1;
  }
}
