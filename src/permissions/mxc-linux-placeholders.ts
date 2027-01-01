import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmdirSync, rmSync } from "node:fs";
import { posix } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { TOOL_TIMEOUT_POLICY } from "../shared/tool-timeout-policy.js";
import { z } from "zod";
import { isMissingPathError, writeUtf8FileAtomicSync } from "../lib/atomic-file.js";
import { prepareBirthTimeProbe, reportedBirthTimeNs } from "../lib/file-identity.js";
import { renameFileOnceSync } from "../lib/transient-fs-lock-retry.js";
import { withFileLock } from "../lib/with-file-lock.js";
import { createLogger } from "../lib/logger.js";
import { t } from "../i18n/index.js";
import {
  currentMxcRuntimeHost, holdsMxcBackgroundShellStaging, mxcInstanceRootsOf, mxcRuntimeRootsArea, requireMxcContainerStartRoot,
  type MxcRuntimeHost,
} from "./mxc-runtime-root.js";
import { removeExitedInstanceRoots as removeExitedInstanceRootsUnder } from "./runtime-instance-root.js";
import { atOrUnder, type PosixFilesystemGrants, type PosixPolicyLookups } from "./mxc-posix.js";
import { setWatchedPlaceholderOccupant } from "./windows-watched-rows.js";
import { signalProcess, signalProcessGroup } from "../shared/process-signal.js";

// `birth`: the birth time in ns where the filesystem reports one. A folder removed and made again can take the same
// inode number at once; its birth time differs. Without one the identity is device and inode only (stated limit): a
// filesystem that reports none, or a host whose birth times are its change times (no statx; `reportedBirthTimeNs`).
const DirectoryIdentity = z.object({
  device: z.string().regex(/^\d+$/u), inode: z.string().regex(/^\d+$/u), birth: z.string().regex(/^\d+$/u).optional(),
});
const AbsolutePath = z.string().refine((path) => path !== "/" && posix.isAbsolute(path) && posix.normalize(path) === path);
const PidMarker = z.object({ pid: z.number().int().positive(), start: z.string().min(1).nullable() });
const PlaceholderRegistry = z.object({
  runs: z.array(z.object({ id: z.uuid(), owner: PidMarker, launcher: PidMarker.optional() })),
  directories: z.array(z.object({
    path: AbsolutePath, identity: DirectoryIdentity.optional(), parent: DirectoryIdentity,
    leaf: z.boolean(), owners: z.array(z.uuid()),
    /** Journalled before `mkdir`, not yet proved: the folder may or may not exist. `notBefore` is the epoch in ns. */
    pending: z.object({ notBefore: z.string().regex(/^\d+$/u) }).optional(),
  }).refine((directory) => (directory.identity === undefined) !== (directory.pending === undefined))),
});

type PlaceholderRegistry = z.infer<typeof PlaceholderRegistry>;
type DirectoryIdentity = z.infer<typeof DirectoryIdentity>;
type PidMarker = z.infer<typeof PidMarker>;

function directoryIdentity(path: string): DirectoryIdentity | undefined {
  const entry = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!entry?.isDirectory() || realpathSync.native(path) !== path) return undefined;
  const birth = reportedBirthTimeNs(entry);
  return { device: String(entry.dev), inode: String(entry.ino), ...(birth === undefined ? {} : { birth: String(birth) }) };
}

/**
 * Same device and inode, and the same birth time whenever one was recorded (a recorded one now missing differs). An
 * entry recorded without one (a filesystem with no birth time, or a journal from before) is matched by device and inode.
 */
function isSameDirectory(path: string, expected: DirectoryIdentity): boolean {
  const identity = directoryIdentity(path);
  return identity?.device === expected.device && identity.inode === expected.inode
    && (expected.birth === undefined || identity.birth === expected.birth);
}

function isLive(marker: PidMarker, host: MxcRuntimeHost): boolean {
  if (!host.processExists(marker.pid)) return false;
  const start = host.processStart(marker.pid);
  return start === null || marker.start === null || marker.start === start;
}

const log = createLogger("mxc-linux-placeholders");

