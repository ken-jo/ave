import { lstat, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { writeFileAtomicAtPath } from "../main/storage/feature-namespace.js";
import { basename, dirname, join, relative, sep } from "node:path";
import { AGENT_PLUGINS_SCHEMA_URL } from "../plugins/public-contract.js";
import { openStudioFolder, type StudioSelection, withStudioSelection } from "./package.js";
import { readStudioArchiveEntries } from "./archive.js";
import type { FolderTree } from "../marketplace/sources/folder-tree.js";
import { projectWindowsStudioComponents, windowsStudioMcpPaths } from "../marketplace/content/agent-plugin-components.js";
import { parsePortableMcp } from "../mcp/portable-mcp.js";
import { parseAgentPluginManifest, readManifestDocument } from "../plugins/agent-plugin-manifest.js";
import { parseStrictJson } from "../marketplace/catalog/strict-json.js";
import { MARKETPLACE_DESCRIPTOR_FILE } from "../marketplace/catalog/types.js";
import type { StudioDiagnostic } from "../shared/plugin-studio.js";
import { importLegacyHooks, rewritePlaceholder, type ImportedHookEntry } from "../hooks/hook-import-export.js";

export interface ImportedStudioPackage {
  files: Array<{ path: string; data: Buffer }>;
  diagnostics: StudioDiagnostic[];
  pendingHooks: ImportedHookEntry[];
  name: string;
  version?: string;
  description?: string;
}

const COMPONENT = /^[a-z][a-z0-9-]{0,62}$/u;
const MAX_FILES = 256;
const MAX_BYTES = 8 * 1024 * 1024;
const LEGACY_SIDE_PATHS = [".claude-plugin", ".codex-plugin", ".mcp.json", "commands", "agents", "hooks"];
const UNSUPPORTED_KEYS = ["outputStyles", "workflows", "lspServers", "monitors", "themes", "settings", "userConfig", "channels", "dependencies"];

function object(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${label} must be an object`);
  return value as Record<string, unknown>;
}

function safeRelative(path: string): string {
  const normalized = path.replaceAll("\\", "/").replace(/\/+$|^\.\//gu, "");
  if (!normalized || normalized.startsWith("/") || normalized.split("/").some((part) => !part || part === "." || part === "..") || path.includes("\0")) {
    throw new Error(`invalid package path: ${path}`);
  }
  return normalized;
}

function regularFile(tree: FolderTree, path: string): Promise<Buffer | null> {
  return tree.readFile(safeRelative(path), MAX_BYTES, false);
}

async function filesBelow(tree: FolderTree, path: string): Promise<Array<{ path: string; data: Buffer }>> {
  const prefix = safeRelative(path);
  const files = await tree.readFiles(prefix, { maxFiles: MAX_FILES, maxBytes: MAX_BYTES });
  return files.map((file) => ({ path: `${prefix}/${file.path}`, data: file.data }));
}

function diagnostic(group: StudioDiagnostic["group"], path: string, message: string): StudioDiagnostic {
  return { group, path, message };
}

function json(data: Buffer, path: string): Record<string, unknown> {
  return object(parseStrictJson(data.toString("utf8")), path);
}

function promptFile(name: string, content: string, description: string, argumentHint?: string): Buffer {
  if (/[\r\n]/u.test(description) || (argumentHint !== undefined && /[\r\n]/u.test(argumentHint))) {
    throw new Error(`Imported prompt ${name} needs single-line description and argument hint`);
  }
  const body = content.replaceAll("$ARGUMENTS", "{args}");
  return Buffer.from(`---\nname: ${name}\ndescription: ${JSON.stringify(description)}\nkind: template\n${argumentHint ? `argumentHint: ${JSON.stringify(argumentHint)}\n` : ""}---\n${body}\n`);
}

function importedCommand(name: string, source: string, sourcePath: string, diagnostics: StudioDiagnostic[],
  description?: string, argumentHint?: string): Buffer {
  const front = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/u.exec(source);
  const header: Record<string, string> = {};
  for (const line of front?.[1]?.split(/\r?\n/u) ?? []) {
    const match = /^([\w-]+):\s*(.*)$/u.exec(line);
    if (match) header[match[1]!] = match[2]!;
  }
  for (const key of Object.keys(header)) if (!["description", "argument-hint"].includes(key)) {
    diagnostics.push(diagnostic("lost", `${sourcePath}.${key}`, "Frontmatter field is not portable"));
  }
  const body = front ? source.slice(front[0].length) : source;
  if (body.includes("$ARGUMENTS")) diagnostics.push(diagnostic("rewritten", sourcePath, "Argument placeholder became {args}"));
  return promptFile(name, body, description ?? header.description ?? `Imported ${name}`, argumentHint ?? header["argument-hint"]);
}

function addFile(files: Map<string, Buffer>, path: string, data: Buffer, diagnostics: StudioDiagnostic[]): void {
  if (files.has(path)) diagnostics.push(diagnostic("rewritten", path, "Later declaration replaced an earlier component"));
  files.set(path, data);
}

async function scanMarkdown(tree: FolderTree, declaration: unknown, defaultPath: string, additive: boolean): Promise<Array<{ path: string; data: Buffer }>> {
  const paths = declaration === undefined ? [defaultPath]
    : typeof declaration === "string" ? (additive ? [defaultPath, declaration] : [declaration])
      : Array.isArray(declaration) ? (additive ? [defaultPath, ...declaration] : declaration)
        : declaration && typeof declaration === "object" ? (additive ? [defaultPath] : []) : [];
  const out: Array<{ path: string; data: Buffer }> = [];
  for (const raw of paths) {
    if (typeof raw !== "string") throw new Error(`${defaultPath} declaration must be a path`);
    const path = safeRelative(raw);
    if (path.endsWith(".md")) {
      const data = await regularFile(tree, path);
      if (data) out.push({ path, data });
    } else out.push(...(await filesBelow(tree, path)).filter((file) => file.path.endsWith(".md")));
  }
  return out;
}

function convertMcp(name: string, raw: unknown, diagnostics: StudioDiagnostic[]): Record<string, unknown> | null {
  const server = object(raw, `mcpServers.${name}`);
  const type = server.type;
  const hasCommand = typeof server.command === "string";
  const hasUrl = typeof server.url === "string";
  if (hasCommand && hasUrl) {
    diagnostics.push(diagnostic("lost", `mcpServers.${name}`, "Command and URL are ambiguous; server dropped"));
    return null;
  }
  if (type !== undefined && type !== "stdio" && type !== "http") {
    diagnostics.push(diagnostic("lost", `mcpServers.${name}`, `Unsupported transport ${String(type)}; server dropped`));
    return null;
  }
  if ((!type && !hasCommand && !hasUrl) || (type === "stdio" && !hasCommand) || (type === "http" && !hasUrl)) {
    diagnostics.push(diagnostic("lost", `mcpServers.${name}`, "Server has no matching command or URL"));
    return null;
  }
  const portableType = type === "http" || (!type && hasUrl) ? "streamable-http" : "stdio";
  const result: Record<string, unknown> = { type: portableType };
  for (const key of portableType === "stdio" ? ["command", "args", "env"] : ["url", "headers"]) {
    if (server[key] !== undefined) result[key] = server[key];
  }
  for (const key of Object.keys(server)) {
    if (!["type", "command", "args", "env", "url", "headers"].includes(key)) diagnostics.push(diagnostic("lost", `mcpServers.${name}.${key}`, "Field is not portable"));
  }
  if (portableType === "stdio" && typeof result.command === "string") {
    const original = result.command;
    if (original.startsWith("${CLAUDE_PLUGIN_ROOT}/")) result.command = `./${original.slice("${CLAUDE_PLUGIN_ROOT}/".length)}`;
    else if (original.includes("${")) {
      diagnostics.push(diagnostic("lost", `mcpServers.${name}.command`, "Command placeholder cannot be mapped to a package file"));
      return null;
    }
    if (result.command !== original) diagnostics.push(diagnostic("rewritten", `mcpServers.${name}.command`, "Package command became relative"));
    if (Array.isArray(result.args)) result.args = result.args.map((arg, index) => {
      const rewritten = typeof arg === "string" ? rewritePlaceholder(arg) : arg;
      if (rewritten !== arg) diagnostics.push(diagnostic("rewritten", `mcpServers.${name}.args[${index}]`, "Package placeholder changed"));
      return rewritten;
    });
    if (result.env && typeof result.env === "object") result.env = Object.fromEntries(Object.entries(result.env).map(([key, value]) => {
      const rewritten = typeof value === "string" ? rewritePlaceholder(value) : value;
      if (rewritten !== value) diagnostics.push(diagnostic("rewritten", `mcpServers.${name}.env.${key}`, "Package placeholder changed"));
      return [key, rewritten];
    }));
  }
  if (type !== portableType) diagnostics.push(diagnostic("rewritten", `mcpServers.${name}.type`, `Transport became ${portableType}`));
  return result;
}

async function mergedDefinition(tree: FolderTree, paths: readonly string[], declared: unknown, label: string,
  diagnostics: StudioDiagnostic[], sources?: Map<string, string>): Promise<Record<string, unknown>> {
  const merged: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  const merge = (value: Record<string, unknown>, from: string): void => {
    for (const [name, definition] of Object.entries(value)) {
      if (Object.hasOwn(merged, name)) diagnostics.push(diagnostic("rewritten", `${label}.${name}`, `Definition from ${from} replaced an earlier one`));
      merged[name] = definition;
      sources?.set(name, from);
    }
  };
  for (const path of paths) {
    const data = await regularFile(tree, path);
    if (data) {
      const parsed = json(data, path);
      merge(object(parsed[label] ?? parsed, path), path);
    }
  }
  if (declared !== undefined) {
    const values = Array.isArray(declared) ? declared : [declared];
    for (const [index, value] of values.entries()) {
      if (typeof value === "string") {
        const data = await regularFile(tree, value);
        if (!data && tree.studioFolderEvidence?.omissions.some(entry => entry.path === safeRelative(value))) continue;
        if (!data) throw new Error(`${label} declared file is missing: ${value}`);
        const parsed = json(data, value);
        merge(object(parsed[label] ?? parsed, value), value);
      } else merge(object(value, `${label}[${index}]`), `inline ${index}`);
    }
  }
  return merged;
}

export async function importStudioPackage(root: string): Promise<ImportedStudioPackage> {
  if (process.platform === "win32") return withStudioSelection(root, importStudioFolder);
  const stats = await lstat(root, { bigint: true });
  if (!stats.isDirectory() || stats.isSymbolicLink()) throw new Error("Import path must be a directory");
  const tree = await openStudioFolder(root, stats);
  return importStudioTree(tree, path => lstat(join(root, path)).then(() => true, () => false));
}

async function importStudioFolder(selection: StudioSelection): Promise<ImportedStudioPackage> {
  if (selection.stat.kind !== "directory") throw new Error("Import path must be a directory");
  const tree = await selection.openFolder();
  return importStudioTree(tree, name => tree.statStudioPath(name).then(stat => stat !== null));
}

async function importStudioTree(tree: FolderTree, hasLegacySidePath: (path: string) => Promise<boolean>): Promise<ImportedStudioPackage> {
  const diagnostics: StudioDiagnostic[] = [];
  const evidence = tree.studioFolderEvidence;
  const files = new Map<string, Buffer>();
  const pendingHooks: ImportedStudioPackage["pendingHooks"] = [];
  const portable = await regularFile(tree, "plugin.json");
  if (portable) {
    const manifest = parseAgentPluginManifest(portable, {
      onIgnoredField: (path, message) => diagnostics.push(diagnostic("lost", path, message)),
    });
    files.set("plugin.json", portable);
    for (const path of ["mcp.json", "LICENSE", "NOTICE", "README.md", "CHANGELOG.md"]) {
      const data = await regularFile(tree, path);
      if (data) files.set(path, data);
    }
    for (const prefix of ["skills", "ai.agent-connector.ave", "server"]) {
      for (const file of await filesBelow(tree, prefix)) files.set(file.path, file.data);
    }
    const mcp = files.get("mcp.json");
    if (evidence && mcp) {
      const commands = new Set<string>();
      const directories = new Set<string>();
      for (const server of Object.values(parsePortableMcp(mcp).mcpServers)) {
        if (server.type !== "stdio") continue;
        const { command, cwd } = windowsStudioMcpPaths(server);
        if (command && !files.has(command)) commands.add(command);
        if (cwd) directories.add(cwd);
      }
      if (commands.size + directories.size > MAX_FILES) throw new Error("Too many package MCP paths");
      let remaining = MAX_BYTES;
      for (const path of commands) remaining -= (await tree.readFile(path, remaining))?.length ?? 0;
      for (const path of directories) await tree.statStudioPath(path, true);
    }
    const ignored = [];
    for (const path of LEGACY_SIDE_PATHS) if (await hasLegacySidePath(path)) ignored.push(path);
    if (ignored.length) diagnostics.push(diagnostic("rewritten", "plugin.json", `Ignored legacy projection: ${ignored.join(", ")}`));
    // Sort by listed path order so namespace directory names cannot affect reimport equality.
    const captured = [...files].sort(([a], [b]) => a.localeCompare(b)).map(([path, data]) => ({ path, data }));
    const projection = evidence && projectWindowsStudioComponents(captured, evidence);
    if (evidence) {
      for (const { path, reason } of evidence.omissions) diagnostics.push(diagnostic("lost", path, reason ?? "Package path was refused"));
    }
    for (const server of projection?.removedServers ?? []) diagnostics.push(diagnostic("lost", "mcp.json", `Server ${server} was skipped because a package path was refused`));
    return { files: [...(projection?.files ?? captured)], diagnostics, pendingHooks,
      name: String(manifest.name), version: typeof manifest.version === "string" ? manifest.version : undefined,
      description: typeof manifest.description === "string" ? manifest.description : undefined };
  }
  const layout = await regularFile(tree, ".claude-plugin/plugin.json") ?? await regularFile(tree, ".codex-plugin/plugin.json");
  if (!layout) throw new Error("No plugin found; looked for plugin.json, .claude-plugin/plugin.json, .codex-plugin/plugin.json");
  const manifest = json(layout, "legacy plugin.json");
  if (typeof manifest.name !== "string" || !COMPONENT.test(manifest.name)) throw new Error("Imported plugin needs a valid name");
  const name = manifest.name;
  const version = typeof manifest.version === "string" ? manifest.version : undefined;
  const description = typeof manifest.description === "string" ? manifest.description : undefined;
  const output: Record<string, unknown> = { $schema: AGENT_PLUGINS_SCHEMA_URL, name };
  for (const key of ["version", "description", "author", "homepage", "repository", "license", "keywords"]) if (manifest[key] !== undefined) output[key] = manifest[key];
  if (!version) diagnostics.push(diagnostic("needs-input", "plugin.json.version", "Enter a version; 0.1.0 is suggested"));
  if (!description) diagnostics.push(diagnostic("needs-input", "plugin.json.description", "Enter a description"));
  for (const key of Object.keys(manifest)) {
    if (!["name", "version", "description", "author", "homepage", "repository", "license", "keywords", "skills", "commands", "agents", "hooks", "mcpServers"].includes(key)) {
      diagnostics.push(diagnostic("lost", `plugin.json.${key}`, "Field is not imported"));
    }
  }
  for (const key of UNSUPPORTED_KEYS) if (manifest[key] !== undefined && !diagnostics.some((item) => item.path === `plugin.json.${key}`)) diagnostics.push(diagnostic("lost", `plugin.json.${key}`, "Component is not imported"));
  files.set("plugin.json", Buffer.from(`${JSON.stringify(output, null, 2)}\n`));

  const skillPaths = manifest.skills === undefined ? ["skills"] : typeof manifest.skills === "string" ? ["skills", manifest.skills]
    : Array.isArray(manifest.skills) ? ["skills", ...manifest.skills] : ["skills"];
  const skillFiles: Array<{ path: string; data: Buffer; sourceRoot: string }> = [];
  for (const declared of skillPaths) {
    if (typeof declared !== "string") throw new Error("Skill declaration must be a path");
    const sourceRoot = safeRelative(declared);
    if (sourceRoot.endsWith("SKILL.md")) {
      const data = await regularFile(tree, sourceRoot);
      if (data) skillFiles.push({ path: sourceRoot, data, sourceRoot: dirname(sourceRoot) });
    } else skillFiles.push(...(await filesBelow(tree, sourceRoot)).map((file) => ({ ...file, sourceRoot })));
  }
  const rootSkill = await regularFile(tree, "SKILL.md");
  if (rootSkill) skillFiles.push({ path: "SKILL.md", data: rootSkill, sourceRoot: "" });
  for (const file of skillFiles) {
    const relativePath = file.sourceRoot ? relative(file.sourceRoot, file.path).split(sep).join("/") : file.path;
    const segments = relativePath.split("/");
    const skillName = file.path === "SKILL.md" ? name : segments.length > 1 ? segments[0] : basename(file.sourceRoot);
    const suffix = file.path === "SKILL.md" ? "SKILL.md" : segments.length > 1 ? segments.slice(1).join("/") : segments[0];
    if (skillName && COMPONENT.test(skillName) && suffix) addFile(files, `skills/${skillName}/${suffix}`, file.data, diagnostics);
    else diagnostics.push(diagnostic("lost", file.path, "Skill directory name is invalid"));
  }

  const commands = await scanMarkdown(tree, manifest.commands, "commands", false);
  for (const file of commands) {
    const promptName = basename(file.path, ".md");
    if (!COMPONENT.test(promptName)) { diagnostics.push(diagnostic("lost", file.path, "Command name is invalid")); continue; }
    addFile(files, `ai.agent-connector.ave/prompts/${promptName}.md`, importedCommand(promptName, file.data.toString("utf8"), file.path, diagnostics), diagnostics);
  }
  if (manifest.commands && typeof manifest.commands === "object" && !Array.isArray(manifest.commands)) {
    for (const [promptName, definition] of Object.entries(manifest.commands)) {
      if (!COMPONENT.test(promptName)) { diagnostics.push(diagnostic("lost", `commands.${promptName}`, "Command name is invalid")); continue; }
      const entry = object(definition, `commands.${promptName}`);
      const source = typeof entry.source === "string" ? await regularFile(tree, entry.source) : null;
      const content = typeof entry.content === "string" ? entry.content : source?.toString("utf8");
      if (!content) { diagnostics.push(diagnostic("lost", `commands.${promptName}`, "Command has no source or content")); continue; }
      addFile(files, `ai.agent-connector.ave/prompts/${promptName}.md`, importedCommand(promptName, content,
        typeof entry.source === "string" ? safeRelative(entry.source) : `commands.${promptName}`,
        diagnostics, typeof entry.description === "string" ? entry.description : undefined,
        typeof entry.argumentHint === "string" ? entry.argumentHint : undefined), diagnostics);
    }
  }
  for (const file of await scanMarkdown(tree, manifest.agents, "agents", false)) {
    const agentName = basename(file.path, ".md");
    if (!COMPONENT.test(agentName)) { diagnostics.push(diagnostic("lost", file.path, "Agent name is invalid")); continue; }
    const body = file.data.toString("utf8");
    const text = body.startsWith("---") ? body : `---\nname: ${agentName}\ndescription: Imported profile\n---\n${body}`;
    addFile(files, `ai.agent-connector.ave/agents/${agentName}/AGENTS.md`, Buffer.from(text), diagnostics);
  }
  if (manifest.agents && typeof manifest.agents === "object" && !Array.isArray(manifest.agents)) {
    for (const [agentName, definition] of Object.entries(manifest.agents)) {
      if (!COMPONENT.test(agentName)) { diagnostics.push(diagnostic("lost", `agents.${agentName}`, "Agent name is invalid")); continue; }
      const entry = object(definition, `agents.${agentName}`);
      const source = typeof entry.source === "string" ? await regularFile(tree, entry.source) : null;
      const content = typeof entry.content === "string" ? entry.content : source?.toString("utf8");
      if (!content) { diagnostics.push(diagnostic("lost", `agents.${agentName}`, "Agent has no source or content")); continue; }
      const text = content.startsWith("---") ? content : `---\nname: ${agentName}\ndescription: Imported profile\n---\n${content}`;
      addFile(files, `ai.agent-connector.ave/agents/${agentName}/AGENTS.md`, Buffer.from(text), diagnostics);
    }
  }
  for (const file of await filesBelow(tree, "server")) addFile(files, file.path, file.data, diagnostics);
  const servers = await mergedDefinition(tree, [".mcp.json"], manifest.mcpServers, "mcpServers", diagnostics);
  const converted: Record<string, unknown> = {};
  for (const [serverName, definition] of Object.entries(servers)) {
    const result = convertMcp(serverName, definition, diagnostics);
    if (evidence && typeof result?.cwd === "string") {
      const packagePath = /^(\.\/|\$\{PLUGIN_ROOT\}\/)(.+)$/u.exec(result.cwd)?.[2];
      if (packagePath && !(await tree.statStudioPath(safeRelative(packagePath))) &&
        evidence.omissions.some(entry => entry.path === packagePath)) {
        diagnostics.push(diagnostic("lost", `mcpServers.${serverName}.cwd`, "Package working directory was refused"));
        continue;
      }
    }
    if (result && typeof result.command === "string" && result.command.startsWith("./") && !(await regularFile(tree, result.command.slice(2)))) {
      diagnostics.push(diagnostic("lost", `mcpServers.${serverName}.command`, "Package command file is missing"));
    } else if (result) converted[serverName] = result;
  }
  if (Object.keys(converted).length) files.set("mcp.json", Buffer.from(`${JSON.stringify({ $schema: "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json", mcpServers: converted }, null, 2)}\n`));
  const isFirstLayout = await regularFile(tree, ".claude-plugin/plugin.json") !== null;
  if (isFirstLayout) {
    const sources: Array<{ value: Record<string, unknown>; path: string }> = [];
    const seenPaths = new Set<string>();
    const defaultHooks = await regularFile(tree, "hooks/hooks.json");
    if (defaultHooks) {
      const parsed = json(defaultHooks, "hooks/hooks.json");
      sources.push({ value: Object.hasOwn(parsed, "hooks") ? parsed : { hooks: parsed }, path: "hooks/hooks.json" });
      seenPaths.add("hooks/hooks.json");
    }
    if (manifest.hooks !== undefined) {
      for (const [index, declared] of (Array.isArray(manifest.hooks) ? manifest.hooks : [manifest.hooks]).entries()) {
        if (typeof declared === "string") {
          const path = safeRelative(declared);
          if (seenPaths.has(path)) continue;
          const data = await regularFile(tree, path);
          if (!data && evidence?.omissions.some(entry => entry.path === path)) continue;
          if (!data) throw new Error(`hooks declared file is missing: ${declared}`);
          const parsed = json(data, path);
          sources.push({ value: Object.hasOwn(parsed, "hooks") ? parsed : { hooks: parsed }, path });
          seenPaths.add(path);
        } else sources.push({ value: { hooks: object(declared, `hooks[${index}]`) }, path: `inline ${index}` });
      }
    }
    for (const source of sources) {
      const converted = importLegacyHooks(source.value, source.path);
      pendingHooks.push(...converted.entries);
      diagnostics.push(...converted.diagnostics.map((item) => diagnostic(
        item.group === "needs your input" ? "needs-input" : item.group,
        `hooks.${item.entry}`, `${item.sourcePath}: ${item.message}`,
      )));
    }
  }
  for (const { path, reason } of evidence?.omissions ?? []) diagnostics.push(diagnostic("lost", path, reason ?? "Package path was refused"));
  return { files: [...files].map(([path, data]) => ({ path, data })), diagnostics, pendingHooks, name, ...(version ? { version } : {}), ...(description ? { description } : {}) };
}

export async function importStudioArchive(path: string): Promise<ImportedStudioPackage> {
  if (process.platform === "win32") return withStudioSelection(path, importWindowsStudioArchive);
  const stat = await lstat(path);
  if (stat.isDirectory()) return importStudioPackage(path);
  if (!stat.isFile() || stat.isSymbolicLink() || !path.toLowerCase().endsWith(".zip")) throw new Error("Select a plugin folder or zip file");
  return importStudioArchiveBytes(await readFile(path));
}

async function importWindowsStudioArchive(selection: StudioSelection): Promise<ImportedStudioPackage> {
  if (selection.stat.kind === "directory") return importStudioFolder(selection);
  if (selection.stat.kind !== "file" || !selection.path.toLowerCase().endsWith(".zip")) throw new Error("Select a plugin folder or zip file");
  if (selection.stat.size > MAX_BYTES) throw new Error("Plugin archive exceeds the byte limit");
  return importStudioArchiveBytes(await selection.readZip(MAX_BYTES));
}

async function importStudioArchiveBytes(bytes: Buffer): Promise<ImportedStudioPackage> {
  if (bytes.length > MAX_BYTES) throw new Error("Plugin archive exceeds the byte limit");
  const entries = readStudioArchiveEntries(bytes);
  const rootManifest = entries.find((entry) => entry.entryName === "plugin.json" && !entry.isDirectory);
  const portable = rootManifest && rootManifest.header.size < 256 * 1024
    && object(readManifestDocument(rootManifest.getData()), "plugin.json").$schema === AGENT_PLUGINS_SCHEMA_URL;
  const ignored: string[] = [];
  const scratch = await mkdtemp(join(tmpdir(), "ave-studio-import-"));
  try {
    let total = 0;
    let count = 0;
    for (const entry of entries) {
      if (entry.isDirectory) continue;
      const name = safeRelative(entry.entryName);
      if ((entry.attr >>> 16 & 0o170000) === 0o120000) throw new Error(`Archive link is not allowed: ${name}`);
      if (portable && !(name === "plugin.json" || name === "mcp.json" || name === MARKETPLACE_DESCRIPTOR_FILE
        || ["LICENSE", "NOTICE", "README.md", "CHANGELOG.md"].includes(name)
        || name.startsWith("skills/") || name.startsWith("ai.agent-connector.ave/") || name.startsWith("server/"))) {
        ignored.push(name);
        continue;
      }
      const data = entry.getData();
      total += data.length;
      count += 1;
      if (count > MAX_FILES || total > MAX_BYTES) throw new Error("Plugin archive exceeds its limits");
      await writeFileAtomicAtPath(join(scratch, ...name.split("/")), data);
    }
    const imported = await importStudioPackage(scratch);
    if (ignored.length) imported.diagnostics.push(diagnostic("rewritten", "plugin.json", `Ignored legacy projection: ${ignored.join(", ")}`));
    return imported;
  } finally { await rm(scratch, { recursive: true, force: true }); }
}
