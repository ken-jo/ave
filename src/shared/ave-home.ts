import { execFile, execFileSync, type ChildProcess } from "node:child_process";
import { randomInt } from "node:crypto";
import { runWindowsNative } from "./windows-native-host.js";
import { closeSync, constants, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readlinkSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { checkResolvedAveHome } from "./ave-home-test-guard.js";
import { windowsPowerShellEnv } from "./windows-powershell-env.js";
import { isWindowsPathKindHelperUnavailable } from "../main/windows-path-kind-launcher.js";
import { admitWindowsReparse, isOwnerOnlyDacl, isWindowsPrivateSystemRule, WINDOWS_SYSTEM_SID, pinWindowsPaths, readWindowsDacls, windowsGrantingRules, windowsObjectKey, windowsOwnerRules, type WindowsDaclFacts } from "./windows-path-facts.js";
import { TOOL_TIMEOUT_POLICY } from "./tool-timeout-policy.js";
import { win32SystemBinary, windowsSystemRoot } from "./windows-system-path.js";
export { win32SystemBinary } from "./windows-system-path.js";
import { AVE_HOME_CONFIGURATION_SOURCES_NAME, AVE_HOME_RUNTIME_DIRECTORY, AVE_HOME_TRUST_MANIFEST_NAME, isWindowsHomeRootForeignTraversal, isWindowsWorkspaceForeignWriter, WINDOWS_WORKSPACE_TRUSTED_WRITERS, isWindowsHomeRootSafe, WINDOWS_HOME_BOUNDARY_SOURCE, WINDOWS_HOME_ROOT_READ_ONLY_RIGHTS } from "./windows-home-boundary.js";
import { fileIdentityKey } from "../lib/file-identity.js";
import { openWindowsConfigurationHandles, windowsConfigurationDirectoryEntries, type WindowsConfigurationHandleEntry } from "./windows-configuration-handles.js";

export const AVE_HOME_CONFIGURATION_DIRECTORY = "config";
export const AVE_HOME_CONFIGURATION_MARKER = ".ave-config-migrated";
export const AVE_HOME_CONFIGURATION_MARKER_CONTENT = "ave-home-boundary-v1";
/** Trust-state files inside `config/`. Each commit writes them fresh; none is ever adopted from an uncommitted `config/` (R3). */
export const AVE_HOME_TRUST_MANIFEST = AVE_HOME_TRUST_MANIFEST_NAME;
export const AVE_HOME_CONFIGURATION_SOURCES = AVE_HOME_CONFIGURATION_SOURCES_NAME;

/** Why boot refused the home's stores: its folder permissions, or a `config/` that holds user files but was never committed. */
export type AveHomeRefusalReason = "permissions" | "recovery";

let refusedConfigurationHome: string | undefined;
let refusalReason: AveHomeRefusalReason = "permissions";
/** Whether a refused home's configuration is its committed `config/`, decided by its first read in this run and kept for the run.
 * Only the decision is kept: each caller gets the path in its own spelling of the home. */
let refusedConfigurationCommitted: boolean | undefined;
const verifiedConfigurationIdentities = new Map<string, string>();
const configurationHomes = new Set<string>();
const committedConfigurationHomes = new Set<string>();
interface WindowsConfigurationLocation {
  readonly entries: readonly WindowsConfigurationHandleEntry[];
  readonly committed: boolean;
}
const windowsConfigurationLocations = new Map<string, WindowsConfigurationLocation>();

export class AveHomeConfigurationUntrustedError extends Error {
  constructor(readonly path: string, readonly reason: string) {
    super(`Configuration boundary is untrusted at ${path}: ${reason}`);
    this.name = "AveHomeConfigurationUntrustedError";
  }
}

class ConfigurationMarkerContentError extends Error {}

function configurationKey(home: string): string {
  const root = resolve(home);
  return process.platform === "win32" ? root.toLowerCase() : root;
}

/** Only a refused home bypasses protected storage. A home that needs recovery is refused the same way: its uncommitted `config/`
 * is neither read nor overwritten, so its configuration reads as absent and every write to it is refused. */
export function setAveHomeConfigurationRefusedAtBoot(home: string, reason: AveHomeRefusalReason = "permissions"): void {
  if (refusedConfigurationHome !== configurationKey(home)) refusedConfigurationCommitted = undefined;
  refusedConfigurationHome = configurationKey(home);
  refusalReason = reason;
}

/** The reason boot refused `home`, or undefined when it did not. */
export function aveHomeRefusalReason(home = aveHome()): AveHomeRefusalReason | undefined {
  return isAveHomeConfigurationRefused(home) ? refusalReason : undefined;
}

export function isAveHomeConfigurationRefused(home: string): boolean {
  return refusedConfigurationHome === configurationKey(home);
}

/**
 * A write to an authority store that reads as absent because boot refused the home's folder permissions. Rewriting the store
 * from its absent view would erase the user's file, so the write is refused instead. Not a configuration-boundary failure:
 * the refused boot keeps running so the user can reach the refusal notice and its fix.
 */
export class AveHomeConfigurationRefusedWriteError extends Error {
  /** `pending`: the file changed outside Ave, or Ave cannot vouch for it, and it waits for the user's review. */
  readonly reason: AveHomeRefusalReason | "pending";
  constructor(readonly path: string, action = `change ${path}`, reason: AveHomeRefusalReason | "pending" = refusalReasonFor(path)) {
    super(`Ave did not ${action}: ${REFUSED_WRITE_CAUSE[reason]}`);
    this.name = "AveHomeConfigurationRefusedWriteError";
    this.reason = reason;
  }
}

/** A Windows authority effect could not verify the home root's owner-only DACL. */
export class WindowsAveHomeDaclRefusedError extends AveHomeConfigurationRefusedWriteError {
  constructor(path: string, action?: string) {
    super(path, action, "permissions");
    this.name = "WindowsAveHomeDaclRefusedError";
  }
}

const REFUSED_WRITE_CAUSE = {
  permissions: "Ave could not verify that only your account can change its folder, so its permission, configuration and extension files are not trusted. Fix the folder permissions first (Settings > Permissions shows the fix), then restart Ave.",
  recovery: "Ave's configuration folder is incomplete, so its configuration is not read or changed. Move the config folder aside and restart Ave to start fresh (Settings > Permissions shows the folder).",
  pending: "this file was changed outside Ave, or Ave cannot vouch for it. Review it first in Settings > Permissions.",
} as const satisfies Record<AveHomeRefusalReason | "pending", string>;

function refusalReasonFor(path: string): AveHomeRefusalReason {
  return isInRefusedAveHome(path) ? refusalReason : "permissions";
}

/**
 * Plugins, MCP servers, skills, agents and commands are trusted inputs: nothing installs or updates them while boot refuses the
 * home, because a foreign writer could alter what is staged or recorded and the next trusted boot would load it as Ave's own.
 */
export function assertAveHomeAcceptsInstalls(action = "install or update extensions"): void {
  const home = aveHome();
  assertAveHomeRootWritable(home, home, action);
  if (isAveHomeConfigurationRefused(home)) throw new AveHomeConfigurationRefusedWriteError(home, action);
}

/** A fresh root-only check at a trusted write boundary, using the identity sealed by boot. */
export function assertAveHomeRootWritable(home: string, path = home, action?: string): void {
  if (process.platform !== "win32" || bootHomePrivacy === undefined || configurationKey(home) !== configurationKey(bootHomePrivacy.home)) return;
  if (bootHomePrivacy.enforcement === "win32-dacl" && bootHomePrivacy.rootIdentity !== undefined) {
    try {
      const [root] = readWindowsDacls([resolve(home)], { access: true });
      if (root && windowsObjectKey(root) === bootHomePrivacy.rootIdentity) {
        if (isStrictWindowsHomeRoot(root)) {
          homePrivacyWriteFailure = undefined;
          return;
        }
        homePrivacyWriteFailure = describeWindowsHomeWriteFailure(home, root);
      } else {
        homePrivacyWriteFailure = { enforcement: "none", home, category: "read-back-failed", reason: "Home root identity changed" };
      }
    } catch {
      homePrivacyWriteFailure = { enforcement: "none", home, category: "read-back-failed", reason: "Home root DACL could not be read" };
    }
  }
  if (aveHomeRefusalReason(home) === "recovery") throw new AveHomeConfigurationRefusedWriteError(path, action, "recovery");
  throw new WindowsAveHomeDaclRefusedError(path, action);
}

/** The host sets this requirement before its provisional instance-lock filesystem work. */
export function requireAveHomeEffectSeal(): void {
  requireEffectSeal = true;
}

export function assertAveHomeAuthorityEffect(home: string, path: string): void {
  if (process.platform !== "win32") return;
  const refused = aveHomeRefusalReason(home);
  if (refused === "recovery") throw new AveHomeConfigurationRefusedWriteError(path, undefined, refused);
  if (refused === "permissions") throw new WindowsAveHomeDaclRefusedError(path);
  if (requireEffectSeal && (bootHomePrivacy === undefined || configurationKey(home) !== configurationKey(bootHomePrivacy.home))) {
    throw new WindowsAveHomeDaclRefusedError(path);
  }
  assertAveHomeRootWritable(home, path);
}

function describeWindowsHomeWriteFailure(home: string, root: WindowsDaclFacts): Extract<AveHomePrivacy, { enforcement: "none" }> {
  if (!admitWindowsReparse(root, "evidence")) {
    return { enforcement: "none", home, category: "reparse-point", reason: "Home root is a link or junction" };
  }
  if (root.dacl && root.dacl.owner === root.currentUserSid) {
    const rules = windowsGrantingRules(windowsOwnerRules(root.dacl));
    const extraPrincipals = collectForeignHomePrincipals(rules, root.currentUserSid);
    if (extraPrincipals.length > 0) {
      return { enforcement: "none", home, failedPath: home, category: "extra-principals", extraPrincipals,
        reason: "Remove the extra principal entries or move AVE_HOME" };
    }
    if (!root.dacl.protected) {
      return { enforcement: "none", home, category: "not-protected", reason: "Directory DACL is not protected against inheritance" };
    }
  }
  return { enforcement: "none", home, category: "invalid-owner-grant", reason: "Home root DACL shape is unverified" };
}

function isStrictWindowsHomeRoot(root: WindowsDaclFacts): boolean {
  if (!root.exists || !root.directory || admitWindowsReparse(root, "evidence") !== true) return false;
  const dacl = root.dacl;
  if (!dacl?.protected || dacl.nullDacl || dacl.owner !== root.currentUserSid) return false;
  const allows = dacl.aces.filter(ace => ace.type === 0);
  const own = allows.filter(ace => ace.sid === root.currentUserSid);
  const others = allows.filter(ace => ace.sid !== root.currentUserSid);
  const [mine] = own;
  return own.length === 1 && mine !== undefined && mine.flags === 3 && mine.mask === 0x1f01ff
    && others.length <= 1 && others.every(ace => ace.sid === WINDOWS_SYSTEM_SID && ace.flags === 3 && ace.mask === 0x1f01ff)
    && dacl.aces.every(ace => (ace.type === 0 || ace.type === 1) && ace.sid !== null && (ace.flags & ~0x1f) === 0);
}

function collectForeignHomePrincipals(rules: readonly ReturnType<typeof windowsOwnerRules>[number][], ownerSid: string): AveHomePrincipal[] {
  const principals = new Map<string, AveHomePrincipal>();
  for (const rule of rules) {
    if (rule.sid === ownerSid || isWindowsPrivateSystemRule(rule)) continue;
    const account = rule.account ?? principals.get(rule.sid)?.account;
    principals.set(rule.sid, { sid: rule.sid, ...(account ? { account } : {}),
      ...(!rule.isInherited || principals.get(rule.sid)?.explicit ? { explicit: true } : {}) });
  }
  return [...principals.values()];
}

/**
 * Whether `path` lies in the home refused at boot. The permission stores that always sit outside `config/` then read as absent,
 * whatever the home's committed state, because no protected boundary vouches for their bytes: root `permissions.json` and
 * `permissions/project-rules` keep only their deny rules, while `permissions/user-approvals.json` and
 * `permissions/shell-egress-hosts.json` hold only grants and read fully absent.
 */
export function isInRefusedAveHome(path: string): boolean {
  if (refusedConfigurationHome === undefined) return false;
  const key = configurationKey(path);
  return key === refusedConfigurationHome || key.startsWith(refusedConfigurationHome.endsWith(sep) ? refusedConfigurationHome : refusedConfigurationHome + sep);
}

/**
 * Whether a refused home's settings, policy and secrets read as absent: the home never committed `config/`, so they would
 * come from its unverified root. A committed `config/` stays the configuration, because every access re-verifies that
 * directory's own owner-only protection.
 */
export function isAveHomeConfigurationAuthorityAbsent(home: string): boolean {
  return isAveHomeConfigurationRefused(home) && aveHomeConfigurationDirectory(home) === resolve(home);
}

export function aveHomeConfigurationDirectory(home = aveHome()): string {
  const root = resolve(home);
  configurationHomes.add(root);
  const key = configurationKey(root);
  const config = join(root, AVE_HOME_CONFIGURATION_DIRECTORY);
  try {
    if (isAveHomeConfigurationRefused(root)) {
      return (refusedConfigurationCommitted ??= refusedConfigurationDirectory(root, config) === config) ? config : root;
    }
    if (process.platform === "win32") return windowsConfigurationDirectory(root, config, key);
    let directory;
    try { directory = lstatSync(config, { bigint: true }); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      if (committedConfigurationHomes.has(key)) throw new Error("Committed configuration directory is missing");
      verifiedConfigurationIdentities.delete(key);
      return root;
    }
    if (!directory.isDirectory()) throw new Error("Configuration directory is a link or is not a directory");
    const identity = fileIdentityKey(directory);
    let marker;
    try { marker = lstatSync(join(config, AVE_HOME_CONFIGURATION_MARKER), { bigint: true }); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (marker !== undefined && !marker.isFile()) throw new Error("Configuration marker is not a regular file");
    if (verifiedConfigurationIdentities.get(key) !== identity) {
      verifyAveHomeConfiguration(root);
      if (fileIdentityKey(lstatSync(config, { bigint: true })) !== identity) throw new Error("Configuration directory changed during verification");
      verifiedConfigurationIdentities.set(key, identity);
    }
    if (marker === undefined) {
      if (committedConfigurationHomes.has(key)) throw new Error("Configuration commit marker is missing");
      return root;
    }
    if (marker.size !== BigInt(Buffer.byteLength(AVE_HOME_CONFIGURATION_MARKER_CONTENT)) || readFileSync(join(config, AVE_HOME_CONFIGURATION_MARKER), "utf8") !== AVE_HOME_CONFIGURATION_MARKER_CONTENT) {
      throw new Error("Configuration marker content is invalid");
    }
    committedConfigurationHomes.add(key);
    return config;
  } catch (error) {
    verifiedConfigurationIdentities.delete(key);
    if (error instanceof Error && error.message === "host-resources-unavailable") throw error;
    if (error instanceof AveHomeConfigurationUntrustedError) throw error;
    throw new AveHomeConfigurationUntrustedError(config, (error as Error).message);
  }
}

/**
 * A refused home is never migrated, and its root is not trusted. Configuration that an earlier verified boot committed to `config/`
 * stays the configuration: every read and write there verifies `config/`'s own protected owner-only DACL, never the root's, so the
 * user's committed policy (stricter than its absence) still applies. Reading the root instead found nothing and refused the whole
 * boot before the privacy refusal could be shown (native run 4). A home that never committed stays root-only. The first read
 * decides, and the run keeps that answer: a marker that appears later in a refused home never moves its configuration.
 */
function refusedConfigurationDirectory(root: string, config: string): string {
  const markerPath = join(config, AVE_HOME_CONFIGURATION_MARKER);
  // An absent directory needs no native probe: the home stays root-only.
  try { lstatSync(config); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return root; throw error; }
  if (process.platform === "win32") {
    const [directory, marker] = pinWindowsPaths([config, markerPath]);
    if (!admitWindowsReparse(directory!, "evidence") || (directory!.exists === true && !directory!.directory)) {
      throw new Error("Configuration directory is a link or is not a directory");
    }
    if (directory!.exists !== true) return root;
    if (!admitWindowsReparse(marker!, "evidence") || (marker!.exists === true && marker!.directory)) throw new Error("Configuration marker is not a regular file");
    if (marker!.exists !== true) return root;
  } else {
    let directory;
    try { directory = lstatSync(config); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return root; throw error; }
    if (!directory.isDirectory()) throw new Error("Configuration directory is a link or is not a directory");
    let marker;
    try { marker = lstatSync(markerPath); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return root; throw error; }
    if (!marker.isFile()) throw new Error("Configuration marker is not a regular file");
  }
  if (readFileSync(markerPath, "utf8") !== AVE_HOME_CONFIGURATION_MARKER_CONTENT) throw new Error("Configuration marker content is invalid");
  return config;
}

function windowsConfigurationDirectory(root: string, config: string, key: string): string {
  const cached = windowsConfigurationLocations.get(key);
  if (cached !== undefined) {
    const { handles } = openWindowsConfigurationHandles(cached.entries);
    if (handles !== undefined) {
      try {
        const marker = handles.descriptors.at(-1)!;
        if ((!cached.committed || readFileSync(marker, "utf8") === AVE_HOME_CONFIGURATION_MARKER_CONTENT) && handles.matches()) return cached.committed ? config : root;
      } finally { handles.close(); }
    }
    windowsConfigurationLocations.delete(key);
    verifiedConfigurationIdentities.delete(key);
  }
  const paths = [config, join(config, AVE_HOME_CONFIGURATION_MARKER), root];
  const [directory, marker, rootFacts] = pinWindowsPaths(paths);
  if (!admitWindowsReparse(directory!, "evidence")) throw new Error("Configuration directory is a link or is not a directory");
  if (directory!.exists === false) {
    if (committedConfigurationHomes.has(key)) throw new Error("Committed configuration directory is missing");
    verifiedConfigurationIdentities.delete(key);
    if (rootFacts!.exists === true && rootFacts!.changeTime !== null && BigInt(rootFacts!.changeTime) !== 0n) {
      windowsConfigurationLocations.set(key, { committed: false, entries: windowsConfigurationDirectoryEntries(root, rootFacts!) });
    }
    return root;
  }
  if (!directory!.directory) throw new Error("Configuration directory is a link or is not a directory");
  if (!admitWindowsReparse(marker!, "evidence") || (marker!.exists && marker!.directory)) throw new Error("Configuration marker is not a regular file");
  const identity = `${windowsObjectKey(directory!)}|${marker!.exists ? `${windowsObjectKey(marker!)}:${marker!.changeTime}` : "missing"}`;
  const cacheable = marker!.exists === true && marker!.changeTime !== null && BigInt(marker!.changeTime) !== 0n;
  if (!cacheable || verifiedConfigurationIdentities.get(key) !== identity) {
    const committed = inspectWindowsConfiguration(root, false);
    const [afterDirectory, afterMarker] = pinWindowsPaths(paths);
    if (!admitWindowsReparse(afterDirectory!, "evidence") || !admitWindowsReparse(afterMarker!, "evidence")
      || afterDirectory!.exists !== true || windowsObjectKey(afterDirectory!) !== windowsObjectKey(directory!)
      || afterMarker!.exists !== marker!.exists || (marker!.exists && (windowsObjectKey(afterMarker!) !== windowsObjectKey(marker!)
        || afterMarker!.changeTime !== marker!.changeTime)) || committed !== marker!.exists) {
      throw new Error("Configuration directory changed during verification");
    }
    if (cacheable) verifiedConfigurationIdentities.set(key, identity);
    else verifiedConfigurationIdentities.delete(key);
  }
  if (marker!.exists === false) {
    if (committedConfigurationHomes.has(key)) throw new Error("Configuration commit marker is missing");
    if (directory!.changeTime !== null && BigInt(directory!.changeTime) !== 0n) {
      windowsConfigurationLocations.set(key, { committed: false, entries: [
        ...windowsConfigurationDirectoryEntries(root, rootFacts!),
        ...windowsConfigurationDirectoryEntries(config, directory!),
      ] });
    }
    return root;
  }
  committedConfigurationHomes.add(key);
  if (cacheable) windowsConfigurationLocations.set(key, { committed: true, entries: [
    ...windowsConfigurationDirectoryEntries(config, directory!, false),
    { path: paths[1]!, facts: marker!, changeTimeRequired: true },
  ] });
  return config;
}

export function configurationHomeForFile(path: string): string | undefined {
  const candidate = configurationKey(path);
  for (const home of new Set([aveHome(), ...configurationHomes])) {
    for (const name of ["settings.json", "policy.json", "ave-secrets.json", AVE_HOME_TRUST_MANIFEST]) {
      if (candidate === configurationKey(join(home, name)) || candidate === configurationKey(join(home, "config", name))) return home;
    }
  }
  return undefined;
}

/** One POSIX shell word for `value`: single-quoted, so `$`, backticks and spaces stay literal. */
function posixShellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

export function verifyAveHomeConfiguration(home: string, recoverInvalidMarker: boolean | "boundary" = false): boolean {
  const config = join(home, AVE_HOME_CONFIGURATION_DIRECTORY);
  try {
    if (process.platform !== "win32") try {
      const directory = lstatSync(config);
      if (!directory.isDirectory()) throw new Error("Configuration directory is a link or is not a directory");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
    if (process.platform === "win32") {
      try {
        return runWindowsNative(() => inspectWindowsConfiguration(home, recoverInvalidMarker === "boundary"));
      } catch (error) {
        if (recoverInvalidMarker !== true || !(error instanceof ConfigurationMarkerContentError)) throw error;
      }
      // Only invalid marker contents require the mutating recovery helper.
      // Missing and valid markers already have a native read-only verdict.
      // Configuration loaders and mutations pin their boundaries again before use.
      const script = `$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue';
        $request=ConvertFrom-Json $env:AVE_DACL_REQUEST;
        Add-Type -TypeDefinition @'
${WINDOWS_HOME_BOUNDARY_SOURCE}
'@;
        $identity=[System.Security.Principal.WindowsIdentity]::GetCurrent();
        $elevated=([System.Security.Principal.WindowsPrincipal]::new($identity)).IsInRole([System.Security.Principal.WindowsBuiltInRole]::Administrator);
        try {
          $committed=[HomeDirectoryDacl]::RecoverConfigurationCommit($request.path,$identity.User,$elevated);
          @{ committed=$committed } | ConvertTo-Json -Compress
        } catch {
          @{ reason=$_.Exception.InnerException.Message } | ConvertTo-Json -Compress
        }`;
      const output = runWindowsNative(() => execFileSync(win32SystemBinary("WindowsPowerShell/v1.0/powershell"), [
        "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from("$s=[Console]::In.ReadToEnd(); & ([ScriptBlock]::Create($s))", "utf16le").toString("base64"),
      ], { input: script, encoding: "utf8", windowsHide: true, env: windowsPowerShellEnv({ ...process.env,
        AVE_DACL_REQUEST: JSON.stringify({ path: home }) }) }));
      const result = JSON.parse(output) as { committed?: unknown; reason?: unknown };
      if (typeof result.reason === "string") throw new Error(result.reason);
      if (typeof result.committed !== "boolean") throw new Error("Invalid boundary verification result");
      return result.committed;
    }
    const flags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
    const root = openSync(home, flags);
    try {
      const protection = fstatSync(root);
      // Each cause stays a boot failure: nothing confines extensions on a POSIX home that continues unverified. The message names the fix.
      if (!protection.isDirectory()) throw new Error("Configuration home protection is unverified: the home is not a directory");
      if (protection.uid !== process.getuid!()) {
        throw new Error(`Configuration home protection is unverified: the folder is owned by another account. Fix it with: sudo chown "$(id -u)" ${posixShellQuote(home)}`);
      }
      if ((protection.mode & 0o022) !== 0) {
        throw new Error(`Configuration home protection is unverified: group or others can write to the folder. Fix it with: chmod go-w ${posixShellQuote(home)}`);
      }
      const configPath = join(process.platform === "linux" ? `/proc/self/fd/${root}` : home, AVE_HOME_CONFIGURATION_DIRECTORY);
      const directory = openSync(configPath, flags);
      try {
        const markerPath = join(process.platform === "linux" ? `/proc/self/fd/${directory}` : config, AVE_HOME_CONFIGURATION_MARKER);
        const protection = fstatSync(directory);
        if (!protection.isDirectory() || protection.uid !== process.getuid!() || (protection.mode & 0o077) !== 0) {
          throw new Error("Configuration directory protection is unverified");
        }
        if (recoverInvalidMarker === "boundary") return false;
        let marker: number;
        try { marker = openSync(markerPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
          throw error;
        }
        try {
          const identity = fstatSync(marker);
          if (!identity.isFile()) throw new Error("Configuration marker is not a regular file");
          if (identity.size === Buffer.byteLength(AVE_HOME_CONFIGURATION_MARKER_CONTENT) && readFileSync(marker, "utf8") === AVE_HOME_CONFIGURATION_MARKER_CONTENT) return true;
          if (!recoverInvalidMarker) throw new Error("Configuration marker content is invalid");
          const current = lstatSync(markerPath);
          if (current.ino !== identity.ino || current.dev !== identity.dev) throw new Error("Configuration marker changed before recovery");
          unlinkSync(markerPath);
          return false;
        } finally { closeSync(marker); }
      } finally { closeSync(directory); }
    } finally { closeSync(root); }
  } catch (error) {
    throw new AveHomeConfigurationUntrustedError(config, error instanceof Error ? error.message : "Verification failed");
  }
}


function inspectWindowsConfiguration(home: string, boundaryOnly: boolean): boolean {
  const config = join(home, AVE_HOME_CONFIGURATION_DIRECTORY);
  const [root, directory] = readWindowsDacls([resolve(home), resolve(config)]);
  if (!root || !admitWindowsReparse(root, "evidence") || !isWindowsHomeRootSafe(root)) {
    throw new Error("Configuration home protection is unverified");
  }
  if (directory?.exists === false) return false;
  if (!directory || !admitWindowsReparse(directory, "evidence") || !directory.directory
    || !directory.dacl?.protected || !isOwnerOnlyDacl(directoryDescriptor(config, directory), directory.currentUserSid)) {
    throw new Error("Configuration boundary protection is unverified");
  }
  if (boundaryOnly) return false;
  const marker = readWindowsDacls([resolve(config, AVE_HOME_CONFIGURATION_MARKER)], { content: true })[0]!;
  if (!admitWindowsReparse(marker!, "evidence")) throw new Error("Configuration marker is not a regular file");
  if (marker!.exists === false) return false;
  if (marker!.directory) throw new Error("Configuration marker content is invalid");
  if (typeof marker!.contentHex !== "string"
    || Buffer.from(marker!.contentHex, "hex").toString("utf8") !== AVE_HOME_CONFIGURATION_MARKER_CONTENT) {
    throw new ConfigurationMarkerContentError("Configuration marker content is invalid");
  }
  return true;
}

export { AVE_HOME_RUNTIME_DIRECTORY };

/** Children of the runtime boundary. An env root is the boundary itself or `python-envs/<id>`; each holds `venv` and the `python`
 * installs its venv was created from. A sandboxed spawn is granted these children, never the boundary itself. */
export const AVE_RUNTIME_LAYOUT = Object.freeze({ uv: "uv", pythonEnvs: "python-envs", venv: "venv", python: "python" });

export const AVE_HOME_PROTECTED_DIRECTORIES: readonly string[] = Object.freeze([
  "secrets", "subscription-runtimes", "keys", "certs", AVE_HOME_CONFIGURATION_DIRECTORY, AVE_HOME_RUNTIME_DIRECTORY,
]);

/** Only boot creates the runtime boundary. Every writer that would otherwise recreate a moved or missing one with a recursive mkdir
 * calls this first: it must be a real directory, not a link, and on Windows owner-only with a protected DACL. A restart recreates it. */
export function assertAveHomeRuntimeBoundary(home = aveHome()): void {
  const path = resolve(home, AVE_HOME_RUNTIME_DIRECTORY);
  let protectedBoundary: boolean;
  if (process.platform === "win32") {
    const [root, entry] = readWindowsDacls([resolve(home), path]) as [WindowsDaclFacts, WindowsDaclFacts];
    protectedBoundary = entry.exists === true && entry.directory === true && admitWindowsReparse(entry, "evidence") === true
      && entry.dacl?.protected === true && isOwnerOnlyDacl(directoryDescriptor(path, entry), entry.currentUserSid);
    // A boundary that fails under a refused or unverified home is not something a restart repairs: boot creates and repairs it only
    // under a protected root, so the message points to the home's permissions instead. A helper that gave no answer checked nothing
    // about the folder, so that user is told to restart.
    const failure = getAveHomePrivacyFailure();
    if (!protectedBoundary && (failure !== undefined || !admitWindowsReparse(root, "evidence") || !isWindowsHomeRootSafe(root))) {
      const detail = failure !== undefined ? `${failure.category}, ${failure.failedPath ?? failure.home}` : `home ${resolve(home)} is not protected`;
      throw new Error(`Ave runtime folder ${path} is unavailable because AVE_HOME protection is not established (${detail}). `
        + (failure !== undefined && !isAveHomePrivacyApprovable(failure.category)
          ? "Restart Ave; if it persists, reinstall Ave."
          : "Fix the folder permissions shown in Settings > Permissions, then restart Ave."));
    }
  } else {
    const entry = lstatSync(path, { throwIfNoEntry: false });
    protectedBoundary = entry !== undefined && entry.isDirectory();
  }
  if (!protectedBoundary) {
    throw new Error(`Ave runtime folder ${path} is missing, a link, or not protected; restart Ave to recreate it`);
  }
}

/** All user-data paths must use this resolver so AVE_HOME isolates every store, including secrets. */
export function aveHome(): string {
  const home = resolve(process.env.AVE_HOME ?? defaultAveHome());
  // Tests replace the guard to refuse real user data; production uses its no-op implementation.
  checkResolvedAveHome(home);
  return home;
}

/** The actual default home, ignoring AVE_HOME, for recognizing protected real-user data. */
export function defaultAveHome(): string {
  return resolve(join(homedir(), ".ave"));
}

export const AGENTS_DOC_NAME = "AGENTS.md";

/** Report actual protection: POSIX modes do not establish Windows ACL isolation. */
export type AveHomePrivacy =
  | { enforcement: "posix-mode"; home: string }
  | { enforcement: "win32-dacl"; home: string; sid: string; rootIdentity?: string; removedRootAces?: number; repairs?: string[]; diagnostics?: string[];
    /** The boot scan for entries below the home that keep another account's inherited access the root no longer passes down. */
    staleScan?: StaleHomeScan }
  | {
    enforcement: "none";
    home: string;
    failedPath?: string;
    reason: string;
    category: AveHomePrivacyFailureCategory;
    extraPrincipals?: AveHomePrincipal[];
    repairs?: string[];
    diagnostics?: string[];
  };

export type AveHomePrivacyFailureCategory =
  | "system-root-missing"
  | "directory-failed"
  | "identity-failed"
  | "icacls-failed"
  | "read-back-failed"
  // Windows: the path-facts helper is missing, could not start, or did not answer in time; a restart can recover it, an approval cannot.
  | "helper-unavailable"
  | "extra-principals"
  | "workspace-extra-principals"
  | "not-protected"
  | "invalid-owner-grant"
  | "owner-claim-failed"
  | "reparse-point"
  // POSIX: the home, or a directory above it, is owned by another account or writable by group or others.
  | "posix-root-unsafe"
  // Windows profile-child home: the sandbox read boundary cannot be projected because a top-level entry (or the home) is a link or
  // reparse point, or because the home's contents cannot be listed.
  | "boundary-link"
  | "boundary-unlisted";

/** Stable code of a confined launch refused because a profile-child Ave home's read boundary cannot be projected. */
export const AVE_HOME_BOUNDARY_UNVERIFIED_ERROR_CODE = "ave-home-boundary-unverified";

/** The refused home and privacy category of an `ave-home-boundary-unverified` error, or undefined for any other value. Duck-typed
 * on the code so a boundary error raised through another module instance still classifies. A boundary pin that failed because the
 * path-facts helper gave no answer is helper-unavailable, never an approvable boundary category. */
export function aveHomeBoundaryFailure(error: unknown): { home: string; category: "boundary-link" | "boundary-unlisted" | "helper-unavailable" } | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const { code, reason, home } = error as { code?: unknown; reason?: unknown; home?: unknown };
  if (code !== AVE_HOME_BOUNDARY_UNVERIFIED_ERROR_CODE || typeof home !== "string") return undefined;
  if (isWindowsPathKindHelperUnavailable(error)) return { home, category: "helper-unavailable" };
  return { home, category: reason === "link" ? "boundary-link" : "boundary-unlisted" };
}

export interface AveHomePrincipal {
  sid: string;
  account?: string;
  /** At least one of its entries is set on the directory itself rather than inherited; `icacls /inheritance:r` does not remove it. */
  explicit?: true;
}

export interface WindowsDirectoryDacl {
  path: string;
  currentUserSid?: string;
  elevated?: boolean;
  ownerSid?: string;
  protected?: boolean;
  repaired?: boolean;
  rootIdentity?: string;
  removedRootAces?: number;
  rootRefused?: boolean;
  /** Home entry only: the per-boot workspace inheritance check ("rewritten" to what the protected root passes down, "clean",
   * "absent", "left" for a link, protected DACL or foreign owner, "unavailable" when it could not be opened or read). */
  workspaceState?: string;
  /** Home entry only, after a root repair: "rewritten left unfinished" from re-inheriting the home's descendants. */
  inheritance?: string;
  /** Home entry only: the boundary's StaleHome scan, "count unfinished writes" and "|path" for each named entry. */
  staleInheritance?: string;
  /** Home entry only: the workspace's own entries, read after protection; absent when there is no workspace directory. */
  workspaceRules?: WindowsAccessRule[];
  /** Home entry only: the workspace is a link or junction, so its entries are not the workspace's. */
  workspaceLink?: true;
  skippedLinks?: number;
  cleanupWarnings?: string[];
  rules?: WindowsAccessRule[];
  category?: AveHomePrivacyFailureCategory;
  error?: string;
}

export interface WindowsAccessRule extends AveHomePrincipal {
  accessControlType: number;
  fileSystemRights: number;
  inheritanceFlags: number;
  propagationFlags: number;
  isInherited: boolean;
}

export interface AveHomePrivacyRuntime {
  platform: NodeJS.Platform;
  readDacls(paths: readonly string[], protect?: boolean): WindowsDirectoryDacl[];
}

type HomeProtectionTiming = (step: string, durationMs: number) => void;

function timeHomeProtection<T>(timing: HomeProtectionTiming | undefined, step: string, run: () => T): T {
  if (!timing) return run();
  const started = performance.now();
  try { return run(); }
  finally { timing(step, performance.now() - started); }
}

const DEFAULT_PRIVACY_RUNTIME: AveHomePrivacyRuntime = {
  platform: process.platform,
  readDacls: (paths, protect) => readWindowsDirectoryDacls(paths, protect, undefined, true),
};

/** ACL input stays in environment JSON; the bootstrap reads the script from stdin. */
/** Standalone inspection uses the shared native facts; protection retains same-handle checks. */
export function readWindowsDirectoryDacls(paths: readonly string[], protect = false, claimableRuntimeRoot?: string,
  bootRepair = false, timing?: HomeProtectionTiming,
  _writerForTest?: (paths: readonly string[]) => WindowsDirectoryDacl[]): WindowsDirectoryDacl[] {
  try { windowsSystemRoot(); } catch {
    return paths.map(path => ({ path, category: "system-root-missing", error: "Windows system root is missing" }));
  }
  if (protect && paths[0] && !bootRepair) {
    const root = readWindowsDacls([resolve(paths[0])])[0]!;
    if (!admitWindowsReparse(root, "evidence") || (root.exists && root.dacl?.owner !== root.currentUserSid
      && !(root.elevated && root.dacl?.owner === "S-1-5-32-544"))) {
      const category = !admitWindowsReparse(root, "evidence") ? "reparse-point" : "invalid-owner-grant";
      return paths.map(path => ({ path, category, error: "Home protection was refused before writing" }));
    }
  }
  const writes: WindowsDirectoryDacl[] = protect
    ? timeHomeProtection(timing, "protect", () => bootRepair && claimableRuntimeRoot === undefined && _writerForTest
      ? _writerForTest(paths)
      : protectWindowsDirectories(paths, claimableRuntimeRoot, bootRepair, timing))
    : paths.map(path => ({ path }));
  const protectedRows = new Map<number, WindowsDaclFacts>();
  let protectedReadError: unknown;
  if (protect) {
    const pending = paths.map((path, index) => ({ path, index, write: writes[index] })).filter(({ write }) => write && !("error" in write));
    if (pending.length) {
      try {
        const [first, ...remaining] = pending;
        const rows = bootRepair && first?.index === 0
          ? [
            ...timeHomeProtection(timing, "read-root", () => readWindowsDacls([resolve(first.path)], { access: true, onSpawnTiming: timing })),
            ...timeHomeProtection(timing, "read-boundaries", () => readWindowsDacls(remaining.map(({ path }) => resolve(path)), { onSpawnTiming: timing })),
          ]
          : readWindowsDacls(pending.map(({ path }) => resolve(path)));
        pending.forEach(({ index }, position) => {
          const row = rows[position];
          if (!row) throw new Error("Directory DACL read-back is missing");
          protectedRows.set(index, row);
        });
      } catch (error) {
        // Native batches return no partial facts; every unread descriptor must fail closed.
        protectedReadError = error;
      }
    }
  }
  return paths.map((path, index) => {
    const write = writes[index]!;
    if ("error" in write) return write;
    try {
      if (protectedReadError !== undefined) throw protectedReadError;
      const row = protect ? protectedRows.get(index) : readWindowsDacls([resolve(path)])[0];
      if (!row) throw new Error("Directory DACL read-back is missing");
      if (!row.exists || !row.directory) return { path, category: "directory-failed", error: "Path is not a directory" };
      if (bootRepair && index === 0 && (write.rootIdentity !== windowsObjectKey(row) || (!write.rootRefused && !isStrictWindowsHomeRoot(row)))) {
        return { path, category: "read-back-failed", error: "Home root protection changed during verification" };
      }
      const descriptor = { ...write, ...directoryDescriptor(path, row) };
      return protect && index === 0 && !write.rootRefused && !("error" in descriptor)
        ? { ...descriptor, ...timeHomeProtection(timing, "read-workspace", () => workspaceFacts(path, timing)) }
        : descriptor;
    } catch (error) {
      return { path, category: readFailureCategory(error), error: (error as Error).message };
    }
  });
}

function readFailureCategory(error: unknown): "helper-unavailable" | "read-back-failed" {
  return isWindowsPathKindHelperUnavailable(error) ? "helper-unavailable" : "read-back-failed";
}

/** How long a root repair's re-inheritance walk may run inside the protection request's budget; the review repairs the rest. */
const WINDOWS_HOME_INHERITANCE_BUDGET_MS = 8_000;
/** How long the per-boot read-only scan for stale inherited access may run; a scan stopped here finishes after boot. */
const WINDOWS_HOME_STALE_SCAN_BUDGET_MS = 2_000;

export interface StaleHomeInheritance {
  readonly reason: "foreign-access" | "foreign-read";
  /** How many topmost entries are stale; up to 12 are named, home-relative. */
  readonly count: number;
  readonly paths: readonly string[];
}

/** A stale-inheritance scan: what it found, and why it stopped early (its deadline, or an entry it could not read). */
export interface StaleHomeScan {
  readonly stale?: StaleHomeInheritance;
  readonly stop?: "budget" | "error";
}

/** Parse the boundary's StaleHome result; a missing result is a scan that could not run. */
export function parseStaleHomeInheritance(result: string | undefined): StaleHomeScan {
  if (result === undefined) return { stop: "error" };
  const [counts = "", ...paths] = result.trim().split("|");
  const [count = Number.NaN, stop = Number.NaN, writes = Number.NaN] = counts.split(" ").map(Number);
  if (![count, stop, writes].every((value) => Number.isInteger(value))) throw new Error("Stale inheritance scan returned an invalid result");
  return {
    ...(count > 0 ? { stale: { reason: writes === 1 ? "foreign-access" : "foreign-read", count, paths } } : {}),
    ...(stop === 1 ? { stop: "budget" as const } : stop !== 0 ? { stop: "error" as const } : {}),
  };
}

/** The boot diagnostics for a root repair's re-inheritance result ("rewritten left unfinished"). */
export function homeInheritanceDiagnostics(result: string | undefined): string[] {
  if (result === undefined) return [];
  const [rewritten = 0, left = 0, unfinished = 0] = result.split(" ").map(Number);
  const diagnostics: string[] = [];
  if (rewritten > 0) diagnostics.push(`Ave folder entries re-inherited from the protected root: ${rewritten}`);
  if (left > 0) diagnostics.push(`Ave folder entries that could not be re-inherited from the protected root: ${left}`);
  if (unfinished > 0) diagnostics.push("Re-inheriting the Ave folder from the protected root stopped at its time budget");
  return diagnostics;
}

export function windowsDirectoryProtectionRequest(paths: readonly string[], claimableRuntimeRoot?: string, repairRoot = false, measure = false) {
  const script = `$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue'; [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false);
    $request = ConvertFrom-Json $env:AVE_DACL_REQUEST;
    $identity = [System.Security.Principal.WindowsIdentity]::GetCurrent();
    $sid = $identity.User.Value;
    $elevated = ([System.Security.Principal.WindowsPrincipal]::new($identity)).IsInRole([System.Security.Principal.WindowsBuiltInRole]::Administrator);
    ${measure ? "$compiler = [System.Diagnostics.Stopwatch]::StartNew();" : ""}
    Add-Type -TypeDefinition @'
${WINDOWS_HOME_BOUNDARY_SOURCE}
'@;
    ${measure ? "$compiler.Stop(); $aclWork = [System.Diagnostics.Stopwatch]::StartNew();" : ""}
    $refused = $false;
    $homeHandle = $null;
    $workspaceState = 'skipped';
    $inheritance = $null;
    $staleInheritance = $null;
    try {
      $results = @(foreach ($path in $request.paths) {
        if ($refused) { @{ path = $path; error = 'An enclosing directory was refused' }; continue }
        $handle = $null;
        try {
          $repaired = -1;
          if ($null -eq $homeHandle) {
            if ($request.repairRoot) {
              $removed = -2;
              $homeHandle = [HomeDirectoryDacl]::OpenBootHome([System.IO.Path]::GetFullPath($path), $identity, [ref]$removed);
              $refused = $removed -eq -1;
              if ($removed -ge 0) { $repaired = 0 }
            } else {
              $homeHandle = [HomeDirectoryDacl]::OpenHome($path, $identity.User, $true);
              $handle = $homeHandle;
              $refused = -not [HomeDirectoryDacl]::RootSafe([HomeDirectoryDacl]::Read($handle), $identity.User, $elevated, $request.readOnlyRights);
            }
            $handle = $homeHandle;
            if (-not $refused) { $workspaceState = [HomeDirectoryDacl]::ReinheritWorkspace($handle, $identity.User) }
            if (-not $refused -and $repaired -ge 0) { $inheritance = [HomeDirectoryDacl]::ReinheritHome($handle, $identity.User, $request.inheritanceBudgetMs) }
            if (-not $refused) { $staleInheritance = [HomeDirectoryDacl]::StaleHome($handle, $identity.User, $request.staleScanBudgetMs, $request.staleScanStart) }
          } else {
            if (-not [HomeDirectoryDacl]::ParentMatches($homeHandle, $path, $identity.User)) { throw 'Directory is outside the pinned home' }
            $leaf = [System.IO.Path]::GetFileName($path);
            if (-not $elevated -and $path -eq $request.claimableRuntimeRoot) {
              try { [HomeDirectoryDacl]::ClaimRuntimeRoot($homeHandle, $leaf, $identity.User) }
              catch { throw ('Runtime ownership claim failed: ' + $_.Exception.GetBaseException().Message) }
            }
            $repaired = [HomeDirectoryDacl]::Repair($homeHandle, $leaf, $identity.User, $elevated, $request.paths[0]);
            $handle = [HomeDirectoryDacl]::OpenRelative($homeHandle, $leaf, $identity.User, 1, $true, $true, $true);
          }
          if ($null -eq $handle) { throw 'Directory does not exist' }
          $result = @{ path = $path };
          if ($repaired -ge 0) { $result.repaired = $true; $result.skippedLinks = $repaired }
          if ($handle -eq $homeHandle -and $request.repairRoot) {
            $result.rootIdentity = [HomeDirectoryDacl]::Identity($handle);
            if ($refused) { $result.rootRefused = $true }
            if ($removed -ge 0) { $result.removedRootAces = $removed }
          }
          if ($handle -eq $homeHandle) { $result.workspaceState = $workspaceState }
          if ($handle -eq $homeHandle -and $null -ne $inheritance) { $result.inheritance = $inheritance }
          if ($handle -eq $homeHandle -and $null -ne $staleInheritance) { $result.staleInheritance = $staleInheritance }
          if ($null -ne $homeHandle -and $handle -ne $homeHandle) { $result.cleanupWarnings = @([HomeDirectoryDacl]::CleanupWarnings.ToArray()) }
          $result
        } catch {
          $refused = $true;
          $errorText = $_.Exception.GetBaseException().Message;
          $category = 'directory-failed';
          if ($errorText -match 'link or junction') { $category = 'reparse-point' }
          elseif ($errorText -match 'Runtime ownership claim failed') { $category = 'owner-claim-failed' }
          elseif ($errorText -match 'owned by another account') { $category = 'invalid-owner-grant' }
          elseif ($errorText -match 'protection is unverified|identity changed') { $category = 'read-back-failed' }
          @{ path = $path; category = $category; error = ('Directory "' + $path + '": ' + $_.Exception.Message) }
        } finally {
          if ($null -ne $handle -and $handle -ne $homeHandle) { $handle.Dispose() }
        }
      });
      ${measure ? `$aclWork.Stop();
      ConvertTo-Json -InputObject @{ rows = @($results); compilerMs = $compiler.ElapsedMilliseconds; aclWorkMs = $aclWork.ElapsedMilliseconds } -Depth 6 -Compress`
      : "ConvertTo-Json -InputObject @($results) -Depth 5 -Compress"}
    } finally { if ($null -ne $homeHandle) { $homeHandle.Dispose() } }`;
  const bootstrap = "$s=[Console]::In.ReadToEnd(); & ([ScriptBlock]::Create($s))";
  return { file: win32SystemBinary("WindowsPowerShell/v1.0/powershell"), args: [
    "-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(bootstrap, "utf16le").toString("base64"),
  // A one-shot process cannot separate cold startup from its directory operation.
  ], options: { input: script, encoding: "utf-8" as const, windowsHide: true, timeout: TOOL_TIMEOUT_POLICY.windowsAclHostStartupMs + TOOL_TIMEOUT_POLICY.windowsAclRequestMs, env: windowsPowerShellEnv({ ...process.env,
    AVE_DACL_REQUEST: JSON.stringify({ paths, claimableRuntimeRoot, readOnlyRights: WINDOWS_HOME_ROOT_READ_ONLY_RIGHTS, repairRoot,
    inheritanceBudgetMs: WINDOWS_HOME_INHERITANCE_BUDGET_MS, staleScanBudgetMs: WINDOWS_HOME_STALE_SCAN_BUDGET_MS, staleScanStart: randomInt(0, 0x40000000) }) }) } };
}

function protectWindowsDirectories(paths: readonly string[], claimableRuntimeRoot?: string, repairRoot = false, timing?: HomeProtectionTiming): WindowsDirectoryDacl[] {
  if (!(process.env.SystemRoot ?? process.env.windir)?.trim()) {
    return paths.map((path) => ({ path, category: "system-root-missing", error: "Windows system root is missing" }));
  }
  const output = runWindowsNative(() => {
    const { file, args, options } = windowsDirectoryProtectionRequest(paths, claimableRuntimeRoot, repairRoot, timing !== undefined);
    return timeHomeProtection(timing, "spawn-powershell", () => execFileSync(file, args, options));
  });
  let results: unknown = JSON.parse(output);
  if (timing) {
    const measured = results as { rows?: unknown; compilerMs?: unknown; aclWorkMs?: unknown } | null;
    if (typeof measured?.compilerMs === "number") timing("powershell-compile", measured.compilerMs);
    if (typeof measured?.aclWorkMs === "number") timing("protect-dacl", measured.aclWorkMs);
    results = measured?.rows;
  }
  if (!Array.isArray(results) || results.length !== paths.length) {
    throw new Error("Directory DACL read-back returned an invalid result set");
  }
  return results;
}


/** The workspace (cwd, default workspace root, in-project write scope) is read, not protected: its entries are checked at boot. */
function workspaceFacts(home: string, timing?: HomeProtectionTiming): Pick<WindowsDirectoryDacl, "workspaceRules" | "workspaceLink"> {
  const row = readWindowsDacls([join(resolve(home), "workspace")], { onSpawnTiming: timing })[0]!;
  if (!row.exists) return {};
  if (!admitWindowsReparse(row, "evidence")) return { workspaceLink: true };
  if (!row.directory || !row.dacl) throw new Error("Workspace DACL read-back is invalid");
  return { workspaceRules: windowsOwnerRules(row.dacl) };
}

function directoryDescriptor(path: string, row: WindowsDaclFacts): WindowsDirectoryDacl {
  if (!admitWindowsReparse(row, "evidence")) return { path, category: "reparse-point", error: "Directory is a link or junction" };
  if (!row.dacl) return { path, error: "Directory DACL is missing" };
  return { path, currentUserSid: row.currentUserSid, elevated: row.elevated, ownerSid: row.dacl.owner,
    protected: row.dacl.protected, rules: windowsOwnerRules(row.dacl) };
}

/** Remove `segments` below `anchor` through Windows handles that never follow a link or junction (the boundary's own Delete). */
export function removeWindowsItemNoFollow(anchor: string, segments: readonly string[]): void {
  if (process.platform !== "win32") throw new Error("Windows item removal runs on Windows only");
  const script = `$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue';
    $request=ConvertFrom-Json $env:AVE_DACL_REQUEST;
    Add-Type -TypeDefinition @'
${WINDOWS_HOME_BOUNDARY_SOURCE}
'@;
    $identity=[System.Security.Principal.WindowsIdentity]::GetCurrent();
    [void][HomeDirectoryDacl]::RemoveItem($request.anchor,[string[]]$request.segments,$identity.User);`;
  runWindowsNative(() => execFileSync(win32SystemBinary("WindowsPowerShell/v1.0/powershell"), ["-NoProfile", "-NonInteractive", "-EncodedCommand",
    Buffer.from("$s=[Console]::In.ReadToEnd(); & ([ScriptBlock]::Create($s))", "utf16le").toString("base64")], {
    input: script, windowsHide: true, stdio: ["pipe", "pipe", "pipe"],
    env: windowsPowerShellEnv({ ...process.env, AVE_DACL_REQUEST: JSON.stringify({ anchor, segments }) }),
  }));
}

/**
 * The content review's permission repair for one item below a RootSafe home (the boundary's RepairAccess): explicit foreign allows
 * and allows the parent no longer passes down leave each directory on the way, the item and its tree. Links are never followed.
 */
export function repairWindowsItemAccess(anchor: string, segments: readonly string[]): { rewritten: number; left: number; unfinished: boolean } {
  return repairCounts(runWindowsAccessRepair("[HomeDirectoryDacl]::RepairAccess($request.anchor,[string[]]$request.segments,$identity.User,$elevated,$request.budgetMs)", { anchor, segments }));
}

/**
 * The content review's whole-folder repair (the boundary's RepairInheritance): every unprotected entry below a RootSafe home loses
 * the inherited allows its parent no longer passes down. Explicit entries, owners, the root and protected subtrees stay.
 */
export function repairWindowsHomeInheritance(home: string): Promise<WindowsHomeInheritanceRepair> {
  // One repair per home at a time: a second request joins the running one rather than racing it over the same entries.
  const key = resolve(home);
  const running = homeRepairsInFlight.get(key);
  if (running !== undefined) return running;
  const repair = runWindowsHomeInheritanceRepair(home).finally(() => homeRepairsInFlight.delete(key));
  homeRepairsInFlight.set(key, repair);
  return repair;
}

const homeRepairsInFlight = new Map<string, Promise<WindowsHomeInheritanceRepair>>();

async function runWindowsHomeInheritanceRepair(home: string): Promise<WindowsHomeInheritanceRepair> {
  const output = await runWindowsBoundary("[HomeDirectoryDacl]::RepairInheritance($request.anchor,$identity.User,$elevated,$request.budgetMs)",
    { anchor: home }, windowsHomeRepairBudgetMs);
  const [repaired = "", after, denied = "", failed = "", stoppedAt = ""] = output.replace(/\r?\n$/, "").split(/\r?\n/);
  const paths = (line: string) => line.split("|").filter((path) => path.length > 0);
  return { ...repairCounts(repaired), after: parseStaleHomeInheritance(after), denied: paths(denied), failed: paths(failed), ...(stoppedAt.length > 0 ? { stoppedAt } : {}) };
}

/** A whole-home repair: counts, the scan after it, and by home-relative path what it could not rewrite and where it stopped. */
export interface WindowsHomeInheritanceRepair {
  readonly rewritten: number;
  readonly left: number;
  readonly unfinished: boolean;
  readonly after: StaleHomeScan;
  /** Entries Ave may not rewrite: another account's, or ones that withhold the right to change permissions from the user. */
  readonly denied: readonly string[];
  readonly failed: readonly string[];
  readonly stoppedAt?: string;
}

/** The user starts the whole-home repair, so it is not held to the boot budget; a stop at this limit names where it stopped. */
const WINDOWS_HOME_REPAIR_BUDGET_MS = 10 * 60_000;
let windowsHomeRepairBudgetMs = WINDOWS_HOME_REPAIR_BUDGET_MS;

/** Test hook: the whole-home repair's time limit (default restored with no argument). */
export function _setWindowsHomeRepairBudgetForTest(budgetMs?: number): void {
  windowsHomeRepairBudgetMs = budgetMs ?? WINDOWS_HOME_REPAIR_BUDGET_MS;
}

/** The whole-home scan after a boot scan stopped at its time limit: read-only, off the main thread's critical path. Its limit is
 * generous, only so a wedged scan cannot hold its process forever; a stop there reads as an unchecked home. */
export async function scanWindowsHomeInheritance(home: string): Promise<StaleHomeScan> {
  return parseStaleHomeInheritance(await runWindowsBoundary("[HomeDirectoryDacl]::ScanHome($request.anchor,$identity.User)", { anchor: home },
    WINDOWS_HOME_INHERITANCE_BUDGET_MS, windowsHomeScanTimeoutMs));
}

const WINDOWS_HOME_SCAN_TIMEOUT_MS = 30 * 60_000;
let windowsHomeScanTimeoutMs = WINDOWS_HOME_SCAN_TIMEOUT_MS;

/** Test hook: the whole-home scan's process limit (default restored with no argument). */
export function _setWindowsHomeScanTimeoutForTest(timeoutMs?: number): void {
  windowsHomeScanTimeoutMs = timeoutMs ?? WINDOWS_HOME_SCAN_TIMEOUT_MS;
}

/** Startup of PowerShell and the boundary's compile, on top of a run's own budget. */
const WINDOWS_BOUNDARY_START_MARGIN_MS = 2 * 60_000;
const boundaryRuns = new Set<ChildProcess>();
let boundaryRunsStopped = false;

/** App shutdown: stop every whole-home scan or repair still running (their callers see the failure) and start no more. */
export function stopWindowsHomeBoundaryRuns(): number {
  boundaryRunsStopped = true;
  const stopped = boundaryRuns.size;
  for (const child of boundaryRuns) child.kill();
  boundaryRuns.clear();
  return stopped;
}

/** Test hook: let boundary runs start again after a stop. */
export function _resumeWindowsHomeBoundaryRunsForTest(): void {
  boundaryRunsStopped = false;
}

async function runWindowsBoundary(call: string, request: { anchor: string }, budgetMs = WINDOWS_HOME_INHERITANCE_BUDGET_MS,
  timeoutMs = Math.max(0, budgetMs) + WINDOWS_BOUNDARY_START_MARGIN_MS): Promise<string> {
  if (process.platform !== "win32") throw new Error("Windows permission repair runs on Windows only");
  if (boundaryRunsStopped) throw new Error("Ave is shutting down");
  const run = promisify(execFile);
  const pending = runWindowsNative(() => run(win32SystemBinary("WindowsPowerShell/v1.0/powershell"), boundaryArguments(), {
    encoding: "utf-8", windowsHide: true, maxBuffer: 1024 * 1024, env: boundaryEnv(request, budgetMs), timeout: timeoutMs,
  }));
  boundaryRuns.add(pending.child);
  try {
    // A run stopped or failed before it reads its script closes stdin; the run's own result carries that failure.
    pending.child.stdin?.on("error", () => undefined);
    pending.child.stdin?.end(boundaryScript(call));
    return String((await pending).stdout);
  } finally {
    boundaryRuns.delete(pending.child);
  }
}

function boundaryScript(call: string): string {
  return `$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'; [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false);
    $request=ConvertFrom-Json $env:AVE_DACL_REQUEST;
    Add-Type -TypeDefinition @'
${WINDOWS_HOME_BOUNDARY_SOURCE}
'@;
    $identity=[System.Security.Principal.WindowsIdentity]::GetCurrent();
    $elevated=([System.Security.Principal.WindowsPrincipal]::new($identity)).IsInRole([System.Security.Principal.WindowsBuiltInRole]::Administrator);
    ${call};`;
}

function boundaryArguments(): string[] {
  return ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from("$s=[Console]::In.ReadToEnd(); & ([ScriptBlock]::Create($s))", "utf16le").toString("base64")];
}

function boundaryEnv(request: { anchor: string; segments?: readonly string[] }, budgetMs = WINDOWS_HOME_INHERITANCE_BUDGET_MS): NodeJS.ProcessEnv {
  return windowsPowerShellEnv({ ...process.env, AVE_DACL_REQUEST: JSON.stringify({ ...request, budgetMs }) });
}

function runWindowsAccessRepair(call: string, request: { anchor: string; segments?: readonly string[] }): string {
  if (process.platform !== "win32") throw new Error("Windows permission repair runs on Windows only");
  const output = runWindowsNative(() => execFileSync(win32SystemBinary("WindowsPowerShell/v1.0/powershell"), boundaryArguments(), {
    input: boundaryScript(call), encoding: "utf-8", windowsHide: true, stdio: ["pipe", "pipe", "pipe"], env: boundaryEnv(request),
  }));
  return String(output);
}

function repairCounts(output: string): { rewritten: number; left: number; unfinished: boolean } {
  const [rewritten = Number.NaN, left = Number.NaN, unfinished = Number.NaN] = output.trim().split(" ").map(Number);
  if (![rewritten, left, unfinished].every((value) => Number.isInteger(value))) throw new Error("Permission repair returned an invalid result");
  return { rewritten, left, unfinished: unfinished === 1 };
}

export function acknowledgeHomeBoundaryRepair(home: string, path: string): void {
  if (process.platform !== "win32") return;
  const name = AVE_HOME_PROTECTED_DIRECTORIES.find((entry) => join(home, entry) === path);
  if (name === undefined) throw new Error("Repair notice boundary is invalid");
  const script = `$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue';
    $request=ConvertFrom-Json $env:AVE_DACL_REQUEST;
    Add-Type -TypeDefinition @'
${WINDOWS_HOME_BOUNDARY_SOURCE}
'@;
    $identity=[System.Security.Principal.WindowsIdentity]::GetCurrent();
    $elevated=([System.Security.Principal.WindowsPrincipal]::new($identity)).IsInRole([System.Security.Principal.WindowsBuiltInRole]::Administrator);
    [HomeDirectoryDacl]::AcknowledgeRepair($request.home,$request.name,$identity.User,$elevated);`;
  runWindowsNative(() => execFileSync(win32SystemBinary("WindowsPowerShell/v1.0/powershell"), ["-NoProfile", "-NonInteractive", "-EncodedCommand",
    Buffer.from("$s=[Console]::In.ReadToEnd(); & ([ScriptBlock]::Create($s))", "utf16le").toString("base64")], {
    input: script, windowsHide: true, stdio: ["pipe", "pipe", "pipe"],
    env: windowsPowerShellEnv({ ...process.env, AVE_DACL_REQUEST: JSON.stringify({ home, name }) }),
  }));
}

let bootHomePrivacy: AveHomePrivacy | undefined;
let requireEffectSeal = false;
let homePrivacyWriteFailure: Extract<AveHomePrivacy, { enforcement: "none" }> | undefined;
let reportPrivacyRefusal: ((message: string) => void) | undefined;

/** Main-process audit wiring; no renderer or extension owns this state. */
export function setAveHomePrivacyRefusalReporter(reporter: (message: string) => void): void {
  reportPrivacyRefusal = reporter;
}

/** Boot publishes this once before confinement starts; folder permission repairs require a restart. */
export function setAveHomePrivacyAtBoot(privacy: AveHomePrivacy): void {
  bootHomePrivacy = Object.freeze(structuredClone(privacy));
  homePrivacyWriteFailure = undefined;
}

/** The failed path is safe to show; command diagnostics stay in the host log. */
export function getAveHomePrivacyFailure(): Extract<AveHomePrivacy, { enforcement: "none" }> | undefined {
  return bootHomePrivacy?.enforcement === "none" ? bootHomePrivacy : undefined;
}

/** Display evidence only. A write refusal does not change the confinement verdict sealed at boot. */
export function getAveHomePrivacyDiagnostic(): ReturnType<typeof getAveHomePrivacyFailure> {
  return getAveHomePrivacyFailure() ?? homePrivacyWriteFailure;
}

/** Boot published a positive result. An unpublished result is not verified. */
export function isAveHomePrivacyVerifiedAtBoot(): boolean {
  return bootHomePrivacy !== undefined && bootHomePrivacy.enforcement !== "none";
}

/** A read-boundary category: its failure carries no path into logs or audit. */
export function isAveHomeBoundaryCategory(category: string | undefined): category is "boundary-link" | "boundary-unlisted" {
  return category === "boundary-link" || category === "boundary-unlisted";
}

/** A helper that gave no answer is no evidence about the folder, so no start is offered a consent: a restart retries the check. */
export function isAveHomePrivacyApprovable(category: AveHomePrivacyFailureCategory): boolean {
  return category !== "helper-unavailable";
}

/** Guard initialization and each confined extension effect boundary. */
export function assertAveHomePrivacyForConfinement(): void {
  if (process.platform !== "win32") return;
  if (bootHomePrivacy?.enforcement !== "win32-dacl" && bootHomePrivacy?.enforcement !== "none") {
    throw new Error("Extension confinement refused: home privacy not established (boot did not publish AVE_HOME protection)");
  }
  const failure = getAveHomePrivacyFailure();
  if (failure !== undefined) {
    const principals = failure.extraPrincipals?.map(({ sid, account }) => account ? `${sid} (${account})` : sid).join(", ");
    // A read-boundary refusal names no path: its message reaches the host log, which carries codes only for it.
    const where = isAveHomeBoundaryCategory(failure.category) ? "" : `, ${failure.failedPath ?? failure.home}`;
    const remedy = isAveHomePrivacyApprovable(failure.category)
      ? "Fix the folder permissions and restart Ave."
      : "Restart Ave; if it persists, reinstall Ave.";
    const message = `Extension isolation is off: AVE_HOME privacy could not be established (${failure.category}${where}). ${remedy}${principals ? ` Extra principals: ${principals}.` : ""}`;
    reportPrivacyRefusal?.(message);
    throw new Error(message);
  }
}

/** Test teardown only; production seals the result during boot. */
export function _resetAveHomePrivacyForTest(): void {
  refusedConfigurationHome = undefined;
  refusalReason = "permissions";
  refusedConfigurationCommitted = undefined;
  verifiedConfigurationIdentities.clear();
  configurationHomes.clear();
  committedConfigurationHomes.clear();
  windowsConfigurationLocations.clear();
  bootHomePrivacy = undefined;
  requireEffectSeal = false;
  homePrivacyWriteFailure = undefined;
  reportPrivacyRefusal = undefined;
}

/** Injected for tests; production uses the real filesystem and the native helper. */
export interface AveHomeCreateRuntime {
  platform: NodeJS.Platform;
  exists(path: string): boolean;
  create(home: string): void;
}

const DEFAULT_CREATE_RUNTIME: AveHomeCreateRuntime = {
  platform: process.platform,
  exists: (path) => { try { lstatSync(path); return true; } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; } },
  create: (home) => {
    mkdirSync(dirname(home), { recursive: true });
    if (createWindowsPrivateDirectory(home) !== "verified") throw new Error("Home is absent after creation");
  },
};

/** The native relative open reports target absence only on a verified parent handle. */
export function createWindowsPrivateDirectory(path: string, parentIdentity?: string): "verified" | "target-absent" {
  const { file, args, options } = windowsHomeCreateRequest(path, parentIdentity);
  const result = runWindowsNative(() => execFileSync(file, args, options)).trim();
  if (result === "verified" || (result === "target-absent" && parentIdentity !== undefined)) return result;
  throw new Error("Private directory creation reported an unexpected result");
}

/**
 * The pre-lock phase, run by every process start before the host-instance lock: on Windows, if AVE_HOME does not exist yet, the
 * protection helper creates it with the owner-only descriptor and reads RootSafe back. Nothing else: no subdirectory repair, no
 * runtime-root claim, no root repair and no sealed boot result. Those run only in bootstrap() under the lock, where a second
 * instance cannot race a rename. A plain mkdir here would leave an inherited DACL that the later create-or-open keeps and RootSafe
 * refuses for good. A home that exists is not touched, so later starts spawn nothing. POSIX keeps creating the home with mode 0700
 * through the caller's mkdir.
 */
export function createAveHomeIfAbsent(home = aveHome(), runtime: AveHomeCreateRuntime = DEFAULT_CREATE_RUNTIME): "created" | "exists" | "not-applicable" {
  if (runtime.platform !== "win32") return "not-applicable";
  if (runtime.exists(home)) return "exists";
  runtime.create(home);
  return "created";
}

/** Gives a private directory of the older user-only shape SYSTEM's entry and re-inherits its "homes" child (only the latter when
 * it already has both entries); any other shape is left. `elevated` is the token fact the caller's proof read, so both accept
 * the same owners. */
export function upgradeLegacyPrivateDirectory(path: string, elevated: boolean): "upgraded" | "unchanged" | "homes-invalid" {
  const script = `$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue';
    $identity = [System.Security.Principal.WindowsIdentity]::GetCurrent();
    $elevated = $env:AVE_DACL_ELEVATED -eq '1';
    Add-Type -TypeDefinition @'
${WINDOWS_HOME_BOUNDARY_SOURCE}
'@;
    [HomeDirectoryDacl]::UpgradeLegacyRoot($env:AVE_DACL_TARGET, $identity.User, $elevated)`;
  const bootstrap = "$s=[Console]::In.ReadToEnd(); & ([ScriptBlock]::Create($s))";
  const output = runWindowsNative(() => execFileSync(win32SystemBinary("WindowsPowerShell/v1.0/powershell"), [
    "-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(bootstrap, "utf16le").toString("base64"),
  ], { input: script, encoding: "utf-8", windowsHide: true, stdio: ["pipe", "pipe", "pipe"],
    timeout: TOOL_TIMEOUT_POLICY.windowsAclHostStartupMs + TOOL_TIMEOUT_POLICY.windowsAclRequestMs,
    env: windowsPowerShellEnv({ ...process.env, AVE_DACL_TARGET: path, AVE_DACL_ELEVATED: elevated ? "1" : "0" }) })).trim();
  if (output !== "upgraded" && output !== "unchanged" && output !== "homes-invalid") {
    throw new Error("Private directory upgrade reported an unexpected result");
  }
  return output;
}

/** Create-only: OpenHome with the create disposition and the owner-only descriptor, then a read-only RootSafe check. */
function windowsHomeCreateRequest(home: string, parentIdentity?: string) {
  const script = `$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue';
    $request = ConvertFrom-Json $env:AVE_DACL_REQUEST;
    $identity = [System.Security.Principal.WindowsIdentity]::GetCurrent();
    $elevated = ([System.Security.Principal.WindowsPrincipal]::new($identity)).IsInRole([System.Security.Principal.WindowsBuiltInRole]::Administrator);
    Add-Type -TypeDefinition @'
${WINDOWS_HOME_BOUNDARY_SOURCE}
'@;
    if ($null -eq $request.parentIdentity) {
      $homeHandle = [HomeDirectoryDacl]::OpenHome($request.home, $identity.User, $true);
    } else {
      $homeHandle = [HomeDirectoryDacl]::OpenHome($request.home, $identity.User, $true, $false, $request.parentIdentity);
      if ($null -eq $homeHandle) { [Console]::Write('target-absent'); return }
    }
    try {
      if (-not [HomeDirectoryDacl]::RootSafe([HomeDirectoryDacl]::Read($homeHandle), $identity.User, $elevated, $request.readOnlyRights)) { throw 'Home protection is unverified after create' }
      [Console]::Write('verified');
    } finally { $homeHandle.Dispose() }`;
  const bootstrap = "$s=[Console]::In.ReadToEnd(); & ([ScriptBlock]::Create($s))";
  return { file: win32SystemBinary("WindowsPowerShell/v1.0/powershell"), args: [
    "-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(bootstrap, "utf16le").toString("base64"),
  ], options: { input: script, encoding: "utf-8" as const, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] as ["pipe", "pipe", "pipe"],
    timeout: TOOL_TIMEOUT_POLICY.windowsAclHostStartupMs + TOOL_TIMEOUT_POLICY.windowsAclRequestMs,
    env: windowsPowerShellEnv({ ...process.env, AVE_DACL_REQUEST: JSON.stringify({ home, parentIdentity, readOnlyRights: WINDOWS_HOME_ROOT_READ_ONLY_RIGHTS }) }) } };
}

