import { spawnSync } from "node:child_process";
import { withWindowsPathKindHelper } from "../main/windows-path-kind-launcher.js";
import { TOOL_TIMEOUT_POLICY } from "./tool-timeout-policy.js";
import { assertWindowsNativeHost, decodeWindowsNativeReply } from "./windows-native-host.js";
import { RESTART, windowsPathKindHelperUnavailable } from "./windows-path-kind-errors.js";
import { windowsSystemRoot } from "./windows-system-path.js";

type HomeBootOperation =
  | { operation: "create-private-directory"; parent?: string }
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
  let response: string;
  try {
    assertWindowsNativeHost();
    windowsSystemRoot();
    const { operation, ...fields } = request;
    const input = JSON.stringify({
      version: 1, operation, path: Buffer.from(path, "utf16le").toString("hex"), ...fields,
    });
    const timeout = operation === "create-private-directory" || operation === "upgrade-legacy-directory"
      ? TOOL_TIMEOUT_POLICY.windowsAclHostStartupMs + TOOL_TIMEOUT_POLICY.windowsAclRequestMs : undefined;
    const output = withWindowsPathKindHelper(helper => {
      const result = spawnSync(helper, ["--home-boot-v1"], {
        input, windowsHide: true, stdio: ["pipe", "pipe", "pipe"], timeout,
      });
      if (result.error || result.status !== 0 || result.signal || !result.stdout) {
        throw new Error("Windows home helper did not complete");
      }
      return result.stdout;
    });
    response = decodeWindowsNativeReply(output);
    const codes = [...expected, ...Object.keys(REFUSALS)];
    const code = codes.find(code => response === `${JSON.stringify({
      version: 1, operation, rows: [code, "complete"],
    })}\r\n`);
    if (code === undefined) throw new Error("Invalid Windows home helper reply");
    response = code;
  } catch {
    throw windowsPathKindHelperUnavailable(`Windows home helper did not return a verified result. ${RESTART}`);
  }
  if (Object.hasOwn(REFUSALS, response)) throw new Error(REFUSALS[response as keyof typeof REFUSALS]);
  return response as Code;
}
