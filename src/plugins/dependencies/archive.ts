/**
 * Turn verified runtime-dependency bytes into an in-memory tree under the marketplace archive rules, before anything touches disk:
 * portable in-root paths, no case collisions, no devices, FIFOs or hard links, and symbolic links only when relative and resolving,
 * through every other link, to an entry inside the root. Decompression runs on verified bytes only and stops at the output caps.
 */
import AdmZip from "adm-zip";
import { entriesSync } from "tar";
import { decodeXz } from "./xz.js";
import { posix } from "node:path";
import { gunzipSync } from "node:zlib";
import type { MarketplaceArtifactLimits } from "../marketplace-artifact-limits.js";
import type { PluginDependencyArtifact } from "../public-contract.js";
import { canonicalZipEntryPathIdentity, sanitizeArchiveEntryPath } from "../zip-entry-path.js";
import { PluginDependencyError } from "./errors.js";

export type DependencyTreeEntry =
  | { kind: "directory"; path: string }
  | { kind: "file"; path: string; data: Buffer }
  | { kind: "symlink"; path: string; target: string };

export interface DependencyTree {
  /** Entries by root-relative POSIX path, after `stripComponents`. */
  entries: ReadonlyMap<string, DependencyTreeEntry>;
}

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
  data?: Buffer;
  target?: string;
}

class TreeBuilder {
  private readonly entries = new Map<string, DependencyTreeEntry>();
  private readonly identities = new Map<string, string>();
  private totalBytes = 0;

  constructor(
    private readonly dependencyId: string,
    private readonly strip: number,
    private readonly limits: Readonly<MarketplaceArtifactLimits>,
    private readonly allowSymlinks: boolean,
  ) {}

  add(raw: RawEntry): void {
    if (this.entries.size >= this.limits.maxEntryCount) throw limit(this.dependencyId, `more than ${this.limits.maxEntryCount} entries`);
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
    path = segments.slice(this.strip).join("/");
    const identity = canonicalZipEntryPathIdentity(path);
    if (this.identities.has(identity)) throw invalid(this.dependencyId, `entry ${raw.name} collides with another entry`);
    this.identities.set(identity, path);
    if (raw.kind === "symlink") {
      if (!this.allowSymlinks) throw invalid(this.dependencyId, `entry ${raw.name} is a symbolic link, which Windows refuses`);
      if (raw.target === undefined) throw new Error(`archive reader contract: symbolic link ${raw.name} has no target`);
      this.entries.set(path, { kind: "symlink", path, target: raw.target });
      return;
    }
    if (raw.kind === "directory") {
      this.entries.set(path, { kind: "directory", path });
      return;
    }
    const data = raw.data;
    if (data === undefined) throw new Error(`archive reader contract: file ${raw.name} has no bytes`);
    if (data.byteLength > this.limits.maxEntryUncompressedBytes) {
      throw limit(this.dependencyId, `entry ${raw.name} is over ${this.limits.maxEntryUncompressedBytes} bytes`);
    }
    this.totalBytes += data.byteLength;
    if (this.totalBytes > this.limits.maxTotalUncompressedBytes) {
      throw limit(this.dependencyId, `the archive expands to more than ${this.limits.maxTotalUncompressedBytes} bytes`);
    }
    this.entries.set(path, { kind: "file", path, data });
  }

