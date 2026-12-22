import { spawn, spawnSync } from "node:child_process";
import { randomInt } from "node:crypto";
import { win32 } from "node:path";
import { z } from "zod";
import { windowsPathKindHelperUnavailable, withWindowsPathKindHelper, withWindowsPathKindHelperAsync } from "../main/windows-path-kind-launcher.js";
import type { WindowsDirectoryDacl } from "./ave-home.js";
import { TOOL_TIMEOUT_POLICY } from "./tool-timeout-policy.js";
import { decodeWindowsNativeReply, runWindowsNative } from "./windows-native-host.js";

const MAX_START = 0x40000000;
const Count = z.number().int().nonnegative();
const ErrorRow = z.strictObject({
  path: z.string(),
  error: z.string().min(1),
  category: z.enum(["directory-failed", "reparse-point", "invalid-owner-grant", "read-back-failed"]),
  step: z.enum(["open", "recover", "create", "system", "rename", "restart", "copy", "verify", "complete", "delete"]).optional(),
  ntStatus: z.string().regex(/^0x[0-9a-f]{8}$/u).optional(),
  win32: Count.optional(),
});
const EnclosedRow = z.strictObject({ path: z.string(), error: z.literal("An enclosing directory was refused") });
const RootIdentity = z.string().regex(/^0x[0-9a-f]{16}:0x[0-9a-f]{32}$/u);
const RefusedRoot = z.strictObject({
  path: z.string(), rootIdentity: RootIdentity, rootRefused: z.literal(true), workspaceState: z.literal("skipped"),
});
const StaleScan = z.string().regex(/^\d+ [012] [01](?:\|[^|]+){0,12}$/u).refine((result) => {
  const [header = "", ...paths] = result.split("|");
  const [count = Number.NaN, , write] = header.split(" ").map(Number);
  return Number.isSafeInteger(count) && paths.length === Math.min(count, 12) && (count > 0 || write === 0);
}, "Inconsistent stale inheritance scan");

const Root = z.strictObject({
  path: z.string(), rootIdentity: RootIdentity,
  workspaceState: z.enum(["absent", "left", "unavailable", "clean", "rewritten"]),
  staleInheritance: StaleScan,
});
const RepairedRoot = Root.extend({
  repaired: z.literal(true), skippedLinks: z.literal(0), removedRootAces: Count,
  inheritance: z.string().regex(/^\d+ \d+ [01]$/u),
});
const Boundary = z.strictObject({ path: z.string(), cleanupWarnings: z.array(z.string()) });
const RepairedBoundary = Boundary.extend({ repaired: z.literal(true), skippedLinks: Count });
const Reply = z.strictObject({
  version: z.literal(1), operation: z.literal("protect-home"), rows: z.array(z.unknown()).length(7),
  timing: z.strictObject({
    aclWorkMs: Count, rootMs: Count, workspaceMs: Count, inheritanceMs: Count, staleScanMs: Count, boundariesMs: Count,
  }).optional(),
});
const FirstRow = z.union([Root, RepairedRoot, RefusedRoot, ErrorRow]);
const NextRow = z.union([Boundary, RepairedBoundary, ErrorRow]);

export function encodeWindowsHomeProtectionRequest(home: string, staleScanStart: number, measure: boolean): string {
  if (!home || home.length > 32767 || home.includes("\0") || !Number.isInteger(staleScanStart)
      || staleScanStart < 0 || staleScanStart >= MAX_START) {
    throw new Error("Invalid home protection request");
  }
  const homeUtf16Le = Buffer.from(home, "utf16le").toString("hex");
  return JSON.stringify({ version: 1, operation: "protect-home", homeUtf16Le, staleScanStart, measure });
}

export function decodeWindowsHomeProtectionReply(output: string, paths: readonly string[], measure: boolean) {
  const json = output.endsWith("\r\n") ? output.slice(0, -2) : output;
  if (!json.startsWith('{"version":1,"operation":"protect-home","rows":[')) {
    throw new Error("Missing home protection protocol header");
  }
  const parsed: unknown = JSON.parse(json);
  // Normalize string escapes before comparing the serialization, so duplicate keys cannot disappear in JSON.parse.
  const normalized = json.replace(/"(?:[^"\\]|\\.)*"/gu, (token) => JSON.stringify(JSON.parse(token)));
  if (JSON.stringify(parsed) !== normalized) throw new Error("Invalid home protection JSON");
  const { rows, timing } = Reply.parse(parsed);
  const [home] = paths;
  if (!home || (timing !== undefined) !== measure || paths.length !== rows.length || new Set(paths).size !== paths.length) {
    throw new Error("Invalid home protection results");
  }
  const root = FirstRow.parse(rows[0]);
  let refused = "error" in root || "rootRefused" in root;
  const results: WindowsDirectoryDacl[] = [root];
  for (const row of rows.slice(1)) {
    const entry = refused ? EnclosedRow.parse(row) : NextRow.parse(row);
    refused ||= "error" in entry;
    results.push("step" in entry && entry.step
      ? { ...entry, error: `Directory repair step ${entry.step} failed: ${entry.error}` }
      : entry);
  }
  const childPrefix = home.endsWith("/") || home.endsWith("\\") ? home : `${home}\\`;
  const verifiedRows = paths.map((path, index) => {
    const row = results[index];
    if (!row || row.path !== (index === 0 ? home : childPrefix + win32.basename(path))) {
      throw new Error("Unexpected path in home protection results");
    }
    return { ...row, path };
  });
  return { rows: verifiedRows, timing };
}

