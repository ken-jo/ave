/** Stream verified artifacts into private staging. Links are created only after validating the whole tree. */
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, open, rm } from "node:fs/promises";
import { dirname, join, posix } from "node:path";
import { pipeline } from "node:stream/promises";
import { crc32, createGunzip, createInflateRaw } from "node:zlib";
import { zipEntries } from "./zip-directory.js";
import { entries } from "tar";
import { FileRange } from "./file-range.js";
import { decodeXz } from "./xz.js";
import type { MarketplaceArtifactLimits } from "../marketplace-artifact-limits.js";
import type { PluginDependencyArtifact } from "../public-contract.js";
import { canonicalZipEntryPathIdentity, sanitizeArchiveEntryPath } from "../zip-entry-path.js";
import { PluginDependencyError } from "./errors.js";

export type DependencyTreeEntry =
  | { kind: "directory"; path: string }
  | { kind: "file"; path: string; data: Buffer | { file: string; sha256: string } }
  | { kind: "symlink"; path: string; target: string };

export interface DependencyTree {
  /** Entries by root-relative POSIX path, after `stripComponents`. */
  entries: ReadonlyMap<string, DependencyTreeEntry>;
}

const MAX_PATH_BYTES = 4096;
const MAX_TREE_PATH_BYTES = 8 * 1024 * 1024;
const MAX_LINK_TARGET_BYTES = 4 * 1024 * 1024;
const MAX_PATH_DEPTH = 128;
const MAX_LINK_HOPS = 40;
// Tar adds a 512-byte header per entry plus block padding; allow that overhead above the content cap.
const TAR_OVERHEAD_PER_ENTRY = 1024;

function invalid(dependencyId: string, message: string, cause?: unknown): PluginDependencyError {
  return new PluginDependencyError("dependency-archive-invalid", `dependency "${dependencyId}": ${message}`, cause === undefined ? undefined : { cause });
}

function limit(dependencyId: string, message: string): PluginDependencyError {
  return new PluginDependencyError("dependency-archive-limit", `dependency "${dependencyId}": ${message}`);
}

interface RawEntry {
  name: string;
  kind: "directory" | "file" | "symlink";
  size?: number;
  target?: string;
}

class TreeBuilder {
  private readonly entries = new Map<string, DependencyTreeEntry>();
  private readonly identities = new Set<string>();
  private readonly implicit = new Set<string>();
  private pathBytes = 0;
  private targetBytes = 0;
  private totalBytes = 0;

  constructor(
    private readonly dependencyId: string,
    private readonly strip: number,
    private readonly limits: Readonly<MarketplaceArtifactLimits>,
    private readonly allowSymlinks: boolean,
    private readonly staging: string,
    private readonly requireSpace: (bytes: number) => Promise<unknown>,
  ) {}

  async file(name: string, size: number, chunks: AsyncIterable<Uint8Array> | Iterable<Uint8Array>): Promise<void> {
    const path = this.add({ name, kind: "file", size });
    if (!path) throw invalid(this.dependencyId, "missing file path");
    const target = join(this.staging, path);
    await mkdir(dirname(target), { recursive: true, mode: 0o755 });
    const digest = createHash("sha256");
    const output = await open(target, "wx", 0o600);
    try {
      let actual = 0;
      for await (const chunk of chunks) {
        actual += chunk.byteLength;
        if (actual > size) throw invalid(this.dependencyId, `entry ${name} exceeds its declared size`);
        await this.requireSpace(chunk.byteLength);
        digest.update(chunk);
        await output.writeFile(chunk);
      }
      if (actual !== size) throw invalid(this.dependencyId, `entry ${name} is truncated`);
    } finally {
      await output.close();
    }
    this.entries.set(path, { kind: "file", path, data: { file: target, sha256: digest.digest("hex") } });
  }

  private reserve(path: string): void {
    const identity = canonicalZipEntryPathIdentity(path);
    if (this.identities.has(identity)) throw invalid(this.dependencyId, `entry ${path} collides with another entry`);
    if (this.identities.size >= this.limits.maxEntryCount) throw limit(this.dependencyId, `more than ${this.limits.maxEntryCount} entries`);
    this.pathBytes += Buffer.byteLength(path) + Buffer.byteLength(identity);
    if (this.pathBytes > MAX_TREE_PATH_BYTES) throw limit(this.dependencyId, "combined entry paths are too large");
    this.identities.add(identity);
  }

