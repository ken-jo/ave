import { requireMcpSubject, MCP_DIAGNOSTIC_MESSAGES, type AgentPluginMcpDiagnostic } from "../../shared/agent-plugin-mcp-diagnostic.js";
import { validatePortableFolderDescriptor } from "../catalog/validate.js";
import type { AgentPluginComponents, PackageDescriptor } from "../catalog/types.js";
import { agentPluginDiagnosticMessage, discoverAgentPluginComponents, projectWindowsStudioComponents, toMcpDiscoveryDiagnostic } from "../content/agent-plugin-components.js";
import { isScopedStudioFolderDenial } from "../content/agent-plugin-folder-evidence.js";
import { checkContentFiles } from "../content/rules.js";
import { MarketplaceError } from "../errors.js";
import { selectAgentPluginSkillResources } from "../../main/skill-store.js";
import { sha256Hex } from "../../lib/hex-digest-equal.js";
import { isStableAgentPluginVersion, localAgentPluginVersion } from "../../plugins/agent-plugin-manifest.js";
import { AVE_EXTENSION_NAMESPACE, type AgentPluginPackageManifest } from "../../plugins/public-contract.js";
import { canonicalStringify } from "../../shared/canonical-json.js";
import { treeDigest } from "../resolve/tree-digest.js";
import type { AgentPluginFolderCapture, FolderFile } from "./folder-tree.js";

type AgentPluginDescriptor = PackageDescriptor & { kind: "agent-plugin" };

export interface AgentPluginEntryReferences {
  skills: Array<{ name: string; entry: string; resources: string[] }>;
  agents: Array<{ name: string; entry: string }>;
  prompts: Array<{ name: string; entry: string }>;
  mcp: string | null;
  hooks: string | null;
  routines: string | null;
}

interface CapturedPackageFile {
  readonly path: string;
  readonly sha256: string;
  readonly executable: boolean;
  readonly role: "payload" | "descriptor" | "excluded";
}

export interface AgentPluginPackageRecord {
  readonly captureDigest: string;
  readonly recordDigest: string;
  readonly installDigest: string;
  readonly hasAuthoredDescriptor: boolean;
  readonly versionSynthesized: boolean;
  readonly manifestVersion: string | null;
  readonly declaredMinimum: string | null;
  readonly description: string;
  readonly ignoredManifestFields: readonly { subject: string; message: string }[];
  readonly authoredVersion?: string | null;
  readonly diagnostics: readonly { subject: string; message: string }[];
  readonly mcpSubjects: Readonly<Record<string, string>>;
  readonly mcpDiagnostics: readonly AgentPluginMcpDiagnostic[];
  readonly skipped: readonly string[];
  readonly capturedFiles: readonly CapturedPackageFile[];
  descriptor(): AgentPluginDescriptor;
  authoredDescriptor(): FolderFile | null;
  entryReferences(): AgentPluginEntryReferences;
  installFiles(): FolderFile[];
}

const DECISION_FORMAT = 1;
const EXTENSION_ROOT = AVE_EXTENSION_NAMESPACE;

