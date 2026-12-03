import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";
import { containsReadControlCharacter, type VerifiedReadTarget } from "./verified-local-read-argv.js";

const MAX_INDEX_BYTES = 8 * 1024 * 1024;
const MAX_INDEX_ENTRIES = 4096;
const INDEX_HASH_BYTES = 20;
const CACHE_TREE_SIGNATURE = "TREE";

function validIndexPath(path: string): boolean {
  return !path.includes("\\") && !path.includes("\ufffd") && !containsReadControlCharacter(path) && path.split("/").every(part =>
    part !== "" && part !== "." && part !== ".." && part.toLowerCase() !== ".git");
}

function validCacheTree(tree: Buffer): boolean {
  let offset = 0;
  let pending = 1;
  let records = 0;
  while (offset < tree.length && pending > 0) {
    if (++records > MAX_INDEX_ENTRIES) return false;
    const nul = tree.indexOf(0, offset);
    if (nul < 0) return false;
    const name = tree.toString("utf8", offset, nul);
    if (records === 1 ? name !== "" : name.includes("/") || !validIndexPath(name)) return false;
    const newline = tree.indexOf(10, nul + 1);
    if (newline < 0 || newline - nul > 24) return false;
    const fields = /^(-1|0|[1-9][0-9]{0,6}) (0|[1-9][0-9]{0,6})$/u.exec(tree.toString("ascii", nul + 1, newline));
    if (!fields) return false;
    pending += Number(fields[2]) - 1;
    if (pending > MAX_INDEX_ENTRIES) return false;
    offset = newline + 1 + (fields[1] === "-1" ? 0 : INDEX_HASH_BYTES);
  }
  return offset === tree.length && pending === 0;
}

/** The admitted full index format has path entries, optional merge stages and a cache tree. */
function fullIndexPaths(index: Buffer): readonly string[] | undefined {
  if (index.length < 12 + INDEX_HASH_BYTES || index.toString("ascii", 0, 4) !== "DIRC") return undefined;
  const version = index.readUInt32BE(4);
  const count = index.readUInt32BE(8);
  if ((version !== 2 && version !== 3) || count > MAX_INDEX_ENTRIES) return undefined;
  const end = index.length - INDEX_HASH_BYTES;
  if (!createHash("sha1").update(index.subarray(0, end)).digest().equals(index.subarray(end))) return undefined;
  let offset = 12;
  const paths = new Set<string>();
  for (let entry = 0; entry < count; entry += 1) {
    if (offset + 62 >= end) return undefined;
    const mode = index.readUInt32BE(offset + 24);
    if (mode !== 0o100644 && mode !== 0o100755 && mode !== 0o120000) return undefined;
    const flags = index.readUInt16BE(offset + 60);
    const extended = (flags & 0x4000) !== 0;
    const start = offset + (extended ? 64 : 62);
    if (start >= end || extended && (version !== 3 || (index.readUInt16BE(offset + 62) & ~0x2000) !== 0)) return undefined;
    const nul = index.indexOf(0, start);
    if (nul < start || nul >= end || (flags & 0xfff) !== Math.min(nul - start, 0xfff)) return undefined;
    const path = index.toString("utf8", start, nul);
    if (!validIndexPath(path)) return undefined;
    paths.add(path);
    const next = offset + Math.ceil((nul - offset + 1) / 8) * 8;
    if (next > end || index.subarray(nul, next).some(byte => byte !== 0)) return undefined;
    offset = next;
  }
  // Split and sparse indexes, fsmonitor and every unproved extension decline.
  if (offset !== end) {
    if (offset + 8 > end || index.toString("ascii", offset, offset + 4) !== CACHE_TREE_SIGNATURE ||
        offset + 8 + index.readUInt32BE(offset + 4) !== end || !validCacheTree(index.subarray(offset + 8, end))) return undefined;
  }
  return [...paths];
}

export interface GitStatusIndex {
  readonly path: string;
  readonly fingerprint: string;
  readonly targets: readonly VerifiedReadTarget[];
}

export async function inspectGitStatusIndex(gitDirectory: string): Promise<GitStatusIndex | undefined> {
  const path = join(gitDirectory, "index");
  try {
    const fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await fd.stat({ bigint: true });
      if (!stat.isFile() || stat.nlink !== 1n || stat.size > MAX_INDEX_BYTES) return undefined;
      const data = Buffer.alloc(Number(stat.size) + 1);
      let offset = 0;
      while (offset < data.length) {
        const { bytesRead } = await fd.read(data, offset, data.length - offset, offset);
        if (bytesRead === 0) break;
        offset += bytesRead;
      }
      const paths = offset === Number(stat.size) ? fullIndexPaths(data.subarray(0, offset)) : undefined;
      if (!paths) return undefined;
      return {
        path,
        fingerprint: [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs,
          createHash("sha256").update(data.subarray(0, offset)).digest("hex")].join(":"),
        targets: paths.map(path => ({ path, access: "content", allowMissing: true, followLeaf: false })),
      };
    } finally { await fd.close(); }
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? { path, fingerprint: "absent", targets: [] } : undefined;
  }
}
