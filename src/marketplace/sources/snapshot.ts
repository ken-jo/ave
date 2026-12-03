/** Invalid packages are diagnosed and dropped; invalid index or revocations preserve the previous pin.
 * Folder snapshots offer only the installed tree version and derive their revision after all reads. */
import type {
  IndexVersion,
  CatalogExclusion,
  MarketplaceIndex,
  PackageDescriptor,
  PackageKind,
  PluginArtifactPins,
  PluginAuthority,
  Revocation,
} from "../catalog/types.js";
import { CONDITIONAL_REVOCATIONS_FILE, MARKETPLACE_INDEX_FILE as INDEX_PATH, MARKETPLACE_DESCRIPTOR_FILE, REVOCATIONS_FILE, REVOCATIONS_FILE_LIMIT, type ConditionalRevocation } from "../catalog/types.js";
import type { AgentPluginReceiptProvenance } from "../../plugins/agent-plugin-manifest.js";
import { validateConditionalRevocationsText, validateDescriptorText, validateIndexText, validateRevocationsText, type CatalogDiagnostic } from "../catalog/validate.js";
import { isMarketplaceError, type MarketplaceErrorCode, type MarketplaceErrorDetail } from "../errors.js";
import { descriptorDiffersFromIndex } from "../resolve/descriptor.js";
import { DIRECT_FILES, readDirectPackage, type DirectRead } from "./direct-package.js";
import { buildAgentPluginPackageRecord, type AgentPluginPackageRecord } from "./agent-plugin-package-record.js";
import { FolderTree } from "./folder-tree.js";
import type { SourceOrigin } from "./registry.js";
import { folderRevision, type GitTree, type SourceTree } from "./source-tree.js";

export interface CatalogPackage extends AgentPluginReceiptProvenance {
  kind: PackageKind;
  name: string;
  path: string;
  displayName?: string;
  description?: string;
  keywords?: string[];
  icon?: string;
  latest?: string;
  /** Versions are newest first; descriptor and folder reads yield exactly one. */
  versions: IndexVersion[];
  /** Folder plans must capture bytes matching this payload digest. */
  treeSha256?: string;
}

export interface SourceSnapshot {
  /** Legacy snapshots may omit conditional policies. */
  formatVersion?: 1 | 2;
  conditionalRevocations?: ConditionalRevocation[];
  sourceId: string;
  commit: string;
  fetchedAt: string;
  marketplace: MarketplaceIdentity;
  packages: CatalogPackage[];
  revocations: Revocation[];
  diagnostics: CatalogDiagnostic[];
  /** Absent in snapshots written before protocol exclusions were recorded. */
  excluded?: CatalogExclusion[];
}

type MarketplaceIdentity = Pick<MarketplaceIndex, "name" | "displayName" | "description" | "owner">;

export type SnapshotResult =
  | { ok: true; snapshot: SourceSnapshot; indexedAgentPlugins?: boolean }
  | { ok: false; code: MarketplaceErrorCode; message: string; detail?: MarketplaceErrorDetail };

const SNAPSHOT_FILE_LIMITS = {
  index: 16 * 1024 * 1024,
  descriptor: 256 * 1024,
} as const;

class Rejection extends Error {
  constructor(
    readonly code: MarketplaceErrorCode,
    message: string,
    readonly detail?: MarketplaceErrorDetail,
  ) {
    super(message);
  }
}

export interface SnapshotSubject {
  id: string;
  origin: SourceOrigin;
  label?: string;
  subdir?: string;
  rootName: string;
}

/** Temporary folder commit marker never leaves the builder. */
const FOLDER_REVISION_PENDING = "local-pending";

function descriptorPath(packagePath: string): string {
  return packagePath ? `${packagePath}/${MARKETPLACE_DESCRIPTOR_FILE}` : MARKETPLACE_DESCRIPTOR_FILE;
}