/**
 * Why a POSIX home is not private to this account, or undefined when it is: the home must be a real directory owned by this
 * account that group and others cannot write, and every directory above it must be owned by root or this account and not
 * writable by group or others, except a root-owned sticky directory such as `/tmp`. Per-child modes are not checked, so a
 * umask-002 system does not refuse every home. The macOS extended ACL (`chmod +a`) is not covered by mode bits.
 */
export function posixHomeProtectionFailure(home: string): { failedPath: string; reason: string } | undefined {
  // Production reaches the POSIX branch only on a POSIX host. A test that simulates POSIX on a Windows host has no POSIX
  // ownership to read; a real Windows home is checked by its DACL instead.
  if (process.platform === "win32") return undefined;
  const uid = process.geteuid!();
  const root = lstatSync(home);
  if (!root.isDirectory()) return { failedPath: home, reason: "The Ave folder is a link or not a directory" };
  if (root.uid !== uid) {
    return { failedPath: home, reason: `The Ave folder is owned by another account. Fix it with: sudo chown "$(id -u)" ${posixShellQuote(home)}` };
  }
  if ((root.mode & 0o022) !== 0) {
    return { failedPath: home, reason: `Group or others can write to the Ave folder. Fix it with: chmod go-w ${posixShellQuote(home)}` };
  }
  for (const ancestor of directoriesResolving(dirname(resolve(home)))) {
    const entry = lstatSync(ancestor);
    const sticky = (entry.mode & 0o1000) !== 0;
    if (entry.uid !== 0 && entry.uid !== uid) {
      return { failedPath: ancestor, reason: "A folder above the Ave folder is owned by another account" };
    }
    if ((entry.mode & 0o022) !== 0 && !(entry.uid === 0 && sticky)) {
      return { failedPath: ancestor, reason: `Group or others can write to a folder above the Ave folder. Fix it with: chmod go-w ${posixShellQuote(ancestor)}` };
    }
  }
  return undefined;
}

