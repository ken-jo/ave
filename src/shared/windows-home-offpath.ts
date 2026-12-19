import { execFile, spawnSync, type ChildProcess } from "node:child_process";
import { randomInt } from "node:crypto";
import { z } from "zod";
import { withWindowsPathKindHelper } from "../main/windows-path-kind-launcher.js";
import type { StaleHomeScan, WindowsDirectoryDacl, WindowsHomeInheritanceRepair } from "./ave-home.js";
import { TOOL_TIMEOUT_POLICY } from "./tool-timeout-policy.js";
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
const Refusal = z.tuple([z.enum(["directory-failed", "reparse-point", "invalid-owner-grant", "read-back-failed"])]);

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

const Count = z.number().int().nonnegative();
const RelativePath = z.string().min(1).regex(/^(?:[^\\|:\u0000]+\/)*[^/\\|:\u0000]+$/u);
const Paths = z.array(RelativePath).max(12).refine(paths => new Set(paths).size === paths.length);
const Repair = z.tuple([Count, Count, z.boolean()]);
const Scan = z.tuple([Count, z.union([z.literal(0), z.literal(1), z.literal(2)]), z.boolean(), Paths])
  .refine(([count, , writes, paths]) => paths.length === Math.min(count, 12) && (count > 0 || !writes));
const RepairedHome = z.tuple([z.literal("repaired-home"), Repair, Scan, Paths, Paths, RelativePath.nullable()])
  .refine(([, [, left, unfinished], , denied, failed, stopped]) =>
    (stopped !== null) === unfinished && denied.length + failed.length <= left
      && new Set([...denied, ...failed]).size === denied.length + failed.length);

function repairCounts([rewritten, left, unfinished]: z.infer<typeof Repair>) {
  return { rewritten, left, unfinished };
}

function scanResult([count, stop, writes, paths]: z.infer<typeof Scan>): StaleHomeScan {
  return {
    ...(count > 0 ? { stale: { reason: writes ? "foreign-access" : "foreign-read", count, paths } } : {}),
    ...(stop === 1 ? { stop: "budget" } : stop === 2 ? { stop: "error" } : {}),
  };
}

export function repairWindowsHomeItem(anchor: string, segments: readonly string[], budget: number) {
  const operation = "repair-item";
  const [, counts] = runSync(operation, request(operation, anchor, segments, budget, 0, null), z.tuple([z.literal("repaired-item"), Repair]));
  return repairCounts(counts);
}

const boundaryRuns = new Set<ChildProcess>();
let boundaryRunsStopped = false;

export function stopWindowsHomeBoundaryRuns(): number {
  boundaryRunsStopped = true;
  const stopped = boundaryRuns.size;
  for (const child of boundaryRuns) child.kill();
  boundaryRuns.clear();
  return stopped;
}

export function _resumeWindowsHomeBoundaryRunsForTest(): void {
  boundaryRunsStopped = false;
}

async function runAsync<T>(operation: string, input: string, schema: z.ZodType<T>, timeout: number): Promise<T> {
  if (boundaryRunsStopped) throw unavailable();
  let output: Buffer;
  try {
    assertWindowsNativeHost();
    windowsSystemRoot();
    output = await withWindowsPathKindHelper(helper => new Promise<Buffer>((resolve, reject) => {
      const child = execFile(helper, [HELPER_ARGUMENT], {
        encoding: "buffer", windowsHide: true, maxBuffer: 1024 * 1024, timeout,
      }, (error, stdout, stderr) => {
        boundaryRuns.delete(child);
        if (error || stderr.length > 0) reject(error ?? new Error("Unexpected Windows home helper error output"));
        else resolve(stdout);
      });
      boundaryRuns.add(child);
      child.stdin?.on("error", reject);
      child.stdin?.end(input);
    }));
  } catch {
    throw unavailable();
  }
  return reply(output, operation, schema);
}

export async function repairWindowsWholeHome(anchor: string, budget: number, timeout: number): Promise<WindowsHomeInheritanceRepair> {
  const operation = "repair-inheritance";
  const [, counts, scan, denied, failed, stoppedAt] =
    await runAsync(operation, request(operation, anchor, [], budget, 0, null), RepairedHome, timeout);
  return { ...repairCounts(counts), after: scanResult(scan), denied, failed, ...(stoppedAt === null ? {} : { stoppedAt }) };
}

export async function scanWindowsWholeHome(anchor: string, timeout: number): Promise<StaleHomeScan> {
  const operation = "scan-inheritance";
  const [, scan] = await runAsync(operation, request(operation, anchor, [], 0, 0, null), z.tuple([z.literal("scanned"), Scan]), timeout);
  return scanResult(scan);
}

const DirectoryCategory = z.enum(["directory-failed", "reparse-point", "invalid-owner-grant", "read-back-failed", "owner-claim-failed"]);
const DirectoryRow = z.union([
  z.tuple([z.literal(0), z.literal("root"), z.enum(["absent", "left", "unavailable", "clean", "rewritten"]), Scan]),
  z.tuple([z.literal(0), z.literal("unverified-root")]),
  z.tuple([Count, z.literal("refused"), DirectoryCategory, z.string().min(1)]),
  z.tuple([Count, z.literal("enclosed")]),
  z.tuple([Count, z.literal("boundary"), Count.nullable(), z.array(z.string())]),
]);

export function protectWindowsDirectories(paths: readonly string[], claimableRuntimeRoot?: string): WindowsDirectoryDacl[] {
  const operation = "protect-directories";
  const claim = claimableRuntimeRoot === undefined ? -1 : paths.findIndex(path => path.toLowerCase() === claimableRuntimeRoot.toLowerCase());
  const schema = z.tuple([z.literal("directories"), z.array(DirectoryRow).length(paths.length)]).refine(([, rows]) => {
    let refused = false;
    return rows.every(([index, code], position) => {
      if (index !== position) return false;
      if (refused) return code === "enclosed";
      if (position === 0 && code !== "root" && code !== "unverified-root" && code !== "refused") return false;
      if (position > 0 && code !== "boundary" && code !== "refused") return false;
      refused = code === "refused" || code === "unverified-root";
      return true;
    });
  });
  const input = request(operation, paths[0] ?? "", paths, 2_000, randomInt(0x40000000), claim < 0 ? null : claim);
  const timeout = TOOL_TIMEOUT_POLICY.windowsAclHostStartupMs + TOOL_TIMEOUT_POLICY.windowsAclRequestMs;
  const [, rows] = runSync(operation, input, schema, timeout);
  return rows.map((row): WindowsDirectoryDacl => {
    const path = paths[row[0]]!;
    switch (row[1]) {
      case "root": {
        const [, , workspaceState, [count, stop, writes, findings]] = row;
        const staleInheritance = [String(count) + " " + String(stop) + " " + Number(writes), ...findings].join("|");
        return { path, workspaceState, staleInheritance };
      }
      case "unverified-root":
        return { path };
      case "refused":
        return { path, category: row[2], error: "Directory " + JSON.stringify(path) + ": " + row[3] };
      case "enclosed":
        return { path, error: "An enclosing directory was refused" };
      case "boundary":
        return { path, cleanupWarnings: row[3], ...(row[2] === null ? {} : { repaired: true, skippedLinks: row[2] }) };
    }
  });
}
