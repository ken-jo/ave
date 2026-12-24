/** Publish a validated snapshot before moving the pin; rewritten history requires review.
 * Folder sync has no history rule and retains the last good snapshot on read failure. */
import type { AgentPluginPackageRecord } from "./agent-plugin-package-record.js";
import { admitSnapshotPackages, validateCachedSnapshotText } from "../catalog/validate.js";
import { effectiveRevocations } from "../catalog/effective-revocations.js";
import { parseStrictJson } from "../catalog/strict-json.js";
import { existsSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { forgetAveHomeInputSync, readAveHomeInput, readAveHomeInputSync } from "../../shared/ave-home-trust.js";
import { bindAveHomeAuthority } from "../../shared/ave-home-authority.js";
import { MarketplaceError, isMarketplaceError, scrubMarketplaceErrorDetail, type MarketplaceErrorCode, type MarketplaceErrorDetail } from "../errors.js";
import { BareRepo, type ExportLimits } from "../git/repo.js";
import { LocalRepositoryDamagedError, type GitCommands, type GitRemote } from "../git/run-git.js";
import type { NetworkGate } from "../net/network-gate.js";
import { classifyFolder, folderMoved, resolveFolderRoot, type FolderRoot } from "../net/source-input.js";
import type { PackageKind } from "../catalog/types.js";
import type { FolderFs } from "./folder-fs.js";
import { FolderTree, type FolderCapture } from "./folder-tree.js";
import { folderIdentityState, fsErrorCode, readSourceState, type FolderSource, type SourceDataUse, type GitSource, type ResolvedSource, type SourceRegistry, type SourceState } from "./registry.js";
import { pinnedArtifactSha256s, SnapshotBuilder, type SnapshotSubject, type SourceSnapshot } from "./snapshot.js";
import { GitTree, isSourcePin, rootNameOf } from "./source-tree.js";
import { proveRemoval, removeContent } from "../content/removal.js";
import { createMarketplaceLogger } from "../log.js";
import { errorMessage } from "../../shared/error-message.js";

export interface SourceSyncOptions {
  registry: SourceRegistry;
  gate: NetworkGate;
  runner: GitCommands;
  root: string;
  now?: () => Date;
  /** Never prune commits still referenced by installed origins. */
  retainedCommits: (sourceId: string) => Promise<ReadonlySet<string>>;
  /** Whether the content ledger is an established inventory, so the retained set can vouch for an unpinned snapshot. */
  contentInventoryEstablished: () => boolean;
  onCatalogChanged?: (sourceId: string) => void;
  /** All folder access uses the supplied filesystem fence and package ceilings. */
  folders: { fs: FolderFs; platform: NodeJS.Platform; limits: ExportLimits };
}

export type SyncResult =
  | { status: "ok"; pinnedCommit: string; changed: boolean }
  /** Persist details with codes so background failures retain their explanation. */
  | { status: "failed"; code: MarketplaceErrorCode; message: string; detail?: MarketplaceErrorDetail; pinnedCommit: string | null; retainedArchive?: true };

const SNAPSHOT_FILE = /^(?:[0-9a-f]{40}|local-[0-9a-f]{64})\.json$/u;
const CANDIDATE_REF = "candidate";

/** Reads and reveal share classification, consent and identity checks before folder access.
 * Changed paths or identities are moved and their replacement targets remain unread. */
export async function openStoredFolder(
  source: FolderSource,
  state: SourceState,
  options: Pick<SourceSyncOptions, "registry" | "gate"> & { folders: Pick<SourceSyncOptions["folders"], "fs" | "platform"> },
): Promise<{ root: FolderRoot; networkConsented: boolean }> {
  const { fs, platform } = options.folders;
  options.gate.checkFolderPolicy(source.path);
  const network = await classifyFolder(source.path, platform, fs);
  const acknowledged = await options.registry.acknowledged(source);
  options.gate.checkFolder(source.path, network, acknowledged);
  const networkConsented = acknowledged.has("network-folder");
  const root = await resolveFolderRoot(source.path, platform, fs, networkConsented);
  if (root.path !== source.path) throw folderMoved(source.path, root.path);
  const recorded = state.folder;
  const known = recorded !== undefined && recorded.dev !== "0" && recorded.ino !== "0" && root.dev !== 0n && root.ino !== 0n;
  if (known && (recorded.dev !== root.dev.toString() || recorded.ino !== root.ino.toString())) throw folderMoved(source.path, root.path);
  options.gate.checkFolderPolicy(root.path);
  return { root, networkConsented };
}

/** Hidden sources sync only for bound installs; quarantined ids never sync. */
export function shouldSyncSource(registry: SourceRegistry, source: ResolvedSource, state: SourceState, hasInstalledPackages: boolean): boolean {
  if (registry.isQuarantined(source)) return false;
  return registry.isEnabled(source, state) || hasInstalledPackages;
}

interface JoinedSync {
  promise: Promise<SyncResult>;
  controller: AbortController;
  waiting: number;
}

export class SourceSyncer {
  private readonly locks = new Map<string, Promise<unknown>>();
  private readonly inflight = new Map<string, JoinedSync>();

  constructor(private readonly options: SourceSyncOptions) {}

  private now(): string {
    return (this.options.now?.() ?? new Date()).toISOString();
  }

  private sourceDir(id: string): string {
    return join(this.options.root, id);
  }

  private snapshotPath(id: string, commit: string): string {
    return join(this.sourceDir(id), "snapshots", `${commit}.json`);
  }

  /** One operation per source at a time; different sources run in parallel. */
  private withSourceLock<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(id) ?? Promise.resolve();
    const next = previous.then(fn, fn);
    const settled = next.catch(() => undefined);
    this.locks.set(id, settled);
    void settled.then(() => {
      if (this.locks.get(id) === settled) this.locks.delete(id);
    });
    return next;
  }

  private source(id: string): ResolvedSource {
    const source = this.options.registry.get(id);
    if (!source) throw new Error(`no source named ${id}`);
    return source;
  }

  private async openRepo(id: string): Promise<BareRepo> {
    const dir = join(this.sourceDir(id), "repo.git");
    if (existsSync(join(dir, "HEAD"))) return new BareRepo(this.options.runner, dir);
    return BareRepo.init(this.options.runner, dir);
  }

  private async remoteFor(source: GitSource, url = source.url): Promise<GitRemote> {
    const acknowledged = await this.options.registry.acknowledged(source);
    const verdict = this.options.gate.checkRemote(url, { official: source.origin === "official", acknowledged });
    // A mirror on another host never gets the primary host's token.
    const useToken = source.auth.kind === "token" && source.auth.host === url.host;
    return { url, sourceId: source.id, useToken, ...verdict };
  }

  private async fetchCandidate(repo: BareRepo, source: GitSource, signal?: AbortSignal): Promise<{ candidate: string; remote: GitRemote }> {
    let firstError: MarketplaceError | null = null;
    for (const url of [source.url, ...source.mirrors]) {
      try {
        const remote = await this.remoteFor(source, url);
        return { candidate: await repo.fetchRef(remote, source.ref, CANDIDATE_REF, signal), remote };
      } catch (error) {
        if (!isMarketplaceError(error)) throw error;
        firstError ??= error;
      }
    }
    throw firstError ?? new Error(`source ${source.id} has no URL`);
  }

  /** Persist failure details because background results reach views through source listing. */
  private async recordFailure(
    source: ResolvedSource,
    failure: { code: MarketplaceErrorCode; message: string; detail?: MarketplaceErrorDetail | undefined },
    candidate?: string,
    retainedArchive?: true,
  ): Promise<SyncResult> {
    const { code, message } = failure;
    // Scrub details before storing or returning them; remote text may quote credentials.
    const detail = failure.detail && scrubMarketplaceErrorDetail(code, failure.detail);
    const archive = retainedArchive ? { retainedArchive } : {};
    const state = await this.options.registry.updateState(source.id, (current) => ({
      ...current,
      lastSync: { at: this.now(), result: code, ...(detail ? { detail } : {}), ...(candidate ? { candidate } : {}), ...archive },
    }));
    return { status: "failed", code, message, ...(detail ? { detail } : {}), ...archive, pinnedCommit: state.pinnedCommit };
  }

  private async publish(
    repo: BareRepo,
    remote: GitRemote,
    source: GitSource,
    commit: string,
    previousPin: string | null,
    signal?: AbortSignal,
  ): Promise<SyncResult> {
    const subject: SnapshotSubject = {
      id: source.id,
      origin: source.origin,
      ...(source.label !== undefined ? { label: source.label } : {}),
      ...(source.subdir !== undefined ? { subdir: source.subdir } : {}),
      rootName: rootNameOf(remote.url.path),
    };
    const built = await new SnapshotBuilder(new GitTree(repo, remote, commit, signal), subject).build(this.now());
    if (!built.ok) return this.recordFailure(source, built, commit);
    const retained = await this.prepareSnapshotPublication(source.id, commit);
    await this.publishNamedSnapshot(source.id, built.snapshot);
    await this.options.registry.updateState(source.id, (current) => {
      const { pendingRewrite: _cleared, previousPin: _replaced, publishing: _published, ...rest } = current;
      return { ...rest, pinnedCommit: commit, ...previousPinRecord(commit, previousPin, this.options.contentInventoryEstablished() ? retained : new Set()), lastSync: { at: this.now(), result: "ok" } };
    });
    await this.pruneAfterPublication(source.id, commit, previousPin);
    if (this.options.onCatalogChanged) bindAveHomeAuthority(this.sourceDir(source.id))();
    this.options.onCatalogChanged?.(source.id);
    return { status: "ok", pinnedCommit: commit, changed: true };
  }

  private async openFolder(source: FolderSource, state: SourceState): Promise<FolderTree> {
    const { fs, platform, limits } = this.options.folders;
    const { root, networkConsented } = await openStoredFolder(source, state, this.options);
    return new FolderTree({ fs, platform, root, readAt: this.now(), limits, networkConsented });
  }

  /** Return the same fresh folder read used for its published snapshot so capture cannot mix revisions. */
  private async readFolder(source: FolderSource, signal?: AbortSignal, retain?: { kind: PackageKind; name: string }): Promise<{ result: SyncResult; tree: FolderTree | null; snapshot: SourceSnapshot | null; builder?: SnapshotBuilder }> {
    const state = await this.options.registry.updateState(source.id, (current) => current);
    const pin = state.pinnedCommit;
    let tree: FolderTree;
    try {
      tree = await this.openFolder(source, state);
    } catch (error) {
      if (!isMarketplaceError(error)) throw error;
      return { result: await this.recordFailure(source, error), tree: null, snapshot: null };
    }
    signal?.throwIfAborted();
    const subject: SnapshotSubject = {
      id: source.id,
      origin: source.origin,
      ...(source.label !== undefined ? { label: source.label } : {}),
      rootName: rootNameOf(tree.root.path),
    };
    const builder = new SnapshotBuilder(tree, subject, retain);
    const built = await builder.build(this.now());
    if (!built.ok) return { result: await this.recordFailure(source, built), tree: null, snapshot: null };
    signal?.throwIfAborted();
    const revision = built.snapshot.commit;
    const identity = folderIdentityState(tree.root);
    const reusable = revision === pin && (await this.hasReusableSnapshot(source.id, revision, built.snapshot));
    const held = reusable ? await this.settleOnPin(source.id, revision) : {};
    const retained = reusable ? new Set<string>() : await this.prepareSnapshotPublication(source.id, revision);
    if (!reusable) await this.publishNamedSnapshot(source.id, built.snapshot);
    await this.options.registry.updateState(source.id, (current) => {
      const { publishing: _published, ...pinned } = current;
      if (reusable) return { ...pinned, ...held, pinnedCommit: revision, folder: identity, lastSync: { at: this.now(), result: "ok" } };
      const { previousPin: _replaced, ...rest } = pinned;
      return { ...rest, pinnedCommit: revision, ...previousPinRecord(revision, pin, this.options.contentInventoryEstablished() ? retained : new Set()), folder: identity, lastSync: { at: this.now(), result: "ok" } };
    });
    if (reusable) return { result: { status: "ok", pinnedCommit: revision, changed: false }, tree, snapshot: built.snapshot, builder };
    await this.pruneAfterPublication(source.id, revision, pin);
    if (this.options.onCatalogChanged) bindAveHomeAuthority(this.sourceDir(source.id))();
    this.options.onCatalogChanged?.(source.id);
    return { result: { status: "ok", pinnedCommit: revision, changed: true }, tree, snapshot: built.snapshot, builder };
  }

  /**
   * Without an established content inventory every snapshot must be named by the state or by an installed extension, and only
   * content reads an older one. Collect them while the absence proof still accounts for each: once the pin moves on, or the
   * extension is updated or removed, nothing would name them and the proof would hold for good.
   */
  private async collectOldSnapshots(id: string): Promise<void> {
    const dir = join(this.sourceDir(id), "snapshots");
    if (this.options.contentInventoryEstablished() || !existsSync(dir)) return;
    const needed = (state: SourceState, commit: string) => state.pinnedCommit === commit || state.publishing === commit;
    const state = await this.options.registry.readState(id);
    const old = (await readdir(dir)).filter((name) => SNAPSHOT_FILE.test(name)).map((name) => name.slice(0, -".json".length))
      .filter((commit) => !needed(state, commit));
    const accounted = () => this.options.retainedCommits(id).then(() => true, () => false);
    for (const commit of old) {
      const path = this.snapshotPath(id, commit);
      const proof = await proveRemoval({ kind: "tree", path }, async () =>
        !needed(await readSourceState(this.options.root, id), commit) && !this.options.contentInventoryEstablished() && await accounted());
      if (!proof) return;
      await removeContent(proof);
      forgetAveHomeInputSync(path);
    }
  }

  /**
   * Name the revision about to be published, then read the commits installs retain, before its snapshot is written. The
   * content absence proof treats an unpinned snapshot as possible install history unless the state names it; with the name
   * recorded first, the syncer's own snapshot (including one an interrupted run already wrote) is accounted for, and a
   * snapshot of any other revision is still refused. Recording the pin clears the name.
   */
  private async prepareSnapshotPublication(id: string, revision: string): Promise<ReadonlySet<string>> {
    if (await this.settleStalePublication(id, revision) === "held") {
      throw new Error("Content provenance unavailable: an interrupted source publication cannot be proven unclaimed");
    }
    await this.options.registry.updateState(id, (current) => {
      const { publishing: _replaced, ...rest } = current;
      return current.pinnedCommit === revision ? rest : { ...rest, publishing: revision };
    });
    return await this.options.retainedCommits(id);
  }

  /**
   * The state names one publication at a time. Before a name for another revision replaces it, or a sync settles on the
   * pin, settle the named snapshot while the name still accounts for it:
   * - absent: nothing to account for;
   * - claimed (the pin, the previous pin, or retained by an install): the claim accounts for the file, which stays;
   * - otherwise it is removed, but only beside an established content inventory, where the retained set can vouch that no
   *   install depends on it. Beside an unestablished one the snapshot may be history nothing else records, so it is "held":
   *   the file and its name stay.
   */
  private async settleStalePublication(id: string, revision: string): Promise<"none" | "settled" | "held"> {
    const state = await this.options.registry.readState(id);
    const stale = state.publishing;
    if (stale === undefined || stale === revision) return "none";
    const path = this.snapshotPath(id, stale);
    if (!existsSync(path)) return "settled";
    const claimed = async (current: SourceState) => current.pinnedCommit === stale || current.previousPin === stale
      || (await this.options.retainedCommits(id)).has(stale);
    if (await claimed(state)) return "settled";
    if (!this.options.contentInventoryEstablished()) return "held";
    const proof = await proveRemoval({ kind: "tree", path }, async () => {
      const current = await readSourceState(this.options.root, id);
      return current.publishing === stale && !(await claimed(current)) && this.options.contentInventoryEstablished();
    });
    if (!proof) return "held";
    await removeContent(proof);
    forgetAveHomeInputSync(path);
    return "settled";
  }

  /** Settle a stale name on a sync that reuses the pin; a held name stays with its snapshot. */
  private async settleOnPin(id: string, pin: string): Promise<Pick<SourceState, "publishing">> {
    const outcome = await this.settleStalePublication(id, pin);
    if (outcome !== "held") return {};
    const { publishing } = await this.options.registry.readState(id);
    return publishing === undefined ? {} : { publishing };
  }

  /** A name with no snapshot behind it accounts for nothing, so a failed write drops it; bytes that did land keep their name. */
  private async publishNamedSnapshot(id: string, snapshot: SourceSnapshot): Promise<void> {
    try {
      await this.publishSnapshot(id, snapshot);
    } catch (error) {
      if (!existsSync(this.snapshotPath(id, snapshot.commit))) {
        await this.options.registry.updateState(id, (current) => {
          if (current.publishing !== snapshot.commit) return current;
          const { publishing: _dropped, ...rest } = current;
          return rest;
        });
      }
      throw error;
    }
  }

  private async pruneAfterPublication(id: string, pin: string, previousPin: string | null): Promise<void> {
    try { await this.prune(id, pin, previousPin); }
    catch (error) {
      createMarketplaceLogger("source-sync").warn({ error: fsErrorCode(error) }, "Source snapshots retained");
    }
  }

  /** Preserve the current, previous, and retained pins. The state records the previous pin beside the new one (previousPinRecord). */
  private async prune(id: string, pin: string, previousPin: string | null): Promise<void> {
    const retained = await this.options.retainedCommits(id);
    const dir = join(this.sourceDir(id), "snapshots");
    for (const name of await readdir(dir)) {
      const commit = name.slice(0, -".json".length);
      if (!SNAPSHOT_FILE.test(name) || commit === pin || commit === previousPin || retained.has(commit)) continue;
      const path = join(dir, name);
      const proof = await proveRemoval({ kind: "tree", path }, async () => {
        const state = await readSourceState(this.options.root, id);
        return state.pinnedCommit === pin && state.pendingRewrite?.candidate !== commit
          && !(await this.options.retainedCommits(id)).has(commit);
      });
      if (!proof) continue;
      await removeContent(proof);
      // Restored bytes need renewed approval.
      forgetAveHomeInputSync(path);
    }
  }

  private async publishSnapshot(id: string, snapshot: SourceSnapshot): Promise<void> {
    const path = this.snapshotPath(id, snapshot.commit);
    const input = readAveHomeInputSync(path, { requireRegularFile: true });
    if (input.status === "trusted" && await this.hasReusableSnapshot(id, snapshot.commit, snapshot)) return;
    if (input.status === "untrusted") throw new Error("Source snapshot is unavailable for replacement");
    const proof = await proveRemoval({
      kind: "replace", path, previous: input.status === "trusted" ? input.bytes : null,
      body: `${JSON.stringify(snapshot)}\n`,
    }, async () => input.status === "absent" || !(await this.options.retainedCommits(id)).has(snapshot.commit));
    if (!proof) throw new Error("Source snapshot is retained by an installed package");
    await removeContent(proof);
  }

  private async hasReusableSnapshot(id: string, commit: string, fresh?: SourceSnapshot): Promise<boolean> {
    // A snapshot the home content trust manifest has not approved is not reused: it is fetched again.
    const input = await readAveHomeInput(this.snapshotPath(id, commit));
    if (input.status !== "trusted") return false;
    const validated = validateCachedSnapshotText(input.bytes.toString("utf8"));
    return validated.ok && validated.value.sourceId === id && validated.value.commit === commit
      && (fresh === undefined || fresh.packages.every((pkg) => pkg.authoredVersion === undefined
        || validated.value.packages.some((cached) => cached.path === pkg.path && cached.authoredVersion === pkg.authoredVersion)));
  }

  /** Unopenable local repositories are repairable data damage, not network failures. */
  private async run(id: string, signal?: AbortSignal): Promise<SyncResult> {
    try {
      return await this.runOnce(id, signal);
    } catch (error) {
      if (!(error instanceof LocalRepositoryDamagedError)) throw error;
      return this.recordFailure(this.source(id), repositoryDamaged(id, error));
    }
  }

  private async runOnce(id: string, signal?: AbortSignal): Promise<SyncResult> {
    const source = this.source(id);
    await this.collectOldSnapshots(id);
    if (source.transport === "folder") return (await this.readFolder(source, signal)).result;
    // Write state before repository creation so later state loss cannot silently unpin history.
    const state = await this.options.registry.updateState(id, (current) => current);
    const pin = state.pinnedCommit;
    const repo = await this.openRepo(id);

    let fetched: { candidate: string; remote: GitRemote };
    try {
      fetched = await this.fetchCandidate(repo, source, signal);
    } catch (error) {
      if (!isMarketplaceError(error)) throw error;
      const previous = state.lastSync;
      const awaitingReplacement = !previous || previous.result === "SOURCE_LOCAL_DATA_DAMAGED" || previous.retainedArchive;
      const retainedArchive = awaitingReplacement && await this.options.registry.hasArchivedRepository(id);
      return this.recordFailure(source, error, undefined, retainedArchive ? true : undefined);
    }
    const { candidate, remote } = fetched;

    if (candidate === pin) {
      if (await this.hasReusableSnapshot(id, pin)) {
        const held = await this.settleOnPin(id, pin);
        await this.options.registry.updateState(id, (current) => {
          const { pendingRewrite: _cleared, publishing: _settled, ...rest } = current;
          return { ...rest, ...held, lastSync: { at: this.now(), result: "ok" } };
        });
        return { status: "ok", pinnedCommit: pin, changed: false };
      }
      return this.publish(repo, remote, source, pin, pin, signal);
    }

    if (pin !== null && !((await repo.hasCommit(pin)) && (await repo.isAncestor(pin, candidate)))) {
      const message = `${candidate} does not descend from the pinned ${pin}`;
      if (source.origin === "official" || source.origin === "managed") {
        return this.recordFailure(source, { code: "SOURCE_HISTORY_REWRITTEN", message }, candidate);
      }
      const updated = await this.options.registry.updateState(id, (current) => ({
        ...current,
        pendingRewrite:
          current.pendingRewrite?.candidate === candidate ? current.pendingRewrite : { candidate, seenAt: this.now() },
        lastSync: { at: this.now(), result: "SOURCE_HISTORY_REWRITTEN", candidate },
      }));
      return { status: "failed", code: "SOURCE_HISTORY_REWRITTEN", message, pinnedCommit: updated.pinnedCommit };
    }

    return this.publish(repo, remote, source, candidate, pin, signal);
  }

  /** Join existing syncs; shared work stops only when every caller has aborted. */
  sync(id: string, signal?: AbortSignal): Promise<SyncResult> {
    let joined = this.inflight.get(id);
    // A new caller cannot join an abandoned run; queue a fresh run behind its source lock.
    if (!joined || joined.controller.signal.aborted) {
      const controller = new AbortController();
      const promise = this.withSourceLock(id, () => this.run(id, controller.signal)).finally(() => {
        if (this.inflight.get(id) === entry) this.inflight.delete(id);
      });
      const entry: JoinedSync = { promise, controller, waiting: 0 };
      this.inflight.set(id, entry);
      joined = entry;
    }
    const entry = joined;
    entry.waiting += 1;
    if (signal) {
      const leave = () => {
        entry.waiting -= 1;
        if (entry.waiting === 0) entry.controller.abort(signal.reason);
      };
      if (signal.aborted) {
        leave();
      } else {
        signal.addEventListener("abort", leave, { once: true });
        void entry.promise.then(
          () => signal.removeEventListener("abort", leave),
          () => signal.removeEventListener("abort", leave),
        );
      }
    }
    return entry.promise;
  }

  /** Accept only the reviewed pending candidate; an intervening rewrite expires that review. */
  acceptRewrite(id: string, candidate: string, signal?: AbortSignal): Promise<SyncResult> {
    return this.withSourceLock(id, async () => {
      const source = this.source(id);
      if (source.origin !== "custom" && source.origin !== "direct") {
        throw new Error(`the ${source.origin} source ${id} never accepts rewritten history`);
      }
      if (source.transport === "folder") throw new MarketplaceError("PLAN_EXPIRED", `the folder source ${id} has no rewritten history to accept`);
      const state = await this.options.registry.readState(id);
      try {
        const repo = await this.openRepo(id);
        if (state.pendingRewrite?.candidate !== candidate || !(await repo.hasCommit(candidate))) {
          throw new MarketplaceError("PLAN_EXPIRED", `the reviewed history ${candidate} is no longer pending for ${id}`);
        }
        let remote: GitRemote;
        try {
          remote = await this.remoteFor(source);
        } catch (error) {
          if (!isMarketplaceError(error)) throw error;
          return await this.recordFailure(source, error, candidate);
        }
        return await this.publish(repo, remote, source, candidate, state.pinnedCommit, signal);
      } catch (error) {
        if (error instanceof LocalRepositoryDamagedError) throw repositoryDamaged(id, error);
        throw error;
      }
    });
  }

  /** Hold the source lock while reading planned commits; hidden sources refuse installs until shown. */
  withRepository<T>(id: string, fn: (context: { source: GitSource; repo: BareRepo; remote: GitRemote }) => Promise<T>): Promise<T> {
    return this.withSourceLock(id, async () => {
      const source = this.source(id);
      if (source.transport !== "git") throw new Error(`source ${id} is a folder; it has no repository`);
      if (!this.options.registry.isEnabled(source, await this.options.registry.readState(id))) {
        throw new MarketplaceError("SOURCE_DISABLED", `source ${id} is hidden; show it again to install or update from it`);
      }
      const dir = join(this.sourceDir(id), "repo.git");
      if (!existsSync(join(dir, "HEAD"))) throw new Error(`source ${id} has not been synced`);
      try {
        return await fn({ source, repo: new BareRepo(this.options.runner, dir), remote: await this.remoteFor(source) });
      } catch (error) {
        if (error instanceof LocalRepositoryDamagedError) throw repositoryDamaged(id, error);
        throw error;
      }
    });
  }

  /** Under the source lock, capture a fresh read and require its digest to match the new snapshot.
     * Execution reuses the capture; failures are recorded and thrown. */
  captureFolderPackage(
    id: string,
    wanted: { kind: PackageKind; name: string },
    dest: string,
  ): Promise<{ source: FolderSource; snapshot: SourceSnapshot; path: string } & ({ record: AgentPluginPackageRecord } | { capture: FolderCapture })> {
    return this.withSourceLock(id, async () => {
      const source = this.source(id);
      if (source.transport !== "folder") throw new Error(`source ${id} is not a folder`);
      if (!this.options.registry.isEnabled(source, await this.options.registry.readState(id))) {
        throw new MarketplaceError("SOURCE_DISABLED", `source ${id} is hidden; show it again to install or update from it`);
      }
      const read = await this.readFolder(source, undefined, wanted);
      if (read.result.status === "failed") {
        const { code, message, detail } = read.result;
        throw new MarketplaceError(code, message, detail ? { detail } : undefined);
      }
      const { tree, snapshot } = read;
      if (!tree || !snapshot) throw new Error(`folder source ${id} was read without a tree`);
      const pkg = snapshot.packages.find((item) => item.kind === wanted.kind && item.name === wanted.name);
      if (!pkg) throw new MarketplaceError("PACKAGE_INCOMPATIBLE", `${id} no longer lists ${wanted.kind} ${wanted.name}`);
      if (pkg.treeSha256 === undefined) throw new Error(`folder package ${wanted.name} of ${id} has no tree digest`);
      if (pkg.kind === "agent-plugin") {
        const record = read.builder?.folderRecord(pkg.path);
        if (!record || record.installDigest !== pkg.treeSha256) throw new Error("Captured Agent Plugin does not match the folder snapshot");
        return { source, snapshot, record, path: pkg.path };
      }
      const capture = await tree.capture(pkg.path, pkg.kind, dest);
      if (capture.treeSha256 !== pkg.treeSha256) {
        throw new MarketplaceError("SOURCE_LOCAL_UNREADABLE", `${pkg.path || "the folder"} changed while it was read`, {
          detail: { reason: "changed-during-read", path: source.path },
        });
      }
      return { source, snapshot, capture, path: pkg.path };
    });
  }

  /** Repair waits for source operations, preserving readable history and switches before the caller resyncs. */
  resetLocalData(id: string): Promise<void> {
    return this.withSourceLock(id, async () => {
      this.source(id);
      let kept: SourceState | null = null;
      try {
        kept = await this.options.registry.readState(id);
      } catch (error) {
        if (!isMarketplaceError(error) || error.code !== "SOURCE_LOCAL_DATA_DAMAGED") throw error;
      }
      await this.options.registry.resetLocalData(id, kept, this.options.retainedCommits);
    });
  }

  removeSource(id: string): Promise<void> {
    return this.withSourceLock(id, () => this.options.registry.remove(id, this.options.retainedCommits));
  }

  /** Serve the pinned snapshot offline under current identifier admission; null before first success. */
  async readSnapshot(id: string): Promise<SourceSnapshot | null> {
    return readPinnedSnapshot(this.options.root, id);
  }

  /** Retained install snapshots reconstruct missing consent fields; pruned commits return null. */
  async readRetainedSnapshot(id: string, commit: string): Promise<SourceSnapshot | null> {
    // Consent reconstruction uses approved data only; a snapshot pending review reads as pruned.
    const input = await readAveHomeInput(this.snapshotPath(id, commit));
    if (input.status !== "trusted") return null;
    const validated = validateCachedSnapshotText(input.bytes.toString("utf8"));
    return validated.ok && validated.value.sourceId === id && validated.value.commit === commit ? validated.value : null;
  }

  captureRevocationInputs(id: string): () => void {
    const read = (path: string) => readAveHomeInputSync(path, { requireRegularFile: true });
    const statePath = join(this.sourceDir(id), "state.json");
    const state = read(statePath);
    const document = state.status === "absent" ? null : parseStrictJson(state.bytes.toString("utf8"));
    const pin = document && typeof document === "object" && "pinnedCommit" in document ? document.pinnedCommit : null;
    const paths = new Map([[statePath, state]]);
    if (typeof pin === "string" && isSourcePin(pin)) {
      const snapshotPath = this.snapshotPath(id, pin);
      paths.set(snapshotPath, read(snapshotPath));
    }
    return () => {
      for (const [path, before] of paths) {
        const after = read(path);
        if (before.status !== after.status || (before.status !== "absent" && after.status !== "absent" && !before.bytes.equals(after.bytes))) {
          throw new MarketplaceError("PLAN_EXPIRED", "Source revocation evidence changed before package selection");
        }
      }
    };
  }

  readRevocations(id: string, appVersion: string): Promise<SourceSnapshot["revocations"]> {
    return readPinnedRevocations(this.options.root, id, appVersion);
  }
}

