import { SessionOwnerLostError } from "./host-exit-abort.js";
import type { RecoveryCopyWriter } from "../lib/recovery-copy.js";
import { createHash } from "node:crypto";
import { isValidSessionId } from "./session-id.js";
import { check, runChecksAsync, runChecksSync, type Checks } from "./sync-async-checks.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { sessionCore } from "../main/session-runtime.js";
import { windowsQueryCore } from "../main/windows-paths/query-core.js";
import { CoreProtocolError } from "../core-protocol/errors.js";
import { commitWindowsCoreReplacement, fitsNativePermissionsWrite, type WindowsConfigurationReplacement } from "./ave-home-configuration-rename.js";
import { getWindowsPathFactsWorkerEntry, readWindowsInspectionConfiguration, renameWindowsConfiguration, withWindowsDesktopPathFacts, withWindowsPathInspection } from "./windows-boot-path-facts.js";
import { TOOL_TIMEOUT_POLICY } from "./tool-timeout-policy.js";
import { acquireWindowsHomeRoot, acquireWindowsPinnedDirectory, strictHomeDacl } from "./windows-home-effect.js";
import { type BigIntStats, closeSync, constants, fstatSync, lstatSync, openSync, readdirSync } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { readConfigurationDescriptor } from "./windows-paths/configuration-read.js";
import { createSerialQueue, type SerialQueue, withFileLock, withInProcessFileQueue } from "../lib/with-file-lock.js";
import { withDirectoryMutationObserver } from "../lib/directory-mutation-observer.js";
import {
  assertAveHomeRootWritable, aveHome, aveHomeConfigurationDirectory, aveHomeRefusalReason, AVE_HOME_CONFIGURATION_DIRECTORY, AVE_HOME_CONFIGURATION_MARKER, AVE_HOME_TRUST_MANIFEST,
  AveHomeConfigurationRefusedWriteError, AveHomeConfigurationUntrustedError, configurationHomeForFile,
  getWindowsConfigurationWriteSeal, isAveHomeConfigurationAuthorityAbsent, isAveHomeConfigurationRefused,
  resolveRefusedConfigurationForWrite, revokeWindowsConfigurationRenames, runAveHomeAuthorityEffect, trackWindowsConfigurationRename, verifyAveHomeConfiguration,
} from "./ave-home.js";
import { assertBoundAtomicWrite, guardAtomicWriteAsync, guardAtomicWritePhase, isCommittedAtomicWriteError, replaceUtf8FileAtomicIf, withBoundAtomicWrite, writeUtf8FileAtomicSync, writeUtf8FileAtomicWithOwnedRename } from "../lib/atomic-file.js";
import { isTransientFsLockError, retryOnFileLock, SYNC_UI_BLOCKING_ATTEMPTS } from "../lib/transient-fs-lock-retry.js";
import { bindAveHomeAuthority, withAveHomeAuthorityLock, writeAveHomeAuthorityFileAsync } from "./ave-home-authority.js";
import { isWindowsHomeRootSafe } from "./windows-home-boundary.js";
import { admitWindowsReparse, isOwnerOnlyDacl, pinWindowsBootPaths, pinWindowsPaths, readWindowsBootDacls, readWindowsDacls, windowsObjectKey, windowsOwnerRules, type WindowsDaclFacts, type WindowsPathFacts } from "./windows-path-facts.js";
import { windowsHandleMetadata } from "./verified-file-identity.js";
import { openWindowsConfigurationHandles, windowsConfigurationDirectoryEntries, type WindowsConfigurationHandles } from "./windows-configuration-handles.js";

const OWNERSHIP_KEY = Symbol.for("ave.configuration-ownership");
interface ConfigurationOwnership {
  owner: { hasSingleInstanceLock(): boolean; hasProfileReader?(): boolean } | undefined;
  turnScope?: AbortController;
  busyHomes: Map<string, number>;
  queues: Map<string, SerialQueue>;
}
const processAuthority = globalThis as typeof globalThis & { [OWNERSHIP_KEY]?: ConfigurationOwnership };
processAuthority[OWNERSHIP_KEY] ??= { owner: undefined, busyHomes: new Map(), queues: new Map() };
const ownership = processAuthority[OWNERSHIP_KEY];
const busyHomes = ownership.busyHomes;

export class AveHomeConfigurationNotOwnerError extends Error {
  constructor() {
    super("Ave is running; close it or use the app");
    this.name = "AveHomeConfigurationNotOwnerError";
  }
}

export function setAveHomeConfigurationOwner(owner: ConfigurationOwnership["owner"]): void {
  if (ownership.owner === owner) return;
  revokeWindowsConfigurationRenames();
  const prior = ownership.turnScope;
  ownership.turnScope = undefined;
  ownership.owner = owner;
  prior?.abort(new AveHomeConfigurationNotOwnerError());
}

export function isAveHomeConfigurationOwner(): boolean {
  return ownership.owner?.hasSingleInstanceLock() === true;
}

function assertOwner(): void {
  if (!isAveHomeConfigurationOwner()) throw new AveHomeConfigurationNotOwnerError();
}

function bindOwner(): () => void {
  const owner = ownership.owner;
  return () => {
    if (ownership.owner !== owner) throw new AveHomeConfigurationNotOwnerError();
    assertOwner();
  };
}

function homeKey(home: string): string {
  return process.platform === "win32" ? resolve(home).toLowerCase() : resolve(home);
}

export function resolveConfigurationFile(path: string): string {
  const home = configurationHomeForFile(path);
  return home === undefined ? resolve(path) : join(aveHomeConfigurationDirectory(home), basename(path));
}

function writeHome(path: string): string {
  return configurationHomeForFile(path) ?? dirname(resolve(path));
}

function verifyWriteBoundary(home: string, path: string, inspect?: (target: string) => Promise<void>): void | Promise<void> {
  // A refused home's unverified root reads as absent, so a write there would rewrite the user's file from nothing: refuse it.
  // A write into its committed `config/` still verifies that directory's own DACL.
  const refused = isAveHomeConfigurationRefused(home);
  if (refused && (aveHomeRefusalReason(home) === "recovery" || isAveHomeConfigurationAuthorityAbsent(home))) {
    throw new AveHomeConfigurationRefusedWriteError(path, undefined, aveHomeRefusalReason(home));
  }
  if (process.platform === "win32") {
    try {
      const target = resolveConfigurationFile(join(home, "settings.json"));
      const config = join(home, AVE_HOME_CONFIGURATION_DIRECTORY);
      // Writes require a fresh directory proof. The existence or contents of settings.json are irrelevant.
      if (dirname(target) === config) {
        if (refused && inspect) return inspect(target);
        const known = [...windowsReadCertificates.values()].filter(item => item.root === home && item.directory === config);
        if (!refused && (verifyMutationBoundary(config, known, "before")
          || (refreshSealedRoot(known[0]) && verifyMutationBoundary(config, known, "before")))) return;
        if (inspect) return inspect(target);
      }
      const boundary = runChecksSync(windowsReadBoundary(target, { present: false }));
      boundary.handles?.close();
      // A protected boundary already proved this exact config directory exists and is not a link.
      if (boundary.protectedDirectory && boundary.directory === config && boundary.root === home) {
        if (!refused && boundary.cacheable) {
          // A write to a sibling of config can stale every certificate at once. Bind the same
          // newly verified DACLs to their files only if the names, chain and both clocks still match.
          const stale = [...windowsReadCertificates.values()].filter(item =>
            item.root === home && item.directory === config && item.identity !== boundary.identity);
          if (stale.length) verifyMutationBoundary(config, [boundary, ...stale], "refresh");
        }
        return;
      }
    } catch (error) {
      if (!refused) assertAveHomeRootWritable(home, path);
      if (error instanceof AveHomeConfigurationUntrustedError) throw error;
      throw new AveHomeConfigurationUntrustedError(home, (error as Error).message);
    }
  } else if (!refused) verifyAveHomeConfiguration(home, "boundary");
  if (refused) return;
  if (homeKey(home) === homeKey(aveHome())) {
    if (!configurationEntryExists(join(home, "config"))) throw new AveHomeConfigurationUntrustedError(home, "Configuration directory is missing");
  }
}

/** Only the inspection can leave the owner. A result in transit cannot populate
 * the certificate cache or admit an effect. Reopen the named chain on the owner
 * and use the normal mutation checks again around each filesystem operation. */
async function inspectWriteBoundary(home: string, path: string, target: string, current: () => void): Promise<void> {
  const refused = isAveHomeConfigurationRefused(home);
  let boundary: WindowsReadBoundary;
  try {
    boundary = await withWindowsPathInspection(
      () => runChecksAsync(windowsReadBoundary(target, { present: false }, false)),
      { assertCurrent: current, reuseInventory: true },
    );
  } catch (error) {
    current();
    if (!refused) assertAveHomeRootWritable(home, path);
    if (error instanceof AveHomeConfigurationUntrustedError) throw error;
    throw new AveHomeConfigurationUntrustedError(home, (error as Error).message);
  }
  boundary.handles?.close();
  current();
  const directory = dirname(target);
  if (isAveHomeConfigurationRefused(home) !== refused || writeHome(path) !== home
    || resolveConfigurationFile(join(home, "settings.json")) !== target
    || !boundary.protectedDirectory || boundary.directory !== directory || boundary.root !== home) {
    throw new AveHomeConfigurationUntrustedError(home, "Configuration boundary changed during inspection");
  }
  if (!boundary.cacheable || !verifyMutationBoundary(directory, [boundary], "before")) {
    // No handle proof (for example a non-NTFS volume). Never use the delayed
    // inventory as authority on this path.
    verifyWriteBoundary(home, path);
    return;
  }
  const stale = [...windowsReadCertificates.values()].filter(item =>
    item.root === home && item.directory === directory && item.identity !== boundary.identity);
  if (stale.length) verifyMutationBoundary(directory, [boundary, ...stale], "refresh");
  windowsReadCertificates.set(boundary.key, boundary);
}

function withConfigurationEffects<T>(home: string, path: string, callback: (path: string) => T, current = bindOwner()): T {
  const resolvedPath = resolveConfigurationFile(path);
  const recovery = isAveHomeConfigurationRefused(home)
    && !isAveHomeConfigurationAuthorityAbsent(home)
    && dirname(resolvedPath) === aveHomeConfigurationDirectory(home);
  const admit = recovery ? current : bindAveHomeAuthority(resolvedPath, configurationHomeForFile(path), current);
  return withBoundAtomicWrite(resolvedPath, admit, () => callback(resolvedPath));
}

/** Write inside the owning configuration queue and its bound atomic effect. */
export async function writeOwnerConfigurationFile(path: string, content: string, mode: number): Promise<void> {
  assertBoundAtomicWrite(path);
  const entry = process.platform === "win32" && (process.arch === "x64" || process.arch === "arm64") && getWindowsPathFactsWorkerEntry();
  if (entry) {
    const delegated = writeSealedConfiguration(path, content, mode, entry);
    if (delegated) return delegated;
  }
  if (windowsQueryCore() && configurationHomeForFile(path) && ["settings.json", "policy.json"].includes(basename(path).toLowerCase())) {
    throw new AveHomeConfigurationUntrustedError(path, "Configuration replacement requires a verified boundary");
  }
  await replaceOwnerConfigurationFileIf(path, content, () => true, mode);
}

function regularIdentity(path: string): string | null {
  const file = windowsHandleMetadata(path, true);
  if (!file && !lstatSync(path, { throwIfNoEntry: false })) return null;
  if (!file?.changeTime || file.nlink !== 1n || (file.attributes & 0x410) !== 0) {
    throw new AveHomeConfigurationUntrustedError(path, "Unverified configuration document");
  }
  return `${file.volumeSerial}:${file.fileId}:${file.changeTime}`;
}

function captureSessionAuthority(home: string) {
  const core = windowsQueryCore();
  if (!core) return;
  const seal = getWindowsConfigurationWriteSeal();
  const primary = aveHome();
  if (home.toLowerCase() !== primary.toLowerCase() && home.toLowerCase() !== seal?.home.toLowerCase()) return;
  if (seal?.kind !== "sealed" || seal.home !== home || home !== primary) throw new Error("Unverified session destination");
  const owner = bindOwner();
  const host = ownership.owner;
  const verifyOwner = () => {
    if (!host || host !== ownership.owner) throw new AveHomeConfigurationNotOwnerError();
    const live = getWindowsConfigurationWriteSeal();
    if (core !== windowsQueryCore() || aveHome() !== home || live?.kind !== "sealed" || live.home !== home
      || live.rootIdentity !== seal.rootIdentity || live.sid !== seal.sid) throw new Error("Session owner changed");
  };
  const current = () => {
    verifyOwner();
    owner();
    if (!core.ownsProfile) throw new Error("Session owner changed");
  };
  return { core, seal, current, owner, verifyOwner };
}

