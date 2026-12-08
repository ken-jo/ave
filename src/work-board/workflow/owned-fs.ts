import { createHash } from "node:crypto";
import { type BigIntStats, chmodSync, closeSync, constants, fstatSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readSync, realpathSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { type FileHandle, open } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { setImmediate as yieldToHost } from "node:timers/promises";
import { replaceStagedFile } from "../../lib/atomic-file.js";
import { renameDirectorySyncOnce } from "../../lib/transient-fs-lock-retry.js";
import { pinWindowsPaths, type WindowsPathFacts } from "../../shared/windows-path-facts.js";

/**
 * Every host change under a run folder goes through here. A folder is held by its device and file id, made one component at a time, and
 * each level from the chain's root down is compared with its held id right before every system call that changes something.
 *
 * Each check and the operation it guards are separate system calls on a path. Another process of the same user can swap a level between
 * them, and nothing here prevents that: it is the accepted same-user final-operation window (owner decision 2026-11-21), since whoever
 * wins it already acts as that user. A write git makes is checked right before and after the git call and lies in the same window
 * while git runs; that includes git's own rollback of a failed `worktree add`, which removes by path the folder it was given.
 */

/** `<dev>:<ino>` of what a path names, a link never followed. */
export type NodeId = string;
/**
 * A folder as a record names it: its `NodeId`, and for a folder held by an anchor, `+<name>:<ino>` of that file. A file system can hand
 * a removed folder's id to the next one made, at once; what then holds that id is not the folder unless the anchor in it is the same
 * file. Each anchor has a second name, its pin, outside every folder a stage can write: while the pin is there the anchor's id is never
 * handed out again, so a copy of the anchor (a new file) or a folder made anew (none) never carries it.
 */
export type FolderId = string;
/** Where an anchor's pin is: a name in a folder the host alone writes, on the anchor's volume. */
export interface Pin { readonly dir: OwnedDir; readonly name: string }
type RemovalPin = Pin & { preserve?: string; emptyOnly?: boolean };
const ANCHORED = /^(\d+:[1-9]\d*)\+([._a-z-]+):([1-9]\d*)$/u;
/** A folder id; with `anchor`, one held by that anchor. */
export const isFolderId = (value: unknown, anchor?: string): value is FolderId => typeof value === "string"
  && (anchor === undefined ? /^\d+:[1-9]\d*$/u.test(value) || ANCHORED.test(value) : ANCHORED.exec(value)?.[2] === anchor);
type OwnedFsReason = "moved" | "not-plain" | "exists" | "changed" | "no-id" | "no-link";
export class OwnedFsError extends Error {
  constructor(readonly reason: OwnedFsReason, message: string) { super(message); this.name = "OwnedFsError"; }
}

/** Final removal takes place in the host-owned pin directory, away from the original name. */
function retiredName(pin: Pin): string {
  return `${pin.name}.retired`;
}

/** The host publishes this slot only after verifying the original and removing its contents. */
function retiredFolder(expect: FolderId, pin: Pin): OwnedDir | undefined {
  const name = retiredName(pin);
  if (pin.dir.entryId(name) === undefined) return undefined;
  const parts = ANCHORED.exec(expect);
  if (parts === null) throw new OwnedFsError("changed", "the retired folder has no recorded anchor");
  const [, id, marker, inode] = parts;
  const folder = pin.dir.child(name, id);
  if (folder === undefined || pin.dir.entryId(pin.name) !== id.slice(0, id.indexOf(":") + 1) + inode) {
    throw new OwnedFsError("changed", "the retirement pin changed");
  }
  if (process.platform === "win32") {
    const path = realpathSync.native(pin.dir.path);
    const stat = stats(folder.path);
    if (!realDir(stat) || windowsReparsePoint(pinWindowsPaths([join(path, name)])[0], stat)) {
      throw new OwnedFsError("not-plain", "the retired folder is not a plain directory");
    }
  }
  if (folder.entryId(marker) !== undefined && folder.mark(marker, pin) !== expect) {
    throw new OwnedFsError("changed", "the retired folder's anchor changed");
  }
  return folder;
}

export function hasRetiredFolder(expect: FolderId, pin: Pin): boolean {
  return retiredFolder(expect, pin) !== undefined;
}

function sameEntryName(folder: OwnedDir, name: string, expected: string): boolean {
  if (name === expected) return true;
  if (name.toLowerCase() !== expected) return false;
  const id = folder.entryId(expected);
  return id !== undefined && folder.entryId(name) === id;
}

function removeRetiredFolder(expect: FolderId, pin: RemovalPin): void {
  const folder = retiredFolder(expect, pin);
  if (folder === undefined) return;
  const marker = ANCHORED.exec(expect)?.[2] as string;
  const entries = folder.list();
  const markerEntry = entries.find(name => sameEntryName(folder, name, marker));
  if (entries.some(name => name !== markerEntry && name !== pin.preserve)) {
    throw new OwnedFsError("changed", "the retired folder contains unexpected entries");
  }
  if (pin.preserve !== undefined && entries.includes(pin.preserve)) {
    folder.readFile(pin.preserve);
    folder.check();
    unlinkSync(join(folder.path, pin.preserve));
  }
  if (markerEntry !== undefined) {
    if (folder.mark(marker, pin) !== expect) throw new OwnedFsError("changed", "the retired folder's anchor changed");
    unlinkSync(join(folder.path, markerEntry));
  }
  if (!folder.removeSelfIfEmpty()) throw new OwnedFsError("changed", "the retired folder gained entries");
}

const stats = (path: string | Buffer): BigIntStats | undefined => lstatSync(path, { bigint: true, throwIfNoEntry: false });
const idOf = (stat: BigIntStats): NodeId => {
  // A file system that reports no file id gives nothing to hold a folder by.
  if (stat.ino === 0n) throw new OwnedFsError("no-id", "the file system reports no file id");
  return `${stat.dev}:${stat.ino}`;
};
/** `<name>:<ino>` of the anchor in the folder at `path`, on that folder's device: a regular file with exactly two names, itself and its pin. */
function anchorOf(path: string, dev: bigint, name: string): string {
  const stat = stats(join(path, entryName(name)));
  if (stat === undefined || !stat.isFile() || stat.nlink !== 2n || stat.dev !== dev) throw new OwnedFsError("changed", "the folder holds no pinned anchor of its own");
  idOf(stat);
  return `${name}:${stat.ino}`;
}
/** Whether the directory at `path`, as `stat` read it, is the folder `id` names. */
function isRecorded(path: string, stat: BigIntStats, id: FolderId): boolean {
  const anchored = ANCHORED.exec(id);
  if (idOf(stat) !== (anchored?.[1] ?? id)) return false;
  if (anchored === null) return true;
  try { return anchorOf(path, stat.dev, anchored[2] as string) === `${anchored[2]}:${anchored[3]}`; } catch (error) {
    if (error instanceof OwnedFsError) return false;
    throw error;
  }
}
/** What a volume answers when it cannot give a file a second name. */
const NO_LINK = new Set(["EPERM", "ENOTSUP", "EOPNOTSUPP", "EXDEV", "EMLINK", "ENOSYS", "EINVAL", "EISDIR"]);
/** Whether the volume of `dir` gives a file a second name there at all: a refusal it gives the probe too is the volume's, any other is
 * the pin's own. */
async function linksIn(dir: OwnedDir, name: string): Promise<boolean> {
  const probe = dir.makeTemp(".probe-");
  try {
    closeSync(probe.createFile("a").fd);
    probe.check();
    linkSync(join(probe.path, "a"), join(probe.path, entryName(name)));
    return true;
  } catch (error) {
    if (NO_LINK.has(codeOf(error) ?? "")) return false;
    throw error;
  } finally {
    await probe.remove(name);
    await probe.remove("a");
    probe.removeSelfIfEmpty();
  }
}
/** A junction or any other link is no real directory. */
const realDir = (stat: BigIntStats | undefined): stat is BigIntStats => stat?.isDirectory() === true && !stat.isSymbolicLink();
const codeOf = (error: unknown): string | undefined => (error as NodeJS.ErrnoException).code;
function delay(ms: number, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", abort);
      resolve();
    }, ms);
    if (signal !== undefined) timer.unref();
    function abort(): void {
      clearTimeout(timer);
      reject(signal?.reason);
    }
    signal?.addEventListener("abort", abort, { once: true });
  });
}