function packageFromDescriptor(descriptor: PackageDescriptor, path: string, commit: string, publishedAt: string): CatalogPackage {
  const plugin = descriptor.kind === "plugin"
    ? (descriptor.payload as { authority: PluginAuthority; artifact: PluginArtifactPins })
    : null;
  const agentComponents = descriptor.kind === "agent-plugin" ? descriptor.payload.components : undefined;
  const version: IndexVersion = {
    version: descriptor.version,
    commit,
    minAppVersion: descriptor.minAppVersion,
    ...(descriptor.hostProtocol ? { hostProtocol: descriptor.hostProtocol } : {}),
    ...(descriptor.platforms ? { platforms: descriptor.platforms } : {}),
    ...(plugin ? { authority: plugin.authority, artifact: plugin.artifact } : {}),
    ...(agentComponents ? { components: agentComponents as IndexVersion["components"] } : {}),
    publishedAt,
  };
  return {
    kind: descriptor.kind,
    name: descriptor.name,
    path,
    ...(descriptor.displayName !== undefined ? { displayName: descriptor.displayName } : {}),
    ...(descriptor.description !== undefined ? { description: descriptor.description } : {}),
    ...(descriptor.icon !== undefined ? { icon: path ? `${path}/${descriptor.icon}` : descriptor.icon } : {}),
    latest: descriptor.version,
    versions: [version],
  };
}

function subjectOf(entry: { kind: string; name: string }): string {
  return `${entry.kind}/${entry.name}`;
}

/** Ambiguous identity or path claims drop every claimant. */
function dropAmbiguous(packages: CatalogPackage[], diagnostics: CatalogDiagnostic[]): CatalogPackage[] {
  const byName = new Map<string, number>();
  const byPath = new Map<string, number>();
  for (const entry of packages) {
    byName.set(subjectOf(entry), (byName.get(subjectOf(entry)) ?? 0) + 1);
    byPath.set(entry.path, (byPath.get(entry.path) ?? 0) + 1);
  }
  return packages.filter((entry) => {
    if ((byName.get(subjectOf(entry)) ?? 0) > 1) {
      diagnostics.push({ subject: subjectOf(entry), message: "more than one package declares this kind and name" });
      return false;
    }
    if ((byPath.get(entry.path) ?? 0) > 1) {
      diagnostics.push({ subject: subjectOf(entry), message: `another package uses the same path ${entry.path}` });
      return false;
    }
    return true;
  });
}

export class SnapshotBuilder {
  private readonly folder: FolderTree | null;
  private readonly recordDigests = new Map<string, string>();
  private readonly capturedPackageRoots = new Set<string>();
  private selectedRecord: { path: string; record: AgentPluginPackageRecord } | undefined;
  private indexedAgentPlugins = false;

  folderRecord(path: string): AgentPluginPackageRecord | undefined {
    return this.selectedRecord?.path === path ? this.selectedRecord.record : undefined;
  }


  constructor(
    private readonly tree: GitTree | FolderTree,
    private readonly source: SnapshotSubject,
    private readonly retain?: { kind: PackageKind; name: string },
  ) {
    this.folder = tree instanceof FolderTree ? tree : null;
  }

  private get versionCommit(): string {
    return this.folder ? FOLDER_REVISION_PENDING : (this.tree as GitTree).commit;
  }

  private get reader(): SourceTree {
    return this.tree;
  }

  private async read(path: string, maxBytes: number): Promise<string | null> {
    const bytes = await this.reader.readFile(path, maxBytes);
    return bytes === null ? null : bytes.toString("utf8");
  }

  private async ensure(paths: readonly string[]): Promise<void> {
    if (paths.length > 0) await this.reader.ensure(paths);
  }

  private async descriptors(
    wanted: ReadonlyArray<{ path: string; expected?: { kind: PackageKind; name: string }; subject: string }>,
    diagnostics: CatalogDiagnostic[],
  ): Promise<Array<{ path: string; descriptor: PackageDescriptor }>> {
    await this.ensure(wanted.map((item) => descriptorPath(item.path)));
    const found: Array<{ path: string; descriptor: PackageDescriptor }> = [];
    for (const item of wanted) {
      let text: string | null;
      try {
        text = await this.read(descriptorPath(item.path), SNAPSHOT_FILE_LIMITS.descriptor);
      } catch (error) {
        if (!isMarketplaceError(error) || error.code !== "CONTENT_RULE_VIOLATION") throw error;
        diagnostics.push({ subject: item.subject, message: error.message });
        continue;
      }
      if (text === null) {
        diagnostics.push({ subject: item.subject, message: `${descriptorPath(item.path)} is missing` });
        continue;
      }
      const result = validateDescriptorText(text, { ...(item.expected ? { expected: item.expected } : {}), direct: false });
      if (!result.ok) {
        diagnostics.push({ subject: item.subject, message: result.error });
        continue;
      }
      found.push({ path: item.path, descriptor: result.value });
    }
    return found;
  }

