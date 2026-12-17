import { errorMessage } from "../../shared/error-message.js";
import { statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, posix, sep } from "node:path";
import type { Readable, Writable } from "node:stream";
import { getWindowsHolderBackendPlan } from "../../permissions/sandbox-capability.js";
import { isOfflineHolderConfinementActive, isWindowsBackgroundConfinementRuntimeActive } from "../../permissions/os-sandbox.js";
import { spawnLinuxOfflineHolder, spawnMxcBundledHolder, spawnSeatbeltOfflineHolder } from "../../sandbox/wrap-bundled-command.js";
import { isAveHomePrivacyVerifiedAtBoot } from "../../shared/ave-home.js";
import { BROWSER_CODE_METHODS, type BrowserCodeMethod } from "../../shared/browser-tools.js";
import { hasOnlyKeys, isRecord } from "../../shared/is-record.js";
import { createLogger } from "../../lib/logger.js";
import { raceWithTimeout } from "../../shared/abortable-deadline.js";
import { assertMxcHolderReplacementScopeAvailable } from "../../permissions/mxc-holder-lifetime.js";
import { containerHolderStopMs, TOOL_TIMEOUT_POLICY } from "../../shared/tool-timeout-policy.js";
import { posixExecutableReadRoot } from "../../shared/posix-executable-read-root.js";
import { win32SystemBinary } from "../../shared/windows-system-path.js";
import { buildSafeChildEnv } from "../../tools/safe-env.js";
import { mainDir } from "../main-paths.js";
import {
  BROWSER_CODE_LIMITS,
  CODE_SANDBOX_CHILD_FILE,
  decodeCodeSandboxFrames,
  encodeCodeSandboxFrame,
  type BrowserCodeCallPayload,
  type CodeSandboxHostMessage,
} from "./browser-code-sandbox-protocol.js";

const HOLDER_LABEL = "browser-code-sandbox";
const log = createLogger(HOLDER_LABEL);

type BrowserCodeConfinement = "macos-seatbelt" | "linux-container" | "windows-mxc";

export class BrowserCodeHostRefusalError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BrowserCodeHostRefusalError";
  }
}

export class BrowserCodeSandboxProcessError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "BrowserCodeSandboxProcessError";
    this.code = code;
  }
}

export interface RunBrowserCodeOptions {
  readonly code: string;
  readonly signal?: AbortSignal;
  readonly startupTimeoutMs?: number;
  readonly executionBudgetMs?: number;
  readonly dispatch: (
    method: BrowserCodeMethod,
    args: Record<string, unknown>,
    signal: AbortSignal,
  ) => Promise<{ readonly ok: true; readonly result: BrowserCodeCallPayload } | { readonly ok: false; readonly error: string; readonly hostRefused?: true }>;
}

export interface RunBrowserCodeOutcome {
  readonly value: unknown;
  readonly logs: string[];
  readonly calls: number;
  readonly confinement: BrowserCodeConfinement;
}

/** Narrow Node --permission --allow-fs-read strictly to the child bundle directory (and enclosing .asar when packaged). */
export function resolveCodeSandboxReadRoots(entryPath: string): string[] {
  const roots = [dirname(entryPath)];
  const parts = entryPath.split(/[\\/]/u);
  const asarIdx = parts.findIndex((segment) => segment.toLowerCase().endsWith(".asar"));
  if (asarIdx >= 0) {
    const asarRoot = parts.slice(0, asarIdx + 1).join(sep);
    if (asarRoot) roots.push(asarRoot);
  }
  return [...new Set(roots)];
}

/** POSIX OS offline holders grant the runtime Contents/folder, bundle directory, and (for unpacked checkouts) only its nearest package.json scope file. */
export function resolveCodeSandboxPosixReadRoots(
  command: string,
  entryPath: string,
  platform: NodeJS.Platform = process.platform,
): string[] {
  const roots = [posixExecutableReadRoot(command, platform), ...resolveCodeSandboxReadRoots(entryPath)];
  const entryDir = posix.normalize(dirname(entryPath));
  const inAsar = entryDir.split(/[\\/]/u).some((segment) => segment.toLowerCase().endsWith(".asar"));
  if (!inAsar) {
    const home = posix.resolve(homedir());
    for (let depth = 0, dir = entryDir; depth < 6 && dir !== "/" && dir !== home; depth += 1, dir = posix.dirname(dir)) {
      const manifest = posix.join(dir, "package.json");
      if (statSync(manifest, { throwIfNoEntry: false })?.isFile() === true) {
        roots.push(manifest);
        break;
      }
    }
  }
  return [...new Set(roots)];
}

