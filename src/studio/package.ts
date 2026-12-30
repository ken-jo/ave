import AdmZip from "adm-zip";
import { randomUUID } from "node:crypto";
import { lstat } from "node:fs/promises";
import { basename, dirname, win32 } from "node:path";
import { canonicalStringify } from "../shared/canonical-json.js";
import { queryDosDevice } from "../main/windows-paths/path-kind-launcher.js";
import { createNodeFolderFs, type FolderStat } from "../marketplace/sources/folder-fs.js";
import { FolderTree, isSkippedFolderEntry } from "../marketplace/sources/folder-tree.js";
import { buildAgentPluginPackageRecord } from "../marketplace/sources/agent-plugin-package-record.js";
import { isWindowsVolumeDevice, normalizeFolderPath, requireLocalFolder, resolveFolderRoot, resolveWindowsStudioSelection, splitFolderPath, windowsSubstTarget } from "../marketplace/net/source-input.js";
import { checkContentFiles } from "../marketplace/content/rules.js";
import { agentPluginDiagnosticMessage, deriveAgentPluginComponents, discoverAgentPluginComponents, toMcpDiscoveryDiagnostic } from "../marketplace/content/agent-plugin-components.js";
import { AVE_EXTENSION_NAMESPACE } from "../plugins/public-contract.js";
import { localAgentPluginVersion, parseAgentPluginManifest } from "../plugins/agent-plugin-manifest.js";
import { validateDescriptorText, validatePortableFolderDescriptor } from "../marketplace/catalog/validate.js";
import { parseStrictJson } from "../marketplace/catalog/strict-json.js";
import { MARKETPLACE_DESCRIPTOR_FILE, type PackageDescriptor } from "../marketplace/catalog/types.js";
import { parsePortableMcp } from "../mcp/portable-mcp.js";
import { treeDigest } from "../marketplace/resolve/plugin-ladder.js";
import { isAgentPluginComponentEntry, type AgentPluginFolderEvidence } from "../marketplace/content/agent-plugin-folder-evidence.js";
import { PackageEntryIndex } from "../marketplace/content/package-entry-index.js";
import { sanitizeZipEntryPath } from "../plugins/zip-entry-path.js";
import type { AgentPluginFile } from "../marketplace/content/agent-plugin-components.js";
import { parseHookConfig } from "#hooks/hook-config";
import { exportLegacyHooks, exportPlaceholder } from "../hooks/hook-import-export.js";
import { StudioCaptureError, type StudioDiagnostic } from "../shared/plugin-studio.js";
import { ConfirmationRequiredError } from "../marketplace/errors.js";
import { containsStoredCredential } from "../mcp/studio-credential-guard.js";
import { checkStudioEntryPathLimits, readStudioArchiveEntries } from "./archive.js";

const MAX_FILES = 257;
const MAX_BYTES = 8 * 1024 * 1024 + 256 * 1024;

export function studioFileText(data: Buffer): string | null {
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(data);
    return /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/u.test(text) ? null : text;
  } catch { return null; }
}

function safePath(path: string): string {
  if (!path || path.startsWith("/") || path.includes("\\") || path.includes("\0")
    || path.split("/").some((part) => !part || part === "." || part === "..")) {
    throw new Error(`Invalid package file path: ${path}`);
  }
  return path;
}

function pretty(value: unknown): Buffer { return Buffer.from(`${JSON.stringify(value, null, 2)}\n`); }

