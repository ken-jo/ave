import { isAgentPluginMcpDiagnostic, isMcpEntrySubject, type AgentPluginMcpDiagnostic } from "../../shared/agent-plugin-mcp-diagnostic.js";
import { sha256Hex } from "../../lib/hex-digest-equal.js";
import { AVE_EXTENSION_NAMESPACE } from "../../plugins/public-contract.js";
import { sanitizeZipEntryPath } from "../../plugins/zip-entry-path.js";
import { canonicalStringify } from "../../shared/canonical-json.js";
import { isRecord } from "../../shared/is-record.js";
import type { AgentPluginComponents } from "../catalog/types.js";
import { isAgentPluginComponentProjection } from "../catalog/validate.js";
import type { AgentPluginEntryReferences } from "../sources/agent-plugin-package-record.js";
import type { ContentFile } from "./kinds.js";
import type { LedgerEntry } from "./ledger.js";
import { readVerifiedInstalledFiles } from "./installed-files.js";

export interface InstalledAgentPluginProjection {
  format: 1;
  recordDigest: string;
  minAppVersion: string | null;
  hostProtocol: string | null;
  components: AgentPluginComponents;
  references: AgentPluginEntryReferences;
  executablePaths: string[];
  diagnostics: Array<{ subject: string; message: string }>;
  skipped: string[];
  mcpSubjects?: Record<string, string>;
  mcpDiagnostics?: AgentPluginMcpDiagnostic[];
}

export interface FolderAgentPluginReceipt {
  provenance: "folder-record";
  projection: InstalledAgentPluginProjection;
  binding: string;
}

const SHA256 = /^[0-9a-f]{64}$/u;

export function bindFolderAgentPluginProjection(entry: LedgerEntry, projection: InstalledAgentPluginProjection): FolderAgentPluginReceipt {
  const { installId, sourceId, sourceOrigin, commit, packagePath, authoredVersion, contentSha256, payloadDir } = entry.origin;
  if (!installId) throw new Error("Folder receipt requires an install ID");
  const provenance = "folder-record";
  const binding = sha256Hex(canonicalStringify({
    projection, provenance, installId, sourceId, sourceOrigin, commit, packagePath, authoredVersion: authoredVersion ?? null,
    contentSha256, payloadDir, kind: entry.kind, name: entry.name, version: entry.version,
  }));
  return { provenance, projection, binding };
}

function hasFields(value: unknown, fields: readonly string[]): value is Record<string, unknown> {
  return isRecord(value) && Object.keys(value).length === fields.length && fields.every((field) => Object.hasOwn(value, field));
}

function isStringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string") && new Set(value).size === value.length;
}

function isProjection(value: unknown): value is InstalledAgentPluginProjection {
  if (!isRecord(value)) return false;
  const fields = ["format", "recordDigest", "minAppVersion", "hostProtocol", "components", "references", "executablePaths", "diagnostics", "skipped"];
  if (Object.hasOwn(value, "mcpDiagnostics")) {
    fields.push("mcpDiagnostics");
    if (!Array.isArray(value.mcpDiagnostics) || value.mcpDiagnostics.length > 129
      || !value.mcpDiagnostics.every((item: unknown) => isAgentPluginMcpDiagnostic(item)
        && (item.stage === "capture" || item.stage === "discovery"))) return false;
  }
  if (Object.hasOwn(value, "mcpSubjects")) {
    fields.push("mcpSubjects");
    if (!isAgentPluginComponentProjection(value.components) || !isRecord(value.mcpSubjects)) return false;
    const subjects = value.mcpSubjects;
    const names = Object.keys(value.components.mcpServers);
    if (!hasFields(subjects, names) || !Object.values(subjects).every(isMcpEntrySubject)
      || new Set(Object.values(subjects)).size !== names.length) return false;
  }
  return hasFields(value, fields)
    && value.format === 1 && typeof value.recordDigest === "string" && SHA256.test(value.recordDigest)
    && (value.minAppVersion === null || typeof value.minAppVersion === "string")
    && (value.hostProtocol === null || typeof value.hostProtocol === "string")
    && isAgentPluginComponentProjection(value.components) && isStringList(value.executablePaths) && isStringList(value.skipped)
    && Array.isArray(value.diagnostics) && value.diagnostics.every((item: unknown) => hasFields(item, ["subject", "message"])
      && typeof item.subject === "string" && typeof item.message === "string")
    && hasFields(value.references, ["skills", "agents", "prompts", "mcp", "hooks", "routines"]);
}

