import AdmZip from "adm-zip";
import { constants, type BigIntStats } from "node:fs";
import { lstat, open, readlink, realpath } from "node:fs/promises";
import { basename, posix, win32 } from "node:path";
import { canonicalStringify } from "../shared/canonical-json.js";
import { holdWindowsFolderSelection, queryDosDevice } from "../main/windows-path-kind-launcher.js";
import { createNodeFolderFs, nodeFolderStat, readBoundedFolderFile, type FolderStat } from "../marketplace/sources/folder-fs.js";
import { FolderTree, isSkippedFolderEntry } from "../marketplace/sources/folder-tree.js";
import { type FolderRoot, isNetworkLinkText, MAX_LINKS_PER_RESOLUTION, normalizeFolderPath, requireLocalFolder, resolveFolderRoot, windowsSubstTarget } from "../marketplace/net/source-input.js";
import { checkContentFiles } from "../marketplace/content/rules.js";
import { agentPluginDiagnosticMessage, deriveAgentPluginComponents, discoverAgentPluginComponents } from "../marketplace/content/agent-plugin-components.js";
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
import { ConfirmationRequiredError, MarketplaceError } from "../marketplace/errors.js";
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

function assertNoStoredCredentials(files: readonly AgentPluginFile[], storedCredentials: readonly string[]): void {
  if (!storedCredentials.some(Boolean)) return;
  for (const file of files) {
    const text = file.data.toString("utf8");
    for (const credential of storedCredentials) {
      if (credential && (file.data.includes(Buffer.from(credential)) || containsStoredCredential(text, credential))) {
        throw new Error(`Studio cannot export a stored credential in ${file.path}`);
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

async function bindStudioPath(entered: string) {
  const platform = process.platform;
  const bindings = new Map<string, string | null>();
  const windowsBindings = () => [...bindings].map(([drive, mapping]) => `${drive}${mapping ?? ""}`);
  const fs = createNodeFolderFs({ platform, proveWindowsKind: true, windowsBindings, async queryDosDevice(drive) {
    if (!bindings.has(drive)) bindings.set(drive, await queryDosDevice(drive));
    return bindings.get(drive) ?? null;
  } });
  const path = platform === "win32" ? normalizeFolderPath(entered, platform, "") : entered;
  // Classify both spellings using one binding snapshot. Do this before the
  // first path access, including when the selection could be an archive.
  const resolvedPath = (candidate: string): string => {
    let resolved = candidate;
    const seen = new Set<string>();
    while (true) {
      const drive = resolved.slice(0, 2).toUpperCase();
      const mapping = bindings.get(drive);
      const target = mapping && windowsSubstTarget(mapping);
      if (!target) return resolved;
      if (seen.has(drive)) throw new StudioCaptureError("capture-drive-changed", "Selected package drive mapping contains a loop");
      seen.add(drive);
      resolved = normalizeFolderPath(win32.join(`${target.drive}\\`, target.prefix, resolved.slice(3)), platform, "");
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
  if (platform === "win32") await requireLocalStudioFolder(resolvedPath(path), platform, fs, path);
  return { fs, path, platform, windowsBindings, checkBindings };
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

async function studioFolder(binding: Awaited<ReturnType<typeof bindStudioPath>>, path: string, selected: { dev: bigint; ino: bigint }) {
  const { fs, platform } = binding;
  const root = await resolveFolderRoot(path, platform, fs, false, { rejectRootLink: true });
  if (root.dev !== selected.dev || root.ino !== selected.ino) throw new StudioCaptureError("capture-stale-object", "Selected package folder changed before it was read");
  return studioFolderTree(binding, root);
}

function studioFolderTree({ fs, platform }: Awaited<ReturnType<typeof bindStudioPath>>, root: FolderRoot) {
  return new FolderTree({ fs, platform, root, readAt: new Date().toISOString(),
    limits: { maxFiles: MAX_FILES, maxBytes: MAX_BYTES }, networkConsented: false, rejectLinks: true });
}

const SLASH = 0x2f;

function splitBytes(path: Buffer): Buffer[] {
  const parts: Buffer[] = [];
  let from = 0;
  for (let at = path.indexOf(SLASH); at !== -1; at = path.indexOf(SLASH, from)) {
    parts.push(path.subarray(from, at));
    from = at + 1;
  }
  parts.push(path.subarray(from));
  return parts;
}

function joinBytes(parent: Buffer, name: Buffer | string): Buffer {
  return Buffer.concat([parent.length === 1 && parent[0] === SLASH ? Buffer.alloc(0) : parent, Buffer.from("/"), Buffer.from(name)]);
}

function dirnameBytes(path: Buffer): Buffer {
  const at = path.lastIndexOf(SLASH);
  return at <= 0 ? Buffer.from("/") : path.subarray(0, at);
}

/** Screens each ZIP parent component's link text without following unscreened links; returns the absolute parent.
 * Link text stays bytes so non-UTF-8 local names work. */
async function screenPosixZipParent({ fs, path, platform }: Awaited<ReturnType<typeof bindStudioPath>>): Promise<string> {
  const parent = posix.dirname(path);
  const absolute = posix.isAbsolute(parent) ? parent : `${process.cwd()}/${parent}`;
  const pending = splitBytes(Buffer.from(absolute)).reverse();
  const resolved: Buffer[] = [];
  let links = 0;
  // Screen link text before realpath can follow an automount link. Each lookup
  // uses a known name and needs only search access.
  for (let name = pending.pop(); name !== undefined; name = pending.pop()) {
    if (name.length === 0 || name.equals(Buffer.from("."))) continue;
    if (name.equals(Buffer.from(".."))) {
      resolved.pop();
      continue;
    }
    const candidate = resolved.reduce((at, part) => joinBytes(at, part), Buffer.from("/"));
    const at = joinBytes(candidate, name);
    const shown = at.toString();
    await requireLocalStudioFolder(shown, platform, fs, path);
    const entry = await lstat(at);
    if (entry.isDirectory()) {
      resolved.push(name);
      continue;
    }
    if (!entry.isSymbolicLink()) throw new Error("Selected ZIP parent is not a directory");
    if (++links > MAX_LINKS_PER_RESOLUTION) throw new Error("Selected ZIP parent has too many symbolic links");
    const bytes = await readlink(at, { encoding: "buffer" });
    const target = bytes.toString();
    // Double-slash link text stays refused: the same fail-closed classifier as install preview.
    if (await isNetworkLinkText(target, platform, fs)) {
      throw new MarketplaceError("CONTENT_RULE_VIOLATION", `${shown} links to a network location (${target})`, {
        detail: { reason: "link-to-network", path: shown, target },
        cause: new StudioCaptureError("capture-remote-target", "Selected package links to a network location"),
      });
    }
    if (bytes[0] === SLASH) resolved.length = 0;
    pending.push(...splitBytes(bytes).reverse());
  }
  return absolute;
}

/** Draft import resolves a ZIP parent with kernel lookups after the link screen. */
async function resolvePosixZipLeaf(binding: Awaited<ReturnType<typeof bindStudioPath>>): Promise<Buffer> {
  const { fs, path, platform } = binding;
  const absolute = await screenPosixZipParent(binding);
  // A lookup through the entered parent makes the kernel check search access
  // before dot-dot, even when canonicalization collapses those components.
  // Known limit (owner-accepted): a same-user link flip between the link screen
  // and these lookups is followed by the kernel; the canonical result is classified below.
  // Install preview has the same window between the screen and its leaf sample and strict walk.
  await lstat(`${absolute}/.`);
  const canonical = await realpath(absolute, { encoding: "buffer" });
  await requireLocalStudioFolder(canonical.toString(), platform, fs, path);
  return joinBytes(canonical, posix.basename(path));
}

function matchesZipFile(named: BigIntStats, opened: BigIntStats): boolean {
  return named.isFile() && opened.isFile() && named.dev === opened.dev && named.ino === opened.ino
    && named.size === opened.size && named.mtimeNs === opened.mtimeNs;
}

function sameObject(a: BigIntStats, b: BigIntStats): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

async function readPosixZip(binding: Awaited<ReturnType<typeof bindStudioPath>>, path: Buffer,
  selected: BigIntStats, parent: BigIntStats, maxBytes: number): Promise<Buffer> {
  if (!selected.isFile()) throw new Error("Select a zip file");
  // A replacement FIFO must not block the open before its type can be checked.
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = await file.stat({ bigint: true });
    if (!matchesZipFile(selected, opened)) {
      throw new StudioCaptureError("capture-stale-object", "Selected package file changed before it was read");
    }
    const bytes = await readBoundedFolderFile(file, maxBytes);
    try {
      const current = await resolvePosixZipLeaf(binding);
      if (current.equals(path) && sameObject(await lstat(dirnameBytes(current), { bigint: true }), parent)
        && matchesZipFile(await lstat(current, { bigint: true }), opened)) return bytes;
    } catch (cause) {
      throw new StudioCaptureError("capture-stale-object", "Selected package file changed while it was read", { cause });
    }
    throw new StudioCaptureError("capture-stale-object", "Selected package file changed while it was read");
  } finally {
    await file.close();
  }
}

const metadataFile = () => new StudioCaptureError("capture-metadata-file", "Selected package file is filesystem metadata");

/** Map strict-reader refusals to stable capture reasons. */
function captureRefusal(error: unknown): unknown {
  if (error instanceof ConfirmationRequiredError) {
    return new StudioCaptureError("capture-remote-target", "Selected package is on a network location", { cause: error });
  }
  if (error instanceof MarketplaceError) {
    const reason = (error.detail as { reason?: string } | undefined)?.reason;
    if (reason === "link-to-network") return new StudioCaptureError("capture-remote-target", "Selected package links to a network location", { cause: error });
    if (reason === "changed-during-read") return new StudioCaptureError("capture-stale-object", "Selected package file changed while it was read", { cause: error });
  }
  return error;
}

/** Install preview reads a POSIX ZIP as main does: its parent is the strict folder root.
 * The root walk screens links before the entered parent is stat'ed. */
async function strictZipParent(binding: Awaited<ReturnType<typeof bindStudioPath>>, path: string): Promise<FolderTree> {
  const { fs, platform } = binding;
  const parent = posix.dirname(path);
  try {
    const root = await resolveFolderRoot(parent, platform, fs, false, { rejectRootLink: true });
    const entered = await fs.lstat(parent);
    if (root.dev !== entered.dev || root.ino !== entered.ino) throw new StudioCaptureError("capture-stale-object", "Selected package folder changed before it was read");
    return studioFolderTree(binding, root);
  } catch (error) {
    throw captureRefusal(error);
  }
}

/** Windows install preview applies the metadata exclusion to the entered name and the held handle's on-disk name. */
function requireWindowsPackageName(path: string, held: { name: string }): void {
  if (isSkippedFolderEntry(win32.basename(path)) || isSkippedFolderEntry(held.name)) throw metadataFile();
}

export interface StudioSelection {
  path: string;
  stat: FolderStat;
  openFolder(): Promise<FolderTree>;
  statEntry(path: string): Promise<FolderStat>;
  readZip(maxBytes: number): Promise<Buffer>;
}

/** `strictZip` keeps install preview's main reader rules for a selected ZIP; draft import resolves through the kernel. */
export async function withStudioSelection<T>(entered: string, capture: (selection: StudioSelection) => Promise<T>, { strictZip = false } = {}): Promise<T> {
  const binding = await bindStudioPath(entered);
  const { fs, path, platform, windowsBindings, checkBindings } = binding;
  const held = platform === "win32" ? await holdWindowsFolderSelection(path, windowsBindings()) : undefined;
  let result: T;
  try {
    const posixZip = platform !== "win32" && path.toLowerCase().endsWith(".zip");
    // Install preview screens links, then samples the leaf before the strict walk,
    // so a replacement during the walk fails the descriptor and name checks.
    const early = posixZip && strictZip ? await screenPosixZipParent(binding).then(() => fs.lstat(path), (error: unknown) => { throw captureRefusal(error); }) : undefined;
    const strictParent = early ? await strictZipParent(binding, path) : undefined;
    const zipLeaf = posixZip && !strictZip ? await resolvePosixZipLeaf(binding) : undefined;
    const selectedZip = zipLeaf ? await lstat(zipLeaf, { bigint: true }) : undefined;
    const selectedParent = zipLeaf ? await lstat(dirnameBytes(zipLeaf), { bigint: true }) : undefined;
    const stat = selectedZip ? nodeFolderStat(selectedZip, platform) : early ?? held?.stat ?? await fs.lstat(path);
    result = await capture({
      path, stat,
      openFolder: () => studioFolder(binding, path, stat),
      statEntry: (candidate) => fs.lstat(candidate),
      async readZip(maxBytes) {
        if (strictZip && held) requireWindowsPackageName(path, held);
        if (held && stat.ino === 0n) return held.readFile(maxBytes);
        if (fs.readPinnedFile) return fs.readPinnedFile(path, stat, maxBytes);
        if (strictParent) return strictParent.readSelectedFile(posix.basename(path), stat, maxBytes, metadataFile).catch((error: unknown) => { throw captureRefusal(error); });
        if (!zipLeaf || !selectedZip || !selectedParent) throw new Error("Select a zip file");
        return readPosixZip(binding, zipLeaf, selectedZip, selectedParent, maxBytes);
      },
    });
    await held?.finish();
  } finally {
    await held?.close();
  }
  // Bytes stay pinned to the admitted volume handles during capture. A drive
  // rebind after its last sample cannot redirect the bytes already read.
  await checkBindings();
  return result;
}

function isLegacyProjection(path: string): boolean {
  return /^\.(?:claude|codex)-plugin\//u.test(path) || path === ".mcp.json" || /^(?:commands|agents|hooks)\//u.test(path);
}

async function readStudioArchive(selection: StudioSelection) {
  if (selection.stat.size > MAX_BYTES) throw new Error("Archive exceeds package byte limit");
  const bytes = await selection.readZip(MAX_BYTES);
  if (bytes.length > MAX_BYTES) throw new Error("Archive exceeds package byte limit");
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
export async function readLocalAgentPlugin(entered: string) {
  return withStudioSelection(entered, readAgentPluginSelection, { strictZip: true });
}

async function readAgentPluginSelection(selection: StudioSelection) {
  const { path, stat } = selection;
  if (stat.kind === "link") throw new Error("A package file cannot be a symbolic link");
  let capture: { files: AgentPluginFile[]; evidence: AgentPluginFolderEvidence };
  if (stat.kind === "directory") capture = await (await selection.openFolder()).readLocalAgentPluginFiles();
  else if (stat.kind === "file" && basename(path).toLowerCase().endsWith(".zip")) capture = await readStudioArchive(selection);
  else throw new Error("Select a package directory or zip file");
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
      diagnostics.push({ group: "lost", path: item.subject, message: agentPluginDiagnosticMessage(item) });
    }
  }
  const manifestFile = files.find((file) => file.path === "plugin.json");
  if (!manifestFile) throw new Error("plugin.json is missing");
  const manifest = parseAgentPluginManifest(manifestFile.data, {
    onIgnoredField: (path, message) => diagnostics.push({ group: "lost", path, message }),
  });
  const declaredMinimum = descriptorBytes ? descriptor.minAppVersion : manifest.extensions?.[AVE_EXTENSION_NAMESPACE]?.requires?.minAppVersion ?? null;
  return { files, descriptor, treeDigest: digest, declaredMinimum, diagnostics, evidence: capture.evidence };
}
