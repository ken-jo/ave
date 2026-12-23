import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import { basename, join } from "node:path";
import { createLogger } from "../lib/logger.js";
import { renameDirectoryOnce } from "../lib/transient-fs-lock-retry.js";
import {
  CodexExecutableArtifactError, codexCompanionSource, copyExecutableFile, copyNativeExecutableFile, hashExecutableFile, openExecutableFile,
  verifyCodexExecutableArtifact, verifySealedFiles, type CodexExecutableArtifact, type ExecutableArtifactFile,
} from "./codex-executable-artifact.js";
import {
  assertCodexLocations, assertCodexPrivateRuntimeDirectory, createPrivateDirectories, createPrivateObjects, createPrivateTempDirectory,
  type CodexLocationTrustInputs,
} from "./codex-executable-location.js";
import { isNativeExecutableFile } from "./native-executable-format.js";
import { currentProcessId, processAlive } from "./process-liveness.js";

const log = createLogger("subscription-runtime-copies");

// A runtime root holds private copies of one CLI. A copy lives at `<prefix>-<sha256>`, so a start with unchanged source bytes reuses it after the
// same checks a new copy gets. `<prefix>-XXXXXX` is a staging copy (or one left by an older Ave); `.stale` marks a copy claimed for removal.
interface CopyLayout {
  readonly prefix: "executable" | "artifact";
  // The file every live copy has; a `.stale` copy may already have lost it.
  readonly primary: string;
  readonly files: ReadonlySet<string>;
  // On macOS a copy may hold the app bundle instead, because its signature is valid only inside the bundle.
  readonly bundle: boolean;
}

const BUNDLE = "claude.app";
const BUNDLE_EXECUTABLE = `${BUNDLE}/Contents/MacOS/claude`;

function layout(prefix: CopyLayout["prefix"], names: readonly [string, ...string[]], bundle = false): CopyLayout {
  return Object.freeze({
    prefix,
    primary: names[0],
    files: new Set(names),
    bundle,
  });
}

const exe = (platform: NodeJS.Platform, name: string): string => platform === "win32" ? `${name}.exe` : name;
const claudeLayout = (platform: NodeJS.Platform) => layout("executable", [exe(platform, "runtime")], platform === "darwin");
const codexLayout = (platform: NodeJS.Platform) => layout("artifact", [exe(platform, "codex"), exe(platform, "codex-code-mode-host")]);

const isPrimary = (copy: CopyLayout, name: string): boolean => name === copy.primary || copy.bundle && name === BUNDLE_EXECUTABLE;

interface CopySource {
  // Relative to the copy directory, with "/" separators.
  readonly name: string;
  readonly source: string;
  readonly contentHash: string;
  readonly trustInputs?: CodexLocationTrustInputs;
  // A bundle file that is not native code.
  readonly resource?: boolean;
}

export interface SubscriptionRuntimeCopy {
  readonly directory: string;
  // True when an existing copy passed the reuse checks.
  readonly reused: boolean;
  // After the copy passed every check: sweep the other unreferenced copies once per root, and again after each new copy.
  readonly admitted: () => Promise<void>;
  // Drops this hold; the copy stays for the next start.
  readonly release: () => Promise<void>;
  // Drops this hold and removes the copy unless another holder keeps it.
  readonly reject: () => Promise<void>;
}

const LEASE_NAME = /^lease-([1-9]\d{0,9})$/u;
// This process's holds per copy directory; each hold makes sure `lease-<pid>` is on disk before it returns, so another Ave process keeps the copy.
const holds = new Map<string, number>();
// Lease writes and unlinks per directory run in order, so a late unlink never removes a newer hold's lease. Settled tails are dropped.
const leaseOps = new Map<string, Promise<void>>();
// Held copies that passed every check in this process; cleared when the last hold goes or a holder rejects the copy.
const verified = new Set<string>();
// Runtime roots swept by this process; later starts sweep again only after they publish a new copy.
const swept = new Set<string>();

function leaseOp(directory: string, op: () => Promise<void>): Promise<void> {
  const next = (leaseOps.get(directory) ?? Promise.resolve()).then(op);
  const tail = next.catch(() => undefined);
  leaseOps.set(directory, tail);
  void tail.then(() => {
    if (leaseOps.get(directory) === tail) leaseOps.delete(directory);
  });
  return next;
}

