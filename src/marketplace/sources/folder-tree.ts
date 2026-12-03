/** Fence every path, reject escaping/network links and verify file and ancestor identities after reads.
 * Path-based readers still depend on intermediate directories remaining stable between checks. */
import { sha256Hex } from "../../lib/hex-digest-equal.js";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { canonicalZipEntryPathIdentity, sanitizeZipEntryPath } from "../../plugins/zip-entry-path.js";
import { CONDITIONAL_REVOCATIONS_FILE, MARKETPLACE_DESCRIPTOR_FILE, REVOCATIONS_FILE, REVOCATIONS_FILE_LIMIT, type PackageKind } from "../catalog/types.js";
import { MarketplaceError } from "../errors.js";
import type { ExportedFile, ExportLimits } from "../git/repo.js";
import {
  fenceFolderFs,
  folderUnreadable,
  isNetworkLinkText,
  joinFolderPath,
  linkLeavesForNetwork,
  linkUsesAnotherVolume,
  MAX_LINKS_PER_RESOLUTION,
  resolveLinkText,
  splitLinkTarget,
  splitFolderPath,
  unreadable,
  type FolderRoot,
} from "../net/source-input.js";
import { treeDigest } from "../resolve/tree-digest.js";
import { isAgentPluginComponentEntry, type AgentPluginFolderEvidence } from "../content/agent-plugin-folder-evidence.js";
import { PackageEntryIndex } from "../content/package-entry-index.js";
import { CONTENT_RULES, DESCRIPTOR_ALLOWANCE_BYTES } from "../content/rules.js";
import type { FolderFs, FolderIdentity, FolderStat } from "./folder-fs.js";
import { packageInstalls, type SourceTree } from "./source-tree.js";

/** Skip metadata at every depth, case-insensitively; never read, digest or install it. */
export function isSkippedFolderEntry(name: string): boolean {
  const lower = name.toLowerCase();
  return lower === ".git" || lower === ".ds_store" || name.startsWith("._") || lower === "thumbs.db" || lower === "desktop.ini";
}

function folded(name: string): string {
  return name.normalize("NFC").toLowerCase();
}

/** Descriptors are read separately and excluded from payload and left-out lists. */
const PACKAGE_READ_FILES = [MARKETPLACE_DESCRIPTOR_FILE, "plugin.json", "SKILL.md", "AGENTS.md", "server.json"] as const;
const PACKAGE_READ_LIMIT = 1024 * 1024;
const POLICY_FILES = [REVOCATIONS_FILE, CONDITIONAL_REVOCATIONS_FILE] as const;

export interface FolderFile {
  path: string;
  data: Buffer;
  executable: boolean;
}

export interface FolderPackage {
  treeSha256: string;
  files: FolderFile[];
  notInstalled: string[];
}

export interface AgentPluginFolderCapture {
  files: FolderFile[];
  descriptor: Pick<CapturedSlot, "listedPath" | "data" | "executable"> | null;
  manifest: Pick<CapturedSlot, "listedPath"> | null;
  evidence: AgentPluginFolderEvidence;
  directories: string[];
}

interface CapturedSlot {
  listedPath: string;
  data: Buffer;
  executable: boolean;
  target: Resolved;
  scope: CaptureScope;
}

interface LinkTarget {
  path: string;
  dir: string;
  text: string;
}

interface LinkObservation {
  segments: string[];
  stat: FolderStat;
  text: string;
}

interface CaptureScope {
  fence: readonly string[];
  links: Map<string, LinkObservation>;
  omitUnreadableLinkTarget?: boolean;
}

interface PackageWalk {
  agentPlugin?: true;
  base: Resolved;
  scope: CaptureScope;
  evidence: AgentPluginFolderEvidence;
  directories: string[];
  metadata: ReadonlyMap<string, CapturedSlot | null>;
  bytes: Map<string, CapturedBytes>;
}

export interface FolderCapture {
  treeSha256: string;
  notInstalled: string[];
  executable: Set<string>;
}

interface CapturedBytes {
  stat: FolderStat;
  data: Buffer;
}

interface Resolved {
  segments: string[];
  stat: FolderStat;
}

interface CapturedDirectoryListing {
  segments: readonly string[];
  /** Sorted raw names, including entries excluded from the payload. */
  names: readonly string[];
  entries: Array<{ name: string; stat: FolderStat }>;
}

export interface FolderTreeOptions {
  fs: FolderFs;
  platform: NodeJS.Platform;
  root: FolderRoot;
  readAt: string;
  limits: ExportLimits;
  /** Network paths require network-folder consent before access. */
  networkConsented: boolean;
  /** Keep host-selected archive and draft reads strict. Package captures have their own link fence. */
  rejectLinks?: boolean;
  rejectHardLinks?: boolean;
}

function identity(stat: FolderIdentity): string {
  return `${stat.dev}:${stat.ino}`;
}

function sameFileObservation(left: FolderStat, right: FolderStat): boolean {
  return identity(left) === identity(right) && left.size === right.size && left.executable === right.executable
    && left.modifiedNs === right.modifiedNs && left.changedNs === right.changedNs && left.links === right.links;
}

function refuseNetworkLink({ path, text }: LinkTarget): never {
  throw new MarketplaceError("CONTENT_RULE_VIOLATION", `${path} links to a network location (${text})`, {
    detail: { reason: "link-to-network", path, target: text },
  });
}

