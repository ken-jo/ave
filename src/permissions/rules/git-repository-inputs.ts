import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, opendirSync, readSync, realpathSync, type BigIntStats } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { admitLocalRoute, admitRouteAncestor, localFs, withLocalityDecision } from "../../shared/local-path-io.js";
import { admitWindowsReparse, pinWindowsPaths } from "../../shared/windows-path-facts.js";
import { isOrdinaryFileHandle, verifiedFileIdentity as metadataIdentity, windowsHandleMetadata } from "../../shared/verified-file-identity.js";
import { validateLinkedWorktreeGitdir } from "../linked-worktree-gitdir.js";
import { admitObligations, consumeObligations, windowsObligationsApply } from "../admitted-obligation.js";

export interface GitRepositoryInputs {
  readonly gitDirectory: string;
  readonly workTree: string;
  readonly commonDirectory?: string;
  readonly hasWorktreeAdministration?: true;
  readonly referenceBackend: "files";
  readonly stateFingerprint: string;
  readonly statusSupported?: true;
  readonly remoteListingSupported?: true;
}

export interface GitRepositoryCommonCandidate {
  readonly commonDirectory: string;
  readonly workTree: string;
}

export interface GitRepositoryCommonApproval extends GitRepositoryCommonCandidate {
  readonly entries: ReadonlyMap<string, string>;
}

const MAX_METADATA_ENTRIES = 4096;
const MAX_METADATA_DEPTH = 32;
// Large control files (including packed refs) decline the verified read-only
// path; the aggregate cap prevents thousands of small refs from multiplying I/O.
const MAX_CONTROL_FILE_BYTES = 8 * 1024 * 1024;
const MAX_CONTROL_TOTAL_BYTES = 16 * 1024 * 1024;
const WORKTREE_COMMONDIR = Buffer.from("../..");
const WORKTREE_COMMONDIR_LF = Buffer.from("../..\n");
const CONTROL_READ_BUFFER_BYTES = 64 * 1024;
const CONTENT_METADATA_PATHS = new Set([
  "config", "config.worktree", "head", "packed-refs", "shallow", "objects/info/packs",
  "objects/info/commit-graphs/commit-graph-chain",
  "auto_merge", "bisect_expected_rev", "notes_merge_partial", "notes_merge_ref", "merge_autostash",
  // `git branch --list` describes a detached HEAD from the rebase and bisect state.
  "bisect_start", "rebase-merge/head-name", "rebase-merge/onto", "rebase-apply/head-name", "rebase-apply/onto",
]);
const FORBIDDEN_METADATA_PATHS = new Set(["objects/info/alternates", "objects/info/http-alternates"]);
const FILE_ATTRIBUTE_DIRECTORY = 0x10;
const FILE_ATTRIBUTE_REPARSE_POINT = 0x400;

