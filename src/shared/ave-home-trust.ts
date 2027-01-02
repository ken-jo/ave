/**
 * Home content trust (the approval manifest). A trusted input in AVE_HOME loads only when the bytes Ave read, hashed and parsed
 * from one no-follow buffer match an entry of `config/.ave-trust-manifest.json`, which is itself read on the verified `config/`
 * boundary, or when Ave wrote those bytes in this run through a recorded write. An absent, unreadable or mismatching manifest or
 * entry means untrusted; no history, record or write failure ever grants trust. Owner and ACL evidence can only withdraw trust (R1).
 *
 * The gate is active for the one home boot evaluated in this process. A process that never booted (tests of single stores) reads
 * these files as before, the same scope slice 1 gives `isInRefusedAveHome`.
 */
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readFileSync, readSync, rmdirSync, statSync, unlinkSync, writeFileSync, type Stats, type WriteFileOptions } from "node:fs";
import { isMemoryNoteFilename } from "./memory-note-name.js";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { randomUUID } from "node:crypto";
import { sha256Hex } from "../lib/hex-digest-equal.js";
import { isMissingPathError, setAtomicWriteGuard, type AsyncAtomicWriteTicket, type AtomicWriteTicket } from "../lib/atomic-file.js";
import { retryOnFileLock } from "../lib/transient-fs-lock-retry.js";
import { AGENTS_DOC_NAME, assertAveHomeAuthorityEffect, assertAveHomeRootWritable, aveHome, AveHomeConfigurationRefusedWriteError, aveHomeRefusalReason, isAveHomeConfigurationRefused, isInRefusedAveHome, removeWindowsItemNoFollow, repairWindowsHomeInheritance, repairWindowsItemAccess, runAveHomeAuthorityEffect, scanWindowsHomeInheritance, type AveHomeRefusalReason, type StaleHomeInheritance, type StaleHomeScan, type WindowsHomeInheritanceRepair } from "./ave-home.js";
import { AveHomeConfigurationNotOwnerError, isAveHomeConfigurationOwner, readAveHomeTrustManifestBytes, withPreparedAveHomeTrustBatch, withAveHomeTrustPublication, writeAveHomeTrustManifestSync } from "./ave-home-configuration-access.js";
import { check, runChecksAsync, runChecksSync, type Checks } from "./sync-async-checks.js";
import { readWindowsBootDacls, readWindowsDacls, windowsOwnerRules, type WindowsDaclFacts } from "./windows-path-facts.js";
import { isWindowsWorkspaceForeignWriter, WINDOWS_WORKSPACE_TRUSTED_WRITERS } from "./windows-home-boundary.js";
import { bindAveHomeFilesSync, withAveHomeAuthorityLock } from "./ave-home-authority.js";
import { isWindowsPathKindHelperUnavailable, RESTART, windowsPathKindHelperUnavailable } from "./windows-paths/path-kind-errors.js";
import { isPendingAgentsMdEdit } from "./agents-md-contract.js";

type AveHomeTrustState = "fresh" | "bootstrapped:false" | "bootstrapped:true";

interface ManifestEntry {
  /** The SHA-256 (hex) Ave last wrote or the user approved. */
  current?: string;
  /** The intent hash of a write in flight: recorded before the write, collapsed into `current` after it (R5). */
  pendingWrite?: string;
}

interface TrustManifest {
  version: 1;
  state: AveHomeTrustState;
  /**
   * Set when this manifest was not the one a clean first commit wrote: a moved `config/` sat beside the home at that commit
   * (D3①), or the manifest was missing or unreadable and recreated. "Approve all" is never offered; each item is reviewed.
   */
  oneByOne?: true;
  /**
   * Set once the first attended session after memory note provenance existed has re-admitted the notes Ave's own change history
   * vouches for (owner decision 2026-12-21). The history is never an admission source again.
   */
  memoryNotesReadmitted?: true;
  entries: Record<string, ManifestEntry>;
}

/** Why an input reads as untrusted. */
export type AveHomeTrustReason = "new" | "changed" | "link" | "unreadable" | "foreign-owner" | "foreign-access" | "foreign-read" | "home-refused" | "home-recovery"
  /** The scan for stale inherited access could not read every entry of the home. */
  | "inheritance-unchecked";

/** Owner or ACL evidence that withdraws trust: another owner, another account that can change the item, or one that can only read it. */
export type AveHomeWithdrawnReason = "foreign-owner" | "foreign-access" | "foreign-read";

export type AveHomeInput =
  | { status: "absent" }
  | { status: "trusted"; bytes: Buffer }
  | { status: "untrusted"; bytes: Buffer; reason: AveHomeTrustReason };

export type AveHomeEntry =
  | { status: "absent" }
  | { status: "trusted" | "untrusted"; kind: "file"; bytes: Buffer; reason?: AveHomeTrustReason }
  | { status: "trusted" | "untrusted"; kind: "tree"; files: ReadonlyMap<string, Buffer>; reason?: AveHomeTrustReason };

interface ActiveTrust {
  readonly home: string;
  /** Undefined while the manifest is usable; otherwise every input is untrusted and nothing can be approved. */
  readonly unavailable?: AveHomeRefusalReason;
  manifest: TrustManifest;
  /** Keys whose owner or ACL evidence withdraws trust for this run (R1). Evidence read later only adds to it. */
  readonly withdrawn: Map<string, AveHomeWithdrawnReason>;
  /** Keys whose permissions the review repaired this run. They stay withdrawn until the next boot reads their evidence again. */
  readonly accessRepaired: Set<string>;
  /** Whether every evidence read so far (at boot and at each review) found no foreign owner or ACE and itself succeeded. */
  evidenceClean: boolean;
  /** Entries anywhere in the home that keep another account's inherited allow the root no longer passes down (boot or later scan). */
  staleInheritance?: StaleHomeInheritance;
  /** The scan for stale inherited access could not read every entry: never read as clean. */
  inheritanceUnchecked?: true;
  /** The boot scan stopped at its time limit and the whole-home scan after boot has not finished: no approve-all until it has. */
  inheritanceScanOpen?: true;
  readonly pendingAtBoot: boolean;
}

let active: ActiveTrust | undefined;
let inputWriteBatchDepth = 0;
const completedInputWrites = new Set<ActiveTrust>();
let reviewSnapshot: { id: string; rows: readonly AveHomeTrustRow[] } | undefined;
// Only the synchronous publication of a selected AGENTS.md snapshot can use this approval.
let approvedAgentsMdWrite: { trust: ActiveTrust; path: string; hash: string } | undefined;

/** The largest covered input that is read. A larger file is refused, so a writer must not grow its own file past this. */
export const AVE_HOME_INPUT_MAX_BYTES = 16 * 1024 * 1024;
const MAX_TREE_FILES = 4096;
const MAX_TREE_BYTES = 64 * 1024 * 1024;

/** Single files covered by the manifest, relative to the home. */
const COVERED_FILES: readonly string[] = Object.freeze([
  "permissions.json",
  "permissions/user-approvals.json",
  "permissions/shell-egress-hosts.json",
  "permissions/reviewer-cache.jsonl",
  "mcp/servers.json",
  "mcp/servers.json.bak",
  "governance/mcp-policy.json",
  "plugins/registry.json",
  "plugins/.cache/plugin-contribution-trust/hooks.json",
  "plugins/.cache/plugin-contribution-trust/mcp-servers.json",
  "agent-plugin-trust/hooks/approvals.json",
  "agent-plugin-trust/mcp/approvals.json",
  "agent-plugin-trust/extensions/local-approvals.json",
  "skill-approvals.json",
  "skill-memory/lessons.json",
  "skill-memory/pending.json",
  "routine/routines.json",
  "work-board/templates.json",
  "work-board/workflow-runs.json",
  "marketplaces/sources.json",
  AGENTS_DOC_NAME,
  "user-preferences.md",
  "memories/MEMORY.md",
  // Marketplace install records: their digests vouch for installed packages, like a plugin install receipt.
  "packages/ledger.json",
  ...(process.platform === "win32" ? ["packages/recovery-identities.json"] : []),
  "packages/mcp-installs.json",
]);

/**
 * Individual memory notes (`memories/<name>.md`, not the `MEMORY.md` index) carry a provenance entry: the SHA-256 of the bytes Ave
 * last wrote (owner decision 2026-12-21). They are not review items: they never make the home pending at boot, never force
 * confinement and are never listed in the home review. A note without a matching entry is only held out of prompts and recall.
 */
const MEMORY_NOTE_DIRECTORY = "memories";

/** Retired notes keep their provenance one level down, in the store's `retired/` area, so a restore admits only bytes Ave moved there. */
const RETIRED_MEMORY_NOTE_DIRECTORY = "retired";

function isMemoryNoteKey(folded: readonly string[]): boolean {
  const [directory, name, retiredName] = folded;
  if (directory !== MEMORY_NOTE_DIRECTORY || name === undefined) return false;
  if (folded.length === 3) return name === RETIRED_MEMORY_NOTE_DIRECTORY && retiredName !== undefined && isMemoryNoteFilename(retiredName);
  return folded.length === 2 && isMemoryNoteFilename(name);
}

/** Directories whose every first-level entry (a file, or a whole tree hashed as one item) is an item. */
const ENTRY_DIRECTORIES: readonly string[] = Object.freeze(["skills", "agents", "commands"]);

function foldKey(rel: string): string {
  return process.platform === "win32" ? rel.toLowerCase() : rel;
}

const COVERED_FILE_KEYS = new Set(COVERED_FILES.map(foldKey));

/**
 * The manifest key of a covered input at `segments` below the home, or undefined when the path is not covered. `entry` marks a
 * first-level item of skills/, agents/ or commands/; `inside` marks a path within such a tree item, which has no key of its own.
 */
function coveredKey(segments: readonly string[]): { key: string; kind: "file" | "entry" | "inside" | "note" } | undefined {
  if (segments.length === 0 || segments.some((segment) => segment === "" || segment === "." || segment === "..")) return undefined;
  const folded = segments.map(foldKey);
  const rel = folded.join("/");
  if (COVERED_FILE_KEYS.has(rel)) return { key: rel, kind: "file" };
  if (isMemoryNoteKey(folded)) return { key: rel, kind: "note" };
  const [first, second, third, fourth] = folded;
  if (ENTRY_DIRECTORIES.includes(first!) && second !== undefined && !second.startsWith(".")) {
    return { key: `${first}/${second}`, kind: segments.length === 2 ? "entry" : "inside" };
  }
  if (folded.length === 3 && first === "permissions" && second === "project-rules" && !third!.startsWith(".")) return { key: rel, kind: "file" };
  if (folded.length === 4 && first === "plugins" && second === ".cache" && !third!.startsWith(".") && fourth === "install-receipt.json") {
    return { key: rel, kind: "file" };
  }
  if (first === "marketplaces" && second !== undefined && !second.startsWith(".")) {
    if (folded.length === 3 && third === "state.json") return { key: rel, kind: "file" };
    if (folded.length === 4 && third === "snapshots" && !fourth!.startsWith(".")) return { key: rel, kind: "file" };
  }
  return undefined;
}