export class FolderTree implements SourceTree {
  readonly reads = new Map<string, string>();
  private readonly packages = new Map<string, Promise<FolderPackage>>();
  private readonly slotReads = new Map<string, Promise<CapturedSlot | null>>();
  private readonly metadataBytes = new Map<string, CapturedBytes>();
  private readonly roots = new Map<string, Promise<{ base: Resolved; scope: CaptureScope }>>();
  private readonly rootStat: FolderStat;
  private readonly dirs = new Map<string, FolderStat>();
  private readonly rootSplit: { root: string; segments: string[] };
  private readonly fs: FolderFs;
  /** Cache listings for spelling only, not filesystem authority. */
  private readonly listings = new Map<string, Promise<string[]>>();

  constructor(private readonly options: FolderTreeOptions) {
    this.fs = fenceFolderFs(options.fs, options.platform, { consented: options.networkConsented, address: options.root.path });
    this.rootSplit = splitFolderPath(options.root.path, options.platform);
    this.rootStat = { kind: "directory", dev: options.root.dev, ino: options.root.ino, size: 0, executable: false };
    this.dirs.set("", this.rootStat);
  }

  get root(): FolderRoot {
    return this.options.root;
  }

  private abs(segments: readonly string[]): string {
    return joinFolderPath({ root: this.rootSplit.root, segments: [...this.rootSplit.segments, ...segments] }, this.options.platform);
  }

  /** Walk absolute target ancestors without following links before the owning directory is proved.
   * Hand the remaining components to the fenced resolver using the recorded directory's path. */
  private async enterLinkFence(link: LinkTarget, stack: string[], scope?: CaptureScope): Promise<{ stack: string[]; remaining: string[] }> {
    const { platform } = this.options;
    const fence = scope?.fence ?? [];
    const target = splitLinkTarget(link.dir, link.text, platform);
    if (await isNetworkLinkText(link.text, platform, this.fs) ||
      (target !== null && await isNetworkLinkText(joinFolderPath(target, platform), platform, this.fs))) {
      refuseNetworkLink(link);
    }
    if (target === null || await linkUsesAnotherVolume(this.rootSplit.root, target.root, platform, this.fs)) {
      return this.outsideLink(link);
    }

    const owner = this.recordedDirectory(fence);
    if (owner.dev === 0n || owner.ino === 0n) return this.outsideLink(link);
    if (target.relative) {
      // The link's directory was reached from the recorded fence in this walk.
      return { stack, remaining: target.segments.slice(this.rootSplit.segments.length + stack.length) };
    }

    const ancestors: string[] = [];
    for (let depth = 0; depth <= target.segments.length; depth += 1) {
      const at = joinFolderPath({ root: target.root, segments: ancestors }, platform);
      if (platform !== "win32" && await isNetworkLinkText(at, platform, this.fs)) refuseNetworkLink(link);
      const found = await this.lstatAt(at).catch((error: unknown) => {
        if (scope?.omitUnreadableLinkTarget && at !== this.root.path &&
          error instanceof MarketplaceError && error.code === "SOURCE_LOCAL_UNREADABLE" &&
          (error.detail?.reason === "permission" || error.detail?.reason === "io")) return null;
        throw error;
      });
      if (found?.kind !== "directory") break;
      if (found.dev === owner.dev && found.ino === owner.ino) {
        return { stack: [...fence], remaining: target.segments.slice(depth) };
      }
      const next = target.segments[depth];
      if (next === "..") ancestors.pop();
      else if (next !== undefined && next !== ".") ancestors.push(next);
    }
    return this.outsideLink(link);
  }

  private async lstat(segments: readonly string[]): Promise<FolderStat | null> {
    return this.lstatAt(this.abs(segments));
  }

  private async lstatAt(at: string): Promise<FolderStat | null> {
    try {
      return await this.fs.lstat(at);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") return null;
      throw folderUnreadable(at, error);
    }
  }

  private changed(segments: readonly string[], why: string): MarketplaceError {
    return unreadable("changed-during-read", this.abs(segments), why);
  }

  private recordedDirectory(segments: readonly string[]): FolderStat {
    const key = segments.join("/");
    const recorded = this.dirs.get(key);
    if (!recorded) throw new Error(`The folder walk did not record ${key || "the root"}`);
    return recorded;
  }

  /** A previously recorded directory identity must not change during the read. */
  private recordDir(segments: readonly string[], stat: FolderStat): void {
    const key = segments.join("/");
    const seen = this.dirs.get(key);
    if (!seen) {
      this.dirs.set(key, stat);
      return;
    }
    if (seen.dev !== stat.dev || seen.ino !== stat.ino) throw this.changed(segments, `${key} was replaced during the read`);
  }

  /** Refresh cached listings when resolving an unlisted name or enumerating. */
  private list(segments: readonly string[], fresh = false): Promise<string[]> {
    const at = this.abs(segments);
    let listing = fresh ? undefined : this.listings.get(at);
    if (!listing) {
      const expected = this.recordedDirectory(segments);
      listing = this.fs.readdir(at, expected).catch((error: unknown) => {
        if ((error as NodeJS.ErrnoException).code === "ESTALE") throw this.changed(segments, "Directory changed before it could be listed");
        throw folderUnreadable(at, error);
      });
      this.listings.set(at, listing);
    }
    return listing;
  }