function hasSupportedConfig(contents: Buffer): boolean {
  const text = contents.toString("utf8");
  // The admitted subset excludes escapes, continuations, quoted values and
  // non-ASCII spelling rather than guessing how a later parser interprets them.
  if (/[^\t\r\n\x20-\x7e]/.test(text) || text.includes("\\") || /\r(?!\n)/.test(text)) return false;
  let section: string | undefined;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || /^[#;]/.test(line)) continue;
    if (line.startsWith("[")) {
      const match = /^\[([a-zA-Z][a-zA-Z0-9.-]*)(?:[ \t]+"[^"\\\x00-\x1f]+")?\][ \t]*(?:[#;].*)?$/.exec(line);
      if (match === null) return false;
      section = match[1]!.toLowerCase();
      if (/^(?:include|includeif|mailmap|extensions)(?:\.|$)/.test(section)) return false;
      continue;
    }
    if (section === undefined || line.includes('"')) return false;
    const assignmentIndex = line.indexOf("=");
    const variable = (assignmentIndex === -1 ? line : line.slice(0, assignmentIndex)).trim();
    if (!/^[a-zA-Z][a-zA-Z0-9-]*$/.test(variable)) return false;
    const key = `${section}.${variable.toLowerCase()}`;
    if (key === "diff.orderfile" || key === "core.worktree") return false;
  }
  return true;
}

function readControlFingerprint(path: string, expectedIdentity: string, maxBytes: number, control: "config" | "commondir" | "fingerprint", nativeWindows: boolean, pointer = false): { hash: string; bytes: number; statusSupported: boolean; remoteListingSupported: boolean } | null {
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  const descriptor = nativeWindows ? localFs.open(ordinaryLocalRoute(path).verdict, flags) : openSync(path, flags);
  try {
    const stat = fstatSync(descriptor, { bigint: true });
    if (!stat.isFile() || stat.nlink !== 1n || stat.size > BigInt(maxBytes) || metadataIdentity(stat) !== expectedIdentity) return null;
    if (pointer && !isOrdinaryFileHandle(descriptor, stat)) return null;
    const contents = Buffer.alloc(CONTROL_READ_BUFFER_BYTES);
    const hash = createHash("sha256");
    // Keep bytes only for controls that need syntax validation.
    const controlChunks: Buffer[] = [];
    let length = 0;
    while (length <= maxBytes) {
      const count = readSync(descriptor, contents, 0, Math.min(contents.length, maxBytes - length + 1), null);
      if (count === 0) break;
      length += count;
      if (length > maxBytes) return null;
      const bytes = contents.subarray(0, count);
      hash.update(bytes);
      if (control !== "fingerprint") controlChunks.push(Buffer.from(bytes));
    }
    const retained = Buffer.concat(controlChunks);
    if (control === "commondir" && !retained.equals(WORKTREE_COMMONDIR) && !retained.equals(WORKTREE_COMMONDIR_LF)) return null;
    const configuration = control === "config" ? retained : undefined;
    if ((configuration !== undefined && !hasSupportedConfig(configuration))
      || metadataIdentity(fstatSync(descriptor, { bigint: true })) !== expectedIdentity) return null;
    const current = nativeWindows ? localFs.lstatBigint(ordinaryLocalRoute(path).verdict) : lstatSync(path, { bigint: true });
    if (current === undefined || metadataIdentity(current) !== expectedIdentity) return null;
    const config = configuration?.toString("utf8") ?? "";
    const statusSupported = !/^\s*\[(?:filter(?:\.|\s|\])|sparsecheckout(?:\.|\s|\]))/imu.test(config) &&
      !/^\s*(?:attributesfile|excludesfile|sparsecheckout|sparsecheckoutcone|worktreeconfig)\s*(?:=|$)/imu.test(config);
    const remoteListingSupported = !/:\/\/[^\s/]+@/u.test(config);
    return { hash: hash.digest("hex"), bytes: length, statusSupported, remoteListingSupported };
  } finally {
    closeSync(descriptor);
  }
}

// The stage provider pins each registration's `ave.id` with a second, home-side name.
// Git can resolve the exact slot as the ref `worktrees/<reg>/ave.id` (argv, symref,
// upstream config). The zero-byte marker itself supplies no OID or symref target;
// Git may still resolve another candidate name, but only from inspected metadata.
// Size and link count are part of the identity evidence, so growth fails the
// consistency sweep and launch recheck; a write after the final check is the same
// use-time race the sweep below already accepts. Never read.
// Tests: "lets $route reach only an empty pinned marker", "stops the launch when
// the pinned marker grows after the decision".
function isEmptyAveMarker(relative: string, stat: BigIntStats): boolean {
  return /^worktrees\/[^/]+\/ave\.id$/.test(relative) && stat.isFile() && stat.nlink === 2n && stat.size === 0n;
}

function needsContentEvidence(path: string): boolean {
  // readOnlyGitArguments admits revision/history, branch listing and tree diffs.
  // Their mutable inputs are root refs/config, refs, shallow and info controls.
  // Root refs include the irregular names recognized by the files backend.
  // Pack listings and the commit-graph chain are text; binary data stays identity-only.
  // Alternate-store text selectors are already forbidden above.
  // gitReadOnlyEnvironment redirects the index; argv disables submodule reads
  // and reflog selectors. Nested repository, cache and editor data is not read.
  return CONTENT_METADATA_PATHS.has(path) || /^[a-z_-]+_head$/.test(path)
    || path.startsWith("refs/") || path.startsWith("info/");
}

// Keeps each helper command line well below the 32,767-character CreateProcess limit.
const MAX_WINDOWS_PIN_BATCH_CHARACTERS = 16 * 1024;