  add(raw: RawEntry): string | undefined {
    if (Buffer.byteLength(raw.name) > MAX_PATH_BYTES) throw limit(this.dependencyId, "entry path is too long");
    let path: string | null;
    try {
      path = sanitizeArchiveEntryPath(this.dependencyId, raw.name);
    } catch (error) {
      throw invalid(this.dependencyId, (error as Error).message, error);
    }
    if (path === null) return;
    const segments = path.split("/");
    if (segments.length <= this.strip) {
      if (raw.kind === "directory") return;
      throw invalid(this.dependencyId, `entry ${raw.name} sits above stripComponents ${this.strip}`);
    }
    // Detach retained strings from potentially much larger extended headers.
    path = Buffer.from(segments.slice(this.strip).join("/")).toString();
    if (segments.length - this.strip > MAX_PATH_DEPTH) throw limit(this.dependencyId, "entry path is too deep");
    // Reserve every ancestor before writing a file. A later directory header can claim its implicit entry once.
    for (let slash = path.indexOf("/"); slash !== -1; slash = path.indexOf("/", slash + 1)) {
      const parent = path.slice(0, slash);
      const existing = this.entries.get(parent);
      if (existing?.kind === "directory") continue;
      if (existing) {
        const kind = existing.kind === "symlink" ? "symbolic link" : "file";
        throw invalid(this.dependencyId, `entry ${path} sits below the ${kind} ${parent}`);
      }
      this.reserve(parent);
      this.implicit.add(parent);
      this.entries.set(parent, { kind: "directory", path: parent });
    }
    if (raw.kind === "directory" && this.implicit.delete(path)) return;
    this.reserve(path);
    if (raw.kind === "symlink") {
      if (!this.allowSymlinks) throw invalid(this.dependencyId, `entry ${raw.name} is a symbolic link, which Windows refuses`);
      if (raw.target === undefined) throw new Error(`archive reader contract: symbolic link ${raw.name} has no target`);
      const bytes = Buffer.byteLength(raw.target);
      if (bytes > MAX_PATH_BYTES) throw limit(this.dependencyId, "link target is too long");
      this.targetBytes += bytes;
      if (this.targetBytes > MAX_LINK_TARGET_BYTES) throw limit(this.dependencyId, "combined link targets are too large");
      this.entries.set(path, { kind: "symlink", path, target: Buffer.from(raw.target).toString() });
      return;
    }
    if (raw.kind === "directory") {
      this.entries.set(path, { kind: "directory", path });
      return;
    }
    const size = raw.size;
    if (size === undefined || !Number.isSafeInteger(size) || size < 0) throw invalid(this.dependencyId, `invalid size for ${raw.name}`);
    if (size > this.limits.maxEntryUncompressedBytes) {
      throw limit(this.dependencyId, `entry ${raw.name} is over ${this.limits.maxEntryUncompressedBytes} bytes`);
    }
    this.totalBytes += size;
    if (this.totalBytes > this.limits.maxTotalUncompressedBytes) {
      throw limit(this.dependencyId, `the archive expands to more than ${this.limits.maxTotalUncompressedBytes} bytes`);
    }
    return path;
  }

  finish(executables: Readonly<Record<string, string>>): DependencyTree {
    for (const entry of this.entries.values()) {
      if (entry.kind === "symlink") this.resolveLink(entry);
    }
    for (const [name, relPath] of Object.entries(executables)) {
      if (this.entries.get(relPath)?.kind !== "file") {
        throw invalid(this.dependencyId, `executable "${name}" (${relPath}) is not a regular file in the extracted root`);
      }
    }
    return { entries: this.entries };
  }