  /** Resolve aliases by listed identity, preferring case variants; ambiguous or unidentifiable entries are absent. */
  private async onDisk(parent: readonly string[], name: string, stat: FolderStat): Promise<string | null> {
    let names = await this.list(parent);
    if (names.includes(name)) return name;
    names = await this.list(parent, true);
    if (names.includes(name)) return name;
    const wanted = folded(name);
    const likely = names.filter((entry) => folded(entry) === wanted);
    if (stat.ino === 0n) return likely.length === 1 ? likely[0]! : null;
    for (const entry of [...likely, ...names.filter((other) => !likely.includes(other))]) {
      const other = await this.lstat([...parent, entry]);
      if (other && other.dev === stat.dev && other.ino === stat.ino) return entry;
    }
    return null;
  }

  private async outsideLink(link: LinkTarget, parent?: string, remaining?: string[]): Promise<never> {
    const { path, dir, text } = link;
    const target = resolveLinkText(parent ?? dir, remaining?.join("/") ?? text, this.options.platform);
    if (target !== null && await linkLeavesForNetwork(dir, target, this.options.platform, this.fs)) {
      refuseNetworkLink(link);
    }
    throw new MarketplaceError("CONTENT_RULE_VIOLATION", `${path} links outside the folder (${text})`, {
      detail: { reason: "link-outside-folder", path, target: text },
    });
  }

  /** Follow each component before applying the next one, and keep every target inside its fence. */
  private async resolve(path: string, scope?: CaptureScope, listedLeaf?: string[]): Promise<Resolved | null> {
    let stack: string[] = [];
    const fence = scope?.fence ?? [];
    let queue = path.split("/").filter((segment) => segment !== "").map((name) => ({ name, linked: null as LinkTarget | null }));
    let links = 0;
    let stat: FolderStat = this.rootStat;
    while (queue.length > 0) {
      const { name: typed, linked } = queue.shift()!;
      if (linked && typed === ".") continue;
      if (linked && typed === "..") {
        if (stack.length === fence.length) {
          await this.outsideLink(linked, this.abs(stack), [typed, ...queue.map(({ name }) => name)]);
        }
        stack.pop();
        stat = this.recordedDirectory(stack);
        continue;
      }
      const candidate = [...stack, typed];
      if (linked) {
        if (this.options.platform !== "win32" &&
          await linkLeavesForNetwork(linked.dir, this.abs(candidate), this.options.platform, this.fs)) {
          refuseNetworkLink(linked);
        }
        if (scope && isSkippedFolderEntry(typed)) {
          throw new MarketplaceError("CONTENT_RULE_VIOLATION", `${linked.path} links to an excluded name`, {
            detail: { reason: "link-to-skipped", path: linked.path, target: candidate.join("/") },
          });
        }
      }
      const found = await this.lstat(candidate);
      if (!found) {
        if (scope && linked !== null) throw new MarketplaceError("CONTENT_RULE_VIOLATION", `${linked.path} has a missing link target`, {
          detail: { reason: "unproved-link", path: linked.path },
        });
        return null;
      }
      const names = scope && (linked === null || listedLeaf) ? await this.list(stack) : null;
      const equivalents = names?.filter((entry) => folded(entry) === folded(typed));
      if (equivalents && equivalents.length > 1) {
        throw new MarketplaceError("CONTENT_RULE_VIOLATION", `${path} collides with another name after NFC or ignoring case`, { detail: { reason: "case-collision", path } });
      }
      const name = equivalents && equivalents.length === 0 ? null : await this.onDisk(stack, typed, found);
      if (name === null) {
        if (scope) throw this.changed([...stack, typed], "Listed name could not be verified during capture");
        return null;
      }
      if (isSkippedFolderEntry(name)) {
        if (linked === null) return null;
        const shown = linked.path;
        throw new MarketplaceError("CONTENT_RULE_VIOLATION", `${shown} links into ${[...stack, name].join("/")}, which is never read`, {
          detail: { reason: "link-to-skipped", path: shown, target: [...stack, name].join("/") },
        });
      }
      const segments = [...stack, name];
      if (listedLeaf && linked === null) listedLeaf.push(name);
      const entry = found;
      if (entry.kind === "link") {
        if (stack.length < fence.length) throw this.changed(segments, "A directory on the way to the package fence became a link");
        links += 1;
        const shown = segments.join("/");
        if (!scope && this.options.rejectLinks) throw new MarketplaceError("CONTENT_RULE_VIOLATION", `Symbolic link in package: ${shown}`);
        if (scope && (entry.ino === 0n || entry.dev === 0n)) {
          throw new MarketplaceError("CONTENT_RULE_VIOLATION", `${shown}: link identity cannot be proved on this filesystem`, {
            detail: { reason: "unproved-link", path: shown },
          });
        }
        if (links > MAX_LINKS_PER_RESOLUTION) {
          throw new MarketplaceError("CONTENT_RULE_VIOLATION", `${shown}: more than ${MAX_LINKS_PER_RESOLUTION} links, a link loop`, {
            detail: { reason: "limit", path: shown, limit: `${MAX_LINKS_PER_RESOLUTION} links in one resolution (a link loop)` },
          });
        }
        const prior = scope?.links.get(shown);
        const text = prior?.text ?? await this.readlink(segments);
        if (prior && identity(prior.stat) !== identity(entry)) throw this.changed(segments, "Link was replaced during capture");
        scope?.links.set(shown, { segments, stat: entry, text });
        const dir = this.abs(stack);
        const link = { path: shown, dir, text };
        const entered = await this.enterLinkFence(link, stack, scope);
        stack = entered.stack;
        queue = [...entered.remaining.map((name) => ({ name, linked: link })), ...queue];
        stat = this.recordedDirectory(stack);
        continue;
      }
      if (queue.length > 0) {
        if (entry.kind !== "directory") {
          if (scope && linked !== null) throw new MarketplaceError("CONTENT_RULE_VIOLATION", `${linked.path} does not link to a directory`, {
            detail: { reason: "unproved-link", path: linked.path },
          });
          return null;
        }
        this.recordDir(segments, entry);
      }
      if (scope && linked !== null && (entry.ino === 0n || entry.dev === 0n)) {
        throw new MarketplaceError("CONTENT_RULE_VIOLATION", `${linked.path}: link target identity cannot be proved`, {
          detail: { reason: "unproved-link", path: linked.path },
        });
      }
      stack = segments;
      stat = entry;
    }
    if (stat.kind === "directory") this.recordDir(stack, stat);
    return { segments: stack, stat };
  }