function homeSegments(home: string, path: string): string[] | undefined {
  const rel = relative(resolve(home), resolve(path));
  if (rel === "" || rel.startsWith("..") || resolve(rel) === rel) return undefined;
  return rel.split(sep);
}

/** The active trust and the covered key of `path`, when the gate applies to it. */
function gateFor(path: string): { trust: ActiveTrust; key: string; kind: "file" | "entry" | "inside" | "note" } | undefined {
  if (active === undefined) return undefined;
  const segments = homeSegments(active.home, path);
  const covered = segments === undefined ? undefined : coveredKey(segments);
  return covered === undefined ? undefined : { trust: active, ...covered };
}

/** A covered file larger than the read limit; a loader may report it as pending review instead of failing. */
export class AveHomeInputSizeLimitError extends Error {}

class LinkedInputError extends Error {
  constructor(path: string) {
    super(`${path} is a link or not a regular file`);
    this.name = "LinkedInputError";
  }
}

/** Two names in one directory fold to the same key on Windows (a case-sensitive directory): which one loads is ambiguous. */
class AmbiguousInputError extends Error {
  constructor(path: string) {
    super(`${path} holds names that differ only in case`);
    this.name = "AmbiguousInputError";
  }
}

/** Every component from the home down to `path` must be a real directory or, last, a regular file: no link, junction or reparse point. */
function assertNoLinkBelow(home: string, path: string): Stats | undefined {
  const segments = homeSegments(home, path) ?? [];
  let current = resolve(home);
  let entry: Stats | undefined;
  for (let index = 0; index < segments.length; index++) {
    current = join(current, segments[index]!);
    try { entry = lstatSync(current); }
    catch (error) { if (isMissingPathError(error)) return undefined; throw error; }
    if (entry.isSymbolicLink()) throw new LinkedInputError(current);
    if (index < segments.length - 1 && !entry.isDirectory()) return undefined;
  }
  return entry;
}

/** The bytes of one regular file read through a no-follow handle whose identity matches its pinned entry, or undefined when absent. */
function readRegularFile(path: string, pinned?: Stats, maxBytes = AVE_HOME_INPUT_MAX_BYTES): { bytes: Buffer; uid: number } {
  if (pinned && !pinned.isFile()) throw new LinkedInputError(path);
  const flags = process.platform === "win32" ? 0 : constants.O_NONBLOCK | (pinned ? constants.O_NOFOLLOW : 0);
  const descriptor = openSync(path, constants.O_RDONLY | flags);
  try {
    const opened = fstatSync(descriptor);
    if (!opened.isFile() || (pinned && (opened.ino !== pinned.ino || opened.dev !== pinned.dev))) throw new Error(`${path} changed while it was opened`);
    if (maxBytes === Infinity) return { bytes: readFileSync(descriptor), uid: opened.uid };
    if (opened.size > maxBytes) throw new AveHomeInputSizeLimitError(`${path} exceeds the size limit`);
    const bytes = Buffer.alloc(opened.size);
    let filled = 0;
    while (filled < bytes.length) {
      const count = readSync(descriptor, bytes, filled, bytes.length - filled, filled);
      if (count === 0) break;
      filled += count;
    }
    return { bytes: bytes.subarray(0, filled), uid: opened.uid };
  } finally { closeSync(descriptor); }
}

/**
 * Covered single files a caller only derives from (a digest, a parsed document it never changes), by resolved path: the
 * bytes and digest last read. A read that asks for reuse runs the whole verification and the read live (no link from the
 * home down, the entry a regular file, the no-follow open and read, owner, placeholder and trust verdict); only when the
 * bytes just read equal the ones last read does it hand out the earlier buffer and digest, so the hash and any derivation
 * keyed by the buffer are skipped. No file metadata is trusted to prove the bytes unchanged: an in-place edit can restore
 * size, modification and change time together where the change time is settable (NTFS ChangeTime, and the SMB, FUSE and
 * WSL routes onto it) or is the modification time (FAT and exFAT). The bytes are shared between callers, which must not
 * change them.
 */
const reusedInputs = new Map<string, { bytes: Buffer; hash: string }>();

// A dangling component or an unreadable path cannot prove absence of a policy input.
function isRegularInputAbsent(filePath: string): boolean {
  filePath = resolve(filePath);
  for (let candidate = filePath; ; candidate = dirname(candidate)) {
    try { lstatSync(candidate); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" || dirname(candidate) === candidate) return false;
      continue;
    }
    return candidate !== filePath && statSync(candidate).isDirectory();
  }
}

/**
 * Item digests carry their kind, so a tree item and a file item can never share a hash: an attacker who swaps an approved
 * directory for a file holding its serialization (or the reverse) gets a different digest. Covered single files keep the plain
 * SHA-256 of their bytes; their keys are never item keys.
 */
function treeDigestOf(files: ReadonlyMap<string, Buffer>): string {
  const lines = [...files.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([path, bytes]) => `${path}\0${sha256Hex(bytes)}\n`);
  return sha256Hex(`ave-tree-v1\n${lines.join("")}`);
}

function entryFileDigestOf(bytes: Uint8Array | string): string {
  return sha256Hex(`ave-file-v1\n${sha256Hex(bytes)}`);
}

/** The tree digest of in-memory files keyed by POSIX relative paths: what a no-follow read of the same tree on disk yields. */
export function aveHomeTreeDigest(files: ReadonlyMap<string, Buffer>): string {
  return treeDigestOf(files);
}

/** The tree digest of `root` read without following any link; a link, special file or (Windows) case collision throws. */
export function readAveHomeTreeDigestSync(root: string): string {
  const entry = lstatSync(root);
  if (!entry.isDirectory()) throw new LinkedInputError(root);
  return treeDigestOf(readTree(root).files);
}

/** A tree's files by POSIX relative path. Inside the gate a link anywhere rejects the tree; outside it (`follow`) links are read through. */
function readTree(root: string, directories?: string[]): { files: Map<string, Buffer>; uids: Set<number> } {
  const files = new Map<string, Buffer>();
  const uids = new Set<number>();
  let total = 0;
  const walk = (directory: string, prefix: string): void => {
    const names = readdirSync(directory).sort();
    if (process.platform === "win32" && new Set(names.map((name) => name.toLowerCase())).size !== names.length) throw new AmbiguousInputError(directory);
    for (const name of names) {
      const path = join(directory, name);
      const entry = lstatSync(path);
      const rel = prefix === "" ? name : `${prefix}/${name}`;
      if (entry.isSymbolicLink()) throw new LinkedInputError(path);
      if (entry.isDirectory()) {
        directories?.push(path);
        walk(path, rel);
        continue;
      }
      if (!entry.isFile()) throw new LinkedInputError(path);
      const read = readRegularFile(path, entry);
      total += read.bytes.length;
      if (files.size >= MAX_TREE_FILES || total > MAX_TREE_BYTES) throw new Error(`${root} exceeds the size limit`);
      files.set(rel, read.bytes);
      uids.add(read.uid);
    }
  };
  walk(root, "");
  return { files, uids };
}

function entryMatches(entry: ManifestEntry | undefined, hash: string): boolean {
  return entry !== undefined && (entry.current === hash || entry.pendingWrite === hash);
}

/** Whether the evidence read with the bytes (POSIX owner) withdraws trust: a file another account owns was not written by Ave. */
function posixForeign(uids: Iterable<number>): boolean {
  if (process.platform === "win32") return false;
  const uid = process.geteuid!();
  for (const owner of uids) if (owner !== uid) return true;
  return false;
}

function verdict(trust: ActiveTrust, key: string, hash: string, uids: Iterable<number>): { trusted: true } | { trusted: false; reason: AveHomeTrustReason } {
  if (trust.unavailable !== undefined) return { trusted: false, reason: trust.unavailable === "recovery" ? "home-recovery" : "home-refused" };
  const withdrawn = trust.withdrawn.get(key);
  if (withdrawn !== undefined) return { trusted: false, reason: withdrawn };
  if (posixForeign(uids)) return { trusted: false, reason: "foreign-owner" };
  const entry = trust.manifest.entries[key];
  if (entryMatches(entry, hash)) return { trusted: true };
  return { trusted: false, reason: entry?.current === undefined ? "new" : "changed" };
}

/**
 * Read one covered file for loading: its trusted bytes, its untrusted bytes (for the closed restriction overlay only), or absent.
 * Loaders parse exactly the returned buffer and never reopen the path. Outside the gate this is a plain read, so a single store
 * under test behaves as before; a home refused at boot still reads untrusted.
 */
/** @authorityBoundary */
export function readAveHomeInputSync(path: string, {
  requireRegularFile = false, reuseUnchanged = false, uncoveredMaxBytes = AVE_HOME_INPUT_MAX_BYTES,
} = {}): AveHomeInput {
  const gate = gateFor(path);
  // A file that is (or sits inside) a first-level item of skills/, agents/ or commands/ is vouched for by that whole item.
  if (gate !== undefined && gate.kind !== "file" && gate.kind !== "note") return readThroughEntry(gate.trust.home, gate.key, path);
  if (gate === undefined) {
    if (isInRefusedAveHome(path)) return readRefusedInput(path);
    // Only ordinary stores can opt out of the manifest limit. The refused-home
    // and covered-input paths always use the original limit.
    try { return { status: "trusted", bytes: requireRegularFile ? readRegularFile(path, undefined, uncoveredMaxBytes).bytes : readFileSync(path) }; }
    catch (error) {
      if (isMissingPathError(error) && (!requireRegularFile || isRegularInputAbsent(path))) return { status: "absent" };
      throw error;
    }
  }
  let pinned: Stats | undefined;
  try { pinned = assertNoLinkBelow(gate.trust.home, path); }
  catch (error) {
    if (!(error instanceof LinkedInputError)) throw error;
    return { status: "untrusted", bytes: Buffer.alloc(0), reason: "link" };
  }
  if (pinned === undefined) return { status: "absent" };
  const reuseKey = reuseUnchanged ? resolve(path) : undefined;
  let read: { bytes: Buffer; uid: number };
  try { read = readRegularFile(path, pinned); }
  catch (error) {
    if (reuseKey !== undefined) reusedInputs.delete(reuseKey);
    if (isMissingPathError(error)) return { status: "absent" };
    if (error instanceof LinkedInputError) return { status: "untrusted", bytes: Buffer.alloc(0), reason: "link" };
    throw error;
  }
  let hash: string;
  const reused = reuseKey === undefined ? undefined : reusedInputs.get(reuseKey);
  // Bytes equal to the last read share its buffer and digest, so derivations keyed by the buffer still hit.
  if (reused?.bytes.equals(read.bytes)) {
    read = { bytes: reused.bytes, uid: read.uid };
    hash = reused.hash;
  } else {
    hash = sha256Hex(read.bytes);
    if (reuseKey !== undefined) reusedInputs.set(reuseKey, { bytes: read.bytes, hash });
  }
  // An empty file nothing vouches for is what a file lock leaves before its first write: it holds no content, so it reads as
  // absent rather than pending. Once a hash is recorded for the key, an emptied file is a change like any other.
  if (isPlaceholder(gate.trust, gate.key, read.bytes)) return { status: "absent" };
  const decision = verdict(gate.trust, gate.key, hash, [read.uid]);
  return decision.trusted ? { status: "trusted", bytes: read.bytes } : { status: "untrusted", bytes: read.bytes, reason: decision.reason };
}

