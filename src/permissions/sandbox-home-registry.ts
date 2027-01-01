import { lstatSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { t } from "../i18n/index.js";
import { markSandboxHomesUnavailable } from "./sandbox-capability.js";

// The sandbox HOMEs this process created and has not yet removed (`sandbox-process-home.ts`). A grant inside the Windows runtime root is admitted only for one of these.
export const liveSandboxProcessHomes = new Set<string>();

/** No sandbox HOME can be made on this Windows host until a restart proves the container runtime root private, so no
 * process that needs one (terminal, shells, MCP servers, workers, extensions, the memory map) starts. */
export class SandboxHomeUnavailableError extends Error {
  readonly code = "sandbox-home-unavailable";
  constructor(cause: unknown) {
    super(t("sandboxPolicy.homesUnavailable"), { cause });
    this.name = "SandboxHomeUnavailableError";
  }
}

export function isSandboxHomeUnavailable(error: unknown): error is SandboxHomeUnavailableError {
  return error instanceof Error && (error as { code?: unknown }).code === "sandbox-home-unavailable";
}

type DirectoryIdentity = { readonly dev: bigint; readonly ino: bigint };
/** One issuance of a container HOME, which a launch holds through its preparation. */
export interface IssuedContainerHome { readonly home: string }
type IssuedHome = IssuedContainerHome & { readonly identity: DirectoryIdentity; readonly ancestors: readonly (readonly [string, DirectoryIdentity])[] };

// Each container HOME this process issued to a launch (a sandbox HOME or a holder's staging HOME): its identity when
// created, and that of every directory from its parent up to the runtime root.
const issuedContainerHomes = new Map<string, IssuedHome>();

// `followLinks: false` is the directory at the path itself: a link there is no identity.
function directoryIdentity(path: string, followLinks: boolean): DirectoryIdentity | undefined {
  try {
    const entry = followLinks ? statSync(path, { bigint: true }) : lstatSync(path, { bigint: true });
    return entry.isDirectory() && !entry.isSymbolicLink() ? { dev: entry.dev, ino: entry.ino } : undefined;
  } catch {
    return undefined;
  }
}

const sameIdentity = (left: DirectoryIdentity | undefined, right: DirectoryIdentity): boolean =>
  left !== undefined && left.dev === right.dev && left.ino === right.ino;

/** Record `home`, issued under `root` (the container runtime root), with the identity of each directory up to that root. */
export function recordIssuedContainerHome(home: string, root: string): void {
  const below = relative(root, home);
  const identity = directoryIdentity(home, false);
  if (below === "" || below.startsWith("..") || isAbsolute(below) || identity === undefined) {
    throw new Error(`Container HOME could not be recorded: ${home}`);
  }
  const ancestors: (readonly [string, DirectoryIdentity])[] = [];
  for (let path = dirname(home); ; path = dirname(path)) {
    const ancestor = directoryIdentity(path, false);
    if (ancestor === undefined) throw new Error(`Container HOME could not be recorded: ${home}`);
    ancestors.push([path, ancestor]);
    if (relative(root, path) === "") break;
  }
  issuedContainerHomes.set(home, { home, identity, ancestors });
}

export function forgetIssuedContainerHome(home: string): void {
  issuedContainerHomes.delete(home);
}

// The issued HOME and every directory up to the root are still the directories they were, none of them a link.
function inPlace(issued: IssuedHome, home: string): boolean {
  return sameIdentity(directoryIdentity(home, false), issued.identity)
    && issued.ancestors.every(([path, identity]) => sameIdentity(directoryIdentity(path, false), identity));
}

/** Whether `cwd` is the HOME issued as `home`, still in place as it was when issued. A path below it, another launch's
 * HOME, a HOME never issued, or one replaced or moved since (or a parent of it) is not; a link as `cwd` counts only
 * when its target is that directory. */
export function isIssuedContainerHome(cwd: string, home: string | undefined): boolean {
  if (home === undefined) return false;
  const issued = issuedContainerHomes.get(home);
  if (issued === undefined) return false;
  return inPlace(issued, home) && sameIdentity(directoryIdentity(cwd, true), issued.identity);
}

/** At a launch: an issued HOME, or a parent of it up to the runtime root, that was replaced or moved since it was
 * issued refuses the launch with the named reason. A HOME this registry never issued is not checked here. */
export function assertIssuedContainerHomeInPlace(home: string | undefined): void {
  if (home === undefined) return;
  const issued = issuedContainerHomes.get(home);
  if (issued === undefined || inPlace(issued, home)) return;
  markSandboxHomesUnavailable();
  throw new SandboxHomeUnavailableError(new Error(`Container HOME or a parent of it was replaced: ${home}`));
}

/** The issuance of `home` a launch holds from its start; undefined for a HOME this registry never issued. */
export function issuedContainerHome(home: string | undefined): IssuedContainerHome | undefined {
  return home === undefined ? undefined : issuedContainerHomes.get(home);
}

/** One observation of `issued` at a launch boundary: the HOME's resolved path while the registry still holds this same
 * issuance and the HOME and every parent up to the root are the directories issued. Undefined once it was forgotten or
 * issued again; a replacement refuses the launch with the named reason. */
export function liveIssuedContainerHome(issued: IssuedContainerHome | undefined): string | undefined {
  if (issued === undefined) return undefined;
  const held = issuedContainerHomes.get(issued.home);
  if (held !== issued) return undefined;
  let resolved: string | undefined;
  try { resolved = realpathSync.native(held.home); } catch { resolved = undefined; }
  if (resolved !== undefined && inPlace(held, held.home) && sameIdentity(directoryIdentity(resolved, false), held.identity)) return resolved;
  markSandboxHomesUnavailable();
  throw new SandboxHomeUnavailableError(new Error(`Container HOME or a parent of it was replaced: ${held.home}`));
}

/** `liveIssuedContainerHome` for a launch that took `issued` at its start: one forgotten or issued again since refuses it. */
export function heldIssuedContainerHome(issued: IssuedContainerHome | undefined): string | undefined {
  if (issued === undefined) return undefined;
  const live = liveIssuedContainerHome(issued);
  if (live === undefined) throw new Error("Container HOME is no longer the one issued to this launch");
  return live;
}

/** Leave for ONE isolated command to read ONE folder in a HOME this process issued. The object is the leave: a path, or a copy of the object, is none. */
export interface PrivateReadGrant { readonly folder: string }
const privateReads = new WeakMap<PrivateReadGrant, { readonly issued: IssuedContainerHome; readonly identity: DirectoryIdentity; claimed: boolean }>();

/** `folder` is a plain directory directly in `home`, which is issued and held. Anything else is refused. */
export function issuePrivateRead(home: string, folder: string): PrivateReadGrant {
  const issued = issuedContainerHome(home);
  const held = heldIssuedContainerHome(issued);
  const identity = directoryIdentity(folder, false);
  if (issued === undefined || held === undefined || identity === undefined
    || resolve(folder) !== folder || relative(home, dirname(folder)) !== "" || relative(home, folder) === "") {
    throw new Error("Private folder is not a folder in a container HOME this process holds");
  }
  const grant: PrivateReadGrant = Object.freeze({ folder });
  privateReads.set(grant, { issued, identity, claimed: false });
  return grant;
}

/** Spends `grant` for the launch that calls. A launch that fails afterwards has spent it too. */
export function claimPrivateRead(grant: PrivateReadGrant): void {
  const entry = privateReads.get(grant);
  if (entry === undefined || entry.claimed) throw new Error("Private folder was not issued for this command");
  entry.claimed = true;
  heldPrivateRead(grant);
}

/** The resolved folder while its HOME is still held and both are the directories issued. Everything else refuses the launch. */
export function heldPrivateRead(grant: PrivateReadGrant): { readonly home: string; readonly folder: string } {
  const entry = privateReads.get(grant);
  if (entry === undefined || !entry.claimed) throw new Error("Private folder was not issued for this command");
  if (!liveSandboxProcessHomes.has(entry.issued.home)) throw new Error("Private folder is no longer held by Ave");
  heldIssuedContainerHome(entry.issued);
  let folder: string | undefined;
  try { folder = realpathSync.native(grant.folder); } catch { folder = undefined; }
  if (folder === undefined || !sameIdentity(directoryIdentity(grant.folder, false), entry.identity)
    || !sameIdentity(directoryIdentity(folder, false), entry.identity)) {
    throw new Error("Private folder is no longer the one issued for this command");
  }
  return { home: entry.issued.home, folder };
}