  private async readlink(segments: readonly string[]): Promise<string> {
    const at = this.abs(segments);
    try {
      return await this.fs.readlink(at);
    } catch (error) {
      throw folderUnreadable(at, error);
    }
  }

  /** Match the opened file before reading, then recheck its name and ancestors. */
  private async readRegular(segments: readonly string[], seen: FolderIdentity, maxBytes: number, shown: string, limit = `${maxBytes} bytes per file`): Promise<Buffer> {
    const at = this.abs(segments);
    const fs = this.fs;
    const bytes = fs.readPinnedFile
      ? await fs.readPinnedFile(at, seen, maxBytes).catch((error: unknown) => {
        if ((error as NodeJS.ErrnoException).code === "ESTALE") throw this.changed(segments, `${shown} is not the file the walk saw`);
        throw folderUnreadable(at, error);
      })
      : await this.readOpenedFile(segments, seen, maxBytes, shown);
    if (bytes.length > maxBytes) {
      throw new MarketplaceError("CONTENT_RULE_VIOLATION", `${shown} is larger than ${maxBytes} bytes`, {
        detail: { reason: "limit", path: shown, limit },
      });
    }
    await this.recheckChain(segments.slice(0, -1));
    const named = await this.lstat(segments);
    if (named?.kind !== "file" || identity(named) !== identity(seen)) {
      throw this.changed(segments, `${shown} changed while it was read`);
    }
    return bytes;
  }

  private async readOpenedFile(segments: readonly string[], seen: FolderIdentity, maxBytes: number, shown: string): Promise<Buffer> {
    const at = this.abs(segments);
    const fs = this.fs;
    let handle;
    try {
      handle = await fs.open(at);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ELOOP") throw this.changed(segments, `${shown} became a link during the read`);
      throw folderUnreadable(at, error);
    }
    try {
      const opened = await fs.fstat(handle);
      if (opened.kind !== "file" || opened.dev !== seen.dev || opened.ino !== seen.ino) {
        throw this.changed(segments, `${shown} is not the file the walk saw`);
      }
      try {
        return await fs.read(handle, maxBytes);
      } catch (error) {
        throw folderUnreadable(at, error);
      }
    } finally {
      await fs.close(handle);
    }
  }

  /** `lstat` every directory from the root to `segments` again; one replaced or turned into a link fails the read. */
  private async recheckChain(segments: readonly string[]): Promise<void> {
    for (let depth = 0; depth <= segments.length; depth += 1) {
      const prefix = segments.slice(0, depth);
      const recorded = this.recordedDirectory(prefix);
      const now = await this.lstat(prefix);
      if (!now || now.kind !== "directory" || now.dev !== recorded.dev || now.ino !== recorded.ino) {
        throw this.changed(prefix, `${prefix.join("/") || "the folder"} changed while a file in it was read`);
      }
    }
  }

  private async verifyDirectoryNames(segments: readonly string[], names: readonly string[]): Promise<void> {
    const current = [...await this.list(segments, true)].sort();
    if (current.length !== names.length || current.some((name, index) => name !== names[index])) {
      throw this.changed(segments, "Directory entries changed during package capture");
    }
  }

  private async verifyDirectoryListings(listings: readonly CapturedDirectoryListing[]): Promise<void> {
    for (const { segments, names, entries } of listings) {
      await this.recheckChain(segments);
      await this.verifyDirectoryNames(segments, names);
      for (const { name, stat } of entries) {
        const child = [...segments, name];
        const current = await this.lstat(child);
        if (!current || current.kind !== stat.kind || identity(current) !== identity(stat)
          || stat.kind === "file" && !sameFileObservation(current, stat)) {
          throw this.changed(child, "Directory entry changed during package capture");
        }
      }
      // Entry and ancestor checks are asynchronous. Close with a fresh listing
      // so a name added during those checks cannot hide behind the first one.
      await this.recheckChain(segments);
      await this.verifyDirectoryNames(segments, names);
    }
  }

  async ensure(): Promise<void> {}

  async readFile(path: string, maxBytes: number, directoryAsMissing = true): Promise<Buffer | null> {
    const bytes = await this.readOnce(path, maxBytes, directoryAsMissing);
    if (bytes !== null) this.reads.set(path, sha256Hex(bytes));
    return bytes;
  }

  /** A host file selection supplies the identity the opened handle must match. */
  async readSelectedFile(path: string, selected: FolderIdentity, maxBytes: number): Promise<Buffer> {
    if (!this.options.rejectLinks) throw new Error("Selected file capture requires strict folder link policy");
    const found = await this.resolve(path);
    if (found?.stat.kind !== "file") throw this.changed(path.split("/"), "Selected file is no longer a regular file");
    return this.readRegular(found.segments, selected, maxBytes, path);
  }

