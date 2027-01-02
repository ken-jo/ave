import { hostExecutable } from "../../main/host-resources.js";
import { removeMarketplacePath } from "../content/removal.js";
import { HOST_PACKAGE_RECORDS } from "../content/ledger.js";
/** Owns recorded servers only; unreadable provenance stops changes.
 * Config and file swaps roll back on failure; updates retain the separate data directory. */
import { assertAveHomeAcceptsInstalls, AveHomeConfigurationRefusedWriteError, WindowsAveHomeDaclRefusedError } from "../../shared/ave-home.js";
import { aveHomeTreeDigest, readAveHomeInput, readAveHomeTreeDigestSync } from "../../shared/ave-home-trust.js";
import AdmZip from "adm-zip";
import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { withInstalledStateMutation } from "../../main/installed-state-mutation.js";
import { readdirSync } from "node:fs";
import { lstat, readdir, realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { isMissingPathError } from "../../lib/atomic-file.js";
import { writeAuthorityFileAtomicAtPath } from "../../main/storage/feature-namespace.js";
import type { McpServerConfig, ValidationResult } from "../../mcp/types.js";
import { parseMcpRuntimeSpec } from "../../plugins/mcp-runtime-spec.js";
import { assertSafeArtifactSlug } from "../../plugins/plugin-id.js";
import { isResolvedPathWithin } from "../../plugins/plugin-storage-containment.js";
import type { McpRuntimeSpec } from "../../plugins/types.js";
import { parseStrictJson } from "../catalog/strict-json.js";
import { MarketplaceError } from "../errors.js";
import { classifyInstall, type InstallAction } from "../resolve/identity.js";
import { mcpRuntimeConfig, type ResolvedMcpServer } from "../resolve/mcp.js";
import type { SourceOrigin } from "../sources/registry.js";
import type { OriginReader } from "../sources/retained.js";
import { isSourcePin } from "../sources/source-tree.js";
import type { InstalledRecord, McpInstallerPort, McpInstallPress, McpServerReview } from "./ports.js";
import { userServerFingerprint, withIsolationChoice } from "../../mcp/user-server-trust.js";
import { mcpConsent } from "../updates/consent.js";
import { parseConsentFingerprint, type ConsentFingerprint } from "../updates/consent-record.js";
import { isRecord } from "../../shared/is-record.js";
import { bindAveHomeFiles } from "../../shared/ave-home-authority.js";
import {
  MCP_PAYLOAD_PREFIX, isMcpPayloadRevision, mcpPackageLaunchFingerprint, mcpSelectionPath, readMcpSelection,
  selectedMcpPackageMatchesLaunch, usesWindowsMcpSelection, type McpPackageRevision, type McpSelection,
} from "../../mcp/windows-mcp-selection.js";

interface McpOrigin {
  sourceId: string;
  sourceOrigin: SourceOrigin;
  /** The snapshot commit the install plan was bound to (kept by snapshot pruning). */
  commit: string;
  packagePath: string;
  from: ResolvedMcpServer["from"];
  /** Tree digest of the installed `server/` files; null when the server runs no package files. */
  filesDigest: string | null;
  /**
   * The home content tree digest of the installed `server/` directory, from the verified archive bytes (paths relative to it).
   * Checked before every launch, so files changed on disk never run. Absent on records written before it existed: such a server
   * does not launch until it is reinstalled.
   */
  filesTree?: string | null;
  installedAt: string;
}

interface McpRecord {
  name: string;
  version: string | null;
  /** The spec before token substitution: what the user approved, and what a failed update restores. */
  runtime: McpRuntimeSpec;
  hasFiles: boolean;
  origin: McpOrigin | null;
  /** Accepted consent fingerprint; older records may omit it. */
  consent?: ConsentFingerprint;
}

interface RecordFile {
  version: 1;
  servers: McpRecord[];
}

const SOURCE_ORIGINS = new Set<SourceOrigin>(["official", "managed", "custom", "direct"]);
const RECORD_KEYS = new Set(["name", "version", "runtime", "hasFiles", "origin", "consent"]);
const ORIGIN_KEYS = new Set(["sourceId", "sourceOrigin", "commit", "packagePath", "from", "filesDigest", "filesTree", "installedAt"]);

function parseRecords(text: string, path: string): McpRecord[] {
  const fail = (why: string): never => {
    throw new Error(`${path}: ${why}`);
  };
  const value = parseStrictJson(text);
  if (!isRecord(value) || value.version !== 1 || !Array.isArray(value.servers)) return fail("not an MCP install record file");
  if (Object.keys(value).some((key) => key !== "version" && key !== "servers")) fail("unknown field");
  const seen = new Set<string>();
  return (value.servers as unknown[]).map((entry, index) => {
    const at = `servers[${index}]`;
    if (!isRecord(entry) || Object.keys(entry).some((key) => !RECORD_KEYS.has(key))) return fail(`${at} is malformed`);
    if (typeof entry.name !== "string") return fail(`${at}.name is missing`);
    try {
      assertSafeArtifactSlug(entry.name);
    } catch {
      fail(`${at}.name is not a server name`);
    }
    if (entry.version !== null && (typeof entry.version !== "string" || entry.version.length === 0)) fail(`${at}.version is malformed`);
    const runtime = parseMcpRuntimeSpec(entry.runtime);
    if (!runtime) return fail(`${at}.runtime is not an MCP runtime`);
    if (typeof entry.hasFiles !== "boolean") fail(`${at}.hasFiles is missing`);
    const origin = entry.origin;
    if (origin !== null) {
      if (!isRecord(origin) || Object.keys(origin).some((key) => !ORIGIN_KEYS.has(key))
        || typeof origin.sourceId !== "string" || origin.sourceId.length === 0
        || !SOURCE_ORIGINS.has(origin.sourceOrigin as SourceOrigin)
        || !isSourcePin(origin.commit)
        || typeof origin.packagePath !== "string"
        || (origin.from !== "descriptor" && origin.from !== "server.json")
        || (origin.filesDigest !== null && (typeof origin.filesDigest !== "string" || !/^[0-9a-f]{64}$/u.test(origin.filesDigest)))
        || (origin.filesTree !== undefined && origin.filesTree !== null && (typeof origin.filesTree !== "string" || !/^[0-9a-f]{64}$/u.test(origin.filesTree)))
        || typeof origin.installedAt !== "string") {
        fail(`${at}.origin is malformed`);
      }
    }
    let consent: ConsentFingerprint | undefined;
    if (entry.consent !== undefined) {
      consent = parseConsentFingerprint(entry.consent, `${path}: ${at}.consent`);
      if (consent.kind !== "mcp") fail(`${at}.consent is not an MCP server's`);
    }
    if (seen.has(entry.name)) fail(`${entry.name} is recorded twice`);
    seen.add(entry.name);
    return { ...(entry as unknown as McpRecord), runtime, ...(consent ? { consent } : {}) };
  });
}

async function readRecords(path: string, configPath = mcpSelectionPath(dirname(dirname(path)))): Promise<McpRecord[]> {
  if (usesWindowsMcpSelection(configPath)) {
    const selection = await readMcpSelection(configPath);
    if (selection) return selectedRecords(selection, configPath);
    if ((await readAveHomeInput(configPath)).status === "absent") return [];
    // Boot revocation import precedes MCP initialization. McpManager owns conversion at its first config load.
    // The version-2 selector ends this read path immediately, even if retiring the former record file was interrupted.
  }
  return readLegacyRecords(path);
}

async function readLegacyRecords(path: string): Promise<McpRecord[]> {
  const bytes = await readLegacyMcpRecordBytes(path);
  return bytes ? parseRecords(bytes.toString("utf8"), path) : [];
}

async function readLegacyMcpRecordBytes(path: string): Promise<Buffer | undefined> {
  // Install records bind installed MCP artifacts: a file pending review in the home content trust manifest is refused.
  const input = await readAveHomeInput(path);
  if (input.status === "absent") return;
  if (input.status === "untrusted") throw new AveHomeConfigurationRefusedWriteError(path, "use the MCP install records", "pending");
  return input.bytes;
}

function legacyMcpRecordsPath(home: string): string {
  return join(home, "packages", HOST_PACKAGE_RECORDS.mcpInstalls);
}

function recordsDigest(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export async function retireLegacyMcpRecords(home: string, expectedDigest: string): Promise<void> {
  const path = legacyMcpRecordsPath(home);
  await removeMarketplacePath(path, async () => {
    const bytes = await readLegacyMcpRecordBytes(path);
    return !!bytes && recordsDigest(bytes) === expectedDigest;
  });
}

const SERVER_FILES_DIRECTORY = "server";

function isParkedLegacyPayload(name: string, id: string): boolean {
  const prefix = `.${id}.old-`;
  return name.toLowerCase().startsWith(prefix.toLowerCase())
    && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(name.slice(prefix.length));
}

async function hasCanonicalLegacyPayload(root: string, id: string): Promise<boolean> {
  const dir = join(root, id);
  try {
    if (!(await lstat(dir)).isDirectory()) return true;
    await lstat(join(dir, SERVER_FILES_DIRECTORY));
    return true;
  } catch (error) {
    if (isMissingPathError(error)) return false;
    throw error;
  }
}

/** Inspect the actual launch paths, even if a user renamed the configuration's server ID. */
async function managedLaunchPayloads(root: string, config?: McpServerConfig): Promise<Set<string>> {
  const payloads = new Set<string>();
  if (config?.transport !== "stdio") return payloads;
  const physicalPath = async (path: string) => realpath(path).catch((error: unknown) => {
    if (isMissingPathError(error) || (error as NodeJS.ErrnoException).code === "ENAMETOOLONG") return undefined;
    throw error;
  });
  const physicalRoot = await physicalPath(root);
  const collect = async (base: string, path: string) => {
    const inside = relative(base, path);
    if (!inside || isAbsolute(inside) || inside === ".." || inside.startsWith(`..${sep}`)) return;
    const [name, child] = inside.toLowerCase().split(sep);
    if (!name) return;
    const parkedId = name.slice(1, name.lastIndexOf(".old-"));
    if (child === SERVER_FILES_DIRECTORY || isMcpPayloadRevision(name)
      || (name.startsWith(".") && isParkedLegacyPayload(name, parkedId))
      || await hasCanonicalLegacyPayload(base, name)) payloads.add(name);
  };
  const cwd = config.cwd ? resolve(config.cwd) : process.cwd();
  const fields = [config.command, ...config.args ?? [], ...Object.values(config.env ?? {}), cwd];
  for (const part of new Set(fields.flatMap((field) => [field, ...field.split(";")]))) {
    const value = part.replace(/^--[^=]+=/u, "").replace(/^"(.*)"$/u, "$1");
    if (!value || value.includes("\0")) continue;
    const candidate = resolve(cwd, value);
    await collect(root, candidate);
    // The same file can be named through a junction outside the managed root.
    if (!physicalRoot || /["<>|?*]/u.test(value) || value.replace(/^[a-z]:/iu, "").includes(":")) continue;
    const path = await physicalPath(candidate);
    if (path) await collect(physicalRoot, path);
  }
  return payloads;
}

async function assertManagedLaunchMatches(root: string, config: McpServerConfig | undefined, selectedTree: string | undefined): Promise<void> {
  if (!config) return;
  const owned = selectedTree?.toLowerCase();
  const payloads = await managedLaunchPayloads(root, config);
  if ((owned !== undefined && !payloads.has(owned)) || [...payloads].some((payload) => payload !== owned)) {
    throw new McpInstalledFilesError(config.id, "a managed launch path has no matching install record");
  }
}

function selectedRecords(selection: McpSelection, path: string): McpRecord[] {
  return parseRecords(JSON.stringify({ version: 1, servers: Object.values(selection.packages).map(({ record }) => record) }), path);
}

export async function prepareLegacyMcpPackages(home: string, servers: McpServerConfig[]): Promise<{
  packages: McpSelection["packages"];
  recordsDigest?: string;
}> {
  const path = legacyMcpRecordsPath(home);
  const bytes = await readLegacyMcpRecordBytes(path);
  const legacy = bytes ? parseRecords(bytes.toString("utf8"), path) : [];
  const packages = Object.create(null) as McpSelection["packages"];
  const root = join(home, "mcp");
  const dirs = await readdir(root).catch((error: unknown) => {
    if (isMissingPathError(error)) return [];
    throw error;
  });
  const recordsByName = new Map(legacy.map((record) => [record.name, record]));
  for (const config of servers) {
    const { id } = config;
    if (!recordsByName.get(id)?.hasFiles) await assertManagedLaunchMatches(root, config, undefined);
    try { assertSafeArtifactSlug(id); }
    catch { continue; }
    if (recordsByName.get(id)?.hasFiles) continue;
    if (dirs.some((name) => isParkedLegacyPayload(name, id)) || await hasCanonicalLegacyPayload(root, id)) {
      throw new McpInstalledFilesError(id, "its legacy package files have no matching install record");
    }
  }
  for (const record of legacy) {
    const config = servers.find(({ id }) => id === record.name);
    if (!config) throw new McpInstalledFilesError(record.name, "the legacy record has no matching server configuration");
    const canonical = join(root, record.name);
    const dataDir = join(home, "mcp-data", record.name);
    const configAt = (installDir: string) => mcpRuntimeConfig(record.name, record.runtime, { installDir, dataDir, nodePath: hostExecutable() });
    const { apiKey, ...launch } = config;
    const expectedLaunch = configAt(canonical);
    if (!isDeepStrictEqual(JSON.parse(JSON.stringify({ ...launch, auth: launch.auth ?? "none" })), JSON.parse(JSON.stringify(expectedLaunch)))
      || (apiKey !== undefined && expectedLaunch.auth !== "api-key")) {
      throw new McpInstalledFilesError(record.name, "the legacy configuration disagrees with its install record");
    }
    const packageRevision: McpPackageRevision = { record, launchFingerprint: mcpPackageLaunchFingerprint(config, { record }) };
    packages[record.name] = packageRevision;
    const expected = record.origin?.filesTree;
    if (!record.hasFiles) {
      if (record.origin?.filesDigest || expected) {
        throw new McpInstalledFilesError(record.name, "a config-only legacy install has package file evidence");
      }
      continue;
    }
    if (config.transport !== "stdio" || record.runtime.transport !== "stdio" || typeof expected !== "string") {
      throw new McpInstalledFilesError(record.name, "the legacy install has no verifiable launch record");
    }
    const matches = async (name: string) => await hasCanonicalLegacyPayload(root, name)
      && readAveHomeTreeDigestSync(join(root, name, SERVER_FILES_DIRECTORY)) === expected;
    if (await matches(record.name)) {
      await assertManagedLaunchMatches(root, config, record.name);
      await assertSelectedTree(record.name, canonical, expected);
      continue;
    }
    const backups: string[] = [];
    for (const name of dirs) if (isParkedLegacyPayload(name, record.name) && await matches(name)) backups.push(name);
    const [backup] = backups;
    if (backups.length !== 1 || !backup) throw new McpInstalledFilesError(record.name, "no unique legacy payload matches its install record");
    await assertSelectedTree(record.name, join(root, backup), expected);
    packageRevision.payload = backup;
    const selected = { ...configAt(join(root, backup)), ...(apiKey === undefined ? {} : { apiKey }) };
    await assertManagedLaunchMatches(root, selected, backup);
    packageRevision.launchFingerprint = mcpPackageLaunchFingerprint(selected, packageRevision);
    servers[servers.indexOf(config)] = selected;
  }
  return { packages, recordsDigest: bytes && recordsDigest(bytes) };
}

/** The home content tree digest of the archive's `server/` files, keyed relative to `server/`: what the install puts on disk. */
function mcpServerFilesTree(zipBuffer: Buffer): string {
  const files = new Map<string, Buffer>();
  for (const entry of new AdmZip(zipBuffer).getEntries()) {
    if (entry.isDirectory) continue;
    const path = entry.entryName.split("\\").join("/");
    if (!path.startsWith(`${SERVER_FILES_DIRECTORY}/`)) throw new Error(`MCP server archive entry ${JSON.stringify(path)} is outside ${SERVER_FILES_DIRECTORY}/`);
    files.set(path.slice(SERVER_FILES_DIRECTORY.length + 1), entry.getData());
  }
  return aveHomeTreeDigest(files);
}

/**
 * Records an install in progress is about to write, by server: its connection runs before the record is written (so a failed
 * connection can roll back), and its files come from the verified archive in this process.
 */
const installing = new Map<string, McpRecord>();

/** Thrown when an installed MCP server's package files are not the ones its install record vouches for. */
class McpInstalledFilesError extends Error {
  constructor(readonly serverId: string, reason: string) {
    super(`MCP server ${serverId} was not started: ${reason}`);
    this.name = "McpInstalledFilesError";
  }
}

export interface VerifiedMcpPackage {
  readonly root: string;
  readonly digest: string;
  readonly assertCurrent: () => void;
}

export async function assertInstalledMcpFilesIntact(
  home: string, serverId: string, config?: McpServerConfig, configPath = mcpSelectionPath(home), selected?: McpSelection,
): Promise<string | undefined> {
  return (await verifyInstalledMcpFiles(home, serverId, config, configPath, selected))?.root;
}

/**
 * Before an MCP server is launched: when the marketplace installed it with package files under `mcp/<id>/server`, those files
 * must hash to the tree its install record holds (the record is a home content trust input), read without following links.
 * Anything else in `mcp/<id>/` besides `server` and the host's own `sandbox` refuses too, since a launch could load it. A server
 * with no install record, or one installed without files, is vouched for by its configuration alone.
 */
export async function verifyInstalledMcpFiles(
  home: string, serverId: string, config?: McpServerConfig, configPath = mcpSelectionPath(home), selected?: McpSelection,
): Promise<VerifiedMcpPackage | undefined> {
  const root = join(home, "mcp");
  const selection = usesWindowsMcpSelection(configPath) ? selected ?? await readMcpSelection(configPath, config) : undefined;
  if (selection) {
    if (config && !selectedMcpPackageMatchesLaunch(selection, config)) {
      throw new McpInstalledFilesError(serverId, "the selected launch disagrees with its install record");
    }
    const record = selectedRecords(selection, configPath).find((candidate) => candidate.name === serverId);
    const payload = record?.hasFiles ? selection.packages[serverId]?.payload ?? record.name : undefined;
    await assertManagedLaunchMatches(root, config, payload);
    if (!record?.hasFiles) return;
    const installDir = join(root, payload ?? record.name);
    const digest = record.origin?.filesTree;
    if (typeof digest !== "string") throw new McpInstalledFilesError(serverId, "its install record has no file digest; reinstall it");
    await assertSelectedTree(serverId, installDir, digest);
    const assertCurrent = () => {
      assertSelectedTreeDigest(serverId, installDir, digest);
      assertSelectedTreeEntries(serverId, readdirSync(installDir));
    };
    return { root: installDir, digest, assertCurrent };
  }
  let installDir: string;
  try { installDir = join(root, assertSafeArtifactSlug(serverId)); }
  catch { return; }
  const serverFiles = join(installDir, SERVER_FILES_DIRECTORY);
  const recordsPath = join(home, "packages", HOST_PACKAGE_RECORDS.mcpInstalls);
  const input = await readAveHomeInput(recordsPath);
  if (input.status === "untrusted") {
    if (await exists(serverFiles)) throw new McpInstalledFilesError(serverId, "its install record is waiting for review in Settings > Permissions");
    return;
  }
  if (input.status === "absent") return;
  let records: McpRecord[];
  try { records = parseRecords(input.bytes.toString("utf8"), recordsPath); }
  catch (error) {
    throw new McpInstalledFilesError(serverId, `the MCP install record file ${recordsPath} is damaged (${(error as Error).message}). `
      + "Restore that file from a backup, or delete it and reinstall your marketplace MCP servers, then restart Ave");
  }
  const record = records.find((candidate) => candidate.name === serverId);
  if (!record?.hasFiles) return;
  const expected = record.origin?.filesTree ?? installing.get(serverId)?.origin?.filesTree;
  if (typeof expected !== "string") throw new McpInstalledFilesError(serverId, "its install record has no file digest; reinstall it");
  let names: string[];
  try { names = await readdir(installDir); }
  catch (error) {
    if (isMissingPathError(error)) throw new McpInstalledFilesError(serverId, "its installed files are missing; reinstall it");
    throw error;
  }
  for (const name of names) {
    if (name !== SERVER_FILES_DIRECTORY && name !== "sandbox") throw new McpInstalledFilesError(serverId, `unexpected ${name} in its install folder`);
  }
  let actual: string;
  try { actual = readAveHomeTreeDigestSync(serverFiles); }
  catch (error) { throw new McpInstalledFilesError(serverId, `its files cannot be verified (${(error as Error).message})`); }
  if (actual !== expected && actual !== installing.get(serverId)?.origin?.filesTree) throw new McpInstalledFilesError(serverId, "its files changed after install; reinstall it");
}

export interface InstalledMcpFolders {
  /** The package's own `$DATA_DIR`. */
  readonly data: string;
  /** Its verified program files on macOS and Linux. Windows starts them from {@link VerifiedMcpPackage}. */
  readonly program?: string;
}

/** The folders of a server the marketplace installed. The install record must describe the very start in `config`: a server added
 * by hand has none, also under the name of a package that is still recorded. */
export async function installedMcpFolders(home: string, config: McpServerConfig, selected?: McpSelection): Promise<InstalledMcpFolders | undefined> {
  if (config.transport !== "stdio") return;
  // `verifyInstalledMcpFiles` already bound a selected record to this launch.
  if (selected) return selected.packages[config.id] && { data: join(home, "mcp-data", assertSafeArtifactSlug(config.id)) };
  // No package has such an id, so a damaged record file does not concern this server.
  try { assertSafeArtifactSlug(config.id); }
  catch { return; }
  const recordsPath = legacyMcpRecordsPath(home);
  const input = await readAveHomeInput(recordsPath);
  const recorded = input.status === "trusted" ? parseRecords(input.bytes.toString("utf8"), recordsPath) : [];
  const dataDir = join(home, "mcp-data", config.id);
  const installDir = join(home, "mcp", config.id);
  // An update that rolls back starts the recorded package again while its own record is still pending.
  const record = [installing.get(config.id), recorded.find(({ name }) => name === config.id)].find(candidate => {
    if (!candidate) return false;
    const installed = mcpRuntimeConfig(candidate.name, candidate.runtime, { installDir, dataDir, nodePath: hostExecutable() });
    return installed.transport === "stdio" && isDeepStrictEqual([config.command, config.args ?? []], [installed.command, installed.args ?? []]);
  });
  return record && { data: dataDir, ...(record.hasFiles && process.platform !== "win32" ? { program: installDir } : {}) };
}

async function assertSelectedTree(serverId: string, installDir: string, expected: string | null | undefined): Promise<void> {
  assertSelectedTreeDigest(serverId, installDir, expected);
  assertSelectedTreeEntries(serverId, await readdir(installDir));
}

function assertSelectedTreeDigest(serverId: string, installDir: string, expected: string | null | undefined): void {
  if (typeof expected !== "string") throw new McpInstalledFilesError(serverId, "its install record has no file digest; reinstall it");
  let actual: string;
  try { actual = readAveHomeTreeDigestSync(join(installDir, SERVER_FILES_DIRECTORY)); }
  catch (error) { throw new McpInstalledFilesError(serverId, `its files cannot be verified (${(error as Error).message})`); }
  if (actual !== expected) throw new McpInstalledFilesError(serverId, "its files changed after install; reinstall it");
}

function assertSelectedTreeEntries(serverId: string, entries: readonly string[]): void {
  for (const name of entries) {
    if (name !== SERVER_FILES_DIRECTORY && name !== "sandbox") throw new McpInstalledFilesError(serverId, "unexpected file in its install folder");
  }
}

export function mcpInstallOrigins(recordsPath: string): OriginReader {
  return async () => (await readRecords(recordsPath)).flatMap((record) => (record.origin ? [{ kind: "mcp" as const, name: record.name, sourceId: record.origin.sourceId, commit: record.origin.commit }] : []));
}

export interface McpInstallerDeps {
  recordsPath: string;
  /** Server data lives under <dataRoot>/<name> and survives updates. */
  dataRoot: string;
  /** Extraction and directory swaps restore the previous artifact on failure. */
  files: {
    installDirFor(name: string): string;
    extractZipWithCommit<T>(name: string, zipBuffer: Buffer, commit: (installDir: string, files: string[]) => Promise<T>): Promise<{ result: T }>;
  };
  manager: {
    getConfigs(): Promise<ReadonlyArray<{ id: string }>>;
    getConfigPath(): string;
    /** Saves the config, then connects; a failed connection keeps the config and says why. */
    addConfig(config: McpServerConfig, transaction?: { replaceExisting?: boolean; afterSave?: () => Promise<void>; packageRevision?: McpPackageRevision; keepIsolation?: "on" | "both"; approve?: (saved: McpServerConfig) => { hostStartShown: boolean }; requested?: boolean }): Promise<{ connected: boolean; warning?: string }>;
    /** Resolves to the removed server's isolation choice; Off only while its definition is the `recorded` one. */
    removeConfig(id: string, recorded?: McpServerConfig, options?: { ended?: boolean }): Promise<boolean | undefined>;
    /** The governance decision `addConfig` applies, asked before anything is written. */
    validateConfig(config: McpServerConfig, pressed?: boolean): ValidationResult;
    /** How the definition would start and whether a press approves it, with the isolation choice that is kept. */
    reviewInstall(config: McpServerConfig, keepIsolation: "on" | "both" | undefined): Promise<Omit<McpServerReview, "shownBefore">>;
    serverLimitReached(config: McpServerConfig): number | null;
    policyFileRefuses(config: McpServerConfig): boolean;
    matchesInstallRecord(recorded: McpServerConfig): Promise<boolean>;
  };
  nodePath: string;
  now?: () => Date;
}

/** The same name from another source is another package and gets no choice; without a source only the stricter one is safe. */
function keptIsolation(previous: McpRecord | null, sourceId: string | undefined): "on" | "both" | undefined {
  if (!previous || previous.origin?.sourceId !== sourceId) return undefined;
  return sourceId === undefined ? "on" : "both";
}

/** Zip entries whose mode carries an execute bit: the artifact store writes files without their mode. */
function executableEntries(zipBuffer: Buffer): string[] {
  return new AdmZip(zipBuffer)
    .getEntries()
    .filter((entry) => !entry.isDirectory && ((entry.attr >>> 16) & 0o111) !== 0)
    .map((entry) => entry.entryName);
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if (isMissingPathError(error)) return false;
    throw error;
  }
}

/** `payload`: the folder a package's files were extracted to. */
/** Returns what the window said about the start; throws when the person did not approve this definition. */
type McpApproval = (saved: McpServerConfig, payload?: string) => { hostStartShown: boolean };

export class McpInstaller implements McpInstallerPort {
  private queue: Promise<unknown> = Promise.resolve();
  private readonly files: ReturnType<typeof bindAveHomeFiles>;
  private readonly configPath: string;

  constructor(private readonly deps: McpInstallerDeps) {
    this.configPath = deps.manager.getConfigPath();
    if (!this.configPath) throw new Error("MCP configuration path is required");
    this.files = bindAveHomeFiles(deps.recordsPath);
  }

  private serial<T>(run: () => Promise<T>): Promise<T> {
    return withInstalledStateMutation(() => {
      const next = this.queue.then(run, run);
      this.queue = next.catch(() => undefined);
      return next;
    });
  }

  private dataDir(name: string): string {
    return join(this.deps.dataRoot, assertSafeArtifactSlug(name));
  }

  private configFor(record: Pick<McpRecord, "name" | "runtime">, payload?: string): McpServerConfig {
    return mcpRuntimeConfig(record.name, record.runtime, {
      installDir: this.deps.files.installDirFor(payload ?? record.name),
      dataDir: this.dataDir(record.name),
      nodePath: this.deps.nodePath,
    });
  }

  /** Uses stored consent or reconstructs it from the recorded runtime; null for unowned servers. */
  async baseline(name: string): Promise<ConsentFingerprint | null> {
    const record = (await readRecords(this.deps.recordsPath, this.configPath)).find((item) => item.name === name);
    if (!record) return null;
    return record.consent ?? mcpConsent(record.runtime);
  }

  async review(name: string, runtime: McpRuntimeSpec, sourceId: string | null): Promise<McpServerReview> {
    const previous = (await readRecords(this.deps.recordsPath, this.configPath)).find((item) => item.name === name) ?? null;
    return {
      shownBefore: await this.runtimeOf(previous),
      ...await this.deps.manager.reviewInstall(this.configFor({ name, runtime }), keptIsolation(previous, sourceId ?? undefined)),
    };
  }

  private async runtimeOf(record: McpRecord | null): Promise<McpRuntimeSpec | null | undefined> {
    if (!record) return null;
    return await this.deps.manager.matchesInstallRecord(this.configFor(record)) ? record.runtime : undefined;
  }

  admit(name: string, runtime: McpRuntimeSpec, pressed = false): void {
    this.admitConfig(name, this.configFor({ name: assertSafeArtifactSlug(name), runtime }), pressed);
  }

  private admitConfig(name: string, config: McpServerConfig, pressed: boolean): void {
    const { manager } = this.deps;
    const decision = manager.validateConfig(config, pressed);
    if (!decision.valid) {
      const pressMissing = !pressed && manager.validateConfig(config, true).valid;
      const max = pressMissing ? null : manager.serverLimitReached(config);
      const detail = max !== null ? { reason: "server-limit" as const, max }
        : { reason: pressMissing ? "press-required" as const : manager.policyFileRefuses(config) ? "organization-policy" as const : "server-rules" as const };
      throw new MarketplaceError("PACKAGE_POLICY_BLOCKED", `MCP server ${name} may not be installed (layer ${decision.layer}): ${decision.reason}`, { detail });
    }
  }

  private async write(records: McpRecord[]): Promise<void> {
    const file: RecordFile = { version: 1, servers: records };
    await writeAuthorityFileAtomicAtPath(this.deps.recordsPath, `${JSON.stringify(file, null, 2)}\n`);
  }

  /** The record for `name`; PACKAGE_ID_CONFLICT when the MCP config holds a server by that name this installer did not install. */
  private async owned(name: string): Promise<{ records: McpRecord[]; current: McpRecord | null }> {
    const records = await readRecords(this.deps.recordsPath, this.configPath);
    const current = records.find((record) => record.name === name) ?? null;
    if (!current && (await this.deps.manager.getConfigs()).some((config) => config.id === name)) {
      throw new MarketplaceError("PACKAGE_ID_CONFLICT", `an MCP server named ${name} is already configured; remove it in MCP settings first`);
    }
    return { records, current };
  }

  /** Replace the config of `previous` with that of `record`; `restore` puts the previous one back. */
  private async swapConfig(
    previous: McpRecord | null,
    record: McpRecord,
    afterSave: () => Promise<void>,
    approve: McpApproval | undefined,
  ): Promise<{ warning: string | null; restore: () => Promise<void> }> {
    const next = this.configFor(record);
    const keepIsolation = keptIsolation(previous, record.origin?.sourceId);
    if (process.platform === "win32") {
      const added = await this.deps.manager.addConfig(next, { replaceExisting: previous !== null, keepIsolation, afterSave, approve, requested: approve !== undefined });
      return { warning: added.connected ? null : added.warning ?? "the server did not connect", restore: async () => {} };
    }
    const isolation = previous ? await this.deps.manager.removeConfig(previous.name, this.configFor(previous)) : undefined;
    const restore = async () => {
      if (previous) await this.deps.manager.addConfig(withIsolationChoice(this.configFor(previous), isolation));
    };
    try {
      const added = await this.deps.manager.addConfig(
        keepIsolation === "both" || keepIsolation === "on" && isolation ? withIsolationChoice(next, isolation) : next, { approve, requested: approve !== undefined });
      return { warning: added.connected ? null : added.warning ?? "the server did not connect", restore };
    } catch (error) {
      await restore();
      throw error;
    }
  }

  private async apply(records: McpRecord[], previous: McpRecord | null, record: McpRecord, zipBuffer: Buffer | null, press?: McpInstallPress): Promise<string | null> {
    assertAveHomeAcceptsInstalls();
    this.admit(record.name, record.runtime, press !== undefined);
    const outdated = () => new MarketplaceError("PLAN_EXPIRED", `${record.name} is no longer what the person approved`, { detail: { reason: "package-changed" } });
    if (press && !isDeepStrictEqual(record.runtime, press.definition)) throw outdated();
    // The press covers only a change the window showed against what is really installed.
    const before = press && await this.runtimeOf(previous);
    const approve: McpApproval | undefined = press && before !== undefined && isDeepStrictEqual(before, press.shownBefore) ? (saved, payload) => {
      const { sandboxEnabled: _isolation, ...definition } = saved;
      if (userServerFingerprint(definition) !== userServerFingerprint(this.configFor({ name: record.name, runtime: press.definition }, payload))) {
        throw outdated();
      }
      return { hostStartShown: press.hostStartShown };
    } : undefined;
    const dataDir = this.dataDir(record.name);
    const createdDataDir = !(await exists(dataDir));
    await this.files.mkdir(dataDir, { recursive: true });
    try {
      return await this.register(records, previous, record, zipBuffer, press !== undefined, approve);
    } catch (error) {
      // Remove data only after a failed first install; pre-existing data belongs to the server.
      if (createdDataDir && !(error instanceof WindowsAveHomeDaclRefusedError)) {
        await removeMarketplacePath(dataDir, async () => !(await readRecords(this.deps.recordsPath, this.configPath)).some(({ name }) => name === record.name));
      }
      throw error;
    }
  }

  private async register(records: McpRecord[], previous: McpRecord | null, record: McpRecord, zipBuffer: Buffer | null, pressed: boolean, approve: McpApproval | undefined): Promise<string | null> {
    if (usesWindowsMcpSelection(this.configPath)) {
      const publish = async (payload?: string) => {
        const config = this.configFor(record, payload);
        // The files lie in a folder of their own, which no policy could name before.
        if (payload) this.admitConfig(record.name, config, pressed);
        const revision = { record, payload };
        const result = await this.deps.manager.addConfig(config, {
          replaceExisting: previous !== null,
          keepIsolation: keptIsolation(previous, record.origin?.sourceId),
          packageRevision: { ...revision, launchFingerprint: mcpPackageLaunchFingerprint(config, revision) },
          approve: approve && ((saved) => approve(saved, payload)),
          requested: approve !== undefined,
        });
        return result.connected ? null : result.warning ?? "the server did not connect";
      };
      if (!zipBuffer) return publish();
      const payload = `${MCP_PAYLOAD_PREFIX}${randomUUID()}`;
      // Extraction completes at an unselected generation path. The config replacement is the only selection.
      const { result } = await this.deps.files.extractZipWithCommit(payload, zipBuffer, async (installDir) => {
        await assertSelectedTree(record.name, installDir, record.origin?.filesTree);
        return publish(payload);
      });
      return result;
    }
    const next = records.filter((item) => item.name !== record.name).concat(record);
    const register = async (): Promise<string | null> => {
      installing.set(record.name, record);
      let swapped: Awaited<ReturnType<McpInstaller["swapConfig"]>>;
      try { swapped = await this.swapConfig(previous, record, () => this.write(next), approve); }
      finally { installing.delete(record.name); }
      if (process.platform === "win32") return swapped.warning;
      try {
        await this.write(next);
      } catch (error) {
        await this.deps.manager.removeConfig(record.name);
        await swapped.restore();
        throw error;
      }
      return swapped.warning;
    };
    if (zipBuffer) {
      const executables = executableEntries(zipBuffer);
      const { result } = await this.deps.files.extractZipWithCommit(record.name, zipBuffer, async (installDir, files) => {
        // Apply archive mode bits only to the named extracted file inside the install directory.
        const extracted = new Set(files);
        for (const entry of executables) {
          const target = resolve(installDir, entry);
          if (!extracted.has(entry) || !isResolvedPathWithin(installDir, target)) {
            throw new Error(`MCP server ${record.name}: executable zip entry ${JSON.stringify(entry)} was not extracted as named`);
          }
          await this.files.chmod(target, 0o755);
        }
        return register();
      });
      return result;
    }
    const connectionWarning = await register();
    if (previous?.hasFiles) {
      const oldFiles = this.deps.files.installDirFor(record.name);
      await removeMarketplacePath(oldFiles, async () => !(await readRecords(this.deps.recordsPath, this.configPath)).some(({ name, hasFiles }) => name === record.name && hasFiles));
    }
    return connectionWarning;
  }

  list(): Promise<InstalledRecord[]> {
    return readRecords(this.deps.recordsPath, this.configPath).then((records) =>
      records.map((record) => ({
        kind: "mcp" as const,
        name: record.name,
        version: record.version,
        sourceId: record.origin?.sourceId ?? null,
        originCommit: record.origin?.commit ?? null,
      })),
    );
  }

  install(resolved: ResolvedMcpServer, options: { switchSource: boolean; press?: McpInstallPress }): Promise<{ action: InstallAction; connectionWarning: string | null }> {
    return this.serial(async () => {
      const { plan } = resolved;
      const { records, current } = await this.owned(plan.name);
      const action = classifyInstall(
        plan,
        current ? { kind: "mcp", name: current.name, version: current.version, sourceId: current.origin?.sourceId ?? null } : null,
        { switchSource: options.switchSource },
      );
      const record: McpRecord = {
        name: plan.name,
        version: plan.version,
        runtime: resolved.runtime,
        hasFiles: resolved.packageFiles !== null,
        // Future updates compare against the command the user accepted.
        consent: mcpConsent(resolved.runtime),
        origin: {
          sourceId: plan.sourceId,
          sourceOrigin: plan.sourceOrigin,
          commit: plan.snapshotCommit,
          packagePath: plan.packagePath,
          from: resolved.from,
          filesDigest: resolved.packageFiles?.digest ?? null,
          filesTree: resolved.packageFiles ? mcpServerFilesTree(resolved.packageFiles.zipBuffer) : null,
          installedAt: (this.deps.now?.() ?? new Date()).toISOString(),
        },
      };
      const connectionWarning = await this.apply(records, current, record, resolved.packageFiles?.zipBuffer ?? null, options.press);
      return { action, connectionWarning };
    });
  }

  installUnbound(name: string, runtime: McpRuntimeSpec, press?: McpInstallPress): Promise<{ connectionWarning: string | null }> {
    return this.serial(async () => {
      const { records, current } = await this.owned(assertSafeArtifactSlug(name));
      if (current?.origin) {
        throw new MarketplaceError("PACKAGE_ID_CONFLICT", `MCP server ${name} is installed from ${current.origin.sourceId}; uninstall it first`);
      }
      return { connectionWarning: await this.apply(records, current, { name, version: null, runtime, hasFiles: false, origin: null }, null, press) };
    });
  }

  uninstall(name: string, options: { removeData: boolean }): Promise<{ keptDataDir: string | null }> {
    return this.serial(async () => {
      const records = await readRecords(this.deps.recordsPath, this.configPath);
      const current = records.find((record) => record.name === name);
      if (!current) throw new MarketplaceError("PACKAGE_ID_CONFLICT", `MCP server ${name} was not installed from the marketplace`);
      const isolation = await this.deps.manager.removeConfig(name, this.configFor(current), { ended: true });
      if (usesWindowsMcpSelection(this.configPath)) {
        const dataDir = this.dataDir(name);
        if (options.removeData) {
          await removeMarketplacePath(dataDir, async () => !(await readRecords(this.deps.recordsPath, this.configPath)).some((record) => record.name === name)).catch(() => undefined);
        }
        return { keptDataDir: await exists(dataDir) ? dataDir : null };
      }
      try {
        await this.write(records.filter((record) => record !== current));
      } catch (error) {
        // The record still says installed, so the server keeps its config too.
        await this.deps.manager.addConfig(withIsolationChoice(this.configFor(current), isolation));
        throw error;
      }
      if (current.hasFiles) {
        const target = this.deps.files.installDirFor(name);
        await removeMarketplacePath(target, async () => !(await readRecords(this.deps.recordsPath, this.configPath)).some((record) => record.name === name));
      }
      const dataDir = this.dataDir(name);
      if (options.removeData) {
        await removeMarketplacePath(dataDir, async () => !(await readRecords(this.deps.recordsPath, this.configPath)).some((record) => record.name === name));
        return { keptDataDir: null };
      }
      return { keptDataDir: (await exists(dataDir)) ? dataDir : null };
    });
  }
}