export function nodeIdOf(path: string): NodeId | undefined {
  const stat = stats(path);
  return stat === undefined ? undefined : idOf(stat);
}

/** Which directory a path is, when it is a real one; a link, a file or a path that cannot be read is none. With "known", a path that
 * cannot be read is a throw instead: it may be any directory. */
export function realDirId(path: string, unread?: "known"): NodeId | undefined {
  try {
    const stat = stats(path);
    return realDir(stat) ? idOf(stat) : undefined;
  } catch (error) {
    if (unread === "known") throw error;
    return undefined;
  }
}

/** Whether `inner` is `outer` or lies beneath it, as both really are on disk. */
export function realWithin(outer: string, inner: string): boolean {
  const real = (value: string): string => process.platform === "win32" ? realpathSync.native(value).toLowerCase() : realpathSync.native(value);
  const rel = relative(real(outer), real(inner));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/** One name inside a held folder: never a path, and on Windows never one that ends in a dot or a space, which is dropped there: such
 * a name would be another entry, or the folder itself. */
function entryName(name: string): string {
  if (name === "" || name === "." || name === ".." || /[\\/\0]/u.test(name) || (process.platform === "win32" && /[. ]$/u.test(name))) throw new OwnedFsError("not-plain", "not a single name");
  return name;
}

/** Removes a link itself, whatever it points at. */
function unlinkEntry(path: string | Buffer): void {
  try { unlinkSync(path); } catch (error) {
    if (codeOf(error) === "ENOENT") return;
    if (codeOf(error) !== "EPERM" && codeOf(error) !== "EISDIR") throw error;
    rmdirSync(path);
  }
}

/** The native pin classifies even reparse tags the runtime reports as ordinary directories. */
function windowsReparsePoint(facts: WindowsPathFacts | undefined, stat: BigIntStats): boolean {
  if (facts?.exists !== true || facts.volumeSerialNumber === null || facts.fileIndex === null
    || BigInt(facts.volumeSerialNumber) !== stat.dev || BigInt(facts.fileIndex) !== stat.ino) {
    throw new OwnedFsError("changed", "the entry could not be verified for removal");
  }
  return facts.reparseTag !== 0 || (facts.attributes & 0x400) !== 0;
}
const REMOVAL_BATCH_SIZE = 64;
export interface SourceRoot { readonly path: string; readonly id: NodeId }

/** One level of a chain: `own` checks that level alone, `check` every level from the root down. */
interface Level { own(): void; check(): void }

/**
 * Opens a regular file for reading under a root that must still be the real directory with `id`. No parent is a link, and the handle is
 * the file that was looked at: its id equals the one its name had.
 */
export async function openSource(root: SourceRoot, segments: readonly string[]): Promise<FileHandle> {
  const top = stats(root.path);
  if (!realDir(top)) throw new OwnedFsError("not-plain", "the source folder is not a real directory");
  if (idOf(top) !== root.id) throw new OwnedFsError("changed", "the source folder is not the one that was held");
  let path = root.path;
  for (const segment of segments.slice(0, -1)) {
    path = join(path, entryName(segment));
    if (!realDir(stats(path))) throw new OwnedFsError("not-plain", "a source parent is not a real directory");
  }
  path = join(path, entryName(segments.at(-1) ?? ""));
  const seen = stats(path);
  if (seen === undefined || !seen.isFile()) throw new OwnedFsError("not-plain", "the source is not a regular file");
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const opened = await handle.stat({ bigint: true });
    if (!opened.isFile() || idOf(opened) !== idOf(seen)) throw new OwnedFsError("changed", "the source changed while it was opened");
    return handle;
  } catch (error) {
    await handle.close();
    throw error;
  }
}