const isRulesKey = (key: string) => key === "permissions.json" || key.startsWith("permissions/project-rules");

/** Ave recorded a hash for this key, or for a file in this folder: what stood here held something Ave vouched for. */
function isRecorded(trust: ActiveTrust, key: string): boolean {
  return trust.manifest.entries[key] !== undefined || Object.keys(trust.manifest.entries).some((entry) => entry.startsWith(`${key}/`));
}

/** Whether the covered file at `path` was vouched for. A link, a folder or a closed folder in its place is then no empty file. */
export function isAveHomeInputRecorded(path: string): boolean {
  const gate = gateFor(path);
  return gate !== undefined && gate.trust.unavailable === undefined && isRecorded(gate.trust, gate.key);
}

function isPlaceholder(trust: ActiveTrust, key: string, bytes: Buffer): boolean {
  return bytes.length === 0 && trust.unavailable === undefined && trust.manifest.entries[key] === undefined;
}

function isEmptyFile(path: string): boolean {
  try { const entry = lstatSync(path); return entry.isFile() && entry.size === 0; }
  catch { return false; }
}

function readThroughEntry(home: string, key: string, path: string): AveHomeInput {
  const entryPath = join(home, ...key.split("/"));
  const entry = readAveHomeEntrySync(entryPath);
  if (entry.status === "absent") return { status: "absent" };
  const reason = entry.status === "untrusted" ? entry.reason ?? "changed" : undefined;
  let bytes: Buffer | undefined;
  if (entry.kind === "file") {
    if (resolve(path) !== resolve(entryPath)) return { status: "absent" };
    bytes = entry.bytes;
  } else {
    const rel = relative(entryPath, resolve(path)).split(sep).join("/");
    bytes = entry.files.get(process.platform === "win32" ? [...entry.files.keys()].find((name) => name.toLowerCase() === rel.toLowerCase()) ?? rel : rel);
    if (bytes === undefined) return reason === undefined ? { status: "absent" } : { status: "untrusted", bytes: Buffer.alloc(0), reason };
  }
  return reason === undefined ? { status: "trusted", bytes } : { status: "untrusted", bytes, reason };
}

/** Async form for async loaders; the read itself is one synchronous no-follow buffer. */
export async function readAveHomeInput(path: string, options: { reuseUnchanged?: boolean } = {}): Promise<AveHomeInput> {
  return readAveHomeInputSync(path, options);
}

function readRefusedInput(path: string): AveHomeInput {
  try {
    const entry = lstatSync(path);
    if (entry.isSymbolicLink() || !entry.isFile()) return { status: "untrusted", bytes: Buffer.alloc(0), reason: "link" };
    return { status: "untrusted", bytes: readRegularFile(path, entry).bytes, reason: "home-refused" };
  } catch (error) {
    if (isMissingPathError(error)) return { status: "absent" };
    return { status: "untrusted", bytes: Buffer.alloc(0), reason: "unreadable" };
  }
}

/**
 * Outside the gate a tree item is read as before: each file on request, following links like the loaders always did, and
 * without walking the tree (which a link loop would never finish). It lists nothing; callers only look files up.
 */
class PlainTreeFiles extends Map<string, Buffer> {
  constructor(private readonly root: string) { super(); }
  override get(rel: string): Buffer | undefined {
    try { return readFileSync(join(this.root, ...rel.split("/"))); }
    catch (error) { if (isMissingPathError(error)) return undefined; throw error; }
  }
}

/** One first-level item of skills/, agents/ or commands/: a file, or a whole tree hashed as one item. */
export function readAveHomeEntrySync(path: string): AveHomeEntry {
  const gate = gateFor(path);
  if (gate === undefined || gate.kind !== "entry") {
    if (isInRefusedAveHome(path)) return { status: "untrusted", kind: "tree", files: new Map(), reason: "home-refused" };
    let entry: Stats;
    try { entry = lstatSync(path); }
    catch (error) { if (isMissingPathError(error)) return { status: "absent" }; throw error; }
    if (!entry.isDirectory()) return { status: "trusted", kind: "file", bytes: readFileSync(path) };
    return { status: "trusted", kind: "tree", files: new PlainTreeFiles(path) };
  }
  let pinned: Stats | undefined;
  try {
    pinned = assertNoLinkBelow(gate.trust.home, path);
    if (pinned === undefined) return { status: "absent" };
    if (pinned.isDirectory()) {
      const tree = readTree(path);
      const decision = verdict(gate.trust, gate.key, treeDigestOf(tree.files), tree.uids);
      return decision.trusted ? { status: "trusted", kind: "tree", files: tree.files }
        : { status: "untrusted", kind: "tree", files: tree.files, reason: decision.reason };
    }
    const read = readRegularFile(path, pinned);
    const decision = verdict(gate.trust, gate.key, entryFileDigestOf(read.bytes), [read.uid]);
    return decision.trusted ? { status: "trusted", kind: "file", bytes: read.bytes }
      : { status: "untrusted", kind: "file", bytes: read.bytes, reason: decision.reason };
  } catch (error) {
    if (isMissingPathError(error)) return { status: "absent" };
    if (error instanceof LinkedInputError) return { status: "untrusted", kind: "tree", files: new Map(), reason: "link" };
    if (error instanceof AmbiguousInputError) return { status: "untrusted", kind: "tree", files: new Map(), reason: "unreadable" };
    throw error;
  }
}

function persist(trust: ActiveTrust, publish?: (content: string) => void): void {
  const content = `${JSON.stringify(trust.manifest, null, 2)}\n`;
  if (publish) publish(content);
  else writeAveHomeTrustManifestSync(trust.home, content);
}

/** Refuse a write that the gate does not allow; return the key to record, or undefined when the path is outside the gate. */
function admitWrite(path: string, action: string, directHome?: string): { trust: ActiveTrust; key: string; kind: "file" | "entry" } | undefined {
  // The effect checks the root even for uncovered files. Only lexical key lookup separates it from the trust check.
  if (directHome !== undefined) assertAveHomeAuthorityEffect(directHome, path);
  const gate = gateFor(path);
  if (gate !== undefined && gate.trust.home !== directHome) assertAveHomeAuthorityEffect(gate.trust.home, path, action);
  if (gate === undefined || gate.kind === "inside") {
    if (gate !== undefined && gate.trust.unavailable !== undefined) throw new AveHomeConfigurationRefusedWriteError(path, action, gate.trust.unavailable);
    return undefined;
  }
  // Only the host-instance lock owner writes trusted inputs: a writer without it would leave drift or skip the record.
  if (!isAveHomeConfigurationOwner()) throw new AveHomeConfigurationNotOwnerError();
  if (gate.trust.unavailable !== undefined) throw new AveHomeConfigurationRefusedWriteError(path, action, gate.trust.unavailable);
  // A memory note write replaces the whole file with what Ave composed, so it may replace a held-out note (a user re-saving it);
  // the entry then vouches for exactly those bytes (owner decision 2026-12-21).
  if (gate.kind === "note") return { trust: gate.trust, key: gate.key, kind: "file" };
  const current = gate.kind === "entry" ? readAveHomeEntrySync(path) : readAveHomeInputSync(path);
  // Rewriting a pending item from its absent view would erase content the user has not reviewed: review first.
  if (current.status === "untrusted") {
    const approval = approvedAgentsMdWrite;
    if ("kind" in current || approval?.trust !== gate.trust || approval.path !== path
      || !isPendingAgentsMdEdit(current) || sha256Hex(current.bytes) !== approval.hash) {
      throw new AveHomeConfigurationRefusedWriteError(path, action, "pending");
    }
  }
  return { trust: gate.trust, key: gate.key, kind: gate.kind };
}

/**
 * Refuse, before a read-modify-write starts, a write the gate would refuse: a store that reads as absent in a refused home, a
 * pending item ("review first"), or a writer without the host-instance lock.
 */
export function assertAveHomeInputWritable(path: string, action = `change ${path}`): void {
  if (isInRefusedAveHome(path)) throw new AveHomeConfigurationRefusedWriteError(path, action);
  admitWrite(path, action);
}

/** The hashes of this run's writes still in flight, per key, oldest first. Only Ave's own intents are ever listed here. */
const inFlight = new Map<string, string[]>();
/** Per key, the hashes of the writes that overlapped since the key last had none in flight, minus those that failed. */
const overlapping = new Map<string, Set<string>>();

/** Set `key`'s entry to `current` plus the newest write still in flight, if any. */
function settle(trust: ActiveTrust, key: string, current: string | undefined): void {
  const pending = inFlight.get(key)?.at(-1);
  if (current === undefined && pending === undefined) delete trust.manifest.entries[key];
  else trust.manifest.entries[key] = { ...(current !== undefined ? { current } : {}), ...(pending !== undefined ? { pendingWrite: pending } : {}) };
}

function dropInFlight(key: string, hash: string, failed: boolean): void {
  const list = inFlight.get(key);
  if (list === undefined) return;
  const index = list.indexOf(hash);
  if (index >= 0) list.splice(index, 1);
  if (failed && !list.includes(hash)) overlapping.get(key)?.delete(hash);
  if (list.length === 0) { inFlight.delete(key); overlapping.delete(key); }
}

/**
 * The hash now on disk when it is one of this run's own overlapping writes to `key`, so writes that overlap settle on whichever
 * rename landed last instead of on the order their callbacks ran. Without an overlap, or for anything else on disk (absent,
 * foreign, unreadable), it is the committing write's hash, and a mismatch then reads as changed.
 */
function landedHash(trust: ActiveTrust, key: string, kind: "file" | "entry", own: string): string {
  const group = overlapping.get(key);
  if (group === undefined || group.size <= 1) return own;
  const path = join(trust.home, ...key.split("/"));
  const disk = currentHash({ key, path, kind }, trust.home)?.hash;
  return disk !== undefined && group.has(disk) ? disk : own;
}

/** Always reserialize the current manifest after contention. Another input can settle while we wait. */
function collapse(trust: ActiveTrust, owner?: () => void): void | Promise<void> {
  try {
    if (!owner) return persist(trust);
    owner();
    const pending = withAveHomeTrustPublication(trust.home, publish => {
      if (active === trust) persist(trust, publish);
    });
    return pending?.catch(() => { /* boot reconciles durable intents */ });
  } catch { /* boot reconciles durable intents */ }
}