  /** Resolves a link through every other link; refuses absolute targets, escapes, loops and targets that are not there. */
  private resolveLink(link: Extract<DependencyTreeEntry, { kind: "symlink" }>): void {
    const target = link.target;
    if (target.length === 0 || target.includes("\\") || target.includes("\0") || posix.isAbsolute(target) || /^[A-Za-z]:/.test(target)) {
      throw invalid(this.dependencyId, `symbolic link ${link.path} has a target that is not a relative POSIX path`);
    }
    // Segments are resolved one at a time, never normalized ahead: "x/.." must first follow x if x is a link.
    const parent = posix.dirname(link.path);
    let pending = [...(parent === "." ? [] : parent.split("/")), ...target.split("/")];
    const resolved: string[] = [];
    let hops = 0;
    for (let segment = pending.shift(); segment !== undefined; segment = pending.shift()) {
      if (segment === "" || segment === ".") continue;
      if (segment === "..") {
        if (resolved.length === 0) throw invalid(this.dependencyId, `symbolic link ${link.path} resolves outside the root`);
        resolved.pop();
        continue;
      }
      resolved.push(segment);
      const here = this.entries.get(resolved.join("/"));
      if (here === undefined) throw invalid(this.dependencyId, `symbolic link ${link.path} resolves to nothing in the root`);
      if (here.kind === "symlink") {
        hops += 1;
        if (hops > MAX_LINK_HOPS) throw invalid(this.dependencyId, `symbolic link ${link.path} loops`);
        if (posix.isAbsolute(here.target) || here.target.includes("\\")) {
          throw invalid(this.dependencyId, `symbolic link ${link.path} passes through ${here.path}, whose target is not relative`);
        }
        resolved.pop();
        pending = [...here.target.split("/"), ...pending];
      } else if (here.kind === "file" && pending.some((rest) => rest !== "" && rest !== ".")) {
        throw invalid(this.dependencyId, `symbolic link ${link.path} passes through the file ${here.path}`);
      }
    }
    if (resolved.length === 0) throw invalid(this.dependencyId, `symbolic link ${link.path} resolves to the root itself`);
  }
}

async function readZip(dependencyId: string, path: string, builder: TreeBuilder, limits: Readonly<MarketplaceArtifactLimits>): Promise<void> {
  const source = await open(path, "r");
  try {
    const file = new FileRange(source.fd, (await source.stat()).size);
    for (const entry of zipEntries(file, limits.maxEntryCount)) {
      const unixType = (entry.attr >>> 16) & 0o170000;
      const { declared, compressed, start, entryName } = entry;
      if (!Number.isSafeInteger(declared) || declared < 0 || !Number.isSafeInteger(compressed) || compressed < 0) {
        throw invalid(dependencyId, `zip entry ${entryName} has an invalid size`);
      }
      if (declared > limits.maxEntryUncompressedBytes) throw limit(dependencyId, `zip entry ${entryName} is over ${limits.maxEntryUncompressedBytes} bytes`);
      if (declared > 0 && (compressed === 0 || declared / compressed > limits.maxCompressionRatio)) {
        throw limit(dependencyId, `zip entry ${entryName} passes the ${limits.maxCompressionRatio}:1 compression ratio`);
      }
      if (entryName.endsWith("/")) {
        if (unixType !== 0 && unixType !== 0o040000) throw invalid(dependencyId, `zip entry ${entryName} has an unsupported kind`);
        builder.add({ name: entryName, kind: "directory" });
        continue;
      }
      async function consume(chunks: AsyncIterable<Buffer> | Buffer[]) {
        async function* checked() {
          let size = 0;
          let crc = 0;
          for await (const chunk of chunks) {
            size += chunk.length;
            if (size > compressed * limits.maxCompressionRatio) throw limit(dependencyId, "zip compression ratio exceeded");
            if (size > declared) throw invalid(dependencyId, "zip size mismatch");
            crc = crc32(chunk, crc);
            yield chunk;
          }
          if (size !== declared || crc !== entry.crc) throw invalid(dependencyId, "zip size or checksum mismatch");
        }
        if (unixType === 0o120000) {
          if (declared > MAX_PATH_BYTES) throw limit(dependencyId, "link target is too long");
          const target = Buffer.alloc(declared);
          let offset = 0;
          for await (const chunk of checked()) offset += chunk.copy(target, offset);
          builder.add({ name: entryName, kind: "symlink", target: target.toString("utf8") });
        } else if (unixType === 0 || unixType === 0o100000) await builder.file(entryName, declared, checked());
        else throw invalid(dependencyId, `zip entry ${entryName} is a device, FIFO or other unsupported kind`);
      }
      if (compressed === 0) await consume([]);
      else {
        const data = createReadStream(path, { start, end: start + compressed - 1 });
        if (entry.method === 8) await pipeline(data, createInflateRaw(), consume);
        else await pipeline(data, consume);
      }
    }
  } finally {
    await source.close();
  }
}