/** The previous pin that pruning keeps beside a newly published pin, recorded so the content absence proof can tell it from
 * history an install retained. Republishing the same pin keeps no previous pin, and a previous pin an install retains is left
 * unrecorded: its snapshot stays evidence of that install. Callers pass no retained pins beside an unestablished inventory. */
function previousPinRecord(pin: string, previousPin: string | null, retained: ReadonlySet<string>): Pick<SourceState, "previousPin"> {
  return previousPin !== null && previousPin !== pin && !retained.has(previousPin) ? { previousPin } : {};
}

/** Report local repository damage without exposing its path. */
function repositoryDamaged(id: string, error: LocalRepositoryDamagedError): MarketplaceError {
  return new MarketplaceError("SOURCE_LOCAL_DATA_DAMAGED", `repo.git of source ${id} is not a repository git can open`, {
    cause: error,
    detail: { reason: "repository-damaged", sourceId: id },
  });
}

/** Boot reads pinned snapshots before syncer construction to enforce persisted revocations. */
async function readPinnedSnapshot(root: string, id: string, use: SourceDataUse = "trusted"): Promise<SourceSnapshot | null> {
  const { pinnedCommit } = await readSourceState(root, id, process.platform, use);
  if (pinnedCommit === null) return null;
  const path = join(root, id, "snapshots", `${pinnedCommit}.json`);
  let text: string;
  try {
    const input = await readAveHomeInput(path);
    if (input.status === "absent") return null;
    if (input.status === "untrusted" && use === "trusted") {
      throw new MarketplaceError("SOURCE_LOCAL_DATA_DAMAGED", `snapshot ${pinnedCommit}.json of source ${id} is waiting for review`, {
        detail: { reason: "pending-review", sourceId: id },
      });
    }
    text = input.bytes.toString("utf8");
  } catch (error) {
    if (error instanceof MarketplaceError) throw error;
    throw new MarketplaceError("SOURCE_LOCAL_DATA_DAMAGED", `snapshot ${pinnedCommit}.json of source ${id} cannot be read (${fsErrorCode(error)})`, {
      cause: error,
      detail: { reason: "snapshot-unreadable", sourceId: id },
    });
  }
  const invalid = (problem: string, cause?: unknown) =>
    new MarketplaceError("SOURCE_LOCAL_DATA_DAMAGED", `snapshot ${pinnedCommit}.json of source ${id} ${problem}`, {
      ...(cause === undefined ? {} : { cause }),
      detail: { reason: "snapshot-invalid", sourceId: id },
    });
  let parsed: unknown;
  try {
    parsed = parseStrictJson(text);
  } catch (error) {
    throw invalid(`is invalid: ${errorMessage(error)}`, error);
  }
  const named = typeof parsed === "object" && parsed !== null ? (parsed as Partial<SourceSnapshot>) : {};
  if (named.sourceId !== id || named.commit !== pinnedCommit) {
    throw invalid(`names ${String(named.sourceId)}@${String(named.commit)}`);
  }
  return admitSnapshotPackages(parsed as SourceSnapshot);
}

/** Missing pinned snapshots throw rather than silently dropping revocations. Revocations only withdraw, so data pending review
 * still enforces them. */
export async function readPinnedRevocations(root: string, id: string, appVersion: string): Promise<SourceSnapshot["revocations"]> {
  const snapshot = await readPinnedSnapshot(root, id, "restriction");
  if (snapshot) return effectiveRevocations(snapshot, appVersion);
  const { pinnedCommit } = await readSourceState(root, id, process.platform, "restriction");
  if (pinnedCommit !== null) throw new Error(`snapshot ${pinnedCommit}.json of ${id} is missing`);
  return [];
}

/** Re-read source state per secret access and reload pins when the source pin moves. */
export function pinnedArtifactReader(root: string, id: string): (plugin: string, version: string) => Promise<readonly string[]> {
  let cached: SourceSnapshot | null = null;
  return async (plugin, version) => {
    const { pinnedCommit } = await readSourceState(root, id);
    if (pinnedCommit === null) return [];
    if (cached?.commit !== pinnedCommit) cached = await readPinnedSnapshot(root, id);
    return cached ? pinnedArtifactSha256s(cached, plugin, version) : [];
  };
}