function studioDescriptor(files: readonly AgentPluginFile[], local?: { treeSha256: string; components: ReturnType<typeof deriveAgentPluginComponents> }): PackageDescriptor {
  const manifestBytes = files.find((file) => file.path === "plugin.json")?.data;
  if (!manifestBytes) throw new Error("plugin.json is missing");
  const manifest = parseAgentPluginManifest(manifestBytes);
  const version = local ? localAgentPluginVersion(manifest.version, local.treeSha256) : manifest.version;
  if (version === undefined) throw new Error("plugin.json needs a version for an authored descriptor");
  const components = local ? local.components : deriveAgentPluginComponents(files, { version, publisher: true });
  const descriptor: PackageDescriptor = {
    schemaVersion: 2, kind: "agent-plugin", name: manifest.name,
    version,
    minAppVersion: manifest.extensions?.[AVE_EXTENSION_NAMESPACE]?.requires?.minAppVersion ?? "0.13.0",
    ...(manifest.description?.trim() ? { description: manifest.description.slice(0, 1000) } : {}),
    payload: { manifest: "plugin.json", components },
  };
  const checked = !local
    ? validateDescriptorText(JSON.stringify(descriptor), { direct: true })
    : validatePortableFolderDescriptor(descriptor);
  if (!checked.ok) throw new Error(checked.error);
  return checked.value;
}

function projection(files: readonly AgentPluginFile[]): AgentPluginFile[] {
  const map = new Map(files.map((file) => [file.path, file.data]));
  const manifest = parseStrictJson(map.get("plugin.json")!.toString("utf8")) as Record<string, unknown>;
  const projected: AgentPluginFile[] = [{ path: ".claude-plugin/plugin.json", data: pretty(Object.fromEntries(
    ["name", "version", "description", "author"].filter((key) => manifest[key] !== undefined).map((key) => [key, manifest[key]]),
  )) }];
  for (const file of files) {
    const prompt = /^ai\.agent-connector\.ave\/prompts\/([a-z][a-z0-9-]*)\.md$/u.exec(file.path);
    if (prompt) {
      const text = file.data.toString("utf8");
      const front = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/u.exec(text);
      if (/\bkind:\s*template\b/u.test(front?.[1] ?? "")) {
        const description = /^description:\s*(.*)$/mu.exec(front?.[1] ?? "")?.[1] ?? "";
        const hint = /^argumentHint:\s*(.*)$/mu.exec(front?.[1] ?? "")?.[1];
        const header = `---\ndescription: ${description}\n${hint ? `argument-hint: ${hint}\n` : ""}---\n`;
        projected.push({ path: `commands/${prompt[1]}.md`, data: Buffer.from(`${header}${text.slice(front?.[0].length ?? 0).replaceAll("{args}", "$ARGUMENTS")}`) });
      }
    }
    const agent = /^ai\.agent-connector\.ave\/agents\/([a-z][a-z0-9-]*)\/AGENTS\.md$/u.exec(file.path);
    if (agent) projected.push({ path: `agents/${agent[1]}.md`, data: Buffer.from(file.data) });
  }
  const mcp = map.get("mcp.json");
  if (mcp) {
    const document = parsePortableMcp(mcp);
    const servers: Record<string, unknown> = {};
    for (const [name, server] of Object.entries(document.mcpServers)) {
      const converted = { ...server } as Record<string, unknown>;
      delete converted.type;
      if (server.type === "stdio") {
        converted.command = server.command.startsWith("./") ? `\${CLAUDE_PLUGIN_ROOT}/${server.command.slice(2)}` : server.command;
        if (server.args) converted.args = server.args.map(exportPlaceholder);
        if (server.env) converted.env = Object.fromEntries(Object.entries(server.env).map(([key, value]) => [key, exportPlaceholder(value)]));
      }
      servers[name] = converted;
    }
    projected.push({ path: ".mcp.json", data: pretty({ mcpServers: servers }) });
  }
  const hooks = map.get("ai.agent-connector.ave/hooks.json");
  if (hooks) {
    const parsed = parseHookConfig(parseStrictJson(hooks.toString("utf8")), { bundled: true });
    if (parsed.errors.length || parsed.warnings.length) throw new Error(`Studio hook export is invalid: ${[...parsed.errors, ...parsed.warnings].join("; ")}`);
    const legacy = exportLegacyHooks(parsed.entries);
    projected.push({ path: "hooks/hooks.json", data: pretty({ hooks: legacy.hooks }) });
    projected.push({ path: "hooks/PROTOCOL.md", data: Buffer.from(`${legacy.notice}\n`) });
  }
  return projected;
}

