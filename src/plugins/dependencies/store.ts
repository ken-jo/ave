/**
 * Sealed runtime-dependency roots under `AVE_HOME/runtime/plugin-deps/<pluginId>/<dependencyId>/<sealKey>`.
 *
 * - Staging happens in `AVE_HOME/runtime/.staging/<random>`, never inside a plugin root; boot empties it before any install runs.
 * - One lock per `(pluginId, dependencyId, sealKey)`: sealing, repair and retirement of the same root never interleave.
 * - Each plugin's dependency receipt (`receipt.json` beside its roots) names the committed seals and the seal keys an install or
 *   update has announced but not yet activated. A root is live while either names it; retirement deletes only a root that, under
 *   its own lock, no receipt row names, so an older generation's cleanup can never delete a root a newer one still uses.
 * - No file bytes change after the hash check; the tree digest is recorded at seal and recomputed on the first spawn of each boot.
 */
import { createHash, randomBytes } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { lstat, readdir, readFile, readlink } from "node:fs/promises";
import { dirname, join, posix, resolve, sep } from "node:path";
import { sha256Hex, SHA256_HEX } from "../../lib/hex-digest-equal.js";
import { KeyedMutex } from "../../marketplace/app/keyed-mutex.js";
import { treeDigest } from "../../marketplace/resolve/tree-digest.js";
import { availableFileSystemBytes, bindAveHomeFiles, openReadOnlyDirectory, openReadOnlyFile, streamReadOnlyFile, writeAveHomeAuthorityFile } from "../../shared/ave-home-authority.js";
import { verifiedFileIdentity } from "../../shared/verified-file-identity.js";
import { isRecord } from "../../shared/is-record.js";
import type { MarketplaceArtifactLimits } from "../marketplace-artifact-limits.js";
import type { PluginDependencyPlatform } from "../public-contract.js";
import { extractVerifiedArtifact, type DependencyTree } from "./archive.js";
import type { SelectedDependencyArtifact } from "./declaration.js";
import { PluginDependencyError } from "./errors.js";
import { assertRelocatable } from "./relocatability.js";
import { DEPENDENCY_STAGING_DIR, sweepDependencyStaging } from "./staging.js";

const PLUGIN_DEPENDENCY_ROOT_DIR = "plugin-deps";
const RECEIPT_FILE = "receipt.json";
const SEAL_MIRROR_FILE = ".ave-seal.json";
const PLUGIN_ID = /^[a-z0-9][a-z0-9._-]{0,127}$/u;

/** One sealed root as the receipt records it. */
export interface DependencySealRecord {
  dependencyId: string;
  platform: PluginDependencyPlatform;
  sealKey: string;
  archiveSha256: string;
  treeDigest: string;
  executables: Record<string, string>;
  origin: string;
}

/** A seal key an install or update announced before sealing; it keeps its root live until commit or abandon. */
export interface PendingDependencySeal {
  dependencyId: string;
  sealKey: string;
  /** Set once the root is sealed, so the generation being activated resolves it before commit. */
  record?: DependencySealRecord;
}

export interface DependencyReceipt {
  schemaVersion: 1;
  pluginId: string;
  committed: DependencySealRecord[];
  pending: PendingDependencySeal[];
  /** Target registry manifest digest, set only after all seals are ready, including an empty set. */
  pendingManifestSha256?: string;
}

export interface PluginDependencyStoreOptions {
  /** `AVE_HOME/runtime`; boot has created and protected it. */
  runtimeRoot: string;
  limits: Readonly<MarketplaceArtifactLimits>;
  availableBytes?: (directory: string) => Promise<number>;
  /** Defaults to the running OS: Windows refuses archive symbolic links, because reparse points fail admission. */
  allowSymlinks?: boolean;
  /** Called before any directory under the runtime root is created; production checks the runtime boundary. */
  assertRuntimeBoundary?: () => void;
  /** An unreferenced root that could not be removed now; the next retirement tries again. */
  onRetireFailure?: (path: string, error: unknown) => void;
}

