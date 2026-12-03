/** Direct packages prefer descriptors, then manifests, skills, profiles and server specs.
 * Missing versions are synthesized from commit or tree digests so byte changes offer updates. */
import { discardMarketplaceScratch } from "../content/removal.js";
import { sha256Hex } from "../../lib/hex-digest-equal.js";
import { parse as parseYaml } from "yaml";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseFrontmatterBlock } from "../../main/skill-store.js";
import { AVE_EXTENSION_NAMESPACE, type AgentPluginPackageManifest } from "../../plugins/public-contract.js";
import { isStableAgentPluginVersion, localAgentPluginVersion, projectAgentPluginManifest, validatePluginManifestShape } from "../../plugins/agent-plugin-manifest.js";
import {
  hasProcessEntry,
  PROCESS_ENTRY_REQUIRES_PINNED_ARTIFACT_CODE,
  PROCESS_ENTRY_REQUIRES_PINNED_ARTIFACT_MESSAGE,
} from "../../plugins/process-entry.js";
import { parseStrictJson } from "../catalog/strict-json.js";
import { isPackageName, MARKETPLACE_DESCRIPTOR_FILE, type PackageDescriptor } from "../catalog/types.js";
import { validateDescriptorText, validatePortableFolderDescriptor, validateSynthesizedDescriptor, type CredentialDetail } from "../catalog/validate.js";
import { MarketplaceError, type MarketplaceErrorCode, type MarketplaceErrorDetail } from "../errors.js";
import { assertRepoPath } from "../git/repo.js";
import type { SourceTree } from "./source-tree.js";
import { manifestAuthority } from "../resolve/manifest-rules.js";
import { deriveAgentPluginComponents } from "../content/agent-plugin-components.js";
import { buildAgentPluginPackageRecord, type AgentPluginPackageRecord } from "./agent-plugin-package-record.js";
import { FolderTree } from "./folder-tree.js";
import { checkContentFiles, CONTENT_RULES } from "../content/rules.js";
import { treeDigest } from "../resolve/tree-digest.js";
import { isRecord } from "../../shared/is-record.js";

export const DIRECT_FILES = [MARKETPLACE_DESCRIPTOR_FILE, "plugin.json", "SKILL.md", "AGENTS.md", "server.json"] as const;

export type DirectDetectedFile = (typeof DIRECT_FILES)[number];

const LIMITS: Readonly<Record<DirectDetectedFile, number>> = {
  [MARKETPLACE_DESCRIPTOR_FILE]: 256 * 1024,
  "plugin.json": 1024 * 1024,
  "SKILL.md": 1024 * 1024,
  "AGENTS.md": 1024 * 1024,
  "server.json": 256 * 1024,
};

const DESCRIPTION_MAX = 1000;
const LABEL_MAX = 100;

interface DirectPackage {
  descriptor: PackageDescriptor;
  detectedFrom: DirectDetectedFile;
  versionSynthesized: boolean;
  authoredVersion?: string | null;
  folderReview?: AgentPluginPackageRecord;
}

export type DirectRead =
  | { ok: true; found: DirectPackage }
  | { ok: false; code: MarketplaceErrorCode; error: string; detail?: MarketplaceErrorDetail };

export interface DirectReadInput {
  tree: SourceTree;
  path: string;
  rootName: string;
  portableFolder?: boolean;
  /** Add Source authorizes direct capture before any payload walk. */
  authorizeFolderReview?: () => void;
}

function filePath(dir: string, file: string): string {
  return dir ? `${dir}/${file}` : file;
}

function nameFrom(raw: string): string | null {
  const name = raw.toLowerCase().replace(/\.git$/u, "").replace(/[^a-z0-9-]+/gu, "-").replace(/-{2,}/gu, "-").replace(/^[^a-z]+|-+$/gu, "");
  return isPackageName(name) ? name : null;
}