type HomeProtectionTiming = (step: string, durationMs: number) => void;

export function protectWindowsHome(paths: readonly string[], timing?: HomeProtectionTiming,
  _launchForTest?: (input: string) => Buffer, start = randomInt(MAX_START)): WindowsDirectoryDacl[] {
  const started = performance.now();
  let reply: ReturnType<typeof decodeWindowsHomeProtectionReply>;
  try {
    const input = encodeWindowsHomeProtectionRequest(paths[0] ?? "", start, timing !== undefined);
    const output = _launchForTest ? _launchForTest(input) : runWindowsNative(() => withWindowsPathKindHelper(helper => {
      // The verified executable stays pinned through exit. A timeout terminates the one-shot process.
      const result = spawnSync(helper, ["--protect-home-v1"], {
        input, windowsHide: true, stdio: ["pipe", "pipe", "ignore"],
        timeout: TOOL_TIMEOUT_POLICY.windowsAclHostStartupMs + TOOL_TIMEOUT_POLICY.windowsAclRequestMs,
        maxBuffer: 4 * 1024 * 1024,
      });
      if (result.error || result.status !== 0 || result.signal || !result.stdout) {
        throw new Error("Home protection helper did not complete");
      }
      return result.stdout;
    }));
    reply = decodeWindowsHomeProtectionReply(decodeWindowsNativeReply(output), paths, timing !== undefined);
  } catch {
    throw windowsPathKindHelperUnavailable("Windows home protection helper did not return a verified result");
  } finally {
    timing?.("protect-native", performance.now() - started);
  }
  return protectionRows(reply, timing);
}

function protectionRows(reply: ReturnType<typeof decodeWindowsHomeProtectionReply>, timing?: HomeProtectionTiming) {
  if (reply.timing && timing) {
    const { aclWorkMs, rootMs, workspaceMs, inheritanceMs, staleScanMs, boundariesMs } = reply.timing;
    timing("protect-dacl", aclWorkMs);
    timing("protect-root", rootMs);
    timing("protect-workspace", workspaceMs);
    timing("protect-inheritance", inheritanceMs);
    timing("protect-stale-scan", staleScanMs);
    timing("protect-boundaries", boundariesMs);
  }
  return reply.rows;
}

/** Hold the image pin through child exit, including cancellation during a repair. */
export async function protectWindowsHomeAsync(paths: readonly string[], signal: AbortSignal, timing?: HomeProtectionTiming) {
  const started = performance.now();
  const timeout = TOOL_TIMEOUT_POLICY.windowsAclHostStartupMs + TOOL_TIMEOUT_POLICY.windowsAclRequestMs;
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(timeout)]);
  let reply: ReturnType<typeof decodeWindowsHomeProtectionReply>;
  try {
    runWindowsNative(() => undefined);
    const input = encodeWindowsHomeProtectionRequest(paths[0] ?? "", randomInt(MAX_START), timing !== undefined);
    const output = await withWindowsPathKindHelperAsync(helper => new Promise<Buffer>((resolve, reject) => {
      deadline.throwIfAborted();
      const child = spawn(helper, ["--protect-home-v1"], { windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
      const chunks: Buffer[] = [];
      let size = 0;
      let failed = false;
      const stop = () => {
        failed = true;
        child.kill();
      };
      deadline.addEventListener("abort", stop, { once: true });
      child.on("error", () => { failed = true; });
      child.stdin.on("error", stop);
      child.stdout.on("error", stop);
      child.stdout.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > 4 * 1024 * 1024) stop();
        else chunks.push(chunk);
      });
      child.once("close", (code, reason) => {
        deadline.removeEventListener("abort", stop);
        if (failed || code !== 0 || reason) reject(new Error("Home protection helper did not complete"));
        else resolve(Buffer.concat(chunks));
      });
      child.stdin.end(input);
    }), deadline);
    deadline.throwIfAborted();
    reply = decodeWindowsHomeProtectionReply(decodeWindowsNativeReply(output), paths, timing !== undefined);
  } catch {
    signal.throwIfAborted();
    throw windowsPathKindHelperUnavailable("Windows home protection helper did not return a verified result");
  } finally {
    timing?.("protect-native", performance.now() - started);
  }
  return protectionRows(reply, timing);
}