  private async indexedAgentPlugin(folder: FolderTree, path: string, name: string) {
    const bytes = await folder.readAgentPluginSlot(path, MARKETPLACE_DESCRIPTOR_FILE, SNAPSHOT_FILE_LIMITS.descriptor);
    if (!bytes) throw new Rejection("SOURCE_INDEX_INVALID", `${descriptorPath(path)} is missing`);
    const checked = validateDescriptorText(bytes.toString("utf8"), { expected: { kind: "agent-plugin", name }, direct: false });
    if (!checked.ok) throw new Rejection("SOURCE_INDEX_INVALID", checked.error);
    return checked.value;
  }

  private keepRecord(path: string, record: AgentPluginPackageRecord): void {
    this.recordDigests.set(path, record.recordDigest);
    if (this.retain?.kind === "agent-plugin" && this.retain.name === record.descriptor().name) {
      this.selectedRecord = { path, record };
    }
  }

  private async fromIndex(text: string, diagnostics: CatalogDiagnostic[], excluded: CatalogExclusion[]): Promise<{ identity: MarketplaceIdentity; packages: CatalogPackage[] }> {
    const validated = validateIndexText(text, { sourceId: this.source.id, official: this.source.origin === "official" });
    if (!validated.ok) throw new Rejection("SOURCE_INDEX_INVALID", validated.error);
    const { index } = validated.value;
    diagnostics.push(...validated.value.diagnostics);
    excluded.push(...validated.value.excluded);
    const publishedAt = await this.reader.revisionTime();
    const listed: CatalogPackage[] = [];
    this.indexedAgentPlugins = Boolean(this.folder && validated.value.hasAgentPluginEntries);
    if (this.folder && this.indexedAgentPlugins) {
      await this.folder.readPolicySlot(REVOCATIONS_FILE);
      await this.folder.readPolicySlot(CONDITIONAL_REVOCATIONS_FILE);
    }
    const described = this.folder ? index.packages.filter(({ kind }) => kind !== "agent-plugin") : index.packages.filter((entry) => !entry.versions);
    const read = await this.descriptors(
      described.map((entry) => ({ path: entry.path, expected: { kind: entry.kind, name: entry.name }, subject: subjectOf(entry) })),
      diagnostics,
    );
    const readByPath = new Map(read.map((item) => [item.path, item.descriptor]));
    for (const entry of index.packages) {
      const { versions, ...rest } = entry;
      if (this.folder && entry.kind === "agent-plugin") {
        try {
          const original = await this.indexedAgentPlugin(this.folder, entry.path, entry.name);
          const indexed = versions?.find(({ version }) => version === original.version);
          if (versions && !indexed) throw new Rejection("SOURCE_INDEX_INVALID", `the folder holds ${original.version}, which the index does not list`);
          const differs = indexed ? descriptorDiffersFromIndex(original, { kind: entry.kind, name: entry.name, ...indexed }) : [];
          if (differs.length) throw new Rejection("SOURCE_INDEX_INVALID", `the index copy of ${original.version} differs from the folder in ${differs.join(", ")}`);
          const key = await this.folder.packageKey(entry.path);
          if (this.capturedPackageRoots.has(key)) throw new Rejection("SOURCE_INDEX_INVALID", "Another entry uses the same package directory");
          this.capturedPackageRoots.add(key);
          const capture = await this.folder.readAgentPluginPackage(entry.path);
          const record = buildAgentPluginPackageRecord(capture, original, "marketplace");
          const effective = packageFromDescriptor(record.descriptor(), entry.path, this.versionCommit, publishedAt);
          const version = effective.versions[0]!;
          this.keepRecord(entry.path, record);
          diagnostics.push(...record.diagnostics);
          listed.push({ ...effective, ...rest, latest: version.version,
            versions: [{ ...indexed, ...version }], treeSha256: record.installDigest });
        } catch (error) {
          if (!(error instanceof Rejection) && (!isMarketplaceError(error) || error.code !== "CONTENT_RULE_VIOLATION")) throw error;
          diagnostics.push({ subject: subjectOf(entry), message: error.message });
        }
        continue;
      }
      if (versions && this.folder) {
        const descriptor = readByPath.get(entry.path);
        if (!descriptor) continue;
        // The folder version must match its index copy because only these files can install.
        const here = versions.find((version) => version.version === descriptor.version);
        if (!here) {
          if (excluded.some((item) => item.packageId === subjectOf(entry) && item.version === descriptor.version)) continue;
          diagnostics.push({ subject: subjectOf(entry), message: `the folder holds ${descriptor.version}, which the index does not list` });
          continue;
        }
        const differs = descriptorDiffersFromIndex(descriptor, { kind: entry.kind, name: entry.name, ...here });
        if (differs.length > 0) {
          diagnostics.push({ subject: subjectOf(entry), message: `the index copy of ${here.version} differs from the folder in ${differs.join(", ")}` });
          continue;
        }
        listed.push({ ...rest, latest: here.version, versions: [{ ...here, commit: this.versionCommit, publishedAt }] });
        continue;
      }
      if (versions) {
        listed.push({ ...rest, versions });
        continue;
      }
      const descriptor = readByPath.get(entry.path);
      if (!descriptor) continue;
      const fromFile = packageFromDescriptor(descriptor, entry.path, this.versionCommit, publishedAt);
      listed.push({ ...fromFile, ...rest, latest: fromFile.latest!, versions: fromFile.versions });
    }
    const { name, displayName, description, owner } = index;
    return {
      identity: { name, displayName, ...(description !== undefined ? { description } : {}), ...(owner ? { owner } : {}) },
      packages: listed,
    };
  }