function stage(
  trust: ActiveTrust, key: string, kind: "file" | "entry", hash: string, publish?: (content: string) => void, owner?: () => void,
): AsyncAtomicWriteTicket {
  const before = trust.manifest.entries[key];
  inFlight.set(key, [...(inFlight.get(key) ?? []), hash]);
  overlapping.set(key, (overlapping.get(key) ?? new Set()).add(hash));
  // One persisted slot: the newest write's intent. Older writes still in flight stay listed in memory.
  settle(trust, key, before?.current);
  try { persist(trust, publish); }
  catch (error) {
    dropInFlight(key, hash, true);
    settle(trust, key, before?.current);
    throw error;
  }
  return {
    committed: () => {
      const hasOverlappingWrites = (overlapping.get(key)?.size ?? 0) > 1;
      const landed = landedHash(trust, key, kind, hash);
      dropInFlight(key, hash, false);
      settle(trust, key, landed);
      // Every intent is durable before its write. Distinct synchronous writes can share the final collapse.
      if (inputWriteBatchDepth > 0 && !hasOverlappingWrites) completedInputWrites.add(trust);
      else return collapse(trust, owner);
    },
    failed: () => {
      // A failed write clears its own intent at once, so restored old bytes that happen to match it never become trusted (R5).
      // What another write committed meanwhile stays current.
      dropInFlight(key, hash, true);
      settle(trust, key, trust.manifest.entries[key]?.current);
      return collapse(trust, owner);
    },
  };
}

export function isWindowsAveHomeAuthorityPath(path: string): boolean {
  return process.platform === "win32" && active !== undefined && homeSegments(active.home, path) !== undefined;
}

function guardWritePhase(path: string): void {
  if (process.platform !== "win32") return;
  // Manifest-owned inputs use their trust record. Other stores bind their logical destinations.
  const gate = gateFor(path);
  if (!gate) return;
  assertAveHomeAuthorityEffect(gate.trust.home, path);
  if (gate.trust.unavailable !== undefined) throw new AveHomeConfigurationRefusedWriteError(path, undefined, gate.trust.unavailable);
}

/** The atomic-file guard: every whole-file write of a covered input is admitted, staged and recorded. */
function guardWrite(path: string, content: string | Uint8Array, directHome?: string): AtomicWriteTicket | undefined {
  const admitted = admitWrite(path, `change ${path}`, directHome);
  if (admitted === undefined) return undefined;
  return stage(admitted.trust, admitted.key, admitted.kind, admitted.kind === "entry" ? entryFileDigestOf(content) : sha256Hex(content));
}

/** No provisional hash may be visible across a suspension. A failed publication rolls back
 * synchronously in stage(); a retry re-admits the input and stages against the latest manifest. */
function guardWriteAsync(path: string, content: string | Uint8Array): AsyncAtomicWriteTicket | undefined | Promise<AsyncAtomicWriteTicket> {
  const action = `change ${path}`;
  const admitted = admitWrite(path, action);
  if (admitted === undefined) return undefined;
  const { trust, key, kind } = admitted;
  const digest = () => kind === "entry" ? entryFileDigestOf(content) : sha256Hex(content);
  const hash = digest();
  return withAveHomeTrustPublication(trust.home, (publish, resumed, owner) => {
    const beforeWrite = () => {
      owner();
      const current = admitWrite(path, action);
      if (current?.trust !== trust || current.key !== key || current.kind !== kind || (typeof content !== "string" && digest() !== hash)) {
        throw new AveHomeConfigurationRefusedWriteError(path, action);
      }
    };
    if (resumed) beforeWrite();
    return { ...stage(trust, key, kind, hash, publish, owner), beforeWrite };
  });
}

/** No mutable batch state or provisional intent exists while inspecting a cold home. */
export function batchAveHomeInputWrites<T>(write: () => T): T | Promise<T> {
  const trust = active;
  if (process.platform === "win32" && trust && !trust.unavailable) {
    return withPreparedAveHomeTrustBatch(trust.home, () => {
      if (active !== trust) throw new AveHomeConfigurationNotOwnerError();
      return batchAveHomeInputWritesSync(write);
    });
  }
  return batchAveHomeInputWritesSync(write);
}

/** Keep each write intent durable, collapsing completed writes together when this synchronous scope ends. */
export function batchAveHomeInputWritesSync<T>(write: () => T): T {
  inputWriteBatchDepth++;
  try { return write(); }
  finally {
    inputWriteBatchDepth--;
    if (inputWriteBatchDepth === 0) {
      const completed = [...completedInputWrites];
      completedInputWrites.clear();
      for (const trust of completed) {
        try { persist(trust); } catch { /* durable intents are collapsed at the next boot */ }
      }
    }
  }
}

/** Record a write that does not go through the atomic-file helpers: `bytes` is exactly what `write` puts at `path`. */
export function recordAveHomeInputWriteSync<T>(path: string, bytes: string | Uint8Array, write: () => T): T {
  const directHome = process.platform === "win32" ? aveHome() : undefined;
  const ticket = guardWrite(path, bytes, directHome);
  if (ticket === undefined) return write();
  let result: T;
  try {
    // Staging published the intent. Check the original root again before the input bytes land.
    if (directHome !== undefined) assertAveHomeAuthorityEffect(directHome, path);
    result = write();
  }
  catch (error) { ticket.failed(); throw error; }
  ticket.committed();
  return result;
}

/** @authorityBoundary */
export function writeAveHomeInputFileSync(path: string, bytes: string | Uint8Array, options?: WriteFileOptions): void {
  recordAveHomeInputWriteSync(path, bytes, () => writeFileSync(path, bytes, options));
}

/** Drop the entry of an input Ave deleted, so old bytes restored later do not match a stale hash. */
export function forgetAveHomeInputSync(path: string): void {
  const gate = gateFor(path);
  if (gate === undefined || gate.kind === "inside" || gate.trust.unavailable !== undefined) return;
  if (gate.trust.manifest.entries[gate.key] === undefined) return;
  if (!isAveHomeConfigurationOwner()) throw new AveHomeConfigurationNotOwnerError();
  assertAveHomeAuthorityEffect(gate.trust.home, path);
  const entry = gate.trust.manifest.entries[gate.key];
  delete gate.trust.manifest.entries[gate.key];
  // A drop that cannot be recorded is undone in memory too, so the input stays admitted, as it still is on disk.
  try { persist(gate.trust); }
  catch (error) { gate.trust.manifest.entries[gate.key] = entry; throw error; }
}

/** One covered input that exists on disk. */
interface CoveredInput {
  /** The manifest key: `name` folded the way the manifest compares names on this platform. */
  readonly key: string;
  /** The path below the home as written (Ave's spelling of a covered file, or the on-disk name); what the review shows. */
  readonly name: string;
  readonly path: string;
  readonly kind: "file" | "entry";
  /**
   * Set for something that cannot be approved, only removed: a directory Ave enumerates for items that is itself a link or not a
   * directory (its items would otherwise never show), or a name that collides with another one when case is folded.
   */
  readonly blocked?: "link" | "unreadable";
}

/** The names in an enumerated directory; `linked` when the directory itself is a link or not a directory. */
function listDirectory(path: string): { names: string[]; linked: boolean } {
  try {
    const entry = lstatSync(path);
    if (!entry.isDirectory()) return { names: [], linked: true };
    return { names: readdirSync(path).sort(), linked: false };
  } catch (error) {
    if (isMissingPathError(error)) return { names: [], linked: false };
    throw error;
  }
}

function exists(path: string): boolean {
  try { lstatSync(path); return true; }
  catch (error) { if (isMissingPathError(error)) return false; throw error; }
}

/** Every covered input present in `home`, in a stable order. */
function listAveHomeCoveredInputs(home: string): CoveredInput[] {
  const root = resolve(home);
  const found: CoveredInput[] = [];
  const keys = new Set<string>();
  const add = (rel: string, kind: "file" | "entry") => {
    const path = join(root, ...rel.split("/"));
    // What cannot be looked at is there, as far as the review can tell.
    try { if (!exists(path)) return; } catch { /* Its row says that it cannot be read. */ }
    const key = foldKey(rel);
    if (keys.has(key)) {
      // A second name with the same folded key: neither can be approved, since an approval could not say which one it vouches for.
      for (let index = 0; index < found.length; index++) if (found[index]!.key === key) found[index] = { ...found[index]!, blocked: "unreadable" };
      found.push({ key, name: rel, path, kind, blocked: "unreadable" });
      return;
    }
    keys.add(key);
    found.push({ key, name: rel, path, kind });
  };
  const list = (rel: string): string[] => {
    let listing: ReturnType<typeof listDirectory>;
    try { listing = listDirectory(join(root, ...rel.split("/"))); }
    catch {
      found.push({ key: foldKey(rel), name: rel, path: join(root, ...rel.split("/")), kind: "file", blocked: "unreadable" });
      return [];
    }
    if (listing.linked) found.push({ key: foldKey(rel), name: rel, path: join(root, ...rel.split("/")), kind: "file", blocked: "link" });
    return listing.names.filter((name) => !name.startsWith("."));
  };
  for (const rel of COVERED_FILES) add(rel, "file");
  for (const name of list("permissions/project-rules")) add(`permissions/project-rules/${name}`, "file");
  for (const name of list("plugins/.cache")) add(`plugins/.cache/${name}/install-receipt.json`, "file");
  for (const name of list("marketplaces")) {
    add(`marketplaces/${name}/state.json`, "file");
    for (const snapshot of list(`marketplaces/${name}/snapshots`)) add(`marketplaces/${name}/snapshots/${snapshot}`, "file");
  }
  for (const directory of ENTRY_DIRECTORIES) for (const name of list(directory)) add(`${directory}/${name}`, "entry");
  return found;
}

/** The manifest a commit writes fresh: `fresh` for a home with nothing to vouch for, else every existing item is pending. */
/**
 * The manifest a commit writes fresh: `fresh` for a home with nothing to vouch for, else every existing item is pending. A
 * moved `config/` candidate beside the home (D3①) is recorded in the manifest itself, so no later boot offers "approve all".
 */
export function initialAveHomeTrustManifest(home: string, legacyRootConfiguration: boolean, movedConfiguration = false): string {
  const state: AveHomeTrustState = legacyRootConfiguration || listAveHomeCoveredInputs(home).some((input) => !isEmptyFile(input.path)) ? "bootstrapped:false" : "fresh";
  // A fresh home has no memory notes from before provenance, so the one-shot re-admission starts closed (owner decision 2026-12-21).
  return `${JSON.stringify({ version: 1, state, ...(movedConfiguration ? { oneByOne: true } : {}), ...(state === "fresh" ? { memoryNotesReadmitted: true } : {}), entries: {} } satisfies TrustManifest, null, 2)}\n`;
}

