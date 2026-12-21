import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import type { ModelFile } from './model-manifest.js';

/**
 * A cheap identity of a verified model folder: inode, size and nanosecond modify and change times of each model file.
 * Any rewrite of a file changes its change time, so an unchanged identity means the bytes that were hashed are still there.
 * `undefined` when a file is missing, is not a regular file, or has the wrong size.
 */
export async function modelFolderIdentity(folder: string, files: readonly ModelFile[]): Promise<string | undefined> {
  const parts: string[] = [];
  for (const file of files) {
    try {
      const info = await lstat(join(folder, file.name), { bigint: true });
      if (!info.isFile() || info.size !== BigInt(file.bytes)) return undefined;
      parts.push(`${file.name}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`);
    } catch {
      return undefined;
    }
  }
  return parts.join('|');
}
