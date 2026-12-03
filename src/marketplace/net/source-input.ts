/** Lexical parsing, classification and consent precede all folder access.
 * Resolution fences every filesystem call, including canonical spellings and paths reached through links. */
import { fileURLToPath } from "node:url";
import { scrubDiagnosticSecrets } from "../../shared/dlp.js";
import { errorMessage } from "../../shared/error-message.js";
import { ConfirmationRequiredError, MarketplaceError, type MarketplaceErrorDetail } from "../errors.js";
import type { FolderFs, FolderIdentity, FolderStat } from "../sources/folder-fs.js";
import { isFolderPathInput, normalizeSourceUrl, type NormalizedSourceUrl } from "./source-url.js";
import { MARKETPLACE_INDEX_FILE } from "../catalog/types.js";
import { StudioCaptureError } from "../../shared/plugin-studio.js";

export type SourceInput =
  | { kind: "git"; url: NormalizedSourceUrl }
  | { kind: "folder"; path: string; input: string };

export type FolderNetwork = { network: false } | { network: true; server: string | null };

/** Ancestor identities detect nested sources through aliases, not just lexical paths. */
export interface FolderRoot extends FolderIdentity {
  path: string;
  ancestors: FolderIdentity[];
  selectedLink?: true;
}

export const MAX_LINKS_PER_RESOLUTION = 40;

const DRIVE_ABSOLUTE = /^[A-Za-z]:[\\/]/u;
const DRIVE_ANY = /^[A-Za-z]:/u;
const CONTROL = /[\u0000-\u001f\u007f]/u;

type UrlReason = Extract<MarketplaceErrorDetail<"SOURCE_URL_REJECTED">, { reason: string }>["reason"];

function refuse(input: string, reason: UrlReason, why: string): never {
  throw new MarketplaceError("SOURCE_URL_REJECTED", `folder path rejected (${why}): ${scrubDiagnosticSecrets(input)}`, { detail: { reason } as MarketplaceErrorDetail<"SOURCE_URL_REJECTED"> });
}

export function normalizeSourceInput(input: string, platform: NodeJS.Platform, home: string): SourceInput {
  const text = input.trim();
  if (!isFolderPathInput(text)) return { kind: "git", url: normalizeSourceUrl(input) };
  return { kind: "folder", path: normalizeFolderPath(text, platform, home), input: text };
}

export function normalizeFolderPath(text: string, platform: NodeJS.Platform, home: string): string {
  if (CONTROL.test(text)) refuse(text, "format", "control character");
  let path = text;
  if (/^file:/iu.test(path)) path = fromFileUrl(path, platform);
  else if (path.startsWith("~")) path = expandHome(path, platform, home);
  return platform === "win32" ? normalizeWindows(path, text) : normalizePosix(path, text);
}

function fromFileUrl(text: string, platform: NodeJS.Platform): string {
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return refuse(text, "format", "not a file URL");
  }
  if (url.search !== "" || url.hash !== "") refuse(text, "format", "query or fragment");
  // WHATWG parsing already turns `file://localhost/` into an empty host.
  if (platform !== "win32" && url.hostname !== "") refuse(text, "network-file-url", `a file URL naming ${url.hostname}`);
  try {
    return fileURLToPath(url, { windows: platform === "win32" });
  } catch (error) {
    // `file:///m` on Windows names no drive; an encoded separator is not a path.
    if ((error as NodeJS.ErrnoException).code === "ERR_INVALID_FILE_URL_PATH" && /absolute/iu.test((error as Error).message)) {
      return refuse(text, "relative-path", "a file URL without a drive");
    }
    return refuse(text, "format", (error as Error).message);
  }
}

function expandHome(text: string, platform: NodeJS.Platform, home: string): string {
  if (text === "~") return home;
  const separated = platform === "win32" ? /^~[\\/]/u : /^~\//u;
  if (!separated.test(text)) refuse(text, "relative-path", "~ followed by a name");
  return `${home}${platform === "win32" ? "\\" : "/"}${text.slice(2)}`;
}

/** Input traversal above root is refused; link text clamps at root as the OS does. */
function lexicalSegments(raw: readonly string[], input: string | null): string[] {
  const out: string[] = [];
  for (const segment of raw) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (out.length === 0) {
        if (input !== null) refuse(input, "outside-root", ".. above the root");
        continue;
      }
      out.pop();
      continue;
    }
    out.push(segment);
  }
  return out;
}