function parseManifest(bytes: Buffer): TrustManifest | undefined {
  let parsed: unknown;
  try { parsed = JSON.parse(bytes.toString("utf8")); }
  catch { return undefined; }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  const { version, state, entries, oneByOne } = parsed as Partial<TrustManifest>;
  if (version !== 1 || (state !== "fresh" && state !== "bootstrapped:false" && state !== "bootstrapped:true")) return undefined;
  if (oneByOne !== undefined && oneByOne !== true) return undefined;
  const { memoryNotesReadmitted } = parsed as Partial<TrustManifest>;
  if (memoryNotesReadmitted !== undefined && memoryNotesReadmitted !== true) return undefined;
  if (!entries || typeof entries !== "object" || Array.isArray(entries)) return undefined;
  const clean: Record<string, ManifestEntry> = {};
  for (const [key, value] of Object.entries(entries)) {
    if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
    const { current, pendingWrite } = value as ManifestEntry;
    if ((current !== undefined && !/^[0-9a-f]{64}$/.test(current)) || (pendingWrite !== undefined && !/^[0-9a-f]{64}$/.test(pendingWrite))) return undefined;
    if (current === undefined && pendingWrite === undefined) continue;
    clean[key] = { ...(current !== undefined ? { current } : {}), ...(pendingWrite !== undefined ? { pendingWrite } : {}) };
  }
  return {
    version: 1, state, ...(oneByOne ? { oneByOne } : {}),
    ...(memoryNotesReadmitted ? { memoryNotesReadmitted } : {}),
    entries: clean,
  };
}

/** The hash of an input as it is on disk now, or undefined when it is absent, a link or unreadable. */
function currentHash(input: Omit<CoveredInput, "name">, home: string): { hash: string; uids: number[]; bytes?: Buffer; files?: readonly string[] } | undefined {
  try {
    const pinned = assertNoLinkBelow(home, input.path);
    if (pinned === undefined) return undefined;
    if (input.kind === "entry" && pinned.isDirectory()) {
      const tree = readTree(input.path);
      return { hash: treeDigestOf(tree.files), uids: [...tree.uids], files: [...tree.files.keys()] };
    }
    const read = readRegularFile(input.path, pinned);
    return { hash: input.kind === "entry" ? entryFileDigestOf(read.bytes) : sha256Hex(read.bytes), uids: [read.uid], bytes: read.bytes };
  } catch {
    return undefined;
  }
}

const WINDOWS_TRUSTED_OWNERS = new Set(["S-1-5-18", "S-1-5-32-544"]);

/** The Windows owner/ACL overlay: owner or ACE evidence of another principal withdraws an item's trust for this run (R1). */
function* windowsEvidence(home: string, inputs: readonly CoveredInput[], requireCompleteInventory = false): Checks<{
  withdrawn: Map<string, AveHomeWithdrawnReason>; clean: boolean; readFailure?: Error;
}> {
  if (process.platform !== "win32" || inputs.length === 0) return { withdrawn: new Map(), clean: true };
  const paths: string[] = [];
  const keys: string[] = [];
  const duplicates = new Map<number, number>();
  const parents = new Map<string, { index: number; children: { index: number; distance: number }[] }>();
  for (const input of inputs) {
    const child = paths.length;
    paths.push(input.path);
    keys.push(input.key);
    // The directories between the home and the item too: an ACE granting another principal write on a parent lets it replace the item.
    const segments = homeSegments(home, input.path) ?? [];
    for (let depth = 1; depth < segments.length; depth++) {
      const path = join(resolve(home), ...segments.slice(0, depth));
      let parent = parents.get(path);
      if (!parent) {
        parent = { index: paths.length, children: [] };
        parents.set(path, parent);
      } else duplicates.set(paths.length, parent.index);
      parent.children.push({ index: child, distance: segments.length - depth });
      paths.push(path);
      keys.push(input.key);
    }
    if (input.kind === "entry") {
      try {
        const item = lstatSync(input.path);
        if (item.isDirectory()) {
          const directories: string[] | undefined = requireCompleteInventory ? [] : undefined;
          const { files } = readTree(input.path, directories);
          for (const path of directories ?? []) { paths.push(path); keys.push(input.key); }
          for (const rel of files.keys()) { paths.push(join(input.path, ...rel.split("/"))); keys.push(input.key); }
        } else if (requireCompleteInventory && !item.isFile()) {
          return { withdrawn: new Map(), clean: false };
        }
      } catch {
        // Hashing already marks the item untrusted. Recording a repair also requires a complete walk.
        if (requireCompleteInventory) return { withdrawn: new Map(), clean: false };
      }
    }
  }
  const requested = duplicates.size ? paths.filter((_, index) => !duplicates.has(index)) : paths;
  let facts: readonly WindowsDaclFacts[];
  try { facts = yield* check(() => readWindowsDacls(requested, { batch: requireCompleteInventory }), () => readWindowsBootDacls(requested)); }
  catch {
    return { withdrawn: new Map(), clean: false,
      readFailure: windowsPathKindHelperUnavailable(RESTART, "helper-unavailable") };
  }
  if (!duplicates.size) return classifyWindowsHomeEvidence(facts, keys);
  if (facts.length !== requested.length) return { withdrawn: new Map(), clean: false };
  const observed: WindowsDaclFacts[] = [];
  let cursor = 0;
  for (let index = 0; index < paths.length; index++) {
    const first = duplicates.get(index);
    const row = first === undefined ? facts[cursor++] : observed[first];
    if (!row) return { withdrawn: new Map(), clean: false };
    observed.push(row);
  }
  // Share a parent only within this inventory, and only if every retained walk saw the same object and ACL stamp.
  for (const { index, children } of parents.values()) {
    if (children.length < 2) continue;
    const parent = observed[index];
    if (parent?.exists && parent.directory && parent.dacl && parent.volumeSerial && parent.fileId && parent.changeTime && children.every(child => {
      const item = observed[child.index];
      const ancestor = item?.ancestors?.at(-child.distance);
      return item?.exists && ancestor?.exists && ancestor.directory && ancestor.volumeSerial === parent.volumeSerial
        && ancestor.fileId === parent.fileId && ancestor.changeTime === parent.changeTime
        && item.currentUserSid === parent.currentUserSid;
    })) continue;
    // Drift invalidates bulk approval. Preserve withdrawals seen in either pass, even if the second read fails.
    try {
      const retry = yield* check(() => readWindowsDacls(paths, { batch: requireCompleteInventory }), () => readWindowsBootDacls(paths));
      if (retry.length === keys.length) {
        return { ...classifyWindowsHomeEvidence(observed.concat(retry), keys.concat(keys)), clean: false };
      }
    } catch { /* the first pass can still withdraw trust */ }
    return { ...classifyWindowsHomeEvidence(observed, keys), clean: false };
  }
  return classifyWindowsHomeEvidence(observed, keys);
}

/**
 * Classify the owner and DACL facts read for each covered key (one row per path, `keys[i]` naming the item `facts[i]` belongs
 * to). Pure, so the Windows overlay is tested on every platform.
 */
export function classifyWindowsHomeEvidence(facts: readonly WindowsDaclFacts[], keys: readonly string[]): { withdrawn: Map<string, AveHomeWithdrawnReason>; clean: boolean } {
  const withdrawn = new Map<string, AveHomeWithdrawnReason>();
  let clean = facts.length === keys.length;
  facts.forEach((row, index) => {
    const key = keys[index]!;
    if (row.exists !== true || !row.dacl) { clean = false; return; }
    const user = row.currentUserSid;
    if (row.dacl.owner !== user && !WINDOWS_TRUSTED_OWNERS.has(row.dacl.owner ?? "")) {
      withdrawn.set(key, "foreign-owner");
      clean = false;
      return;
    }
    let rules;
    try { rules = windowsOwnerRules(row.dacl); }
    catch { if (withdrawn.get(key) !== "foreign-owner") withdrawn.set(key, "foreign-access"); clean = false; return; }
    const foreign = rules.filter((rule) => rule.accessControlType === 0 && rule.sid !== user && !WINDOWS_WORKSPACE_TRUSTED_WRITERS.has(rule.sid));
    if (foreign.length > 0) {
      // Any foreign allow withdraws trust, a read-only one too (another account reading the Ave folder). The reason only names
      // which: a write on any path of the key wins over a read, and another owner wins over both.
      const previous = withdrawn.get(key);
      const writes = foreign.some((rule) => isWindowsWorkspaceForeignWriter(rule, user));
      if (previous === undefined || (previous === "foreign-read" && writes)) withdrawn.set(key, writes ? "foreign-access" : "foreign-read");
      clean = false;
    }
  });
  return { withdrawn, clean };
}

/** The key of the review row for stale inherited access anywhere in the home; no covered input can be named ".". */
export const AVE_HOME_INHERITANCE_KEY = ".";

export interface AveHomeTrustVerdict {
  /** Any covered input is untrusted, or the manifest is unavailable: confinement is forced for this boot. */
  readonly pending: boolean;
  readonly state?: AveHomeTrustState;
  readonly unavailable?: AveHomeRefusalReason;
}

/**
 * Evaluate the manifest once per boot, right after the configuration commit and before any loader runs. The lock owner writes
 * the initial state when a committed home has none and collapses `pendingWrite` intents (R5). Registers the write guard.
 */
export function evaluateAveHomeTrustAtBootAsync(home: string, staleScan?: StaleHomeScan): Promise<AveHomeTrustVerdict> {
  return runChecksAsync(homeTrustChecks(home, staleScan));
}

/** Synchronous fixture driver for the same policy. Production boot awaits the inventory. */
export function evaluateAveHomeTrustAtBoot(home: string, staleScan?: StaleHomeScan): AveHomeTrustVerdict {
  return runChecksSync(homeTrustChecks(home, staleScan));
}

