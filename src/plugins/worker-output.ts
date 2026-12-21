import { randomUUID } from "node:crypto";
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

// Claim the entry outside worker-writable state. Rename changes ctime, so compare the
// claimed name with the still-open input before unlinking only the private name.
function retireOutput(source: string, workers: string, input: FileHandle, opened: BigIntStats): void {
  checkFile(source, opened);
  const claimed = join(workers, `.worker-${randomUUID()}.retired`);
  const writer = bindAveHomeFilesSync(claimed);
  writer.rename(source, claimed);
  const entry = ordinaryEntry(claimed);
  if (entry.dev !== opened.dev || entry.ino !== opened.ino || entry.size !== opened.size
    || entry.mtimeNs !== opened.mtimeNs || entry.nlink !== 1n) {
    // Restore a raced output without overwriting a subsequent delivery. If occupied,
    // retain the claimed file for recovery and leave the transfer marked published.
    if (entry.isFile()) {
      publishAveHomeAuthority(bindAveHomeAuthority(source), () => linkSync(claimed, source));
      writer.unlink(claimed);
    }
    throw new Error("Worker output replaced during cleanup");
  }
  checkFile(claimed, fstatSync(input.fd, { bigint: true }));
  writer.unlink(claimed);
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
  output: { write(bytes: Uint8Array): Promise<void>; stat(): Promise<BigIntStats>; close(): Promise<void> }): Promise<BigIntStats> {
  let written: BigIntStats;
  try {
    const chunk = Buffer.alloc(256 * 1024);
    let total = 0;
    for (;;) {
      const { bytesRead } = await input.read(chunk);
      if (!bytesRead) break;
      total += bytesRead;
      if (total > opened.size) throw new Error("Worker output grew during transfer");
      await output.write(chunk.subarray(0, bytesRead));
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
  return written;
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
    const checkRoots = () => {
      for (const path of [dirname(root), root, workers, state, data]) checkDirectory(path);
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
          const written = await copyOutput(input, opened, output);
          await commit(() => {
            verifyStorageEffectTargets();
            checkRoots();
            checkFile(source, opened);
            checkFile(temp, written);
            checkTarget(target);
            destination.publish(temp);
            staged = false;
            outcome = "published";
          });
          await commit(() => {
            checkRoots();
            retireOutput(source, workers, input, opened);
            outcome = "moved";
          });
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