  finish(executables: Readonly<Record<string, string>>): DependencyTree {
    // Parents an archive does not list are implicit directories.
    for (const entry of [...this.entries.values()]) {
      const segments = entry.path.split("/");
      for (let i = 1; i < segments.length; i += 1) {
        const parent = segments.slice(0, i).join("/");
        if (this.entries.has(parent)) continue;
        const identity = canonicalZipEntryPathIdentity(parent);
        const other = this.identities.get(identity);
        if (other !== undefined && other !== parent) throw invalid(this.dependencyId, `folder ${parent} collides with ${other}`);
        this.identities.set(identity, parent);
        this.entries.set(parent, { kind: "directory", path: parent });
      }
    }
    for (const entry of this.entries.values()) {
      // No entry may sit below a symbolic link: writing it would follow the link.
      const segments = entry.path.split("/");
      for (let i = 1; i < segments.length; i += 1) {
        const parent = this.entries.get(segments.slice(0, i).join("/"));
        if (parent?.kind === "symlink") throw invalid(this.dependencyId, `entry ${entry.path} sits below the symbolic link ${parent.path}`);
        if (parent?.kind === "file") throw invalid(this.dependencyId, `entry ${entry.path} sits below the file ${parent.path}`);
      }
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

async function readZip(dependencyId: string, bytes: Buffer, builder: TreeBuilder, limits: Readonly<MarketplaceArtifactLimits>): Promise<void> {
  let zip: InstanceType<typeof AdmZip>;
  try {
    zip = new AdmZip(bytes);
  } catch (error) {
    throw invalid(dependencyId, `not a zip archive: ${(error as Error).message}`, error);
  }
  if (zip.getEntryCount() > limits.maxEntryCount) throw limit(dependencyId, `more than ${limits.maxEntryCount} entries`);
  for (const entry of zip.getEntries()) {
    const unixType = ((entry.attr >>> 16) & 0xffff) & 0o170000;
    const declared = entry.header.size;
    const compressed = entry.header.compressedSize;
    if (!Number.isSafeInteger(declared) || declared < 0 || !Number.isSafeInteger(compressed) || compressed < 0) {
      throw invalid(dependencyId, `zip entry ${entry.entryName} has an invalid size`);
    }
    if (declared > limits.maxEntryUncompressedBytes) throw limit(dependencyId, `zip entry ${entry.entryName} is over ${limits.maxEntryUncompressedBytes} bytes`);
    if (declared > 0 && (compressed === 0 || declared / compressed > limits.maxCompressionRatio)) {
      throw limit(dependencyId, `zip entry ${entry.entryName} passes the ${limits.maxCompressionRatio}:1 compression ratio`);
    }
    if (entry.isDirectory) {
      if (unixType !== 0 && unixType !== 0o040000) throw invalid(dependencyId, `zip entry ${entry.entryName} has an unsupported kind`);
      builder.add({ name: entry.entryName, kind: "directory" });
      continue;
    }
    let data: Buffer;
    try {
      data = entry.getData();
    } catch (error) {
      throw invalid(dependencyId, `zip entry ${entry.entryName} does not inflate: ${(error as Error).message}`, error);
    }
    if (data.byteLength !== declared) throw invalid(dependencyId, `zip entry ${entry.entryName} inflates to a size other than declared`);
    if (unixType === 0o120000) builder.add({ name: entry.entryName, kind: "symlink", target: data.toString("utf8") });
    else if (unixType === 0 || unixType === 0o100000) builder.add({ name: entry.entryName, kind: "file", data });
    else throw invalid(dependencyId, `zip entry ${entry.entryName} is a device, FIFO or other unsupported kind`);
  }
}

async function readTar(dependencyId: string, tar: Buffer, builder: TreeBuilder): Promise<void> {
  try {
    for (const entry of entriesSync(tar)) {
      const name = entry.path;
      if (entry.invalid || entry.unsupported) throw invalid(dependencyId, `tar entry ${name} has an invalid or unsupported header`);
      switch (entry.type) {
        case "Directory":
          builder.add({ name, kind: "directory" });
          break;
        case "File":
        case "OldFile":
        case "ContiguousFile": {
          const body = entry.bytes();
          if (body.byteLength !== entry.size) throw invalid(dependencyId, `tar entry ${name} is truncated`);
          builder.add({ name, kind: "file", data: Buffer.from(body.buffer, body.byteOffset, body.byteLength) });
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
  verifiedBytes: Buffer;
  limits: Readonly<MarketplaceArtifactLimits>;
  allowSymlinks: boolean;
}): Promise<DependencyTree> {
  const { dependencyId, artifact, verifiedBytes, limits } = input;
  const builder = new TreeBuilder(dependencyId, artifact.stripComponents ?? 0, limits, input.allowSymlinks);
  const tarCap = limits.maxTotalUncompressedBytes + limits.maxEntryCount * TAR_OVERHEAD_PER_ENTRY;
  const checkRatio = (decoded: number) => {
    if (decoded > 0 && decoded / Math.max(1, verifiedBytes.byteLength) > limits.maxCompressionRatio) {
      throw limit(dependencyId, `the archive passes the ${limits.maxCompressionRatio}:1 compression ratio`);
    }
  };
  switch (artifact.archive) {
    case "file": {
      const [relPath] = Object.values(artifact.executables);
      if (relPath === undefined) throw new Error(`declaration contract: file dependency "${dependencyId}" names no executable`);
      builder.add({ name: relPath, kind: "file", data: verifiedBytes });
      break;
    }
    case "zip":
      await readZip(dependencyId, verifiedBytes, builder, limits);
      break;
    case "tar.gz": {
      let tar: Buffer;
      try {
        tar = gunzipSync(verifiedBytes, { maxOutputLength: tarCap });
      } catch (error) {
        if ((error as { code?: string }).code === "ERR_BUFFER_TOO_LARGE" || error instanceof RangeError) {
          throw limit(dependencyId, `gzip output passes ${tarCap} bytes`);
        }
        throw invalid(dependencyId, `gzip stream is corrupt: ${(error as Error).message}`, error);
      }
      checkRatio(tar.byteLength);
      await readTar(dependencyId, tar, builder);
      break;
    }
    case "tar.xz": {
      const tar = await decodeXz(verifiedBytes, tarCap);
      checkRatio(tar.byteLength);
      await readTar(dependencyId, tar, builder);
      break;
    }
  }
  return builder.finish(artifact.executables);
}
