import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { homedir, hostname, tmpdir, userInfo } from "node:os";
import { resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { escapeRegExp } from "../../src/shared/escape-reg-exp.ts";

const OUTPUT_LIMIT = 4_000;

const PHASE_PREFIX = "[gate phase] ";
const JOB_STOP_MS = 6_000;
const FILESYSTEM_MS = 3_000;
const FILESYSTEM_WORKER = fileURLToPath(new URL("./packaged-escape-gate-filesystem.mjs", import.meta.url));
const WORKSPACE = fileURLToPath(new URL("../../", import.meta.url)).replace(/[\\/]$/, "");

function pathVariants(path) {
  const forward = path.replaceAll("\\", "/");
  const back = path.replaceAll("/", "\\");
  return [path, forward, encodeURI(forward), back, JSON.stringify(back).slice(1, -1)];
}

function createDiagnosticRedactor(args) {
  const values = args.flatMap((arg, index) => {
    if (args[index - 1] === "--release-dir") return [...pathVariants(arg), ...pathVariants(resolve(arg))];
    if (!arg.startsWith("-")) return [arg];
    const equals = arg.indexOf("=");
    return equals < 0 ? [] : [arg.slice(equals + 1)];
  });
  const argumentPatterns = [...new Set(values.filter(Boolean))].map((value) =>
    new RegExp(`(?=(?<![\\w-])(${escapeRegExp(value)})(?![\\w-]))`, "dgiu"));
  const sensitivePatterns = [
    /(?=\b(?:hostname|pid|worker|control|probe)=("[^"]*"|[^\s,;\]]+))/dgiu,
    /(?=("(?:hostname|pid)"\s*:\s*(?:"(?:[^"\\]|\\.)*"|\d+|null)\s*,?))/dgiu,
    ...argumentPatterns,
  ];
  const roots = [
    [tmpdir(), "<temp>"],
    [process.env.RUNNER_TEMP, "<temp>"],
    [homedir(), "<home>"],
    [userInfo().homedir, "<home>"],
    [process.env.GITHUB_WORKSPACE, "<workspace>"],
    [WORKSPACE, "<workspace>"],
  ].filter(([root]) => root && root.length > 1).sort(([left], [right]) => right.length - left.length);
  const pathRoots = roots.flatMap(([root, placeholder]) =>
    [...new Set(pathVariants(root))].map((path) => [
      new RegExp(`(?:file:\\/\\/+)?${escapeRegExp(path)}(?=$|[\\\\/\\s"':;,)}\\]])`, "giu"),
      placeholder,
    ]));
  const identities = new Set([hostname(), process.env.COMPUTERNAME, userInfo().username, process.env.USERNAME, process.env.USER]);
  const identityPatterns = [...identities].filter(Boolean).map((identity) =>
    new RegExp(`(?<![\\w-])${escapeRegExp(identity)}(?![\\w-])`, "giu"));
  function redactText(message) {
    // Lookaheads capture spans without consuming input, including overlapping occurrences.
    const spans = sensitivePatterns.flatMap((pattern) =>
      Array.from(message.matchAll(pattern), (match) => match.indices[1]));
    spans.sort(([left], [right]) => left - right);
    const merged = [];
    for (const [start, end] of spans) {
      const previous = merged.at(-1);
      if (previous && start <= previous[1]) previous[1] = Math.max(previous[1], end);
      else merged.push([start, end]);
    }
    let result = "";
    let cursor = 0;
    for (const [start, end] of merged) {
      result += `${message.slice(cursor, start)}<redacted>`;
      cursor = end;
    }
    result += message.slice(cursor);
    for (const [pattern, placeholder] of pathRoots) result = result.replace(pattern, placeholder);
    // Other absolute paths can appear in a custom release directory or a stack trace.
    result = result.replace(/(?<![\w<>:/\\])(?:file:\/\/+|[a-z]:[\\/]|\\\\|\/)[^\s"'<>|,;)}\]]+/gi, "<path>");
    for (const pattern of identityPatterns) result = result.replace(pattern, "<redacted>");
    return result;
  }

  return (line) => {
    let diagnostic;
    try {
      diagnostic = JSON.parse(line);
    } catch {
      return redactText(line);
    }
    const redacted = JSON.stringify(diagnostic, (key, value) => {
      if (/^(?:hostname|pid)$/i.test(key)) return undefined;
      if (typeof value !== "string") return value;
      return argumentPatterns.some((pattern) => value.search(pattern) !== -1) ? "<redacted>" : redactText(value);
    });
    return redacted + (line.match(/\r?\n$/)?.[0] ?? "");
  };
}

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
    child.stdout.on("data", (chunk) => {
      output += chunk;
      if (operation !== "discover") output = output.slice(-OUTPUT_LIMIT);
    });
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

export async function ownPosixControl(executable, timeoutMs) {
  const token = randomBytes(32).toString("hex");
  let control;
  let pgid;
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
      if (!request.includes("\n")) {
        if (request.length > token.length + 32) socket.destroy();
        return;
      }
      const [helloToken, group, tail] = request.split("\n")[0].split(" ");
      const groupId = Number(group);
      if (helloToken !== token || !/^[1-9]\d*$/.test(group) || !Number.isSafeInteger(groupId)
        || groupId <= 1 || groupId > 0x7fffffff || tail !== undefined || control || stopping) return socket.destroy();
      pgid = groupId;
      control = socket;
      socket.removeListener("data", authenticate);
      socket.setTimeout(0);
      socket.write("1");
    }
    socket.on("data", authenticate);
  });
  const listen = new AbortController();
  let deadline;
  try {
    await new Promise((resolve, reject) => {
      if (timeoutMs !== undefined) {
        deadline = setTimeout(() => {
          listen.abort();
          reject(new Error(`gate timed out after ${timeoutMs}ms; phase=listener startup`));
        }, timeoutMs);
      }
      server.once("error", reject);
      server.listen({ port: 0, host: "127.0.0.1", signal: listen.signal }, resolve);
    });
  } finally {
    clearTimeout(deadline);
  }
  return {
    env: {
      AVE_GATE_CONTROL_PORT: String(server.address().port),
      AVE_GATE_CONTROL_TOKEN: token,
      AVE_GATE_EXECUTABLE: executable,
    },
    stop() {
      stopping ??= (async () => {
        server.close();
        for (const socket of connections) socket.destroy();
        if (!pgid) return;
        function groupExists() {
          try {
            process.kill(-pgid, 0);
            return true;
          } catch (error) {
            if (error.code === "ESRCH") return false;
            throw error;
          }
        }
        try {
          // Disconnect asks the wrapper to kill its own group. The saved ID
          // is only safe to probe because the wrapper may have already exited.
          const deadline = performance.now() + JOB_STOP_MS;
          while (groupExists()) {
            if (performance.now() >= deadline) {
              throw new Error("process group still present; ownership unconfirmed, signal skipped");
            }
            await delay(25);
          }
        } catch (error) {
          throw new Error(`POSIX control cleanup unconfirmed: ${error.message}`, { cause: error });
        }
      })();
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
export async function runWithGateLog(run, args = []) {
  const redact = createDiagnosticRedactor(args);
  const relay = spawn(process.execPath, ["-e", "process.stdin.pipe(process.stdout)"], {
    stdio: ["pipe", "inherit", "ignore"], windowsHide: true,
  });
  relay.on("error", () => {});
  relay.stdin.on("error", () => {});
  let closed = false;
  relay.once("close", () => { closed = true; });
  const forward = (line) => {
    if (!relay.stdin.destroyed && relay.stdin.writableLength < 64 * 1024) relay.stdin.write(redact(line));
  };
  const decoder = new StringDecoder("utf8");
  let transcript = "";
  let partial = "";
  let droppedLine = false;
  function write(chunk) {
    const decoded = typeof chunk === "string" ? chunk : decoder.write(chunk);
    transcript = (transcript + decoded).slice(-OUTPUT_LIMIT);
    // A path or logger field can span incoming chunks. Forward complete lines.
    const lines = decoded.split("\n");
    const tail = lines.pop();
    for (const line of lines) {
      if (!droppedLine && partial.length + line.length <= OUTPUT_LIMIT * 4) forward(`${partial}${line}\n`);
      partial = "";
      droppedLine = false;
    }
    if (!droppedLine && partial.length + tail.length <= OUTPUT_LIMIT * 4) partial += tail;
    else droppedLine = true;
  }
  let code = 0;
  let diagnostic = "";
  try {
    await run(write);
  } catch (error) {
    code = 1;
    const failure = `[packaged-escape-gate] FAILED: ${error.message}\n`;
    diagnostic = failure.split(/(?<=\n)/).map(redact).join("");
    try {
      await runGateFilesystem("save", tmpdir(), `${failure}\nlast forwarded output (before redaction):\n${transcript}\n`);
      diagnostic += "[packaged-escape-gate] saved diagnostic locally\n";
    } catch (writeError) {
      diagnostic += redact(`[packaged-escape-gate] diagnostic file write failed: ${writeError.message}\n`);
    }
  }
  write(decoder.end());
  if (!droppedLine && partial) forward(`${partial}\n`);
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
        error.cause = stopError;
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
        if (launched) {
          browserPid = Number(launched[1]);
          if (!expiring && phase === "control launch") phase = "control inspector handshake";
        }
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
          finish(new Error(`${error.message}; phase=${phase}; boot logs=${bootLogs}\n${stderr}`));
          return;
        }
      }
      finish(code === 0 ? undefined : new Error(`worker failed in ${phase} (exit=${code}, signal=${signal}); boot logs=${bootLogs}\n${stderr}`));
    });
  });
}