export interface OwnedDir {
  readonly path: string;
  readonly id: NodeId;
  /** Every level from the chain's root down is still the real directory that was held; throws `moved` otherwise. */
  check(): void;
  /** A new folder, which must not be there yet (`exists`). */
  make(name: string): OwnedDir;
  makeTemp(prefix: string): OwnedDir;
  /** The folder at `name` as it is now; undefined when nothing is there, `not-plain` for anything but a real directory. */
  existing(name: string): OwnedDir | undefined;
  /** Whether the entry at `name` is a regular file, itself and through no link: it then holds no entry of its own. Read with every
   * level still the one held, before and after (`moved` otherwise); an entry that cannot be read throws as well. */
  isFile(name: string): boolean;
  ensure(name: string): OwnedDir;
  ensurePath(segments: readonly string[]): OwnedDir;
  walk(segments: readonly string[]): OwnedDir | undefined;
  /** The folder at `name` only while it is the folder `id` names; undefined when nothing is there, `changed` for anything else. */
  child(name: string, id: FolderId): OwnedDir | undefined;
  /** This folder's id with its anchor file `name`, read with every level still the one held; with `pin`, only while the pin is that
   * same file. `changed` when the folder holds no pinned anchor of its own. */
  mark(name: string, pin?: Pin): FolderId;
  /** `mark`, with the anchor made first when the folder has none and the pin made as its second name when that name is free; `no-link`
   * on a volume that gives a file no second name. */
  anchor(name: string, pin: Pin): Promise<FolderId>;
  /** Which entry `name` is now, a link as the link itself; undefined when nothing is there. Read with every level still the one held,
   * before and after (`moved` otherwise): a folder that took a held one's place says nothing of what the held one holds. */
  entryId(name: string, kind?: "single-link-file"): NodeId | undefined;
  list(): string[];
  /** A new regular file. With `replace`, a file or link of that name is unlinked first: the name, never what it points at. */
  createFile(name: string, options?: { replace?: boolean }): { fd: number; id: NodeId };
  /** Written beside the name and renamed over it, so a link planted at either name is replaced, not written through. */
  writeFileAtomic(name: string, data: string): void;
  /** Publish an owned staging file by identity without writing through an existing destination. */
  replaceFileFrom(name: string, staged: OwnedDir, stagedName: string, id: NodeId, canReplace?: () => void): void;
  /** A regular file with one name, verified by identity; undefined when nothing is there. */
  readFile(name: string): Buffer | undefined;
  /** Identity and change times of a regular file without following links. */
  fileVersion(name: string): string | undefined;
  /** Hash a regular file by identity without following links. Undefined for a missing or non-file entry. */
  hashFile(name: string): { sha256: string; size: number } | undefined;
  /** Removes one entry and everything below it without following a link. With `expect`, only while the entry is what that id names. */
  remove(name: string, expect?: FolderId, reparse?: "verify-reparse", signal?: AbortSignal, pin?: RemovalPin): Promise<void>;
  removeSelfIfEmpty(): boolean;
}