/** Fetches the declared artifact; the store checks size and digest itself. */
export type DependencyArchiveFetch = (selected: SelectedDependencyArtifact) => Promise<Buffer> | AsyncIterable<Uint8Array>;

function assertPluginId(pluginId: string): void {
  if (!PLUGIN_ID.test(pluginId)) throw new PluginDependencyError("dependency-declaration-invalid", `plugin id "${pluginId}" cannot name a dependency root`);
}

function parseRecord(value: unknown): DependencySealRecord | null {
  if (!isRecord(value)) return null;
  const { dependencyId, platform, sealKey, archiveSha256, treeDigest: digest, executables, origin } = value;
  if (typeof dependencyId !== "string" || typeof platform !== "string" || typeof origin !== "string") return null;
  if (typeof sealKey !== "string" || !SHA256_HEX.test(sealKey)) return null;
  if (typeof archiveSha256 !== "string" || !SHA256_HEX.test(archiveSha256)) return null;
  if (typeof digest !== "string" || !SHA256_HEX.test(digest)) return null;
  if (!isRecord(executables) || !Object.values(executables).every((item) => typeof item === "string")) return null;
  return { dependencyId, platform: platform as PluginDependencyPlatform, sealKey, archiveSha256, treeDigest: digest, executables: executables as Record<string, string>, origin };
}

function parseReceipt(pluginId: string, text: string): DependencyReceipt {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new PluginDependencyError("dependency-seal-mismatch", `the dependency receipt of "${pluginId}" is not JSON`, { cause: error });
  }
  if (!isRecord(value) || value.schemaVersion !== 1 || value.pluginId !== pluginId || !Array.isArray(value.committed) || !Array.isArray(value.pending)) {
    throw new PluginDependencyError("dependency-seal-mismatch", `the dependency receipt of "${pluginId}" has an unknown shape`);
  }
  const target = value.pendingManifestSha256;
  if (target !== undefined && (typeof target !== "string" || !SHA256_HEX.test(target))) {
    throw new PluginDependencyError("dependency-seal-mismatch", "invalid pending manifest digest");
  }
  const committed = value.committed.map(parseRecord);
  const pending = value.pending.map((item): PendingDependencySeal | null => {
    if (!isRecord(item) || typeof item.dependencyId !== "string" || typeof item.sealKey !== "string" || !SHA256_HEX.test(item.sealKey)) return null;
    if (item.record === undefined) return { dependencyId: item.dependencyId, sealKey: item.sealKey };
    const record = parseRecord(item.record);
    return record !== null && record.dependencyId === item.dependencyId && record.sealKey === item.sealKey
      ? { dependencyId: item.dependencyId, sealKey: item.sealKey, record } : null;
  });
  if (committed.includes(null) || pending.includes(null)) {
    throw new PluginDependencyError("dependency-seal-mismatch", `the dependency receipt of "${pluginId}" has a malformed row`);
  }
  return { schemaVersion: 1, pluginId, committed: committed as DependencySealRecord[], pending: pending as PendingDependencySeal[], ...(target ? { pendingManifestSha256: target } : {}) };
}

async function fileDigest(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of streamReadOnlyFile(path)) hash.update(chunk);
  return hash.digest("hex");
}

/** Bind the identity to the descriptor whose bytes contribute to the seal. */
async function digestExecutable(path: string) {
  const file = await openReadOnlyFile(path);
  try {
    const before = await file.stat({ bigint: true });
    const hash = createHash("sha256");
    for await (const chunk of file.createReadStream({ autoClose: false })) hash.update(chunk);
    const identity = verifiedFileIdentity(before);
    if (!before.isFile() || before.nlink !== 1n || (before.mode & 0o222n) !== 0n
      || identity !== verifiedFileIdentity(await file.stat({ bigint: true }))) {
      throw new PluginDependencyError("dependency-seal-mismatch", "sealed executable changed during verification");
    }
    return { identity, sha256: hash.digest("hex") };
  } finally {
    await file.close();
  }
}