async function readTar(dependencyId: string, tar: AsyncIterable<Uint8Array>, builder: TreeBuilder): Promise<void> {
  try {
    for await (const entry of entries(tar, { codecs: [] })) {
      const name = entry.path;
      if (entry.invalid || entry.unsupported) throw invalid(dependencyId, `tar entry ${name} has an invalid or unsupported header`);
      switch (entry.type) {
        case "Directory":
          builder.add({ name, kind: "directory" });
          break;
        case "File":
        case "OldFile":
        case "ContiguousFile": {
          await builder.file(name, entry.size, entry.body);
          break;
        }
        case "SymbolicLink":
          builder.add({ name, kind: "symlink", target: entry.linkpath ?? "" });
          break;
        case "Link":
          throw invalid(dependencyId, `tar entry ${name} is a hard link`);
        default:
          throw invalid(dependencyId, `tar entry ${name} has the unsupported type ${entry.type}`);
      }
    }
  } catch (error) {
    if (error instanceof PluginDependencyError) throw error;
    throw invalid(dependencyId, `not a valid tar archive: ${(error as Error).message}`, error);
  }
}

/**
 * Build the extracted tree of a verified artifact. The caller must have checked `size` and `sha256`: this function trusts nothing
 * else, but it never decompresses bytes it has not been told were verified.
 */
export async function extractVerifiedArtifact(input: {
  dependencyId: string;
  artifact: PluginDependencyArtifact;
  verifiedPath: string;
  staging: string;
  requireSpace: (bytes: number) => Promise<unknown>;
  limits: Readonly<MarketplaceArtifactLimits>;
  allowSymlinks: boolean;
}): Promise<DependencyTree> {
  const { dependencyId, artifact, verifiedPath, staging, requireSpace, limits } = input;
  const builder = new TreeBuilder(dependencyId, artifact.stripComponents ?? 0, limits, input.allowSymlinks, staging, requireSpace);
  const tarCap = Math.min(
    limits.maxTotalUncompressedBytes + limits.maxEntryCount * TAR_OVERHEAD_PER_ENTRY,
    Math.floor(artifact.size * limits.maxCompressionRatio),
  );
  try {
    switch (artifact.archive) {
      case "file": {
        const [relPath] = Object.values(artifact.executables);
        if (relPath === undefined) throw invalid(dependencyId, "missing executable");
        await pipeline(createReadStream(verifiedPath), (chunks) => builder.file(relPath, artifact.size, chunks));
        break;
      }
      case "zip":
        await readZip(dependencyId, verifiedPath, builder, limits);
        break;
      case "tar.gz": {
        await pipeline(createReadStream(verifiedPath), createGunzip(), async (source) => {
          async function* bounded() {
            let decoded = 0;
            for await (const chunk of source) {
              decoded += chunk.length;
              if (decoded > tarCap) throw limit(dependencyId, `gzip output passes ${tarCap} bytes`);
              yield chunk;
            }
          }
          // The TAR end marker can precede padding and the gzip checksum. Drain and check both.
          const chunks = bounded();
          await readTar(dependencyId, { [Symbol.asyncIterator]: () => ({ next: () => chunks.next() }) }, builder);
          while (!(await chunks.next()).done) { /* validate trailing bytes */ }
        });
        break;
      }
      case "tar.xz": {
        const path = `${verifiedPath}.tar`;
        const source = await open(verifiedPath, "r");
        try {
          const tar = await open(path, "wx+", 0o600);
          try {
            await decodeXz(new FileRange(source.fd, artifact.size), tar, tarCap, requireSpace);
          } finally {
            await tar.close();
          }
          await pipeline(createReadStream(path), (chunks) => readTar(dependencyId, chunks, builder));
        } finally {
          await source.close();
          await rm(path, { force: true });
        }
        break;
      }
    }
    return builder.finish(artifact.executables);
  } catch (error) {
    if (error instanceof PluginDependencyError) throw error;
    throw invalid(dependencyId, (error as Error).message, error);
  }
}