function drop(directory: string): boolean {
  const count = holds.get(directory) ?? 0;
  if (count > 1) holds.set(directory, count - 1);
  else {
    holds.delete(directory);
    verified.delete(directory);
  }
  return count <= 1;
}

async function writeLease(directory: string): Promise<void> {
  if (!holds.has(directory)) return;
  const lease = join(directory, `lease-${currentProcessId()}`);
  try {
    await fs.writeFile(lease, "", { flag: "wx", mode: 0o600 });
  } catch (error) {
    // The lease of an earlier hold, or one left under this pid by an exited process, is adopted; the sweep only accepts regular lease files.
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
}

async function removeLease(directory: string): Promise<void> {
  if (holds.has(directory)) return;
  const lease = join(directory, `lease-${currentProcessId()}`);
  await fs.unlink(lease);
}

async function hold(directory: string): Promise<void> {
  holds.set(directory, (holds.get(directory) ?? 0) + 1);
  try {
    await leaseOp(directory, () => writeLease(directory));
  } catch (error) {
    drop(directory);
    throw error;
  }
}

async function release(directory: string): Promise<void> {
  if (!drop(directory)) return;
  await leaseOp(directory, () => removeLease(directory)).catch(() => undefined);
}

function moveHold(from: string, to: string): void {
  const count = holds.get(from);
  holds.delete(from);
  if (count) holds.set(to, (holds.get(to) ?? 0) + count);
}

interface CopyContents {
  readonly pids: readonly number[];
  readonly files: readonly string[];
  readonly bytes: number;
}

// The regular files below one bundle directory, or null when it is a link or holds anything but directories and regular files.
async function bundleFiles(directory: string, name = BUNDLE): Promise<{ readonly name: string; readonly bytes: number }[] | null> {
  const stat = await fs.lstat(directory);
  if (stat.isFile()) return [{ name, bytes: stat.size }];
  if (!stat.isDirectory()) return null;
  const files: { readonly name: string; readonly bytes: number }[] = [];
  for (const entry of (await fs.readdir(directory)).sort()) {
    const nested = await bundleFiles(join(directory, entry), `${name}/${entry}`);
    if (!nested) return null;
    files.push(...nested);
  }
  return files;
}

// Remove a copied bundle entry by entry; a link is unlinked, never followed.
async function removeBundle(path: string): Promise<void> {
  if (!(await fs.lstat(path)).isDirectory()) return fs.unlink(path);
  for (const entry of await fs.readdir(path)) await removeBundle(join(path, entry));
  await fs.rmdir(path);
}

// The contents of an Ave copy, or null when the entry is not exactly one: a real directory (never a link or junction) holding only regular
// files, the layout's runtime files (or its app bundle) plus leases, with its primary file unless it is already claimed.
async function copyContents(directory: string, copy: CopyLayout): Promise<CopyContents | null> {
  const stat = await fs.lstat(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink()) return null;
  const pids: number[] = [];
  const files: string[] = [];
  let bytes = 0;
  for (const entry of await fs.readdir(directory)) {
    if (copy.bundle && entry === BUNDLE) {
      const nested = await bundleFiles(join(directory, entry));
      if (!nested) return null;
      for (const file of nested) {
        files.push(file.name);
        bytes += file.bytes;
      }
      continue;
    }
    const lease = LEASE_NAME.exec(entry);
    if (!copy.files.has(entry) && !lease) return null;
    if (!lease && !/^(?:runtime|codex|codex-code-mode-host)(?:\.exe)?$/u.test(entry)) return null;
    const path = join(directory, entry);
    const file = await fs.lstat(path);
    if (!file.isFile() || file.isSymbolicLink()) return null;
    bytes += file.size;
    if (lease) pids.push(Number(lease[1]));
    else files.push(entry);
  }
  return files.some((file) => isPrimary(copy, file)) || directory.endsWith(".stale") ? { pids, files, bytes } : null;
}

// Remove one unreferenced copy file by file, never following links. The rename claims it first: Windows refuses it while any handle inside is
// open. A running image allows the rename but not the unlink, so a copy whose primary file cannot go is renamed back; one that lost its primary
// stays claimed for the next sweep. Returns false when the copy was kept.
async function removeCopy(directory: string, copy: CopyLayout, reason: "unreferenced" | "rejected"): Promise<boolean> {
  // This process's own hold counts whatever the lease files say; a lease under this pid without a hold is from an exited process.
  const leased = (key: string, pids: readonly number[]): boolean =>
    holds.has(key) || pids.some((pid) => pid !== currentProcessId() && processAlive(pid));
  const contents = await copyContents(directory, copy);
  if (!contents || leased(directory, contents.pids)) return false;
  const claimed = directory.endsWith(".stale") ? directory : `${directory}.stale`;
  const restore = async (): Promise<false> => {
    if (claimed !== directory) await renameDirectoryOnce(claimed, directory).catch(() => undefined);
    return false;
  };
  if (claimed !== directory) {
    try { await renameDirectoryOnce(directory, claimed); } catch { return false; }
    // A hold may have written its lease between the first check and the claim.
    const recheck = await copyContents(claimed, copy).catch(() => null);
    if (!recheck || leased(directory, recheck.pids)) return restore();
  }
  const files = [...contents.files].sort((left, right) => Number(isPrimary(copy, right)) - Number(isPrimary(copy, left)));
  for (const [index, file] of files.entries()) {
    const path = join(claimed, file);
    try {
      await fs.unlink(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      return index === 0 ? restore() : false;
    }
  }
  for (const entry of await fs.readdir(claimed)) {
    const lease = join(claimed, entry);
    if (LEASE_NAME.test(entry)) await fs.unlink(lease);
    else if (copy.bundle && entry === BUNDLE) await removeBundle(join(claimed, entry));
  }
  await fs.rmdir(claimed);
  log.info({ event: "subscription_runtime_copy_removed", copy: basename(directory), bytes: contents.bytes, reason },
    "subscription_runtime_copy_removed");
  return true;
}

// Remove the root's Ave copies that no live Ave process holds, except `current`. A locked, running or leased copy stays for a later sweep.
async function sweepStaleCopies(runtimeDirectory: string, current: string, copy: CopyLayout): Promise<void> {
  // The prefix is fixed here, whatever the layout says.
  const prefix = copy.prefix === "artifact" ? "artifact" : "executable";
  const name = new RegExp(`^${prefix}-(?:[0-9a-f]{64}|[A-Za-z0-9]{6})(?:\\.stale)?$`, "u");
  for (const entry of await fs.readdir(runtimeDirectory)) {
    const directory = join(runtimeDirectory, entry);
    if (!name.test(entry) || directory === current) continue;
    await removeCopy(directory, copy, "unreferenced").catch(() => false);
  }
}

// Drop this process's own unpublished staging copy, file by file; an entry it did not create keeps the directory.
async function discardStaging(staging: string, copy: CopyLayout): Promise<void> {
  await release(staging);
  for (const entry of await fs.readdir(staging)) {
    const path = join(staging, entry);
    if (copy.files.has(entry) || LEASE_NAME.test(entry)) await fs.unlink(path);
    else if (copy.bundle && entry === BUNDLE) await removeBundle(path);
  }
  await fs.rmdir(staging);
}

const sealedFiles = (directory: string, sources: readonly CopySource[]): ExecutableArtifactFile[] =>
  sources.map((file) => Object.freeze({ executable: join(directory, file.name), contentHash: file.contentHash }));

function artifactOf(directory: string, sources: readonly CopySource[]): CodexExecutableArtifact {
  const [primary, companion] = sources;
  if (!primary) throw new CodexExecutableArtifactError();
  return Object.freeze({
    executable: join(directory, primary.name), contentHash: primary.contentHash,
    companion: companion ? Object.freeze({ executable: join(directory, companion.name), contentHash: companion.contentHash }) : null,
  });
}

// Hold and admit an existing keyed copy. Its files must be exactly the expected set, sealed with the expected hashes in a private directory, and
// native; a copy that fails any check is never run and is removed when no one else holds it. A copy this process holds and already checked is not
// checked again here: every spawn from it re-verifies its location, mode and hashes first.
async function reuseCopy(
  directory: string, copy: CopyLayout, sources: readonly CopySource[], platform: NodeJS.Platform, arch: NodeJS.Architecture,
): Promise<"reused" | "absent" | "invalid"> {
  let contents: CopyContents | null;
  try {
    contents = await copyContents(directory, copy);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "absent" : "invalid";
  }
  if (!contents || contents.files.length !== sources.length || !sources.every((file) => contents.files.includes(file.name))) return "invalid";
  try {
    await hold(directory);
  } catch {
    return "invalid";
  }
  if (verified.has(directory)) return "reused";
  try {
    await verifySealedFiles(directory, sealedFiles(directory, sources));
    for (const file of sources) {
      if (file.resource) continue;
      const opened = await openExecutableFile(join(directory, file.name));
      try {
        if (!await isNativeExecutableFile(opened, platform, arch)) throw new CodexExecutableArtifactError();
      } finally { await opened.close(); }
    }
    verified.add(directory);
    return "reused";
  } catch {
    await release(directory);
    await removeCopy(directory, copy, "rejected").catch(() => false);
    return "invalid";
  }
}

// Copy into a fresh held staging directory, then publish it at the keyed name in one attempt. When another process published the same bytes
// first, that copy is reused and the staging copy dropped; when the name holds anything else, the staging copy runs and a later sweep removes it.
async function createCopy(
  runtimeDirectory: string, keyed: string, copy: CopyLayout, sources: readonly CopySource[], platform: NodeJS.Platform, arch: NodeJS.Architecture,
  reuseOnCollision: boolean,
): Promise<{ readonly directory: string; readonly reused: boolean }> {
  const staging = await createPrivateTempDirectory(join(runtimeDirectory, `${copy.prefix}-`));
  try {
    await hold(staging);
    await assertCodexPrivateRuntimeDirectory(staging, "native");
    const parents = new Set(sources.flatMap(({ name }) =>
      name.split("/").slice(0, -1).map((_, index, parts) => join(staging, ...parts.slice(0, index + 1)))));
    await createPrivateDirectories([...parents]);
    await createPrivateObjects(async (created) => {
      for (const file of sources) {
        const copied = file.resource ? await copyExecutableFile(file.source, join(staging, file.name))
          : await copyNativeExecutableFile(file.source, join(staging, file.name), platform, arch, "native", file.trustInputs ?? {});
        created.push(copied.executable);
        if (copied.contentHash !== file.contentHash) throw new CodexExecutableArtifactError("Executable changed while copying");
      }
    });
  } catch (error) {
    await discardStaging(staging, copy).catch(() => undefined);
    throw error;
  }
  try {
    await renameDirectoryOnce(staging, keyed);
  } catch {
    if (reuseOnCollision && await reuseCopy(keyed, copy, sources, platform, arch) === "reused") {
      await discardStaging(staging, copy).catch(() => undefined);
      return { directory: keyed, reused: true };
    }
    return { directory: staging, reused: false };
  }
  moveHold(staging, keyed);
  return { directory: keyed, reused: false };
}

async function openCopy(
  runtimeDirectory: string, copy: CopyLayout, key: string, sources: readonly CopySource[], platform: NodeJS.Platform, arch: NodeJS.Architecture,
): Promise<SubscriptionRuntimeCopy> {
  const keyed = join(runtimeDirectory, `${copy.prefix}-${key}`);
  const existing = await reuseCopy(keyed, copy, sources, platform, arch);
  const { directory, reused } = existing === "reused" ? { directory: keyed, reused: true }
    : await createCopy(runtimeDirectory, keyed, copy, sources, platform, arch, existing === "absent");
  // Each handle drops its hold once, however often release and reject are called.
  let held = true;
  const releaseOnce = async (): Promise<void> => {
    if (!held) return;
    held = false;
    await release(directory);
  };
  return Object.freeze({
    directory,
    reused,
    admitted: async () => {
      if (held) verified.add(directory);
      if (reused && swept.has(runtimeDirectory)) return;
      swept.add(runtimeDirectory);
      await sweepStaleCopies(runtimeDirectory, directory, copy).catch(() => undefined);
    },
    release: releaseOnce,
    reject: async () => {
      verified.delete(directory);
      await releaseOnce();
      await removeCopy(directory, copy, "rejected").catch(() => false);
    },
  });
}

interface ClaudeCodeSource {
  // Changes with any installed byte: the executable's hash, or for an app bundle a hash over every file name and hash.
  readonly key: string;
  // The executable first.
  readonly files: readonly CopySource[];
}

// Admit and hash the installed Claude Code CLI: its single file, or on macOS every file of the app bundle whose main executable it is.
export async function readClaudeCodeSource(
  source: string, platform: NodeJS.Platform, trustInputs: CodexLocationTrustInputs,
): Promise<ClaudeCodeSource> {
  await assertCodexLocations([{ path: source, kind: "executable", routeKind: "native" }], trustInputs);
  const bundle = platform === "darwin" ? /^(.+\.app)\/Contents\/MacOS\/claude$/u.exec(source)?.[1] : undefined;
  if (!bundle) {
    const contentHash = await hashSource(source);
    return { key: contentHash, files: [{ name: claudeLayout(platform).primary, source, contentHash, trustInputs }] };
  }
  const found = await bundleFiles(bundle);
  if (!found) throw new CodexExecutableArtifactError("Application bundle holds an unsupported entry");
  const names = [BUNDLE_EXECUTABLE, ...found.map((file) => file.name).filter((name) => name !== BUNDLE_EXECUTABLE)];
  const entries = names.map((name) => ({ name, path: join(bundle, name.slice(BUNDLE.length)) }));
  await assertCodexLocations(entries.map(({ path }) => ({ path, kind: "executable" as const, routeKind: "native" as const })), trustInputs);
  const files: CopySource[] = [];
  for (const { name, path } of entries) {
    files.push({ name, source: path, contentHash: await hashSource(path), trustInputs, resource: name !== BUNDLE_EXECUTABLE });
  }
  return { key: copyKey(files), files };
}

// Hold a private copy of the Claude Code CLI with the bytes of `content`; its files come in the same order, the executable first.
export async function openClaudeCodeRuntimeCopy(
  content: ClaudeCodeSource, runtimeDirectory: string, platform: NodeJS.Platform, arch: NodeJS.Architecture,
): Promise<SubscriptionRuntimeCopy & { readonly files: readonly [ExecutableArtifactFile, ...ExecutableArtifactFile[]] }> {
  const opened = await openCopy(runtimeDirectory, claudeLayout(platform), content.key, content.files, platform, arch);
  const [executable, ...resources] = sealedFiles(opened.directory, content.files);
  if (!executable) throw new CodexExecutableArtifactError();
  return Object.freeze({ ...opened, files: [executable, ...resources] as const });
}

const copyKey = (sources: readonly CopySource[]): string =>
  createHash("sha256").update(sources.map((file) => `${file.name}:${file.contentHash}`).join("\n")).digest("hex");

// The caller already admitted `path`; the copy rehashes the bytes it copies and refuses a change.
async function hashSource(path: string): Promise<string> {
  const file = await openExecutableFile(path);
  try { return await hashExecutableFile(file); } finally { await file.close(); }
}

// Hold a private copy of the Codex CLI and its optional native companion, keyed by both hashes, and return the verified artifact.
export async function openCodexRuntimeCopy(
  source: string, runtimeDirectory: string, platform: NodeJS.Platform, arch: NodeJS.Architecture,
): Promise<{ readonly artifact: CodexExecutableArtifact; readonly copy: SubscriptionRuntimeCopy }> {
  await assertCodexLocations([
    { path: source, kind: "executable", routeKind: "native" },
    { path: runtimeDirectory, kind: "private-directory", routeKind: "native" },
  ]);
  const copyLayout = codexLayout(platform);
  const [primaryName, companionName] = [...copyLayout.files] as [string, string];
  const companion = await codexCompanionSource(source, platform);
  const sources: CopySource[] = [{ name: primaryName, source, contentHash: await hashSource(source) }];
  if (companion) sources.push({ name: companionName, source: companion, contentHash: await hashSource(companion) });
  const key = copyKey(sources);
  const copy = await openCopy(runtimeDirectory, copyLayout, key, sources, platform, arch);
  const artifact = artifactOf(copy.directory, sources);
  if (!copy.reused) {
    try {
      await verifyCodexExecutableArtifact(artifact);
    } catch (error) {
      await copy.reject();
      throw error;
    }
  }
  return { artifact, copy };
}