/** One pin covers a path and every ancestor component; batches bound helper starts per directory. */
function areOrdinaryWindowsPaths(paths: readonly string[]): boolean {
  for (let start = 0; start < paths.length;) {
    let end = start;
    let characters = 0;
    while (end < paths.length && (end === start || characters + paths[end]!.length + 3 <= MAX_WINDOWS_PIN_BATCH_CHARACTERS)) {
      characters += paths[end]!.length + 3;
      end += 1;
    }
    const batch = paths.slice(start, end);
    const rows = pinWindowsPaths(batch);
    if (rows.length !== batch.length || !rows.every(row => row.exists === true && admitWindowsReparse(row, "evidence") === true)) return false;
    start = end;
  }
  return true;
}

function admitGitPaths(paths: readonly string[], pins?: Map<string, string>): readonly string[] | undefined {
  const set = admitObligations({
    purpose: "git-pin", principal: "host-lookup",
    rows: paths.map(path => ({
      spelling: { path, literal: true }, polarity: { effect: "allow", access: "lookup" }, source: "command-operand",
    })),
  });
  const entries = consumeObligations(set, "git-pin");
  if (entries.length !== paths.length || entries.some(entry => entry.kind === "missing" || !entry.followCapable)) return undefined;
  for (const entry of pins === undefined ? [] : entries) {
    if (entry.identity !== null) pins?.set(entry.target, `${entry.identity.volumeSerial}:${entry.identity.fileId}`);
  }
  return entries.map(entry => entry.target);
}

/**
 * Binds the walk's pin verdict (no reparse) to the stat the marker evidence records: one no-follow,
 * metadata-only handle must see the pinned object as an ordinary file with that stat's dev, ino, size and links.
 */
function isBoundWindowsMarker(path: string, stat: BigIntStats, pinned: string | undefined): boolean {
  const handle = windowsHandleMetadata(path);
  return handle !== undefined && pinned === `${handle.volumeSerial}:${handle.fileId}`
    && (handle.attributes & (FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_DIRECTORY)) === 0
    && handle.dev === stat.dev && handle.ino === stat.ino && handle.nlink === stat.nlink && handle.size === stat.size;
}

/** Bounded evidence for pre/post comparison; metadata is not atomically sealed. */
export function inspectGitRepository(cwd: string): GitRepositoryInputs | null;
export function inspectGitRepository(cwd: string, approvedCommon: GitRepositoryCommonApproval | null): GitRepositoryInputs | GitRepositoryCommonCandidate | null;
export function inspectGitRepository(cwd: string, approvedCommon?: GitRepositoryCommonApproval | null): GitRepositoryInputs | GitRepositoryCommonCandidate | null {
  if (!isAbsolute(cwd) || cwd.includes("\0")) return null;
  try {
    return withLocalityDecision(() => inspectRepositoryInDecision(cwd, approvedCommon));
  } catch {
    return null;
  }
}