function placeName(path: string, rootName: string): string | null {
  const segments = (path || rootName).split("/").filter(Boolean);
  const last = segments[segments.length - 1];
  return last ? nameFrom(last) : null;
}

function text(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim().replace(/[\u0000-\u001f\u007f]+/gu, " ");
  return trimmed.length > 0 ? trimmed.slice(0, max) : undefined;
}

function presentation(displayName: unknown, description: unknown): Pick<PackageDescriptor, "displayName" | "description"> {
  const label = text(displayName, LABEL_MAX);
  const about = text(description, DESCRIPTION_MAX);
  return { ...(label ? { displayName: label } : {}), ...(about ? { description: about } : {}) };
}

type Synthesis = ({ ok: true } & Omit<DirectPackage, "detectedFrom">) | { ok: false; code: MarketplaceErrorCode; error: string };

async function captureFolderRecord(input: DirectReadInput, authored: PackageDescriptor | null, manifest?: AgentPluginPackageManifest): Promise<AgentPluginPackageRecord> {
  if (!(input.tree instanceof FolderTree)) throw new Error("Direct folder review requires a guarded capture");
  input.authorizeFolderReview?.();
  const capture = await input.tree.readAgentPluginPackage(input.path);
  try {
    return buildAgentPluginPackageRecord(capture, authored, "marketplace", manifest);
  } catch (error) {
    if (!(error instanceof MarketplaceError) || error.code !== "CONTENT_RULE_VIOLATION" || error.detail) throw error;
    throw new MarketplaceError("SOURCE_INDEX_INVALID", error.message, { cause: error });
  }
}

