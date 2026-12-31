import { constants, fstatSync, lstatSync, unlinkSync, type BigIntStats } from "node:fs";
import { open } from "node:fs/promises";
import { sameFileIdentity } from "../lib/file-identity.js";
import { TargetIdentityChangedError } from "../permissions/target-seal.js";
import { preservePosixFileMetadata } from "./posix-file-metadata.js";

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

/** Serialize this process's writes to the same name without delaying writes to unrelated files. */
export async function stagePosixText<T>(
  target: string, temp: string, text: string,
  commit: (staged: BigIntStats, verify: () => void) => Promise<T>,
): Promise<T> {
  const previous = writes.get(target);
  const current = (previous ?? Promise.resolve()).then(write, write);
  writes.set(target, current);
  try { return await current; }
  finally { if (writes.get(target) === current) writes.delete(target); }

  async function write(): Promise<T> {
    const existing = lstatSync(target, { bigint: true, throwIfNoEntry: false });
    if (existing && !existing.isFile()) throw new TargetIdentityChangedError();
    const source = existing ? await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK) : undefined;
    try {
      if (source && existing && !sameFileIdentity(existing, fstatSync(source.fd, { bigint: true }))) {
        throw new TargetIdentityChangedError();
      }
      const handle = await open(temp, constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
        existing ? Number(existing.mode & 0o600n) : 0o666);
      try {
        const created = fstatSync(handle.fd, { bigint: true });
        try {
          // Replace inherited access rules while the staging file is still empty.
          if (created.nlink !== 1n) throw new TargetIdentityChangedError();
          verifyEntry(temp, created);
          verifyEntry(target, existing);
          const verifyMetadata = existing && source ? preservePosixFileMetadata(source.fd, handle.fd, existing) : undefined;
          await handle.writeFile(text, "utf8");
          verifyMetadata?.();
          const staged = fstatSync(handle.fd, { bigint: true });
          if (staged.nlink !== 1n || staged.size !== BigInt(Buffer.byteLength(text))) throw new TargetIdentityChangedError();
          return await commit(staged, () => {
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
