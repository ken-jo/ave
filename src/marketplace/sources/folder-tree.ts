/** Fence every path, reject escaping/network links and verify file and ancestor identities after reads.
 * Path-based readers still depend on intermediate directories remaining stable between checks. */
import { sha256Hex } from "../../lib/hex-digest-equal.js";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { canonicalZipEntryPathIdentity, sanitizeZipEntryPath } from "../../plugins/zip-entry-path.js";
import { CONDITIONAL_REVOCATIONS_FILE, MARKETPLACE_DESCRIPTOR_FILE, REVOCATIONS_FILE, REVOCATIONS_FILE_LIMIT, type PackageKind } from "../catalog/types.js";
import { MarketplaceError } from "../errors.js";
import { StudioCaptureError } from "../../shared/plugin-studio.js";
import { isWindowsNetworkOrDevicePath } from "../../shared/windows-paths/spelling.js";
import type { ExportedFile, ExportLimits } from "../git/repo.js";
import {
  fenceFolderFs,
  folderUnreadable,
  isNetworkLinkText,
  joinFolderPath,
  linkLeavesForNetwork,
  linkUsesAnotherVolume,
  listedWindowsChild,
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
import { isPluginRuntimeDirName } from "../../plugins/plugin-runtime-dir-names.js";
import { DEFAULT_MARKETPLACE_ARTIFACT_LIMITS } from "../../plugins/marketplace-artifact-limits.js";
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

function includesExtensionPayload(path: readonly string[]): boolean {
  if (path[0] && isPluginRuntimeDirName(path[0])) {
    throw new MarketplaceError("CONTENT_RULE_VIOLATION", "Extension build contains a reserved runtime path");
  }
  return !path.some((name) => folded(name) === ".git");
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
  include?: (path: readonly string[]) => boolean;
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
  studioWindows?: {
    backingPath(path: ReturnType<typeof splitFolderPath>): ReturnType<typeof splitFolderPath>;
    admittedPath: string;
    recheckSelection(): Promise<void>;
    checkBindings(): Promise<void>;
  };
}

function identity(stat: FolderIdentity): string {
  return `${stat.dev}:${stat.ino}`;
}

function studioOmissionReason(error: unknown): string | undefined {
  if (!(error instanceof MarketplaceError)) return undefined;
  const reason = error.detail?.reason;
  if (error.code === "CONTENT_RULE_VIOLATION" &&
    (reason === "link-to-network" || reason === "link-outside-folder" || reason === "link-to-skipped" || reason === "unproved-link")) return reason;
  if (error.code === "SOURCE_LOCAL_UNREADABLE" &&
    (reason === "not-found" || reason === "not-a-directory" || reason === "permission" || reason === "io")) return reason;
  return undefined;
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
  private readonly studioEvidence: AgentPluginFolderEvidence = { directories: [], omissions: [] };
  private readonly studioFiles = new Map<string, FolderStat>();
  private readonly studioLinks: CaptureScope = { fence: [], links: new Map() };
  private readonly refusedStudioSlots = new Map<string, string>();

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
    const studio = this.options.studioWindows;
    if (studio && isWindowsNetworkOrDevicePath(link.text, platform)) refuseNetworkLink(link);
    const target = splitLinkTarget(link.dir, link.text, platform);
    if (await isNetworkLinkText(link.text, platform, this.fs) ||
      (target !== null && await isNetworkLinkText(joinFolderPath(target, platform), platform, this.fs))) {
      refuseNetworkLink(link);
    }
    if (studio) {
      await studio.checkBindings();
      if (!target) return this.outsideLink(link);
      if (target.relative) return { stack, remaining: target.segments.slice(this.rootSplit.segments.length + stack.length) };
      const mapped = studio.backingPath(target);
      // Only a prefix admitted by selection or by the bound drive chain may enter the fence.
      // Recheck its recorded directory identity where available, otherwise use the resolved chain.
      for (const root of [this.rootSplit, splitFolderPath(studio.admittedPath, platform)]) {
        const prefix = [...root.segments, ...fence];
        if (mapped.root === root.root && prefix.every((name, depth) => mapped.segments[depth] === name)) {
          await this.recheckChain(fence);
          return { stack: [...fence], remaining: mapped.segments.slice(prefix.length) };
        }
      }
      const { root, segments } = this.rootSplit;
      const prefix = mapped.segments.slice(0, segments.length);
      if (mapped.root === root && this.rootStat.dev !== 0n && this.rootStat.ino !== 0n &&
        segments.every((name, depth) => prefix[depth]?.toLowerCase() === name.toLowerCase()) &&
        fence.every((name, depth) => mapped.segments[segments.length + depth] === name)) {
        await this.recheckChain(fence);
        for (const [depth, name] of prefix.entries()) {
          if (name === segments[depth]) continue;
          const parent = joinFolderPath({ root, segments: segments.slice(0, depth) }, platform);
          const listed = await listedWindowsChild(this.fs, parent, name);
          if (listed?.kind !== "directory" || listed.name !== segments[depth]) return this.outsideLink(link);
          const expected = this.root.ancestors[depth + 1] ?? this.rootStat;
          if (expected.dev === 0n || expected.ino === 0n) return this.outsideLink(link);
          // Probe only this casing variant of an admitted component. Traverse descendants using the admitted spelling.
          const alias = await this.lstatAt(joinFolderPath({ root, segments: [...segments.slice(0, depth), name] }, platform));
          if (alias?.kind !== "directory" || alias.dev !== expected.dev || alias.ino !== expected.ino) return this.outsideLink(link);
        }
        return { stack: [...fence], remaining: mapped.segments.slice(segments.length + fence.length) };
      }
      return this.outsideLink(link);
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
    if (this.options.studioWindows && segments.length) {
      const entry = await this.studioChild(segments.slice(0, -1), segments.at(-1)!);
      if (!entry || entry.name !== segments.at(-1)) return null;
      return entry.stat;
    }
    return this.lstatAt(this.abs(segments));
  }

  private async studioChild(parent: readonly string[], name: string) {
    const entry = await listedWindowsChild(this.fs, this.abs(parent), name);
    if (!entry) return null;
    if (entry.kind === "link" || entry.kind === "special") {
      // A stat of a reparse entry can follow an opaque target. Only use the listed spelling.
      if (entry.name !== name) return null;
      const stat: FolderStat = { kind: entry.kind, dev: 0n, ino: 0n, size: 0, executable: false };
      return { name: entry.name, stat };
    }
    const segments = [...parent, entry.name];
    const stat = await this.lstatAt(this.abs(segments));
    if (!stat || stat.kind !== entry.kind) throw this.changed(segments, "Listed entry changed during capture");
    if (entry.name !== name) {
      if (stat.dev === 0n || stat.ino === 0n) return null;
      const alias = await this.lstatAt(this.abs([...parent, name]));
      if (alias?.kind !== stat.kind || alias.dev !== stat.dev || alias.ino !== stat.ino) return null;
    }
    return { name: entry.name, stat };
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

  private changed(segments: readonly string[], why: string): Error {
    if (this.options.studioWindows) return new StudioCaptureError("capture-stale-object", why);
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
    const studio = this.options.studioWindows;
    if (studio) {
      scope ??= { fence: [], links: new Map() };
      await studio.recheckSelection();
    }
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
      if (studio && linked) await this.recheckChain(stack);
      const listed = studio ? await this.studioChild(stack, typed) : null;
      const found = studio ? listed?.stat : await this.lstat(candidate);
      if (!found) {
        if (scope && linked !== null) throw new MarketplaceError("CONTENT_RULE_VIOLATION", `${linked.path} has a missing link target`, {
          detail: { reason: "unproved-link", path: linked.path },
        });
        return null;
      }
      const names = !studio && scope && (linked === null || listedLeaf) ? await this.list(stack) : null;
      const equivalents = names?.filter((entry) => folded(entry) === folded(typed));
      if (equivalents && equivalents.length > 1) {
        throw new MarketplaceError("CONTENT_RULE_VIOLATION", `${path} collides with another name after NFC or ignoring case`, { detail: { reason: "case-collision", path } });
      }
      const name = studio ? listed!.name : equivalents && equivalents.length === 0 ? null : await this.onDisk(stack, typed, found);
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
        if (this.options.rejectLinks && (studio || !scope)) {
          throw new MarketplaceError("CONTENT_RULE_VIOLATION", `Symbolic link in package: ${shown}`);
        }
        if (!studio && scope && (entry.ino === 0n || entry.dev === 0n)) {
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
        const text = studio ? await this.readlink(segments) : prior?.text ?? await this.readlink(segments);
        if (prior && (prior.text !== text || identity(prior.stat) !== identity(entry))) throw this.changed(segments, "Link was replaced during capture");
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
      if (!studio && scope && linked !== null && (entry.ino === 0n || entry.dev === 0n)) {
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
      if (this.options.studioWindows && (error as NodeJS.ErrnoException).code === "EINVAL") {
        throw new MarketplaceError("CONTENT_RULE_VIOLATION", "Cannot resolve the selected reparse entry", {
          detail: { reason: "unproved-link", path: at },
        });
      }
      throw folderUnreadable(at, error);
    }
  }

  /** Match the opened file before reading, then recheck its name and ancestors. */
  private async readRegular(segments: readonly string[], seen: FolderIdentity, maxBytes: number, shown: string, limit = `${maxBytes} bytes per file`): Promise<Buffer> {
    const at = this.abs(segments);
    const fs = this.fs;
    if (this.options.studioWindows) {
      await this.options.studioWindows.checkBindings();
      await this.recheckChain(segments.slice(0, -1));
      const named = await this.lstat(segments);
      if (!this.sameFile(named, seen)) throw this.changed(segments, "File changed before it could be opened");
      // A same-user process can replace a screened link or directory before Windows looks up the path.
      // A swap restored between samples, or a same-size write hidden by timestamp granularity, can escape detection.
    }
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
    if (!this.sameFile(named, seen)) {
      throw this.changed(segments, `${shown} changed while it was read`);
    }
    return bytes;
  }

  private sameFile(current: FolderStat | null, seen: FolderIdentity): boolean {
    if (current?.kind !== "file" || identity(current) !== identity(seen)) return false;
    if (!this.options.studioWindows) return true;
    const expected = seen as FolderStat;
    return current.size === expected.size
      && current.mtimeNs !== undefined && current.mtimeNs === expected.mtimeNs
      && current.ctimeNs !== undefined && current.ctimeNs === expected.ctimeNs
      && current.nlink !== undefined && current.nlink <= 1n && current.nlink === expected.nlink;
  }

  private sameCapturedFile(current: FolderStat | null, expected: FolderStat): boolean {
    return current !== null && this.sameFile(current, expected)
      && current.size === expected.size && current.executable === expected.executable
      && current.mtimeNs === expected.mtimeNs && current.ctimeNs === expected.ctimeNs && current.nlink === expected.nlink;
  }

  private async readOpenedFile(segments: readonly string[], seen: FolderIdentity, maxBytes: number, shown: string): Promise<Buffer> {
    const at = this.abs(segments);
    const fs = this.fs;
    let handle;
    try {
      handle = await fs.open(at);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ELOOP") throw this.changed(segments, `${shown} became a link during the read`);
      if (this.options.studioWindows && (code === "ENOENT" || code === "ENOTDIR")) {
        throw this.changed(segments, "File disappeared before it could be opened");
      }
      throw folderUnreadable(at, error);
    }
    try {
      const opened = await fs.fstat(handle);
      if (!this.sameFile(opened, seen)) {
        throw this.changed(segments, `${shown} is not the file the walk saw`);
      }
      let bytes: Buffer;
      try {
        bytes = await fs.read(handle, maxBytes);
      } catch (error) {
        throw folderUnreadable(at, error);
      }
      if (this.options.studioWindows) {
        const ended = await fs.fstat(handle);
        if (!this.sameFile(ended, opened) || bytes.length !== Math.min(opened.size, maxBytes + 1)) {
          throw this.changed(segments, "Opened file changed during capture");
        }
      }
      return bytes;
    } finally {
      await fs.close(handle);
    }
  }

  /** `lstat` every directory from the root to `segments` again; one replaced or turned into a link fails the read. */
  private async recheckChain(segments: readonly string[]): Promise<void> {
    if (this.options.studioWindows) await this.options.studioWindows.recheckSelection();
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
          || !this.options.studioWindows && stat.kind === "file" && !this.sameCapturedFile(current, stat)) {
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
    if (this.options.studioWindows) {
      return this.studioLookup(path, async (found, scope) => {
        if (found.stat.kind !== "file") {
          if (path === "mcp.json") {
            this.recordStudioOmission(this.studioEvidence, path, "wrong-kind", "unreadable");
            return null;
          }
          if (directoryAsMissing && found.stat.kind === "directory") return null;
          throw new MarketplaceError("CONTENT_RULE_VIOLATION", `${path} is not a regular file`);
        }
        return this.readCapturedFile(found.segments, found.stat, maxBytes, path, undefined, scope);
      });
    }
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
      if (!this.sameCapturedFile(current, stat)) {
        throw this.changed(segments, "File changed before capture finished");
      }
    }
  }

  private async studioLookup<T>(path: string, read: (found: Resolved, scope: CaptureScope) => Promise<T>): Promise<T | null> {
    const scope: CaptureScope = { fence: [], links: new Map() };
    try {
      const found = await this.resolve(path, scope);
      return found ? await read(found, scope) : null;
    } catch (error) {
      const reason = studioOmissionReason(error);
      if (!reason || path === "plugin.json") throw error;
      this.recordStudioOmission(this.studioEvidence, path, reason);
      return null;
    } finally {
      this.rememberStudioLinks(scope, this.studioLinks);
    }
  }

  private rememberStudioLinks(from: CaptureScope, into: CaptureScope): void {
    for (const [path, link] of from.links) {
      const prior = into.links.get(path);
      if (prior && prior.text !== link.text) throw this.changed(link.segments, "Link changed during capture");
      into.links.set(path, link);
    }
  }

  statStudioPath(path: string, checkDirectoryReadable = false): Promise<FolderStat | null> {
    return this.studioLookup(path, async found => {
      if (checkDirectoryReadable && found.stat.kind === "directory") {
        await this.recheckChain(found.segments);
        await this.list(found.segments, true);
      }
      return found.stat;
    });
  }

  get studioFolderEvidence(): AgentPluginFolderEvidence | undefined {
    return this.options.studioWindows ? this.studioEvidence : undefined;
  }

  async finishStudioCapture(): Promise<void> {
    await this.verifyLinks(this.studioLinks);
    for (const [path, stat] of this.studioFiles) {
      const segments = path.split("/");
      await this.recheckChain(segments.slice(0, -1));
      if (!this.sameFile(await this.lstat(segments), stat)) throw this.changed(segments, "Captured file changed");
    }
    await this.options.studioWindows?.recheckSelection();
    await this.options.studioWindows?.checkBindings();
  }

  private recordStudioOmission(evidence: AgentPluginFolderEvidence, path: string, reason: string,
    kind: AgentPluginFolderEvidence["omissions"][number]["kind"] = "link"): void {
    if (evidence.omissions.some(entry => entry.path === path)) return;
    evidence.omissions.push({ path, kind, reason });
    if (evidence.omissions.length > this.options.limits.maxFiles) {
      throw new MarketplaceError("CONTENT_RULE_VIOLATION", "Too many excluded package entries");
    }
  }

  private async verifyLinks(scope: CaptureScope): Promise<void> {
    for (const { segments, stat, text } of scope.links.values()) {
      await this.recheckChain(segments.slice(0, -1));
      const current = await this.lstat(segments);
      if (current?.kind !== "link" || identity(current) !== identity(stat)) {
        throw this.changed(segments, "Link changed during capture");
      }
      const currentText = this.options.studioWindows
        ? await this.readlink(segments).catch((error: unknown) => {
          if (studioOmissionReason(error)) throw this.changed(segments, "Link changed during capture");
          throw error;
        })
        : await this.readlink(segments);
      if (currentText !== text) {
        throw this.changed(segments, "Link changed during capture");
      }
    }
  }

  private async readCapturedFile(segments: readonly string[], stat: FolderStat, maxBytes: number, shown: string, bytes = this.metadataBytes, scope?: CaptureScope): Promise<Buffer> {
    if (this.options.rejectHardLinks && stat.nlink !== undefined && stat.nlink > 1n) {
      throw new MarketplaceError("CONTENT_RULE_VIOLATION", `${shown} is a hard-linked file`);
    }
    const studio = this.options.studioWindows;
    const physical = segments.join("/");
    const key = studio && stat.ino !== 0n && stat.dev !== 0n ? identity(stat) : physical;
    if (studio) {
      bytes = this.metadataBytes;
      if (scope) await this.verifyLinks(scope);
    }
    const prior = bytes.get(key) ?? this.metadataBytes.get(key);
    if (prior) {
      if (!this.sameCapturedFile(stat, prior.stat)) {
        throw this.changed(segments, "File changed during capture");
      }
      if (prior.data.length > maxBytes) {
        throw new MarketplaceError("CONTENT_RULE_VIOLATION", `${shown} is larger than ${maxBytes} bytes`, {
          detail: { reason: "limit", path: shown, limit: `${maxBytes} bytes per file` },
        });
      }
      if (studio) {
        await this.recheckChain(segments.slice(0, -1));
        if (!this.sameFile(await this.lstat(segments), stat)) throw this.changed(segments, "Alias changed during capture");
        this.studioFiles.set(physical, stat);
      }
      return prior.data;
    }
    const data = await this.readRegular(segments, stat, maxBytes, shown);
    if (studio) {
      if (scope) await this.verifyLinks(scope);
      this.studioFiles.set(physical, stat);
    } else {
      const after = await this.lstat(segments);
      if (!this.sameCapturedFile(after, stat)) throw this.changed(segments, "File changed during capture");
    }
    bytes.set(key, { stat, data });
    return data;
  }

  private async readSlot(base: Resolved, slot: string, maxBytes: number, build = false): Promise<CapturedSlot | null> {
    const scope: CaptureScope = { fence: base.segments, links: new Map() };
    const listed: string[] = [];
    const path = [...base.segments, slot].join("/");
    const omit = (error: unknown) => {
      const reason = this.options.studioWindows && studioOmissionReason(error);
      if (!reason || slot === "plugin.json") return false;
      this.refusedStudioSlots.set(listed.join("/") || path, reason);
      return true;
    };
    let found: Resolved | null;
    try {
      found = await this.resolve(path, scope, listed);
    } catch (error) {
      if (omit(error)) return null;
      if (!(error instanceof MarketplaceError) || error.code !== "CONTENT_RULE_VIOLATION") throw error;
      throw new MarketplaceError(error.code, `${slot}: required metadata was refused (${error.detail?.reason ?? "unreadable"})`, { detail: error.detail });
    }
    if (!found) return null;
    if (found.stat.kind !== "file" || listed.length === 0) {
      throw new MarketplaceError("CONTENT_RULE_VIOLATION", `${slot}: required metadata is not a readable regular file`);
    }
    if (build && !includesExtensionPayload(found.segments.slice(base.segments.length))) {
      throw new MarketplaceError("CONTENT_RULE_VIOLATION", `${slot} resolves to excluded build content`);
    }
    const data = await this.readCapturedFile(found.segments, found.stat, maxBytes, slot, undefined, scope).catch((error: unknown) => {
      if (omit(error)) return null;
      throw error;
    });
    if (data === null) return null;
    await this.verifyLinks(scope);
    return { listedPath: listed.join("/"), data, executable: found.stat.executable, target: found, scope };
  }

  private slotAt(base: Resolved, slot: string, maxBytes: number, build = false): Promise<CapturedSlot | null> {
    const path = [...base.segments, slot].join("/");
    const key = build ? `build\0${path}` : path;
    let read = this.slotReads.get(key);
    if (!read) {
      read = this.readSlot(base, slot, maxBytes, build);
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

  async readExtensionBuildManifest(path: string): Promise<Buffer | null> {
    const { base } = await this.resolvePackageRoot(path);
    return (await this.slotAt(base, "plugin.json", PACKAGE_READ_LIMIT, true))?.data ?? null;
  }

  async readPolicySlot(slot: string): Promise<Buffer | null> {
    const captured = await this.slotAt({ segments: [], stat: this.rootStat }, slot, REVOCATIONS_FILE_LIMIT);
    this.reads.set(slot, captured ? sha256Hex(captured.data) : "absent");
    return captured?.data ?? null;
  }

  async readAgentPluginPackage(path: string): Promise<AgentPluginFolderCapture> {
    return this.capturePackage(path, "agent-plugin");
  }

  /** Read a linked extension build with the same identity checks as an Agent Plugin capture. */
  async readExtensionBuildFiles(path: string): Promise<FolderFile[]> {
    const capture = await this.capturePackage(path, "plugin");
    if (!capture.manifest) throw this.changed([], "Extension manifest disappeared during capture");
    return capture.files;
  }

  private async capturePackage(path: string, kind: "agent-plugin" | "plugin"): Promise<AgentPluginFolderCapture> {
    const { base, scope: rootScope } = await this.resolvePackageRoot(path);
    const descriptor = await this.slotAt(base, MARKETPLACE_DESCRIPTOR_FILE, DESCRIPTOR_ALLOWANCE_BYTES);
    const manifestSlot = [...base.segments, "plugin.json"].join("/");
    const manifest = await (this.slotReads.get(`build\0${manifestSlot}`)
      ?? this.slotAt(base, "plugin.json", PACKAGE_READ_LIMIT, kind === "plugin"));
    const metadata = new Map<string, CapturedSlot | null>();
    const retained = [descriptor, manifest];
    if (descriptor) metadata.set(descriptor.listedPath, kind === "plugin" ? descriptor : null);
    if (manifest) metadata.set(manifest.listedPath, manifest);
    if (base.segments.length === 0) {
      for (const slot of POLICY_FILES) {
        await this.readPolicySlot(slot);
        const sidecar = await this.slotAt(base, slot, REVOCATIONS_FILE_LIMIT);
        if (sidecar) {
          metadata.set(sidecar.listedPath, kind === "plugin" ? sidecar : null);
          retained.push(sidecar);
        }
      }
    }
    const metadataFiles = retained.filter((slot): slot is CapturedSlot => slot !== null && slot !== manifest);
    const metadataBytes = metadataFiles.reduce((size, slot) => size + slot.data.length, 0);
    if (metadataBytes > this.options.limits.maxBytes || metadataFiles.length > this.options.limits.maxFiles) {
      throw new MarketplaceError("CONTENT_RULE_VIOLATION", "Package metadata exceeds the source capture limit");
    }
    const sourceLimits = kind === "plugin" ? {
      maxFiles: DEFAULT_MARKETPLACE_ARTIFACT_LIMITS.maxEntryCount,
      maxBytes: DEFAULT_MARKETPLACE_ARTIFACT_LIMITS.maxTotalUncompressedBytes,
    } : this.options.limits;
    const limits = kind === "plugin" ? sourceLimits : {
      maxFiles: Math.min(sourceLimits.maxFiles - metadataFiles.length, CONTENT_RULES[kind].maxFiles),
      maxBytes: Math.min(sourceLimits.maxBytes - metadataBytes, CONTENT_RULES[kind].maxBytes),
    };
    const evidence: AgentPluginFolderEvidence = { directories: [], omissions: [] };
    for (const [path, reason] of this.refusedStudioSlots) {
      metadata.set(path, null);
      this.recordStudioOmission(evidence, path, reason);
    }
    const directories: string[] = [];
    const scope: CaptureScope = { fence: base.segments, links: new Map(), omitUnreadableLinkTarget: kind === "agent-plugin" };
    const bytes = new Map<string, CapturedBytes>();
    const { files } = await this.walk(path, null, limits, true, {
      ...(kind === "agent-plugin" ? { agentPlugin: true as const } : { include: includesExtensionPayload }),
      base, scope, evidence, directories, metadata, bytes,
    });
    await this.verifyLinks(scope);
    if (!this.options.studioWindows) await this.verifyCapturedFiles(bytes);
    for (const slot of retained) {
      if (!slot) continue;
      await this.verifyLinks(slot.scope);
      await this.recheckChain(slot.target.segments.slice(0, -1));
      const current = await this.lstat(slot.target.segments);
      if (!this.sameCapturedFile(current, slot.target.stat)) {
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
      await writeFile(target, data, { mode: exec ? 0o755 : 0o644, flag: "wx" });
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
    const studio = this.options.studioWindows;
    const scope = packageWalk?.scope ?? (studio && this.studioLinks);
    const evidence = packageWalk?.evidence ?? (studio && this.studioEvidence);
    const index = evidence && new PackageEntryIndex();
    const listings: CapturedDirectoryListing[] = [];
    const visited = new Set<string>();
    const physicalDirectories = new Map<string, CapturedDirectoryListing>();
    let entries = 0;
    let total = 0;
    const shown = (relative: readonly string[]) => [path, ...relative].filter(Boolean).join("/");
    let baseScope: CaptureScope | undefined;
    const base = packageWalk?.base ?? (studio
      ? await this.studioLookup(path, async (found, observed) => {
        baseScope = observed;
        return found;
      })
      : await this.resolve(path));
    if (!base) return { files, notInstalled };
    if (base.stat.kind !== "directory") {
      if (studio && evidence && path === "skills") {
        this.recordStudioOmission(evidence, path, "wrong-kind", "unreadable");
        return { files, notInstalled };
      }
      throw new MarketplaceError("CONTENT_RULE_VIOLATION", `${path || "the folder root"} is not a directory`, { detail: { reason: "special-file", path: path || "." } });
    }

    const addFile = async (segments: readonly string[], stat: FolderStat, relative: readonly string[], links?: CaptureScope, metadata?: CapturedSlot) => {
      const [leading] = relative;
      const name = metadata && relative.length === 1 && leading !== undefined && folded(leading) === "plugin.json"
        ? "plugin.json" : relative.map((segment) => segment.normalize("NFC")).join("/");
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
      if (files.length + 1 > limits.maxFiles) {
        throw new MarketplaceError("CONTENT_RULE_VIOLATION", `${shown([])}: more than ${limits.maxFiles} files`, {
          detail: { reason: "limit", path: shown([]) || ".", limit: `${limits.maxFiles} files` },
        });
      }
      const remaining = Math.max(limits.maxBytes - total, 0);
      const data = metadata?.data ?? (packageWalk || studio
        ? await this.readCapturedFile(segments, stat, packageWalk?.include
          ? Math.min(remaining, DEFAULT_MARKETPLACE_ARTIFACT_LIMITS.maxEntryUncompressedBytes)
          : remaining, shown(relative), packageWalk?.bytes, links)
        : await this.readRegular(segments, stat, remaining, shown(relative), `${limits.maxBytes} bytes in ${shown([]) || "the folder"}`));
      if (data.length > remaining) {
        throw new MarketplaceError("CONTENT_RULE_VIOLATION", "Package exceeds the capture byte limit");
      }
      total += data.length;
      identities.add(id);
      files.push({ path: name, data, executable: stat.executable });
    };

    const directoryKey = (segments: readonly string[], stat: FolderStat) =>
      studio && (stat.ino === 0n || stat.dev === 0n) ? segments.join("/") : identity(stat);
    const walkDir = async (segments: readonly string[], stat: FolderStat, relative: readonly string[], ancestorLinks?: CaptureScope): Promise<void> => {
      const key = directoryKey(segments, stat);
      // Repeated directory identities through links are loops; zero identities cannot prove equality.
      if ((studio || stat.ino !== 0n) && visited.has(key)) {
        throw new MarketplaceError("CONTENT_RULE_VIOLATION", `${shown(relative)} is reached twice: a link loop`, {
          detail: { reason: "limit", path: shown(relative) || ".", limit: "each directory once (a link loop)" },
        });
      }
      const physicalPath = segments.join("/");
      const priorListing = packageWalk && !studio ? physicalDirectories.get(physicalPath) : undefined;
      if (studio) await this.recheckChain(segments);
      const names = priorListing?.names ?? [...await this.list(segments, true)].sort();
      visited.add(key);
      const listing: CapturedDirectoryListing | undefined = evidence && !priorListing ? { segments, names, entries: [] } : undefined;
      if (listing) {
        listings.push(listing);
        if (packageWalk) physicalDirectories.set(physicalPath, listing);
      }
      const observed = priorListing && new Map(priorListing.entries.map(({ name, stat }) => [name, stat]));
      for (const name of names) {
        if (!packageWalk?.include && isSkippedFolderEntry(name)) continue;
        const childSegments = [...segments, name];
        const childRelative = [...relative, name];
        const logicalPath = (studio ? shown(childRelative) : childRelative.join("/")).normalize("NFC");
        if (packageWalk?.include && !packageWalk.include(childRelative)) {
          index?.add(logicalPath, "excluded");
          continue;
        }
        let entry: FolderStat | null;
        try {
          entry = observed?.get(name) ?? await this.lstat(childSegments);
        } catch (error) {
          const reason = studio && studioOmissionReason(error);
          if (!reason || !evidence || logicalPath === "plugin.json") throw error;
          index?.add(logicalPath, "excluded");
          this.recordStudioOmission(evidence, logicalPath, reason, "unreadable");
          continue;
        }
        if (!entry) throw this.changed(childSegments, `${shown(childRelative)} disappeared during the read`);
        listing?.entries.push({ name, stat: entry });
        let at = childSegments;
        const metadataSlot = packageWalk?.metadata.get([...base.segments, ...childRelative].join("/"));
        if ((packageWalk || studio) && ++entries > limits.maxFiles * 16 + POLICY_FILES.length + 2) {
          throw new MarketplaceError("CONTENT_RULE_VIOLATION", "Too many package entries");
        }
        if (evidence && index && sanitizeZipEntryPath("package", logicalPath) !== logicalPath) {
          throw new MarketplaceError("CONTENT_RULE_VIOLATION", "Invalid package entry path");
        }
        if (packageWalk && metadataSlot === undefined && (logicalPath === MARKETPLACE_DESCRIPTOR_FILE || logicalPath === "plugin.json")) {
          throw this.changed(childSegments, "Package metadata appeared during capture");
        }
        if (metadataSlot) {
          index?.add(logicalPath, "file");
          await addFile(metadataSlot.target.segments, metadataSlot.target.stat, childRelative, undefined, metadataSlot);
          continue;
        }
        if (metadataSlot === null) {
          index?.add(logicalPath, "excluded");
          continue;
        }
        let omission: "link" | "special" | undefined;
        let denialReason: string | undefined;
        let activeLinks = ancestorLinks;
        const followed = entry.kind === "link";
        if (followed && scope) {
          const observed = studio ? { fence: scope.fence, links: new Map(ancestorLinks?.links) } : scope;
          try {
            const target = await this.resolve(childSegments.join("/"), observed);
            if (studio) activeLinks = observed;
            if (!target || target.stat.kind === "special"
              || target.stat.kind === "directory" && visited.has(directoryKey(target.segments, target.stat))) {
              omission = "link";
              denialReason = !target ? "missing-target" : target.stat.kind === "special" ? "special-target" : "cycle";
            } else {
              entry = target.stat;
              at = target.segments;
            }
          } catch (error) {
            if (studio) {
              denialReason = studioOmissionReason(error);
              if (!denialReason) throw error;
            } else {
              if (!packageWalk?.agentPlugin || !(error instanceof MarketplaceError) || error.code !== "CONTENT_RULE_VIOLATION") throw error;
              if (error.detail?.reason === "case-collision") throw error;
              denialReason = error.detail?.reason ?? "unproved-target";
            }
            omission = "link";
          } finally {
            if (studio) this.rememberStudioLinks(observed, scope);
          }
        } else if (entry.kind === "link") {
          const target = await this.resolve(childSegments.join("/"));
          if (!target) throw new MarketplaceError("CONTENT_RULE_VIOLATION", `${shown(childRelative)} links to something that does not exist`);
          entry = target.stat;
          at = target.segments;
        }
        if (followed && packageWalk?.include) {
          const target = at.slice(base.segments.length);
          if (!packageWalk.include(target)) {
            throw new MarketplaceError("CONTENT_RULE_VIOLATION", `${shown(childRelative)} resolves to excluded build content`);
          }
        }
        if (entry.kind === "special" && evidence) omission = "special";
        index?.add(logicalPath, omission ? "excluded" : entry.kind === "directory" ? "directory" : "file");
        if (omission && evidence) {
          if (!studio && !packageWalk?.agentPlugin) throw new MarketplaceError("CONTENT_RULE_VIOLATION", `${logicalPath} is not a contained regular file or directory`);
          evidence.omissions.push({ path: logicalPath, kind: omission, ...(denialReason ? { reason: denialReason } : {}) });
          if (evidence.omissions.length > limits.maxFiles) throw new MarketplaceError("CONTENT_RULE_VIOLATION", "Too many excluded package entries");
          continue;
        }
        const recordDirectory = () => {
          packageWalk?.directories.push(logicalPath);
          if (evidence && isAgentPluginComponentEntry(logicalPath)) {
            evidence.directories.push(logicalPath);
            if (evidence.directories.length > limits.maxFiles) throw new MarketplaceError("CONTENT_RULE_VIOLATION", "Too many component directories");
          }
        };
        if (entry.kind === "directory" && !studio) recordDirectory();
        if (relative.length === 0 && kind !== null && !packageInstalls(kind, name, entry.kind === "directory")) {
          if (kind === "plugin" && name !== MARKETPLACE_DESCRIPTOR_FILE) notInstalled.push(entry.kind === "directory" ? `${name}/` : name);
          continue;
        }
        try {
          if (entry.kind === "directory") {
            this.recordDir(at, entry);
            await walkDir(at, entry, childRelative, activeLinks);
            if (studio) recordDirectory();
          } else if (entry.kind === "file") {
            await addFile(at, entry, childRelative, activeLinks);
          } else {
            throw new MarketplaceError("CONTENT_RULE_VIOLATION", `${shown(childRelative)} is a device, socket or FIFO`, {
              detail: { reason: "special-file", path: shown(childRelative) },
            });
          }
        } catch (error) {
          const reason = studio && studioOmissionReason(error);
          if (!reason || !evidence) throw error;
          this.recordStudioOmission(evidence, logicalPath, reason, followed ? "link" : "unreadable");
        }
      }
      if (packageWalk || studio) visited.delete(key);
    };
    try {
      await walkDir(base.segments, base.stat, [], baseScope);
    } catch (error) {
      const reason = studio && !packageWalk && !files.length && studioOmissionReason(error);
      if (!reason || !evidence) throw error;
      this.recordStudioOmission(evidence, path, reason);
    }
    files.sort((a, b) => Buffer.compare(Buffer.from(a.path, "utf8"), Buffer.from(b.path, "utf8")));
    notInstalled.sort();
    if (evidence) await this.verifyDirectoryListings(listings);
    return { files, notInstalled };
  }
}