/**
 * Every real directory the resolution of `path` passes through, nearest first: the folders of its real path and also each folder
 * that holds a symbolic link on the way (a link can be repointed by whoever can write the folder holding it), followed link by
 * link, so a link's own parents are checked too.
 */
function directoriesResolving(path: string): string[] {
  const visited: string[] = [];
  const seen = new Set<string>();
  const visit = (directory: string) => { if (!seen.has(directory)) { seen.add(directory); visited.push(directory); } };
  const pending = path.split(sep).filter((part) => part !== "");
  let current: string = sep;
  visit(current);
  let links = 0;
  while (pending.length > 0) {
    const part = pending.shift()!;
    if (part === ".") continue;
    if (part === "..") { current = dirname(current); visit(current); continue; }
    const next = join(current, part);
    let target: string | undefined;
    // readlink answers EINVAL for anything that is not a symbolic link.
    try { target = readlinkSync(next); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EINVAL") throw error; }
    if (target !== undefined) {
      if (++links > 40) throw new Error(`Too many links while resolving ${path}`);
      if (target.startsWith(sep)) current = sep;
      pending.unshift(...target.split(sep).filter((piece) => piece !== ""));
      continue;
    }
    current = next;
    visit(current);
  }
  return visited.reverse();
}

/** Windows needs an explicit owner-only inheritable DACL; report failure so confinement refuses unprotected storage. */
export function ensureAveHomePrivate(
  home = aveHome(),
  runtime: AveHomePrivacyRuntime = DEFAULT_PRIVACY_RUNTIME,
  timing?: HomeProtectionTiming,
): AveHomePrivacy {
  if (runtime.platform !== "win32") {
    mkdirSync(home, { recursive: true, mode: 0o700 });
    // The check reads the evidence before anything changes a mode: a chmod first would erase it.
    const unsafe = posixHomeProtectionFailure(home);
    if (unsafe !== undefined) return { enforcement: "none", home, ...unsafe, category: "posix-root-unsafe" };
    if (process.platform !== "win32") {
      // A simulated POSIX runtime on a Windows host has no POSIX mode to set (as for the children below).
      const root = openSync(home, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      try { fchmodSync(root, 0o700); }
      finally { closeSync(root); }
    }
    // Every boot: an existing 0755 child would otherwise stay group/other-readable under a root the fatal check admits.
    for (const name of [AVE_HOME_CONFIGURATION_DIRECTORY, AVE_HOME_RUNTIME_DIRECTORY]) {
      const directory = join(home, name);
      if (process.platform === "win32") {
        mkdirSync(directory, { mode: 0o700, recursive: true });
      } else {
        let handle: number;
        try {
          mkdirSync(directory, { mode: 0o700, recursive: true });
          handle = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code !== "ELOOP" && code !== "ENOTDIR" && code !== "EEXIST") throw error;
          throw new Error(`Ave cannot protect ${directory}: it is a link or not a directory. Move it out of ${home} and restart Ave.`, { cause: error });
        }
        try { fchmodSync(handle, 0o700); }
        finally { closeSync(handle); }
      }
    }
    return { enforcement: "posix-mode", home };
  }
  let path = home;
  let category: AveHomePrivacyFailureCategory = "directory-failed";
  const repairs: string[] = [];
  const diagnostics: string[] = [];
  let verificationStarted: number | undefined;
  try {
    category = "read-back-failed";
    path = home;
    const paths = [home, ...AVE_HOME_PROTECTED_DIRECTORIES.map((name) => join(home, name))];
    const descriptors = runtime === DEFAULT_PRIVACY_RUNTIME && timing
      ? readWindowsDirectoryDacls(paths, true, undefined, true, timing)
      : runtime.readDacls(paths, true);
    if (timing) verificationStarted = performance.now();
    const sid = descriptors[0]?.currentUserSid;
    for (const target of paths) {
      if (!descriptors.some((entry) => entry.path === target)) {
        path = target;
        throw new Error(`Directory "${target}" DACL read-back missing`);
      }
    }
    for (const descriptor of descriptors) {
      path = descriptor.path;
      if (descriptor.error !== undefined) {
        category = descriptor.category ?? "read-back-failed";
        throw new Error(descriptor?.error ?? "Directory DACL read-back missing");
      }
      if (typeof sid !== "string" || !/^S-1-[0-9-]+$/.test(sid) || descriptor.currentUserSid !== sid) {
        category = "identity-failed";
        throw new Error("Current account SID read-back is invalid");
      }
      if (!Array.isArray(descriptor.rules) || descriptor.rules.some((rule) =>
        typeof rule.sid !== "string" || !/^S-1-[0-9-]+$/.test(rule.sid) ||
        ![0, 1].includes(rule.accessControlType) || !Number.isInteger(rule.fileSystemRights) ||
        !Number.isInteger(rule.inheritanceFlags) || !Number.isInteger(rule.propagationFlags) ||
        typeof rule.isInherited !== "boolean")) {
        throw new Error("Directory DACL rules read-back is invalid");
      }
      if (descriptor.ownerSid !== sid && !(descriptor.elevated === true && descriptor.ownerSid === "S-1-5-32-544")) {
        return { enforcement: "none", home, failedPath: path, category: "invalid-owner-grant", reason: "Directory is owned by another account" };
      }
      // Deny entries never grant access: neither an extra principal nor a `/remove` target (a sandbox deny on the root).
      const rules = windowsGrantingRules(descriptor.rules);
      const extraPrincipals = collectForeignHomePrincipals(rules, sid).filter((principal) =>
        path !== home || rules.some((rule) => rule.sid === principal.sid && !isWindowsHomeRootForeignTraversal(rule)));
      if (extraPrincipals.length > 0) {
        return { enforcement: "none", home, failedPath: path, category: "extra-principals", extraPrincipals,
          reason: "Remove the extra principal entries or move AVE_HOME" };
      }
      if (descriptor.protected !== true) {
        return { enforcement: "none", home, failedPath: path, category: "not-protected", reason: "Directory DACL is not protected against inheritance" };
      }
      const readOnlyPrincipals = path === home ? rules.filter((rule) => rule.sid !== sid && !isWindowsPrivateSystemRule(rule)) : [];
      const ownerDescriptor = path === home ? { ...descriptor, rules: descriptor.rules.filter((rule) => rule.sid === sid || isWindowsPrivateSystemRule(rule)) } : descriptor;
      if (!isOwnerOnlyDacl(ownerDescriptor, sid)) {
        return { enforcement: "none", home, failedPath: path, category: "invalid-owner-grant", reason: "Directory DACL is not owner-only FullControl with object and container inheritance" };
      }
      if (descriptor.rootRefused) return { enforcement: "none", home, failedPath: path, category: "invalid-owner-grant", reason: "Home root DACL shape is unverified" };
      if (readOnlyPrincipals.length > 0) diagnostics.push(`Directory "${path}" has foreign read-only access: ${readOnlyPrincipals.map((rule) => rule.sid).join(", ")}`);
      if (descriptor.repaired) repairs.push(path);
      if (descriptor.skippedLinks) diagnostics.push(`Directory "${path}" repair skipped ${descriptor.skippedLinks} link entries`);
      diagnostics.push(...descriptor.cleanupWarnings ?? []);
    }
    if (!sid) throw new Error("Current account SID read-back missing");
    const homeEntry = descriptors.find((entry) => entry.path === home);
    if (homeEntry?.workspaceState === "rewritten") diagnostics.push('Directory "workspace" re-inherited from the protected root');
    if (homeEntry?.workspaceState === "unavailable") diagnostics.push('Directory "workspace" could not be opened to check its inheritance');
    diagnostics.push(...homeInheritanceDiagnostics(homeEntry?.inheritance));
    const staleScan = homeEntry?.staleInheritance === undefined ? undefined : parseStaleHomeInheritance(homeEntry.staleInheritance);
    if (staleScan?.stop === "budget") diagnostics.push("Checking the Ave folder for stale inherited access reached its boot time limit; it finishes after boot");
    if (staleScan?.stop === "error") diagnostics.push("Checking the Ave folder for stale inherited access could not read every entry");
    if (homeEntry?.workspaceLink) diagnostics.push('Directory "workspace" is a link or junction; its entries were not checked');
    const workspaceRules = homeEntry?.workspaceRules ?? [];
    const workspaceWriters = workspaceRules.filter((rule) => isWindowsWorkspaceForeignWriter(rule, sid));
    if (workspaceWriters.length > 0) {
      const extraPrincipals = [...new Map(workspaceWriters.map(({ sid: writer, account }) => [writer, { sid: writer, ...(account ? { account } : {}),
        ...(workspaceWriters.some((entry) => entry.sid === writer && !entry.isInherited) ? { explicit: true as const } : {}) }])).values()];
      return { enforcement: "none", home, failedPath: join(home, "workspace"), category: "workspace-extra-principals", extraPrincipals,
        reason: "Another account can write to the workspace", ...(repairs.length ? { repairs } : {}), ...(diagnostics.length ? { diagnostics } : {}) };
    }
    const workspaceReaders = windowsGrantingRules(workspaceRules).filter((rule) => rule.sid !== sid && !WINDOWS_WORKSPACE_TRUSTED_WRITERS.has(rule.sid));
    if (workspaceReaders.length > 0) diagnostics.push(`Directory "workspace" has foreign read-only access: ${[...new Set(workspaceReaders.map((rule) => rule.sid))].join(", ")}`);
    return { enforcement: "win32-dacl", home, sid, ...(homeEntry?.rootIdentity ? { rootIdentity: homeEntry.rootIdentity } : {}),
      ...(homeEntry?.removedRootAces === undefined ? {} : { removedRootAces: homeEntry.removedRootAces }),
      ...(staleScan !== undefined ? { staleScan } : {}),
      ...(repairs.length ? { repairs } : {}), ...(diagnostics.length ? { diagnostics } : {}) };
  } catch (err) {
    return { enforcement: "none", home, failedPath: path, category: category === "read-back-failed" ? readFailureCategory(err) : category, reason: (err as Error).message,
      ...(repairs.length ? { repairs } : {}), ...(diagnostics.length ? { diagnostics } : {}) };
  } finally {
    if (verificationStarted !== undefined) timing?.("verify", performance.now() - verificationStarted);
  }
}