/** The journal exists and cannot be read or does not hold a registry. No launch can judge what it owns until a restart. */
class ContainerPlaceholderJournalError extends Error {
  override readonly name = "ContainerPlaceholderJournalError";
  constructor(readonly path: string, cause: unknown) {
    super(`Container placeholder journal ${path} cannot be read; restart Ave to recover it`, { cause });
  }
}

function readRegistry(path: string): PlaceholderRegistry {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if (isMissingPathError(error)) return { runs: [], directories: [] };
    throw new ContainerPlaceholderJournalError(path, error);
  }
  try {
    return PlaceholderRegistry.parse(JSON.parse(text));
  } catch (error) {
    throw new ContainerPlaceholderJournalError(path, error);
  }
}

/** A folder this run holds was replaced or moved on the host since the run proved it. */
export class ContainerPlaceholderChangedError extends Error {
  override readonly name = "ContainerPlaceholderChangedError";
  constructor(readonly path: string) {
    super(`Container placeholder changed before start: ${path}`);
  }
}

let recoveryNotice: string | undefined;

/** The one notice left by a boot sweep that set an unreadable journal aside, handed out once. */
export function takeMxcLinuxPlaceholderRecoveryNotice(): string | undefined {
  const notice = recoveryNotice;
  recoveryNotice = undefined;
  return notice;
}

function saveRegistry(path: string, registry: PlaceholderRegistry): void {
  writeUtf8FileAtomicSync(path, JSON.stringify(registry));
}

/**
 * File times come from the kernel's coarse clock, which can trail the wall clock by a tick. A folder made just after
 * its entry was journalled must still count as made after it.
 */
const PENDING_CLOCK_SLACK_MS = 100;

/**
 * A pending folder is ours only if it is a directory made at or after its entry was journalled, under the recorded
 * parent. One that existed before (the user's) has an earlier change time and is left alone.
 */
function isPendingFolderOurs(path: string, notBefore: string): boolean {
  const entry = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  return entry?.isDirectory() === true && realpathSync.native(path) === path && entry.ctimeNs >= BigInt(notBefore);
}

/** Remove only empty directories of the recorded identity, in leaf-to-root order. */
function retireRun(registry: PlaceholderRegistry, id: string): void {
  registry.runs = registry.runs.filter((run) => run.id !== id);
  dropOwnership(registry, id, () => true);
}

/** Drops `id` from the directories `drop` selects, removing each that has no owner left and is still ours. */
function dropOwnership(registry: PlaceholderRegistry, id: string, drop: (path: string) => boolean): void {
  for (const directory of registry.directories.toSorted((a, b) => b.path.length - a.path.length)) {
    if (!drop(directory.path)) continue;
    directory.owners = directory.owners.filter((owner) => owner !== id);
    if (directory.owners.length > 0) continue;
    try {
      const ours = directory.identity !== undefined ? isSameDirectory(directory.path, directory.identity)
        : directory.pending !== undefined && isPendingFolderOurs(directory.path, directory.pending.notBefore);
      if (isSameDirectory(posix.dirname(directory.path), directory.parent) && ours) rmdirSync(directory.path);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      // A sibling may have been written by the command. Preserve it and give up ownership of that directory.
      if (code !== "ENOTEMPTY" && code !== "EEXIST" && !isMissingPathError(error)) throw error;
    }
  }
  registry.directories = registry.directories.filter((directory) => directory.owners.length > 0);
}

function sweepDeadRuns(registry: PlaceholderRegistry, host: MxcRuntimeHost): boolean {
  let changed = false;
  for (const run of registry.runs) {
    if (isLive(run.owner, host) || (run.launcher !== undefined && isLive(run.launcher, host))) continue;
    retireRun(registry, run.id);
    changed = true;
  }
  return changed;
}

/**
 * The journal and the holder markers are coordination every Ave process of the account shares, not one process's
 * state: they live in the shared parent of the per-process runtime roots (where the single root kept them before), so
 * runs of different instances see each other's placeholders, and a process that exited leaves its runs and holders to
 * the next start-up's sweep, before any exited process's root is removed.
 */