function normalizeWindows(raw: string, input: string): string {
  let path = raw;
  const extended = /^[\\/]{2}([?.])[\\/](.*)$/su.exec(path);
  if (extended) {
    const [, kind, rest] = extended as unknown as [string, string, string];
    if (kind === "?" && DRIVE_ABSOLUTE.test(rest)) path = rest;
    else if (kind === "?" && /^UNC[\\/]/iu.test(rest)) path = `\\\\${rest.slice(4)}`;
    else refuse(input, "device-path", "a Windows device path");
  }
  if (/^[\\/]{2}/u.test(path)) return normalizeUnc(path, input);
  if (DRIVE_ABSOLUTE.test(path)) {
    const segments = lexicalSegments(path.slice(3).split(/[\\/]+/u), input);
    return `${path[0]!.toUpperCase()}:\\${segments.join("\\")}`;
  }
  return refuse(input, "relative-path", "a relative path");
}

/** WebDAV TLS and port spellings are the only allowed @ forms in a UNC server. */
const WEBDAV_SERVER = /^[^@]+@(?:SSL(?:@\d+)?|\d+)$/iu;

function normalizeUnc(path: string, input: string): string {
  const [server, share, ...rest] = path.slice(2).split(/[\\/]+/u);
  if (!server || !share) refuse(input, "unc-without-share", "a network path without a share");
  // Reject credentials in server text before carrying it as a path.
  if (server.includes(":") || (server.includes("@") && !WEBDAV_SERVER.test(server))) {
    refuse(input, "unc-credentials", "a user name or password in a network path");
  }
  if (server === "." || share === ".") refuse(input, "device-path", "a Windows device path");
  if (server === ".." || share === "..") refuse(input, "outside-root", ".. above the share");
  const segments = lexicalSegments(rest, input);
  return `\\\\${server}\\${share}${segments.length > 0 ? `\\${segments.join("\\")}` : ""}`;
}

function normalizePosix(path: string, input: string): string {
  if (/^[\\/]{2}[?.][\\/]/u.test(path)) refuse(input, "device-path", "a Windows device path");
  if (/^[\\/]{2}/u.test(path) || path.startsWith("\\") || DRIVE_ABSOLUTE.test(path)) refuse(input, "windows-path", "a Windows path");
  if (!path.startsWith("/")) refuse(input, "relative-path", "a relative path");
  return `/${lexicalSegments(path.slice(1).split("/"), input).join("/")}`;
}

interface SplitPath {
  root: string;
  segments: string[];
}

export function splitFolderPath(path: string, platform: NodeJS.Platform): SplitPath {
  if (platform === "win32") {
    if (path.startsWith("\\\\")) {
      const [server, share, ...rest] = path.slice(2).split("\\");
      return { root: `\\\\${server}\\${share}\\`, segments: rest.filter(Boolean) };
    }
    return { root: `${path.slice(0, 2).toUpperCase()}\\`, segments: path.slice(3).split("\\").filter(Boolean) };
  }
  return { root: "/", segments: path.slice(1).split("/").filter(Boolean) };
}

export function joinFolderPath(split: SplitPath, platform: NodeJS.Platform): string {
  if (split.segments.length === 0) {
    // A share root is named without its trailing separator; a drive root and `/` keep theirs.
    return platform === "win32" && split.root.startsWith("\\\\") ? split.root.slice(0, -1) : split.root;
  }
  return `${split.root}${split.segments.join(platform === "win32" ? "\\" : "/")}`;
}

/** Unresolved subst chains count as network folders rather than guessing local. */
const MAX_SUBST_DEPTH = 8;
const LOCAL_VOLUME_DEVICE = /^\\Device\\(?:HarddiskVolume|CdRom|Floppy)\d+$/iu;

/** Query only drive mappings on Windows; unknown devices count as network.
 * Unix root counts as network because it contains automount roots. */
export async function classifyFolder(path: string, platform: NodeJS.Platform, fs: FolderFs): Promise<FolderNetwork> {
  const at = await networkLocation(path, platform, fs);
  if (at !== null) return { network: true, server: at.server };
  if (platform !== "win32" && path === "/") return { network: true, server: null };
  return { network: false };
}