class Dir implements OwnedDir {
  constructor(private readonly parent: Dir | undefined, readonly path: string, readonly id: NodeId) {}

  /** This level alone. */
  private own(): void {
    const stat = stats(this.path);
    if (!realDir(stat) || idOf(stat) !== this.id) throw new OwnedFsError("moved", "a held folder is no longer the one that was held");
  }

  check(): void {
    this.parent?.check();
    this.own();
  }

  private made(path: string): Dir {
    const stat = stats(path);
    if (!realDir(stat)) throw new OwnedFsError("not-plain", "what was made is not a real directory");
    const dir = new Dir(this, path, idOf(stat));
    this.check();
    return dir;
  }

  make(name: string): OwnedDir {
    const path = join(this.path, entryName(name));
    this.check();
    try { mkdirSync(path, { recursive: false, mode: 0o700 }); } catch (error) {
      if (codeOf(error) === "EEXIST") throw new OwnedFsError("exists", "the name is taken");
      throw error;
    }
    return this.made(path);
  }

  makeTemp(prefix: string): OwnedDir {
    entryName(prefix);
    this.check();
    return this.made(mkdtempSync(join(this.path, prefix)));
  }

  existing(name: string): OwnedDir | undefined {
    const path = join(this.path, entryName(name));
    this.check();
    const stat = stats(path);
    if (stat === undefined) return undefined;
    if (!realDir(stat)) throw new OwnedFsError("not-plain", "the entry is not a real directory");
    return new Dir(this, path, idOf(stat));
  }