function bindSessionAuthority(home: string) {
  const scope = captureSessionAuthority(home);
  if (scope && !scope.core.ownsProfile) throw new Error("Unverified session destination");
  scope?.owner();
  return scope;
}

// A restart can outlast the file lease. Wait without any disk locks, then
// recheck the captured owner and sidecars under the ordinary metadata locks.
export function bindWindowsMetadataOwner(home: string) {
  const scope = captureSessionAuthority(home);
  if (!scope) return;
  const { core, current, verifyOwner } = scope;
  let originals: Map<string, string | null> | undefined;
  return {
    async ready(targets: readonly { targetPath: string }[]) {
      if (core.ownsProfile) return current();
      verifyOwner();
      // Only inspect identities while the original host still holds its reader.
      if (!ownership.owner?.hasProfileReader?.()) scope.owner();
      const epoch = core.profileEpoch;
      if (epoch === undefined) throw new Error("Session owner unavailable");
      originals = new Map(targets.map(({ targetPath }) => [targetPath, regularIdentity(targetPath)]));
      if (!await core.profileRestored() || core.profileEpoch === undefined || core.profileEpoch === epoch) {
        throw new Error("Session owner unavailable");
      }
      current();
    },
    verify() {
      current();
      if (!originals) return;
      for (const [path, original] of originals) {
        if (original !== regularIdentity(path)) throw new Error("Session source changed during recovery");
      }
    },
  };
}

/** Runs a whole save again after its core was lost and replaced. Every identity
 * is bound afresh and the last request is never sent twice: a save that did
 * land is seen on disk. */
export async function withRestoredSessionOwner<T>(home: string, id: string, run: () => Promise<T>): Promise<T> {
  const core = windowsQueryCore();
  if (!core || home !== aveHome()) return run();
  if (!isValidSessionId(id)) throw new Error("Invalid session destination");
  // Reserve the turn before waiting. The file lock alone orders individual
  // attempts, so an interrupted older save could otherwise retry last.
  return withInProcessFileQueue(join(home, "sessions", `${id}.jsonl`), async () => {
    if (!core.ownsProfile && !await core.profileRestored()) throw new Error("Session owner unavailable");
    const current = () => core === windowsQueryCore() && home === aveHome() && core.ownsProfile;
    if (!current()) throw new Error("Session owner changed");
    const epoch = core.profileEpoch;
    try {
      return await run();
    } catch (error) {
      if ((core.ownsProfile && core.profileEpoch === epoch) || !await core.profileRestored() || !current()) throw error;
      return run();
    }
  });
}

/** Main, side and child conversations all use the primary profile's runtime.
 * No selected owner is different from an owner still entering or restoring. */
export function sessionTurnOwnerSignal(): AbortSignal | undefined {
  const core = sessionCore();
  if (!core) return;
  try {
    if (core === windowsQueryCore() && bindSessionAuthority(aveHome())?.core !== core) throw new Error("Unverified profile");
    return AbortSignal.any([core.profileSignal, retainedSessionLock()]);
  } catch { /* Refuse this turn without waiting for a replacement. */ }
  return AbortSignal.abort(new SessionOwnerLostError("Profile owner unavailable"));
}

/** A paused core can resume on keyboard input only under the original host lock. */
export function sessionTurnOwnerPaused(): boolean {
  const core = sessionCore();
  if (!core?.canResumeOnInput) return false;
  try {
    if (core === windowsQueryCore() && captureSessionAuthority(aveHome())?.core !== core) return false;
    return !retainedSessionLock().aborted;
  } catch {
    return false;
  }
}

/** A replacement process may reacquire the profile only while the host
 * retains its original reader. Changing the host ends this lifetime too. */
export function retainedSessionLock(): AbortSignal {
  if (!ownership.owner?.hasProfileReader?.()) throw new Error("Session owner unavailable");
  ownership.turnScope ??= new AbortController();
  return ownership.turnScope.signal;
}

export function sessionTurnPending(sessionId: string): boolean {
  return sessionCore()?.pendingTurnTransfer(sessionId) !== undefined;
}

/** Only an unstarted keyboard send can wait across a writer restart. The
 * original host must have retained the profile reader throughout the gap. */
export async function restoreSessionInputOwner(
  checkInput: () => void, signal?: AbortSignal, pendingSessionId?: string,
): Promise<AbortSignal> {
  const core = sessionCore();
  const epoch = core?.profileEpoch;
  if (!core || epoch === undefined) throw new Error("Session owner unavailable");
  const scope = captureSessionAuthority(aveHome());
  if (core === windowsQueryCore() && scope?.core !== core) throw new Error("Unverified profile");
  const host = retainedSessionLock();
  const live = signal ? AbortSignal.any([host, signal]) : host;
  const check = () => {
    live.throwIfAborted();
    checkInput();
    scope?.verifyOwner();
    if (core !== sessionCore() || !ownership.owner?.hasProfileReader?.()) throw new Error("Session owner unavailable");
  };
  check();
  // Only a fresh input with a live owner can drain a preceding ticket here.
  // The same epoch is valid if that ticket arrived before its deadline.
  const prior = pendingSessionId !== undefined && core.ownsProfile ? core.pendingTurnTransfer(pendingSessionId) : undefined;
  if (prior) {
    await prior;
    check();
  }
  if (!await core.recoverForInput(live, check) || (!prior && core.profileEpoch === epoch) || core.profileEpoch === undefined) {
    throw new Error("Session owner unavailable");
  }
  check();
  scope?.current();
  return AbortSignal.any([core.profileSignal, host]);
}

/** Whether the Rust core is the only writer of this home's conversations. */
export function hasWindowsSessionOwner(home: string): boolean {
  return windowsQueryCore() !== undefined && home === aveHome();
}

export const sessionTurnOwner = Object.freeze({ begin: beginOwnedSessionTurn, signal: sessionTurnOwnerSignal });

function beginOwnedSessionTurn(home: string, sessionId: string, stop?: AbortSignal) {
  const core = sessionCore();
  if (!core) return;
  if (core === windowsQueryCore()) {
    if (!bindSessionAuthority(home)) return;
  } else {
    if (home !== aveHome()) return;
    retainedSessionLock().throwIfAborted();
  }
  if (!isValidSessionId(sessionId)) throw new Error("Invalid session destination");
  return core.beginTurn(sessionId, stop);
}

export function bindWindowsSessionSearch(home: string) {
  const scope = bindSessionAuthority(home);
  if (!scope) return;
  return {
    current: scope.current,
    read: (request: string) => scope.core.searchSessions(request),
    repairStamp: () => regularIdentity(join(home, "sessions", ".search-repair.json")),
    update: (request: string) => scope.core.updateSessionIndex(request),
  };
}

function bindSessionOwner(home: string, sessionId: string, assertWritable: () => void) {
  const scope = bindSessionAuthority(home);
  if (!scope) return;
  if (!isValidSessionId(sessionId) || sessionId.length + ".jsonl".length > 255) throw new Error("Unverified session destination");
  return sessionPublisher(scope, assertWritable);
}

function sessionPublisher(scope: NonNullable<ReturnType<typeof bindSessionAuthority>>, assertWritable?: () => void,
  timeout: number = TOOL_TIMEOUT_POLICY.windowsAclRequestMs) {
  const { core, seal, owner } = scope;
  const { home } = seal;
  const current = () => {
    scope.current();
    assertWritable?.();
  };
  // One fresh no-follow chain per attempt, held through the live grant.
  const publish = (target: string, body: string | Uint8Array, packet: (retry: boolean) => string, stream = false,
    receipt?: (text: string) => void, upload = typeof body === "string" ? body : undefined) => {
    let retry = false;
    const commit = (claim: Int32Array) => guardAtomicWritePhase(target, async () => {
      const message = packet(retry);
      retry = true;
      const expiry = new AbortController();
      let timer: NodeJS.Timeout | undefined;
      const begin = () => {
        timer = setTimeout(() => expiry.abort(new Error("Session write deadline expired")), timeout);
        return performance.now() + timeout;
      };
      try {
        await commitWindowsCoreReplacement(core, message, claim, begin, current, expiry.signal, stream ? upload : undefined, receipt);
      } finally { clearTimeout(timer); }
    });
    // The profile owner retains the no-follow ancestor chain for its entire
    // epoch. Appends pin and validate it again, together with the directory
    // and file ACLs, before and after the grant and through the durable flush.
    const attempt = (claim: Int32Array) => receipt
      ? commit(claim)
      : runAveHomeAuthorityEffect(home, target, () => commit(claim));
    const run = () => withRenameClaim(home, "Session", attempt);
    // An append is not a whole-file replacement. Its authenticated receipt
    // validates the old prefix and the exact extent of newly durable bytes.
    return withBoundAtomicWrite(target, owner, () => receipt ? run() : guardAtomicWriteAsync(target, body, run));
  };
  return { core, seal, current, publish, authority: scope };
}

// Queue before asynchronous lock resolution, and pin the actual directory
// while coordinating the sibling lock. Only the owner can create the target.
function withSessionOwnerLock<T>(path: string, current: () => void, write: (parent: string) => Promise<T>): Promise<T> {
  return withInProcessFileQueue(path, async () => {
    current();
    const directory = dirname(path);
    const parent = journalDirectory(directory);
    const held = parent && acquireWindowsPinnedDirectory(directory, parent);
    if (!held) throw new Error("Unverified session lock directory");
    try {
      return await withAveHomeAuthorityLock(path, () => {
        current();
        if (!held.matches()) throw new Error("Session lock directory changed");
        return write(parent);
      }, { createTarget: false });
    } finally { held.close(); }
  });
}

export function bindWindowsSearchRepair(home: string, prior = "") {
  const authority = bindSessionAuthority(home);
  if (!authority) return;
  const { seal, current, publish } = sessionPublisher(authority);
  const sessions = join(home, "sessions");
  return async () => {
    current();
    const directory = journalDirectory(sessions);
    if (!directory) throw new Error("Unverified search repair directory");
    // An empty proof only creates. A named marker can become a full
    // rebuild only while it is the exact file we inspected.
    const body = "true\n";
    const hash = createHash("sha256").update(body).digest("base64");
    const message = ["search-repair-v1", seal.sid, seal.rootIdentity, directory, prior, String(body.length), hash, body].join("\n");
    await publish(join(sessions, ".search-repair.json"), body, () => message);
    return true;
  };
}

function recoveryProof(first: string, destination: string, before: string | null, original: Uint8Array) {
  const slot = [first, `${first}.2`, `${first}.3`].indexOf(destination) + 1;
  if (!slot || !before) throw new Error("Invalid session recovery destination");
  const prior = regularIdentity(destination);
  const digest = createHash("sha256").update(original).digest("base64");
  return [String(slot), before, prior ?? "", String(original.byteLength), digest];
}

export function bindWindowsSessionRecovery(
  home: string, id: string, kind: "session" | "metadata", writable: () => void,
): RecoveryCopyWriter | undefined {
  const owner = bindSessionOwner(home, id, writable);
  if (!owner) return;
  const { current, seal, publish } = owner;
  const sessions = join(home, "sessions");
  const directory = join(sessions, id);
  const first = join(directory, kind === "session" ? "original.damaged-jsonl" : "record.damaged.bak");
  const source = join(sessions, id + (kind === "session" ? ".jsonl" : ".meta.json"));
  const parent = journalDirectory(sessions);
  const before = regularIdentity(source);
  if (!parent || !before) throw new Error("Unverified recovery source");
  return {
    holdDirectory() {
      current();
      const folder = journalDirectory(directory);
      const held = folder && acquireWindowsPinnedDirectory(directory, folder);
      if (!held) throw new Error("Unverified recovery folder");
      return {
        verify() {
          current();
          if (!held.matches()) throw new Error("Recovery folder changed");
        },
        close: held.close,
      };
    },
    async write(destination, original) {
      current();
      const folder = journalDirectory(directory);
      if (!folder) throw new Error("Unverified recovery folder");
      const proof = recoveryProof(first, destination, before, original);
      const copy = [`${kind}-copy-v1`, seal.sid, seal.rootIdentity, parent, id, folder, ...proof].join("\n");
      await publish(destination, original, () => copy);
    },
  };
}