interface NetworkLocation {
  key: string;
  server: string | null;
}

async function networkLocation(path: string, platform: NodeJS.Platform, fs: FolderFs): Promise<NetworkLocation | null> {
  if (platform === "win32") {
    if (path.startsWith("\\\\")) {
      const [server = "", share = ""] = path.slice(2).split("\\");
      return { key: `\\\\${server}\\${share}`.toLowerCase(), server: server === "" ? null : server };
    }
    const drive = path.slice(0, 2).toUpperCase();
    const network = await classifyDrive(drive, fs, 0, path);
    return network.network ? { key: drive, server: network.server } : null;
  }
  return automountLocation(path, platform);
}

/** Unknown mappings count as network; helper failure is an error, never a guessed classification. */
async function classifyDrive(drive: string, fs: FolderFs, depth: number, subject: string): Promise<FolderNetwork> {
  let mapping: string | null;
  try {
    mapping = await fs.queryDosDevice(drive);
  } catch (error) {
    if (error instanceof MarketplaceError) throw error;
    throw new MarketplaceError("SOURCE_LOCAL_UNREADABLE", `cannot classify ${subject}: ${errorMessage(error)}`, {
      cause: error,
      detail: { reason: "classifier-unavailable", path: subject },
    });
  }
  if (mapping === null) return { network: true, server: null };
  return classifyDosDeviceMapping(mapping, fs, depth, subject);
}

/** Only known local devices and subst chains ending at one count as local. */
export async function classifyDosDeviceMapping(mapping: string, fs: FolderFs, depth: number, subject: string): Promise<FolderNetwork> {
  if (LOCAL_VOLUME_DEVICE.test(mapping)) return { network: false };
  if (fs.proveWindowsVolume && isWindowsVolumeDevice(mapping)) return { network: false };
  const subst = windowsSubstTarget(mapping);
  if (subst) return depth >= MAX_SUBST_DEPTH ? { network: true, server: null } : classifyDrive(subst.drive, fs, depth + 1, subject);
  return { network: true, server: serverOfMapping(mapping) };
}