  isFile(name: string): boolean {
    const path = join(this.path, entryName(name));
    this.check();
    const stat = stats(path);
    this.check();
    return stat?.isFile() === true;
  }

  ensure(name: string): OwnedDir {
    const found = this.existing(name);
    if (found !== undefined) return found;
    try { return this.make(name); } catch (error) {
      const raced = error instanceof OwnedFsError && error.reason === "exists" ? this.existing(name) : undefined;
      if (raced === undefined) throw error;
      return raced;
    }
  }

  ensurePath(segments: readonly string[]): OwnedDir {
    return segments.reduce<OwnedDir>((dir, segment) => dir.ensure(segment), this);
  }

  walk(segments: readonly string[]): OwnedDir | undefined {
    return segments.reduce<OwnedDir | undefined>((dir, segment) => dir?.existing(segment), this);
  }

  child(name: string, id: FolderId): Dir | undefined {
    const path = join(this.path, entryName(name));
    this.check();
    const stat = stats(path);
    if (stat === undefined) return undefined;
    if (!realDir(stat) || !isRecorded(path, stat, id)) throw new OwnedFsError("changed", "the entry is not the folder that was recorded");
    return new Dir(this, path, idOf(stat));
  }

  mark(name: string, pin?: Pin): FolderId {
    this.check();
    const dev = BigInt(this.id.slice(0, this.id.indexOf(":")));
    const mark = anchorOf(this.path, dev, name);
    if (pin !== undefined && pin.dir.entryId(pin.name) !== `${dev}:${mark.slice(name.length + 1)}`) throw new OwnedFsError("changed", "the anchor's pin is not that file");
    this.check();
    return `${this.id}+${mark}`;
  }

  async anchor(name: string, pin: Pin): Promise<FolderId> {
    const path = join(this.path, entryName(name));
    this.check();
    if (stats(path) === undefined) closeSync(this.createFile(name).fd);
    if (pin.dir.entryId(pin.name) === undefined) {
      // Only a file with no other name is pinned: a link would pin what it points at, a second name another file's id.
      const stat = stats(path);
      if (stat === undefined || !stat.isFile() || stat.nlink !== 1n) throw new OwnedFsError("changed", "the anchor is not a file of its own");
      this.check();
      try { linkSync(path, join(pin.dir.path, entryName(pin.name))); } catch (error) {
        if (NO_LINK.has(codeOf(error) ?? "") && !(await linksIn(pin.dir, pin.name))) throw new OwnedFsError("no-link", "the volume gives a file no second name");
        if (codeOf(error) === "EEXIST") throw new OwnedFsError("exists", "the pin's name is taken");
        throw error;
      }
    }
    return this.mark(name, pin);
  }

  entryId(name: string, kind?: "single-link-file"): NodeId | undefined {
    const path = join(this.path, entryName(name));
    this.check();
    const stat = stats(path);
    this.check();
    if (stat === undefined || (kind === "single-link-file" && (!stat.isFile() || stat.nlink !== 1n))) return undefined;
    return idOf(stat);
  }

  list(): string[] {
    this.check();
    return readdirSync(this.path);
  }