  private async readOnce(path: string, maxBytes: number, directoryAsMissing = true): Promise<Buffer | null> {
    const found = await this.resolve(path);
    if (!found) return null;
    if (found.stat.kind !== "file") {
      if (directoryAsMissing && found.stat.kind === "directory") return null;
      throw new MarketplaceError("CONTENT_RULE_VIOLATION", `${path} is not a regular file`, { detail: { reason: "special-file", path } });
    }
    return this.readRegular(found.segments, found.stat, maxBytes, path);
  }

  async localEntries(): Promise<Array<{ name: string; kind: FolderStat["kind"] }>> {
    await this.recheckChain([]);
    const names = [...await this.list([], true)].sort();
    if (names.length > this.options.limits.maxFiles) {
      throw new MarketplaceError("CONTENT_RULE_VIOLATION", "Too many local content entries");
    }
    const entries = [];
    for (const name of names) {
      if (isSkippedFolderEntry(name)) continue;
      const stat = await this.lstat([name]);
      if (!stat) throw this.changed([name], "Entry disappeared during discovery");
      entries.push({ name, kind: stat.kind });
    }
    await this.verifyDirectoryNames([], names);
    return entries;
  }

  async readStandaloneSkillFiles(): Promise<FolderFile[]> {
    const { base } = await this.resolvePackageRoot("");
    const scope: CaptureScope = { fence: base.segments, links: new Map() };
    const bytes = new Map<string, CapturedBytes>();
    const { files } = await this.walk("", null, this.options.limits, true, {
      base, scope, evidence: { directories: [], omissions: [] }, directories: [], metadata: new Map(), bytes,
    });
    await this.verifyLinks(scope);
    await this.verifyCapturedFiles(bytes);
    return files;
  }

  async readFiles(path: string, limits = this.options.limits): Promise<FolderFile[]> {
    const { files } = await this.walk(path, null, limits, true);
    return files;
  }

  private async verifyCapturedFiles(bytes: ReadonlyMap<string, CapturedBytes>): Promise<void> {
    for (const [path, { stat }] of bytes) {
      const segments = path.split("/");
      await this.recheckChain(segments.slice(0, -1));
      const current = await this.lstat(segments);
      if (current?.kind !== "file" || !sameFileObservation(current, stat)) {
        throw this.changed(segments, "File changed before capture finished");
      }
    }
  }

  private async verifyLinks(scope: CaptureScope): Promise<void> {
    for (const { segments, stat, text } of scope.links.values()) {
      await this.recheckChain(segments.slice(0, -1));
      const current = await this.lstat(segments);
      if (current?.kind !== "link" || identity(current) !== identity(stat) || await this.readlink(segments) !== text) {
        throw this.changed(segments, "Link changed during capture");
      }
    }
  }

  private async readCapturedFile(segments: readonly string[], stat: FolderStat, maxBytes: number, shown: string, bytes = this.metadataBytes): Promise<Buffer> {
    if (this.options.rejectHardLinks && stat.links !== undefined && stat.links > 1n) {
      throw new MarketplaceError("CONTENT_RULE_VIOLATION", `${shown} is a hard-linked file`);
    }
    const key = segments.join("/");
    const prior = bytes.get(key) ?? this.metadataBytes.get(key);
    if (prior) {
      if (!sameFileObservation(prior.stat, stat)) {
        throw this.changed(segments, "File changed during capture");
      }
      if (prior.data.length > maxBytes) {
        throw new MarketplaceError("CONTENT_RULE_VIOLATION", `${shown} is larger than ${maxBytes} bytes`, {
          detail: { reason: "limit", path: shown, limit: `${maxBytes} bytes per file` },
        });
      }
      return prior.data;
    }
    const data = await this.readRegular(segments, stat, maxBytes, shown);
    const after = await this.lstat(segments);
    if (after?.kind !== "file" || !sameFileObservation(after, stat)) throw this.changed(segments, "File changed during capture");
    bytes.set(key, { stat, data });
    return data;
  }

  private async readSlot(base: Resolved, slot: string, maxBytes: number): Promise<CapturedSlot | null> {
    const scope: CaptureScope = { fence: base.segments, links: new Map() };
    const listed: string[] = [];
    const path = [...base.segments, slot].join("/");
    let found: Resolved | null;
    try {
      found = await this.resolve(path, scope, listed);
    } catch (error) {
      if (!(error instanceof MarketplaceError) || error.code !== "CONTENT_RULE_VIOLATION") throw error;
      throw new MarketplaceError(error.code, `${slot}: required metadata was refused (${error.detail?.reason ?? "unreadable"})`, { detail: error.detail });
    }
    if (!found) return null;
    if (found.stat.kind !== "file" || listed.length === 0) {
      throw new MarketplaceError("CONTENT_RULE_VIOLATION", `${slot}: required metadata is not a readable regular file`);
    }
    const data = await this.readCapturedFile(found.segments, found.stat, maxBytes, slot);
    await this.verifyLinks(scope);
    return { listedPath: listed.join("/"), data, executable: found.stat.executable, target: found, scope };
  }

  private slotAt(base: Resolved, slot: string, maxBytes: number): Promise<CapturedSlot | null> {
    const key = [...base.segments, slot].join("/");
    let read = this.slotReads.get(key);
    if (!read) {
      read = this.readSlot(base, slot, maxBytes);
      this.slotReads.set(key, read);
    }
    return read;
  }