export function isWindowsVolumeDevice(mapping: string): boolean {
  return /^\\Device\\Volume\{[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\}$/iu.test(mapping);
}

export function windowsSubstTarget(mapping: string): { drive: string; prefix: string } | null {
  const target = /^\\\?\?\\([A-Za-z]:)(\\.*)?$/su.exec(mapping);
  return target ? { drive: target[1]!.toUpperCase(), prefix: target[2] ?? "" } : null;
}

function serverOfMapping(mapping: string): string | null {
  const unc = /^\\\?\?\\UNC\\([^\\]+)/iu.exec(mapping);
  if (unc) return unc[1]!;
  const redirector = /^\\Device\\(?:Mup|LanmanRedirector|WebDavRedirector)\\(.*)$/isu.exec(mapping);
  if (!redirector) return null;
  // `;Z:0000…` and `;LanmanRedirector` are the redirector's own prefixes, not the server.
  const server = redirector[1]!.split("\\").find((segment) => segment !== "" && !segment.startsWith(";"));
  return server ? server.replace(/@(?:SSL)?(?:@?\d+)?$/iu, "") || null : null;
}

/** Classify automount paths lexically; fold case on macOS to catch equivalent spellings. */
function automountLocation(path: string, platform: NodeJS.Platform): NetworkLocation | null {
  const fold = (name: string) => (platform === "darwin" ? folded(name) : name);
  const [first, second, third] = path.split("/").filter(Boolean);
  if (first === undefined) return null;
  if (platform === "darwin" && fold(first) === "network") {
    if (second !== undefined && fold(second) === "servers" && third !== undefined) return { key: `/network/servers/${fold(third)}`, server: third };
    return { key: "/network", server: null };
  }
  if (fold(first) !== "net") return null;
  return second === undefined ? { key: "/net", server: null } : { key: `/net/${fold(second)}`, server: second };
}

/** Reject network link text before dereferencing it, including device and automount forms. */
export async function isNetworkLinkText(text: string, platform: NodeJS.Platform, fs: FolderFs): Promise<boolean> {
  const extendedDrive = /^(?:[\\/]{2}[?.]|\\\?\?)[\\/]([A-Za-z]:)(?:[\\/]|$)/u.exec(text);
  if (extendedDrive) return platform === "win32" ? (await classifyDrive(extendedDrive[1]!.toUpperCase(), fs, 0, text)).network : true;
  if (/^[\\/]{2}/u.test(text) || /^\\\?\?\\/u.test(text)) return true;
  if (platform === "win32") return DRIVE_ANY.test(text) ? (await classifyDrive(text.slice(0, 2).toUpperCase(), fs, 0, text)).network : false;
  return text.startsWith("/") && automountLocation(text, platform) !== null;
}

/** Relative links may leave their share; links remaining on the same network location do not. */
export async function linkLeavesForNetwork(linkDir: string, target: string, platform: NodeJS.Platform, fs: FolderFs): Promise<boolean> {
  const to = await networkLocation(target, platform, fs);
  if (to === null) return false;
  const from = await networkLocation(linkDir, platform, fs);
  return from === null || from.key !== to.key;
}

/** Windows Studio capture refuses a selection on another computer before its first access. */
export async function requireLocalFolder(path: string, platform: NodeJS.Platform, fs: FolderFs, address: string): Promise<void> {
  const at = await networkLocation(path, platform, fs);
  if (at === null) return;
  throw new ConfirmationRequiredError(`${path} is on another computer; reading ${address} needs the network-folder confirmation`, [
    { warning: "network-folder", host: at.server, address },
  ]);
}

/** Classify every filesystem path before access and require network-folder consent.
 * Cache drive classification per fence; cross-network links remain forbidden even with consent. */
export function fenceFolderFs(fs: FolderFs, platform: NodeJS.Platform, consent: { consented: boolean; address: string }): FolderFs {
  if (consent.consented) return fs;
  const drives = new Map<string, Promise<string | null>>();
  const classifier: FolderFs = {
    ...fs,
    queryDosDevice: (drive) => {
      let answer = drives.get(drive);
      if (!answer) {
        answer = fs.queryDosDevice(drive);
        drives.set(drive, answer);
      }
      return answer;
    },
  };
  const check = async (path: string): Promise<void> => {
    const at = await networkLocation(path, platform, classifier);
    if (at === null) return;
    throw new ConfirmationRequiredError(`${path} is on another computer; reading ${consent.address} needs the network-folder confirmation`, [
      { warning: "network-folder", host: at.server, address: consent.address },
    ]);
  };
  const readPinnedFile = fs.readPinnedFile?.bind(fs);
  const readdirKinds = fs.readdirKinds?.bind(fs);
  return {
    ...classifier,
    lstat: async (path) => (await check(path), fs.lstat(path)),
    readlink: async (path) => (await check(path), fs.readlink(path)),
    readdir: async (path, expected) => (await check(path), fs.readdir(path, expected)),
    ...(readdirKinds && {
      async readdirKinds(path: string) {
        await check(path);
        return readdirKinds(path);
      },
    }),
    ...(readPinnedFile && {
      readPinnedFile: async (path, expected, maxBytes) => {
        await check(path);
        return readPinnedFile(path, expected, maxBytes);
      },
    }),
    open: async (path) => (await check(path), fs.open(path)),
    fstat: (handle) => fs.fstat(handle),
    read: (handle, maxBytes) => fs.read(handle, maxBytes),
    close: (handle) => fs.close(handle),
  };
}

/** Only distinct direct volume mappings prove that a different drive is unrelated. */
export async function linkUsesAnotherVolume(from: string, to: string, platform: NodeJS.Platform, fs: FolderFs): Promise<boolean> {
  if (platform !== "win32" || from === to || !DRIVE_ABSOLUTE.test(from) || !DRIVE_ABSOLUTE.test(to)) return false;
  const source = await fs.queryDosDevice(from.slice(0, 2));
  const target = await fs.queryDosDevice(to.slice(0, 2));
  return source !== null && target !== null && LOCAL_VOLUME_DEVICE.test(source) && LOCAL_VOLUME_DEVICE.test(target)
    && source.toLowerCase() !== target.toLowerCase();
}

/** Parse a link target without consuming parent segments before the filesystem walk. */
export function splitLinkTarget(linkDir: string, text: string, platform: NodeJS.Platform): (SplitPath & { relative: boolean }) | null {
  const base = splitFolderPath(linkDir, platform);
  if (platform === "win32") {
    const stripped = text.replace(/^(?:[\\/]{2}[?.]|\\\?\?)[\\/](?=[A-Za-z]:)/u, "");
    if (DRIVE_ABSOLUTE.test(stripped)) {
      return { root: `${stripped.charAt(0).toUpperCase()}:\\`, segments: linkSegments(stripped.slice(3), /[\\/]+/u), relative: false };
    }
    if (DRIVE_ANY.test(stripped)) return null;
    const relative = !/^[\\/]/u.test(stripped);
    return { root: base.root, segments: [...(relative ? base.segments : []), ...linkSegments(stripped, /[\\/]+/u)], relative };
  }
  const relative = !text.startsWith("/");
  return { root: base.root, segments: [...(relative ? base.segments : []), ...linkSegments(text, /\/+/u)], relative };
}

function linkSegments(text: string, separator: RegExp): string[] {
  const segments = text.split(separator);
  // A trailing separator requires the preceding entry to be a directory.
  if (text && segments.at(-1) === "") segments[segments.length - 1] = ".";
  return segments.filter(Boolean);
}

/** Lexical spelling for network classification when refusing a link at the containment boundary. */
export function resolveLinkText(linkDir: string, text: string, platform: NodeJS.Platform): string | null {
  const target = splitLinkTarget(linkDir, text, platform);
  return target && joinFolderPath({ root: target.root, segments: lexicalSegments(target.segments, null) }, platform);
}

type UnreadableReason = MarketplaceErrorDetail<"SOURCE_LOCAL_UNREADABLE">["reason"];

export function folderUnreadable(path: string, error: unknown): MarketplaceError {
  if (error instanceof MarketplaceError) return error;
  const code = (error as NodeJS.ErrnoException | null)?.code;
  const message = errorMessage(error);
  const detail: MarketplaceErrorDetail<"SOURCE_LOCAL_UNREADABLE"> = code === "ENOENT"
    ? { reason: "not-found", path }
    : code === "ENOTDIR"
      ? { reason: "not-a-directory", path }
      : code === "EACCES" || code === "EPERM"
        ? { reason: "permission", path, message }
        : { reason: "io", path, message };
  return new MarketplaceError("SOURCE_LOCAL_UNREADABLE", `${path}: ${message}`, { cause: error, detail });
}

export function unreadable(reason: Exclude<UnreadableReason, "permission" | "io" | "moved">, path: string, message: string): MarketplaceError;
export function unreadable(reason: "permission" | "io", path: string, message: string): MarketplaceError;
export function unreadable(reason: UnreadableReason, path: string, message: string): MarketplaceError {
  const detail = (reason === "permission" || reason === "io" ? { reason, path, message } : { reason, path }) as MarketplaceErrorDetail<"SOURCE_LOCAL_UNREADABLE">;
  return new MarketplaceError("SOURCE_LOCAL_UNREADABLE", `${path}: ${message}`, { detail });
}

/** A changed directory identity is moved; never read the replacement at the stored path. */
export function folderMoved(path: string, target: string): MarketplaceError {
  return new MarketplaceError("SOURCE_LOCAL_UNREADABLE", `${path} now leads to ${target}, not the folder that was added`, {
    detail: { reason: "moved", path, target },
  });
}

function folded(name: string): string {
  return name.normalize("NFC").toLowerCase();
}

/** This path is already screened and its parent admitted. Always use a fresh parent listing. */
export async function listedWindowsChild(fs: FolderFs, parent: string, name: string) {
  if (!fs.readdirKinds) throw new Error("Windows Studio requires typed directory entries");
  const entries = await fs.readdirKinds(parent).catch((error: unknown) => { throw folderUnreadable(parent, error); });
  const matches = [...entries.keys()].filter(entry => folded(entry) === folded(name));
  if (matches.length > 1) {
    throw new MarketplaceError("CONTENT_RULE_VIOLATION", `${name} collides with another directory entry`, {
      detail: { reason: "case-collision", path: name },
    });
  }
  const spelling = matches[0];
  const kind = spelling === undefined ? undefined : entries.get(spelling);
  return spelling === undefined || kind === undefined ? null : { name: spelling, kind };
}

/** The backing drive has already been screened, including every substituted prefix. */
export async function resolveWindowsStudioSelection(path: string, fs: FolderFs) {
  const { root, segments } = splitFolderPath(path, "win32");
  const chain: FolderStat[] = [];
  let current = root;
  let stat = await fs.lstat(current);
  for (const name of segments) {
    if (stat.kind !== "directory") throw unreadable("not-a-directory", current, "Selection has a non-directory ancestor");
    const child = await listedWindowsChild(fs, current, name);
    if (!child) throw Object.assign(new Error("Selected package path does not exist"), { code: "ENOENT" });
    if (child.kind === "link") throw new StudioCaptureError("capture-stale-object", "Selected package path contains a reparse point");
    if (child.kind === "special") throw new StudioCaptureError("capture-stale-object", "Selected package path kind could not be verified");
    chain.push(stat);
    const parent = current.endsWith("\\") ? current : `${current}\\`;
    current = `${parent}${child.name}`;
    stat = await fs.lstat(current);
    if (stat.kind !== child.kind) throw new StudioCaptureError("capture-stale-object", "Selected package path changed during admission");
    if (name !== child.name) {
      const alias = await fs.lstat(`${parent}${name}`);
      if (alias.kind !== stat.kind || !stat.dev || !stat.ino || alias.dev !== stat.dev || alias.ino !== stat.ino) {
        throw new StudioCaptureError("capture-stale-object", "Selected package alias could not be verified");
      }
    }
  }
  return { path: current, stat, chain };
}

/** Prefer exact spelling; fold only when the volume resolves that spelling, rejecting ambiguous matches. */
async function onDiskSpelling(entries: readonly string[], name: string, at: string, folder: string, platform: NodeJS.Platform, fs: FolderFs): Promise<string> {
  if (entries.includes(name)) return name;
  try {
    await fs.lstat(at);
  } catch (error) {
    // A refusal (the network fence) is the caller's.
    if (error instanceof MarketplaceError) throw error;
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") throw unreadable("not-found", folder, `${at} does not exist`);
    throw folderUnreadable(folder, error);
  }
  const wanted = folded(name);
  const matches = entries.filter((entry) => folded(entry) === wanted);
  if (matches.length === 1) return matches[0]!;
  if (matches.length > 1) throw unreadable("ambiguous-case", folder, `${at} matches ${matches.length} entries that differ only in case`);
  const long = await shortNameSpelling(entries, name, at, platform, fs);
  if (long !== null) return long;
  throw unreadable("not-found", folder, `${at} does not exist`);
}

/** Windows short names are absent from readdir; match dev and ino to recover the long spelling. */
async function shortNameSpelling(entries: readonly string[], name: string, at: string, platform: NodeJS.Platform, fs: FolderFs): Promise<string | null> {
  if (platform !== "win32" || !name.includes("~")) return null;
  let alias: FolderStat;
  try {
    alias = await fs.lstat(at);
  } catch (error) {
    // A refusal (the network fence) is the caller's; only the OS's "not there" means no alias.
    if (error instanceof MarketplaceError) throw error;
    return null;
  }
  if (alias.ino === 0n) return null;
  const parent = at.slice(0, at.length - name.length);
  for (const entry of entries) {
    let stat: FolderStat;
    try {
      stat = await fs.lstat(`${parent}${entry}`);
    } catch (error) {
      if (error instanceof MarketplaceError) throw error;
      continue;
    }
    if (stat.dev === alias.dev && stat.ino === alias.ino) return entry;
  }
  return null;
}


/** Walk with fenced lstat calls to recover spelling and identity without ungated realpath access.
 * Network link targets are rejected before access; marketplace.json selects its parent directory. */
export async function resolveFolderRoot(path: string, platform: NodeJS.Platform, unfenced: FolderFs, networkConsented: boolean, options?: { rejectRootLink: boolean; onLink?: (path: string, stat: FolderIdentity, text: string) => void }): Promise<FolderRoot> {
  const fs = fenceFolderFs(unfenced, platform, { consented: networkConsented, address: path });
  const start = splitFolderPath(path, platform);
  let current: SplitPath = { root: start.root, segments: [] };
  let queue = start.segments.map((name) => ({ name, link: null as { path: string; dir: string; text: string } | null }));
  let links = 0;
  let selectedLink = false;
  const lstatAt = async (at: string): Promise<FolderStat> => {
    try {
      return await fs.lstat(at);
    } catch (error) {
      throw folderUnreadable(path, error);
    }
  };
  let last = await lstatAt(joinFolderPath(current, platform));
  if (last.kind !== "directory") throw unreadable("not-a-directory", path, `${current.root} is not a directory`);
  let chain: FolderStat[] = [last];
  const lastDirectory = (): FolderStat => {
    const directory = chain.at(-1);
    if (!directory) throw new Error("Folder walk lost the volume root");
    return directory;
  };
  while (queue.length > 0) {
    const { name, link } = queue.shift()!;
    if (link && name === ".") continue;
    if (link && name === "..") {
      if (current.segments.length > 0) {
        current.segments.pop();
        chain.pop();
        last = lastDirectory();
      }
      continue;
    }
    const dir = joinFolderPath(current, platform);
    const typed = joinFolderPath({ root: current.root, segments: [...current.segments, name] }, platform);
    if (link && platform !== "win32" && await linkLeavesForNetwork(link.dir, typed, platform, fs)) {
      throw new MarketplaceError("CONTENT_RULE_VIOLATION", `${link.path} links to a network location (${link.text})`, {
        detail: { reason: "link-to-network", path: link.path, target: link.text },
      });
    }
    let entries: string[];
    try {
      entries = await fs.readdir(dir, last);
    } catch (error) {
      throw folderUnreadable(path, error);
    }
    const spelled = await onDiskSpelling(entries, name, typed, path, platform, fs);
    const next: SplitPath = { root: current.root, segments: [...current.segments, spelled] };
    const candidate = joinFolderPath(next, platform);
    const entry = await lstatAt(candidate);
    if (entry.kind === "link") {
      if (queue.length === 0) selectedLink = true;
      if (options?.rejectRootLink && queue.length === 0) {
        throw new MarketplaceError("CONTENT_RULE_VIOLATION", "Selected package folder is a symbolic link or reparse point");
      }
      links += 1;
      if (links > MAX_LINKS_PER_RESOLUTION) throw unreadable("io", path, `more than ${MAX_LINKS_PER_RESOLUTION} links: a link loop`);
      let text: string;
      try {
        text = await fs.readlink(candidate);
      } catch (error) {
        throw folderUnreadable(path, error);
      }
      options?.onLink?.(candidate, entry, text);
      const target = splitLinkTarget(dir, text, platform);
      if ((await isNetworkLinkText(text, platform, fs)) ||
        (target !== null && await linkLeavesForNetwork(dir, joinFolderPath(target, platform), platform, fs))) {
        throw new MarketplaceError("CONTENT_RULE_VIOLATION", `${candidate} links to a network location (${text})`, {
          detail: { reason: "link-to-network", path: candidate, target: text },
        });
      }
      if (target === null) throw unreadable("io", path, `${candidate} links to ${text}, which names no folder here`);
      if (target.root !== current.root) {
        current = { root: target.root, segments: [] };
        chain = [await lstatAt(joinFolderPath(current, platform))];
      }
      // Start from the known prefix of the link's directory. Only the remaining
      // components need to be walked again.
      const mismatch = current.segments.findIndex((segment, index) => segment !== target.segments[index]);
      const common = mismatch === -1 ? current.segments.length : mismatch;
      current.segments.length = common;
      chain.length = common + 1;
      last = lastDirectory();
      const origin = { path: candidate, dir, text };
      queue = [...target.segments.slice(common).map((name) => ({ name, link: origin })), ...queue];
      continue;
    }
    if (entry.kind === "directory") {
      current = next;
      last = entry;
      chain = [...chain, entry];
      continue;
    }
    if (entry.kind === "file" && queue.length === 0 && spelled === MARKETPLACE_INDEX_FILE) break;
    throw unreadable("not-a-directory", path, `${candidate} is not a folder`);
  }
  const identity = ({ dev, ino }: FolderIdentity): FolderIdentity => ({ dev, ino });
  return { path: joinFolderPath(current, platform), dev: last.dev, ino: last.ino, ancestors: chain.slice(0, -1).map(identity), ...(selectedLink ? { selectedLink: true } : {}) };
}