export function assertNoStoredCredentials(files: readonly AgentPluginFile[], storedCredentials: readonly string[]): void {
  if (!storedCredentials.some(Boolean)) return;
  for (const file of files) {
    const text = file.data.toString("utf8");
    for (const credential of storedCredentials) {
      if (credential && (file.data.includes(Buffer.from(credential)) || containsStoredCredential(text, credential))) {
        throw new Error(`Package contains a stored credential in ${file.path}`);
      }
    }
    if (!file.path.endsWith(".json")) continue;
    const decoded = parseStrictJson(text);
    if (storedCredentials.some((credential) => containsStoredCredential(decoded, credential))) {
      throw new Error(`Studio cannot export a stored credential in ${file.path}`);
    }
  }
}

export function studioExportFiles(files: readonly AgentPluginFile[], legacyProjection: boolean,
  storedCredentials: readonly string[]): AgentPluginFile[] {
  checkContentFiles("agent-plugin", files);
  const descriptor = studioDescriptor(files);
  const output = [...files, { path: MARKETPLACE_DESCRIPTOR_FILE, data: pretty(descriptor) }];
  const exported = legacyProjection ? [...output, ...projection(files)] : output;
  for (const file of exported) checkStudioEntryPathLimits(file.path);
  assertNoStoredCredentials(exported, storedCredentials);
  return exported;
}

export function studioZip(files: readonly AgentPluginFile[]): Buffer {
  const zip = new AdmZip();
  for (const file of files) {
    const path = safePath(checkStudioEntryPathLimits(file.path));
    zip.addFile(path, file.data, "", file.executable === true ? 0o755 : 0o644);
  }
  return zip.toBuffer();
}

export async function openStudioFolder(path: string, selected: { dev: bigint; ino: bigint }): Promise<FolderTree> {
  const platform = process.platform;
  if (platform === "win32") throw new Error("Windows Studio folders require ordinary capture");
  const fs = createNodeFolderFs({ platform, queryDosDevice, proveWindowsKind: true });
  const root = await resolveFolderRoot(path, platform, fs, false, { rejectRootLink: true });
  if (root.dev !== selected.dev || root.ino !== selected.ino) throw new Error("Selected package folder changed before it was read");
  return new FolderTree({ fs, platform, root, readAt: new Date().toISOString(),
    limits: { maxFiles: MAX_FILES, maxBytes: MAX_BYTES }, networkConsented: false, rejectLinks: true });
}