function sharedStateFolder(host: MxcRuntimeHost): string {
  return mxcRuntimeRootsArea(requireMxcContainerStartRoot(host), "linux");
}

function registryPath(host: MxcRuntimeHost): string {
  if (host.platform !== "linux") throw new Error("Container placeholders require Linux");
  return posix.join(sharedStateFolder(host), "shell-placeholders.json");
}

/** How the boot stop reads and stops a recorded holder: `/proc/<pid>/exe` and a group KILL by default. */
interface MxcLinuxOrphanHolderOps {
  executable(pid: number): string | null;
  kill(pid: number): void;
}

const PROC_ORPHAN_HOLDER_OPS: MxcLinuxOrphanHolderOps = {
  executable(pid) {
    try { return readlinkSync(`/proc/${pid}/exe`); } catch { return null; }
  },
  kill(pid) {
    // The outer bwrap leads its own group (the launch gate starts it detached); its namespace ends with it.
    try { signalProcessGroup(pid, "SIGKILL"); } catch {
      try { signalProcess(pid, "SIGKILL"); } catch { /* gone */ }
    }
  },
};

/**
 * A Linux holder's marker: Ave's pid and the outer bwrap's pid, start time and executable, one file per holder beside
 * the journal. It is written synchronously inside the launch gate, before the release byte, so it exists for the whole
 * window design 3 rule 4 names; the journal's lock is asynchronous and cannot be taken there.
 */
const HolderMarker = z.object({
  owner: PidMarker,
  holder: z.object({ pid: z.number().int().positive(), start: z.string().min(1), executable: AbsolutePath }),
});

function holderMarkerFolder(host: MxcRuntimeHost): string {
  if (host.platform !== "linux") throw new Error("Container holder markers require Linux");
  return posix.join(sharedStateFolder(host), "holder-markers");
}

/**
 * Boot, before any listener opens (design 3 rule 4): a holder whose Ave died, and whose recorded bwrap is still the
 * same process (same start time) running the recorded executable, is stopped and waited for. A pid failing either
 * check is a different process now and is left alone. The marker goes either way, except for one that outlives the
 * KILL: it stays for the next start.
 */
async function stopOrphanHolders(host: MxcRuntimeHost, ops: MxcLinuxOrphanHolderOps): Promise<boolean> {
  const folder = holderMarkerFolder(host);
  let names: string[];
  let survivor = false;
  try { names = readdirSync(folder); } catch (error) {
    if (isMissingPathError(error)) return false;
    throw error;
  }
  for (const name of names) {
    const path = posix.join(folder, name);
    let marker: z.infer<typeof HolderMarker>;
    try { marker = HolderMarker.parse(JSON.parse(readFileSync(path, "utf8"))); } catch {
      log.warn("Linux holder marker %s is unreadable; removed", path);
      rmSync(path, { force: true });
      continue;
    }
    if (isLive(marker.owner, host)) continue;
    const { holder } = marker;
    const same = (): boolean => host.processExists(holder.pid) && host.processStart(holder.pid) === holder.start;
    if (same() && ops.executable(holder.pid) === holder.executable) {
      log.warn("Stopping Linux holder bwrap %d left running by an Ave that exited", holder.pid);
      ops.kill(holder.pid);
      const deadline = Date.now() + TOOL_TIMEOUT_POLICY.processTreeKillMs;
      while (same() && Date.now() < deadline) await sleep(ORPHAN_POLL_MS);
      if (same()) {
        log.warn("Linux holder bwrap %d did not end after KILL; its marker is kept", holder.pid);
        survivor = true;
        continue;
      }
    }
    rmSync(path, { force: true });
  }
  return survivor;
}

const ORPHAN_POLL_MS = 20;

export interface MxcLinuxPlaceholderSweepOptions {
  /**
   * Boot only: set an unreadable journal aside and start empty. Another Ave on this account could still be using the
   * file, so this needs the host instance lock.
   */
  readonly recoverCorruptJournal?: { readonly ownsHostInstance: () => boolean };
  /** Boot only: stop holders whose Ave died (design 3 rule 4). */
  readonly stopOrphanHolders?: MxcLinuxOrphanHolderOps | true;
}

