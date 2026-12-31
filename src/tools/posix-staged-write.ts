import { constants, fstatSync, lstatSync, unlinkSync, type BigIntStats } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { sameFileIdentity } from "../lib/file-identity.js";
import { TargetIdentityChangedError } from "../permissions/target-seal.js";
import { assertPrivateStagingFile, preservePosixFileMetadata } from "./posix-file-metadata.js";

const writes = new Map<string, Promise<unknown>>();

function verifyEntry(path: string, original: BigIntStats | undefined): void {
  const current = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!original && !current) return;
  if (!original || !current?.isFile() || !sameFileIdentity(original, current) ||
      original.ctimeNs !== current.ctimeNs || original.mtimeNs !== current.mtimeNs || original.size !== current.size ||
      original.mode !== current.mode || original.uid !== current.uid || original.gid !== current.gid) {
    throw new TargetIdentityChangedError();
  }
}

async function verifyBytes(handle: FileHandle, bytes: Buffer): Promise<void> {
  const buffer = Buffer.alloc(Math.min(bytes.length, 64 * 1024));
  for (let offset = 0; offset < bytes.length;) {
    const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, bytes.length - offset), offset);
    if (bytesRead === 0 || !buffer.subarray(0, bytesRead).equals(bytes.subarray(offset, offset + bytesRead))) {
      throw new TargetIdentityChangedError();
    }
    offset += bytesRead;
  }
}

/** Serialize this process's writes to the same name without delaying writes to unrelated files. */
export async function stagePosixText<T>(
  target: string, temp: string, text: string, beforeEffect: () => void,
  commit: (staged: BigIntStats, verify: () => void) => Promise<T>,
): Promise<T> {
  const previous = writes.get(target);
  const current = (previous ?? Promise.resolve()).then(write, write);
  writes.set(target, current);
  try { return await current; }
  finally { if (writes.get(target) === current) writes.delete(target); }

  async function write(): Promise<T> {
    // An earlier writer may have held this name across a change in authority.
    beforeEffect();
    const existing = lstatSync(target, { bigint: true, throwIfNoEntry: false });
    if (existing && !existing.isFile()) throw new TargetIdentityChangedError();
    const source = existing ? await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK) : undefined;
    try {
      if (source && existing && !sameFileIdentity(existing, fstatSync(source.fd, { bigint: true }))) {
        throw new TargetIdentityChangedError();
      }
      beforeEffect();
      const handle = await open(temp, constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
        existing ? Number(existing.mode & 0o600n) : 0o600);
      try {
        const created = fstatSync(handle.fd, { bigint: true });
        try {
          // A group-writable target must not make the writer writable during the content write.
          if (created.nlink !== 1n) throw new TargetIdentityChangedError();
          verifyEntry(temp, created);
          verifyEntry(target, existing);
          beforeEffect();
          assertPrivateStagingFile(handle.fd);
          const bytes = Buffer.from(text, "utf8");
          beforeEffect();
          await handle.writeFile(bytes);
          beforeEffect();
          const written = fstatSync(handle.fd, { bigint: true });
          if (written.nlink !== 1n || written.size !== BigInt(bytes.length)) throw new TargetIdentityChangedError();
          assertPrivateStagingFile(handle.fd);
          verifyEntry(temp, written);
          verifyEntry(target, existing);
          if (existing && source) preservePosixFileMetadata(source.fd, handle.fd, existing);
          else await handle.chmod(0o666 & ~process.umask());
          // Bind byte verification to this snapshot. A change during readback invalidates the commit.
          const staged = fstatSync(handle.fd, { bigint: true });
          if (staged.nlink !== 1n || staged.size !== written.size) throw new TargetIdentityChangedError();
          await verifyBytes(handle, bytes);
          return await commit(staged, () => {
            beforeEffect();
            verifyEntry(temp, staged);
            verifyEntry(target, existing);
          });
        } catch (error) {
          try {
            const entry = lstatSync(temp, { bigint: true, throwIfNoEntry: false });
            if (entry && sameFileIdentity(created, entry)) unlinkSync(temp);
          } catch { /* Leave an unverifiable entry untouched. */ }
          throw error;
        }
      } finally { await handle.close(); }
    } finally { await source?.close(); }
  }
}