export function bindWindowsActiveSession(home: string, target: string) {
  const authority = bindSessionAuthority(home);
  if (!authority) return;
  if (target !== join(home, "sessions", ".active-session.json")) throw new Error("Invalid active session destination");
  const { seal, current, publish } = sessionPublisher(authority);
  return (body: string, preserve: (copy: RecoveryCopyWriter) => Promise<void>) => withSessionOwnerLock(target, current, async parent => {
    const before = regularIdentity(target);
    const bytes = Buffer.byteLength(body);
    if (!bytes || bytes > 1024 * 1024) throw new Error("Invalid active session document");
    // Keep the same source stamp from the first inspection through both grants.
    // Only a slot number and the expected digest cross the channel, never the damaged bytes.
    await preserve({
      async write(destination, original) {
        current();
        const proof = recoveryProof(`${target}.damaged.bak`, destination, before, original);
        const copy = ["active-copy-v1", seal.sid, seal.rootIdentity, parent, ...proof].join("\n");
        await publish(destination, original, () => copy);
      },
    });
    current();
    const hash = createHash("sha256").update(body).digest("base64");
    const message = ["active-v1", seal.sid, seal.rootIdentity, parent, before ?? "", String(bytes), hash, body].join("\n");
    await publish(target, body, () => message);
  });
}

type ArchiveMarker = {
  compactNum: number; archive: { source: string; copy: string; end: number }; start: number; length: number; seal: string;
};

export type ArchiveMarkerWriter = (path: string, marker: ArchiveMarker) => Promise<void>;

export function assertHostArchiveWriter() {
  if (windowsQueryCore()) throw new Error("Missing checkpoint owner");
}

export function writeArchiveMarker(path: string, marker: ArchiveMarker, write?: ArchiveMarkerWriter) {
  if (write) return write(path, marker);
  assertHostArchiveWriter();
  return writeAveHomeAuthorityFileAsync(path, JSON.stringify(marker));
}

function markerFields(marker: ArchiveMarker) {
  return [marker.archive.source, marker.archive.copy, marker.archive.end, marker.start, marker.length, marker.seal];
}

/** Keep cleanup on the same owner, including a refusal after the intent landed.
 * A replaced marker belongs to another operation and cannot be rolled back. */
export function bindWindowsDeletionMarker(home: string, sessionId: string) {
  const scope = bindSessionOwner(home, sessionId, () => {});
  if (!scope) return;
  const { seal, current, publish } = scope;
  current();
  const sessions = join(home, "sessions");
  const parent = journalDirectory(sessions);
  if (!parent) throw new Error("Unverified session deletion directory");
  const marker = join(sessions, `.${sessionId}.deleted`);
  const transcript = join(sessions, `${sessionId}.jsonl`);
  let expected = regularIdentity(marker);
  const update = async (operation: "mark" | "clear") => {
    current();
    if (operation === "clear" && !expected) return;
    const message = ["session-marker-v1", seal.sid, seal.rootIdentity, parent, sessionId,
      operation, expected, regularIdentity(transcript)].join("\n");
    await publish(marker, operation === "mark" ? "true\n" : "", () => message);
    if (operation === "mark") {
      current();
      expected = regularIdentity(marker);
      if (!expected) throw new Error("Missing session deletion marker");
    }
  };
  return { mark: () => update("mark"), clear: () => update("clear") };
}

// A crashed checkpoint writer can leave the lease directory beside its
// snapshot. Only the ordinary writer lock may decide whether that lease expired.
function checkpointLeases(folder: string, names: string[]) {
  const files = new Map<string, string>();
  const locks = new Map<string, string>();
  for (const name of names) {
    const path = join(folder, name);
    if (name.endsWith(".lock")) {
      const match = /^([1-9]\d*)\.jsonl\.lock$/u.exec(name);
      if (!match || !Number.isSafeInteger(Number(match[1]))) throw new Error("Unknown checkpoint lease");
      const stamp = journalDirectory(path, true);
      const held = stamp && acquireWindowsPinnedDirectory(path, stamp.slice(0, stamp.lastIndexOf(":")));
      if (!held) throw new Error("Unverified checkpoint lease");
      try {
        if (readdirSync(path).length || !held.matches()) throw new Error("Unverified checkpoint lease");
        locks.set(path, stamp);
      } finally {
        held.close();
      }
    } else {
      // Keep the native allowlist authoritative for regular entries, including
      // staging files left by the same interrupted write.
      const stamp = regularIdentity(path);
      if (!stamp) throw new Error("Checkpoint disappeared");
      files.set(name, stamp);
    }
  }
  return { files, locks };
}

/** A missing file is a precondition, never permission to remove an entry
 * that appears while artifact cleanup is suspended. */
export function bindWindowsSessionDeletion(home: string, sessionId: string) {
  const scope = bindSessionOwner(home, sessionId, () => {});
  if (!scope) return;
  const { seal, current, publish } = scope;
  current();
  const sessions = join(home, "sessions");
  const checkpoints = join(sessions, ".checkpoints");
  const transcript = join(sessions, `${sessionId}.jsonl`);
  const parent = journalDirectory(sessions);
  const directory = journalDirectory(checkpoints);
  if (!parent) throw new Error("Unverified session deletion");
  // Seal the folder before any other artifact cleanup awaits. Absence is a precondition too.
  const checkpointPath = join(checkpoints, sessionId);
  const folder = directory ? journalDirectory(checkpointPath, true) : "";
  const artifacts = join(sessions, sessionId);
  const data = journalDirectory(artifacts, true);
  const sidecars = (root: string, name: string) => {
    const key = journalDirectory(root);
    return [key, key ? journalDirectory(join(root, name), true) : ""];
  };
  const header = ["session-delete-v2", seal.sid, seal.rootIdentity, parent, sessionId,
    regularIdentity(join(sessions, `.${sessionId}.deleted`)), directory,
    directory ? regularIdentity(join(checkpoints, `${sessionId}.transfer`)) : "",
    regularIdentity(join(sessions, `${sessionId}.meta.json`)), regularIdentity(transcript)];
  const sidecarProofs = [data, data ? regularIdentity(join(artifacts, "turn-inflight.json")) : "",
    ...sidecars(join(home, "diff-cache"), sessionId),
    ...sidecars(join(home, "safety-filter"), createHash("sha256").update(sessionId).digest("hex").slice(0, 32))];
  return async () => {
    let expected = folder;
    if (folder) {
      current();
      const held = acquireWindowsPinnedDirectory(checkpointPath, folder.slice(0, folder.lastIndexOf(":")));
      if (!held) throw new Error("Unverified checkpoint directory");
      try {
        const names = readdirSync(checkpointPath);
        if (names.some(name => name.endsWith(".lock"))) {
          const { files, locks } = checkpointLeases(checkpointPath, names);
          if (journalDirectory(checkpointPath, true) !== folder) throw new Error("Checkpoint directory changed");
          for (const [lock, stamp] of locks) {
            const target = lock.slice(0, -".lock".length);
            let prior = stamp;
            const verify = bindAveHomeAuthority(target, home, () => {
              current();
              if (!held.matches()) throw new Error("Checkpoint directory changed");
              // The same lease must survive through the stale check. Once
              // removed, the lock library creates and releases its own lease.
              const now = journalDirectory(lock, true);
              if (prior && now && now !== prior) throw new Error("Checkpoint lease changed");
              if (!now) prior = "";
            });
            await withFileLock(target, async () => { verify(); }, {
              createTarget: false, retries: 0, beforeCoordination: verify,
            });
          }
          // Reclaiming a lease advances the folder clock. Do not adopt any
          // other change across those awaits, including a new snapshot.
          current();
          expected = journalDirectory(checkpointPath, true);
          const remaining = readdirSync(checkpointPath);
          if (!expected || !held.matches() || remaining.length !== files.size
            || remaining.some(name => !files.has(name) || files.get(name) !== regularIdentity(join(checkpointPath, name)))
            || journalDirectory(checkpointPath, true) !== expected) throw new Error("Checkpoint directory changed");
        }
      } finally {
        held.close();
      }
    }
    const message = [...header, expected, ...sidecarProofs].join("\n");
    return publish(transcript, "", () => message);
  };
}

/** Capture the complete destination under its lock before preparing any
 * message artifacts. Only the writer of that generation can publish it. */
export function bindWindowsCheckpointSnapshot(home: string, id: string, number: number, path: string, writable: () => void) {
  const authority = bindSessionAuthority(home);
  if (!authority) return;
  const epoch = authority.core.profileEpoch;
  const scope = sessionPublisher(authority, () => {
    if (epoch === undefined || epoch !== authority.core.profileEpoch) throw new Error("Checkpoint owner changed");
    writable();
  });
  const { seal, publish } = scope;
  const sessions = join(home, "sessions");
  const checkpoints = join(sessions, ".checkpoints");
  const folder = join(checkpoints, id);
  if (!isValidSessionId(id) || !Number.isSafeInteger(number) || number < 1 || path !== join(folder, `${number}.jsonl`)) {
    throw new Error("Invalid checkpoint destination");
  }
  const destination = () => {
    scope.current();
    const parents = checkpointParents(sessions, checkpoints, folder);
    return [parents[0], id, parents[1], parents[2], number, regularIdentity(path) ?? ""].join("\n");
  };
  const expected = destination();
  return (lines: string) => {
    const bytes = Buffer.byteLength(lines);
    const stream = bytes > 1024 * 1024;
    if (!lines.endsWith("\n")) throw new Error("Invalid checkpoint framing");
    const header = [stream ? "snapshot-stream-v1" : "snapshot-v1", seal.sid, seal.rootIdentity, expected,
      bytes, createHash("sha256").update(lines).digest("base64")].join("\n");
    return publish(path, lines, () => {
      if (expected !== destination()) throw new Error("Checkpoint changed during preparation");
      return stream ? header : `${header}\n${lines}`;
    }, stream);
  };
}

function checkpointParents(sessions: string, checkpoints: string, folder: string): string[] {
  const identities = [sessions, checkpoints, folder].map(path => journalDirectory(path));
  if (identities.some(item => !item)) throw new Error("Unverified checkpoint identity");
  return identities;
}

/** Seal the exact target before any asynchronous metadata write. A retry
 * cannot adopt a different snapshot or an updated recovery record. */
export function bindWindowsCheckpointRetirement(home: string, sessionId: string, writable: () => void) {
  const scope = bindSessionOwner(home, sessionId, writable);
  if (!scope) return;
  const { current, seal, publish } = scope;
  const sessions = join(home, "sessions");
  const checkpoints = join(sessions, ".checkpoints");
  const folder = join(checkpoints, sessionId);
  const parents = () => checkpointParents(sessions, checkpoints, folder);
  const publishMarker: ArchiveMarkerWriter = (target, marker) => {
    current();
    const number = marker.compactNum;
    const transfer = target === join(checkpoints, `${sessionId}.transfer`);
    if ((!transfer && target !== join(folder, "history-pending.json")) || !Number.isSafeInteger(number) || number < 1) {
      throw new Error("Invalid checkpoint destination");
    }
    const [parent, root, child] = parents();
    const before = regularIdentity(target);
    const live = regularIdentity(join(sessions, `${sessionId}.jsonl`));
    const snapshot = regularIdentity(join(folder, `${number}.jsonl`));
    if (!live || (transfer ? before || snapshot : !snapshot)) throw new Error("Unverified archive source");
    const body = JSON.stringify(marker);
    const message = ["checkpoint-publish-v1", seal.sid, seal.rootIdentity, parent, sessionId, root, child,
      transfer ? "transfer" : "pending", number, before ?? "", createHash("sha256").update(body).digest("hex"),
      ...markerFields(marker), live, snapshot ?? ""].join("\n");
    return publish(target, body, () => message);
  };
  const retire = (kind: "snapshot" | "pending" | "transfer", number: number, marker?: ArchiveMarker) => {
    current();
    if (!Number.isSafeInteger(number) || number < 1 || (kind === "snapshot" ? marker !== undefined : marker?.compactNum !== number)) {
      throw new Error("Invalid checkpoint identity");
    }
    const target = kind === "transfer" ? join(checkpoints, `${sessionId}.transfer`)
      : join(folder, kind === "pending" ? "history-pending.json" : `${number}.jsonl`);
    const before = regularIdentity(target);
    if (!before && kind === "snapshot") return async () => {};
    if (!before) throw new Error("Unverified checkpoint identity");
    const [parent, root, child] = parents();
    const fields = ["checkpoint-retire-v1", seal.sid, seal.rootIdentity, parent, sessionId, root, child, kind, number, before];
    const proof = marker ? [createHash("sha256").update(JSON.stringify(marker)).digest("base64"), ...markerFields(marker)] : [""];
    const message = [...fields, ...proof].join("\n");
    return () => publish(target, "", () => message);
  };
  // No caller-selected paths. An unsupported link is the only native response
  // that allows a copy. Denials and missing acknowledgements stop the transfer.
  const transfer = async (kind: "link" | "rollback" | "copy", number: number, version: BigIntStats,
    marker?: ArchiveMarker, validate?: () => void) => {
    current();
    if (!Number.isSafeInteger(number) || number < 1 || (kind === "copy" ? marker !== undefined : marker?.compactNum !== number)) {
      throw new Error("Invalid archive identity");
    }
    const [parent, root, child] = parents();
    const source = join(sessions, `${sessionId}.jsonl`);
    const { stat, identity } = appendSnapshot(source, kind === "rollback" ? 2n : 1n);
    if (stat.dev !== version.dev || stat.ino !== version.ino || stat.size !== version.size
      || stat.mtimeNs !== version.mtimeNs || stat.ctimeNs !== version.ctimeNs || stat.nlink !== version.nlink) {
      throw new Error("Archive source changed");
    }
    const intent = marker ? regularIdentity(join(checkpoints, `${sessionId}.transfer`)) : "";
    if (marker && !intent) throw new Error("Missing archive intent");
    const message = ["archive-v1", seal.sid, seal.rootIdentity, parent, sessionId, root, child, kind, number, identity,
      stat.size, intent, ...(marker ? markerFields(marker) : [])].join("\n");
    const worker = sessionPublisher(scope.authority, () => {
      writable();
      validate?.();
    }, kind === "copy" ? TOOL_TIMEOUT_POLICY.workloadBrokerFileOperationMs : TOOL_TIMEOUT_POLICY.windowsAclRequestMs);
    let supported = true;
    await worker.publish(join(folder, `${number}.jsonl`), "", () => message, false, receipt => {
      current();
      if (kind === "link" && receipt === "archive-unsupported") supported = false;
      else if (receipt !== ({ link: "archive-linked", rollback: "archive-rolled-back", copy: "archive-copied" })[kind]) {
        throw new Error("Invalid archive acknowledgement");
      }
    });
    return supported;
  };
  return Object.assign(retire, { publishMarker, transfer });
}