export function readFolderAgentPluginProjection(entry: LedgerEntry): InstalledAgentPluginProjection {
  const receipt: unknown = entry.origin.agentPluginReceipt;
  if (!hasFields(receipt, ["provenance", "projection", "binding"]) || receipt.provenance !== "folder-record"
    || !isProjection(receipt.projection)
    || receipt.projection.mcpDiagnostics?.some(item => item.packageName !== entry.name)
    || bindFolderAgentPluginProjection(entry, receipt.projection).binding !== receipt.binding) {
    throw new Error("Invalid installed Agent Plugin projection or binding");
  }
  return receipt.projection;
}

export async function readVerifiedFolderAgentPlugin(entry: LedgerEntry, dir: string, concurrency?: number, known?: ReadonlySet<string>) {
  const projection = readFolderAgentPluginProjection(entry);
  const files = await readVerifiedInstalledFiles(dir, entry.origin.contentSha256, projection.executablePaths, concurrency, known);
  verifyAgentPluginProjectionFiles(projection, files);
  return { projection, files };
}

function checkNamedReferences(
  references: unknown,
  components: readonly { name: string }[],
  entryFor: (name: string) => string,
  files: ReadonlySet<string>,
  skill = false,
): void {
  if (!Array.isArray(references) || references.length !== components.length || new Set(components.map(({ name }) => name)).size !== components.length) {
    throw new Error("Installed Agent Plugin component references differ");
  }
  for (const [index, { name }] of components.entries()) {
    const item: unknown = references[index];
    const entry = entryFor(name);
    if (!hasFields(item, skill ? ["name", "entry", "resources"] : ["name", "entry"])
      || item.name !== name || item.entry !== entry || !files.has(entry)) {
      throw new Error("Invalid installed Agent Plugin entry reference");
    }
    if (skill && (!isStringList(item.resources)
      || item.resources.some((path) => path === entry || !path.startsWith(`skills/${name}/`) || !files.has(path)))) {
      throw new Error("Invalid installed Agent Plugin skill resource reference");
    }
  }
}

/** Check membership without scanning for candidates or choosing resources. */
export function verifyAgentPluginProjectionFiles(projection: InstalledAgentPluginProjection, files: readonly ContentFile[]): void {
  const paths = new Set(files.map(({ path }) => path));
  const { references, components } = projection;
  if (paths.size !== files.length || !paths.has("plugin.json") || files.some(({ path }) => sanitizeZipEntryPath("package", path) !== path)
    || projection.executablePaths.some((path) => !paths.has(path))
    || projection.skipped.some((prefix) => files.some(({ path }) => path === prefix || path.startsWith(`${prefix}/`)))) {
    throw new Error("Installed Agent Plugin projection differs from its file set");
  }
  checkNamedReferences(references.skills, components.skills, (name) => `skills/${name}/SKILL.md`, paths, true);
  checkNamedReferences(references.agents, components.agents, (name) => `${AVE_EXTENSION_NAMESPACE}/agents/${name}/AGENTS.md`, paths);
  checkNamedReferences(references.prompts, components.prompts, (name) => `${AVE_EXTENSION_NAMESPACE}/prompts/${name}.md`, paths);
  for (const [reference, path, required] of [
    [references.mcp, "mcp.json", Object.keys(components.mcpServers).length > 0],
    [references.hooks, `${AVE_EXTENSION_NAMESPACE}/hooks.json`, components.hooks.length > 0],
    [references.routines, `${AVE_EXTENSION_NAMESPACE}/routines.json`, components.routineTemplates.length > 0],
  ] as const) {
    if (reference !== (paths.has(path) ? path : null) || (required && reference === null)) {
      throw new Error("Invalid installed Agent Plugin aggregate reference");
    }
  }
}