export function buildCodeSandboxNodeArgs(entryPath: string): string[] {
  return [
    "--disallow-code-generation-from-strings",
    `--max-old-space-size=${BROWSER_CODE_LIMITS.maxOldSpaceMb}`,
    "--permission",
    ...resolveCodeSandboxReadRoots(entryPath).map((root) => `--allow-fs-read=${root}`),
    entryPath,
  ];
}

function collectBoundedStderr(stream: Readable | null, maxBytes = 1024): () => string {
  if (!stream) return () => "";
  const chunks: Buffer[] = [];
  let bytes = 0;
  stream.on("data", (chunk: Buffer) => {
    chunks.push(chunk);
    bytes += chunk.length;
    while (bytes > maxBytes && chunks.length > 1) {
      const dropped = chunks.shift();
      if (dropped) bytes -= dropped.length;
    }
  });
  return () => {
    const raw = Buffer.concat(chunks).toString("utf8").replace(/\[[^\]]*:ERROR:electron\/shell\/common\/mac\/codesign_util[^\n]*\n?/gu, "");
    let clean = raw.replace(/\s+/gu, " ").trim();
    const errIdx = clean.search(/Error(?:\s+\[ERR_[^\]]+\])?:/u);
    clean = errIdx >= 0 ? clean.slice(errIdx, errIdx + 170) : clean.slice(0, 170);
    const home = homedir();
    for (const prefix of [mainDir, home]) {
      if (prefix && prefix.length > 1) clean = clean.replaceAll(prefix, "<host>");
    }
    return clean;
  };
}

interface SpawnedCodeSandboxChild {
  readonly confinement: BrowserCodeConfinement;
  readonly stdin: Writable;
  readonly stdout: Readable;
  release(): Promise<void>;
  onClose(listener: (detail: string) => void): void;
}

// On success, verify cleanup before returning the result. The lifetime registry
// retains ownership if the stop deadline passes or the holder rejects release.
async function verifyRelease(holder: { release(): Promise<void> }): Promise<void> {
  try {
    await raceWithTimeout(holder.release(), containerHolderStopMs(), () => new Error("Holder stop deadline exceeded"));
  } catch (error) {
    log.warn({ error }, "Browser code holder cleanup could not be verified");
    throw new BrowserCodeSandboxProcessError("sandbox-cleanup-unverified", "code sandbox unavailable: holder cleanup is unverified");
  }
}

// Refusals and cancellation must stay immediate and retain their original error.
function releaseAfterFailure(child: SpawnedCodeSandboxChild): void {
  void child.release().catch(error => log.warn({ error }, "Browser code holder cleanup failed after cancellation or refusal"));
}

function adaptOfflineHolder(
  confinement: BrowserCodeConfinement,
  holder: {
    readonly process: {
      readonly stdin: Writable;
      readonly stdout: Readable;
      readonly stderr: Readable;
      readonly completion: Promise<{ readonly exitCode: number }>;
    };
    release(): Promise<void>;
  },
): SpawnedCodeSandboxChild {
  const readStderr = collectBoundedStderr(holder.process.stderr);
  return {
    confinement,
    stdin: holder.process.stdin,
    stdout: holder.process.stdout,
    release: () => holder.release(),
    onClose: (listener) => {
      void holder.process.completion.then(
        ({ exitCode }) => listener(`exit=${exitCode}${readStderr() ? ` stderr=${readStderr()}` : ""}`),
        (err: unknown) => listener(`err=${errorMessage(err)}${readStderr() ? ` stderr=${readStderr()}` : ""}`),
      );
    },
  };
}