export function bindWindowsSessionTouch(home: string, sessionId: string, target: string, writable: () => void) {
  const scope = bindSessionOwner(home, sessionId, writable);
  if (!scope) return;
  if (target !== join(home, "sessions", `${sessionId}.jsonl`)) throw new Error("Invalid session touch destination");
  const { seal, current, publish } = scope;
  return (bump: boolean, withBump: (write: () => Promise<boolean>) => Promise<boolean>) => withSessionOwnerLock(target, current, parent => {
    const before = regularIdentity(target);
    const message = ["touch-v1", seal.sid, seal.rootIdentity, parent, sessionId, before ?? "", bump ? "bump" : "ensure"].join("\n");
    const write = async () => {
      await publish(target, "", () => message);
      return before === null;
    };
    return bump && before !== null ? withBump(write) : write();
  });
}

function appendSnapshot(path: string, links = 1n) {
  const file = windowsHandleMetadata(path, true);
  const stat = lstatSync(path, { bigint: true });
  // Match libuv's BigIntStats to the exact NTFS observation, including its
  // change clock. A same-size rewrite with restored mtime is not a prefix.
  if (!file?.changeTime || (file.attributes & 0x410) || file.nlink !== links
    || !stat.isFile() || stat.nlink !== links || stat.ino !== file.ino || stat.dev !== file.dev
    || stat.size !== file.size || stat.ctimeNs !== (BigInt(file.changeTime) - 116444736000000000n) * 100n) {
    throw new Error("Unverified session append source");
  }
  return { stat, identity: `${windowsObjectKey(file)}:${file.changeTime}` };
}

export function bindWindowsSessionAppend(home: string, sessionId: string, target: string, writable: () => void) {
  const scope = bindSessionOwner(home, sessionId, writable);
  if (!scope) return;
  const { seal, current, publish } = scope;
  if (target !== join(home, "sessions", `${sessionId}.jsonl`)) throw new Error("Invalid session append destination");
  return async (body: string, accepts: (before: BigIntStats) => boolean) => {
    current();
    const parent = journalDirectory(dirname(target));
    const before = appendSnapshot(target);
    if (!parent || !accepts(before.stat)) throw new Error("Session source changed before append");
    const bytes = Buffer.byteLength(body);
    if (!bytes || bytes > 32 * 1024 * 1024 || !body.endsWith("\n")) throw new Error("Invalid append framing");
    const stream = bytes > 1024 * 1024;
    const hash = createHash("sha256").update(body).digest("base64");
    const header = [stream ? "append-stream-v1" : "append-v1", seal.sid, seal.rootIdentity, parent, sessionId,
      before.identity, String(before.stat.size), String(bytes), hash].join("\n");
    let receipt: BigIntStats | undefined;
    await publish(target, body, () => stream ? header : `${header}\n${body}`, stream, text => {
      const after = appendSnapshot(target);
      const lf = text.endsWith("\n1");
      const size = before.stat.size + BigInt(bytes + Number(lf));
      if (receipt || after.stat.dev !== before.stat.dev || after.stat.ino !== before.stat.ino || after.stat.size !== size
        || text !== `${after.identity}\n${size}\n${Number(lf)}`) throw new Error("Invalid session append receipt");
      receipt = after.stat;
    });
    if (!receipt) throw new Error("Missing append evidence");
    return { before: before.stat, after: receipt };
  };
}

function journalDirectory(path: string, withClock = false): string {
  const item = windowsHandleMetadata(path, withClock);
  if (!item && !lstatSync(path, { throwIfNoEntry: false })) return "";
  if (!item || (item.attributes & 0x410) !== 0x10 || (withClock && !item.changeTime)) throw new Error("Unverified journal directory");
  return withClock ? `${windowsObjectKey(item)}:${item.changeTime}` : windowsObjectKey(item);
}

/** The result text and its recovery metadata must spend one grant. The core
 * derives both leaves from the opaque tool id and checks their pinned parents. */
export function bindWindowsToolResult(home: string, id: string, writable: () => void) {
  const scope = bindSessionOwner(home, id, writable);
  if (!scope) return;
  const { current, seal, publish } = scope;
  const sessions = join(home, "sessions");
  const folder = join(sessions, id);
  const results = join(folder, "tool-results");
  return (key: string, content: string, metadata: string, hash: string) => {
    current();
    if (!/^[a-f0-9]{32}$/u.test(key) || !/^[a-f0-9]{64}$/u.test(hash)) throw new Error("Invalid tool result identity");
    const text = join(results, `${key}.txt`);
    const meta = join(results, `${key}.json`);
    const parent = journalDirectory(sessions);
    if (!parent) throw new Error("Missing tool result root");
    let session = journalDirectory(folder);
    let directory = session ? journalDirectory(results) : "";
    const destination = (path: string) => directory ? regularIdentity(path) ?? "" : "";
    const identities = [destination(text), destination(meta), destination(`${text}.${hash}.pending`)];
    const size = String(Buffer.byteLength(content));
    const metadataHash = createHash("sha256").update(metadata).digest("hex");
    const packet = (retry: boolean) => {
      if (retry && !session) session = journalDirectory(folder);
      if (retry && !directory && session) directory = journalDirectory(results);
      return ["tool-result-v1", seal.sid, seal.rootIdentity, parent, id, session, directory, key, ...identities,
        size, hash, metadataHash].join("\n");
    };
    return withBoundAtomicWrite(meta, current, () => guardAtomicWriteAsync(meta, metadata, () =>
      publish(text, content, packet, true, undefined, content + metadata)));
  };
}

/** Names the exact journal a load has folded, only while a core retires journals. */
export function windowsJournalIdentity(home: string, id: string): string | undefined {
  if (!hasWindowsSessionOwner(home)) return;
  try { return regularIdentity(join(home, "sessions", id, "turn-inflight.json")) ?? undefined; } catch { return; }
}

/** Capture the exact sidecar before saving. A new turn cannot inherit an
 * earlier turn's permission to retire, even if both use the same session ID. */
export function bindWindowsJournal(home: string, id: string, writable: () => void) {
  const scope = bindSessionOwner(home, id, writable);
  if (!scope) return;
  const { core, seal, current, publish } = scope;
  current();
  const sessions = join(home, "sessions");
  const directory = join(sessions, id);
  const path = join(directory, "turn-inflight.json");
  const parent = journalDirectory(sessions);
  let folder = journalDirectory(directory);
  const file = folder ? regularIdentity(path) ?? "" : "";
  if (!parent) throw new Error("Missing journal root");
  const fields = () => [seal.sid, seal.rootIdentity, parent, id, folder, file];
  return {
    identity: file,
    write(body: string, createOnly: boolean) {
      if (createOnly && file) throw new Error("An earlier journal still needs recovery");
      const size = Buffer.byteLength(body);
      const stream = size > 1024 * 1024;
      if (size > 32 * 1024 * 1024) throw new Error("Journal exceeds recovery limit");
      const hash = createHash("sha256").update(body).digest("base64");
      return publish(path, body, retry => {
        // A declined initial creation can leave a new empty private folder.
        // Never adopt a new file identity on retry.
        if (retry && !folder) folder = journalDirectory(directory);
        const header = [stream ? "journal-stream-v1" : "journal-v1", ...fields(), String(size), hash].join("\n");
        return stream ? header : `${header}\n${body}`;
      }, stream);
    },
    /** Only "retire" has to find the turn in the transcript. A save of the history
     * that folded this exact journal has dealt with it, and a new turn sets it aside. */
    async retire(folded?: string) {
      return this.settle(file && file === folded ? "folded" : "retire");
    },
    async settle(kind: "retire" | "folded" | "aside") {
      if (!file) return false;
      current();
      const transcript = regularIdentity(join(sessions, `${id}.jsonl`));
      if (!transcript) return false;
      const message = [`journal-${kind}-v1`, ...fields(), transcript].join("\n");
      const status = await runAveHomeAuthorityEffect(home, path, () =>
        core.settleJournal(message, current, TOOL_TIMEOUT_POLICY.windowsAclRequestMs));
      return status === "retired";
    },
  };
}

/** Capture identities under the transcript lock before reading schedules or
 * preparing artifacts. A different document must never inherit this grant. */
export function bindWindowsSessionWrite(home: string, sessionId: string, targetPath: string,
  assertWritable: () => void, archiveNumber?: number) {
  return bindSessionReplacement(home, sessionId, targetPath, assertWritable, { kind: "session", archiveNumber });
}

export function bindWindowsMetadataWrite(home: string, sessionId: string, targetPath: string, assertWritable: () => void) {
  return bindSessionReplacement(home, sessionId, targetPath, assertWritable, { kind: "metadata" })?.replace;
}

function bindSessionReplacement(home: string, sessionId: string, targetPath: string, assertWritable: () => void,
  document: { kind: "session"; archiveNumber?: number } | { kind: "metadata" }) {
  const scope = bindSessionOwner(home, sessionId, assertWritable);
  if (!scope) return;
  const { seal, current, publish } = scope;
  const archiveNumber = document.kind === "session" ? document.archiveNumber : undefined;
  const name = sessionId + (document.kind === "session" ? ".jsonl" : ".meta.json");
  if (name.length > 255 || targetPath !== join(home, "sessions", name)) throw new Error("Unverified session destination");
  const stamp = () => {
    const directory = windowsHandleMetadata(dirname(targetPath));
    if (!directory || (directory.attributes & 0x410) !== 0x10) throw new Error("Unverified sessions directory");
    const file = windowsHandleMetadata(targetPath, true);
    if (file ? !file.changeTime || file.nlink !== (archiveNumber === undefined ? 1n : 2n) || (file.attributes & 0x410) !== 0
      : archiveNumber !== undefined || lstatSync(targetPath, { throwIfNoEntry: false })) throw new Error("Unverified session transcript");
    let target = file ? `${windowsObjectKey(file)}:${file.changeTime}` : "";
    // Only archiveAndPublish can bind a verified two-name transcript. Never
    // infer this exception from link count or a checkpoint found on disk.
    if (archiveNumber !== undefined) {
      if (!file || !Number.isSafeInteger(archiveNumber) || archiveNumber < 1) throw new Error("Invalid checkpoint number");
      const root = join(dirname(targetPath), ".checkpoints");
      const folder = join(root, sessionId);
      for (const path of [root, folder]) {
        const dir = windowsHandleMetadata(path);
        if (!dir || (dir.attributes & 0x410) !== 0x10) throw new Error("Unverified checkpoint directory");
      }
      const copy = windowsHandleMetadata(join(folder, `${archiveNumber}.jsonl`), true);
      if (copy?.nlink !== 2n || (copy.attributes & 0x410) !== 0 || windowsObjectKey(copy) !== windowsObjectKey(file)
        || copy.changeTime !== file.changeTime || copy.size !== file.size) throw new Error("Unverified archive pair");
      target += `@${archiveNumber}`;
    }
    return { directory: windowsObjectKey(directory), target };
  };
  const expected = stamp();
  const verifyUnchanged = () => {
    current();
    const actual = stamp();
    if (actual.directory !== expected.directory || actual.target !== expected.target) throw new Error("Session source changed during sync");
  };
  const replace = (lines: string) => {
    const bytes = Buffer.byteLength(lines);
    const stream = bytes > 1024 * 1024;
    if (stream) verifyUnchanged();
    else current();
    if (!bytes || (document.kind === "session" && !lines.endsWith("\n"))) throw new Error("Invalid transcript framing");
    if (document.kind === "metadata" && bytes > 32 * 1024 * 1024) throw new Error("Session metadata too large");
    const header = [document.kind + (stream ? "-stream-v1" : "-v1"), seal.sid, seal.rootIdentity, expected.directory, sessionId, expected.target,
      String(bytes), createHash("sha256").update(lines).digest("base64")].join("\n");
    const message = stream ? header : `${header}\n${lines}`;
    const write = () => publish(targetPath, lines, () => message, stream);
    if (document.kind !== "metadata") return write();
    const epoch = scope.core.profileEpoch;
    return write().catch(async (error: unknown) => {
      // withRenameClaim turns any lost post-grant receipt into AVE_RENAME_UNCONFIRMED.
      // Reprepare only a pre-grant peer loss while the metadata lock is still held.
      if (!(error instanceof CoreProtocolError) || error.code !== "peer-lost" || epoch === undefined
        || !await scope.core.profileRestored() || scope.core.profileEpoch === epoch) throw error;
      verifyUnchanged();
      await write();
    });
  };
  return { verifyUnchanged, replace };
}