  private resolvePackageRoot(path: string): Promise<{ base: Resolved; scope: CaptureScope }> {
    let pending = this.roots.get(path);
    if (!pending) {
      pending = (async () => {
        if (!path && this.root.selectedLink) throw new MarketplaceError("CONTENT_RULE_VIOLATION", "Selected package folder is a symbolic link or reparse point");
        const scope: CaptureScope = { fence: [], links: new Map() };
        const base = await this.resolve(path, scope);
        if (base?.stat.kind !== "directory") {
          throw new MarketplaceError("CONTENT_RULE_VIOLATION", `${path || "."} is not a package directory`);
        }
        await this.verifyLinks(scope);
        return { base, scope };
      })();
      this.roots.set(path, pending);
    }
    return pending;
  }

  async packageKey(path: string): Promise<string> {
    return (await this.resolvePackageRoot(path)).base.segments.join("/");
  }

  /** Recognition keeps the same guarded bytes for the subsequent package capture. */
  async readAgentPluginSlot(path: string, slot: string, maxBytes: number): Promise<Buffer | null> {
    const base = path ? (await this.resolvePackageRoot(path)).base : { segments: [], stat: this.rootStat };
    return (await this.slotAt(base, slot, maxBytes))?.data ?? null;
  }

  async readPolicySlot(slot: string): Promise<Buffer | null> {
    const captured = await this.slotAt({ segments: [], stat: this.rootStat }, slot, REVOCATIONS_FILE_LIMIT);
    this.reads.set(slot, captured ? sha256Hex(captured.data) : "absent");
    return captured?.data ?? null;
  }

  async readAgentPluginPackage(path: string): Promise<AgentPluginFolderCapture> {
    const { base, scope: rootScope } = await this.resolvePackageRoot(path);
    const descriptor = await this.slotAt(base, MARKETPLACE_DESCRIPTOR_FILE, DESCRIPTOR_ALLOWANCE_BYTES);
    const manifest = await this.slotAt(base, "plugin.json", PACKAGE_READ_LIMIT);
    const metadata = new Map<string, CapturedSlot | null>();
    const retained = [descriptor, manifest];
    if (descriptor) metadata.set(descriptor.listedPath, null);
    if (manifest) metadata.set(manifest.listedPath, manifest);
    if (base.segments.length === 0) {
      for (const slot of POLICY_FILES) {
        await this.readPolicySlot(slot);
        const sidecar = await this.slotAt(base, slot, REVOCATIONS_FILE_LIMIT);
        if (sidecar) {
          metadata.set(sidecar.listedPath, null);
          retained.push(sidecar);
        }
      }
    }
    const rule = CONTENT_RULES["agent-plugin"];
    const metadataFiles = retained.filter((slot): slot is CapturedSlot => slot !== null && slot !== manifest);
    const metadataBytes = metadataFiles.reduce((size, slot) => size + slot.data.length, 0);
    if (metadataBytes > this.options.limits.maxBytes || metadataFiles.length > this.options.limits.maxFiles) {
      throw new MarketplaceError("CONTENT_RULE_VIOLATION", "Package metadata exceeds the source capture limit");
    }
    const limits = {
      maxFiles: Math.min(this.options.limits.maxFiles - metadataFiles.length, rule.maxFiles),
      maxBytes: Math.min(this.options.limits.maxBytes - metadataBytes, rule.maxBytes),
    };
    const evidence: AgentPluginFolderEvidence = { directories: [], omissions: [] };
    const directories: string[] = [];
    const scope: CaptureScope = { fence: base.segments, links: new Map(), omitUnreadableLinkTarget: true };
    const bytes = new Map<string, CapturedBytes>();
    const { files } = await this.walk(path, null, limits, true, { agentPlugin: true, base, scope, evidence, directories, metadata, bytes });
    await this.verifyLinks(scope);
    await this.verifyCapturedFiles(bytes);
    for (const slot of retained) {
      if (!slot) continue;
      await this.verifyLinks(slot.scope);
      await this.recheckChain(slot.target.segments.slice(0, -1));
      const current = await this.lstat(slot.target.segments);
      if (current?.kind !== "file" || !sameFileObservation(current, slot.target.stat)) {
        throw this.changed(slot.target.segments, "Metadata changed during capture");
      }
    }
    await this.verifyLinks(rootScope);
    const relativeSlot = (slot: CapturedSlot) => slot.listedPath.split("/").slice(base.segments.length).join("/");
    return {
      files, evidence, directories: directories.sort(),
      descriptor: descriptor && { listedPath: relativeSlot(descriptor), executable: descriptor.executable, data: descriptor.data },
      manifest: manifest && { listedPath: relativeSlot(manifest) },
    };

  }

