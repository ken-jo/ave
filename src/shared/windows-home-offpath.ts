import { spawnSync } from "node:child_process";
import { z } from "zod";
import { withWindowsPathKindHelper } from "../main/windows-path-kind-launcher.js";
import { assertWindowsNativeHost, decodeWindowsNativeReply } from "./windows-native-host.js";
import { RESTART, windowsPathKindHelperUnavailable } from "./windows-path-kind-errors.js";
import { windowsSystemRoot } from "./windows-system-path.js";

const HELPER_ARGUMENT = "--home-offpath-v1";
const REFUSALS = {
  "directory-failed": "Directory permission operation failed",
  "reparse-point": "Directory is a link or junction",
  "invalid-owner-grant": "Directory ownership is unverified",
  "read-back-failed": "Directory protection is unverified",
} as const;
const Refusal = z.tuple([z.enum(REFUSALS)]);

function request(operation: string, path: string, paths: readonly string[], budget: number, start: number, claim: number | null): string {
  const hex = (value: string) => Buffer.from(value, "utf16le").toString("hex");
  return JSON.stringify([1, operation, hex(path), budget, start, claim, paths.map(hex)]);
}

function unavailable(): Error {
  return windowsPathKindHelperUnavailable("Windows home helper did not return a verified result. " + RESTART);
}

function reply<T>(output: Uint8Array, operation: string, schema: z.ZodType<T>): T {
  let result: T | [keyof typeof REFUSALS];
  try {
    const frame = decodeWindowsNativeReply(output);
    if (!frame.endsWith("\r\n")) throw new Error("Incomplete Windows home helper reply");
    const json = frame.slice(0, -2);
    const parsed: unknown = JSON.parse(json);
    const normalized = json.replace(/"(?:[^"\\]|\\.)*"/gu, token => JSON.stringify(JSON.parse(token)));
    if (JSON.stringify(parsed) !== normalized) throw new Error("Invalid Windows home helper JSON");
    [, , result] = z.tuple([z.literal(1), z.literal(operation), z.union([Refusal, schema]), z.literal("complete")]).parse(parsed);
  } catch {
    throw unavailable();
  }
  const refusal = Refusal.safeParse(result);
  if (refusal.success) throw new Error(REFUSALS[refusal.data[0]]);
  return result as T;
}

function runSync<T>(operation: string, input: string, schema: z.ZodType<T>, timeout?: number): T {
  let output: Buffer;
  try {
    assertWindowsNativeHost();
    windowsSystemRoot();
    output = withWindowsPathKindHelper(helper => {
      const result = spawnSync(helper, [HELPER_ARGUMENT], {
        input, timeout, windowsHide: true, stdio: ["pipe", "pipe", "pipe"],
      });
      if (result.error || result.signal || result.status !== 0 || !result.stdout || result.stderr?.length) {
        throw new Error("Windows home helper did not complete");
      }
      return result.stdout;
    });
  } catch {
    throw unavailable();
  }
  return reply(output, operation, schema);
}

export function removeWindowsHomeItem(anchor: string, segments: readonly string[]): void {
  const operation = "remove-item";
  runSync(operation, request(operation, anchor, segments, 0, 0, null), z.tuple([z.literal("removed")]));
}