async function spawnCodeSandboxChild(entryPath: string, signal: AbortSignal): Promise<SpawnedCodeSandboxChild> {
  let isFile = false;
  try {
    isFile = statSync(entryPath).isFile();
  } catch {
    isFile = false;
  }
  if (!isFile) {
    throw new BrowserCodeSandboxProcessError("sandbox-entry-missing", "The code sandbox child entry is missing");
  }
  const nodeArgs = buildCodeSandboxNodeArgs(entryPath);
  const baseEnv = buildSafeChildEnv({ ELECTRON_RUN_AS_NODE: "1" });

  if (process.platform === "darwin" && isOfflineHolderConfinementActive()) {
    const holder = await spawnSeatbeltOfflineHolder({
      label: HOLDER_LABEL,
      command: process.execPath,
      args: nodeArgs,
      baseEnv,
      readRoots: resolveCodeSandboxPosixReadRoots(process.execPath, entryPath),
      signal,
    });
    return adaptOfflineHolder("macos-seatbelt", holder);
  }

  if (process.platform === "linux" && isOfflineHolderConfinementActive()) {
    const holder = await spawnLinuxOfflineHolder({
      label: HOLDER_LABEL,
      command: process.execPath,
      args: nodeArgs,
      baseEnv,
      readRoots: resolveCodeSandboxPosixReadRoots(process.execPath, entryPath),
      signal,
    });
    return adaptOfflineHolder("linux-container", holder);
  }

  if (process.platform === "win32") {
    const winPlan = getWindowsHolderBackendPlan();
    if (
      winPlan?.selectedBackend === "mxc"
      && winPlan.readiness === "ready"
      && isWindowsBackgroundConfinementRuntimeActive()
      && isAveHomePrivacyVerifiedAtBoot()
    ) {
      const cwd = win32SystemBinary("");
      const readRoots = [...new Set([dirname(process.execPath), ...resolveCodeSandboxReadRoots(entryPath), cwd])];
      assertMxcHolderReplacementScopeAvailable(HOLDER_LABEL);
      const holder = await spawnMxcBundledHolder({
        label: HOLDER_LABEL,
        replacementScope: HOLDER_LABEL,
        command: process.execPath,
        args: nodeArgs,
        cwd,
        baseEnv,
        holderEnv: {},
        allowRead: readRoots,
        ownedReadRoots: readRoots,
        allowWrite: [],
        egressOwner: { kind: "worker", role: "worker", pluginId: undefined, instanceId: "browser-code", network: "offline" },
        workerTransport: "stdio-control-v1",
        signal,
      });
      if (holder.confinement !== "windows-mxc") {
        await verifyRelease(holder);
        throw new BrowserCodeSandboxProcessError("sandbox-confinement-mismatch", "Browser code sandbox holder is not a Windows MXC container");
      }
      return adaptOfflineHolder("windows-mxc", holder);
    }
  }

  throw new BrowserCodeSandboxProcessError("sandbox-unavailable", "code sandbox unavailable");
}