/** Digest lines for the tree as sealed: files, executables (by declaration, not file mode) and links. */
function digestOfTree(tree: DependencyTree, executables: Readonly<Record<string, string>>): string {
  const declared = new Set(Object.values(executables));
  const lines: Array<{ path: string; sha256: string; executable: boolean; symlink?: boolean }> = [];
  for (const entry of tree.entries.values()) {
    if (entry.kind === "file") lines.push({ path: entry.path, sha256: Buffer.isBuffer(entry.data) ? sha256Hex(entry.data) : entry.data.sha256, executable: declared.has(entry.path) });
    else if (entry.kind === "symlink") lines.push({ path: entry.path, sha256: sha256Hex(Buffer.from(entry.target, "utf8")), executable: false, symlink: true });
  }
  return treeDigest(lines);
}

export class PluginDependencyStore {
  private readonly deferred = new Map<string, string>();
  private readonly mutex = new KeyedMutex();
  private readonly verifiedThisBoot = new Map<string, { digest: string; identities: ReadonlyMap<string, string> }>();
  private readonly mismatched = new Set<string>();
  private readonly allowSymlinks: boolean;

  constructor(private readonly options: PluginDependencyStoreOptions) {
    this.allowSymlinks = options.allowSymlinks ?? process.platform !== "win32";
  }

  get dependencyRoot(): string {
    return join(this.options.runtimeRoot, PLUGIN_DEPENDENCY_ROOT_DIR);
  }

  get stagingRoot(): string {
    return join(this.options.runtimeRoot, DEPENDENCY_STAGING_DIR);
  }

  /** The sealed root of one artifact entry. */
  rootOf(pluginId: string, dependencyId: string, sealKey: string): string {
    assertPluginId(pluginId);
    return join(this.dependencyRoot, pluginId, dependencyId, sealKey);
  }

  private receiptPath(pluginId: string): string {
    assertPluginId(pluginId);
    return join(this.dependencyRoot, pluginId, RECEIPT_FILE);
  }

  private rootKey(pluginId: string, dependencyId: string, sealKey: string): string {
    return `root:${pluginId}/${dependencyId}/${sealKey}`;
  }

  private receiptKey(pluginId: string): string {
    return `receipt:${pluginId}`;
  }

  private async ensureDir(path: string): Promise<void> {
    this.options.assertRuntimeBoundary?.();
    await bindAveHomeFiles(path).mkdir(path, { recursive: true, mode: 0o700 });
  }

  /** Boot step, under the host-instance lock and before any install: interrupted staging never survives a restart. */
  async sweepStaging(): Promise<void> {
    await sweepDependencyStaging(this.options.runtimeRoot);
  }