function* homeTrustChecks(home: string, staleScan?: StaleHomeScan): Checks<AveHomeTrustVerdict> {
  const root = resolve(home);
  reviewSnapshot = undefined;
  const refusal = isAveHomeConfigurationRefused(root) ? aveHomeRefusalReason(root) : undefined;
  if (refusal !== undefined) {
    active = { home: root, unavailable: refusal, manifest: { version: 1, state: "bootstrapped:false", entries: {} }, withdrawn: new Map(), accessRepaired: new Set(), evidenceClean: false, pendingAtBoot: true };
    setAtomicWriteGuard(guardWrite, guardWritePhase, guardWriteAsync);
    return { pending: true, unavailable: refusal };
  }
  const inputs = listAveHomeCoveredInputs(root);
  // Finish inventory before opening the manifest. Intent reconciliation through publication cannot yield.
  const evidence = yield* windowsEvidence(root, inputs);
  const bytes = yield* readAveHomeTrustManifestBytes(root);
  let manifest = bytes === undefined ? undefined : parseManifest(bytes);
  let changed = false;
  if (manifest === undefined) {
    // Absent or unreadable: never trusted, and every existing item is pending. Absent is the expected state of a home whose
    // config/ was committed before the manifest existed, so it keeps "approve all" (D1, still gated on clean evidence and every
    // row approvable). Bytes that are present but do not parse are damage: those items are reviewed one by one.
    const corrupt = bytes !== undefined;
    // Damaged bytes also close the one-shot memory note re-admission: the note entries they held are gone, and history must not
    // re-vouch for notes a damaged manifest can no longer speak for (owner decision 2026-12-21). A fresh home has no notes from before
    // provenance, so its window starts closed too; otherwise a manifest deleted together with every covered file would reopen it
    // without a pending review.
    manifest = inputs.length === 0 ? { version: 1, state: "fresh", memoryNotesReadmitted: true, entries: {} }
      : { version: 1, state: "bootstrapped:false", ...(corrupt ? { oneByOne: true as const, memoryNotesReadmitted: true as const } : {}), entries: {} };
    changed = true;
  }
  const byKey = new Map(inputs.map((input) => [input.key, input]));
  for (const [key, entry] of Object.entries(manifest.entries)) {
    if (entry.pendingWrite === undefined) continue;
    // Memory notes are not review inputs, so a note's write intent is checked against the note itself.
    const input = byKey.get(key) ?? memoryNoteInput(root, key);
    const hash = input === undefined ? undefined : currentHash(input, root)?.hash;
    // A file matching its intent collapses into `current`; anything else drops the intent, so a stale one never vouches later.
    manifest.entries[key] = hash === entry.pendingWrite ? { current: entry.pendingWrite } : { ...(entry.current !== undefined ? { current: entry.current } : {}) };
    if (manifest.entries[key]!.current === undefined) delete manifest.entries[key];
    changed = true;
  }
  const staleInheritance = staleScan?.stale;
  active = { home: root, manifest, withdrawn: evidence.withdrawn, accessRepaired: new Set(),
    evidenceClean: evidence.clean && staleInheritance === undefined && staleScan?.stop !== "error",
    ...(staleInheritance !== undefined ? { staleInheritance } : {}),
    ...(staleScan?.stop === "error" ? { inheritanceUnchecked: true as const } : {}),
    ...(staleScan?.stop === "budget" ? { inheritanceScanOpen: true as const } : {}), pendingAtBoot: false };
  const rows = reviewRows(active);
  if (changed && isAveHomeConfigurationOwner()) persist(active);
  const pending = rows.length > 0;
  active = { ...active, pendingAtBoot: pending };
  setAtomicWriteGuard(guardWrite, guardWritePhase, guardWriteAsync);
  return { pending, state: manifest.state };
}

function memoryNoteInput(home: string, key: string): Omit<CoveredInput, "name"> | undefined {
  const segments = key.split("/");
  return isMemoryNoteKey(segments) ? { key, path: join(home, ...segments), kind: "file" } : undefined;
}

/**
 * The provenance of one memory note's bytes (owner decision 2026-12-21). `verified`: they match the entry Ave recorded when it last
 * wrote the note. `held-out`: no entry, a different digest, a refused home, or owner/ACL evidence withdrawing it. `ungated`: the path
 * is not a note of the trusted home (another store, or no manifest active, as in a single store under test), so the caller reads as before.
 * Callers hash exactly the bytes they parse; the check opens nothing.
 */
export function aveHomeMemoryNoteProvenance(path: string, content: string | Uint8Array): "verified" | "held-out" | "ungated" {
  const gate = gateFor(path);
  if (gate === undefined) return isInRefusedAveHome(path) ? "held-out" : "ungated";
  if (gate.kind !== "note") return "ungated";
  return verdict(gate.trust, gate.key, sha256Hex(content), []).trusted ? "verified" : "held-out";
}

/** Whether the one-shot re-admission of notes from before provenance existed is still due. Never true without an active, usable manifest. */
export function isAveHomeMemoryNoteReadmissionDue(): boolean {
  // Never while the home review is pending: a manifest that was deleted or replaced reopens the window, and history must not vouch
  // for notes before the user has settled that review (owner decision 2026-12-21).
  return active !== undefined && active.unavailable === undefined && !active.pendingAtBoot && active.manifest.memoryNotesReadmitted !== true;
}

/**
 * Finish the one-shot re-admission: record each vouched note's current digest and close the window for good, in one manifest write.
 * A note whose bytes changed since the caller read them is not recorded. Only the host-instance lock owner may do this.
 */
export async function completeAveHomeMemoryNoteReadmission(vouched: ReadonlyArray<{ path: string; content: string }>): Promise<number> {
  const trust = active;
  if (!trust || trust.unavailable) throw new Error("Memory note re-admission needs a usable home content trust manifest");
  return withAveHomeTrustPublication(trust.home, publish => {
    if (active !== trust) throw new AveHomeConfigurationNotOwnerError();
    return runAveHomeAuthorityEffect(trust.home, trust.home,
      () => recordReadmittedNotes(trust, vouched, publish), "re-admit memory notes");
  });
}

function recordReadmittedNotes(trust: ActiveTrust, vouched: ReadonlyArray<{ path: string; content: string }>, publish: (content: string) => void): number {
  if (!isAveHomeConfigurationOwner()) throw new AveHomeConfigurationNotOwnerError();
  if (trust.manifest.memoryNotesReadmitted === true) return 0;
  if (trust.pendingAtBoot) throw new Error("Memory note re-admission waits until the Ave home review is settled");
  const before = structuredClone(trust.manifest);
  let recorded = 0;
  for (const note of vouched) {
    const gate = gateFor(note.path);
    if (gate?.kind !== "note" || trust.manifest.entries[gate.key] !== undefined) continue;
    const disk = currentHash({ key: gate.key, path: note.path, kind: "file" }, trust.home);
    const hash = sha256Hex(note.content);
    if (disk?.hash !== hash || posixForeign(disk.uids)) continue;
    trust.manifest.entries[gate.key] = { current: hash };
    recorded += 1;
  }
  trust.manifest.memoryNotesReadmitted = true;
  try { persist(trust, publish); }
  catch (error) { trust.manifest = before; throw error; }
  return recorded;
}

/** Whether this boot found any untrusted input; read by sandbox-init to force confinement. Never consults settings. */
export function isAveHomeTrustPendingAtBoot(): boolean {
  return active?.pendingAtBoot === true;
}

export interface AveHomeTrustRow {
  readonly key: string;
  readonly path: string;
  readonly kind: "file" | "entry";
  /** The hash Approve records; absent when the item cannot be hashed (a link, or unreadable). */
  readonly hash?: string;
  readonly reason: AveHomeTrustReason;
  /** Withdrawn by owner/ACL evidence or unhashable: Remove is offered, or for an ACL-only reason a permission repair. */
  readonly approvable: boolean;
  /** Ave cannot read what the item holds, so approving it would bring nothing back: Remove only, also when it was approved before. */
  readonly damaged?: true;
  /** The review repaired this item's permissions this run; the next boot reads its evidence again. */
  readonly accessRepaired?: true;
  /** The row covers stale inherited access anywhere in the home, not one item: Repair only, never Approve or Remove. */
  readonly scope?: "home";
  /** What the item would run or allow, from the same bytes as `hash`, with arguments, environment, headers and URL credentials left out. */
  readonly summary?: string;
}

const SUMMARY_LIMIT = 12;

function listed(names: readonly string[]): string | undefined {
  if (names.length === 0) return undefined;
  const shown = names.slice(0, SUMMARY_LIMIT).join(", ");
  return names.length > SUMMARY_LIMIT ? `${shown}, +${names.length - SUMMARY_LIMIT}` : shown;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

/** The program name only: a path is cut to its last segment, so no home path or argument reaches the card. */
function programName(command: unknown): string {
  if (typeof command !== "string" || command.trim() === "") return "?";
  const first = command.trim().split(/\s+/)[0]!;
  return first.split(/[\\/]/).pop() || "?";
}

/** A URL reduced to its scheme and host: user info, path, query and fragment can carry credentials. */
function urlHost(url: unknown): string {
  if (typeof url !== "string") return "?";
  try { const parsed = new URL(url); return `${parsed.protocol}//${parsed.host}`; }
  catch { return "?"; }
}

/**
 * The masked summary of one pending item, for the review card. Unparseable content gets no summary; the path and hash still show.
 * Exported for the masking test.
 */
export function summarizeAveHomeInput(key: string, current: { bytes?: Buffer; files?: readonly string[] }): string | undefined {
  if (current.files !== undefined) return listed(current.files);
  if (current.bytes === undefined) return undefined;
  const text = current.bytes.toString("utf8");
  // The file name is a hash. Ave writes the project first, so a cut-off file mostly still names it.
  if (key.startsWith("permissions/project-rules/")) {
    const project = /"projectRoot":\s*("(?:[^"\\]|\\.)*")/u.exec(text)?.[1];
    try { return project === undefined ? undefined : String(JSON.parse(project)); } catch { return undefined; }
  }
  let parsed: unknown;
  try { parsed = JSON.parse(text); }
  catch { return undefined; }
  const doc = record(parsed);
  if (doc === undefined) return undefined;
  if (key === "mcp/servers.json" || key === "mcp/servers.json.bak") {
    const servers = Array.isArray(doc.servers) ? doc.servers : [];
    return listed(servers.map((value) => {
      const server = record(value);
      return `${String(server?.name ?? "?")}: ${server?.url !== undefined ? urlHost(server.url) : programName(server?.command)}`;
    }));
  }
  if (key === "plugins/registry.json") {
    const plugins = Array.isArray(doc.plugins) ? doc.plugins : [];
    return listed(plugins.map((entry) => String(record(entry)?.id ?? "?")));
  }
  if (key.startsWith("plugins/.cache/") && key.endsWith("/install-receipt.json")) {
    return `${String(doc.pluginId ?? "?")}@${String(doc.version ?? "?")}`;
  }
  if (key === "permissions.json") {
    const allow = (Array.isArray(doc.rules) ? doc.rules : []).filter((rule) => record(rule)?.action === "allow").map((rule) => String(record(rule)!.pattern));
    return `mode ${String(doc.mode ?? "?")}; allow ${listed(allow) ?? "none"}`;
  }
  return undefined;
}

/** An ACL-only reason: the item's owner is fine and another account's access is what withdraws it, so its permissions can be repaired. */
function isAccessReason(reason: AveHomeTrustReason): reason is "foreign-access" | "foreign-read" {
  return reason === "foreign-access" || reason === "foreign-read";
}