/** Windows selections bind drive mappings once and are classified before the first path access. */
async function bindStudioPath(entered: string) {
  const platform = process.platform;
  const bindings = new Map<string, string | null>();
  const windowsBindings = () => [...bindings].map(([drive, mapping]) => `${drive}${mapping ?? ""}`);
  const boundQuery = async (drive: string) => {
    if (!bindings.has(drive)) bindings.set(drive, await queryDosDevice(drive));
    return bindings.get(drive) ?? null;
  };
  const fs = { ...createNodeFolderFs({ platform, studioWindows: true, queryDosDevice: boundQuery }), proveWindowsVolume: true };
  const path = normalizeFolderPath(entered, platform, "");
  // Classify both spellings using one binding snapshot.
  const backingPath = (candidate: ReturnType<typeof splitFolderPath>) => {
    let resolved = candidate;
    const seen = new Set<string>();
    while (true) {
      const drive = resolved.root.slice(0, 2).toUpperCase();
      const mapping = bindings.get(drive);
      const target = mapping && windowsSubstTarget(mapping);
      if (!target) return resolved;
      if (seen.has(drive)) throw new StudioCaptureError("capture-drive-changed", "Selected package drive mapping contains a loop");
      seen.add(drive);
      const prefix = splitFolderPath(normalizeFolderPath(target.drive + (target.prefix || "\\"), platform, ""), platform);
      resolved = { root: prefix.root, segments: [...prefix.segments, ...resolved.segments] };
    }
  };
  const checkBindings = async () => {
    let changed = false;
    for (const [drive, mapping] of bindings) {
      const matches = await queryDosDevice(drive).then(current => current === mapping, () => false);
      if (!matches) changed = true;
    }
    if (changed) throw new StudioCaptureError("capture-drive-changed", "Selected package drive mapping changed");
  };
  await requireLocalStudioFolder(path, platform, fs, path);
  const backing = backingPath(splitFolderPath(path, platform));
  const backingName = backing.root + backing.segments.join("\\");
  await requireLocalStudioFolder(backingName, platform, fs, path);
  const mapping = bindings.get(backing.root.slice(0, 2));
  if (mapping && isWindowsVolumeDevice(mapping)) {
    await checkBindings();
    const { statWindowsFolderEntry } = await import("../main/windows-folder-capture.js");
    // A missing leaf attests that the helper reached the local volume without needing an entry ID.
    await statWindowsFolderEntry(`${backing.root}.ave-volume-${randomUUID()}`, windowsBindings()).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    });
  }
  return { fs, path, backingName, backingPath, platform, windowsBindings, checkBindings, boundQuery };
}

async function requireLocalStudioFolder(...args: Parameters<typeof requireLocalFolder>): Promise<void> {
  try {
    await requireLocalFolder(...args);
  } catch (error) {
    if (error instanceof ConfirmationRequiredError) {
      throw new StudioCaptureError("capture-remote-target", "Selected package is on a network location", { cause: error });
    }
    throw error;
  }
}

function studioFolder({ fs, platform, backingName, backingPath, checkBindings }: Awaited<ReturnType<typeof bindStudioPath>>,
  selected: Awaited<ReturnType<typeof resolveWindowsStudioSelection>>, rejectLinks = false) {
  const root = { path: selected.path, dev: selected.stat.dev, ino: selected.stat.ino, ancestors: selected.chain };
  const recheckSelection = async () => {
    const current = await resolveWindowsStudioSelection(backingName, fs).catch((error: unknown) => {
      if (error instanceof StudioCaptureError) throw error;
      throw new StudioCaptureError("capture-stale-object", "Selected package folder changed during capture", { cause: error });
    });
    if (current.path !== selected.path || current.stat.kind !== "directory" || current.chain.length !== selected.chain.length ||
      [...current.chain, current.stat].some((stat, index) => {
        const original = selected.chain[index] ?? selected.stat;
        return stat.dev !== original.dev || stat.ino !== original.ino;
      })) throw new StudioCaptureError("capture-stale-object", "Selected package folder changed during capture");
  };
  return new FolderTree({ fs, platform, root, readAt: new Date().toISOString(),
    limits: { maxFiles: MAX_FILES, maxBytes: MAX_BYTES }, networkConsented: false, rejectLinks,
    studioWindows: { backingPath, admittedPath: backingName, recheckSelection, checkBindings } });
}

export async function openWindowsStudioFolder(path: string, { rejectLinks = false } = {}): Promise<FolderTree> {
  const binding = await bindStudioPath(path);
  await binding.checkBindings();
  const selected = await resolveWindowsStudioSelection(binding.backingName, binding.fs);
  if (selected.stat.kind !== "directory") throw new Error("Select a package directory");
  return studioFolder(binding, selected, rejectLinks);
}

/** Install preview applies the metadata exclusion to the entered name and the held handle's on-disk name. */
function requireWindowsPackageName(path: string, held: { name: string }): void {
  if (isSkippedFolderEntry(win32.basename(path)) || isSkippedFolderEntry(held.name)) {
    throw new StudioCaptureError("capture-metadata-file", "Selected package file is filesystem metadata");
  }
}