/** Capture the exact permissions document under its store lock before reading
 * it. The owner must still be current after mutation, staging and native preparation. */
export function bindWindowsPermissionsWrite(target: string) {
  const entry = getWindowsPathFactsWorkerEntry();
  const seal = getWindowsConfigurationWriteSeal();
  const core = windowsQueryCore();
  if (!entry || seal?.kind !== "sealed") {
    if (core) throw new AveHomeConfigurationUntrustedError(target, "Permissions replacement requires a verified root");
    return;
  }
  const { home, rootIdentity: homeIdentity, sid } = seal;
  if (target !== join(home, "permissions.json")) throw new AveHomeConfigurationUntrustedError(target, "Invalid permissions destination");
  const owner = bindOwner();
  owner();
  const targetIdentity = regularIdentity(target);
  return (content: string, approval: () => void) => {
    const current = () => {
      owner();
      approval();
      if (core !== windowsQueryCore()) throw new AveHomeConfigurationNotOwnerError();
    };
    current();
    const document = { home, homeIdentity, sid, target, targetIdentity, content };
    return withBoundAtomicWrite(target, bindAveHomeAuthority(target, home, owner), () => {
      if (core && fitsNativePermissionsWrite(content)) {
        // Persist intent before the core creates its private stage. Each
        // retry gets a fresh admission check and a separate one-shot claim.
        return guardAtomicWriteAsync(target, content, () =>
          commitSealedRename({ ...document, nativePermissions: true }, "sealed", entry, current));
      }
      return writeUtf8FileAtomicWithOwnedRename(target, content, 0o600, (stagePath, expected) =>
        commitSealedRename({ ...document, stagePath, expected }, "sealed", entry, current));
    });
  };
}

function commitSealedRename(input: WindowsConfigurationReplacement,
  kind: "sealed" | "committed", entry: string, owner: () => void): Promise<void> {
  const { home, homeIdentity, target, sid } = input;
  const assertCurrent = () => {
    owner();
    const current = getWindowsConfigurationWriteSeal();
    if (current?.home !== home || current.kind !== kind
      || (current.kind === "sealed" && (current.rootIdentity !== homeIdentity || current.sid !== sid))) throw new AveHomeConfigurationNotOwnerError();
  };
  return withRenameClaim(home, "Configuration", claim =>
    withWindowsPathInspection(async () => {
      const request = guardAtomicWritePhase(target, () =>
        renameWindowsConfiguration({ ...input, claim, deadline: performance.now() + TOOL_TIMEOUT_POLICY.windowsAclRequestMs }));
      if (!request) throw new Error("Configuration actor unavailable");
      await request;
      if (Atomics.load(claim, 0) !== 3) throw new Error("Missing configuration commit");
    }, { assertCurrent, entry }));
}

function withRenameClaim(home: string, kind: "Configuration" | "Session", attempt: (claim: Int32Array) => Promise<void>): Promise<void> {
  return retryOnFileLock(async () => {
    const claim = new Int32Array(new SharedArrayBuffer(4));
    const release = trackWindowsConfigurationRename(home, claim);
    try {
      await attempt(claim);
    } catch (cause) {
      const state = Atomics.compareExchange(claim, 0, 0, 2);
      if (state === 3) return;
      if (state === 1) throw Object.assign(new Error(`${kind} commit unconfirmed`, { cause }), { code: "AVE_RENAME_UNCONFIRMED" });
      // Only a failed rename itself may request a lock retry. Preserve authority
      // errors, which callers distinguish from an interrupted transport.
      if (state === 4 || !isTransientFsLockError(cause)) throw cause;
      throw new Error(`${kind} commit was not admitted`, { cause });
    } finally { release(); }
  }, SYNC_UI_BLOCKING_ATTEMPTS);
}

/** The actor supports settings and policy in a protected NTFS directory.
 * Predicate-bearing writes stay in the owner's turn. Once dispatched there is
 * no local fallback, even on transport failure or an ambiguous commit. */
function writeSealedConfiguration(target: string, content: string, mode: number, entry: string): Promise<void> | undefined {
  const seal = getWindowsConfigurationWriteSeal();
  if (!seal || !["settings.json", "policy.json"].includes(basename(target))) return;
  const { home } = seal;
  const directory = join(home, AVE_HOME_CONFIGURATION_DIRECTORY);
  if (target !== join(directory, basename(target))) return;
  const affected = [...windowsReadCertificates.values()].filter(item => item.root === home && item.directory === directory);
  const [boundary] = affected;
  if (!boundary?.privateSid) return;
  const sid = boundary.privateSid;
  const [root, config] = boundary.directories;
  if (!root || !config || root.fileSystemName !== "NTFS" || config.fileSystemName !== "NTFS"
    || !root.changeTime) return;
  const homeIdentity = windowsObjectKey(root);
  if (seal.kind === "sealed" && (seal.rootIdentity !== homeIdentity || seal.sid !== sid)) throw new AveHomeConfigurationNotOwnerError();
  const configIdentity = windowsObjectKey(config);
  const rootClock = root.changeTime;
  const targetIdentity = regularIdentity(target);
  const committedMarkerIdentity = seal.kind === "committed" ? regularIdentity(join(directory, AVE_HOME_CONFIGURATION_MARKER)) : undefined;
  if (committedMarkerIdentity === null) throw new AveHomeConfigurationUntrustedError(home, "Missing configuration marker");
  // A refused home cannot protect the stage. Hold the independently verified
  // directory, including every ancestor, from creation through worker exit.
  const held = seal.kind === "committed" ? acquireWindowsHomeRoot(directory, configIdentity, sid) : undefined;
  if (seal.kind === "committed" && !held) throw new AveHomeConfigurationUntrustedError(home, "Configuration directory changed");
  const owner = bindOwner();
  const write = writeUtf8FileAtomicWithOwnedRename(target, content, mode, async (stagePath, expected) => {
    const directoryClock = boundary.directories[1]?.changeTime;
    if (!directoryClock || !verifyMutationBoundary(directory, affected, "before")) throw new AveHomeConfigurationUntrustedError(home, "Configuration directory changed");
    try {
      await commitSealedRename({ home, homeIdentity, sid, rootClock, configIdentity, directoryClock, committedMarkerIdentity,
        stagePath, expected, content, target, targetIdentity }, seal.kind, entry, owner);
    } finally {
      // Never advance a cached permission across an asynchronous effect.
      for (const item of affected) windowsReadCertificates.delete(item.key);
    }
  });
  if (!held) return write;
  return write.then(() => {
    try { held.close(); }
    catch (cause) {
      throw Object.assign(new Error("Committed configuration handle cleanup failed", { cause }), { committed: true });
    }
  }, error => {
    try { held.close(); } catch { /* Preserve the original failure or unknown commit outcome. */ }
    throw error;
  });
}

export function replaceOwnerConfigurationFileIf(path: string, content: string, current: () => boolean, mode: number): Promise<boolean> {
  assertBoundAtomicWrite(path);
  const owner = bindOwner();
  const profile = currentProfile(path);
  let retry = false;
  return replaceUtf8FileAtomicIf(path, content, () => {
    owner();
    // The queue verified the initial boundary. A lock delay allows it to change.
    if (!profile && retry) verifyWriteBoundary(writeHome(path), path);
    retry = true;
    if (!current()) return false;
    owner();
    profile?.assertUnchanged();
    return true;
  }, mode, undefined, profile?.committed);
}

export function withAveHomeConfigurationMigration<T>(home: string, callback: () => T): T {
  assertOwner();
  if (busyHomes.has(homeKey(home))) throw new AveHomeConfigurationUntrustedError(home, "Configuration mutation is in progress");
  return callback();
}

export function withAveHomeConfigurationMigrationAsync<T>(home: string, callback: (owner: () => void) => Promise<T>): Promise<T> {
  return withAveHomeConfigurationMigration(home, () => queueConfigurationMutation(home, callback));
}

export function tryWithAveHomeConfigurationWrite(path: string, callback: (path: string) => void): boolean {
  if (!isAveHomeConfigurationOwner()) return false;
  const home = writeHome(path);
  if (busyHomes.has(homeKey(home))) return false;
  verifyWriteBoundary(home, path);
  let active = true;
  try {
    withDirectoryMutationObserver((directory) => active ? observeOwnerDirectoryMutation(directory) : () => {},
      () => withConfigurationEffects(home, path, callback));
  } finally { active = false; }
  return true;
}

export async function withAveHomeConfigurationWrite<T>(path: string, callback: (path: string) => Promise<T>): Promise<T> {
  const home = writeHome(path);
  return queueConfigurationMutation(home, async owner => {
    const refusal = aveHomeRefusalReason(home);
    let active = true;
    const current = () => {
      if (!active) throw new AveHomeConfigurationNotOwnerError();
      owner();
      if (aveHomeRefusalReason(home) !== refusal) throw new AveHomeConfigurationRefusedWriteError(path);
    };
    try {
      // Electron userData may be separate from Ave home. It owns its own
      // document, never a home marker, configuration directory or manifest.
      if (process.platform === "win32" && !refusal && basename(path) === "ave-secrets.json"
        && configurationHomeForFile(path) === undefined && homeKey(home) !== homeKey(aveHome())) {
        return await withProfileSecret(home, resolve(path), callback, current);
      }
      if (refusal === "permissions" && process.platform === "win32") await resolveRefusedConfigurationForWrite(home, current);
      current();
      const inspection = verifyWriteBoundary(home, path, target => inspectWriteBoundary(home, path, target, current));
      if (inspection) await inspection;
      current();
      return await withDirectoryMutationObserver((directory) => active ? observeOwnerDirectoryMutation(directory) : () => {},
        () => withConfigurationEffects(home, path, callback, current));
    } finally {
      active = false;
      revokeWindowsConfigurationRenames(home);
    }
  });
}

interface ProfileWrite {
  readonly path: string;
  verify(): void;
  assertUnchanged(): void;
  committed(): void;
}
const profileWrites = new AsyncLocalStorage<ProfileWrite>();

function currentProfile(path: string) {
  const scope = profileWrites.getStore();
  return scope?.path === path ? scope : undefined;
}

/** The profile queue owns the whole transaction. Inventory may yield before
 * admission; each effect still checks the host lock, the Ave home seal and
 * the live, non-delete-shared profile chain in the same turn as the effect.
 * Never transport secret bytes or defer the committed-key invalidation. */