  createFile(name: string, options: { replace?: boolean } = {}): { fd: number; id: NodeId } {
    const path = join(this.path, entryName(name));
    const stat = stats(path);
    if (stat !== undefined) {
      if (!stat.isFile() && !stat.isSymbolicLink()) throw new OwnedFsError("not-plain", "the name holds something that is no file");
      if (options.replace !== true) throw new OwnedFsError("exists", "the name is taken");
      this.check();
      unlinkEntry(path);
    }
    this.check();
    // Exclusive creation follows no link.
    const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
    try {
      return { fd, id: idOf(fstatSync(fd, { bigint: true })) };
    } catch (error) {
      closeSync(fd);
      throw error;
    }
  }

  writeFileAtomic(name: string, data: string): void {
    const { fd, id } = this.createFile(`${name}.tmp`, { replace: true });
    try { writeFileSync(fd, data); } finally { closeSync(fd); }
    this.replaceFileFrom(name, this, `${name}.tmp`, id);
  }

  replaceFileFrom(name: string, staged: OwnedDir, stagedName: string, id: NodeId, canReplace?: () => void): void {
    const path = join(this.path, entryName(name));
    replaceStagedFile(join(staged.path, entryName(stagedName)), path, undefined, () => {
      this.check();
      if (staged.entryId(stagedName, "single-link-file") !== id) throw new OwnedFsError("changed", "the file was replaced while it was written");
      canReplace?.();
    });
  }

  readFile(name: string): Buffer | undefined {
    const file = this.openFile(name, true);
    if (file === undefined) return undefined;
    try { return readFileSync(file.fd); } finally { closeSync(file.fd); }
  }

  fileVersion(name: string): string | undefined {
    this.check();
    const stat = stats(join(this.path, entryName(name)));
    this.check();
    return stat?.isFile() ? `${idOf(stat)}:${stat.mtimeNs}:${stat.ctimeNs}` : undefined;
  }

  hashFile(name: string): { sha256: string; size: number } | undefined {
    const file = this.openFile(name, false);
    if (file === undefined) return undefined;
    const { fd, stat } = file;
    try {
      const hash = createHash("sha256");
      const buffer = Buffer.allocUnsafe(1024 * 1024);
      let size = 0;
      for (let read = readSync(fd, buffer); read > 0; read = readSync(fd, buffer)) {
        hash.update(buffer.subarray(0, read));
        size += read;
      }
      const after = fstatSync(fd, { bigint: true });
      if (after.mtimeNs !== stat.mtimeNs || after.ctimeNs !== stat.ctimeNs || this.entryId(name) !== idOf(stat)) {
        throw new OwnedFsError("changed", "the file changed while it was read");
      }
      return { sha256: hash.digest("hex"), size };
    } finally {
      closeSync(fd);
    }
  }

