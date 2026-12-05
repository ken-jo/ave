// Portions derived from @anthropic-ai/sandbox-runtime (Apache-2.0) and modified; see THIRD-PARTY-NOTICES.
import * as fs from "node:fs";
import * as path from "node:path";
import { createLogger } from "../lib/logger.js";
import type { AdmittedWindowsEntry, FilesystemPathEntry, WindowsAdmission } from "./sandbox-config-types.js";
import {
  containsGlobCharsWin,
  isUncPath,
  normalizeCaseForComparison,
  normalizePathForSandbox,
  stripExtendedPathPrefix,
} from "./sandbox-path-spelling.js";
import {
  expandGlobPattern,
  isAtOrUnder,
  literalReadings,
  markedLiteralPath,
  type WindowsAclWork,
} from "./windows-glob-walk.js";

export type { WindowsAdmission } from "./sandbox-config-types.js";
const log = createLogger("windows-fs-policy");

export class WindowsSandboxError extends Error {
  constructor(
    readonly code: "unadmitted_fs_entry" | "acl_policy_too_large",
    message: string,
  ) {
    super(message);
    this.name = "WindowsSandboxError";
  }
}

interface WindowsFsExpansionOptions {
  mode?: "grant" | "deny";
  admitted?: Set<string>;
  admittedEntriesOnly?: boolean;
  preserveLiteralWriteDenies?: boolean;
  windowsAclWork?: WindowsAclWork;
}

interface WindowsFsAccessLists {
  allowRead: readonly string[];
  allowWrite: readonly string[];
  denyRead: readonly string[];
  denyWrite: readonly string[];
  credentialDeny: readonly string[];
  admitted?: readonly string[];
  held?: { grantRead: readonly string[]; grantWrite: readonly string[]; admitted?: readonly string[] };
}

/** Expand policy globs and keep the spelling of missing literal deny targets. */
export function expandWindowsFsPaths(
  patterns: readonly FilesystemPathEntry[],
  opts?: WindowsFsExpansionOptions,
): string[] {
  if (opts?.admittedEntriesOnly) assertWindowsEntriesAdmitted(patterns);
  const out = new Set<string>();
  for (const entry of patterns) {
    if (typeof entry === "object" && entry !== null && "admitted" in entry) {
      if (!isAdmittedWindowsEntry(entry))
        throw new WindowsSandboxError("unadmitted_fs_entry", `Not an admitted local path: ${entry.path}`);
      const { path: finalPath, admitted } = entry;
      if (opts?.mode !== "deny" && admitted.kind === "missing") continue;
      out.add(finalPath);
      opts?.admitted?.add(finalPath);
      continue;
    }
    const marked = typeof entry !== "string";
    const raw = marked ? markedLiteralPath(entry) : entry;
    const norm =
      marked &&
      opts?.preserveLiteralWriteDenies &&
      path.win32.isAbsolute(raw) &&
      /%(?:USERPROFILE|HOMEDRIVE|HOMEPATH)%/i.test(raw)
        ? path.win32.normalize(stripExtendedPathPrefix(raw))
        : normalizePathForSandbox(raw, marked ? { literal: true } : undefined);
    if (marked && containsGlobCharsWin(norm)) {
      log.debug(`Skipping a literal path that no file can have: ${norm}`);
      continue;
    }
    const isGlob = !marked && containsGlobCharsWin(norm);
    // Pass UNC literals through without probing the share. UNC globs still expand.
    if (isUncPath(norm) && !isGlob) {
      out.add(norm);
      continue;
    }
    const candidates = isGlob
      ? [
          ...expandGlobPattern(norm, { caseInsensitive: true, windowsAclWork: opts?.windowsAclWork }),
          ...literalReadings(raw, opts?.mode === "deny" ? "deny" : "allow", {
            isPattern: containsGlobCharsWin,
          }).flatMap((reading) =>
            reading.glob
              ? expandGlobPattern(reading.path, {
                  caseInsensitive: true,
                  anchor: reading.anchor,
                  windowsAclWork: opts?.windowsAclWork,
                })
              : [],
          ),
        ]
      : [norm];
    for (const candidate of candidates) {
      if (!fs.statSync(candidate, { throwIfNoEntry: false })) {
        // normalizePathForSandbox (path.resolve) strips the
        // trailing separator (the dir-leaf signal — see doc);
        // re-apply it from the raw input.
        if (opts?.mode === "deny" && !isGlob) {
          out.add(/[\\/]$/.test(raw) && !/[\\/]$/.test(candidate) ? `${candidate}\\` : candidate);
        }
        continue;
      }
      out.add(candidate);
    }
  }
  return [...out];
}
const ADMITTED_KINDS = new Set(["file", "dir", "missing"]);

