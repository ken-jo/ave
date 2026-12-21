import { createHash, randomUUID } from "node:crypto";
import { fstatSync, linkSync, lstatSync, realpathSync, type BigIntStats } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { logPermissionEvent, permissionLogId } from "../lib/permission-log.js";
import { currentEffectGateContext, verifyStorageEffectTargets } from "../permissions/effect-enforcement.js";
import { isRemoteControllerBoundToSession, refreshRemoteControllerBoundToSession } from "../shared/chat-origin.js";
import { openSealedReadTarget, sealReadTargets } from "../permissions/target-seal.js";
import { bindAveHomeAuthority, bindAveHomeFiles, bindAveHomeFilesSync, publishAveHomeAuthority } from "../shared/ave-home-authority.js";
import { isOrdinaryFileHandle, verifiedFileIdentity, windowsHandleMetadata } from "../shared/verified-file-identity.js";
import { PLUGIN_WORKER_STATE_DIR_NAME, resolvePluginWritableRoot, withPluginRuntimeDirQueue } from "./plugin-storage-layout.js";
import { resolvePluginStoragePath } from "./plugin-storage-containment.js";
import { PluginStorageError } from "./public-contract.js";
import { sanitizeArchiveEntryPath } from "./zip-entry-path.js";

const MAX_WORKER_OUTPUT_BYTES = 64 * 1024 * 1024;

function ordinaryEntry(path: string): BigIntStats {
  const stat = lstatSync(path, { bigint: true });
  if (stat.isSymbolicLink()) throw new Error("Linked worker output path");
  if (process.platform === "win32") {
    const info = windowsHandleMetadata(path);
    if (!info || (info.attributes & 0x400) || info.ino !== stat.ino || info.dev !== stat.dev) {
      throw new Error("Unverified worker output path");
    }
  }
  return stat;
}

function checkDirectory(path: string): void {
  if (!ordinaryEntry(path).isDirectory()) throw new Error("Expected an ordinary directory");
}

function checkFile(path: string, expected: BigIntStats): void {
  if (verifiedFileIdentity(ordinaryEntry(path)) !== verifiedFileIdentity(expected)) throw new Error("Output file changed");
}

// Renaming into the workers parent takes the entry out of the worker's grant.
// Rename changes ctime, so capture the post-claim identity through the original handle.
async function checkClaim(claimed: string, input: FileHandle, opened: BigIntStats, digest: string): Promise<BigIntStats> {
  const entry = ordinaryEntry(claimed);
  if (entry.dev !== opened.dev || entry.ino !== opened.ino || entry.size !== opened.size
    || entry.mtimeNs !== opened.mtimeNs || entry.nlink !== 1n) {
    throw new Error("Worker output replaced during cleanup");
  }
  const current = fstatSync(input.fd, { bigint: true });
  checkFile(claimed, current);
  // A producer can rewrite the same inode and restore its mtime before the rename.
  const hash = createHash("sha256");
  const chunk = Buffer.alloc(256 * 1024);
  for (let offset = 0; offset < opened.size;) {
    const { bytesRead } = await input.read(chunk, 0, chunk.length, offset);
    if (!bytesRead) throw new Error("Worker output truncated during cleanup");
    hash.update(chunk.subarray(0, bytesRead));
    offset += bytesRead;
  }
  if (hash.digest("hex") !== digest) throw new Error("Worker output changed during cleanup");
  checkFile(claimed, current);
  return current;
}

async function holdDestination(path: string) {
  const writer = bindAveHomeFilesSync(path);
  const parent = dirname(path);
  if (process.platform === "win32") {
    const { holdPluginDirectoryReadRoot } = await import("../permissions/windows-plugin-directory-read-hold.js");
    const held = holdPluginDirectoryReadRoot(parent);
    return {
      publish(temp: string) {
        held.assertCurrent();
        writer.rename(temp, path);
      },
      release: () => held.release(),
    };
  }
  const canonical = realpathSync(parent);
  const seal = sealReadTargets([canonical]);
  const directory = await openSealedReadTarget(canonical, seal);
  return {
    publish(temp: string) {
      seal.verify();
      writer.renameIntoDirectory(temp, path, directory.fd);
    },
    release: () => directory.close(),
  };
}

function checkTarget(path: string): void {
  if (!lstatSync(path, { throwIfNoEntry: false })) return;
  const entry = ordinaryEntry(path);
  if (!entry.isFile() || entry.nlink !== 1n) throw new Error("Invalid destination");
}