async function fromPluginManifest(source: Buffer, input: DirectReadInput): Promise<Synthesis> {
  let intake: ReturnType<typeof validatePluginManifestShape>;
  try {
    intake = validatePluginManifestShape(source);
  } catch (error) {
    return { ok: false, code: "SOURCE_INDEX_INVALID", error: `plugin.json does not parse: ${(error as Error).message}` };
  }
  const { document, projected: manifest, executable } = intake;
  if (hasProcessEntry(manifest)) {
    return { ok: false, code: PROCESS_ENTRY_REQUIRES_PINNED_ARTIFACT_CODE, error: PROCESS_ENTRY_REQUIRES_PINNED_ARTIFACT_MESSAGE };
  }
  const ave = isRecord(manifest.extensions) ? manifest.extensions[AVE_EXTENSION_NAMESPACE] : undefined;
  if (!executable) {
    if (!input.portableFolder && (!manifest.version || !manifest.description?.trim())) {
      return { ok: false, code: "SOURCE_INDEX_INVALID", error: "plugin.json needs version and description for direct repository install" };
    }
    if (input.tree instanceof FolderTree) {
      const folderReview = await captureFolderRecord(input, null, projectAgentPluginManifest(intake));
      return {
        ok: true, folderReview, descriptor: folderReview.descriptor(), versionSynthesized: folderReview.versionSynthesized,
        ...(folderReview.authoredVersion !== undefined ? { authoredVersion: folderReview.authoredVersion } : {}),
      };
    }
    const rule = CONTENT_RULES["agent-plugin"];
    const dest = await mkdtemp(join(tmpdir(), "ave-agent-plugin-direct-"));
    try {
      // Preserve tree-read failures; only invalid package contents become package errors.
      const exported = await input.tree.exportPath(input.path, dest, { maxFiles: rule.maxFiles + 1, maxBytes: rule.maxBytes + 256 * 1024 });
      const files = await Promise.all(exported.filter((file) => file.path !== MARKETPLACE_DESCRIPTOR_FILE)
        .map(async (file) => ({ path: file.path, data: await readFile(join(dest, ...file.path.split("/"))), executable: file.executable })));
      let components: ReturnType<typeof deriveAgentPluginComponents>;
      try {
        if (!files.find((file) => file.path === "plugin.json")?.data.equals(source)) {
          throw new Error("plugin.json changed during the package read");
        }
        checkContentFiles("agent-plugin", files);
        components = deriveAgentPluginComponents(files, input.portableFolder ? {} : { version: manifest.version });
      } catch (error) {
        return { ok: false, code: "SOURCE_INDEX_INVALID", error: `agent-plugin tree is invalid: ${(error as Error).message}` };
      }
      const requires = isRecord(ave) && isRecord(ave.requires) ? ave.requires : undefined;
      const version = input.portableFolder ? localAgentPluginVersion(manifest.version, treeDigest(files)) : manifest.version;
      if (version === undefined) return { ok: false, code: "SOURCE_INDEX_INVALID", error: "plugin.json needs a version for direct repository install" };
      const versionSynthesized = input.portableFolder === true && !isStableAgentPluginVersion(manifest.version);
      return { ok: true, versionSynthesized, ...(versionSynthesized ? { authoredVersion: manifest.version ?? null } : {}), descriptor: {
        schemaVersion: 2, kind: "agent-plugin", name: manifest.name, version,
        minAppVersion: typeof requires?.minAppVersion === "string" ? requires.minAppVersion : "0.12.0",
        ...presentation(isRecord(ave) ? ave.displayName : undefined, manifest.description),
        payload: { manifest: "plugin.json", components },
      } };
    } finally {
      await discardMarketplaceScratch(dest);
    }
  }
  if (!manifest.version || !isRecord(ave)) return { ok: false, code: "SOURCE_INDEX_INVALID", error: `plugin.json has no extensions["${AVE_EXTENSION_NAMESPACE}"]` };
  const minAppVersion = isRecord(ave.requires) ? ave.requires.minAppVersion : undefined;
  if (typeof minAppVersion !== "string") {
    return { ok: false, code: "PACKAGE_COMPAT_UNDECLARED", error: "plugin.json does not declare requires.minAppVersion" };
  }
  // Copy manifest authority exactly for the staged-manifest comparison.
  const authority = manifestAuthority(document)!;
  return {
    ok: true,
    versionSynthesized: false,
    descriptor: {
      schemaVersion: 2,
      kind: "plugin",
      name: manifest.name,
      version: manifest.version,
      minAppVersion,
      ...(isRecord(ave.requires) && typeof ave.requires.hostProtocol === "string" ? { hostProtocol: ave.requires.hostProtocol } : {}),
      ...presentation(ave.displayName, manifest.description),
      payload: { authority, artifact: input.path ? { tree: input.path } : {} },
    },
  };
}

async function fromMarkdown(kind: "skill" | "agent", entry: "SKILL.md" | "AGENTS.md", source: string, fallbackName: string | null, input: DirectReadInput): Promise<Synthesis> {
  let header: Record<string, unknown> = {};
  const { block } = parseFrontmatterBlock(source);
  if (block.length > 0) {
    try {
      const parsed: unknown = parseYaml(block);
      if (isRecord(parsed)) header = parsed;
    } catch (error) {
      return { ok: false, code: "SOURCE_INDEX_INVALID", error: `${entry} front matter does not parse: ${(error as Error).message}` };
    }
  }
  const name = typeof header.name === "string" ? header.name.trim() : fallbackName;
  if (!name) return { ok: false, code: "SOURCE_INDEX_INVALID", error: `${entry} names no package, and the folder name is not a package name` };
  const declared = typeof header.version === "string" ? header.version.trim() : undefined;
  return {
    ok: true,
    versionSynthesized: declared === undefined,
    descriptor: {
      schemaVersion: 2,
      kind,
      name,
      version: declared ?? (await input.tree.synthesizedVersion(input.path, kind)),
      minAppVersion: "0.0.0",
      ...presentation(undefined, header.description),
      payload: { entry },
    },
  };
}