export async function sweepMxcLinuxPlaceholders(
  host: MxcRuntimeHost = currentMxcRuntimeHost(), options: MxcLinuxPlaceholderSweepOptions = {},
): Promise<void> {
  const journal = registryPath(host);
  const orphans = options.stopOrphanHolders;
  // First, so the dead runs retired below no longer have a holder mounted on their placeholders.
  const survivor = orphans === undefined ? undefined : await stopOrphanHolders(host, orphans === true ? PROC_ORPHAN_HOLDER_OPS : orphans);
  await withFileLock(journal, async () => {
    let registry: PlaceholderRegistry;
    try {
      registry = readRegistry(journal);
    } catch (error) {
      const recover = options.recoverCorruptJournal;
      if (!(error instanceof ContainerPlaceholderJournalError) || recover === undefined) throw error;
      if (!recover.ownsHostInstance()) throw new Error("Container placeholder journal recovery needs the host instance lock", { cause: error });
      const aside = posix.join(posix.dirname(journal), `shell-placeholders.corrupt-${Date.now()}.json`);
      renameFileOnceSync(journal, aside);
      log.warn("Linux container placeholder journal was unreadable; set aside as %s", aside);
      recoveryNotice = t("sandboxPolicy.linuxPlaceholderJournalRecovered", { file: aside });
      return;
    }
    if (registry.directories.length > 0) await prepareBirthTimeProbe();
    if (sweepDeadRuns(registry, host)) saveRegistry(journal, registry);
  }, { createTarget: false });
  // Boot, once exited processes' runs and holders are settled: their roots hold only per-run staging. A holder that
  // outlived its KILL may still have one mounted, so then every exited root is kept for the next start.
  if (survivor === false) removeExitedInstanceRoots(host);
}

/**
 * Remove the roots of Ave processes that exited: each only while this process holds its lock, and only while it holds
 * no background shell staging (recovery evidence, `sweepMxcBackgroundShells`). Failure only warns.
 */
function removeExitedInstanceRoots(host: MxcRuntimeHost): void {
  const { parent, ownId, platform } = mxcInstanceRootsOf(host);
  removeExitedInstanceRootsUnder(parent, platform, ownId, holdsMxcBackgroundShellStaging,
    (id, error) => log.warn("Exited container runtime root %s not removed: %s", id, (error as Error).message));
}

/**
 * Whether `path` is a folder a live run's placeholder holds: by the journal, the folder's identity, and an owner run
 * whose Ave or launcher is still alive (review #758 P3-10). A dead run's folder is the user's to watch.
 */
export function isHeldMxcLinuxPlaceholder(path: string, host: MxcRuntimeHost = currentMxcRuntimeHost()): boolean {
  try {
    const registry = readRegistry(registryPath(host));
    const liveRun = (id: string): boolean => registry.runs.some((run) => run.id === id
      && (isLive(run.owner, host) || (run.launcher !== undefined && isLive(run.launcher, host))));
    return registry.directories.some((directory) => directory.path === path && directory.identity !== undefined
      && directory.owners.some(liveRun) && isSameDirectory(path, directory.identity));
  } catch {
    // Unreadable: the folder counts as present, so a watch refuses or quarantines rather than ignoring it.
    return false;
  }
}

/** Linux boot: watched rows count a live run's placeholder as absent. Installed by boot, never by importing this module. */
export function installMxcLinuxWatchedPlaceholderOccupant(): void {
  if (process.platform !== "linux") throw new Error("Container placeholders require Linux");
  setWatchedPlaceholderOccupant((path) => isHeldMxcLinuxPlaceholder(path));
}