export function admittedWindowsEntry(entryPath: string, admitted: WindowsAdmission): AdmittedWindowsEntry {
  if (!isAdmittedWindowsEntry({ path: entryPath, literal: true, admitted })) {
    throw new WindowsSandboxError("unadmitted_fs_entry", `Not an admitted local path: ${entryPath}`);
  }
  return Object.freeze({ path: entryPath, literal: true, admitted: Object.freeze({ ...admitted }) });
}
export function isAdmittedWindowsEntry(input: unknown): input is AdmittedWindowsEntry {
  const entry = input as Partial<AdmittedWindowsEntry>;
  return (
    typeof entry === "object" &&
    entry !== null &&
    entry.literal === true &&
    typeof entry.path === "string" &&
    /^[A-Za-z]:\\/.test(entry.path) &&
    !/[*?"<>|/]/.test(entry.path.slice(2)) &&
    !/\\\.{1,2}(?:\\|$)/.test(entry.path) &&
    typeof entry.admitted === "object" &&
    entry.admitted !== null &&
    ADMITTED_KINDS.has(entry.admitted.kind)
  );
}
function assertWindowsEntriesAdmitted(entries: readonly FilesystemPathEntry[]) {
  for (const entry of entries) {
    if (!isAdmittedWindowsEntry(entry)) {
      throw new WindowsSandboxError(
        "unadmitted_fs_entry",
        "Windows filesystem policy contains an unadmitted entry",
      );
    }
  }
}

export function windowsPathKey(p: string, admitted?: ReadonlySet<string>) {
  let resolved = p;
  if (!isUncPath(p) && !admitted?.has(p)) {
    try {
      // The final-path lookup itself, which also resolves 8.3 names and the
      // case on disk.
      resolved = fs.realpathSync.native(p);
    } catch {
      // Missing or unreadable paths are compared as spelled.
    }
  }
  return normalizeCaseForComparison(
    path.win32.normalize(stripExtendedPathPrefix(resolved)).replace(/\\/g, "/").replace(/\/+$/, ""),
  );
}
/** The one of `dirs` that a path is, or lies beneath. */
function coveringWindowsPath(dirs: readonly string[], admitted: ReadonlySet<string>) {
  const keys = dirs.map((dir) => windowsPathKey(dir, admitted));
  return (p: string) => {
    if (keys.length === 0) return undefined;
    const key = windowsPathKey(p, admitted);
    const covering = keys.findIndex((dir) => isAtOrUnder(key, dir));
    return covering < 0 ? undefined : dirs[covering];
  };
}

export function rankWindowsFsAccess(lists: WindowsFsAccessLists) {
  // Admitted paths are final paths, keyed as spelled.
  const admitted = new Set([...(lists.admitted ?? []), ...(lists.held?.admitted ?? [])]);
  const credentialDenyOver = coveringWindowsPath(lists.credentialDeny, admitted);
  const writeDenyOver = coveringWindowsPath(lists.denyWrite, admitted);
  const grantRead = new Set<string>();
  const grantWrite = new Set<string>();
  const rank = (list: "allowRead" | "allowWrite", p: string) => {
    const credentialDeny = credentialDenyOver(p);
    const writeDeny = list === "allowWrite" ? writeDenyOver(p) : undefined;
    if (credentialDeny === undefined && writeDeny === undefined) {
      const grants = list === "allowRead" ? grantRead : grantWrite;
      grants.add(p);
      return;
    }
    if (credentialDeny === undefined) grantRead.add(p);
    log.debug(
      `${list} ${p} is at or beneath ` +
        (credentialDeny !== undefined
          ? `the credential file entry ${credentialDeny}: not granted`
          : `denyWrite ${writeDeny}: granted read only`),
    );
  };
  for (const p of lists.allowRead) rank("allowRead", p);
  for (const p of lists.allowWrite) rank("allowWrite", p);
  const heldRead = lists.held?.grantRead ?? [];
  const heldWrite = lists.held?.grantWrite ?? [];
  return {
    grantRead: [...grantRead],
    grantWrite: [...grantWrite],
    denyRead: [
      ...new Set([
        ...lists.denyRead,
        ...lists.credentialDeny,
        ...[...heldRead, ...heldWrite].filter((p) => credentialDenyOver(p) !== undefined),
      ]),
    ],
    denyWrite: [...new Set([...lists.denyWrite, ...heldWrite.filter((p) => writeDenyOver(p) !== undefined)])],
    admitted: [...admitted],
  };
}

const WINDOWS_ACL_POLICY_BYTES = 256 * 1024;
const WINDOWS_ACL_POLICY_ROWS = 1024;
const WINDOWS_ACL_STAMP_ENVELOPE_BYTES = Buffer.byteLength(
  JSON.stringify({ denyRead: [], denyWrite: [], existingOnly: true }),
);
export function assertWindowsAclPolicyBudget(
  denyRead: readonly FilesystemPathEntry[] = [],
  denyWrite: readonly FilesystemPathEntry[] = [],
  extraRead: readonly FilesystemPathEntry[] = [],
) {
  const readCount = denyRead.length + extraRead.length;
  const fail = () => {
    throw new WindowsSandboxError("acl_policy_too_large", "Windows ACL policy exceeds 256 KiB or 1,024 deny rows");
  };
  if (readCount + denyWrite.length > WINDOWS_ACL_POLICY_ROWS) fail();
  let bytes = WINDOWS_ACL_STAMP_ENVELOPE_BYTES + Math.max(0, readCount - 1) + Math.max(0, denyWrite.length - 1);
  for (const entries of [denyRead, denyWrite, extraRead]) {
    for (const entry of entries) {
      const spelling = typeof entry === "string" ? entry : entry.path;
      if (spelling.length > WINDOWS_ACL_POLICY_BYTES - bytes) fail();
      // Measure one bounded row at a time, including JSON escapes and UTF-8.
      bytes += Buffer.byteLength(JSON.stringify(entry));
      if (bytes > WINDOWS_ACL_POLICY_BYTES) fail();
    }
  }
}
// A separate walk budget bounds unmatched directory entries too. Use the same
// 16,384-entry scale as repository-control discovery, shared by the three
// deny lists. Stop on exhaustion so no partial expansion reaches a stamp.
const WINDOWS_ACL_SCAN_VISITS = 16_384;
export function expandWindowsAclDenyLists(
  read: readonly FilesystemPathEntry[] = [],
  write: readonly FilesystemPathEntry[] = [],
  credential: readonly FilesystemPathEntry[] = [],
  masked: readonly string[] = [],
  admittedEntriesOnly = false,
) {
  if (admittedEntriesOnly) assertWindowsEntriesAdmitted([...read, ...write, ...credential]);
  assertWindowsAclPolicyBudget(read, write, [...credential, ...masked]);
  let visits = 0;
  let matches = 0;
  let matchBytes = 0;
  const error = new WindowsSandboxError(
    "acl_policy_too_large",
    "Windows ACL deny expansion exceeds its work or policy budget",
  );
  const windowsAclWork: WindowsAclWork = {
    error,
    visit() {
      if (++visits > WINDOWS_ACL_SCAN_VISITS) throw error;
    },
    match(path) {
      matchBytes += Buffer.byteLength(JSON.stringify(path)) + 1;
      if (++matches > WINDOWS_ACL_POLICY_ROWS || matchBytes > WINDOWS_ACL_POLICY_BYTES) throw error;
    },
  };
  const admitted = new Set<string>();
  const expand = (entries: readonly FilesystemPathEntry[]) =>
    expandWindowsFsPaths(entries, { mode: "deny", windowsAclWork, admitted });
  const denyRead = expand(read);
  const denyWrite = expandWindowsFsPaths(write, {
    mode: "deny",
    windowsAclWork,
    preserveLiteralWriteDenies: true,
    admitted,
  });
  const credentialDeny = [...expand(credential), ...masked];
  assertWindowsAclPolicyBudget(denyRead, denyWrite, credentialDeny);
  return { denyRead, denyWrite, credentialDeny, admitted: [...admitted] };
}