function fromServerJson(source: string): Synthesis {
  let document: unknown;
  try {
    document = parseStrictJson(source);
  } catch (error) {
    return { ok: false, code: "SOURCE_INDEX_INVALID", error: `server.json does not parse: ${(error as Error).message}` };
  }
  if (!isRecord(document) || typeof document.name !== "string" || typeof document.version !== "string") {
    return { ok: false, code: "SOURCE_INDEX_INVALID", error: "server.json needs a name and a version" };
  }
  const registryName = document.name;
  const name = nameFrom(registryName.slice(registryName.lastIndexOf("/") + 1));
  if (!name) return { ok: false, code: "SOURCE_INDEX_INVALID", error: `server.json name ${registryName} does not end in a package name` };
  return {
    ok: true,
    versionSynthesized: false,
    descriptor: {
      schemaVersion: 2,
      kind: "mcp",
      name,
      version: document.version,
      minAppVersion: "0.0.0",
      ...presentation(document.title, document.description),
      payload: { serverJson: "server.json" },
    },
  };
}

/** Preserve credential-admission reasons when catalog validation refuses the descriptor. */
function refused(checked: { error: string; credential?: CredentialDetail }): DirectRead {
  return {
    ok: false,
    code: "SOURCE_INDEX_INVALID",
    error: checked.error,
    ...(checked.credential ? { detail: checked.credential } : {}),
  };
}

/** The first recognized file decides identity; null only when no recognized entry exists. */
export async function readDirectPackage(input: DirectReadInput): Promise<DirectRead | null> {
  if (input.path) assertRepoPath(input.path);
  const paths = DIRECT_FILES.map((file) => filePath(input.path, file));
  await input.tree.ensure(paths);
  for (const file of DIRECT_FILES) {
    const bytes = input.tree instanceof FolderTree && (file === MARKETPLACE_DESCRIPTOR_FILE || file === "plugin.json")
      ? await input.tree.readAgentPluginSlot(input.path, file, LIMITS[file])
      : await input.tree.readFile(filePath(input.path, file), LIMITS[file]);
    if (bytes === null) continue;
    const source = bytes.toString("utf8");
    if (file === MARKETPLACE_DESCRIPTOR_FILE) {
      const checked = validateDescriptorText(source, { direct: true });
      if (!checked.ok) return refused(checked);
      const descriptor = checked.value;
      const review = descriptor.kind === "agent-plugin" && input.tree instanceof FolderTree
        ? await captureFolderRecord(input, descriptor)
        : null;
      if (!review && input.tree instanceof FolderTree) input.tree.reads.set(filePath(input.path, file), sha256Hex(bytes));
      return { ok: true, found: { descriptor: review?.descriptor() ?? descriptor, detectedFrom: file, versionSynthesized: false, ...(review ? { folderReview: review } : {}) } };
    }
    const synthesized: Synthesis = file === "plugin.json"
      ? await fromPluginManifest(bytes, input)
      : file === "SKILL.md"
        ? await fromMarkdown("skill", file, source, placeName(input.path, input.rootName), input)
        : file === "AGENTS.md"
          ? await fromMarkdown("agent", file, source, placeName(input.path, input.rootName), input)
          : fromServerJson(source);
    if (!synthesized.ok) return synthesized;
    if (synthesized.folderReview) return { ok: true, found: { ...synthesized, detectedFrom: file } };
    const checked = input.portableFolder && synthesized.descriptor.kind === "agent-plugin"
      ? validatePortableFolderDescriptor(synthesized.descriptor)
      : validateSynthesizedDescriptor(synthesized.descriptor, file);
    return checked.ok
      ? { ok: true, found: { descriptor: checked.value, detectedFrom: file, versionSynthesized: synthesized.versionSynthesized,
        ...(synthesized.authoredVersion !== undefined ? { authoredVersion: synthesized.authoredVersion } : {}) } }
      : refused(checked);
  }
  return null;
}