  readDirect(authorizeFolderReview?: () => void): Promise<DirectRead | null> {
    return readDirectPackage({
      tree: this.reader,
      path: this.source.subdir ?? "",
      rootName: this.source.rootName,
      portableFolder: this.folder !== null,
      ...(authorizeFolderReview ? { authorizeFolderReview } : {}),
    });
  }

  private async fromDirect(reviewed?: Extract<DirectRead, { ok: true }>) {
    const path = this.source.subdir ?? "";
    const read = reviewed ?? await this.readDirect();
    if (!read) {
      throw new Rejection("SOURCE_NOT_A_MARKETPLACE", `no ${DIRECT_FILES.join(", ")} at ${path || (this.folder ? "the folder" : "the repository root")}`);
    }
    if (!read.ok) throw new Rejection(read.code, read.error, read.detail);
    const { descriptor, authoredVersion, folderReview } = read.found;
    if (folderReview) this.keepRecord(path, folderReview);
    const pkg = packageFromDescriptor(descriptor, path, this.versionCommit, await this.reader.revisionTime());
    return {
      package: { ...pkg, ...(authoredVersion !== undefined ? { authoredVersion } : {}), ...(folderReview ? { treeSha256: folderReview.installDigest } : {}) },
      folderReview,
    };
  }

  /** Digest folder payloads after validation, then replace temporary commit markers with the revision. */
  private async sealFolder(folder: FolderTree, packages: CatalogPackage[], diagnostics: CatalogDiagnostic[]): Promise<{ revision: string; packages: CatalogPackage[] }> {
    const sealed: CatalogPackage[] = [];
    const digests = new Map<string, string>();
    for (const entry of packages) {
      let treeSha256: string;
      try {
        treeSha256 = entry.treeSha256 ?? (await folder.packageAt(entry.path, entry.kind)).treeSha256;
      } catch (error) {
        if (!isMarketplaceError(error) || error.code !== "CONTENT_RULE_VIOLATION") throw error;
        diagnostics.push({ subject: subjectOf(entry), message: error.message });
        continue;
      }
      digests.set(entry.path, this.recordDigests.get(entry.path) ?? treeSha256);
      sealed.push({ ...entry, treeSha256 });
    }
    const revision = folderRevision(folder.reads, digests);
    return {
      revision,
      packages: sealed.map((entry) => ({
        ...entry,
        versions: entry.versions.map((version) => {
          if (version.commit !== FOLDER_REVISION_PENDING) throw new Error(`folder package ${entry.name} has a version at ${version.commit}`);
          return { ...version, commit: revision };
        }),
      })),
    };
  }