async function withProfileSecret<T>(directory: string, path: string, callback: (path: string) => Promise<T>,
  owner: () => void): Promise<T> {
  const boundary = await withWindowsPathInspection(
    () => runChecksAsync(windowsReadBoundary(path, { present: false }, false)),
    { assertCurrent: owner, reuseInventory: true },
  );
  owner();
  const [root] = boundary.directories;
  const { file } = boundary;
  const refuse = (): never => { throw new AveHomeConfigurationUntrustedError(path, "Profile document or directory changed"); };
  if (!root || boundary.root !== directory || boundary.directory !== directory || boundary.protectedDirectory
    || configurationHomeForFile(path) !== undefined || !admitWindowsReparse(file, "evidence")
    || file.exists === null || file.directory) return refuse();
  const held = acquireWindowsPinnedDirectory(directory, windowsObjectKey(root));
  if (!held) return refuse();
  let published = false;
  let result: T;
  try {
    // A rename between inventory and admission can put the same directory
    // beneath different parents. Match every ID while the whole chain is held.
    const chain = [...root.ancestors, root];
    const names = windowsConfigurationDirectoryEntries(directory, root, false);
    if (names.some(({ path: name }, index) => {
      const captured = chain[index];
      const named = windowsHandleMetadata(name);
      return !captured || !named || (named.attributes & 0x410) !== 0x10
        || named.volumeSerial !== captured.volumeSerial || named.fileId !== captured.fileId;
    })) return refuse();
    const expected = file.exists ? `${windowsObjectKey(file)}:${file.changeTime}` : null;
    const verify = () => {
      owner();
      if (!held.matches() || configurationHomeForFile(path) !== undefined) refuse();
    };
    const scope: ProfileWrite = {
      path, verify,
      assertUnchanged() {
        verify();
        if (published || regularIdentity(path) !== expected) refuse();
      },
      committed() {
        windowsReadCertificates.delete(boundary.key);
        published = true;
      },
    };
    scope.assertUnchanged();
    result = await profileWrites.run(scope, () => withDirectoryMutationObserver(changed => {
      if (changed !== directory) return observeOwnerDirectoryMutation(changed);
      verify();
      return verify;
    }, () => withConfigurationEffects(directory, path, callback, verify)));
    if (published) {
      // The commit and invalidation callback already ran. Refresh the optional
      // read certificate only from a fresh observation, never from old bytes.
      try {
        const [row] = await withWindowsPathInspection(() => pinWindowsBootPaths([path]), { assertCurrent: verify, reuseInventory: true });
        verify();
        if (row?.exists && !row.directory && admitWindowsReparse(row, "evidence")
          && regularIdentity(path) === `${windowsObjectKey(row)}:${row.changeTime}`) {
          windowsReadCertificates.set(boundary.key, { ...boundary, file: row });
        }
      } catch { windowsReadCertificates.delete(boundary.key); }
    }
  } catch (error) {
    try { held.close(); } catch { /* Preserve the operation's exact failure or committed status. */ }
    throw error;
  }
  try { held.close(); }
  catch (cause) {
    if (!published) throw cause;
    throw Object.assign(new Error("Committed profile handle cleanup failed", { cause }), { committed: true });
  }
  return result;
}

async function queueConfigurationMutation<T>(home: string, callback: (owner: () => void) => Promise<T>): Promise<T> {
  const owner = bindOwner();
  owner();
  const key = homeKey(home);
  busyHomes.set(key, (busyHomes.get(key) ?? 0) + 1);
  try {
    let queue = ownership.queues.get(key);
    if (queue === undefined) { queue = createSerialQueue(); ownership.queues.set(key, queue); }
    return await queue(async () => {
      owner();
      return callback(owner);
    });
  } finally {
    const remaining = busyHomes.get(key)! - 1;
    if (remaining === 0) busyHomes.delete(key); else busyHomes.set(key, remaining);
  }
}

/** The trust manifest's path in a home: always inside `config/`, never at the root. */
export function aveHomeTrustManifestPath(home: string): string {
  return join(resolve(home), AVE_HOME_CONFIGURATION_DIRECTORY, AVE_HOME_TRUST_MANIFEST);
}

/**
 * The trust manifest's bytes, read on the verified `config/` boundary; undefined when the home is refused, has not committed
 * `config/` (a manifest in an uncommitted `config/` is never adopted, R3), or has no manifest yet.
 */
export function* readAveHomeTrustManifestBytes(home: string): Checks<Buffer | undefined> {
  const path = aveHomeTrustManifestPath(home);
  try {
    if (isAveHomeConfigurationRefused(home)) return undefined;
    if (aveHomeConfigurationDirectory(home) !== dirname(path)) return undefined;
    // A Windows boundary inventory already reports absence and rejects links.
    // Keep that proof for creation of a missing manifest on this same boot.
    if (process.platform !== "win32" && !(yield* entryChecks(path))) return undefined;
    return yield* readOpenedFile(path, { present: false });
  } catch (error) {
    if (error instanceof AveHomeConfigurationUntrustedError) throw error;
    throw new AveHomeConfigurationUntrustedError(path, (error as Error).message);
  }
}

/**
 * Replace the trust manifest. Only the host-instance lock owner writes it, only into a committed and verified `config/`, and the
 * write is synchronous so a recorded input write can stage its intent before its own bytes land.
 */
export function writeAveHomeTrustManifestSync(home: string, content: string): void {
  const path = verifiedManifestDestination(home);
  verifyWriteBoundary(home, path);
  commitTrustManifest(home, path, content);
}

function verifiedManifestDestination(home: string): string {
  assertOwner();
  const path = aveHomeTrustManifestPath(home);
  if (isAveHomeConfigurationRefused(home)) throw new AveHomeConfigurationRefusedWriteError(path, "record the review of your Ave folder");
  if (aveHomeConfigurationDirectory(home) !== dirname(path)) throw new AveHomeConfigurationUntrustedError(path, "Configuration directory is not committed");
  return path;
}

function inspectManifestWrite(home: string, owner: () => void) {
  owner();
  const path = verifiedManifestDestination(home);
  const pending = verifyWriteBoundary(home, path, target => inspectWriteBoundary(home, path, target, owner));
  return { path, pending };
}

/** Resolve a cold boundary before entering a synchronous batch. There is no
 * transferable authorization: each intent still verifies its own destination. */
export function withPreparedAveHomeTrustBatch<T>(home: string, run: () => T): T | Promise<T> {
  const owner = bindOwner();
  const { pending, path } = inspectManifestWrite(home, owner);
  if (!pending) return run();
  return pending.then(() => {
    owner();
    if (isAveHomeConfigurationRefused(home)) throw new AveHomeConfigurationRefusedWriteError(path);
    return run();
  });
}

/** Prepare before staging an intent. The callback must compose the current state and
 * publish it in this turn. The publisher cannot be retained or reused. */
export function withAveHomeTrustPublication<T>(
  home: string,
  stage: (publish: (content: string) => void, resumed: boolean, owner: () => void) => T,
): T | Promise<T> {
  const owner = bindOwner();
  const run = (path: string, resumed: boolean) => {
    owner();
    let available = true;
    try {
      return stage(content => {
        if (!available) throw new AveHomeConfigurationNotOwnerError();
        available = false;
        owner();
        if (isAveHomeConfigurationRefused(home)) throw new AveHomeConfigurationRefusedWriteError(path);
        commitTrustManifest(home, path, content);
      }, resumed, owner);
    } finally { available = false; }
  };
  const attempt = (retry: boolean) => {
    const { path, pending } = inspectManifestWrite(home, owner);
    return pending ? pending.then(() => run(path, true)) : run(path, retry);
  };
  const afterFailure = (error: unknown) => {
    if (isCommittedAtomicWriteError(error)) throw error;
    // Include the immediate attempt in the lock budget, without suspending a warm publication.
    let first = true;
    return retryOnFileLock(async () => {
      if (first) { first = false; throw error; }
      return attempt(true);
    });
  };
  try {
    const result = attempt(false);
    return result instanceof Promise ? result.catch(afterFailure) : result;
  } catch (error) { return afterFailure(error); }
}

function commitTrustManifest(home: string, path: string, content: string): void {
  let active = true;
  try {
    withDirectoryMutationObserver((directory) => active ? observeOwnerDirectoryMutation(directory) : () => {},
      () => withConfigurationEffects(home, path, (filePath) => {
        assertBoundAtomicWrite(filePath);
        writeUtf8FileAtomicSync(filePath, content, 0o600);
      }));
  } finally { active = false; }
}

interface WindowsReadBoundary {
  /** Routing hint only. The commit actor verifies both DACLs on its own handles. */
  privateSid: string | undefined;
  key: string;
  identity: string;
  root: string;
  directory: string;
  protectedDirectory: boolean;
  cacheable: boolean;
  file: WindowsPathFacts;
  path: string;
  directories: readonly WindowsPathFacts[];
  /** The verified DACL of the root and of `config/`, each null when this boundary asserts none for it. */
  verifiedDacls: readonly [string | null, string | null];
  handles?: WindowsConfigurationHandles;
}

const windowsReadCertificates = new Map<string, WindowsReadBoundary>();

/** Creating a sibling of config/ changes the home clock. Renew only that clock,
 * never the config directory, a child, or the ACL. The caller must still match
 * its entire original chain and file before accepting anything. */
function refreshSealedRoot(boundary: WindowsReadBoundary | undefined): boolean {
  const seal = getWindowsConfigurationWriteSeal();
  if (!boundary || seal?.kind !== "sealed" || !boundary.verifiedDacls[0] || boundary.privateSid !== seal.sid
    || boundary.root !== seal.home || !boundary.protectedDirectory) return false;
  const [root] = boundary.directories;
  if (root?.fileSystemName !== "NTFS" || windowsObjectKey(root) !== seal.rootIdentity) return false;
  const named = windowsHandleMetadata(seal.home, true);
  if (!named?.changeTime || named.changeTime === root.changeTime || named.volumeSerial !== root.volumeSerial
    || named.fileId !== root.fileId || (named.attributes & 0x410) !== 0x10 || BigInt(named.changeTime) <= 0n) return false;
  let held: ReturnType<typeof acquireWindowsHomeRoot>;
  try { held = acquireWindowsHomeRoot(seal.home, seal.rootIdentity, seal.sid); }
  catch { return false; }
  if (!held) return false;
  try {
    const { owner, group, nullDacl, aces } = held.dacl;
    const identity = { volumeSerial: named.volumeSerial, fileId: named.fileId };
    if (!group || windowsDaclDigest({ identity, owner, group, protected: true, nullDacl, aces }) !== boundary.verifiedDacls[0]) return false;
    const next = { ...root, changeTime: named.changeTime };
    const { handles } = openWindowsConfigurationHandles(windowsConfigurationDirectoryEntries(seal.home, next));
    if (!handles) return false;
    try {
      if (!handles.matches()) return false;
      // One fresh proof covers all certificates for this same home object and
      // DACL. Keep each one's original ancestors, directory and file evidence.
      for (const item of windowsReadCertificates.values()) {
        const [previous, config] = item.directories;
        if (!previous || !config || item.root !== boundary.root || item.privateSid !== seal.sid
          || item.verifiedDacls[0] !== boundary.verifiedDacls[0] || windowsObjectKey(previous) !== seal.rootIdentity) continue;
        const directories = [{ ...previous, changeTime: named.changeTime }, config];
        item.identity = windowsBoundarySnapshot(item, directories).identity;
        item.directories = directories;
      }
      return true;
    } finally { handles.close(); }
  } finally { held.close(); }
}

function configurationPins(paths: readonly string[]) {
  return check(() => withWindowsDesktopPathFacts(() => pinWindowsPaths(paths)), () => pinWindowsBootPaths(paths));
}

function configurationDacls(paths: readonly string[]) {
  return check(() => withWindowsDesktopPathFacts(() => readWindowsDacls(paths)), () => readWindowsBootDacls(paths));
}

function configurationEntryExists(path: string, pinned?: { row?: WindowsPathFacts }): boolean {
  return runChecksSync(entryChecks(path, pinned));
}