  async exportPath(path: string, dest: string, limits: ExportLimits): Promise<ExportedFile[]> {
    const { files } = await this.walk(path, null, limits);
    for (const file of files) {
      const target = join(dest, ...file.path.split("/"));
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, file.data, { mode: file.executable ? 0o755 : 0o644, flag: "wx" });
    }
    return files.map((file) => ({ path: file.path, size: file.data.length, executable: file.executable }));
  }

  async revisionTime(): Promise<string> {
    return this.options.readAt;
  }

  async synthesizedVersion(path: string, kind: PackageKind): Promise<string> {
    return `0.0.0+t${(await this.packageAt(path, kind)).treeSha256.slice(0, 12)}`;
  }

  packageAt(path: string, kind: PackageKind): Promise<FolderPackage> {
    const key = `${kind}\u0000${path}`;
    let read = this.packages.get(key);
    if (!read) {
      if (kind === "agent-plugin") throw new Error("Agent Plugin folder packages require a package record");
      read = this.readFilteredPackage(path, kind);
      this.packages.set(key, read);
    }
    return read;
  }

  private async readFilteredPackage(path: string, kind: PackageKind): Promise<FolderPackage> {
    const { files, notInstalled } = await this.walk(path, kind, this.options.limits);
    return { treeSha256: treeDigest(files), files, notInstalled };
  }

  /** Capture fresh package bytes and compare them with snapshot digests; concurrent changes fail the plan. */
  async capture(path: string, kind: PackageKind, dest: string): Promise<FolderCapture> {
    if (kind === "agent-plugin") throw new Error("Agent Plugin folder plans require a package record");
    const { files, notInstalled, treeSha256 } = await this.readFilteredPackage(path, kind);
    const executable = new Set<string>();
    const write = async (relative: string, data: Buffer, exec: boolean) => {
      const target = join(dest, ...relative.split("/"));
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, data, { mode: exec ? 0o755 : 0o644 });
      if (exec) executable.add(relative);
    };
    const prefix = path === "" ? "" : `${path}/`;
    for (const file of files) await write(`${prefix}${file.path}`, file.data, file.executable);
    for (const name of PACKAGE_READ_FILES) {
      if (files.some((file) => file.path === name)) continue;
      const at = `${prefix}${name}`;
      const bytes = await this.readOnce(at, PACKAGE_READ_LIMIT);
      if (bytes === null) continue;
      const seen = this.reads.get(at);
      if (seen !== undefined && seen !== sha256Hex(bytes)) throw unreadable("changed-during-read", this.abs(at.split("/")), `${at} changed after the folder was read`);
      await write(at, bytes, false);
    }
    return { treeSha256, notInstalled, executable };
  }

  /** Read only installed payload when kind is specified; abort at the first resource limit. */
  private async walk(path: string, kind: PackageKind | null, limits: ExportLimits, validateSourceRelative = false, packageWalk?: PackageWalk): Promise<{ files: FolderFile[]; notInstalled: string[] }> {
    const files: FolderFile[] = [];
    const notInstalled: string[] = [];
    const identities = new Set<string>();
    const evidence = packageWalk?.evidence;
    const index = evidence && new PackageEntryIndex();
    const listings: CapturedDirectoryListing[] = [];
    const visited = new Set<string>();
    const physicalDirectories = new Map<string, CapturedDirectoryListing>();
    let entries = 0;
    let total = 0;
    const shown = (relative: readonly string[]) => [path, ...relative].filter(Boolean).join("/");
    const base = packageWalk?.base ?? await this.resolve(path);
    if (!base) return { files, notInstalled };
    if (base.stat.kind !== "directory") {
      throw new MarketplaceError("CONTENT_RULE_VIOLATION", `${path || "the folder root"} is not a directory`, { detail: { reason: "special-file", path: path || "." } });
    }

    const addFile = async (segments: readonly string[], stat: FolderStat, relative: readonly string[], manifest?: CapturedSlot) => {
      const name = manifest ? "plugin.json" : relative.map((segment) => segment.normalize("NFC")).join("/");
      try {
        const packagePath = validateSourceRelative && path ? `${path}/${name}` : name;
        if (sanitizeZipEntryPath(path || "folder", packagePath) === null) throw new Error("empty path");
      } catch (error) {
        throw new MarketplaceError("CONTENT_RULE_VIOLATION", `${shown(relative)}: ${(error as Error).message}`);
      }
      const id = canonicalZipEntryPathIdentity(name);
      if (identities.has(id)) {
        throw new MarketplaceError("CONTENT_RULE_VIOLATION", `${shown(relative)} collides with another name after NFC or ignoring case`, {
          detail: { reason: "case-collision", path: shown(relative) },
        });
      }
      identities.add(id);
      if (files.length + 1 > limits.maxFiles) {
        throw new MarketplaceError("CONTENT_RULE_VIOLATION", `${shown([])}: more than ${limits.maxFiles} files`, {
          detail: { reason: "limit", path: shown([]) || ".", limit: `${limits.maxFiles} files` },
        });
      }
      const remaining = Math.max(limits.maxBytes - total, 0);
      const data = manifest?.data ?? (packageWalk
        ? await this.readCapturedFile(segments, stat, remaining, shown(relative), packageWalk.bytes)
        : await this.readRegular(segments, stat, remaining, shown(relative), `${limits.maxBytes} bytes in ${shown([]) || "the folder"}`));
      if (data.length > remaining) {
        throw new MarketplaceError("CONTENT_RULE_VIOLATION", "Package exceeds the capture byte limit");
      }
      total += data.length;
      files.push({ path: name, data, executable: stat.executable });
    };

    const walkDir = async (segments: readonly string[], stat: FolderStat, relative: readonly string[]): Promise<void> => {
      const key = identity(stat);
      // Repeated directory identities through links are loops; zero identities cannot prove equality.
      if (stat.ino !== 0n && visited.has(key)) {
        throw new MarketplaceError("CONTENT_RULE_VIOLATION", `${shown(relative)} is reached twice: a link loop`, {
          detail: { reason: "limit", path: shown(relative) || ".", limit: "each directory once (a link loop)" },
        });
      }
      visited.add(key);
      const physicalPath = segments.join("/");
      const priorListing = packageWalk ? physicalDirectories.get(physicalPath) : undefined;
      const names = priorListing?.names ?? [...await this.list(segments, true)].sort();
      const listing: CapturedDirectoryListing | undefined = evidence && !priorListing ? { segments, names, entries: [] } : undefined;
      if (listing) {
        listings.push(listing);
        if (packageWalk) physicalDirectories.set(physicalPath, listing);
      }
      const observed = priorListing && new Map(priorListing.entries.map(({ name, stat }) => [name, stat]));
      for (const name of names) {
        if (isSkippedFolderEntry(name)) continue;
        const childSegments = [...segments, name];
        const childRelative = [...relative, name];
        let entry = observed?.get(name) ?? await this.lstat(childSegments);
        if (!entry) throw this.changed(childSegments, `${shown(childRelative)} disappeared during the read`);
        listing?.entries.push({ name, stat: entry });
        const logicalPath = childRelative.map((part) => part.normalize("NFC")).join("/");
        let at = childSegments;
        const metadataSlot = packageWalk?.metadata.get([...base.segments, ...childRelative].join("/"));
        if (packageWalk && ++entries > limits.maxFiles * 16 + POLICY_FILES.length + 2) {
          throw new MarketplaceError("CONTENT_RULE_VIOLATION", "Too many package entries");
        }
        if (evidence && index && sanitizeZipEntryPath("package", logicalPath) !== logicalPath) {
          throw new MarketplaceError("CONTENT_RULE_VIOLATION", "Invalid package entry path");
        }
        if (packageWalk?.agentPlugin && metadataSlot === undefined && (logicalPath === MARKETPLACE_DESCRIPTOR_FILE || logicalPath === "plugin.json")) {
          throw this.changed(childSegments, "Package metadata appeared during capture");
        }
        if (metadataSlot) {
          index?.add(logicalPath, "file");
          await addFile(metadataSlot.target.segments, metadataSlot.target.stat, childRelative, metadataSlot);
          continue;
        }
        if (metadataSlot === null) {
          index?.add(logicalPath, "excluded");
          continue;
        }
        let omission: "link" | "special" | undefined;
        let denialReason: string | undefined;
        if (entry.kind === "link" && packageWalk) {
          try {
            const target = await this.resolve(childSegments.join("/"), packageWalk.scope);
            if (!target || target.stat.kind === "special"
              || target.stat.kind === "directory" && visited.has(identity(target.stat))) {
              omission = "link";
              denialReason = !target ? "missing-target" : target.stat.kind === "special" ? "special-target" : "cycle";
            } else {
              entry = target.stat;
              at = target.segments;
            }
          } catch (error) {
            if (!packageWalk.agentPlugin || !(error instanceof MarketplaceError) || error.code !== "CONTENT_RULE_VIOLATION") throw error;
            if (error.detail?.reason === "case-collision") throw error;
            omission = "link";
            denialReason = error.detail?.reason ?? "unproved-target";
          }
        } else if (entry.kind === "link") {
          const target = await this.resolve(childSegments.join("/"));
          if (!target) throw new MarketplaceError("CONTENT_RULE_VIOLATION", `${shown(childRelative)} links to something that does not exist`);
          entry = target.stat;
          at = target.segments;
        }
        if (entry.kind === "special" && packageWalk) omission = "special";
        index?.add(logicalPath, omission ? "excluded" : entry.kind === "directory" ? "directory" : "file");
        if (omission && evidence) {
          if (!packageWalk?.agentPlugin) throw new MarketplaceError("CONTENT_RULE_VIOLATION", `${logicalPath} is not a contained regular file or directory`);
          evidence.omissions.push({ path: logicalPath, kind: omission, ...(denialReason ? { reason: denialReason } : {}) });
          if (evidence.omissions.length > limits.maxFiles) throw new MarketplaceError("CONTENT_RULE_VIOLATION", "Too many excluded package entries");
          continue;
        }
        if (entry.kind === "directory") {
          packageWalk?.directories.push(logicalPath);
          if (evidence && isAgentPluginComponentEntry(logicalPath)) {
            evidence.directories.push(logicalPath);
            if (evidence.directories.length > limits.maxFiles) throw new MarketplaceError("CONTENT_RULE_VIOLATION", "Too many component directories");
          }
        }
        if (relative.length === 0 && kind !== null && !packageInstalls(kind, name, entry.kind === "directory")) {
          if (kind === "plugin" && name !== MARKETPLACE_DESCRIPTOR_FILE) notInstalled.push(entry.kind === "directory" ? `${name}/` : name);
          continue;
        }
        if (entry.kind === "directory") {
          this.recordDir(at, entry);
          await walkDir(at, entry, childRelative);
        } else if (entry.kind === "file") {
          await addFile(at, entry, childRelative);
        } else {
          throw new MarketplaceError("CONTENT_RULE_VIOLATION", `${shown(childRelative)} is a device, socket or FIFO`, {
            detail: { reason: "special-file", path: shown(childRelative) },
          });
        }
      }
      if (packageWalk) visited.delete(key);
    };
    await walkDir(base.segments, base.stat, []);
    files.sort((a, b) => Buffer.compare(Buffer.from(a.path, "utf8"), Buffer.from(b.path, "utf8")));
    notInstalled.sort();
    if (evidence) await this.verifyDirectoryListings(listings);
    return { files, notInstalled };
  }
}