/** Execute browser automation code in a separate, confined child process bridged by a narrow {method, args} IPC channel. */
export async function runBrowserCodeInChild(options: RunBrowserCodeOptions): Promise<RunBrowserCodeOutcome> {
  if (typeof options.code !== "string" || options.code.trim().length === 0 || options.code.length > BROWSER_CODE_LIMITS.maxCodeChars) {
    throw new BrowserCodeSandboxProcessError("sandbox-invalid-code", `Code must be a non-empty string of at most ${BROWSER_CODE_LIMITS.maxCodeChars} characters`);
  }
  const startupTimeoutMs = options.startupTimeoutMs ?? TOOL_TIMEOUT_POLICY.browserCodeStartupMs;
  const executionBudgetMs = options.executionBudgetMs ?? TOOL_TIMEOUT_POLICY.browserCodeMaxMs;
  const entryPath = join(mainDir, CODE_SANDBOX_CHILD_FILE);

  const localAbort = new AbortController();
  const combinedSignal = options.signal ? AbortSignal.any([options.signal, localAbort.signal]) : localAbort.signal;
  if (combinedSignal.aborted) throw new BrowserCodeSandboxProcessError("sandbox-aborted", "Browser code execution aborted");

  let child: SpawnedCodeSandboxChild | undefined;
  // Child messages stop at done, but the caller can still cancel during release.
  let settled = false;
  let ready = false;
  let runSent = false;
  let calls = 0;
  let inFlightCalls = 0;
  let remainingBudgetMs = executionBudgetMs;
  let budgetResumedAt = 0;
  let startupTimer: ReturnType<typeof setTimeout> | undefined;
  let budgetTimer: ReturnType<typeof setTimeout> | undefined;

  const stopChild = (): void => {
    localAbort.abort();
    if (child) releaseAfterFailure(child);
  };

  return new Promise<RunBrowserCodeOutcome>((resolve, reject) => {
    const detachAbort = (): void => options.signal?.removeEventListener("abort", onExternalAbort);
    const cleanupTimers = (): void => {
      if (startupTimer) { clearTimeout(startupTimer); startupTimer = undefined; }
      if (budgetTimer) { clearTimeout(budgetTimer); budgetTimer = undefined; }
    };
    const fail = (err: Error): void => {
      if (settled) return;
      settled = true;
      cleanupTimers();
      detachAbort();
      stopChild();
      reject(err);
    };
    const succeed = (completed: SpawnedCodeSandboxChild, outcome: RunBrowserCodeOutcome): void => {
      if (settled) return;
      settled = true;
      cleanupTimers();
      void verifyRelease(completed).then(() => resolve(outcome), reject).finally(detachAbort);
    };
    const pauseBudget = (): void => {
      if (budgetTimer) {
        clearTimeout(budgetTimer);
        budgetTimer = undefined;
        remainingBudgetMs = Math.max(0, remainingBudgetMs - (Date.now() - budgetResumedAt));
      }
    };
    const resumeBudget = (): void => {
      if (settled || inFlightCalls > 0 || budgetTimer) return;
      if (remainingBudgetMs <= 0) {
        fail(new BrowserCodeSandboxProcessError("sandbox-timeout", `Browser code execution exceeded ${executionBudgetMs}ms budget`));
        return;
      }
      budgetResumedAt = Date.now();
      budgetTimer = setTimeout(() => {
        fail(new BrowserCodeSandboxProcessError("sandbox-timeout", `Browser code execution exceeded ${executionBudgetMs}ms budget`));
      }, remainingBudgetMs);
    };
    const sendToChild = (msg: CodeSandboxHostMessage): void => {
      if (settled || combinedSignal.aborted || !child) return;
      let frame: Buffer;
      try {
        frame = encodeCodeSandboxFrame(msg);
      } catch (err) {
        fail(new BrowserCodeSandboxProcessError("sandbox-protocol", err instanceof Error ? err.message : "Failed to encode sandbox frame"));
        return;
      }
      child.stdin.write(frame, (err) => {
        if (err && !settled) fail(new BrowserCodeSandboxProcessError("sandbox-pipe-closed", "Code sandbox child pipe closed"));
      });
    };
    const onExternalAbort = (): void => {
      const error = new BrowserCodeSandboxProcessError("sandbox-aborted", "Browser code execution was cancelled");
      // After done, cleanup already owns the holder. Cancel only the pending result.
      if (settled) reject(error);
      else fail(error);
    };

    options.signal?.addEventListener("abort", onExternalAbort, { once: true });
    startupTimer = setTimeout(() => {
      fail(new BrowserCodeSandboxProcessError("sandbox-startup-timeout", "Code sandbox worker did not become ready in time"));
    }, startupTimeoutMs);

    const handleChildMessage = (raw: unknown): void => {
      if (settled || combinedSignal.aborted || !child) return;
      if (!isRecord(raw) || typeof raw.type !== "string") {
        fail(new BrowserCodeSandboxProcessError("sandbox-protocol", "Invalid code sandbox message"));
        return;
      }
      if (raw.type === "ready") {
        if (ready || !hasOnlyKeys(raw, ["type"])) {
          fail(new BrowserCodeSandboxProcessError("sandbox-protocol", "Unexpected ready message"));
          return;
        }
        ready = true;
        if (startupTimer) { clearTimeout(startupTimer); startupTimer = undefined; }
        runSent = true;
        resumeBudget();
        sendToChild({ type: "run", code: options.code });
        return;
      }
      if (!ready || !runSent) {
        fail(new BrowserCodeSandboxProcessError("sandbox-protocol", "Message received before worker ready"));
        return;
      }
      if (raw.type === "done") {
        if (!hasOnlyKeys(raw, ["type", "value", "logs"]) || !Array.isArray(raw.logs) || raw.logs.some((line) => typeof line !== "string")) {
          fail(new BrowserCodeSandboxProcessError("sandbox-protocol", "Invalid done payload"));
          return;
        }
        if (inFlightCalls > 0) {
          fail(new BrowserCodeSandboxProcessError("sandbox-protocol", "Execution ended with pending browser calls"));
          return;
        }
        succeed(child, { value: raw.value, logs: raw.logs as string[], calls, confinement: child.confinement });
        return;
      }
      if (raw.type === "error") {
        if (!hasOnlyKeys(raw, ["type", "message", "code"]) || typeof raw.message !== "string") {
          fail(new BrowserCodeSandboxProcessError("sandbox-protocol", "Invalid error payload"));
          return;
        }
        if (raw.code === "host-refused") {
          fail(new BrowserCodeHostRefusalError(raw.message));
        } else {
          fail(new BrowserCodeSandboxProcessError(typeof raw.code === "string" ? raw.code : "sandbox-runtime-error", raw.message));
        }
        return;
      }
      if (raw.type === "call") {
        if (!hasOnlyKeys(raw, ["type", "id", "method", "args"]) || typeof raw.id !== "number" || !Number.isSafeInteger(raw.id)
          || typeof raw.method !== "string" || !Object.hasOwn(BROWSER_CODE_METHODS, raw.method) || !isRecord(raw.args)) {
          fail(new BrowserCodeSandboxProcessError("sandbox-protocol", "Invalid browser call request from sandbox"));
          return;
        }
        if (++calls > BROWSER_CODE_LIMITS.maxBrowserCalls) {
          fail(new BrowserCodeSandboxProcessError("sandbox-limit", `Exceeded ${BROWSER_CODE_LIMITS.maxBrowserCalls} browser calls per execution`));
          return;
        }
        const callId = raw.id;
        const method = raw.method as BrowserCodeMethod;
        const args = raw.args;
        if (inFlightCalls === 0) pauseBudget();
        inFlightCalls++;
        void options.dispatch(method, args, combinedSignal).then(
          (res) => {
            inFlightCalls--;
            if (settled) return;
            if (!res.ok && res.hostRefused) {
              // Immediately kill the confined child without returning control to script catch blocks.
              fail(new BrowserCodeHostRefusalError(res.error));
              return;
            }
            resumeBudget();
            if (res.ok) sendToChild({ type: "call-result", id: callId, ok: true, result: res.result });
            else sendToChild({ type: "call-result", id: callId, ok: false, error: res.error });
          },
          (err: unknown) => {
            inFlightCalls--;
            if (settled) return;
            fail(err instanceof Error ? err : new BrowserCodeSandboxProcessError("sandbox-dispatch-failed", String(err)));
          },
        );
        return;
      }
      fail(new BrowserCodeSandboxProcessError("sandbox-protocol", "Unknown message type from sandbox"));
    };

    // Startup, including OS admission, is cancellable and shares one deadline.
    // A late holder is released without connecting its pipes or sending code.
    void spawnCodeSandboxChild(entryPath, combinedSignal).then(started => {
      if (settled || combinedSignal.aborted) { releaseAfterFailure(started); return; }
      child = started;
      const parseStream = decodeCodeSandboxFrames(handleChildMessage);
      started.stdin.on("error", () => {
        if (!settled) fail(new BrowserCodeSandboxProcessError("sandbox-pipe-closed", "Code sandbox child pipe error"));
      });
      started.onClose(detail => {
        if (!settled) fail(new BrowserCodeSandboxProcessError("sandbox-exited", `Code sandbox worker exited before completing (${detail})`));
      });
      started.stdout.on("data", (chunk: Buffer) => {
        if (settled) return;
        try { parseStream(chunk); } catch (err) {
          fail(err instanceof Error ? err : new BrowserCodeSandboxProcessError("sandbox-protocol", "Malformed sandbox frame"));
        }
      });
    }).catch((error: unknown) => {
      fail(error instanceof BrowserCodeSandboxProcessError ? error
        : new BrowserCodeSandboxProcessError("sandbox-unavailable", "code sandbox unavailable"));
    });
  });
}
