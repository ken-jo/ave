import { createHash, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { closeSync, constants, fchmodSync, fstatSync, fsyncSync, lstatSync, openSync, readdirSync, readFileSync, readSync, unlinkSync, writeFileSync, type Stats } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { z } from "zod";
import { isWindowsPathKindHelperUnavailable, windowsPathKindHelperUnavailable, withWindowsPathKindHelper, withWindowsPathKindHelperAsync } from "../main/windows-paths/path-kind-launcher.js";
import { windowsQueryCore } from "../main/windows-paths/query-core.js";
import { replaceStagedFile } from "../lib/atomic-file.js";
import { parseConfigurationObject, parsePolicyDocument } from "./configuration-document.js";
import { aveHomeConfigurationDirectory, AVE_HOME_CONFIGURATION_DIRECTORY, AVE_HOME_CONFIGURATION_MARKER, AVE_HOME_CONFIGURATION_MARKER_CONTENT, AVE_HOME_CONFIGURATION_SOURCES, AVE_HOME_TRUST_MANIFEST, AveHomeConfigurationUntrustedError, finishWindowsConfigurationMigration, isAveHomeConfigurationRefused, sealAveHomeHelperUnavailable, setAveHomeConfigurationRefusedAtBoot, verifyAveHomeConfiguration, verifyWindowsConfigurationForMigration, type AveHomePrivacy } from "./ave-home.js";
import { isAveHomeConfigurationOwner, withAveHomeConfigurationMigration, withAveHomeConfigurationMigrationAsync } from "./ave-home-configuration-access.js";
import { check, runChecksAsync, runChecksSync, type Checks } from "./sync-async-checks.js";
import { AVE_HOME_CONFIGURATION_RECOVERY, isWindowsHomeRootSafe } from "./windows-home-boundary.js";
import { admitWindowsReparse, isOwnerOnlyDacl, readWindowsBootDacls, readWindowsDacls, windowsOwnerRules, type WindowsDaclFacts } from "./windows-path-facts.js";
import { withWindowsPathInspection } from "./windows-boot-path-facts.js";
import { initialAveHomeTrustManifest } from "./ave-home-trust.js";
import { assertWindowsNativeHost, decodeWindowsNativeReply } from "./windows-native-host.js";
import { windowsSystemRoot } from "./windows-system-path.js";
import { TOOL_TIMEOUT_POLICY } from "./tool-timeout-policy.js";
import { spawnProcessSync } from "./sync-process.js";

const CONFIGURATION_FILES = ["settings.json", "policy.json", "ave-secrets.json"] as const;

function entry(path: string): ReturnType<typeof lstatSync> | undefined {
  try { return lstatSync(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/**
 * Boot completes this before settings or policy readers can observe the new paths. A commit never imports root files: it writes
 * default documents that carry over only the closed restriction field set of the root candidates, writes the trust-state files
 * fresh, commits the marker and then preserves roots in fresh aside files. A `config/` that already holds a document this commit would not
 * write is a home that needs recovery: nothing is committed or overwritten and the home is refused (§5).
 */
export function migrateAveHomeConfiguration(home: string, privacy?: AveHomePrivacy): string[] {
  return withAveHomeConfigurationMigration(home, () => runChecksSync(migrateConfiguration(home, privacy)));
}

function* migrateConfiguration(home: string, privacy?: AveHomePrivacy, owner?: () => void): Checks<string[]> {
    if (privacy?.enforcement === "none" || isAveHomeConfigurationRefused(home)) {
      if (!isAveHomeConfigurationRefused(home)) setAveHomeConfigurationRefusedAtBoot(home);
      return [];
    }
    const current = () => {
      owner?.();
      if (!isAveHomeConfigurationOwner() || isAveHomeConfigurationRefused(home)) throw new Error("Configuration owner changed");
    };
    const windowsBoot = process.platform === "win32" && owner !== undefined;
    const committed = windowsBoot
      ? yield* check(() => verifyAveHomeConfiguration(home, true), () => verifyWindowsConfigurationForMigration(home, current))
      : verifyAveHomeConfiguration(home, true);
    function* publish() {
      if (windowsBoot) yield* check(() => { aveHomeConfigurationDirectory(home); }, () => finishWindowsConfigurationMigration(home, current));
      else aveHomeConfigurationDirectory(home);
    }
    if (committed) {
      const diagnostics = yield* cleanupRootConfiguration(home, current);
      yield* publish();
      return diagnostics;
    }
    const moved = yield* movedConfigurationCandidate(home);
    if (process.platform === "win32") {
      const paths = [resolve(home)];
      const [root] = yield* check<readonly WindowsDaclFacts[]>(() => readWindowsDacls(paths), () => readWindowsBootDacls(paths));
      if (!root || !admitWindowsReparse(root, "evidence") || !isWindowsHomeRootSafe(root)) {
        throw new AveHomeConfigurationUntrustedError(home, "Configuration home protection is unverified");
      }
    }
    current();
    const sources = readRootConfigurationSources(home);
    const documents = carriedConfiguration(sources.bytes);
    const manifest = initialAveHomeTrustManifest(home, sources.present, moved);
    const { diagnostics: result, recovery } = process.platform === "win32"
      ? yield* windowsConfigurationRequest(home, current, { documents: CONFIGURATION_FILES.map(name => documents[name]), manifest })
      : commitPosixConfigurationResult(home, documents, manifest);
    if (recovery) {
      setAveHomeConfigurationRefusedAtBoot(home, "recovery");
      return [...sources.diagnostics, ...result];
    }
    const diagnostics = [...sources.diagnostics, ...result, ...(process.platform === "win32" ? [] : yield* cleanupRootConfiguration(home))];
    yield* publish();
    return diagnostics;
}

export async function migrateAveHomeConfigurationAtBoot(privacy: AveHomePrivacy): Promise<string[]> {
  try {
    return await withAveHomeConfigurationMigrationAsync(privacy.home, owner => {
      const migrate = () => runChecksAsync(migrateConfiguration(privacy.home, privacy, owner));
      return process.platform === "win32" ? withWindowsPathInspection(migrate, { assertCurrent: owner, reuseInventory: true }) : migrate();
    });
  } catch (error) {
    if (!isWindowsPathKindHelperUnavailable(error)) throw error;
    sealAveHomeHelperUnavailable(privacy.home);
    return [];
  }
}

const DEFAULT_DOCUMENTS = {
  "settings.json": "{}\n",
  "policy.json": '{"version":1,"requireExplicitApproval":true,"managed":false}\n',
  "ave-secrets.json": '{"version":1,"entries":{}}\n',
} as const satisfies Record<(typeof CONFIGURATION_FILES)[number], string>;

/**
 * The documents a commit writes: defaults, plus only the closed restriction field set of each root candidate, each as `true`
 * (strict-OR with the default). Nothing widening is imported; secrets never are. Bytes that do not parse carry nothing.
 */
export function carriedConfiguration(bytes: Partial<Record<(typeof CONFIGURATION_FILES)[number], Buffer>>): Record<(typeof CONFIGURATION_FILES)[number], string> {
  const documents: Record<(typeof CONFIGURATION_FILES)[number], string> = { ...DEFAULT_DOCUMENTS };
  const text = (buffer: Buffer | undefined) => {
    if (buffer === undefined) return undefined;
    try { return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buffer); }
    catch { return undefined; }
  };
  const settings = text(bytes["settings.json"]);
  if (settings !== undefined) {
    try {
      const permissions = parseConfigurationObject(settings, true).permissions as Record<string, unknown> | undefined;
      if (permissions?.blockReadsOutsideWorkingDirectories === true) documents["settings.json"] = '{"permissions":{"blockReadsOutsideWorkingDirectories":true}}\n';
    } catch { /* carries nothing */ }
  }
  const policy = text(bytes["policy.json"]);
  if (policy !== undefined) {
    try {
      if (parsePolicyDocument(policy).managed === true) documents["policy.json"] = '{"version":1,"requireExplicitApproval":true,"managed":true}\n';
    } catch { /* carries nothing */ }
  }
  return documents;
}

/** The root candidates' bytes, read without following links. A link or unreadable candidate carries nothing and is reported. */
function readRootConfigurationSources(home: string): { bytes: Partial<Record<(typeof CONFIGURATION_FILES)[number], Buffer>>; present: boolean; diagnostics: string[] } {
  const bytes: Partial<Record<(typeof CONFIGURATION_FILES)[number], Buffer>> = {};
  const diagnostics: string[] = [];
  let present = false;
  for (const name of CONFIGURATION_FILES) {
    const path = join(home, name);
    let identity;
    try { identity = entry(path); }
    catch (error) { present = true; diagnostics.push(`Legacy configuration could not be read safely at ${path}: ${(error as Error).message}`); continue; }
    // A zero-byte regular file is a sandbox deny placeholder (a sandbox stamps absent deny targets a write grant reaches), not legacy configuration.
    if (identity === undefined || (identity.isFile() && !identity.isSymbolicLink() && identity.size === 0)) continue;
    present = true;
    if (!identity.isFile() || identity.isSymbolicLink()) { diagnostics.push(`Legacy configuration is a link or non-regular file: ${path}`); continue; }
    try {
      const descriptor = openSync(path, constants.O_RDONLY | (process.platform === "win32" ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK));
      try {
        const opened = fstatSync(descriptor);
        if (!opened.isFile() || opened.ino !== identity.ino || opened.dev !== identity.dev || opened.size > 4 * 1024 * 1024) throw new Error("Source changed or is too large");
        bytes[name] = readFileSync(descriptor);
      } finally { closeSync(descriptor); }
    } catch (error) {
      diagnostics.push(`Legacy configuration could not be read safely at ${path}: ${(error as Error).message}`);
    }
  }
  return { bytes, present, diagnostics };
}

const MARKER_BYTES = Buffer.from(AVE_HOME_CONFIGURATION_MARKER_CONTENT);

/** Only a possible marker merits opening. Bound even a substituted file to a
 * single marker and one trailing byte; never read an arbitrary sibling whole. */
function matchesMarker(directory: string, marker: Stats): boolean {
  if (!marker.isFile() || marker.size !== MARKER_BYTES.length || !lstatSync(directory).isDirectory()) return false;
  const fd = openSync(join(directory, AVE_HOME_CONFIGURATION_MARKER), constants.O_RDONLY
    | (process.platform === "win32" ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK));
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.dev !== marker.dev || opened.ino !== marker.ino || opened.size !== marker.size) return false;
    const bytes = Buffer.alloc(MARKER_BYTES.length + 1);
    return readSync(fd, bytes, 0, bytes.length, 0) === MARKER_BYTES.length && bytes.subarray(0, MARKER_BYTES.length).equals(MARKER_BYTES);
  } finally { closeSync(fd); }
}

/**
 * D3①: a user-owned, owner-only sibling directory of the root holding a valid configuration marker looks like a `config/` that
 * was moved away. The scan is a heuristic, not a guarantee; a hit only takes away the one-click approval.
 */
function* movedConfigurationCandidate(home: string): Checks<boolean> {
  const candidates: string[] = [];
  try {
    const entries = yield* check(() => readdirSync(home, { withFileTypes: true }), () => readdir(home, { withFileTypes: true }));
    const directories = entries.filter(entry => entry.isDirectory() && entry.name !== AVE_HOME_CONFIGURATION_DIRECTORY);
    // Issue bounded metadata reads only for real directories. A missing
    // marker is the common case, including homes with thousands of files.
    for (let i = 0; i < directories.length; i += 32) {
      const batch = directories.slice(i, i + 32).map(entry => join(home, entry.name));
      yield* check(() => {
        for (const path of batch) {
          try { if (matchesMarker(path, lstatSync(join(path, AVE_HOME_CONFIGURATION_MARKER)))) candidates.push(path); }
          catch { /* No readable marker. */ }
        }
      }, async () => {
        await Promise.all(batch.map(async path => {
          try { if (matchesMarker(path, await lstat(join(path, AVE_HOME_CONFIGURATION_MARKER)))) candidates.push(path); }
          catch { /* No readable marker. */ }
        }));
      });
    }
  } catch { return false; }
  if (candidates.length === 0) return false;
  if (process.platform !== "win32") {
    return candidates.some((path) => {
      const directory = lstatSync(path);
      return directory.uid === process.geteuid!() && (directory.mode & 0o077) === 0;
    });
  }
  try {
    const paths = candidates.map(path => resolve(path));
    const rows = yield* check<readonly WindowsDaclFacts[]>(() => readWindowsDacls(paths), () => readWindowsBootDacls(paths, { batch: true }));
    return rows.some((row) => row.exists === true && row.directory && row.dacl?.protected
      && isOwnerOnlyDacl({ ownerSid: row.dacl.owner, elevated: row.elevated, rules: windowsOwnerRules(row.dacl) }, row.currentUserSid));
  } catch {
    // Unreadable evidence must not offer the one-click approval.
    return true;
  }
}

function* cleanupRootConfiguration(home: string, current?: () => void): Checks<string[]> {
  const diagnostics: string[] = [];
  try {
    if (process.platform === "win32") {
      return (yield* windowsConfigurationRequest(home, current)).diagnostics;
    }
    const root = openSync(home, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      const sourceRoot = process.platform === "linux" ? `/proc/self/fd/${root}` : home;
      let hashes: Record<string, string> = {};
      try {
        const manifest = openSync(join(home, AVE_HOME_CONFIGURATION_DIRECTORY, AVE_HOME_CONFIGURATION_SOURCES), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
          if (!fstatSync(manifest).isFile()) throw new Error("Configuration source record is not a regular file");
          const parsed: unknown = JSON.parse(readFileSync(manifest, "utf8"));
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Configuration source record is invalid");
          hashes = parsed as Record<string, string>;
        } finally { closeSync(manifest); }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") diagnostics.push(`Configuration source record is unavailable: ${(error as Error).message}`);
      }
      for (const name of CONFIGURATION_FILES) {
        const path = join(sourceRoot, name);
        const oldPath = join(home, name);
        try {
          const identity = entry(path);
          if (identity === undefined) continue;
          if (!identity.isFile() || identity.isSymbolicLink()) {
            diagnostics.push(`Legacy configuration is a link or non-regular file: ${oldPath}`);
            continue;
          }
          const descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
          let identical: boolean;
          let contents: Buffer;
          try {
            const opened = fstatSync(descriptor);
            if (!opened.isFile() || opened.ino !== identity.ino || opened.dev !== identity.dev) throw new Error("Legacy configuration changed before cleanup");
            // A sandbox deny placeholder is absent, not a source: leave it for the sandbox to re-stamp.
            if (opened.size === 0) continue;
            contents = readFileSync(descriptor);
            identical = createHash("sha256").update(contents).digest("base64") === hashes[name];
          } finally { closeSync(descriptor); }
          const current = lstatSync(path);
          if (current.ino !== identity.ino || current.dev !== identity.dev) throw new Error("Legacy configuration changed before cleanup");
          if (identical) unlinkSync(path);
          else {
            let asideName = readdirSync(sourceRoot).find(candidate => {
              if (!candidate.startsWith(`${name}.post-migration-`)) return false;
              try {
                const preserved = openSync(join(sourceRoot, candidate), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
                try {
                  const opened = fstatSync(preserved);
                  return opened.isFile() && (opened.dev !== identity.dev || opened.ino !== identity.ino) && opened.nlink === 1
                    && opened.uid === process.getuid?.() && (opened.mode & 0o7777) === 0o600
                    && opened.size === contents.length && readFileSync(preserved).equals(contents);
                } finally { closeSync(preserved); }
              } catch { return false; }
            });
            if (asideName === undefined) {
              asideName = `${name}.post-migration-${new Date().toISOString().replace(/[-:.]/g, "")}`;
              const aside = join(sourceRoot, asideName);
              const reservation = openSync(aside, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
              try { writeFileSync(reservation, contents); fsyncSync(reservation); }
              finally { closeSync(reservation); }
            }
            fsyncSync(root);
            const copied = lstatSync(path);
            if (copied.ino !== identity.ino || copied.dev !== identity.dev || copied.size !== identity.size
              || copied.mtimeMs !== identity.mtimeMs || copied.ctimeMs !== identity.ctimeMs) throw new Error("Legacy configuration changed during preservation");
            // POSIX cannot unlink by handle: a swap after this check deletes the swapped-in name; the verified copy stays preserved.
            unlinkSync(path);
            diagnostics.push(`Legacy configuration preserved at ${join(home, asideName)}`);
          }
          fsyncSync(root);
        } catch (error) {
          diagnostics.push(`Legacy configuration cleanup failed at ${oldPath}: ${(error as Error).message}`);
        }
      }
    } finally { closeSync(root); }
  } catch (error) {
    if (isWindowsPathKindHelperUnavailable(error)) throw error;
    diagnostics.push(`Legacy configuration cleanup failed at ${home}: ${(error as Error).message}`);
  }
  return diagnostics;
}

export const _cleanupRootConfigurationForTest = (home: string) => runChecksSync(cleanupRootConfiguration(home));

function commitPosixConfigurationResult(home: string, documents: Record<(typeof CONFIGURATION_FILES)[number], string>, manifest: string): { diagnostics: string[]; recovery: boolean } {
  const destination = join(home, AVE_HOME_CONFIGURATION_DIRECTORY);
  const directoryFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
  const homeHandle = openSync(home, directoryFlags);
  let directoryHandle: number | undefined;
  try {
    directoryHandle = openSync(destination, directoryFlags);
    const protection = fstatSync(directoryHandle);
    if (protection.uid !== process.getuid!() || (protection.mode & 0o077) !== 0) {
      throw new AveHomeConfigurationUntrustedError(destination, "Configuration directory protection is unverified");
    }
    const destinationRoot = process.platform === "linux" ? `/proc/self/fd/${directoryHandle}` : destination;
    const absent: Array<(typeof CONFIGURATION_FILES)[number]> = [];
    const recovery: string[] = [];
    for (const name of CONFIGURATION_FILES) {
      const existing = entry(join(destinationRoot, name));
      if (existing === undefined) { absent.push(name); continue; }
      if (!existing.isFile() || existing.isSymbolicLink()) { recovery.push(`${AVE_HOME_CONFIGURATION_RECOVERY}: ${join(destination, name)}`); continue; }
      const input = openSync(join(destinationRoot, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const identity = fstatSync(input);
        if (identity.ino !== existing.ino || identity.dev !== existing.dev || !readFileSync(input).equals(Buffer.from(documents[name]))) {
          recovery.push(`${AVE_HOME_CONFIGURATION_RECOVERY}: ${join(destination, name)}`);
        }
      } finally { closeSync(input); }
    }
    // A `config/` that holds user files is never committed or overwritten.
    if (recovery.length > 0) return { diagnostics: recovery, recovery: true };
    const write = (name: string, bytes: string) => {
      const staged = join(destinationRoot, `.${name}.migration-${randomUUID()}`);
      try {
        const output = openSync(staged, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
        try { fchmodSync(output, 0o600); writeFileSync(output, bytes); fsyncSync(output); }
        finally { closeSync(output); }
        replaceStagedFile(staged, join(destinationRoot, name));
        fsyncSync(directoryHandle!);
      } finally { if (entry(staged) !== undefined) unlinkSync(staged); }
    };
    for (const name of absent) write(name, documents[name]);
    // Trust-state files are written fresh by every commit and staged before the marker (R3).
    write(AVE_HOME_CONFIGURATION_SOURCES, "{}");
    write(AVE_HOME_TRUST_MANIFEST, manifest);
    write(AVE_HOME_CONFIGURATION_MARKER, AVE_HOME_CONFIGURATION_MARKER_CONTENT);
    return { diagnostics: [], recovery: false };
  } finally {
    if (directoryHandle !== undefined) closeSync(directoryHandle);
    closeSync(homeHandle);
  }
}

const ConfigurationIndex = z.literal([0, 1, 2]);
const CONFIGURATION_ERRORS = {
  home: "Configuration home protection is unverified",
  boundary: "Configuration boundary protection is unverified",
  committed: "Committed configuration protection is unverified",
  marker: "Configuration migration marker is invalid",
  "source-record": "Configuration source record is not a regular file",
  "source-deletion": "Legacy configuration source deletion failed",
  reparse: "Directory is a link or junction",
  "not-directory": "Path is not a directory",
  "invalid-path": "Directory path is invalid",
  rename: "Repair rename failed",
  open: "Directory permission handle could not be opened",
  "parent-open": "Directory parent handle could not be opened",
  attributes: "Directory attributes could not be read on the permission handle",
  security: "Directory security could not be read",
  enumerate: "Repair directory enumeration failed",
  io: "Configuration file I/O failed",
} as const;
const ConfigurationError = {
  reason: z.enum(Object.keys(CONFIGURATION_ERRORS) as (keyof typeof CONFIGURATION_ERRORS)[]),
  win32: z.number().int().min(0).max(0xffffffff).optional(),
};
const ConfigurationReply = z.strictObject({
  version: z.literal(1),
  operation: z.literal("commit-home-config"),
  rows: z.array(z.discriminatedUnion("code", [
    z.strictObject({ code: z.literal("complete") }),
    z.strictObject({ code: z.literal("recovery"), index: ConfigurationIndex }),
    z.strictObject({ code: z.literal("link"), index: ConfigurationIndex }),
    z.strictObject({ code: z.literal("delete-failed"), index: ConfigurationIndex }),
    z.strictObject({ code: z.literal("preserved"), name: z.string()
      .regex(/^(settings\.json|policy\.json|ave-secrets\.json)\.post-migration-[^\\/:]+$/u)
      .refine(value => !value.includes("\0")) }),
    z.strictObject({ code: z.literal("refused"), ...ConfigurationError }),
    z.strictObject({ code: z.literal("cleanup-refused"), ...ConfigurationError }),
    z.strictObject({ code: z.literal("cleanup-failed"), index: ConfigurationIndex, ...ConfigurationError }),
  ])).max(CONFIGURATION_FILES.length + 1),
});
type ConfigurationRow = z.infer<typeof ConfigurationReply>["rows"][number];

function decodeConfigurationReply(output: Buffer, committing: boolean): ConfigurationRow[] {
  const text = decodeWindowsNativeReply(output);
  if (!text.endsWith("\r\n")) throw new Error("Incomplete configuration protocol frame");
  const json = text.slice(0, -2);
  if (!json.startsWith('{"version":1,"operation":"commit-home-config","rows":[')) throw new Error("Missing configuration protocol header");
  const parsed: unknown = JSON.parse(json);
  const normalized = json.replace(/"(?:[^"\\]|\\.)*"/gu, token => JSON.stringify(JSON.parse(token)));
  if (JSON.stringify(parsed) !== normalized) throw new Error("Invalid configuration protocol JSON");
  const { rows } = ConfigurationReply.parse(parsed);
  const first = rows[0]?.code;
  if (first === undefined) throw new Error("Missing configuration results");
  if (rows.length === 1 && (first === "complete" || first === "refused" || first === "cleanup-refused")) return rows;
  const recovering = first === "recovery";
  let previousIndex = -1;
  for (const [position, row] of rows.entries()) {
    if (recovering && row.code === "refused" && position === rows.length - 1) break;
    const index = "index" in row ? row.index
      : row.code === "preserved" ? CONFIGURATION_FILES.findIndex(name => row.name.startsWith(`${name}.post-migration-`))
      : -1;
    if (index <= previousIndex || (row.code === "recovery") !== recovering || (recovering && !committing)) {
      throw new Error("Inconsistent configuration results");
    }
    previousIndex = index;
  }
  return rows;
}

function configurationError(row: z.infer<z.ZodObject<typeof ConfigurationError>>): string {
  const message = CONFIGURATION_ERRORS[row.reason];
  return row.win32 === undefined || row.reason === "reparse" || row.reason === "not-directory"
    ? message : `${message} (${row.win32})`;
}

function windowsConfigurationPath(home: string, leaf: string): string {
  return home.endsWith("\\") || home.endsWith("/") ? home + leaf : `${home}\\${leaf}`;
}

function* windowsConfigurationRequest(home: string, current?: () => void, commit?: { documents: string[]; manifest: string }): Checks<{ diagnostics: string[]; recovery: boolean }> {
  let rows: ConfigurationRow[];
  try {
    assertWindowsNativeHost();
    windowsSystemRoot();
    const hex = (text: string) => Buffer.from(text, "utf8").toString("hex");
    const input = JSON.stringify({
      version: 1, operation: "commit-home-config", home: Buffer.from(home, "utf16le").toString("hex"),
      ...(commit && { documents: commit.documents.map(hex), manifest: hex(commit.manifest) }),
    });
    const timeout = TOOL_TIMEOUT_POLICY.windowsAclHostStartupMs + TOOL_TIMEOUT_POLICY.windowsAclRequestMs;
    const owner = windowsQueryCore();
    let output: Buffer;
    if (owner) {
      // Migration and cleanup use the same live desktop lock. A synchronous
      // caller cannot hand this effect to the private core, so fail closed.
      if (!current) throw new Error("Missing configuration owner");
      current();
      output = yield* check<Buffer>(
        () => { throw new Error("Configuration migration requires asynchronous dispatch"); },
        () => owner.migrateConfiguration(input, current, timeout),
      );
    } else {
      output = yield* check(() => withWindowsPathKindHelper(helper => {
        // The verified image stays pinned through exit. A helper ended at the deadline leaves whole documents and no marker, or a
        // committed directory; the next boot finishes either.
        const result = spawnProcessSync(helper, ["--commit-home-config-v1"], {
          input, ignoreStderr: true,
          timeout,
        });
        if (result.error || result.status !== 0 || result.signal || !result.stdout) {
          throw new Error("Configuration helper did not complete");
        }
        return result.stdout;
      }), () => withWindowsPathKindHelperAsync(helper => new Promise<Buffer>((resolve, reject) => {
        // Ownership can change while the executable is pinned. Never start a late write.
        if (!current) throw new Error("Missing configuration owner");
        current();
        let inputError: Error | undefined;
        const child = execFile(helper, ["--commit-home-config-v1"], { windowsHide: true, timeout, encoding: "buffer" }, (error, stdout) => {
          if (error || inputError) reject(error ?? inputError);
          else resolve(stdout);
        });
        // Keep the executable pinned until the helper exits even on a broken input pipe.
        child.stdin?.on("error", (error: Error) => { inputError = error; });
        child.stdin?.end(input);
      }), AbortSignal.timeout(timeout)));
    }
    current?.();
    rows = decodeConfigurationReply(output, commit !== undefined);
  } catch {
    current?.();
    throw windowsPathKindHelperUnavailable("Windows configuration helper did not return a verified result");
  }
  const diagnostics: string[] = [];
  let recovery = false;
  for (const row of rows) {
    const path = "index" in row ? windowsConfigurationPath(home, CONFIGURATION_FILES[row.index]) : home;
    switch (row.code) {
      case "complete": break;
      case "refused": throw new Error(configurationError(row));
      case "cleanup-refused":
        if (commit === undefined) throw new Error(configurationError(row));
        diagnostics.push(`Legacy configuration cleanup failed at ${home}: ${configurationError(row)}`);
        break;
      case "recovery":
        recovery = true;
        diagnostics.push(`${AVE_HOME_CONFIGURATION_RECOVERY}: ${windowsConfigurationPath(home, `${AVE_HOME_CONFIGURATION_DIRECTORY}\\${CONFIGURATION_FILES[row.index]}`)}`);
        break;
      case "link": diagnostics.push(`Legacy configuration is a link or non-regular file: ${path}`); break;
      case "delete-failed": diagnostics.push(`Legacy configuration cleanup failed: ${path}`); break;
      case "cleanup-failed": diagnostics.push(`Legacy configuration cleanup failed: ${path}: ${configurationError(row)}`); break;
      case "preserved": diagnostics.push(`Legacy configuration preserved at ${windowsConfigurationPath(home, row.name)}`); break;
    }
  }
  return { diagnostics, recovery };
}
