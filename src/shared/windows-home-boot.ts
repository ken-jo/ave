import { execFile } from "node:child_process";
import { withWindowsPathKindHelper, withWindowsPathKindHelperAsync } from "../main/windows-paths/path-kind-launcher.js";
import { windowsQueryCore } from "../main/windows-paths/query-core.js";
import { check, runChecksAsync, runChecksSync, type Checks } from "./sync-async-checks.js";
import { TOOL_TIMEOUT_POLICY } from "./tool-timeout-policy.js";
import { assertWindowsNativeHost, decodeWindowsNativeReply } from "./windows-native-host.js";
import { RESTART, windowsPathKindHelperUnavailable } from "./windows-paths/path-kind-errors.js";
import { windowsSystemRoot } from "./windows-system-path.js";
import { spawnProcessSync } from "./sync-process.js";

type HomeBootOperation =
  | { operation: "create-private-directory"; parent?: string }
  | { operation: "create-session-child"; parent: string }
  | { operation: "recover-configuration-marker" }
  | { operation: "acknowledge-home-repair"; name: string }
  | { operation: "upgrade-legacy-directory"; elevated: boolean };

const REFUSALS = {
  "directory-failed": "Directory permission operation failed",
  "reparse-point": "Directory is a link or junction",
  "invalid-owner-grant": "Directory ownership is unverified",
  "read-back-failed": "Directory protection is unverified",
} as const;

export function runWindowsHomeBoot<const Code extends string>(
  path: string, request: HomeBootOperation, expected: readonly Code[],
): Code {
  return runChecksSync(homeBootChecks(path, request, expected));
}

export function recoverWindowsConfigurationMarker(home: string, current: () => void) {
  return runChecksAsync(homeBootChecks(home, { operation: "recover-configuration-marker" }, ["committed", "uncommitted"], current));
}

function* homeBootChecks<const Code extends string>(
  path: string, request: HomeBootOperation, expected: readonly Code[], current?: () => void,
): Checks<Code> {
  let response: string;
  try {
    assertWindowsNativeHost();
    windowsSystemRoot();
    const { operation, ...fields } = request;
    const input = JSON.stringify({
      version: 1, operation, path: Buffer.from(path, "utf16le").toString("hex"), ...fields,
    });
    const timeout = operation === "create-session-child" ? TOOL_TIMEOUT_POLICY.windowsSessionFolderCreateMs
      : TOOL_TIMEOUT_POLICY.windowsAclHostStartupMs + TOOL_TIMEOUT_POLICY.windowsAclRequestMs;
    const output = yield* check(() => withWindowsPathKindHelper(helper => {
      const result = spawnProcessSync(helper, ["--home-boot-v1"], {
        input,
        timeout,
      });
      if (result.error || result.status !== 0 || result.signal || !result.stdout) {
        throw new Error("Windows home helper did not complete");
      }
      return result.stdout;
    }), () => {
      // Only the asynchronous, post-lock migration may request marker recovery.
      // The native owner verifies and removes the same invalid marker by handle.
      if (!current || operation !== "recover-configuration-marker") throw new Error("Unowned marker recovery");
      const owner = windowsQueryCore();
      current();
      if (owner) return owner.recoverConfigurationMarker(input, current, timeout);
      return withWindowsPathKindHelperAsync(helper => new Promise<Buffer>((resolve, reject) => {
        current();
        let inputError: Error | undefined;
        const child = execFile(helper, ["--home-boot-v1"], { windowsHide: true, timeout, encoding: "buffer" }, (error, stdout) => {
          if (error || inputError) reject(error ?? inputError);
          else resolve(stdout);
        });
        child.stdin?.on("error", (error: Error) => { inputError = error; });
        child.stdin?.end(input);
      }), AbortSignal.timeout(timeout));
    });
    current?.();
    response = decodeWindowsNativeReply(output);
    const codes = [...expected, ...Object.keys(REFUSALS)];
    const code = codes.find(code => response === `${JSON.stringify({
      version: 1, operation, rows: [code, "complete"],
    })}\r\n`);
    if (code === undefined) throw new Error("Invalid Windows home helper reply");
    response = code;
  } catch {
    current?.();
    throw windowsPathKindHelperUnavailable(`Windows home helper did not return a verified result. ${RESTART}`);
  }
  if (Object.hasOwn(REFUSALS, response)) throw new Error(REFUSALS[response as keyof typeof REFUSALS]);
  return response as Code;
}