export interface StudioSelection {
  path: string;
  stat: FolderStat;
  openFolder(): Promise<FolderTree>;
  readZip(maxBytes: number): Promise<Buffer>;
}

async function captureStudioFolder<T>(
  binding: Awaited<ReturnType<typeof bindStudioPath>>,
  capture: (selection: StudioSelection) => Promise<T>,
  nativeFailure?: { error: unknown },
): Promise<T> {
  const selected = await resolveWindowsStudioSelection(binding.backingName, binding.fs).catch((error: unknown) => {
    throw nativeFailure ? nativeFailure.error : error;
  });
  if (selected.stat.kind !== "directory") {
    throw nativeFailure ? nativeFailure.error : new Error("Select a package directory or zip file");
  }
  const tree = studioFolder(binding, selected);
  const result = await capture({
    path: selected.path, stat: selected.stat,
    openFolder: async () => tree,
    readZip: async () => { throw new Error("Select a ZIP file"); },
  });
  await tree.finishStudioCapture();
  return result;
}

/** ZIP capture holds the selected object without delete sharing; `strictZip` adds install preview's metadata-name rule. */
export async function withStudioSelection<T>(entered: string, capture: (selection: StudioSelection) => Promise<T>, { strictZip = false } = {}): Promise<T> {
  const binding = await bindStudioPath(entered);
  const { path, windowsBindings, checkBindings, platform, boundQuery } = binding;
  await checkBindings();
  if (!win32.basename(path).toLowerCase().endsWith(".zip")) return captureStudioFolder(binding, capture);

  const { statWindowsFolderEntry, holdWindowsFolderSelection } = await import("../main/windows-folder-capture.js");
  // A guarded lookup of an absent child can identify a directory without listing
  // its parents or requiring a file ID for the directory itself.
  const child = win32.join(path, `.ave-selection-${randomUUID()}`);
  const missingChild = await statWindowsFolderEntry(child, windowsBindings()).then(
    () => null,
    (error: unknown) => (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT" ? { error } : null,
  );
  if (missingChild) {
    await checkBindings();
    return captureStudioFolder(binding, capture, missingChild);
  }

  // Regular ZIPs can be held even when an ancestor cannot be listed.
  let held: Awaited<ReturnType<typeof holdWindowsFolderSelection>>;
  try {
    held = await holdWindowsFolderSelection(path, windowsBindings());
  } catch (error) {
    await checkBindings();
    return captureStudioFolder(binding, capture, { error });
  }
  const pinned = createNodeFolderFs({ platform, proveWindowsKind: true, windowsBindings, queryDosDevice: boundQuery });
  let result: T;
  try {
    const { stat } = held;
    if (stat.kind === "directory") {
      await held.finish();
      await checkBindings();
      return await captureStudioFolder(binding, capture);
    }
    if (stat.kind !== "file") throw new StudioCaptureError("capture-stale-object", "Selected package path contains a reparse point");
    result = await capture({
      path, stat,
      openFolder: async () => { throw new StudioCaptureError("capture-stale-object", "Selected ZIP changed during admission"); },
      async readZip(maxBytes) {
        await checkBindings();
        if (strictZip) requireWindowsPackageName(path, held);
        if (stat.ino === 0n) return held.readFile(maxBytes);
        if (!pinned.readPinnedFile) throw new Error("Windows file capture requires the pinned reader");
        return pinned.readPinnedFile(path, stat, maxBytes);
      },
    });
    await held.finish();
  } finally {
    await held.close();
  }
  // Bytes stay pinned to the admitted volume handles during capture. A drive
  // rebind after its last sample cannot redirect the bytes already read.
  await checkBindings();
  return result;
}

function isLegacyProjection(path: string): boolean {
  return /^\.(?:claude|codex)-plugin\//u.test(path) || path === ".mcp.json" || /^(?:commands|agents|hooks)\//u.test(path);
}

async function readStudioArchive(path: string, selected: { dev: bigint; ino: bigint; size: bigint }) {
  if (selected.size > MAX_BYTES) throw new Error("Archive exceeds package byte limit");
  const parent = dirname(path);
  const folder = await openStudioFolder(parent, await lstat(parent, { bigint: true }));
  return studioArchiveCapture(await folder.readSelectedFile(basename(path), selected, MAX_BYTES));
}

async function readSelectedStudioArchive(selection: StudioSelection) {
  if (selection.stat.size > MAX_BYTES) throw new Error("Archive exceeds package byte limit");
  const bytes = await selection.readZip(MAX_BYTES);
  if (bytes.length > MAX_BYTES) throw new Error("Archive exceeds package byte limit");
  return studioArchiveCapture(bytes);
}

function studioArchiveCapture(bytes: Buffer) {
  const entries = readStudioArchiveEntries(bytes);
  const index = new PackageEntryIndex();
  const files: AgentPluginFile[] = [];
  const evidence: AgentPluginFolderEvidence = { directories: [], omissions: [] };
  let size = 0;
  for (const entry of entries) {
    const entryPath = sanitizeZipEntryPath("package", entry.entryName);
    if (!entryPath) throw new Error("Invalid package archive entry");
    const unixType = entry.attr >>> 16 & 0o170000;
    const expectedType = entry.isDirectory ? 0o040000 : 0o100000;
    if (unixType !== 0 && unixType !== expectedType) throw new Error("Archive contains an unsupported member kind");
    index.add(entryPath, entry.isDirectory ? "directory" : "file");
    if (entry.isDirectory) {
      if (entryPath === MARKETPLACE_DESCRIPTOR_FILE) throw new Error("Package descriptor is not a regular file");
      if (isAgentPluginComponentEntry(entryPath)) evidence.directories.push(entryPath);
      if (evidence.directories.length > MAX_FILES) throw new Error("Archive exceeds component directory limit");
      continue;
    }
    if (isLegacyProjection(entryPath)) continue;
    const declaredSize = entry.header.size;
    if (!Number.isSafeInteger(declaredSize) || declaredSize < 0 || files.length >= MAX_FILES || size + declaredSize > MAX_BYTES) {
      throw new Error("Archive exceeds file or byte limit");
    }
    const data = entry.getData();
    if (data.length !== declaredSize) throw new Error("Archive member size differs from its header");
    size += data.length;
    const executable = (entry.attr >>> 16 & 0o111) !== 0;
    files.push({ path: entryPath, data, ...(executable ? { executable } : {}) });
  }
  return { files, evidence };
}

/** Only host-selected paths may reach this reader, never plugin-frame input. */
export async function readLocalAgentPlugin(path: string) {
  if (process.platform === "win32") return withStudioSelection(path, readWindowsAgentPlugin, { strictZip: true });
  const stat = await lstat(path, { bigint: true });
  if (stat.isSymbolicLink()) throw new Error("A package file cannot be a symbolic link");
  if (stat.isDirectory()) return folderAgentPlugin(await openStudioFolder(path, stat));
  if (!stat.isFile() || !basename(path).toLowerCase().endsWith(".zip")) throw new Error("Select a package directory or zip file");
  return archiveAgentPlugin(await readStudioArchive(path, stat));
}

async function readWindowsAgentPlugin(selection: StudioSelection) {
  const { path, stat } = selection;
  if (stat.kind === "link") throw new Error("A package file cannot be a symbolic link");
  if (stat.kind === "directory") return folderAgentPlugin(await selection.openFolder());
  if (stat.kind !== "file" || !basename(path).toLowerCase().endsWith(".zip")) throw new Error("Select a package directory or zip file");
  return archiveAgentPlugin(await readSelectedStudioArchive(selection));
}

async function folderAgentPlugin(folder: FolderTree) {
  const capture = await folder.readAgentPluginPackage("");
  let descriptor: PackageDescriptor | null = null;
  if (capture.descriptor) {
    const checked = validateDescriptorText(capture.descriptor.data.toString("utf8"), { direct: true });
    if (!checked.ok) throw new Error(checked.error);
    descriptor = checked.value;
    if (descriptor.kind !== "agent-plugin") throw new Error("Selected file is not an agent plugin");
  }
  const record = buildAgentPluginPackageRecord({ ...capture, files: capture.files.filter(({ path }) => !isLegacyProjection(path)) },
    descriptor, folder.studioFolderEvidence ? "studio-windows" : "studio");
  const bySubject = new Map(record.mcpDiagnostics.map(item => [item.subject, item]));
  const diagnostics = [...record.diagnostics, ...record.ignoredManifestFields].map(({ subject, message }): StudioDiagnostic => {
    const mcpDiagnostic = bySubject.get(subject);
    return { group: "lost", path: subject, message, ...(mcpDiagnostic ? { mcpDiagnostic } : {}) };
  });
  return { record, files: record.installFiles(), descriptor: record.descriptor(), treeDigest: record.installDigest,
    declaredMinimum: record.declaredMinimum, diagnostics, evidence: capture.evidence };
}

function archiveAgentPlugin(capture: { files: AgentPluginFile[]; evidence: AgentPluginFolderEvidence }) {
  const descriptorBytes = capture.files.find((file) => file.path === MARKETPLACE_DESCRIPTOR_FILE)?.data;
  const files = capture.files.filter((file) => file.path !== MARKETPLACE_DESCRIPTOR_FILE && !isLegacyProjection(file.path));
  checkContentFiles("agent-plugin", files, { localAgentPlugin: !descriptorBytes });
  const digest = treeDigest(files.map((file) => ({ ...file, executable: file.executable === true })));
  const diagnostics: StudioDiagnostic[] = [];
  let descriptor: PackageDescriptor;
  if (descriptorBytes) {
    const checked = validateDescriptorText(descriptorBytes.toString("utf8"), { direct: true });
    if (!checked.ok) throw new Error(checked.error);
    descriptor = checked.value;
    if (descriptor.kind !== "agent-plugin") throw new Error("Selected file is not an agent plugin");
    const components = deriveAgentPluginComponents(files, {
      name: descriptor.name, version: descriptor.version, minAppVersion: descriptor.minAppVersion,
      requirePublishedMetadata: false,
    }, capture.evidence);
    if (canonicalStringify(descriptor.payload.components) !== canonicalStringify(components)) throw new Error("Package descriptor components differ from the files");
  } else {
    const discovery = discoverAgentPluginComponents(files, { localTreeSha256: digest }, capture.evidence);
    descriptor = studioDescriptor(files, { treeSha256: digest, components: discovery.components });
    for (const item of discovery.diagnostics) {
      const mcpDiagnostic = toMcpDiscoveryDiagnostic(item);
      diagnostics.push({ group: "lost", path: item.subject, message: agentPluginDiagnosticMessage(item),
        ...(mcpDiagnostic ? { mcpDiagnostic } : {}) });
    }
  }
  const manifestFile = files.find((file) => file.path === "plugin.json");
  if (!manifestFile) throw new Error("plugin.json is missing");
  const manifest = parseAgentPluginManifest(manifestFile.data, {
    onIgnoredField: (path, message) => diagnostics.push({ group: "lost", path, message }),
  });
  const declaredMinimum = descriptorBytes ? descriptor.minAppVersion : manifest.extensions?.[AVE_EXTENSION_NAMESPACE]?.requires?.minAppVersion ?? null;
  return { record: null, files, descriptor, treeDigest: digest, declaredMinimum, diagnostics, evidence: capture.evidence };
}