function* entryChecks(path: string, pinned?: { row?: WindowsPathFacts }): Checks<boolean> {
  if (process.platform === "win32") {
    const row = (yield* configurationPins([path]))[0]!;
    if (!admitWindowsReparse(row, "evidence")) throw new Error("Configuration path is a link or is unverified");
    // Nothing can lie below a file: that says the folder was replaced, not that there is no configuration.
    if (row.exists === false && row.ancestors.some(ancestor => ancestor.exists === true && !ancestor.directory)) throw new Error("Configuration folder is not a folder");
    if (pinned !== undefined) pinned.row = row;
    return row.exists === true;
  }
  try { lstatSync(path); return true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
}

const FILETIME_UNIX_EPOCH = 116444736000000000n;

/**
 * The identity of every directory from the volume root down to the parent, in Node's lstat terms, plus the parent's ChangeTime,
 * which moves whenever an entry is created, renamed or removed in it. Replacing any ancestor, including with a link, changes it.
 */
function directoryChainStamp(chain: readonly { dev: bigint; ino: bigint }[], parentCtimeNs: bigint): string {
  return `${chain.map(entry => `${entry.dev}:${entry.ino}`).join("/")}@${parentCtimeNs}`;
}

/** The chain stamp a pinned absent row was verified under; undefined unless every pinned ancestor is an identified, non-reparse directory. */
function pinnedParentStamp(row: WindowsPathFacts): string | undefined {
  const parent = row.ancestors.at(-1);
  if (row.exists !== false || parent === undefined || parent.changeTime === null || BigInt(parent.changeTime) === 0n) return undefined;
  const chain: { dev: bigint; ino: bigint }[] = [];
  for (const ancestor of row.ancestors) {
    if (ancestor.exists !== true || !ancestor.directory || ancestor.reparseTag !== 0 || (ancestor.attributes & 0x400) !== 0
      || ancestor.volumeSerialNumber === null || ancestor.fileIndex === null || BigInt(ancestor.fileIndex) === 0n) return undefined;
    chain.push({ dev: BigInt(ancestor.volumeSerialNumber), ino: BigInt(ancestor.fileIndex) });
  }
  return directoryChainStamp(chain, (BigInt(parent.changeTime) - FILETIME_UNIX_EPOCH) * 100n);
}

/**
 * The current chain stamp of the directories holding a configuration file, from lstat alone, to compare with the stamp an absent
 * read returned. Undefined off Windows or when any ancestor is a link or cannot be stamped.
 */
export function configurationAncestryStamp(path: string): string | undefined {
  if (process.platform !== "win32") return undefined;
  try {
    const chain: { dev: bigint; ino: bigint }[] = [];
    let parentCtimeNs: bigint | undefined;
    for (let directory = dirname(resolveConfigurationFile(path)); ; directory = dirname(directory)) {
      const stat = lstatSync(directory, { bigint: true });
      if (!stat.isDirectory() || stat.isSymbolicLink()) return undefined;
      chain.unshift({ dev: stat.dev, ino: stat.ino });
      parentCtimeNs ??= stat.ctimeNs;
      if (dirname(directory) === directory) break;
    }
    return parentCtimeNs === undefined ? undefined : directoryChainStamp(chain, parentCtimeNs);
  } catch {
    return undefined;
  }
}

function windowsBoundarySnapshot(boundary: Pick<WindowsReadBoundary, "protectedDirectory">, rows: readonly WindowsPathFacts[]): { identity: string; cacheable: boolean } {
  const root = rows[0]!, directory = rows[1]!;
  for (const row of [root, directory]) {
    if (!admitWindowsReparse(row, "evidence") || row.exists !== true || !row.directory) {
      throw new Error("Configuration directory identity is unverified");
    }
  }
  for (const component of [root, directory, ...root.ancestors]) {
    if (!component.directory || component.volumeSerialNumber === null || component.fileIndex === null
      || BigInt(component.volumeSerialNumber) === 0n || BigInt(component.fileIndex) === 0n) {
      throw new Error("Configuration directory identity is unverified");
    }
  }
  const directories = boundary.protectedDirectory ? [root, directory] : [root];
  return {
    identity: [...directories.map(row => `${windowsObjectKey(row)}:${row.changeTime}`), ...root.ancestors.map(windowsObjectKey)].join("|"),
    cacheable: directories.every(row => row.changeTime !== null && BigInt(row.changeTime) !== 0n),
  };
}

/** A DACL as its SIDs alone: owner and group already are, and an ACE's resolved account name can change without the DACL changing (an
 * unreachable domain controller, a renamed account). */
function windowsDaclDigest(dacl: WindowsDaclFacts["dacl"]): string {
  return JSON.stringify(dacl === null ? null : { ...dacl, aces: dacl.aces.map(({ account: _account, ...ace }) => ace) });
}

function verifiedDacls(rows: readonly WindowsDaclFacts[], verifyHome: boolean, protectedDirectory: boolean): [string | null, string | null] {
  return [verifyHome ? windowsDaclDigest(rows[0]!.dacl) : null, protectedDirectory ? windowsDaclDigest(rows[1]!.dacl) : null];
}

/**
 * Whether a certified boundary still holds: the same directory and ancestor objects and, where the certificate asserted a DACL, that
 * DACL. ChangeTime only shortcuts the DACL comparison, since it also moves when any entry is created in the directory (Chromium writes
 * into userData while boot reads ave-secrets.json there); a directory with no asserted DACL is its object identity alone. Only the DACL at
 * re-capture counts: ChangeTime is no continuity guarantee, so a DACL weakened and restored in between is not detected.
 */
function* windowsBoundaryHolds(boundary: WindowsReadBoundary, rows: readonly WindowsPathFacts[]): Checks<boolean> {
  const objects = windowsBoundaryObjects(boundary);
  const sameObjects = (current: readonly WindowsPathFacts[]) =>
    windowsBoundaryObjects({ protectedDirectory: boundary.protectedDirectory, identity: windowsBoundarySnapshot(boundary, current).identity }) === objects;
  if (!sameObjects(rows)) return false;
  const moved = boundary.verifiedDacls.some((dacl, index) => dacl !== null && rows[index]!.changeTime !== boundary.directories[index]!.changeTime);
  if (!moved) return true;
  // The DACL walk holds each component's handle through capture, so its rows name the objects these DACLs belong to.
  const fresh = yield* configurationDacls([boundary.root, boundary.directory]);
  if (!sameObjects(fresh) || !boundary.verifiedDacls.every((dacl, index) => dacl === null || dacl === windowsDaclDigest(fresh[index]!.dacl))) return false;
  // The same objects with the same DACLs: these facts are the new baseline the certificate's handles compare against.
  boundary.directories = fresh.slice(0, 2);
  boundary.identity = windowsBoundarySnapshot(boundary, fresh).identity;
  return true;
}

// Combine transport only within one side of one synchronous effect. Keep every
// certificate's own root and directory observations, even for identical paths.
function mutationPins(boundaries: readonly WindowsReadBoundary[], phase: "before" | "after") {
  const paths = boundaries.flatMap(({ root, directory, path }) =>
    phase === "before" ? [root, directory] : [root, directory, path]);
  const rows = withWindowsDesktopPathFacts(() => pinWindowsPaths(paths, { batch: true }));
  if (rows.length !== paths.length) throw new Error("Incomplete configuration boundary observations");
  const width = phase === "before" ? 2 : 3;
  return (index: number) => rows.slice(index * width, (index + 1) * width);
}

/** The object keys of a boundary identity: each certified directory without its ChangeTime, then the ancestors. */
function windowsBoundaryObjects(boundary: Pick<WindowsReadBoundary, "identity" | "protectedDirectory">): string {
  const parts = boundary.identity.split("|");
  const directories = boundary.protectedDirectory ? 2 : 1;
  return parts.map((part, index) => index < directories ? part.slice(0, part.lastIndexOf(":")) : part).join("|");
}

/**
 * A certificate goes stale whenever a certified directory's ChangeTime moves, and that is not only a foreign change: the root's
 * moves when any entry is created in it (a first boot creates logs/, plugins/, workspace/ after configuration is first read), and
 * when a sandbox deny is stamped on it. A read re-verifies a stale certificate from fresh DACL facts; a write does the same,
 * and refuses only what that verification refuses, or a boundary whose directories are no longer the certified objects.
 */
function reverifyStaleBoundary(stale: WindowsReadBoundary, directory: string): WindowsReadBoundary {
  windowsReadCertificates.delete(stale.key);
  let fresh: WindowsReadBoundary;
  try { fresh = runChecksSync(windowsReadBoundary(stale.path, { present: false })); }
  catch (error) {
    throw new AveHomeConfigurationUntrustedError(directory, `Configuration boundary changed before owner mutation: ${(error as Error).message}`);
  }
  fresh.handles?.close();
  // The key carries the verification mode: a home refused since the certificate would verify without RootSafe.
  if (fresh.key !== stale.key || windowsBoundaryObjects(fresh) !== windowsBoundaryObjects(stale)) {
    windowsReadCertificates.delete(fresh.key);
    throw new AveHomeConfigurationUntrustedError(directory, "Configuration boundary changed before owner mutation");
  }
  return fresh;
}

// A fresh NTFS handle chain can attest to every agreeing certificate of the direct config child.
// Only the root and config DACLs are certified. Ancestors bind names to objects, so sibling writes
// need not invalidate them. Unsupported or inconsistent evidence takes the full native path.
function verifyMutationBoundary(directory: string, boundaries: readonly WindowsReadBoundary[], phase: "before" | "after" | "refresh"): boolean {
  const first = boundaries[0];
  if (!first || join(first.root, AVE_HOME_CONFIGURATION_DIRECTORY) !== directory
      || boundaries.some(item => !item.protectedDirectory || item.root !== first.root || item.directory !== directory
        || item.verifiedDacls[1] === null || (item.verifiedDacls[0] === null && !isAveHomeConfigurationRefused(item.root))
        || item.verifiedDacls.some((acl, i) => acl !== first.verifiedDacls[i])
        || (phase === "refresh" ? windowsBoundaryObjects(item) !== windowsBoundaryObjects(first) : item.identity !== first.identity))) return false;
  const [root, config] = first.directories;
  if (!root || !config) return false;
  let path = directory;
  const entries = [...root.ancestors, root].reverse().map(facts => {
    path = dirname(path);
    return { path, facts, changeTimeRequired: facts === root };
  });
  if (dirname(path) !== path) return false;
  entries.reverse().push({ path: directory, facts: config, changeTimeRequired: phase !== "after" });
  const { handles } = openWindowsConfigurationHandles(entries);
  if (!handles) return false;
  try {
    // The retained descriptors can follow a junction. Independently inspect each requested name
    // without following it, including any reparse tag that a directory stat cannot identify.
    const namesMatch = () => entries.every(({ path, facts }) => {
      const named = windowsHandleMetadata(path);
      return named !== undefined && (named.attributes & 0x410) === 0x10
        && named.volumeSerial === facts.volumeSerial && named.fileId === facts.fileId;
    });
    if (!namesMatch()) return false;
    if (phase === "before") return true;
    // Only after an owner mutation may the config clock advance. Keep the verified
    // chain open across every no-follow file observation and prove the directory again at the end.
    const fd = handles.descriptors.at(-1);
    if (fd === undefined || config.volumeSerialNumber === null) return false;
    const clock = fstatSync(fd, { bigint: true }).ctimeNs;
    if (clock <= 0n) return false;
    const files: WindowsPathFacts[] = [];
    for (const { path, file } of boundaries) {
      if (file.exists === false && dirname(path) === directory && !lstatSync(path, { throwIfNoEntry: false })) {
        files.push(file);
        continue;
      }
      if (!file.exists || file.directory || !admitWindowsReparse(file, "evidence")
          || file.fileSystemName !== "NTFS" || dirname(path) !== directory) return false;
      const named = windowsHandleMetadata(path, true);
      if (!named?.changeTime || BigInt(named.changeTime) === 0n || (named.attributes & 0x410) !== 0
          || !named.ino || named.dev !== BigInt(config.volumeSerialNumber) || named.volumeSerial !== config.volumeSerial) return false;
      // The chain and regular-file type are unchanged. A replacement needs all fresh object fields.
      files.push({ ...file, fileId: named.fileId, fileIndex: `0x${named.ino.toString(16).padStart(16, "0")}`,
        attributes: named.attributes, changeTime: named.changeTime });
    }
    if (!handles.matches() || !namesMatch() || fstatSync(fd, { bigint: true }).ctimeNs !== clock) return false;
    const changeTime = `0x${(clock / 100n + FILETIME_UNIX_EPOCH).toString(16).padStart(16, "0")}`;
    for (const [index, boundary] of boundaries.entries()) {
      const file = files[index];
      if (!file) throw new Error("Incomplete configuration boundary observations");
      const directories = [root, { ...config, changeTime }];
      boundary.identity = windowsBoundarySnapshot(boundary, directories).identity;
      boundary.directories = directories;
      boundary.file = file;
    }
    return true;
  } finally { handles.close(); }
}

function observeOwnerDirectoryMutation(directory: string): () => void {
  if (process.platform !== "win32") return () => {};
  assertOwner();
  const key = homeKey(directory);
  const affected = [...windowsReadCertificates.values()].filter((boundary) =>
    homeKey(boundary.root) === key || (boundary.protectedDirectory && homeKey(boundary.directory) === key));
  if (!affected.length) return () => {};
  const beforePins = verifyMutationBoundary(directory, affected, "before") ? undefined : mutationPins(affected, "before");
  const snapshots = affected.map((certified, index) => {
    const stale = beforePins && windowsBoundarySnapshot(certified, beforePins(index)).identity !== certified.identity;
    const boundary = stale ? reverifyStaleBoundary(certified, directory) : certified;
    return { boundary, before: boundary.identity.split("|") };
  });
  return () => {
    try {
      const current = snapshots.map(({ boundary }) => boundary);
      if (!beforePins && verifyMutationBoundary(directory, current, "after")) return;
      const afterPins = mutationPins(current, "after");
      for (const [index, { boundary, before }] of snapshots.entries()) {
        const rows = afterPins(index);
        const snapshot = windowsBoundarySnapshot(boundary, rows);
        const after = snapshot.identity.split("|");
        const changed = homeKey(boundary.root) === key ? 0 : 1;
        if (after.some((identity, index) => index === changed
          ? identity.slice(0, identity.lastIndexOf(":")) !== before[index]!.slice(0, before[index]!.lastIndexOf(":"))
          : identity !== before[index])) {
          throw new AveHomeConfigurationUntrustedError(directory, "Configuration boundary changed during owner mutation");
        }
        boundary.identity = after.join("|");
        boundary.directories = rows.slice(0, 2);
        boundary.file = rows[2]!;
        if (!snapshot.cacheable) windowsReadCertificates.delete(boundary.key);
      }
    } catch (error) {
      // No partially refreshed certificate may survive a refused post-write batch.
      for (const { boundary } of snapshots) windowsReadCertificates.delete(boundary.key);
      throw error;
    }
  };
}

function* windowsReadBoundary(path: string, seen: { present: boolean }, publish = true): Checks<WindowsReadBoundary> {
  const home = configurationHomeForFile(path);
  const protectedDirectory = home !== undefined && homeKey(dirname(path)) === homeKey(join(home, "config"));
  const directory = dirname(path);
  const root = home ?? directory;
  const verifyHome = home !== undefined && !isAveHomeConfigurationRefused(home);
  const key = `${homeKey(root)}|${homeKey(directory)}|${verifyHome}|${protectedDirectory}|${homeKey(path)}`;
  const cached = windowsReadCertificates.get(key);
  // Write preflight owns no descriptors across the asynchronous inspection.
  if (publish && cached !== undefined) {
    const open = () => openWindowsConfigurationHandles([
      ...windowsConfigurationDirectoryEntries(root, cached.directories[0]!, cached.verifiedDacls[0] !== null),
      ...(protectedDirectory ? windowsConfigurationDirectoryEntries(directory, cached.directories[1]!) : []),
      { path, facts: cached.file, changeTimeRequired: true },
    ]);
    let opened = open();
    seen.present ||= opened.fileOpened;
    if (!opened.handles && refreshSealedRoot(cached)) {
      opened = open();
      seen.present ||= opened.fileOpened;
    }
    if (opened.handles !== undefined) return { ...cached, handles: opened.handles };
  }
  const paths = [root, directory, path];
  const rows = yield* configurationDacls(paths);
  const snapshot = windowsBoundarySnapshot({ protectedDirectory }, rows);
  const boundary: WindowsReadBoundary = {
    privateSid: protectedDirectory && rows.slice(verifyHome ? 0 : 1, 2).every(row =>
      row.dacl?.protected && strictHomeDacl(row.dacl, row.currentUserSid)) ? rows[1]?.currentUserSid : undefined,
    key, ...snapshot, root, directory, protectedDirectory, path, directories: rows.slice(0, 2), file: rows[2]!,
    verifiedDacls: verifiedDacls(rows, verifyHome, protectedDirectory),
  };
  if (cached !== undefined && cached.identity.split("|").slice(protectedDirectory ? 2 : 1).join("|")
    !== boundary.identity.split("|").slice(protectedDirectory ? 2 : 1).join("|")) {
    throw new Error("Configuration path ancestry changed");
  }
  if (publish) windowsReadCertificates.delete(key);
  const [rootFacts, directoryFacts] = rows as readonly WindowsDaclFacts[];
  if (verifyHome && !isWindowsHomeRootSafe(rootFacts!)) throw new Error("Configuration home protection is unverified");
  if (protectedDirectory && (!directoryFacts!.dacl?.protected || !isOwnerOnlyDacl({
    ownerSid: directoryFacts!.dacl.owner, elevated: directoryFacts!.elevated, rules: windowsOwnerRules(directoryFacts!.dacl),
  }, directoryFacts!.currentUserSid))) throw new Error("Configuration boundary protection is unverified");
  if (!(yield* windowsBoundaryHolds(boundary, yield* configurationPins([root, directory])))) throw new Error("Configuration boundary changed during verification");
  boundary.file = rows[2]!;
  if (publish && boundary.cacheable) windowsReadCertificates.set(key, boundary);
  return boundary;
}

function* readOpenedFile(path: string, seen: { present: boolean }): Checks<Buffer | undefined> {
  let descriptor: number | undefined;
  let transferred: FileHandle | undefined;
  let boundary: WindowsReadBoundary | undefined;
  try {
    boundary = process.platform === "win32" ? yield* windowsReadBoundary(path, seen) : undefined;
    const before = boundary === undefined ? lstatSync(path, { bigint: true }) : undefined;
    if (boundary !== undefined) {
      if (!admitWindowsReparse(boundary.file, "evidence")) throw new Error("Configuration is not a regular file");
      if (boundary.file.exists === false) return undefined;
      if (boundary.file.directory) throw new Error("Configuration is not a regular file");
      // A certified read skips the existence probe, so a file that then vanishes must not read as absent.
      seen.present = true;
    } else if (!before!.isFile()) throw new Error("Configuration is not a regular file");
    let bytes: Buffer;
    if (boundary && !boundary.handles) {
      const file = boundary.file;
      bytes = yield* check(() => {
        descriptor = openSync(path, constants.O_RDONLY);
        return runChecksSync(readConfigurationDescriptor(path, descriptor, file));
      }, async () => {
        const result = await readWindowsInspectionConfiguration(path, file);
        transferred = result.handle;
        return Buffer.from(result.bytes.buffer, result.bytes.byteOffset, result.bytes.byteLength);
      });
    } else {
      descriptor = boundary?.handles?.descriptors.at(-1) ?? openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const expected = boundary?.file ?? before;
      if (!expected) throw new Error("Missing configuration file identity");
      bytes = yield* readConfigurationDescriptor(path, descriptor, expected);
    }
    if (boundary?.handles !== undefined) {
      if (!boundary.handles.matches()) {
        windowsReadCertificates.delete(boundary.key);
        throw new Error("Configuration boundary changed during read");
      }
    } else if (boundary !== undefined) {
      const { root, directory } = boundary;
      const rows = yield* configurationPins([root, directory, path]);
      const current = rows[2]!;
      if (!admitWindowsReparse(current, "evidence") || current.exists !== true || current.directory
        || windowsObjectKey(current) !== windowsObjectKey(boundary.file) || current.changeTime !== boundary.file.changeTime
        || !(yield* windowsBoundaryHolds(boundary, rows))) {
        windowsReadCertificates.delete(boundary.key);
        throw new Error("Configuration boundary changed during read");
      }
    }
    return bytes;
  } catch (error) {
    if (boundary?.handles !== undefined) {
      windowsReadCertificates.delete(boundary.key);
      boundary.handles.close();
      boundary.handles = undefined;
      descriptor = undefined;
      return yield* readOpenedFile(path, seen);
    }
    // A boundary check that threw (a reparse row, a failed DACL walk) must not leave its certificate cached.
    if (boundary !== undefined) windowsReadCertificates.delete(boundary.key);
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  } finally {
    if (boundary?.handles !== undefined) boundary.handles.close();
    else if (transferred) {
      const handle = transferred;
      yield* check(() => { throw new Error("Unexpected asynchronous configuration handle"); }, () => handle.close());
    } else if (descriptor !== undefined) closeSync(descriptor);
  }
}

/**
 * The bytes of a home configuration file, or undefined when it is absent. A refused home that never committed `config/` has
 * no verified boundary, so its root settings, policy and secrets read as absent whatever is on disk (R2 of the home content
 * trust design); only `readAveHomeRestrictionSource` may look at those bytes.
 */
export function readAveHomeConfigurationFile(path: string): Buffer | undefined {
  return readAveHomeConfigurationFileOrAbsence(path).bytes;
}

/**
 * As `readAveHomeConfigurationFile`. A file outside every home that both pins proved absent also reports `absentIn`, the stamp of
 * its pinned directory chain; while `configurationAncestryStamp` still returns it, no ancestor was replaced and no entry was created
 * beside the file.
 */
export function readAveHomeConfigurationFileOrAbsence(path: string): { bytes: Buffer; absentIn?: never } | { bytes: undefined; absentIn?: string } {
  const home = configurationHomeForFile(path);
  try {
    if (home !== undefined && isAveHomeConfigurationAuthorityAbsent(home)) return { bytes: undefined };
  } catch (error) {
    if (error instanceof AveHomeConfigurationUntrustedError) throw error;
    throw new AveHomeConfigurationUntrustedError(path, (error as Error).message);
  }
  const absence: { row?: WindowsPathFacts } = {};
  const bytes = readConfigurationBytes(path, home, absence);
  if (bytes !== undefined) return { bytes };
  // A home's absence also rests on probes of other paths, which the parent stamp does not cover.
  return { bytes: undefined, absentIn: home === undefined && absence.row !== undefined ? pinnedParentStamp(absence.row) : undefined };
}

/**
 * The unverified root bytes behind a configuration file that reads as absent, for the closed restriction overlay alone: the
 * caller may take only fields that make Ave stricter. Undefined when the file is trusted (read it normally), missing, or
 * cannot be read safely: unreadable bytes restrict nothing and never stop the refused boot.
 */
export function readAveHomeRestrictionSource(path: string): Buffer | undefined {
  const home = configurationHomeForFile(path);
  try {
    if (home === undefined || !isAveHomeConfigurationAuthorityAbsent(home)) return undefined;
    return readConfigurationBytes(path, home);
  } catch {
    return undefined;
  }
}

/** An inventory read only. Recheck the currently allowed operation under its lock before applying any effect. */
export async function inspectAveHomeConfigurationFile(path: string): Promise<Buffer | undefined> {
  if (process.platform !== "win32") return readAveHomeConfigurationFile(path);
  const home = configurationHomeForFile(path);
  const target = resolveConfigurationFile(path);
  if (home !== undefined && isAveHomeConfigurationAuthorityAbsent(home)) return undefined;
  const bytes = await withWindowsPathInspection(() => runChecksAsync(configurationBytes(path, home)), { reuseInventory: true });
  if (home !== configurationHomeForFile(path) || target !== resolveConfigurationFile(path)
    || (home !== undefined && isAveHomeConfigurationAuthorityAbsent(home))) {
    throw new AveHomeConfigurationUntrustedError(path, "Configuration authority changed during inspection");
  }
  return bytes;
}

function readConfigurationBytes(path: string, home: string | undefined, absence?: { row?: WindowsPathFacts }): Buffer | undefined {
  const profile = home === undefined && currentProfile(path);
  if (profile) {
    // Read the actual named file, including when recovery must reconcile a
    // reported post-rename error against the intended bytes.
    profile.verify();
    const identity = regularIdentity(path);
    if (identity === null) {
      profile.verify();
      if (regularIdentity(path) !== null) throw new AveHomeConfigurationUntrustedError(path, "Profile document appeared");
      return undefined;
    }
    const before = lstatSync(path, { bigint: true });
    const descriptor = openSync(path, constants.O_RDONLY);
    try {
      const bytes = runChecksSync(readConfigurationDescriptor(path, descriptor, before));
      profile.verify();
      if (regularIdentity(path) !== identity) throw new AveHomeConfigurationUntrustedError(path, "Profile document changed during read");
      return bytes;
    } finally { closeSync(descriptor); }
  }
  return runChecksSync(configurationBytes(path, home, absence));
}

function* configurationBytes(path: string, home: string | undefined, absence?: { row?: WindowsPathFacts }): Checks<Buffer | undefined> {
  const seen = { present: false };
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      const target = resolveConfigurationFile(path);
      const hasCertificate = process.platform === "win32" && [...windowsReadCertificates.values()].some(boundary => homeKey(boundary.path) === homeKey(target));
      if (absence !== undefined) absence.row = undefined;
      const present = hasCertificate || (yield* entryChecks(target, absence));
      seen.present ||= present && !hasCertificate;
      const bytes = present ? yield* readOpenedFile(target, seen) : undefined;
      if (bytes !== undefined) return bytes;
    }
    if (seen.present || (home !== undefined && aveHomeConfigurationDirectory(home) !== resolve(home))) {
      throw new Error("Configuration file disappeared or is missing after migration");
    }
    if (home !== undefined) {
      if (yield* entryChecks(join(home, "config", ".ave-config-sources.json"))) throw new Error("Configuration migration state exists without the requested file");
      for (const candidate of [join(home, basename(path)), join(home, "config", basename(path))]) {
        if (yield* entryChecks(candidate)) throw new Error("Uncommitted configuration file is present");
      }
    }
    return undefined;
  } catch (error) {
    if (error instanceof AveHomeConfigurationUntrustedError) throw error;
    throw new AveHomeConfigurationUntrustedError(path, (error as Error).message);
  }
}