  private async readPolicy(path: string): Promise<string | null> {
    if (this.folder && (this.indexedAgentPlugins || this.recordDigests.size > 0)) return (await this.folder.readPolicySlot(path))?.toString("utf8") ?? null;
    return this.read(path, REVOCATIONS_FILE_LIMIT);
  }

  private async revocations(): Promise<Revocation[]> {
    const text = await this.readPolicy(REVOCATIONS_FILE);
    if (text === null) return [];
    const result = validateRevocationsText(text);
    // Reject unreadable revocations so the previous pin retains the last good rules.
    if (!result.ok) throw new Rejection("SOURCE_INDEX_INVALID", result.error);
    return result.value.revocations;
  }

  async build(fetchedAt: string, reviewed?: Extract<DirectRead, { ok: true }>): Promise<SnapshotResult> {
    const diagnostics: CatalogDiagnostic[] = [];
    const excluded: CatalogExclusion[] = [];
    try {
      const direct = this.source.origin === "direct";
      await this.ensure(direct ? [REVOCATIONS_FILE] : [INDEX_PATH, REVOCATIONS_FILE]);
      let identity: MarketplaceIdentity;
      let packages: CatalogPackage[];
      const indexText = direct ? null : await this.read(INDEX_PATH, SNAPSHOT_FILE_LIMITS.index);
      if (indexText !== null) {
        ({ identity, packages } = await this.fromIndex(indexText, diagnostics, excluded));
      } else if (direct) {
        const { package: only, folderReview: captured } = await this.fromDirect(reviewed);
        if (captured) diagnostics.push(...captured.diagnostics);
        packages = [only];
        identity = { name: this.source.id, displayName: this.source.label ?? only.displayName ?? only.name };
      } else {
        throw new Rejection("SOURCE_NOT_A_MARKETPLACE", `no ${INDEX_PATH}`);
      }
      const revocations = await this.revocations();
      await this.ensure([CONDITIONAL_REVOCATIONS_FILE]);
      const conditionalText = await this.readPolicy(CONDITIONAL_REVOCATIONS_FILE);
      const conditional = conditionalText === null ? null : validateConditionalRevocationsText(conditionalText);
      if (conditional && !conditional.ok) throw new Rejection("SOURCE_INDEX_INVALID", conditional.error);
      let kept = dropAmbiguous(packages, diagnostics);
      let commit: string;
      if (this.folder) {
        ({ revision: commit, packages: kept } = await this.sealFolder(this.folder, kept, diagnostics));
      } else {
        commit = (this.tree as GitTree).commit;
      }
      return {
        ok: true,
        ...(this.indexedAgentPlugins ? { indexedAgentPlugins: true } : {}),
        snapshot: {
          formatVersion: 2,
          conditionalRevocations: conditional?.value.revocations ?? [],
          sourceId: this.source.id,
          commit,
          fetchedAt,
          marketplace: identity,
          packages: kept,
          revocations,
          diagnostics,
          excluded,
        },
      };
    } catch (error) {
      if (error instanceof Rejection) return { ok: false, code: error.code, message: error.message, ...(error.detail ? { detail: error.detail } : {}) };
      if (isMarketplaceError(error)) {
        // Preserve network and folder-read failures as sync outcomes with their original reason.
        if (error.code === "CONTENT_RULE_VIOLATION" && !error.detail) return { ok: false, code: "SOURCE_INDEX_INVALID", message: error.message };
        return { ok: false, code: error.code, message: error.message, ...(error.detail ? { detail: error.detail } : {}) };
      }
      throw error;
    }
  }
}

/** Host-secret grants compare receipt hashes against official release and archive pins. */
export function pinnedArtifactSha256s(snapshot: SourceSnapshot, name: string, version: string): string[] {
  const pkg = snapshot.packages.find((item) => item.kind === "plugin" && item.name === name);
  const listed = pkg?.versions.find((item) => item.version === version);
  const pins = [listed?.artifact?.release?.sha256, listed?.artifact?.archive?.sha256];
  return pins.filter((pin): pin is string => typeof pin === "string").map((pin) => pin.toLowerCase());
}