function reviewRows(trust: ActiveTrust, isDamaged?: AveHomeDamageCheck): AveHomeTrustRow[] {
  const rows: AveHomeTrustRow[] = [];
  // Rules that were vouched for, or may hold deny rules, and cannot be read: Ave refuses calls until the user sets them aside.
  const held = (key: string, reason: AveHomeTrustReason) => isRulesKey(key) && (reason === "unreadable" || isRecorded(trust, key)) ? { damaged: true as const } : {};
  for (const input of listAveHomeCoveredInputs(trust.home)) {
    if (input.blocked !== undefined) {
      rows.push({ key: input.name, path: input.path, kind: input.kind, reason: input.blocked, approvable: false, ...held(input.key, input.blocked) });
      continue;
    }
    const current = currentHash(input, trust.home);
    if (current?.bytes !== undefined && input.kind === "file" && isPlaceholder(trust, input.key, current.bytes)) continue;
    if (current === undefined) {
      let reason: AveHomeTrustReason = "unreadable";
      try { assertNoLinkBelow(trust.home, input.path); } catch (error) { if (error instanceof LinkedInputError) reason = "link"; }
      rows.push({ key: input.name, path: input.path, kind: input.kind, reason, approvable: false, ...held(input.key, reason) });
      continue;
    }
    const decision = verdict(trust, input.key, current.hash, current.uids);
    const damaged = current.bytes !== undefined && isDamaged?.(input.key, current.bytes) === true;
    if (decision.trusted) {
      if (damaged) rows.push({ key: input.name, path: input.path, kind: input.kind, hash: current.hash, reason: "unreadable", approvable: false, damaged });
      continue;
    }
    const withdrawn = decision.reason === "foreign-owner" || isAccessReason(decision.reason);
    const blocked = decision.reason === "home-refused" || decision.reason === "home-recovery";
    const summary = summarizeAveHomeInput(input.key, current);
    rows.push({
      key: input.name, path: input.path, kind: input.kind, hash: current.hash, reason: decision.reason, approvable: !withdrawn && !blocked && !damaged,
      ...(damaged && !withdrawn && !blocked ? { damaged } : {}),
      ...(summary !== undefined ? { summary } : {}),
      ...(isAccessReason(decision.reason) && trust.accessRepaired.has(input.key) ? { accessRepaired: true as const } : {}),
    });
  }
  const stale = trust.staleInheritance;
  if (stale !== undefined || trust.inheritanceUnchecked) {
    rows.push({
      key: AVE_HOME_INHERITANCE_KEY, path: trust.home, kind: "entry", reason: stale?.reason ?? "inheritance-unchecked", approvable: false, scope: "home",
      ...(stale !== undefined ? { summary: stale.paths.join(", ") + (stale.count > stale.paths.length ? `, +${stale.count - stale.paths.length}` : "") } : {}),
      ...(trust.accessRepaired.has(AVE_HOME_INHERITANCE_KEY) ? { accessRepaired: true as const } : {}),
    });
  }
  return rows;
}

/**
 * Read the owner/ACL evidence again for what is on disk now, so an item that appeared or changed after boot is judged on its
 * own evidence before the card offers it. Evidence only withdraws (R1): nothing read here makes an item trusted.
 */
function refreshEvidence(trust: ActiveTrust): void {
  const evidence = runChecksSync(windowsEvidence(trust.home, listAveHomeCoveredInputs(trust.home)));
  for (const [key, reason] of evidence.withdrawn) if (!trust.withdrawn.has(key)) trust.withdrawn.set(key, reason);
  if (!evidence.clean) trust.evidenceClean = false;
}

export interface AveHomeTrustReview {
  readonly snapshotId: string;
  readonly state?: AveHomeTrustState;
  /** The manifest cannot be used this boot: nothing can be approved until the folder is fixed. */
  readonly unavailable?: AveHomeRefusalReason;
  /** With `unavailable: "recovery"`: the configuration folder to move aside, so the card can name it. */
  readonly configurationFolder?: string;
  readonly rows: readonly AveHomeTrustRow[];
  /** "Approve all" (D1①): only for an explicit `bootstrapped:false` manifest with clean evidence, on a home not refused now. */
  readonly approveAllOffered: boolean;
  /** The verdict this boot ran under: approved items load after a restart. */
  readonly pendingAtBoot: boolean;
}

/** What the review IPC serves: the review plus whether extensions actually run confined this boot (a backend may be missing). */
export interface AveHomeTrustReviewView extends AveHomeTrustReview {
  readonly extensionsConfined: boolean;
}

/** Whether the store that owns the item cannot read these bytes. The boot verdict never asks: damage is not a question of trust. */
type AveHomeDamageCheck = (key: string, bytes: Buffer) => boolean;

/** The review the card renders. Approve and Remove act only on the rows of this exact snapshot, with the hashes it showed. */
export function getAveHomeTrustReview(isDamaged?: AveHomeDamageCheck): AveHomeTrustReview | undefined {
  const trust = active;
  if (trust === undefined) return undefined;
  if (trust.unavailable === undefined) refreshEvidence(trust);
  const rows = trust.unavailable === undefined ? reviewRows(trust, isDamaged) : [];
  const snapshotId = randomUUID();
  reviewSnapshot = { id: snapshotId, rows };
  const approveAllOffered = trust.unavailable === undefined && approveAllAllowed(trust, rows) && rows.length > 0;
  return {
    snapshotId,
    ...(trust.unavailable === undefined ? { state: trust.manifest.state } : { unavailable: trust.unavailable }),
    ...(trust.unavailable === "recovery" ? { configurationFolder: join(trust.home, "config") } : {}),
    rows,
    approveAllOffered,
    pendingAtBoot: trust.pendingAtBoot,
  };
}

/** Thrown for a review action the host cannot honour; the message is safe to show. */
export class AveHomeTrustReviewError extends Error {
  constructor(readonly code: "unavailable" | "stale" | "not-approvable" | "not-offered" | "not-repairable" | "repair-incomplete" | "repair-denied", message: string) {
    super(message);
    this.name = "AveHomeTrustReviewError";
  }
}

/** D1①: one click only for an explicit `bootstrapped:false` manifest a clean commit wrote, with clean evidence and every row approvable. */
function approveAllAllowed(trust: ActiveTrust, rows: readonly AveHomeTrustRow[]): boolean {
  return trust.manifest.state === "bootstrapped:false" && trust.manifest.oneByOne !== true && trust.evidenceClean && trust.inheritanceScanOpen !== true &&
    rows.every((row) => row.approvable);
}

/**
 * After a boot whose stale-inheritance scan stopped at its time limit: scan the whole home without a deadline and feed the review.
 * Stale access adds the whole-folder row and an unreadable entry adds the unchecked row; this boot's confinement verdict stands.
 */
export async function finishAveHomeInheritanceScan(scan: (home: string) => Promise<StaleHomeScan> = scanWindowsHomeInheritance): Promise<void> {
  const trust = active;
  if (trust === undefined || trust.inheritanceScanOpen !== true) return;
  let result: StaleHomeScan;
  let helperFailure: unknown;
  try { result = await scan(trust.home); }
  catch (error) {
    if (isWindowsPathKindHelperUnavailable(error)) helperFailure = error;
    result = { stop: "error" };
  }
  // A later evaluation (another boot in this process) owns the review now; this scan's finding is not about it.
  if (active !== trust) return;
  delete trust.inheritanceScanOpen;
  if (result.stale !== undefined) trust.staleInheritance = result.stale;
  if (result.stop !== undefined) trust.inheritanceUnchecked = true;
  if (result.stale !== undefined || result.stop !== undefined) trust.evidenceClean = false;
  reviewSnapshot = undefined;
  try { reviewChangeListener?.(); }
  catch { /* the hint is best effort; the review is re-read when it is next opened */ }
  if (helperFailure !== undefined) throw helperFailure;
}

let reviewChangeListener: (() => void) | undefined;

/** The host's hint that the content review changed without a review action (a scan that finished after boot); listeners re-read it. */
export function setAveHomeTrustReviewChangeListener(listener?: () => void): void {
  reviewChangeListener = listener;
}

function reviewTarget(snapshotId: string): { trust: ActiveTrust; rows: readonly AveHomeTrustRow[] } {
  const trust = active;
  if (trust === undefined || trust.unavailable !== undefined || isAveHomeConfigurationRefused(trust.home)) {
    throw new AveHomeTrustReviewError("unavailable", trust?.unavailable === "recovery"
      ? "Ave's configuration folder is incomplete. Move it aside and restart Ave first."
      : "Fix the Ave folder permissions first, then restart Ave.");
  }
  if (reviewSnapshot === undefined || reviewSnapshot.id !== snapshotId) throw new AveHomeTrustReviewError("stale", "The review changed. Reopen it and try again.");
  return { trust, rows: reviewSnapshot.rows };
}

/**
 * A row names the item as written; the caller's key may differ in case where the platform folds names (win32), so it matches by
 * the manifest's folded key. An exact match wins, so two names that fold together (both shown blocked) stay distinct; a key
 * that only folds to several of them names none, and reads as stale.
 */
function reviewRow(rows: readonly AveHomeTrustRow[], key: string): AveHomeTrustRow | undefined {
  const exact = rows.find((candidate) => candidate.key === key);
  if (exact !== undefined) return exact;
  const folded = rows.filter((candidate) => foldKey(candidate.key) === foldKey(key));
  return folded.length === 1 ? folded[0] : undefined;
}

/**
 * Approve rows of the served snapshot, recording the hashes it rendered. An approved managed document can publish a
 * replacement derived from that hash under the caller's authority lock. Without keys
 * this is "approve all", offered only under the D1① rule. The caller has already checked the host sender and a user gesture.
 */
export function approveAveHomeTrustItems(snapshotId: string, keys?: readonly string[]): number;
export function approveAveHomeTrustItems(
  snapshotId: string,
  keys: readonly string[] | undefined,
  refresh: (path: string, hash: string) => boolean,
): Promise<number>;
export function approveAveHomeTrustItems(
  snapshotId: string,
  keys?: readonly string[],
  refresh?: (path: string, hash: string) => boolean,
): number | Promise<number> {
  return refresh === undefined ? approveReviewRows(snapshotId, keys) : approveWithAgentsRefresh(snapshotId, keys, refresh);
}

