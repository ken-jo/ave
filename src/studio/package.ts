import AdmZip from "adm-zip";
import { lstat, readFile } from "node:fs/promises";
import { basename } from "node:path";
import { canonicalStringify } from "../shared/canonical-json.js";
import { queryDosDevice } from "../main/windows-path-kind-launcher.js";
import { createNodeFolderFs } from "../marketplace/sources/folder-fs.js";
import { FolderTree } from "../marketplace/sources/folder-tree.js";
import { resolveFolderRoot } from "../marketplace/net/source-input.js";
import { checkContentFiles } from "../marketplace/content/rules.js";
import { deriveAgentPluginComponents } from "../marketplace/content/agent-plugin-components.js";
import { AVE_EXTENSION_NAMESPACE } from "../plugins/public-contract.js";
import { localAgentPluginVersion, parseAgentPluginManifest } from "../plugins/agent-plugin-manifest.js";
import { validateDescriptorText, validatePortableFolderDescriptor } from "../marketplace/catalog/validate.js";
import { parseStrictJson } from "../marketplace/catalog/strict-json.js";
import { MARKETPLACE_DESCRIPTOR_FILE, type PackageDescriptor } from "../marketplace/catalog/types.js";
import { parsePortableMcp } from "../mcp/portable-mcp.js";
import { treeDigest } from "../marketplace/resolve/plugin-ladder.js";
import type { AgentPluginFile } from "../marketplace/content/agent-plugin-components.js";
import { parseHookConfig } from "#hooks/hook-config";
import { exportLegacyHooks, exportPlaceholder } from "../hooks/hook-import-export.js";
import type { StudioDiagnostic } from "../shared/plugin-studio.js";
import { containsStoredCredential } from "../mcp/studio-credential-guard.js";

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

function studioDescriptor(files: readonly AgentPluginFile[], localTreeSha256?: string): PackageDescriptor {
  const manifestBytes = files.find((file) => file.path === "plugin.json")?.data;
  if (!manifestBytes) throw new Error("plugin.json is missing");
  const manifest = parseAgentPluginManifest(manifestBytes);
  const version = localTreeSha256 === undefined ? manifest.version : localAgentPluginVersion(manifest.version, localTreeSha256);
  if (version === undefined) throw new Error("plugin.json needs a version for an authored descriptor");
  const components = deriveAgentPluginComponents(files, localTreeSha256 === undefined ? { version, publisher: true } : {});
  const descriptor: PackageDescriptor = {
    schemaVersion: 2, kind: "agent-plugin", name: manifest.name,
    version,
    minAppVersion: manifest.extensions?.[AVE_EXTENSION_NAMESPACE]?.requires?.minAppVersion ?? "0.13.0",
    ...(manifest.description?.trim() ? { description: manifest.description.slice(0, 1000) } : {}),
    payload: { manifest: "plugin.json", components },
  };
  const checked = localTreeSha256 === undefined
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
  assertNoStoredCredentials(exported, storedCredentials);
  return exported;
}

export function studioZip(files: readonly AgentPluginFile[]): Buffer {
  const zip = new AdmZip();
  for (const file of files) zip.addFile(safePath(file.path), file.data, "", file.executable === true ? 0o755 : 0o644);
  return zip.toBuffer();
}

export async function openStudioFolder(path: string, selected: { dev: bigint; ino: bigint }): Promise<FolderTree> {
  const platform = process.platform;
  const fs = createNodeFolderFs({ platform, queryDosDevice });
  const root = await resolveFolderRoot(path, platform, fs, false);
  if (root.dev !== selected.dev || root.ino !== selected.ino) throw new Error("Selected package folder changed before it was read");
  return new FolderTree({ fs, platform, root, readAt: new Date().toISOString(),
    limits: { maxFiles: MAX_FILES, maxBytes: MAX_BYTES }, networkConsented: false, rejectLinks: true });
}

/** Only host-selected paths may reach this reader, never plugin-frame input. */
export async function readLocalAgentPlugin(path: string): Promise<{ files: AgentPluginFile[]; descriptor: PackageDescriptor; treeDigest: string; declaredMinimum: string | null; diagnostics: StudioDiagnostic[] }> {
  const stat = await lstat(path, { bigint: true });
  if (stat.isSymbolicLink()) throw new Error("A package file cannot be a symbolic link");
  let all: AgentPluginFile[];
  if (stat.isDirectory()) all = await (await openStudioFolder(path, stat)).readFiles("");
  else if (stat.isFile() && basename(path).toLowerCase().endsWith(".zip")) {
    const bytes = await readFile(path);
    if (bytes.length > MAX_BYTES) throw new Error("Archive exceeds package byte limit");
    const zip = new AdmZip(bytes);
    all = [];
    let size = 0;
    for (const entry of zip.getEntries()) {
      if (entry.isDirectory) continue;
      const entryPath = safePath(entry.entryName);
      if ((entry.attr >>> 16 & 0o170000) === 0o120000) throw new Error(`Archive contains a symbolic link: ${entryPath}`);
      if (/^\.(?:claude|codex)-plugin\//u.test(entryPath) || entryPath === ".mcp.json"
        || /^(?:commands|agents|hooks)\//u.test(entryPath)) continue;
      const data = entry.getData();
      size += data.length;
      if (all.length >= MAX_FILES || size > MAX_BYTES) throw new Error("Archive exceeds file or byte limit");
      const executable = (entry.attr >>> 16 & 0o111) !== 0;
      all.push({ path: entryPath, data, ...(executable ? { executable } : {}) });
    }
  } else throw new Error("Select a package directory or zip file");
  const descriptorBytes = all.find((file) => file.path === MARKETPLACE_DESCRIPTOR_FILE)?.data;
  const files = all.filter((file) => file.path !== MARKETPLACE_DESCRIPTOR_FILE && !/^\.(?:claude|codex)-plugin\//u.test(file.path)
    && file.path !== ".mcp.json" && !/^(?:commands|agents|hooks)\//u.test(file.path));
  checkContentFiles("agent-plugin", files);
  const digest = treeDigest(files.map((file) => ({ ...file, executable: file.executable === true })));
  const descriptor = descriptorBytes ? (() => {
    const checked = validateDescriptorText(descriptorBytes.toString("utf8"), { direct: true });
    if (!checked.ok) throw new Error(checked.error);
    return checked.value;
  })() : studioDescriptor(files, digest);
  if (descriptor.kind !== "agent-plugin") throw new Error("Selected file is not an agent plugin");
  const components = deriveAgentPluginComponents(files, {
    name: descriptor.name, version: descriptor.version, minAppVersion: descriptor.minAppVersion,
    ...(!descriptorBytes ? { localTreeSha256: digest } : { requirePublishedMetadata: false }),
  });
  if (canonicalStringify(descriptor.payload.components) !== canonicalStringify(components)) throw new Error("Package descriptor components differ from the files");
  const manifestFile = files.find((file) => file.path === "plugin.json");
  if (!manifestFile) throw new Error("plugin.json is missing");
  const diagnostics: StudioDiagnostic[] = [];
  const manifest = parseAgentPluginManifest(manifestFile.data, {
    onIgnoredField: (path, message) => diagnostics.push({ group: "lost", path, message }),
  });
  const declaredMinimum = descriptorBytes ? descriptor.minAppVersion : manifest.extensions?.[AVE_EXTENSION_NAMESPACE]?.requires?.minAppVersion ?? null;
  return { files, descriptor, treeDigest: digest, declaredMinimum, diagnostics };
}
