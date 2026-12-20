import { createHash } from "node:crypto";
import { randomBytes } from "node:crypto";
import { constants, copyFileSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { win32 as winPath } from "node:path";
import type * as Ffi from "koffi";
import { MXC_DEV_HOLDER_PINS_FILE } from "../../scripts/lib/mxc-dev-holder-build.mjs";
import { getHostResources } from "../main/host-resources.js";
import { bindAveHomeFilesSync } from "../shared/ave-home-authority.js";
import { assertAveHomeRuntimeBoundary, AVE_HOME_RUNTIME_DIRECTORY, AVE_RUNTIME_LAYOUT, aveHome } from "../shared/ave-home.js";
import { createLogger } from "../lib/logger.js";
import { admitWindowsReparse, readWindowsDacls, type WindowsDaclFacts } from "../shared/windows-path-facts.js";
import { MxcCapabilityUnavailableError } from "./mxc-extension-errors.js";
import { setMxcDevHolderHost } from "./mxc-holder-host.js";
import { FILE_WRITE_RIGHTS, FOLDER_WRITE_RIGHTS, untrustedAclWriter } from "./mxc-install-acl.js";

declare const __AVE_WINDOWS_JOB_SHA256__: string | null;

const log = createLogger("mxc-dev-holder");
// The release payload check refuses any script carrying this (`assertNoMxcDevHolderPayload`); kept literal in each module.
export const MXC_DEV_HOLDER_MARKER = "ave-mxc-dev-holder:v1";

const MXC_DEV_HOLDER_DIRECTORY = "mxc-dev-holder";
const WINDOWS_SYSTEM_SID = "S-1-5-18";
const WINDOWS_ADMINISTRATORS_SID = "S-1-5-32-544";
// What lets a principal move or relabel a folder above the checkout: delete, delete-child, WRITE_DAC, WRITE_OWNER and the
// generic forms. Creating a sibling under a parent does not reach the checkout.
const ANCESTOR_REPLACE_RIGHTS = 0x500d0040;
const SHA256 = /^[a-f0-9]{64}$/u;

export class MxcDevHolderRefusedError extends MxcCapabilityUnavailableError {
  constructor(reason: string, options?: ErrorOptions) {
    super(`Development extension host refused: ${reason}`, options);
    this.name = "MxcDevHolderRefusedError";
  }
}

export interface MxcDevHolderPins {
  readonly arch: string;
  readonly job: string;
  readonly electron: Readonly<Record<string, string>>;
  readonly sdk: Readonly<Record<string, string>>;
  /** Packages the staged code loads by name, beside the SDK, in the checkout's nesting. */
  readonly modules: Readonly<Record<string, string>>;
  /** The supervisor and plugin child code, under one app folder. */
  readonly app: Readonly<Record<string, string>>;
}

/** A file held with read sharing only, so nobody can write, rename or delete it while held. Its digest is read through
 * this handle. */
interface MxcDevHeldFile { readonly digest: string; release(): void }

export interface MxcDevHolderFiles {
  /** Undefined when nothing exists at `path`. A link, a directory or anything not an ordinary file refuses. */
  holdFile(path: string): MxcDevHeldFile | undefined;
  /** `shareWrite` lets others add, rename or remove entries inside the folder; the folder itself still cannot be renamed or
   * deleted while held. */
  holdDirectory(path: string, shareWrite?: boolean): { release(): void };
}

/** Writes beneath the Ave home's runtime folder. */
export interface MxcDevHolderWrites {
  mkdir(path: string): void;
  copy(source: string, target: string): void;
  write(path: string, content: string): void;
  unlink(path: string): void;
  remove(path: string): void;
  readonly rename: (from: string, to: string) => void;
}

export interface MxcDevHolderDependencies {
  readonly files: MxcDevHolderFiles;
  readonly writes: MxcDevHolderWrites;
  readonly readDacls: (paths: readonly string[]) => readonly (WindowsDaclFacts | undefined)[];
  readonly checkout: string;
  readonly home: string;
  readonly arch: string;
  readonly jobSha256: string | null;
  readonly assertRuntimeBoundary: (home: string) => void;
}

/** The checkout's folders holding the staged packages (`modules` pins) take the same writer check as the SDK folders. */
export function assertMxcDevPackageAcl(checkout: string, modules: Readonly<Record<string, string>>,
  readDacls: MxcDevHolderDependencies["readDacls"]): void {
  const packages = new Set(Object.keys(modules).map(relative => {
    const parts = relative.split("/");
    return parts.slice(0, parts[0]?.startsWith("@") ? 2 : 1).join("/");
  }));
  const scopes = new Set([...packages].filter(name => name.startsWith("@")).map(name => name.split("/")[0] as string));
  assertTrustedWriters([...scopes, ...packages].sort()
    .map(name => ({ path: winPath.join(checkout, "node_modules", ...name.split("/")), rights: FOLDER_WRITE_RIGHTS })), readDacls);
}

/** The checkout the development build runs from must not be writable by anyone but this user, SYSTEM and Administrators:
 * it supplies the pins and every staged byte. Its folders above may not be movable or relabelled by anyone else. */
export function assertMxcDevCheckoutAcl(checkout: string, arch: string,
  readDacls: MxcDevHolderDependencies["readDacls"]): void {
  const checked = [
    ...[
      [], ["src"], ["scripts"], ["dist"], ["dist", "src"], ["dist", "src", "main"], ["dist", "src", "main", "chunks"], ["resources"],
      ["resources", "windows-job"], ["resources", "windows-job", arch], ["node_modules"], ["node_modules", "electron"],
      ["node_modules", "electron", "dist"], ["node_modules", "@microsoft"], ["node_modules", "@microsoft", "mxc-sdk"],
      ["node_modules", "@koromix"], ["node_modules", "koffi"],
    ].map(segments => ({ path: winPath.join(checkout, ...segments), rights: FOLDER_WRITE_RIGHTS })),
    ...[["package.json"], ["dist", "src", "main", MXC_DEV_HOLDER_PINS_FILE]]
      .map(segments => ({ path: winPath.join(checkout, ...segments), rights: FILE_WRITE_RIGHTS })),
  ];
  for (let parent = winPath.dirname(checkout); winPath.dirname(parent) !== parent; parent = winPath.dirname(parent)) {
    checked.push({ path: parent, rights: ANCESTOR_REPLACE_RIGHTS });
  }
  assertTrustedWriters(checked, readDacls);
}

function assertTrustedWriters(checked: readonly { readonly path: string; readonly rights: number }[],
  readDacls: MxcDevHolderDependencies["readDacls"]): void {
  const facts = readDacls(checked.map(entry => entry.path));
  for (const [index, { path, rights }] of checked.entries()) {
    const fact = facts[index];
    if (fact?.exists !== true || admitWindowsReparse(fact, "evidence") !== true || !fact.dacl || fact.dacl.nullDacl) {
      throw new MxcDevHolderRefusedError(`${path} is missing, a link, or its permissions are unreadable`);
    }
    const trusted = new Set([fact.currentUserSid, WINDOWS_SYSTEM_SID, WINDOWS_ADMINISTRATORS_SID].filter(Boolean) as string[]);
    if (!trusted.has(fact.dacl.owner)) throw new MxcDevHolderRefusedError(`${path} is owned by ${fact.dacl.owner}`);
    // A checked folder's inheritable entries reach the files and folders inside it, so they count as written here.
    const aces = rights === FOLDER_WRITE_RIGHTS
      ? fact.dacl.aces.map(ace => (ace.flags & 0x03) !== 0 ? { ...ace, flags: ace.flags & ~0x08 } : ace) : fact.dacl.aces;
    const writer = untrustedAclWriter({ aces }, rights, trusted);
    if (writer !== undefined) throw new MxcDevHolderRefusedError(`${path} is writable by ${writer}`);
  }
}

function assertRelative(relative: string): void {
  const parts = relative.split("/");
  if (!relative || parts.some(part => !part || part === "." || part === ".." || /[<>:"\\|?*]/u.test(part) || /[. ]$/u.test(part))) {
    throw new MxcDevHolderRefusedError("development holder pins name an invalid path");
  }
}

function digestMap(value: unknown): Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new MxcDevHolderRefusedError("development holder pins are invalid");
  for (const [relative, digest] of Object.entries(value)) {
    assertRelative(relative);
    if (typeof digest !== "string" || !SHA256.test(digest)) throw new MxcDevHolderRefusedError("development holder pins are invalid");
  }
  return value as Record<string, string>;
}

export function parseMxcDevHolderPins(text: string, arch: string, jobSha256: string | null): MxcDevHolderPins {
  let parsed: Record<string, unknown>;
  try { parsed = JSON.parse(text) as Record<string, unknown>; } catch (cause) {
    throw new MxcDevHolderRefusedError("development holder pins are invalid", { cause });
  }
  if (parsed.version !== 2 || parsed.arch !== arch || !jobSha256 || parsed.job !== jobSha256) {
    throw new MxcDevHolderRefusedError("development holder pins do not match this build; restart the development launcher");
  }
  const electron = digestMap(parsed.electron), sdk = digestMap(parsed.sdk), modules = digestMap(parsed.modules), app = digestMap(parsed.app);
  if (!electron["electron.exe"] || !app[SUPERVISOR_ENTRY] || CHILD_ENTRIES.some(entry => !app[entry])
    || Object.keys(electron).some(name => name.includes("/"))) {
    throw new MxcDevHolderRefusedError("development holder pins are incomplete");
  }
  if (Object.keys(modules).some(relative => Object.hasOwn(sdk, relative))) throw new MxcDevHolderRefusedError("development holder pins are invalid");
  return { arch, job: jobSha256, electron, sdk, modules, app };
}

const digestOf = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");

interface StagedFile { readonly target: string; readonly sha256: string; readonly source?: string; readonly content?: string }

const SUPERVISOR_ENTRY = "mxc-extension-supervisor.js";
// Ave's own container children: the plugin child runtime, the memory map inference child and the browser code sandbox.
const CHILD_ENTRIES = ["plugin-child-main.js", "memory-map-child.js", "browser-code-sandbox-child.js"] as const;
// Gives the staged supervisor and child code a module scope of its own (`app.asar.unpacked\app-<digest>`), beside the staged packages.
const APP_PACKAGE = `${JSON.stringify({ type: "module", private: true })}\n`;
const HOST_DIGEST = /^[a-f0-9]{32}$/u;

/** Remove earlier staged copies under the development holder folder: only `<digest>` folders Ave staged, never the current
 * one. A copy another process still holds cannot be moved aside, so it is left. */
function pruneStagedCopies(parent: string, current: string, writes: MxcDevHolderWrites): void {
  let names: string[];
  try { names = readdirSync(parent); } catch { return; }
  for (const name of names) {
    const path = winPath.join(parent, name);
    if (name.startsWith(".prune-")) {
      try { writes.remove(path); } catch { /* still in use */ }
    } else if (HOST_DIGEST.test(name) && name !== current) {
      const aside = winPath.join(parent, `.prune-${name}-${randomBytes(4).toString("hex")}`);
      try { writes.rename(path, aside); } catch { continue; }
      try { writes.remove(aside); } catch { /* removed on a later stage */ }
    }
  }
}

/** Stage the pinned holder payload under the private runtime folder and hold every staged file and folder. A copy already
 * there is reused only when each held file still has its pin and nothing else is in it; anything else is replaced or
 * removed, and a fresh copy that does not match its pin refuses. Returns the holds, which the caller keeps for the life of
 * the process. */
export function stageMxcDevHolder(pins: MxcDevHolderPins, deps: MxcDevHolderDependencies) {
  const { checkout, home, arch, files, writes } = deps;
  const hostDigest = digestOf(JSON.stringify({ arch, job: pins.job, electron: pins.electron, sdk: pins.sdk, modules: pins.modules })).slice(0, 32);
  const appDigest = digestOf(JSON.stringify(pins.app)).slice(0, 16);
  const runtime = winPath.join(home, AVE_HOME_RUNTIME_DIRECTORY);
  const parent = winPath.join(runtime, MXC_DEV_HOLDER_DIRECTORY);
  const root = winPath.join(parent, hostDigest);
  const resources = winPath.join(root, "resources");
  const unpacked = winPath.join(resources, "app.asar.unpacked");
  const app = winPath.join(unpacked, `app-${appDigest}`);
  const executables = Object.entries(pins.electron).filter(([name]) => /\.(?:exe|dll)$/iu.test(name));
  const runtimePins = `${JSON.stringify({ version: 1, arch, files: Object.fromEntries(executables) }, null, 2)}\n`;
  const staged: StagedFile[] = [
    ...Object.entries(pins.electron).map(([name, sha256]) => ({
      source: winPath.join(checkout, "node_modules", "electron", "dist", name), target: winPath.join(root, name), sha256 })),
    ...[...Object.entries(pins.sdk), ...Object.entries(pins.modules)].map(([relative, sha256]) => ({
      source: winPath.join(checkout, "node_modules", ...relative.split("/")),
      target: winPath.join(unpacked, "node_modules", ...relative.split("/")), sha256 })),
    { source: winPath.join(checkout, "resources", "windows-job", arch, "ave-job.exe"),
      target: winPath.join(resources, "windows-job", arch, "ave-job.exe"), sha256: pins.job },
    { content: runtimePins, target: winPath.join(resources, "mxc", arch, "supervisor-runtime-pins.json"), sha256: digestOf(runtimePins) },
    { content: APP_PACKAGE, target: winPath.join(app, "package.json"), sha256: digestOf(APP_PACKAGE) },
    ...Object.entries(pins.app).map(([relative, sha256]) => ({
      source: winPath.join(checkout, "dist", "src", "main", ...relative.split("/")),
      target: winPath.join(app, "dist", "src", "main", ...relative.split("/")), sha256 })),
  ];
  const holds: { release(): void }[] = [];
  const heldDirectories = new Set<string>();
  // The runtime folder is shared with other runtimes that install by renaming into it, so it is held without denying that;
  // it still cannot be moved or deleted. Everything from the development holder folder down is Ave's own and held fully.
  const holdDirectory = (directory: string) => {
    for (let current = directory, chain: string[] = []; ; current = winPath.dirname(current)) {
      chain.unshift(current);
      if (current.toLowerCase() === runtime.toLowerCase()) {
        for (const entry of chain) {
          if (heldDirectories.has(entry.toLowerCase())) continue;
          if (entry !== runtime && lstatSync(entry, { throwIfNoEntry: false }) === undefined) writes.mkdir(entry);
          holds.push(files.holdDirectory(entry, entry === runtime));
          heldDirectories.add(entry.toLowerCase());
        }
        return;
      }
    }
  };
  let reused = 0, copied = 0;
  try {
    deps.assertRuntimeBoundary(home);
    // A packaged build fills this folder with its uv copy; a plugin's runtime read grant names it, and a container grant
    // target must exist. The development build runs uv from the checkout, so the folder stays empty.
    const uv = winPath.join(runtime, AVE_RUNTIME_LAYOUT.uv);
    if (lstatSync(uv, { throwIfNoEntry: false }) === undefined) writes.mkdir(uv);
    pruneStagedCopies(parent, hostDigest, writes);
    for (const file of staged) {
      holdDirectory(winPath.dirname(file.target));
      let held = files.holdFile(file.target);
      if (held !== undefined && held.digest !== file.sha256) {
        held.release();
        held = undefined;
        writes.unlink(file.target);
      }
      if (held === undefined) {
        if (file.source !== undefined) writes.copy(file.source, file.target);
        else writes.write(file.target, file.content ?? "");
        held = files.holdFile(file.target);
        if (held === undefined || held.digest !== file.sha256) {
          held?.release();
          throw new MxcDevHolderRefusedError(`staged ${winPath.relative(root, file.target)} does not match its pin; rebuild and restart`);
        }
        copied++;
      } else reused++;
      holds.push(held);
    }
    removeUnpinned(root, new Set(staged.map(file => file.target.toLowerCase())), heldDirectories, unpacked, writes);
  } catch (error) {
    for (const hold of holds.splice(0).reverse()) hold.release();
    throw error;
  }
  return {
    root, reused, copied, holds,
    host: { executable: winPath.join(root, "electron.exe"), resources, home,
      supervisorEntry: winPath.join(app, "dist", "src", "main", SUPERVISOR_ENTRY),
      entries: Object.fromEntries(CHILD_ENTRIES.map(entry => [entry, winPath.join(app, "dist", "src", "main", entry)])) },
  };
}

/** Nothing but the pinned files and their folders may stay in the staged copy: a library beside the image would load before
 * any check runs. An earlier supervisor folder another process still uses is left; nothing loads from it by search. */
function removeUnpinned(directory: string, pinned: ReadonlySet<string>, folders: ReadonlySet<string>, unpacked: string,
  writes: MxcDevHolderWrites): void {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = winPath.join(directory, entry.name);
    const key = path.toLowerCase();
    if (entry.isDirectory() && folders.has(key)) removeUnpinned(path, pinned, folders, unpacked, writes);
    else if (!(entry.isFile() && pinned.has(key))) {
      const staleApp = entry.isDirectory() && directory === unpacked && entry.name.startsWith("app-");
      try { writes.remove(path); } catch (cause) {
        if (!staleApp) throw new MxcDevHolderRefusedError(`${path} is not part of the staged copy and could not be removed`, { cause });
      }
    }
  }
}

function aveHomeWrites(root: string): MxcDevHolderWrites {
  const authority = bindAveHomeFilesSync(root);
  return {
    mkdir: path => authority.mkdir(path, { mode: 0o700 }),
    copy: (source, target) => { authority.mkdir(winPath.dirname(target), { recursive: true, mode: 0o700 }); copyFileSync(source, target, constants.COPYFILE_EXCL); },
    write: (path, content) => authority.write(path, content, { flag: "wx", mode: 0o600 }),
    unlink: path => authority.unlink(path),
    remove: path => authority.remove(path, { recursive: true, force: true }),
    rename: (from, to) => authority.rename(from, to),
  };
}

export function createMxcDevHolderFiles(): MxcDevHolderFiles {
  const ffi = createRequire(import.meta.url)("koffi") as typeof Ffi;
  const kernel = ffi.load("kernel32.dll");
  const open = kernel.func("intptr_t __stdcall CreateFileW(str16, uint32_t, uint32_t, void *, uint32_t, uint32_t, void *)");
  const attributes = kernel.func("int __stdcall GetFileInformationByHandleEx(intptr_t, int, void *, uint32_t)");
  const read = kernel.func("int __stdcall ReadFile(intptr_t, void *, uint32_t, void *, void *)");
  const close = kernel.func("int __stdcall CloseHandle(intptr_t)");
  const retain = (path: string, directory: boolean, shareWrite = false) => {
    // Read sharing (and, when asked, write sharing): no rename or delete while held. Never follow a link.
    const handle = open(path, directory ? 0x20081 : 0x80000000, shareWrite ? 3 : 1, null, 3, directory ? 0x02200000 : 0x00200000, null);
    if (!handle || handle === -1 || handle === -1n) throw new MxcDevHolderRefusedError(`${path} could not be held`);
    const info = Buffer.alloc(8);
    if (!attributes(handle, 9, info, info.length) || (info.readUInt32LE() & 0x400) !== 0
      || ((info.readUInt32LE() & 0x10) !== 0) !== directory) {
      close(handle);
      throw new MxcDevHolderRefusedError(`${path} is a link or not the expected kind`);
    }
    let open_ = true;
    return { handle, release: () => { if (open_) { open_ = false; close(handle); } } };
  };
  return {
    holdFile(path) {
      if (lstatSync(path, { throwIfNoEntry: false }) === undefined) return undefined;
      const held = retain(path, false);
      try {
        const hash = createHash("sha256");
        const bytes = Buffer.alloc(1024 * 1024), count = Buffer.alloc(4);
        for (;;) {
          if (!read(held.handle, bytes, bytes.length, count, null)) throw new MxcDevHolderRefusedError(`${path} could not be read`);
          const length = count.readUInt32LE();
          if (length === 0) break;
          hash.update(bytes.subarray(0, length));
        }
        return { digest: hash.digest("hex"), release: held.release };
      } catch (error) {
        held.release();
        throw error;
      }
    },
    holdDirectory: (path, shareWrite) => ({ release: retain(path, true, shareWrite).release }),
  };
}

let retained: { release(): void }[] | undefined;

/** The development route, loaded only by a development build that carries it. A packaged run is refused whatever the
 * build says. The checkout must pass its permission check, then the pinned payload is staged and held for the life of
 * this process and the holder runs from that copy. */
export function prepareMxcDevHolder(isPackaged: boolean, deps?: Partial<MxcDevHolderDependencies>): void {
  if (isPackaged) throw new MxcDevHolderRefusedError("a packaged build never uses the development holder");
  if (retained !== undefined) return;
  const checkout = deps?.checkout ?? winPath.dirname(getHostResources().resourcePath);
  const arch = deps?.arch ?? process.arch;
  const jobSha256 = deps?.jobSha256 !== undefined ? deps.jobSha256
    : typeof __AVE_WINDOWS_JOB_SHA256__ === "undefined" ? null : __AVE_WINDOWS_JOB_SHA256__;
  const readDacls = deps?.readDacls ?? ((paths: readonly string[]) => readWindowsDacls([...paths]));
  assertMxcDevCheckoutAcl(checkout, arch, readDacls);
  let text: string;
  try { text = readFileSync(winPath.join(checkout, "dist", "src", "main", MXC_DEV_HOLDER_PINS_FILE), "utf8"); } catch (cause) {
    throw new MxcDevHolderRefusedError("development holder pins are missing; start Ave with the development launcher", { cause });
  }
  const pins = parseMxcDevHolderPins(text, arch, jobSha256);
  assertMxcDevPackageAcl(checkout, pins.modules, readDacls);
  const home = deps?.home ?? aveHome();
  const staged = stageMxcDevHolder(pins, {
    files: deps?.files ?? createMxcDevHolderFiles(), readDacls, checkout, arch, jobSha256, home,
    writes: deps?.writes ?? aveHomeWrites(winPath.join(home, AVE_HOME_RUNTIME_DIRECTORY, MXC_DEV_HOLDER_DIRECTORY)), assertRuntimeBoundary: deps?.assertRuntimeBoundary ?? assertAveHomeRuntimeBoundary,
  });
  retained = staged.holds;
  setMxcDevHolderHost(staged.host);
  log.info({ marker: MXC_DEV_HOLDER_MARKER, root: staged.root, reused: staged.reused, copied: staged.copied },
    "MXC development holder staged");
}

export function _resetMxcDevHolderForTest(): void {
  for (const hold of retained?.splice(0) ?? []) hold.release();
  retained = undefined;
}