function approveReviewRows(
  snapshotId: string,
  keys: readonly string[] | undefined,
  refreshAgentsMd?: (path: string, hash: string) => boolean,
): number {
  const { trust, rows } = reviewTarget(snapshotId);
  if (!isAveHomeConfigurationOwner()) throw new AveHomeConfigurationNotOwnerError();
  let selected: readonly AveHomeTrustRow[];
  if (keys === undefined) {
    if (!approveAllAllowed(trust, rows)) throw new AveHomeTrustReviewError("not-offered", "Approve the items one by one.");
    selected = rows;
  } else {
    selected = keys.map((key) => {
      const row = reviewRow(rows, key);
      if (row === undefined) throw new AveHomeTrustReviewError("stale", "The review changed. Reopen it and try again.");
      return row;
    });
  }
  for (const row of selected) {
    if (!row.approvable || row.hash === undefined) {
      throw new AveHomeTrustReviewError("not-approvable", isAccessReason(row.reason) || row.scope === "home"
        ? `${row.path} cannot be approved while another account has access; repair its permissions first.`
        : `${row.path} cannot be approved; remove it instead.`);
    }
  }
  assertAveHomeRootWritable(trust.home, trust.home, "approve trusted files");
  const agentsKey = foldKey(AGENTS_DOC_NAME);
  const agents = selected.find((row) => foldKey(row.key) === agentsKey);
  const hash = agents?.hash;
  let refreshed = false;
  if (agents && hash !== undefined && refreshAgentsMd) {
    const assertCurrent = () => {
      const current = readAveHomeInputSync(agents.path, { requireRegularFile: true });
      if (!isPendingAgentsMdEdit(current) || sha256Hex(current.bytes) !== hash) {
        throw new AveHomeTrustReviewError("stale", "The review changed. Reopen it and try again.");
      }
    };
    assertCurrent();
    approvedAgentsMdWrite = { trust, path: agents.path, hash };
    try { refreshed = refreshAgentsMd(agents.path, hash); }
    finally { approvedAgentsMdWrite = undefined; }
    if (!refreshed) assertCurrent();
  }
  const before = structuredClone(trust.manifest);
  for (const row of selected) {
    const key = foldKey(row.key);
    if (!refreshed || key !== agentsKey) trust.manifest.entries[key] = { current: row.hash! };
  }
  if (keys === undefined) trust.manifest.state = "bootstrapped:true";
  try {
    if (!refreshed || keys === undefined || selected.some((row) => foldKey(row.key) !== agentsKey)) persist(trust);
  }
  catch (error) { trust.manifest = before; throw error; }
  reviewSnapshot = undefined;
  return selected.length;
}

async function approveWithAgentsRefresh(
  snapshotId: string,
  keys: readonly string[] | undefined,
  refresh: (path: string, hash: string) => boolean,
): Promise<number> {
  const { rows } = reviewTarget(snapshotId);
  if (!isAveHomeConfigurationOwner()) throw new AveHomeConfigurationNotOwnerError();
  const agents = rows.find((row) => foldKey(row.key) === foldKey(AGENTS_DOC_NAME));
  if (!agents?.approvable || (keys && !keys.some((key) => reviewRow(rows, key) === agents))) {
    return retryOnFileLock(async () => approveReviewRows(snapshotId, keys));
  }
  return withAveHomeAuthorityLock(agents.path, () => retryOnFileLock(async () => approveReviewRows(snapshotId, keys, refresh)), { createTarget: false });
}

/** Where a damaged item goes when the user removes it. The leading dot keeps the copy out of the covered folders. */
function damagedCopyPath(row: AveHomeTrustRow): string {
  return join(dirname(row.path), `.${basename(row.path)}.damaged-${row.hash?.slice(0, 12) ?? new Date().toISOString().replace(/[:.]/g, "-")}.bak`);
}

/** Delete one item of the served snapshot after the user confirmed (D4①), or set a damaged one aside, through no-follow removal: a link is removed, never followed. */
export function removeAveHomeTrustItem(snapshotId: string, key: string): Promise<void> {
  const { trust, rows } = reviewTarget(snapshotId);
  if (!isAveHomeConfigurationOwner()) throw new AveHomeConfigurationNotOwnerError();
  const row = reviewRow(rows, key);
  if (row === undefined) throw new AveHomeTrustReviewError("stale", "The review changed. Reopen it and try again.");
  if (row.scope === "home") throw new AveHomeTrustReviewError("not-approvable", "The Ave folder itself is never removed; repair its permissions.");
  assertAveHomeRootWritable(trust.home, row.path);
  // A rename moves the name itself, so a link put here meanwhile is moved, never followed.
  if (row.damaged || isRulesKey(foldKey(row.key))) bindAveHomeFilesSync(row.path).rename(row.path, damagedCopyPath(row));
  else removeNoFollow(row.path, trust.home);
  reviewSnapshot = undefined;
  const manifestKey = foldKey(row.key);
  if (trust.manifest.entries[manifestKey] === undefined) return Promise.resolve();
  delete trust.manifest.entries[manifestKey];
  // Never replay the deletion. A concurrent replacement may already have its own new entry.
  return retryOnFileLock(async () => {
    if (active !== trust) throw new AveHomeTrustReviewError("stale", "The review changed. Reopen it and try again.");
    persist(trust);
  });
}

/**
 * Repair the permissions of one ACL-only row of the served snapshot (a user action, never automatic): explicit foreign allows and
 * stale inherited allows leave each directory between the home and the item, the item and its tree. The item stays withdrawn
 * for this run (R1: evidence read now never restores trust); the next boot reads its evidence again.
 */
export async function repairAveHomeTrustItemAccess(snapshotId: string, key: string): Promise<void> {
  const { trust, rows } = reviewTarget(snapshotId);
  if (!isAveHomeConfigurationOwner()) throw new AveHomeConfigurationNotOwnerError();
  const row = reviewRow(rows, key);
  if (row === undefined) throw new AveHomeTrustReviewError("stale", "The review changed. Reopen it and try again.");
  if (row.scope === "home") {
    await repairHomeInheritance(trust);
    return;
  }
  if (!isAccessReason(row.reason)) throw new AveHomeTrustReviewError("not-repairable", `${row.path} has no permission problem to repair.`);
  const segments = homeSegments(trust.home, row.path);
  if (segments === undefined || segments.length === 0) throw new AveHomeTrustReviewError("stale", "The review changed. Reopen it and try again.");
  assertAveHomeRootWritable(trust.home, row.path, "repair permissions");
  const incomplete = () => new AveHomeTrustReviewError("repair-incomplete", `Some permissions of ${row.path} could not be repaired. Close what uses it and try again.`);
  let result: ReturnType<typeof repairWindowsItemAccess>;
  try { result = repairWindowsItemAccess(trust.home, segments); }
  catch (error) {
    if (isWindowsPathKindHelperUnavailable(error)) throw error;
    throw incomplete();
  }
  const input = listAveHomeCoveredInputs(trust.home).find((candidate) => candidate.name === row.key);
  const after = input === undefined ? undefined : runChecksSync(windowsEvidence(trust.home, [input], true));
  if (after?.readFailure) throw after.readFailure;
  if (result.left > 0 || result.unfinished || !after?.clean) throw incomplete();
  trust.accessRepaired.add(foldKey(row.key));
  reviewSnapshot = undefined;
}

/** The whole-home row: re-inherit every unprotected entry from the root, then scan again; the row clears at the next boot (R1). */
async function repairHomeInheritance(trust: ActiveTrust): Promise<void> {
  assertAveHomeRootWritable(trust.home, trust.home, "repair permissions");
  let result: WindowsHomeInheritanceRepair;
  try { result = await repairWindowsHomeInheritance(trust.home); }
  catch (error) {
    if (isWindowsPathKindHelperUnavailable(error)) throw error;
    throw new AveHomeTrustReviewError("repair-incomplete", `The permissions in ${trust.home} could not be repaired. Try again.`);
  }
  reviewSnapshot = undefined;
  const named = (paths: readonly string[]) => paths.map((path) => join(trust.home, path)).join(", ");
  if (result.denied.length > 0) {
    throw new AveHomeTrustReviewError("repair-denied", `Ave may not change the permissions of ${named(result.denied)}: another account owns them or keeps you from changing their permissions. Fix their owner or permissions, then repair again.`);
  }
  if (result.unfinished || result.after.stop === "budget") {
    const where = result.stoppedAt === undefined ? trust.home : join(trust.home, result.stoppedAt);
    throw new AveHomeTrustReviewError("repair-incomplete", `Repairing the permissions in ${trust.home} reached its time limit at ${where}. Repair again: it starts over and changes only what is still wrong.`);
  }
  if (result.left > 0) {
    throw new AveHomeTrustReviewError("repair-incomplete", `Some permissions in ${result.failed.length > 0 ? named(result.failed) : trust.home} could not be repaired. Close what uses them and try again.`);
  }
  if (result.after.stop === "error") throw new AveHomeTrustReviewError("repair-incomplete", `Ave could not check every entry in ${trust.home} after the repair. Try again.`);
  if (result.after.stale !== undefined) {
    throw new AveHomeTrustReviewError("repair-incomplete", `Another account still has access to ${named(result.after.stale.paths)} after the repair. Try again.`);
  }
  trust.accessRepaired.add(AVE_HOME_INHERITANCE_KEY);
}

/**
 * Remove `path` without following any link: a link or junction is deleted as an entry and its target is never touched.
 * Windows walks from `anchor` through handles opened without following reparse points (the home boundary's Delete). POSIX pins
 * each directory with an O_NOFOLLOW handle: on Linux its entries are reached through that handle (`/proc/self/fd`); elsewhere
 * the directory's identity is checked against the pinned handle before each step, so a directory swapped for a link mid-walk
 * stops the removal instead of reaching outside. The home is owner-only, so such a swap needs the user's own account.
 */
export function removeNoFollow(path: string, anchor: string = dirname(resolve(path))): void {
  if (process.platform === "win32") {
    const rel = relative(resolve(anchor), resolve(path));
    if (rel === "" || rel.startsWith("..") || resolve(rel) === rel) throw new Error(`${path} is not below ${anchor}`);
    removeWindowsItemNoFollow(resolve(anchor), rel.split(sep));
    return;
  }
  removePosixNoFollow(path);
}

const PROC_FD = "/proc/self/fd";
const procFdUsable = (() => {
  let usable: boolean | undefined;
  return () => {
    if (usable === undefined) {
      try { usable = process.platform === "linux" && lstatSync(PROC_FD).isDirectory(); } catch { usable = false; }
    }
    return usable;
  };
})();

function assertSameDirectory(path: string, pinned: Stats): void {
  const now = lstatSync(path);
  if (!now.isDirectory() || now.ino !== pinned.ino || now.dev !== pinned.dev) throw new Error(`${path} changed while it was being removed`);
}

function removePosixNoFollow(path: string): void {
  let entry: Stats;
  try { entry = lstatSync(path); }
  catch (error) { if (isMissingPathError(error)) return; throw error; }
  // A link, file or special file is removed as an entry; unlink never follows the last component.
  if (!entry.isDirectory()) { unlinkSync(path); return; }
  const descriptor = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const pinned = fstatSync(descriptor);
    if (!pinned.isDirectory() || pinned.ino !== entry.ino || pinned.dev !== entry.dev) throw new Error(`${path} changed while it was opened`);
    const byHandle = procFdUsable();
    const base = byHandle ? join(PROC_FD, String(descriptor)) : path;
    for (const name of readdirSync(base)) {
      if (!byHandle) assertSameDirectory(path, pinned);
      removePosixNoFollow(join(base, name));
    }
    if (!byHandle) assertSameDirectory(path, pinned);
  } finally { closeSync(descriptor); }
  rmdirSync(path);
}

/** Test teardown only. */
export function _resetAveHomeTrustForTest(): void {
  active = undefined;
  inputWriteBatchDepth = 0;
  completedInputWrites.clear();
  inFlight.clear();
  overlapping.clear();
  reviewSnapshot = undefined;
  reusedInputs.clear();
  setAtomicWriteGuard(undefined);
}