  private openFile(name: string, singleLink: boolean): { fd: number; stat: BigIntStats } | undefined {
    const path = join(this.path, entryName(name));
    this.check();
    const stat = stats(path);
    if (stat === undefined || (!singleLink && !stat.isFile())) return undefined;
    if (singleLink && (!stat.isFile() || stat.nlink !== 1n)) throw new OwnedFsError("not-plain", "the entry is not a regular file with one name");
    const id = idOf(stat);
    const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const opened = fstatSync(fd, { bigint: true });
      if (idOf(opened) !== id) throw new OwnedFsError("changed", "the file changed while it was opened");
      return { fd, stat: opened };
    } catch (error) {
      closeSync(fd);
      throw error;
    }
  }

  async remove(name: string, expect?: FolderId, reparse?: "verify-reparse", signal?: AbortSignal, pin?: RemovalPin): Promise<void> {
    signal?.throwIfAborted();
    const path = join(this.path, entryName(name));
    this.check();
    if (expect !== undefined && pin !== undefined && hasRetiredFolder(expect, pin)) {
      await this.retried(Buffer.from(join(pin.dir.path, retiredName(pin))), { own: () => pin.dir.check(), check: () => pin.dir.check() },
        () => removeRetiredFolder(expect, pin), undefined, signal);
      return;
    }
    const stat = stats(path);
    if (stat === undefined) return;
    if (expect !== undefined && !isRecorded(path, stat, expect)) throw new OwnedFsError("changed", "the entry is not the one that was recorded");
    let windowsPath: string | undefined;
    if (reparse === "verify-reparse" && process.platform === "win32") {
      // Resolve aliases above the held root. The native walk still checks every component below it.
      let root: Dir = this;
      while (root.parent !== undefined) root = root.parent;
      windowsPath = join(realpathSync.native(root.path), relative(root.path, path));
    }
    const redirect = windowsPath !== undefined && realDir(stat) && windowsReparsePoint(pinWindowsPaths([windowsPath])[0], stat);
    const anchor = reparse === "verify-reparse" && expect !== undefined ? ANCHORED.exec(expect)?.[2] : undefined;
    if (anchor !== undefined && pin !== undefined && this.child(name, expect as FolderId)?.mark(anchor, pin) !== expect) {
      throw new OwnedFsError("changed", "the entry's anchor is not the one that was pinned");
    }
    if (pin?.emptyOnly === true && (expect === undefined || anchor === undefined || redirect)) {
      throw new OwnedFsError("changed", "the finalization target has no verified anchor");
    }
    await this.removeEntry(Buffer.from(path), stat, { own: () => this.own(), check: () => this.check() }, reparse === "verify-reparse", redirect, windowsPath, signal,
      anchor === undefined || pin === undefined ? undefined : { name: anchor, pin, id: expect as FolderId });
  }

  /** One removal system call, repeated a few times while the entry is busy; `act` checks before it acts. `level` holds the entry. */
  private async retried(path: Buffer, level: Level, act: () => void, canChmod?: (stat: BigIntStats) => boolean, signal?: AbortSignal): Promise<void> {
    let writable = false;
    for (let attempt = 0; ; attempt += 1) {
      signal?.throwIfAborted();
      try { act(); return; } catch (error) {
        const code = codeOf(error);
        if (code === "ENOENT") return;
        const stat = code === "EPERM" && !writable ? stats(path) : undefined;
        if (stat?.isFile() === true && stat.nlink === 1n && canChmod?.(stat) !== false) {
          // A read-only file. One with a second name is left as it is: the mode is the other name's too.
          writable = true;
          level.own();
          chmodSync(path, 0o666);
          continue;
        }
        if ((code !== "EBUSY" && code !== "ENOTEMPTY" && code !== "EPERM") || attempt >= 3) throw error;
        await delay(100 * (attempt + 1), signal);
        level.check();
      }
    }
  }

  /** Below a held folder every name is taken as the bytes it was listed as: one an agent wrote need not be text, and read as text it
   * would name another entry, or none. */
  private async removeEntry(path: Buffer, stat: BigIntStats, parent: Level, verifyReparse: boolean, redirect: boolean, windowsPath?: string, signal?: AbortSignal, anchor?: { name: string; pin: RemovalPin; id: FolderId }): Promise<void> {
    signal?.throwIfAborted();
    const link = stat.isSymbolicLink() || redirect;
    if (!stat.isDirectory() || link) {
      await this.retried(path, parent, () => {
        parent.own();
        if (verifyReparse) {
          parent.check();
          const current = stats(path);
          if (current === undefined) return;
          if (idOf(current) !== idOf(stat)) throw new OwnedFsError("changed", "the entry is not the one that was recorded");
        }
        if (link) unlinkEntry(path); else unlinkSync(path);
      }, verifyReparse ? found => !link && idOf(found) === idOf(stat)
        && (windowsPath === undefined || !windowsReparsePoint(pinWindowsPaths([windowsPath])[0], found)) : undefined, signal);
      return;
    }
    const id = idOf(stat);
    parent.check();
    const now = stats(path);
    if (now === undefined) return;
    if (!realDir(now) || idOf(now) !== id) throw new OwnedFsError("changed", "the entry is not the folder that was recorded");
    if (windowsPath !== undefined && now.ctimeNs !== stat.ctimeNs) {
      throw new OwnedFsError("changed", "the directory changed since its reparse check");
    }
    const ownDirectory = (): void => {
      const held = stats(path);
      if (!realDir(held) || idOf(held) !== id) throw new OwnedFsError("moved", "a held folder is no longer the one that was held");
      if (windowsPath !== undefined && realpathSync.native(path.toString()).toLowerCase() !== windowsPath.toLowerCase()) {
        throw new OwnedFsError("moved", "a held folder now resolves to another path");
      }
    };
    const folder = new Dir(this, path.toString(), id);
    const own = (): void => {
      ownDirectory();
      if (anchor !== undefined && folder.mark(anchor.name, anchor.pin) !== anchor.id) {
        throw new OwnedFsError("changed", "the entry's anchor changed during removal");
      }
    };
    const level: Level = { own, check: () => { parent.check(); own(); } };
    own();
    const entries = readdirSync(path, { encoding: "buffer" }).filter(entry => anchor === undefined
      || (!sameEntryName(folder, entry.toString(), anchor.name) && entry.toString() !== anchor.pin.preserve));
    for (let offset = 0; offset < entries.length; offset += REMOVAL_BATCH_SIZE) {
      if (offset > 0 && verifyReparse) await yieldToHost(undefined, { signal, ref: signal === undefined });
      signal?.throwIfAborted();
      level.check();
      const children = entries.slice(offset, offset + REMOVAL_BATCH_SIZE).flatMap(entry => {
        const at = Buffer.concat([path, Buffer.from(sep), entry]);
        const found = stats(at);
        if (found === undefined) return [];
        // On Windows a folder name that ends in a dot or a space would be another entry.
        if (found.isDirectory() && process.platform === "win32" && (entry.at(-1) === 0x2e || entry.at(-1) === 0x20)) throw new OwnedFsError("not-plain", "not a single name");
        return [{ at, found, native: windowsPath === undefined ? undefined : join(windowsPath, entry.toString()) }];
      });
      const paths = children.flatMap(child => child.native !== undefined && realDir(child.found) ? [child.native] : []);
      if (children.length > 0 && anchor?.pin.emptyOnly === true) throw new OwnedFsError("changed", "the folder gained entries during finalization");
      const facts = pinWindowsPaths(paths, { batch: true });
      let index = 0;
      for (const child of children) {
        const redirect = child.native !== undefined && realDir(child.found) && windowsReparsePoint(facts[index++], child.found);
        own();
        await this.removeEntry(child.at, child.found, level, verifyReparse, redirect, child.native, signal);
      }
    }
    await this.retried(path, parent, () => {
      if (anchor === undefined) {
        level.check();
        rmdirSync(path);
        return;
      }
      const { pin } = anchor;
      if (!hasRetiredFolder(anchor.id, pin)) {
        level.check();
        const name = retiredName(pin);
        if (pin.dir.entryId(name) !== undefined) throw new OwnedFsError("exists", "the retirement slot is occupied");
        if (folder.list().some(name => !sameEntryName(folder, name, anchor.name) && name !== pin.preserve)) {
          throw Object.assign(new Error("the folder gained entries during removal"), { code: "ENOTEMPTY" });
        }
        renameDirectorySyncOnce(folder.path, join(pin.dir.path, name));
      }
      removeRetiredFolder(anchor.id, pin);
    }, undefined, signal);
  }

  removeSelfIfEmpty(): boolean {
    this.check();
    if (readdirSync(this.path).length > 0) return false;
    rmdirSync(this.path);
    return true;
  }
}

/** The root of a chain: a real directory now, and the one with `id` when that is given. */
export function holdDir(path: string, id?: NodeId): OwnedDir {
  const stat = stats(path);
  if (!realDir(stat)) throw new OwnedFsError("not-plain", "not a real directory");
  if (id !== undefined && idOf(stat) !== id) throw new OwnedFsError("changed", "not the directory that was recorded");
  return new Dir(undefined, path, idOf(stat));
}