function inspectRepositoryInDecision(cwd: string, approvedCommon: GitRepositoryCommonApproval | null | undefined): GitRepositoryInputs | GitRepositoryCommonCandidate | null {
  const nativeWindows = windowsObligationsApply();
  if (!nativeWindows && process.platform === "win32" && !areOrdinaryWindowsPaths([cwd])) return null;
  const workTree = nativeWindows ? admitGitPaths([cwd])?.[0] : realpathSync(cwd);
  if (workTree === undefined) return null;
  let provenanceRoute = nativeWindows ? ordinaryLocalRoute(workTree) : undefined;
  const captureAncestor = (path: string): BigIntStats | undefined => provenanceRoute !== undefined
    ? localFs.lstatBigint(admitRouteAncestor(provenanceRoute, path))
    : lstatSync(path, { bigint: true });
  const provenance: [string, string][] = [];
  const recordAncestors = (directory: string): boolean => {
    if (nativeWindows) provenanceRoute = ordinaryLocalRoute(directory);
    let ancestor = directory;
    for (let depth = 0; depth <= MAX_METADATA_DEPTH; depth += 1) {
      const stat = captureAncestor(ancestor);
      if (stat === undefined || !stat.isDirectory() || stat.isSymbolicLink()) return false;
      provenance.push([ancestor, metadataIdentity(stat)]);
      const parent = dirname(ancestor);
      if (parent === ancestor) return true;
      ancestor = parent;
    }
    return false;
  };
  if (!recordAncestors(workTree)) return null;
  const evidence: [string, string, string][] = [];
  const requestedGitDirectory = join(workTree, ".git");
  const marker = nativeWindows ? admitGitPaths([requestedGitDirectory])?.[0] : requestedGitDirectory;
  if (marker === undefined || !nativeWindows && process.platform === "win32" && !areOrdinaryWindowsPaths([marker])) return null;
  const readStat = (path: string) => nativeWindows
    ? localFs.lstatBigint(ordinaryLocalRoute(path).verdict) : lstatSync(path, { bigint: true });
  const markerStat = readStat(marker);
  if (!markerStat || markerStat.isSymbolicLink()) return null;
  if (approvedCommon && approvedCommon.workTree !== workTree) return null;
  const admitted = (path: string, stat: BigIntStats) => !approvedCommon || approvedCommon.entries.get(path) === metadataIdentity(stat);
  const linked = markerStat.isFile() && markerStat.nlink === 1n
    ? validateLinkedWorktreeGitdir(cwd, approvedCommon === null ? { candidateOnly: true }
      : approvedCommon === undefined ? undefined : { expectedCommon: approvedCommon.commonDirectory, admitted }) : undefined;
  if (!markerStat.isDirectory() && !linked?.ok) return null;
  const gitDirectory = linked?.ok ? linked.gitdir : marker;
  const commonDirectory = linked?.ok ? linked.common : undefined;
  if (commonDirectory !== undefined && approvedCommon === null) return { commonDirectory, workTree };
  if (approvedCommon && commonDirectory !== approvedCommon.commonDirectory) return null;
  if (commonDirectory !== undefined && !recordAncestors(gitDirectory)) return null;
  const metadataRoot = commonDirectory ?? gitDirectory;
  // The common walk covers the active gitdir as well as its siblings, under one budget.
  if (commonDirectory !== undefined && (nativeWindows ? admitGitPaths([metadataRoot])?.[0] !== metadataRoot
    : process.platform === "win32" && !areOrdinaryWindowsPaths([metadataRoot]))) return null;
  let hasWorktreeAdministration = false;
  let entries = 0;
  let controlBytes = 0;
  let statusSupported = true;
  let remoteListingSupported = true;
  // Pinned object identities by path, and markers admitted on Windows that the final sweep binds again.
  const pins = new Map<string, string>();
  const windowsMarkers = new Set<string>();
  const inspect = (path: string, relative: string, depth: number): boolean => {
    const registration = /^worktrees\/[^/]+\/(.+)$/i.exec(relative)?.[1];
    const metadataPath = (registration ?? relative).toLowerCase();
    const isCommonPointer = registration?.toLowerCase() === "commondir";
    if (++entries > MAX_METADATA_ENTRIES || depth > MAX_METADATA_DEPTH
      || FORBIDDEN_METADATA_PATHS.has(metadataPath) || metadataPath.endsWith("/commondir")
      || metadataPath === "commondir" && !isCommonPointer) return false;
    // The caller pinned this path, alone for the root and with its siblings otherwise.
    const route = nativeWindows ? ordinaryLocalRoute(path) : undefined;
    const stat = route === undefined ? lstatSync(path, { bigint: true }) : localFs.lstatBigint(route.verdict);
    if (stat === undefined || stat.isSymbolicLink() || (!stat.isFile() && !stat.isDirectory())
      || (stat.isFile() && stat.nlink !== 1n && !isEmptyAveMarker(relative, stat)) || !admitted(path, stat)) return false;
    if (stat.isFile() && stat.nlink !== 1n && process.platform === "win32") {
      if (!isBoundWindowsMarker(path, stat, pins.get(path))) return false;
      windowsMarkers.add(path);
    }
    const identity = metadataIdentity(stat);
    if (relative === "" && !stat.isDirectory()) return false;
    if (/^worktrees(?:\/[^/]+)?$/i.test(relative)) {
      if (!stat.isDirectory()) return false;
      hasWorktreeAdministration = true;
    }
    if (isCommonPointer && !stat.isFile()) return false;
    const isActiveMetadata = registration === undefined || join(metadataRoot, relative.split("/").slice(0, 2).join("/")) === gitDirectory;
    const isConfig = isActiveMetadata && (metadataPath === "config" || metadataPath === "config.worktree");
    if (stat.isFile()) {
      let contentHash = "";
      const pointer = isCommonPointer || registration?.toLowerCase() === "gitdir";
      if (pointer || needsContentEvidence(metadataPath)) {
        const maxFileBytes = isCommonPointer ? WORKTREE_COMMONDIR_LF.length : MAX_CONTROL_FILE_BYTES;
        const fingerprint = readControlFingerprint(path, identity,
          Math.min(maxFileBytes, MAX_CONTROL_TOTAL_BYTES - controlBytes),
          isCommonPointer ? "commondir" : isConfig ? "config" : "fingerprint", nativeWindows, pointer);
        if (fingerprint === null) return false;
        controlBytes += fingerprint.bytes;
        statusSupported &&= fingerprint.statusSupported;
        remoteListingSupported &&= fingerprint.remoteListingSupported;
        contentHash = fingerprint.hash;
      }
      evidence.push([relative, identity, contentHash]);
      return true;
    }
    if (isConfig) return false;
    evidence.push([relative, identity, ""]);
    const names: string[] = [];
    const directory = route === undefined ? opendirSync(path) : localFs.opendir(route.verdict);
    try {
      let entry;
      while ((entry = directory.readSync()) !== null) {
        if (entries + names.length >= MAX_METADATA_ENTRIES) return false;
        names.push(entry.name);
      }
    } finally {
      directory.closeSync();
    }
    const children = names.map(name => join(path, name));
    if (nativeWindows) {
      const admitted = admitGitPaths(children, pins);
      if (admitted === undefined || admitted.some((target, index) => target !== children[index])) return false;
    } else if (process.platform === "win32" && !areOrdinaryWindowsPaths(children)) return false;
    for (const name of names) {
      if (!inspect(join(path, name), relative ? `${relative}/${name}` : name, depth + 1)) return false;
    }
    return true;
  };
  const markerIdentity = metadataIdentity(markerStat);
  const markerFingerprint = commonDirectory === undefined ? undefined
    : readControlFingerprint(marker, markerIdentity, 4096, "fingerprint", nativeWindows, true);
  if (markerFingerprint === null) return null;
  if (markerFingerprint !== undefined) {
    entries += 1;
    controlBytes += markerFingerprint.bytes;
  }
  if (!inspect(metadataRoot, "", 0)) return null;
  if (commonDirectory !== undefined) {
    const checked = validateLinkedWorktreeGitdir(cwd, { expectedCommon: commonDirectory, admitted });
    const currentMarker = readStat(marker);
    if (!checked.ok || checked.gitdir !== gitDirectory || checked.common !== commonDirectory
      || !currentMarker || metadataIdentity(currentMarker) !== markerIdentity) return null;
  }
  // Catch paths changed while another part of the bounded walk was inspected.
  // This is a consistency check, not a lock on later path opens.
  // A same-object rename and restore within one filesystem timestamp tick is indistinguishable.
  for (const [path, identity] of provenance) {
    const stat = readStat(path);
    if (stat === undefined || metadataIdentity(stat) !== identity) return null;
  }
  for (const [relative, identity] of evidence) {
    const path = join(metadataRoot, relative);
    const stat = readStat(path);
    if (stat === undefined || metadataIdentity(stat) !== identity) return null;
    // The handle must agree with this same stat, which still carries the recorded empty two-link identity.
    if (windowsMarkers.has(path) && !isBoundWindowsMarker(path, stat, pins.get(path))) return null;
  }
  evidence.sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0);
  const stateFingerprint = createHash("sha256").update(JSON.stringify([provenance, gitDirectory, commonDirectory, markerFingerprint?.hash, evidence])).digest("hex");
  return { gitDirectory, workTree, referenceBackend: "files", stateFingerprint,
    ...(commonDirectory === undefined ? {} : { commonDirectory }),
    ...(hasWorktreeAdministration ? { hasWorktreeAdministration: true as const } : {}),
    ...(statusSupported ? { statusSupported: true as const } : {}),
    ...(remoteListingSupported ? { remoteListingSupported: true as const } : {}) };
}

function ordinaryLocalRoute(path: string) {
  const route = admitLocalRoute(path);
  if (route.followedLink || route.physical !== path) throw new Error("Git metadata path changed during inspection");
  return route;
}
