import "../bare-program-lookup.js";
import { isCodeSandboxApi } from "./code-sandbox-api.js";
import { errorMessage } from "../../shared/error-message.js";
import { isRecord } from "../../shared/is-record.js";
import {
  BrowserCodeHostRefusalAbort,
  BrowserCodeSandboxError,
  runCodeInSandbox,
} from "./browser-code-sandbox.js";
import {
  CODE_SANDBOX_LIMITS,
  decodeCodeSandboxFrames,
  encodeCodeSandboxFrame,
  type CodeSandboxChildMessage,
} from "./browser-code-sandbox-protocol.js";

interface PendingCall {
  resolve(value: { ok: true; result: import("./browser-code-sandbox-protocol.js").BrowserCodeCallPayload } | { ok: false; error: string; hostRefused?: true }): void;
  reject(error: Error): void;
}

const pendingCalls = new Map<number, PendingCall>();
let nextCallId = 0;
let started = false;
let shuttingDown = false;

function writeMessage(message: CodeSandboxChildMessage, done?: () => void): void {
  process.stdout.write(encodeCodeSandboxFrame(message), () => {
    done?.();
  });
}

function exitCleanly(message: CodeSandboxChildMessage, exitCode = 0): void {
  if (shuttingDown) return;
  shuttingDown = true;
  for (const call of pendingCalls.values()) {
    call.reject(new BrowserCodeHostRefusalAbort("Code sandbox worker stopped"));
  }
  pendingCalls.clear();
  writeMessage(message, () => {
    process.exit(exitCode);
  });
}

function dispatchHostCall(
  method: string,
  args: Record<string, unknown>,
): Promise<{ ok: true; result: import("./browser-code-sandbox-protocol.js").BrowserCodeCallPayload } | { ok: false; error: string; hostRefused?: true }> {
  if (shuttingDown) return Promise.reject(new BrowserCodeHostRefusalAbort("Code sandbox worker stopped"));
  const id = nextCallId++;
  return new Promise((resolve, reject) => {
    pendingCalls.set(id, { resolve, reject });
    writeMessage({ type: "call", id, method, args });
  });
}

process.stdin.on("data", decodeCodeSandboxFrames((rawMessage) => {
  if (!isRecord(rawMessage) || typeof rawMessage.type !== "string") {
    exitCleanly({ type: "error", code: "sandbox-protocol", message: "Invalid host sandbox frame" }, 1);
    return;
  }
  if (rawMessage.type === "call-result") {
    if (typeof rawMessage.id !== "number") return;
    const pending = pendingCalls.get(rawMessage.id);
    if (!pending) return;
    pendingCalls.delete(rawMessage.id);
    if (rawMessage.ok === true && isRecord(rawMessage.result)) {
      pending.resolve({
        ok: true,
        result: rawMessage.result as unknown as import("./browser-code-sandbox-protocol.js").BrowserCodeCallPayload,
      });
    } else {
      pending.resolve({
        ok: false,
        error: typeof rawMessage.error === "string" ? rawMessage.error : "Browser call failed",
        ...(rawMessage.hostRefused === true ? { hostRefused: true as const } : {}),
      });
    }
    return;
  }
  if (rawMessage.type === "run") {
    if (started || !isCodeSandboxApi(rawMessage) || typeof rawMessage.code !== "string" || rawMessage.code.length > CODE_SANDBOX_LIMITS.maxCodeChars) {
      exitCleanly({ type: "error", code: "sandbox-protocol", message: "Invalid run payload" }, 1);
      return;
    }
    started = true;
    void runCodeInSandbox(rawMessage, rawMessage.code, dispatchHostCall).then(
      ({ value, logs }) => exitCleanly({ type: "done", value, logs }, 0),
      (err: unknown) => {
        if (err instanceof BrowserCodeHostRefusalAbort) {
          exitCleanly({ type: "error", code: "host-refused", message: err.message }, 0);
          return;
        }
        const code = err instanceof BrowserCodeSandboxError ? err.code : "sandbox-runtime-error";
        exitCleanly({ type: "error", code, message: errorMessage(err) }, 0);
      },
    );
    return;
  }
  exitCleanly({ type: "error", code: "sandbox-protocol", message: "Unsupported host sandbox message" }, 1);
}));

process.stdin.on("end", () => process.exit(0));
writeMessage({ type: "ready" });