async function copyOutput(input: FileHandle, opened: BigIntStats,
  output: { write(bytes: Uint8Array): Promise<void>; stat(): Promise<BigIntStats>; close(): Promise<void> }) {
  const hash = createHash("sha256");
  let written: BigIntStats;
  try {
    const chunk = Buffer.alloc(256 * 1024);
    let total = 0;
    for (;;) {
      const { bytesRead } = await input.read(chunk);
      if (!bytesRead) break;
      total += bytesRead;
      if (total > opened.size) throw new Error("Worker output grew during transfer");
      const bytes = chunk.subarray(0, bytesRead);
      hash.update(bytes);
      await output.write(bytes);
    }
    written = await output.stat();
    if (written.size !== opened.size || written.nlink !== 1n) throw new Error("Incomplete worker output");
  } finally {
    await output.close();
  }
  const final = await input.stat({ bigint: true });
  if (!isOrdinaryFileHandle(input.fd, final) || verifiedFileIdentity(final) !== verifiedFileIdentity(opened)) {
    throw new Error("Worker output changed during transfer");
  }
  return { written, digest: hash.digest("hex") };
}

/** Only the host names the plugin and its roots. No transfer is a grant to a worker. */
export async function moveWorkerOutput(pluginId: string, data: string, relPath: string, workerId: string, fileName: string,
  assertActive: () => void): Promise<void> {
  const context = currentEffectGateContext();
  const controller = context?.permissionContext?.remoteControllerAuthority;
  const session = context?.sessionId;
  const commit = async (effect: () => void) => {
    if (!await refreshRemoteControllerBoundToSession(controller, session)) throw new Error("remote-controller-revoked");
    assertActive();
    if (!isRemoteControllerBoundToSession(controller, session)) throw new Error("remote-controller-revoked");
    effect();
  };
  const root = dirname(data);
  let outcome = "refused";
  try {
    if (resolve(data) !== resolvePluginWritableRoot(pluginId)
      || ![workerId, fileName, relPath].every(name => typeof name === "string" && sanitizeArchiveEntryPath(pluginId, name) === name)
      || !/^[a-z0-9][a-z0-9._-]{0,127}$/u.test(workerId) || fileName.includes("/")) throw new Error("Invalid worker output name");
    const workers = join(root, PLUGIN_WORKER_STATE_DIR_NAME);
    const state = join(workers, workerId);
    const source = join(state, fileName);
    const target = resolvePluginStoragePath(pluginId, data, [relPath]);
    const checkSourceRoots = () => {
      for (const path of [dirname(root), root, workers, state]) checkDirectory(path);
    };
    const checkRoots = () => {
      checkSourceRoots();
      checkDirectory(data);
      let parent = data;
      for (const part of relPath.split("/").slice(0, -1)) {
        parent = join(parent, part);
        checkDirectory(parent);
      }
    };
    await withPluginRuntimeDirQueue(root, async () => {
      checkRoots();
      checkTarget(target);
      const entry = ordinaryEntry(source);
      if (!entry.isFile() || entry.nlink !== 1n) throw new Error("Expected a single-link regular file");
      const input = await openSealedReadTarget(source);
      try {
        const opened = await input.stat({ bigint: true });
        if (!isOrdinaryFileHandle(input.fd, opened) || verifiedFileIdentity(entry) !== verifiedFileIdentity(opened)
          || opened.size > BigInt(MAX_WORKER_OUTPUT_BYTES)) throw new Error("Unsafe or oversized worker output");
        const destination = await holdDestination(target);
        const temp = join(data, `.worker-${randomUUID()}.tmp`);
        const writer = bindAveHomeFilesSync(temp);
        let staged = false;
        try {
          checkRoots();
          verifyStorageEffectTargets();
          const output = await bindAveHomeFiles(temp).createExclusive(temp, 0o600);
          staged = true;
          const { written, digest } = await copyOutput(input, opened, output);
          const claimed = join(workers, `.worker-${randomUUID()}.retired`);
          const claim = bindAveHomeFilesSync(claimed);
          await commit(() => {
            verifyStorageEffectTargets();
            checkRoots();
            checkFile(source, opened);
            claim.rename(source, claimed);
          });
          try {
            const current = await checkClaim(claimed, input, opened, digest);
            await commit(() => {
              verifyStorageEffectTargets();
              checkRoots();
              checkFile(claimed, current);
              checkFile(temp, written);
              checkTarget(target);
              // Publication and retirement share one synchronous authority decision.
              destination.publish(temp);
              staged = false;
              outcome = "published";
              checkFile(claimed, current);
              claim.unlink(claimed);
              outcome = "moved";
            });
          } finally {
            if (staged && ordinaryEntry(claimed).isFile()) {
              // Never overwrite a subsequent delivery. Keep the private copy if the name is occupied.
              checkSourceRoots();
              publishAveHomeAuthority(bindAveHomeAuthority(source), () => linkSync(claimed, source));
              claim.unlink(claimed);
            }
          }
        } finally {
          try {
            if (staged) writer.unlink(temp);
          } finally {
            await destination.release();
          }
        }
      } finally {
        await input.close();
      }
    });
  } catch {
    // Rename commits the move. Never report a failed move after a successful publication.
    if (outcome === "refused") throw new PluginStorageError("Worker output transfer refused", pluginId, relPath);
  } finally {
    logPermissionEvent("plugin_worker_output_transfer", { pluginId: permissionLogId(pluginId), outcome }, outcome === "moved" ? "info" : "warn");
  }
}