export function buildAgentPluginPackageRecord(
  capture: AgentPluginFolderCapture,
  authored: PackageDescriptor | null,
  profile: "marketplace" | "strict" | "studio" | "studio-windows",
  recognizedManifest?: AgentPluginPackageManifest,
): AgentPluginPackageRecord {
  if (Boolean(capture.descriptor) !== Boolean(authored) || (authored && authored.kind !== "agent-plugin")) {
    throw new Error("Agent Plugin descriptor differs from the captured slot");
  }
  if (authored && recognizedManifest) throw new Error("Authored descriptor identity must be checked against the manifest");
  const studio = profile === "studio" || profile === "studio-windows";
  checkContentFiles("agent-plugin", capture.files, { localAgentPlugin: !(studio && authored) });
  const projection = profile === "studio-windows" ? projectWindowsStudioComponents(capture.files, capture.evidence) : undefined;
  const projectedFiles = projection?.files ?? capture.files;
  const ignoredManifestFields: Array<{ subject: string; message: string }> = [];
  const { components, diagnostics, skipped, manifest, mcpSubjects } = discoverAgentPluginComponents(
    projectedFiles,
    {
      ...(authored ? { name: authored.name, version: authored.version, minAppVersion: authored.minAppVersion } : {}),
      ...(studio ? {
        requirePublishedMetadata: false,
        onIgnoredField: (subject: string, message: string) => ignoredManifestFields.push(Object.freeze({ subject, message })),
      } : {}),
    },
    capture.evidence,
    true,
    recognizedManifest,
    projection?.capturedSubjects,
  );
  const scoped = projection && new Set(capture.evidence.omissions.filter(isScopedStudioFolderDenial).map(({ path }) => path));
  const fatal = diagnostics.find(item => !(item.stage === "capture" && scoped?.has(item.subject)));
  if ((profile === "strict" || (studio && authored)) && fatal) {
    throw new MarketplaceError("CONTENT_RULE_VIOLATION", `${fatal.subject}: ${agentPluginDiagnosticMessage(fatal)}`);
  }
  const mcpDiagnostics = diagnostics.flatMap(item => toMcpDiscoveryDiagnostic(item) ?? []);
  const rejectedMcp = mcpDiagnostics.find(item => item.stage === "discovery" && item.reason !== "wrong-kind");
  if (authored && rejectedMcp) {
    throw new MarketplaceError("CONTENT_RULE_VIOLATION", `${rejectedMcp.subject}: ${agentPluginDiagnosticMessage(rejectedMcp)}`);
  }
  if (projection?.capturedSubjects) for (const name of projection.removedServers) {
    mcpDiagnostics.push({ packageName: manifest.name, subject: requireMcpSubject(projection.capturedSubjects, name),
      stage: "discovery", reason: "capture-denied", severity: "warning" });
  }
  const isSkipped = (path: string) => [...skipped].some((prefix) => path === prefix || path.startsWith(`${prefix}/`));
  if (authored) {
    const claimed = authored.payload.components as AgentPluginComponents;
    const partialSkills = new Set<string>();
    const omittedSkillScripts = new Set<string>();
    for (const path of scoped ?? []) {
      const [, name, relative] = /^skills\/([^/]+)\/(.+)$/u.exec(path) ?? [];
      if (!name || !relative || relative === "SKILL.md") continue;
      partialSkills.add(name);
      if (relative === "scripts" || relative.startsWith("scripts/")) omittedSkillScripts.add(name);
    }
    const capturedSkills = new Map(components.skills.map(skill => [skill.name, skill]));
    const effectiveClaims = {
      ...claimed,
      skills: claimed.skills.filter(({ name }) => !projection?.isSkillDenied(name) &&
        (!isSkipped(`skills/${name}/SKILL.md`) || capture.files.some(({ path }) => path === `skills/${name}`)))
        .map(skill => {
          const captured = capturedSkills.get(skill.name);
          if (!partialSkills.has(skill.name) || !captured) return skill;
          // The authored digest aggregates all skill files. A denied resource prevents verifying that aggregate.
          return {
            ...skill,
            digest: captured.digest,
            hasScripts: skill.hasScripts && omittedSkillScripts.has(skill.name) ? captured.hasScripts : skill.hasScripts,
          };
        }),
      mcpServers: isSkipped("mcp.json") ? {} : projection
        ? Object.fromEntries(Object.entries(claimed.mcpServers).filter(([name]) => !projection.removedServers.has(name)))
        : claimed.mcpServers,
      prompts: claimed.prompts.filter(({ name }) => !isSkipped(`${EXTENSION_ROOT}/prompts/${name}.md`)),
      agents: claimed.agents.filter(({ name }) => !isSkipped(`${EXTENSION_ROOT}/agents/${name}/AGENTS.md`)),
      hooks: isSkipped(`${EXTENSION_ROOT}/hooks.json`) ? [] : claimed.hooks,
      routineTemplates: isSkipped(`${EXTENSION_ROOT}/routines.json`) ? [] : claimed.routineTemplates,
    };
    if (projection && claimed.mcpAuth && (projection.mcpDenied || projection.removedServers.size > 0)) {
      const remaining = Object.fromEntries(Object.entries(claimed.mcpAuth)
        .filter(([name]) => !projection.mcpDenied && !projection.removedServers.has(name)));
      if (Object.keys(remaining).length) effectiveClaims.mcpAuth = remaining;
      else delete effectiveClaims.mcpAuth;
    }
    if (canonicalStringify(effectiveClaims) !== canonicalStringify(components)) {
      throw new MarketplaceError("CONTENT_RULE_VIOLATION", "Package descriptor components differ from the captured components");
    }
  }
  const files = projectedFiles.filter(({ path }) => !isSkipped(path)).map((file) => ({ ...file, data: Buffer.from(file.data) }));
  const byPath = new Map(files.map(({ path, data }) => [path, data]));
  const entryIfPresent = (path: string) => byPath.has(path) ? path : null;
  const references: AgentPluginEntryReferences = {
    skills: components.skills.map(({ name }) => {
      const root = `skills/${name}/`;
      return { name, entry: `${root}SKILL.md`, resources: selectAgentPluginSkillResources(byPath, root).map(({ path }) => `${root}${path}`) };
    }),
    agents: components.agents.map(({ name }) => ({ name, entry: `${EXTENSION_ROOT}/agents/${name}/AGENTS.md` })),
    prompts: components.prompts.map(({ name }) => ({ name, entry: `${EXTENSION_ROOT}/prompts/${name}.md` })),
    mcp: entryIfPresent("mcp.json"),
    hooks: entryIfPresent(`${EXTENSION_ROOT}/hooks.json`),
    routines: entryIfPresent(`${EXTENSION_ROOT}/routines.json`),
  };
  const installDigest = treeDigest(files);
  const rawDescriptor = capture.descriptor && {
    path: capture.descriptor.listedPath, data: Buffer.from(capture.descriptor.data), executable: capture.descriptor.executable,
  };
  const captured = capture.files.map(({ path, data, executable }) => ({ path, sha256: sha256Hex(data), executable }));
  const descriptorFile = rawDescriptor && { path: rawDescriptor.path, sha256: sha256Hex(rawDescriptor.data), executable: rawDescriptor.executable };
  const captureDigest = sha256Hex(canonicalStringify({
    files: captured,
    descriptor: descriptorFile,
    manifest: capture.manifest?.listedPath ?? null,
    directories: capture.directories,
    omissions: capture.evidence.omissions,
  }));
  const own = manifest.extensions?.[AVE_EXTENSION_NAMESPACE];
  const versionSynthesized = !authored && !isStableAgentPluginVersion(manifest.version);
  const descriptor: AgentPluginDescriptor = authored
    ? { ...authored, kind: "agent-plugin", payload: { ...authored.payload, components } }
    : {
      schemaVersion: 2, kind: "agent-plugin", name: manifest.name,
      version: localAgentPluginVersion(manifest.version, installDigest),
      minAppVersion: own?.requires?.minAppVersion ?? "0.12.0",
      ...(own?.displayName ? { displayName: own.displayName } : {}),
      ...(manifest.description?.trim() ? { description: manifest.description.trim() } : {}),
      payload: { manifest: "plugin.json", components },
    };
  const checked = authored ? null : validatePortableFolderDescriptor(descriptor);
  if (checked && !checked.ok) throw new MarketplaceError("SOURCE_INDEX_INVALID", checked.error, checked.credential ? { detail: checked.credential } : undefined);
  const effective = structuredClone(descriptor);
  const decisions = diagnostics.map(item => ({ reason: item.reason, subject: item.subject, captureReason: "captureReason" in item ? item.captureReason : undefined }));
  const capturedFiles: CapturedPackageFile[] = captured.map((file) => Object.freeze({
    ...file, role: isSkipped(file.path) ? "excluded" : "payload",
  }));
  if (descriptorFile) capturedFiles.push(Object.freeze({ ...descriptorFile, role: "descriptor" }));
  capturedFiles.sort((left, right) => Buffer.compare(Buffer.from(left.path), Buffer.from(right.path)));
  const recordDigest = sha256Hex(canonicalStringify({ format: DECISION_FORMAT, captureDigest, installDigest, descriptor: effective, references, decisions }));
  return Object.freeze({
    captureDigest,
    recordDigest,
    installDigest,
    hasAuthoredDescriptor: authored !== null,
    versionSynthesized,
    manifestVersion: manifest.version ?? null,
    declaredMinimum: authored?.minAppVersion ?? own?.requires?.minAppVersion ?? null,
    description: manifest.description ?? "",
    ignoredManifestFields: Object.freeze(ignoredManifestFields),
    ...(versionSynthesized ? { authoredVersion: manifest.version ?? null } : {}),
    diagnostics: Object.freeze([
      ...diagnostics.map((item) => Object.freeze({ subject: item.subject, message: agentPluginDiagnosticMessage(item) })),
      ...mcpDiagnostics.flatMap(item => item.reason === "capture-denied"
        ? [Object.freeze({ subject: item.subject, message: MCP_DIAGNOSTIC_MESSAGES.discovery[item.reason] })]
        : []),
    ]),
    mcpSubjects: Object.freeze(mcpSubjects),
    mcpDiagnostics: Object.freeze(mcpDiagnostics.map(item => Object.freeze(item))),
    skipped: Object.freeze([...skipped].sort()),
    capturedFiles: Object.freeze(capturedFiles),
    descriptor: () => structuredClone(effective),
    authoredDescriptor: () => rawDescriptor && { ...rawDescriptor, data: Buffer.from(rawDescriptor.data) },
    entryReferences: () => structuredClone(references),
    installFiles: () => files.map((file) => ({ ...file, data: Buffer.from(file.data) })),
  });
}
