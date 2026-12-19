import { execFileSync } from "node:child_process";
import { randomInt } from "node:crypto";
import { win32 } from "node:path";
import { z } from "zod";
import {
  AVE_HOME_PROTECTED_DIRECTORIES, readWindowsDirectoryDacls,
  type AveHomePrivacyRuntime, type WindowsDirectoryDacl,
} from "../../shared/ave-home.js";
import { TOOL_TIMEOUT_POLICY } from "../../shared/tool-timeout-policy.js";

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

export function encodeWindowsHomeFixtureRequest(home: string, staleScanStart: number, measure: boolean): string {
  if (!home || home.length > 32767 || home.includes("\0") || !Number.isInteger(staleScanStart)
      || staleScanStart < 0 || staleScanStart >= MAX_START) {
    throw new Error("Invalid home protection fixture request");
  }
  const homeUtf16Le = Buffer.from(home, "utf16le").toString("hex");
  return JSON.stringify({ version: 1, operation: "protect-home", homeUtf16Le, staleScanStart, measure });
}

export function decodeWindowsHomeFixtureReply(output: string, paths: readonly string[], measure: boolean): WindowsDirectoryDacl[] {
  const { rows, timing } = Reply.parse(JSON.parse(output));
  if ((timing !== undefined) !== measure || paths.length !== rows.length || new Set(paths).size !== paths.length) {
    throw new Error("Invalid home protection fixture results");
  }
  const root = FirstRow.parse(rows[0]);
  let refused = "error" in root || "rootRefused" in root;
  const results: WindowsDirectoryDacl[] = [root];
  for (const row of rows.slice(1)) {
    const entry = refused ? EnclosedRow.parse(row) : NextRow.parse(row);
    refused ||= "error" in entry;
    results.push(entry);
  }
  if (results.some((row, index) => row.path !== paths[index])) {
    throw new Error("Unexpected path in home protection fixture results");
  }
  return results;
}

export function windowsHomeFixtureRuntime(helper: string, start = randomInt(MAX_START)): AveHomePrivacyRuntime {
  return {
    platform: "win32",
    readDacls: (paths, protect) => readWindowsDirectoryDacls(paths, protect, undefined, true, undefined, (targets) => {
      const [home] = targets;
      if (!home || targets.length !== AVE_HOME_PROTECTED_DIRECTORIES.length + 1 ||
        AVE_HOME_PROTECTED_DIRECTORIES.some((name, index) => targets[index + 1] !== win32.join(home, name))) {
        throw new Error("Invalid home protection fixture paths");
      }
      const output = execFileSync(helper, ["--protect-home-v1"], {
        input: encodeWindowsHomeFixtureRequest(home, start, false),
        encoding: "utf8",
        windowsHide: true,
        timeout: TOOL_TIMEOUT_POLICY.windowsAclHostStartupMs + TOOL_TIMEOUT_POLICY.windowsAclRequestMs,
        maxBuffer: 4 * 1024 * 1024,
      });
      return decodeWindowsHomeFixtureReply(output, targets, false);
    }),
  };
}