export interface MxcLinuxPlaceholderHold<Grants> {
  readonly grants: Grants;
  validate(): void;
  recordLauncher(pid: number): Promise<void>;
  /**
   * A Linux holder's marker (Ave's pid and its outer bwrap), written synchronously: inside the launch gate, after the
   * spawn and before the release byte. Removed at release.
   */
  recordHolder(pid: number, executable: string): void;
  /**
   * A long-lived holder, at its ready byte: give up the other runs' placeholders it held while its container was
   * mounted (design 7.3). Its mask of each stays; when their own run ends the folder goes, and the name is watched.
   */
  releaseForeignClaims(): Promise<void>;
  release(): Promise<void>;
}

/** Rank and acquire under the same lock so an overlapping launch cannot lose a mount source during preparation. */
export async function holdMxcLinuxPlaceholders<Grants extends PosixFilesystemGrants>(
  lookups: PosixPolicyLookups,
  rank: (lookups: PosixPolicyLookups) => Grants,
  host: MxcRuntimeHost = currentMxcRuntimeHost(),
): Promise<MxcLinuxPlaceholderHold<Grants>> {
  const journal = registryPath(host);
  const id = randomUUID();
  const lockOptions = { createTarget: false };
  // Ranking and acquisition must stay together once the journal lock is held.
  await prepareBirthTimeProbe();
  return withFileLock(journal, async () => {
    const registry = readRegistry(journal);
    if (sweepDeadRuns(registry, host)) saveRegistry(journal, registry);
    const tracked = new Map(registry.directories.map((directory) => [directory.path, directory]));
    const heldHere = (path: string): boolean => {
      const directory = tracked.get(path);
      return directory?.identity !== undefined && isSameDirectory(path, directory.identity);
    };
    // Under a watched root a folder another run made for its placeholder is not the user's: the name is anchored on
    // the user's own nearest folder, so it stays watched once that run removes what it made (design 7.3).
    const underWatched = (path: string): boolean => lookups.watchedRoots?.some((root) => atOrUnder(path, root, false)) === true;
    const ranked = rank({
      ...lookups,
      exists(path) {
        const directory = tracked.get(path);
        if (directory !== undefined && (directory.leaf || underWatched(path)) && heldHere(path)) return false;
        return lookups.exists(path);
      },
      directoryIdentity(path) {
        return underWatched(path) && heldHere(path) ? undefined : lookups.directoryIdentity(path);
      },
    });
    const ownRows = [...ranked.readwrite, ...ranked.readonly, ...ranked.denied, ...ranked.pins ?? []];
    // Another run's live placeholder under this launch's write roots is a protected name in that run's set, perhaps
    // not in this one's. Deny it here as well, so this container cannot remove it before the other mounts it.
    const foreignLeaves = registry.directories.filter((directory) => directory.leaf && directory.identity !== undefined
      && isSameDirectory(directory.path, directory.identity)
      && ranked.readwrite.some((root) => atOrUnder(directory.path, root, false))
      && !ranked.denied.includes(directory.path) && !ranked.readonly.includes(directory.path));
    const grants: Grants = foreignLeaves.length === 0 ? ranked
      : { ...ranked, denied: [...ranked.denied, ...foreignLeaves.map((directory) => directory.path)] };
    const owned = new Set<PlaceholderRegistry["directories"][number]>();
    const created = new Set<string>();
    const owner = { pid: host.pid, start: host.processStart(host.pid) };
    if (owner.start === null) throw new Error("Container placeholder owner could not be proved");
    registry.runs.push({ id, owner });

    const claim = (path: string, leaf: boolean): void => {
      const existing = tracked.get(path);
      if (existing !== undefined) {
        // A pending entry was never proved, so it is never another launch's mount source.
        if (existing.identity === undefined || !isSameDirectory(path, existing.identity)) throw new Error(`Container placeholder changed: ${path}`);
        if (owned.has(existing)) return;
        existing.owners.push(id);
        owned.add(existing);
        return;
      }
      const parent = directoryIdentity(posix.dirname(path));
      if (parent === undefined) throw new Error(`Container placeholder parent changed: ${path}`);
      // The intent is journalled before the folder exists, so a crash after mkdir leaves an entry the sweep can retire.
      const directory: PlaceholderRegistry["directories"][number] = {
        path, parent, leaf, owners: [id], pending: { notBefore: String(BigInt(Date.now() - PENDING_CLOCK_SLACK_MS) * 1_000_000n) },
      };
      registry.directories.push(directory);
      tracked.set(path, directory);
      owned.add(directory);
      created.add(path);
      saveRegistry(journal, registry);
      mkdirSync(path, { mode: 0o755 });
      const identity = directoryIdentity(path);
      if (identity === undefined) throw new Error(`Container placeholder could not be proved: ${path}`);
      directory.identity = identity;
      delete directory.pending;
      saveRegistry(journal, registry);
    };

    try {
      for (const placeholder of grants.placeholders ?? []) {
        const expected = { device: String(placeholder.device), inode: String(placeholder.inode),
          ...(placeholder.birth === undefined ? {} : { birth: String(placeholder.birth) }) };
        if (!isSameDirectory(placeholder.ancestor, expected)) {
          throw new Error(`Container placeholder ancestor changed: ${placeholder.ancestor}`);
        }
        for (const parent of placeholder.parents) claim(parent, false);
        claim(placeholder.path, true);
      }
      // Every tracked folder a row equals or sits under is a mount source or lies above one: hold it for this run, so
      // the run that created it cannot remove it while this container uses it.
      const rows = [...grants.readwrite, ...grants.readonly, ...grants.denied, ...grants.pins ?? []];
      for (const directory of [...tracked.values()].toSorted((a, b) => a.path.length - b.path.length)) {
        if (owned.has(directory)) continue;
        if (rows.some((row) => atOrUnder(row, directory.path, false))) claim(directory.path, directory.leaf);
      }
      if (owned.size > 0) saveRegistry(journal, registry);
    } catch (error) {
      retireRun(registry, id);
      saveRegistry(journal, registry);
      throw error;
    }

    let markerPath: string | undefined;
    return {
      grants,
      validate() {
        for (const { path, identity, parent } of owned) {
          if (identity === undefined || !isSameDirectory(posix.dirname(path), parent) || !isSameDirectory(path, identity)) {
            throw new ContainerPlaceholderChangedError(path);
          }
        }
      },
      async recordLauncher(pid) {
        if (owned.size === 0) return;
        const launcher = { pid, start: host.processStart(pid) };
        await withFileLock(journal, async () => {
          const registry = readRegistry(journal);
          const run = registry.runs.find((run) => run.id === id);
          if (run === undefined) throw new Error("Container placeholder ownership was lost");
          run.launcher = launcher;
          saveRegistry(journal, registry);
        }, lockOptions);
      },
      recordHolder(pid, executable) {
        const start = host.processStart(pid);
        if (start === null) throw new Error("Container holder marker could not be proved");
        const folder = holderMarkerFolder(host);
        mkdirSync(folder, { mode: 0o700, recursive: true });
        markerPath = posix.join(folder, `${id}.json`);
        writeUtf8FileAtomicSync(markerPath, JSON.stringify({ owner, holder: { pid, start, executable } }), 0o600);
      },
      async releaseForeignClaims() {
        // Only what this launch holds for the mask alone: a folder its own rows equal or sit under stays held.
        const maskOnly = (path: string): boolean => !created.has(path) && !ownRows.some((row) => atOrUnder(row, path, false));
        const foreign = [...owned].filter((directory) => maskOnly(directory.path));
        if (foreign.length === 0) return;
        await withFileLock(journal, async () => {
          const registry = readRegistry(journal);
          dropOwnership(registry, id, maskOnly);
          registry.directories = registry.directories.filter((directory) => directory.owners.length > 0);
          saveRegistry(journal, registry);
        }, lockOptions);
        for (const directory of foreign) owned.delete(directory);
      },
      async release() {
        if (markerPath !== undefined) rmSync(markerPath, { force: true });
        if (owned.size === 0) return;
        await withFileLock(journal, async () => {
          const registry = readRegistry(journal);
          if (!registry.runs.some((run) => run.id === id)) return;
          retireRun(registry, id);
          saveRegistry(journal, registry);
        }, lockOptions);
      },
    };
  }, lockOptions);
}