  /** At boot a first install can have published roots before creating its registry row. */
  async abandonOrphanedPending(installed: ReadonlySet<string>): Promise<string[]> {
    const unresolved: string[] = [];
    const directories = await readdir(this.dependencyRoot, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    for (const directory of directories) {
      const id = directory.name;
      if (!directory.isDirectory() || !PLUGIN_ID.test(id) || installed.has(id)) continue;
      try {
        // A previous boot may have cleared its receipt before retiring all roots.
        const receipt = await this.readReceipt(id);
        if (receipt.pending.length || receipt.pendingManifestSha256) await this.abandon(id);
        else await this.retireRoots(id, new Set());
      } catch {
        unresolved.push(id);
      }
    }
    return unresolved;
  }

  async readReceipt(pluginId: string): Promise<DependencyReceipt> {
    let text: string;
    try {
      text = await readFile(this.receiptPath(pluginId), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { schemaVersion: 1, pluginId, committed: [], pending: [] };
      throw error;
    }
    return parseReceipt(pluginId, text);
  }

  private async writeReceipt(receipt: DependencyReceipt): Promise<void> {
    const path = this.receiptPath(receipt.pluginId);
    if (!receipt.pendingManifestSha256 && receipt.committed.length === 0 && receipt.pending.length === 0) {
      await bindAveHomeFiles(path).remove(path, { force: true });
      return;
    }
    await this.ensureDir(dirname(path));
    writeAveHomeAuthorityFile(path, `${JSON.stringify(receipt, null, 2)}\n`, 0o600);
  }

  private async updateReceipt(pluginId: string, change: (receipt: DependencyReceipt) => DependencyReceipt): Promise<DependencyReceipt> {
    return this.mutex.run([this.receiptKey(pluginId)], async () => {
      const next = change(await this.readReceipt(pluginId));
      await this.writeReceipt(next);
      return next;
    });
  }

  /** Announce the seal keys an install, update or repair is about to seal, before it seals them; earlier announcements stay. */
  async announce(pluginId: string, pending: readonly PendingDependencySeal[]): Promise<void> {
    await this.updateReceipt(pluginId, (receipt) => {
      const rows = [...receipt.pending];
      for (const row of pending) {
        if (!rows.some((item) => item.dependencyId === row.dependencyId && item.sealKey === row.sealKey)) rows.push({ dependencyId: row.dependencyId, sealKey: row.sealKey });
      }
      return { ...receipt, pending: rows };
    });
  }

  /** Attach a sealed record to its announced row. */
  async recordSealed(pluginId: string, record: DependencySealRecord): Promise<void> {
    await this.updateReceipt(pluginId, (receipt) => {
      const index = receipt.pending.findIndex((row) => row.dependencyId === record.dependencyId && row.sealKey === record.sealKey);
      if (index < 0) throw new Error(`lock contract: ${record.dependencyId}/${record.sealKey} was sealed without an announcement`);
      const pending = [...receipt.pending];
      pending[index] = { dependencyId: record.dependencyId, sealKey: record.sealKey, record };
      return { ...receipt, pending };
    });
  }

  /** The sealed record of this exact artifact entry, from the committed rows or a sealed announcement. */
  async sealedRecord(pluginId: string, dependencyId: string, sealKey: string): Promise<DependencySealRecord | undefined> {
    const receipt = await this.readReceipt(pluginId);
    return receipt.committed.find((row) => row.dependencyId === dependencyId && row.sealKey === sealKey)
      ?? receipt.pending.find((row) => row.dependencyId === dependencyId && row.sealKey === sealKey)?.record;
  }

  /** Persist the complete candidate before promotion. Reused roots and removals belong to the transaction too. */
  async prepareGeneration(pluginId: string, manifestSha256: string, records: readonly DependencySealRecord[]): Promise<void> {
    await this.updateReceipt(pluginId, (receipt) => ({
      ...receipt, pendingManifestSha256: manifestSha256,
      pending: records.map((record) => ({ dependencyId: record.dependencyId, sealKey: record.sealKey, record })),
    }));
  }

  /** Only a durable registry generation can finish the transaction. A rollback keeps its predecessor. */
  async reconcileGeneration(pluginId: string, manifestSha256: string): Promise<void> {
    const receipt = await this.readReceipt(pluginId);
    if (receipt.pendingManifestSha256 !== manifestSha256) {
      if (receipt.pendingManifestSha256 || receipt.pending.length) await this.abandon(pluginId);
      // A completed commit clears pending rows even if an open file delays retirement.
      else await this.retire(pluginId);
      return;
    }
    const records = receipt.pending.map(({ record }) => {
      if (!record) throw new PluginDependencyError("dependency-seal-mismatch", "incomplete pending generation");
      return record;
    });
    await this.commitGeneration(pluginId, manifestSha256, records);
  }

  async commitGeneration(pluginId: string, manifestSha256: string, records: readonly DependencySealRecord[]): Promise<void> {
    this.deferred.set(pluginId, manifestSha256);
    await this.commit(pluginId, records);
  }

  async retryDeferredCommit(pluginId: string): Promise<void> {
    const digest = this.deferred.get(pluginId);
    if (digest) await this.reconcileGeneration(pluginId, digest);
  }

  /** Activation: the new seals become the committed set, the announcement ends, and unreferenced roots retire. */
  async commit(pluginId: string, records: readonly DependencySealRecord[]): Promise<void> {
    await this.updateReceipt(pluginId, () => ({ schemaVersion: 1, pluginId, committed: [...records], pending: [] }));
    this.deferred.delete(pluginId);
    await this.retire(pluginId);
  }

  /** Cancel promotion immediately, but keep the keys as retry markers until retirement succeeds. */
  async abandon(pluginId: string): Promise<void> {
    const abandoned = await this.updateReceipt(pluginId, (receipt) => ({
      schemaVersion: 1, pluginId, committed: receipt.committed,
      pending: receipt.pending.map(({ dependencyId, sealKey }) => ({ dependencyId, sealKey })),
    }));
    this.deferred.delete(pluginId);
    const keys = new Set(abandoned.pending.map((row) => this.rootKey(pluginId, row.dependencyId, row.sealKey)));
    await this.retireRoots(pluginId, keys);
    if (keys.size) {
      await this.updateReceipt(pluginId, (receipt) => ({
        ...receipt,
        pending: receipt.pending.filter((row) => row.record || !keys.has(this.rootKey(pluginId, row.dependencyId, row.sealKey))),
      }));
    }
  }

  /** Uninstall: drops every reference, then removes the roots that no receipt names. The plugin's data/ is elsewhere and untouched. */
  async removePlugin(pluginId: string): Promise<void> {
    assertPluginId(pluginId);
    // Nothing was ever installed for this plugin: write no receipt and create no folder.
    if ((await readdir(join(this.dependencyRoot, pluginId)).catch(() => null)) === null) return;
    await this.updateReceipt(pluginId, () => ({ schemaVersion: 1, pluginId, committed: [], pending: [] }));
    this.deferred.delete(pluginId);
    await this.retire(pluginId);
    const pluginDir = join(this.dependencyRoot, pluginId);
    const left = await readdir(pluginDir).catch(() => null);
    if (left !== null && left.length === 0) await bindAveHomeFiles(pluginDir).remove(pluginDir, { recursive: true, force: true });
  }

  /** Counts roots removed after rechecking live references under lock, without retaining their paths. */
  async retire(pluginId: string): Promise<number> {
    return this.retireRoots(pluginId);
  }

  private async retireRoots(pluginId: string, abandoned?: ReadonlySet<string>): Promise<number> {
    const pluginDir = join(this.dependencyRoot, pluginId);
    assertPluginId(pluginId);
    let removed = 0;
    async function* list(dir: string) {
      try {
        yield* await openReadOnlyDirectory(dir);
      } catch (error) {
        if (abandoned && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    for await (const dependencyDir of list(pluginDir)) {
      if (!dependencyDir.isDirectory()) continue;
      const dependencyId = dependencyDir.name;
      const dir = join(pluginDir, dependencyId);
      for await (const root of list(dir)) {
        const sealKey = root.name;
        const key = this.rootKey(pluginId, dependencyId, sealKey);
        await this.mutex.run([key, this.receiptKey(pluginId)], async () => {
          const receipt = await this.readReceipt(pluginId);
          const live = receipt.committed.some((row) => row.dependencyId === dependencyId && row.sealKey === sealKey)
            || receipt.pending.some((row) => row.dependencyId === dependencyId && row.sealKey === sealKey
              && (row.record || !abandoned?.has(key)));
          if (live) return;
          const path = join(pluginDir, dependencyId, sealKey);
          try {
            await this.makeWritable(path);
            await bindAveHomeFiles(path).remove(path, { recursive: true, force: true });
          } catch (error) {
            // A file still open (Windows) keeps the root until the next retirement; nothing references it.
            this.options.onRetireFailure?.(path, error);
            if (abandoned) throw error;
            return;
          }
          this.verifiedThisBoot.delete(path);
          this.mismatched.delete(path);
          removed += 1;
        });
      }
      // Only an empty directory can be removed. Avoid listing all surviving roots again.
      await bindAveHomeFiles(dir).rmdir(dir).catch(() => undefined);
    }
    return removed;
  }

  private async requireSpace(needed: number): Promise<number> {
    const available = this.options.availableBytes
      ? await this.options.availableBytes(this.stagingRoot)
      : await availableFileSystemBytes(this.stagingRoot);
    if (available < needed) throw new PluginDependencyError("dependency-archive-limit", `staging needs ${needed} bytes, only ${available} available`);
    return available;
  }

  private async download(path: string, selected: SelectedDependencyArtifact, fetchArchive: DependencyArchiveFetch): Promise<void> {
    const { artifact, declaration } = selected;
    await this.ensureDir(this.stagingRoot);
    await this.requireSpace(artifact.size);
    const file = await bindAveHomeFiles(path).createExclusive(path, 0o600);
    let size = 0;
    const hash = createHash("sha256");
    const mismatch = () => new PluginDependencyError("dependency-size-mismatch", `dependency "${declaration.id}" downloaded ${size} bytes, the manifest pins ${artifact.size}`);
    try {
      const source = await fetchArchive(selected);
      for await (const chunk of Buffer.isBuffer(source) ? [source] : source) {
        size += chunk.byteLength;
        if (size > artifact.size) throw mismatch();
        await this.requireSpace(chunk.byteLength);
        hash.update(chunk);
        await file.write(chunk);
      }
    } finally {
      await file.close();
    }
    if (size !== artifact.size) throw mismatch();
    if (hash.digest("hex") !== artifact.sha256) throw new PluginDependencyError("dependency-digest-mismatch", `dependency "${declaration.id}" failed SHA-256 verification`);
    if ((await lstat(path)).size !== artifact.size || await fileDigest(path) !== artifact.sha256) {
      throw new PluginDependencyError("dependency-digest-mismatch", `staged dependency "${declaration.id}" changed`);
    }
  }

  /**
   * Seal one artifact, or reuse its root when a matching seal is already there. Fetch, size and digest check, streaming decode,
   * extraction, relocatability and the tree digest all run in staging; only a complete root is published by rename.
   */
  async seal(pluginId: string, selected: SelectedDependencyArtifact, fetchArchive: DependencyArchiveFetch): Promise<DependencySealRecord> {
    const { declaration, artifact, platform, sealKey, origin } = selected;
    const root = this.rootOf(pluginId, declaration.id, sealKey);
    return this.mutex.run([this.rootKey(pluginId, declaration.id, sealKey)], async () => {
      const existing = await this.readSealMirror(root);
      if (existing !== undefined) {
        if (existing === null || existing.sealKey !== sealKey || existing.archiveSha256 !== artifact.sha256) {
          throw new PluginDependencyError("dependency-seal-mismatch", `the sealed root of "${declaration.id}" does not match its seal`);
        }
        return existing;
      }
      const staging = join(this.stagingRoot, randomBytes(12).toString("hex"));
      const verifiedPath = `${staging}.download`;
      try {
        await this.download(verifiedPath, selected, fetchArchive);
        const available = await this.requireSpace(1);
        const limits = { ...this.options.limits, maxEntryUncompressedBytes: available, maxTotalUncompressedBytes: available };
        await bindAveHomeFiles(staging).mkdir(staging, { mode: 0o700 });
        const tree = await extractVerifiedArtifact({
          dependencyId: declaration.id, artifact, verifiedPath, staging, limits, allowSymlinks: this.allowSymlinks,
          requireSpace: (bytes) => this.requireSpace(bytes),
        });
        assertRelocatable(declaration.id, tree, platform, artifact.executables);
        const record: DependencySealRecord = {
          dependencyId: declaration.id, platform, sealKey, archiveSha256: artifact.sha256,
          treeDigest: digestOfTree(tree, artifact.executables), executables: { ...artifact.executables }, origin,
        };
        await this.protectTree(staging, tree, artifact.executables, record);
        await this.ensureDir(dirname(root));
        await bindAveHomeFiles(root).rename(staging, root);
        return record;
      } catch (error) {
        await this.makeWritable(staging);
        await bindAveHomeFiles(staging).remove(staging, { recursive: true, force: true });
        throw error;
      } finally {
        await bindAveHomeFiles(verifiedPath).remove(verifiedPath, { force: true });
      }
    });
  }

  private async protectTree(staging: string, tree: DependencyTree, executables: Readonly<Record<string, string>>, record: DependencySealRecord): Promise<void> {
    const files = bindAveHomeFiles(staging);
    const declared = new Set(Object.values(executables));
    const ordered = [...tree.entries.values()].sort((a, b) => a.path.localeCompare(b.path));
    const target = (relPath: string) => join(staging, ...relPath.split(posix.sep));
    for (const entry of ordered) {
      if (entry.kind === "directory") await files.mkdir(target(entry.path), { recursive: true, mode: 0o755 });
    }
    for (const entry of ordered) {
      if (entry.kind === "symlink") await files.symlink(entry.target, target(entry.path));
    }
    const mirror = `${JSON.stringify(record, null, 2)}\n`;
    await this.requireSpace(Buffer.byteLength(mirror));
    await files.write(join(staging, SEAL_MIRROR_FILE), Buffer.from(mirror), { flag: "wx", mode: 0o444 });
    // File creation modes alone do not set the read-only attribute on every filesystem.
    const protect = async (path: string, mode: number) => {
      await files.chmod(path, mode);
      if (((await lstat(path)).mode & 0o222) !== 0) {
        throw new PluginDependencyError("dependency-seal-mismatch", "could not protect a sealed file");
      }
    };
    await protect(join(staging, SEAL_MIRROR_FILE), 0o444);
    for (const entry of ordered) {
      if (entry.kind === "file") await protect(target(entry.path), declared.has(entry.path) ? 0o555 : 0o444);
    }
    if (process.platform === "win32") return;
    for (const entry of ordered) if (entry.kind === "directory") await files.chmod(target(entry.path), 0o755);
    await files.chmod(staging, 0o755);
  }

  /** Read-only files cannot be removed on Windows; restore write access before deleting a root. */
  private async makeWritable(path: string): Promise<void> {
    if (process.platform !== "win32") return;
    const walk = async (current: string): Promise<void> => {
      const info = await lstat(current).catch(() => null);
      if (info === null) return;
      if (info.isDirectory()) {
        for (const name of await readdir(current)) await walk(join(current, name));
      }
      if (!info.isSymbolicLink()) await bindAveHomeFiles(current).chmod(current, info.isDirectory() ? 0o755 : 0o644).catch(() => undefined);
    };
    await walk(path);
  }

  /** Undefined: no root. Null: a root whose seal mirror is missing or malformed. */
  private async readSealMirror(root: string): Promise<DependencySealRecord | null | undefined> {
    const info = await lstat(root).catch(() => null);
    if (info === null) return undefined;
    if (!info.isDirectory()) return null;
    try {
      return parseRecord(JSON.parse(await readFile(join(root, SEAL_MIRROR_FILE), "utf8")));
    } catch {
      return null;
    }
  }

  /** Recomputes a sealed root's tree digest from disk; any entry other than a folder, file or link is a mismatch. */
  private async digestOnDisk(root: string, executables: Readonly<Record<string, string>>, identities: Map<string, string>): Promise<string> {
    const declared = new Set(Object.values(executables));
    const canonicalRoot = process.platform === "win32" ? undefined : realpathSync.native(root);
    const lines: Array<{ path: string; sha256: string; executable: boolean; symlink?: boolean }> = [];
    const walk = async (dir: string, prefix: string): Promise<void> => {
      for (const name of await readdir(dir)) {
        const relPath = prefix ? `${prefix}/${name}` : name;
        const abs = join(dir, name);
        const info = await lstat(abs);
        if (info.isFile() && (info.mode & 0o222) !== 0) throw new PluginDependencyError("dependency-seal-mismatch", "a sealed file is writable");
        if (relPath === SEAL_MIRROR_FILE && info.isFile() && info.nlink === 1) continue;
        if (info.isDirectory()) await walk(abs, relPath);
        else if (info.isSymbolicLink()) lines.push({ path: relPath, sha256: sha256Hex(Buffer.from(await readlink(abs), "utf8")), executable: false, symlink: true });
        else if (info.isFile() && info.nlink === 1) {
          const executable = declared.has(relPath);
          if (executable && canonicalRoot) {
            const { identity, sha256 } = await digestExecutable(abs);
            identities.set(abs, identity);
            identities.set(join(canonicalRoot, relPath), identity);
            lines.push({ path: relPath, sha256, executable });
          } else lines.push({ path: relPath, sha256: await fileDigest(abs), executable });
        } else throw new PluginDependencyError("dependency-seal-mismatch", `${relPath} in a sealed root is not a plain file, folder or link`);
      }
    };
    await walk(root, "");
    return treeDigest(lines);
  }

  /**
   * The sealed executable for a worker of this plugin, from this plugin's own receipt. The first resolution of each root per boot
   * recomputes its tree digest; a mismatch marks it and refuses, and nothing repairs it in place.
   */
  async resolveExecutable(pluginId: string, dependencyId: string, sealKey: string, executable: string) {
    const record = await this.sealedRecord(pluginId, dependencyId, sealKey);
    if (record === undefined) throw new PluginDependencyError("dependency-not-ready", `plugin "${pluginId}" has no sealed dependency "${dependencyId}" for its current declaration`);
    const relPath = Object.hasOwn(record.executables, executable) ? record.executables[executable] : undefined;
    if (relPath === undefined) throw new PluginDependencyError("dependency-executable-unknown", `dependency "${dependencyId}" declares no executable "${executable}"`);
    const root = this.rootOf(pluginId, dependencyId, record.sealKey);
    const identities = await this.verifyRoot(pluginId, record, root);
    const path = resolve(root, ...relPath.split(posix.sep));
    if (!path.startsWith(root + sep)) throw new PluginDependencyError("dependency-seal-mismatch", `executable "${executable}" escapes its sealed root`);
    const assertExecutable = (file: string) => {
      const expected = identities.get(file);
      if (!expected || identities.get(realpathSync.native(file)) !== expected
        || verifiedFileIdentity(lstatSync(file, { bigint: true })) !== expected) {
        throw new PluginDependencyError("dependency-seal-mismatch", "sealed executable changed after verification");
      }
      return expected;
    };
    if (process.platform !== "win32") assertExecutable(path);
    return { root, path, record, assertExecutable };
  }

  private async verifyRoot(pluginId: string, record: DependencySealRecord, root: string) {
    return this.mutex.run([this.rootKey(pluginId, record.dependencyId, record.sealKey)], async () => {
      if (this.mismatched.has(root)) throw new PluginDependencyError("dependency-seal-mismatch", `the sealed root of "${record.dependencyId}" failed verification this session`);
      // A writable directory allows replacement even when the file's read-only attribute was set.
      const cached = this.verifiedThisBoot.get(root);
      if (cached?.digest === record.treeDigest) return cached.identities;
      const identities = new Map<string, string>();
      const mirror = await this.readSealMirror(root);
      if (mirror === undefined) throw new PluginDependencyError("dependency-not-ready", `the sealed root of "${record.dependencyId}" is missing`);
      let digest: string | null = null;
      try {
        digest = mirror === null ? null : await this.digestOnDisk(root, record.executables, identities);
      } catch (error) {
        if (!(error instanceof PluginDependencyError)) throw error;
      }
      if (digest !== record.treeDigest || mirror?.sealKey !== record.sealKey) {
        this.mismatched.add(root);
        throw new PluginDependencyError("dependency-seal-mismatch", `the sealed root of "${record.dependencyId}" no longer matches the digest recorded at sealing`);
      }
      if (process.platform !== "win32") this.verifiedThisBoot.set(root, { digest, identities });
      return identities;
    });
  }

  /** True when this session found the root's tree changed since sealing. */
  isMismatched(pluginId: string, dependencyId: string, sealKey: string): boolean {
    return this.mismatched.has(this.rootOf(pluginId, dependencyId, sealKey));
  }

  /** Whether a committed root is on disk (no digest check). */
  async hasRoot(pluginId: string, dependencyId: string, sealKey: string): Promise<boolean> {
    return (await this.readSealMirror(this.rootOf(pluginId, dependencyId, sealKey))) !== undefined;
  }
}
