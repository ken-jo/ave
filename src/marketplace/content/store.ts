/** Installs prepare unique directories before selecting the generation.
 * Loading verifies installed bytes; replaced directories survive until their activation retires. */
import { createSerialQueue } from "../../lib/serial-queue.js";
import { discardMarketplaceScratch } from "./removal.js";
import { assertAveHomeAcceptsInstalls, WindowsAveHomeDaclRefusedError } from "../../shared/ave-home.js";
import { bindAveHomeFiles, openReadOnlyFile } from "../../shared/ave-home-authority.js";
import { isStableAgentPluginVersion, localAgentPluginVersion, parseAgentPluginManifest, type AgentPluginReceiptProvenance } from "../../plugins/agent-plugin-manifest.js";
import { sealInstalledFolders } from "../../plugins/plugin-contributions.js";
import { AVE_EXTENSION_NAMESPACE } from "../../plugins/public-contract.js";
import { isFolderRevision } from "../sources/source-tree.js";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { withInstalledStateMutation } from "../../main/installed-state-mutation.js";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { mapBoundedInOrder } from "../../lib/bounded-map.js";
import { createMarketplaceLogger } from "../log.js";
import { errorMessage } from "../../shared/error-message.js";
import { assertNotRequiredByPolicy, requiredByPolicy } from "../boot-installs/run.js";
import { MARKETPLACE_DESCRIPTOR_FILE, type PackageDescriptor } from "../catalog/types.js";
import type { ComponentConsent, ReviewedComponentConsent } from "../../shared/git-marketplace.js";
import { MarketplaceError } from "../errors.js";
import { readDescriptorAtVersion, type PackagePlan, type RepositoryAccess } from "../resolve/descriptor.js";
import { classifyInstall, type InstallAction, type InstalledPackage } from "../resolve/identity.js";
import { discoverAgentPluginComponents, toMcpDiscoveryDiagnostic } from "./agent-plugin-components.js";
import type { AgentPluginFolderEvidence } from "./agent-plugin-folder-evidence.js";
import type { MarketplacePolicy } from "../sources/policy.js";
import { isDataContentKind, parseContent, type ContentFile, type DataContentKind, type ParsedContent } from "./kinds.js";
import type { AgentPluginComponents } from "../catalog/types.js";
import type { AgentPluginPackageRecord } from "../sources/agent-plugin-package-record.js";
import { bindFolderAgentPluginProjection, readFolderAgentPluginProjection, readVerifiedFolderAgentPlugin, verifyAgentPluginProjectionFiles, type InstalledAgentPluginProjection } from "./installed-agent-plugin-projection.js";
import { isRecord } from "../../shared/is-record.js";
import type { MarketplaceInstalledProviderPreset } from "../../shared/marketplace-package-assets.js";
import { CONTENT_LOAD_CONCURRENCY, readContentBatch, digestOf, installedExecutable, installFileMode, readVerifiedInstalledFiles } from "./installed-files.js";
import type { PackageLifecycle, RepairTarget } from "./package-lifecycle.js";
import type { ContentProjectionCommit, PreparedContentProjection } from "./projection-turn.js";
import { ContentLedger, installPayloadDir, isSettingsOwnedContent, requiresAgentPluginReceipt, type LedgerEntry, type MarketplaceContentSelection } from "./ledger.js";
import { agentPluginConsent, contentConsent, unknownConsent, type ConsentFingerprint } from "../updates/consent.js";
import { agentPluginComponentDigests } from "../../plugins/contribution-approval-digest.js";
import { readPortableMcpSubjects, retainedPortableHttpFailure } from "../../mcp/portable-mcp.js";
import { requireMcpSubject, type AgentPluginMcpDiagnostic } from "../../shared/agent-plugin-mcp-diagnostic.js";
import { CONTENT_RULES, DESCRIPTOR_ALLOWANCE_BYTES, checkContentFiles, isContentKind, type ContentKind } from "./rules.js";

const log = createMarketplaceLogger("marketplace-content-store");

interface LoadWarning {
  detail: unknown;
  message: string;
}

interface DataContentPlan extends PackagePlan {
  kind: DataContentKind;
}

interface LocalContentPlan extends AgentPluginReceiptProvenance {
  kind: "agent-plugin";
  name: string;
  version: string;
  sourceId: null;
  sourceOrigin: null;
  snapshotCommit: null;
  packagePath: string;
}

export interface StagedContent {
  plan: DataContentPlan | LocalContentPlan;
  files: ContentFile[];
  contentSha256: string;
  content: ParsedContent;
  /** Null for local agent plugins without a declared minimum. */
  minAppVersion: string | null;
  hostProtocol: string | null;
  diagnostics?: ReturnType<typeof discoverAgentPluginComponents>["diagnostics"];
  projection?: InstalledAgentPluginProjection;
}

type StagedAgentPlugin = StagedContent & { authoredVersion: string | null; content: Extract<ParsedContent, { kind: "agent-plugin" }> };

function projectedContent(projection: InstalledAgentPluginProjection, files: readonly ContentFile[]): StagedAgentPlugin["content"] {
  verifyAgentPluginProjectionFiles(projection, files);
  return { kind: "agent-plugin", components: projection.components, mcpSubjects: projection.mcpSubjects, references: projection.references, files,
    ...(projection.mcpDiagnostics ? { mcpDiagnostics: projection.mcpDiagnostics } : {}) };
}

function revalidateFolderHttp(
  content: StagedAgentPlugin["content"],
  packageName: string,
): StagedAgentPlugin["content"] {
  const servers = Object.entries(content.components.mcpServers);
  const refused = new Map<string, "invalid-server" | "invalid-auth">();
  for (const [name, server] of servers) {
    if (server.transport !== "http") continue;
    const reason = retainedPortableHttpFailure(name, server);
    if (reason) refused.set(name, reason);
  }
  if (refused.size === 0) return content;

  const subjects = content.mcpSubjects === undefined
    ? readPortableMcpSubjects(content.files.find(({ path }) => path === "mcp.json")?.data)
    : new Map(Object.entries(content.mcpSubjects));
  const mcpDiagnostics: AgentPluginMcpDiagnostic[] = [...(content.mcpDiagnostics ?? [])];
  for (const [name, reason] of refused) {
    mcpDiagnostics.push({ packageName, subject: requireMcpSubject(subjects, name),
      stage: "discovery", reason, severity: "warning" });
  }
  const retained = servers.filter(([name]) => !refused.has(name));
  const { mcpAuth, ...components } = content.components;
  const retainedAuth = Object.entries(mcpAuth ?? {}).filter(([name]) => !refused.has(name));
  return {
    ...content,
    components: { ...components, mcpServers: Object.fromEntries(retained),
      ...(retainedAuth.length ? { mcpAuth: Object.fromEntries(retainedAuth) } : {}) },
    mcpSubjects: Object.fromEntries(retained.map(([name]) => [name, requireMcpSubject(subjects, name)])),
    mcpDiagnostics,
  };
}

/** Stage only the reviewed regular-file projection of a folder capture. */
export function stageAgentPluginRecord(record: AgentPluginPackageRecord, reviewedPlan?: PackagePlan): StagedAgentPlugin {
  const descriptor = record.descriptor();
  const plan = reviewedPlan ?? {
    kind: "agent-plugin" as const, name: descriptor.name, version: descriptor.version, sourceId: null,
    sourceOrigin: null, snapshotCommit: null, packagePath: "",
    ...(record.authoredVersion !== undefined ? { authoredVersion: record.authoredVersion } : {}),
  };
  if (plan.kind !== "agent-plugin" || plan.name !== descriptor.name || plan.version !== descriptor.version
    || plan.authoredVersion !== record.authoredVersion) {
    throw new Error("Reviewed plan differs from the Agent Plugin record");
  }
  const files = record.installFiles();
  if (digestOf(files) !== record.installDigest) throw new Error("Agent Plugin record differs from its install digest");
  const projection: InstalledAgentPluginProjection = {
    format: 1, recordDigest: record.recordDigest,
    minAppVersion: reviewedPlan ? descriptor.minAppVersion : record.declaredMinimum, hostProtocol: descriptor.hostProtocol ?? null,
    components: descriptor.payload.components as AgentPluginComponents, references: record.entryReferences(),
    mcpSubjects: { ...record.mcpSubjects },
    ...(record.mcpDiagnostics.length ? { mcpDiagnostics: [...record.mcpDiagnostics] } : {}),
    executablePaths: files.filter(({ executable }) => executable).map(({ path }) => path),
    diagnostics: record.diagnostics.map((item) => ({ ...item })), skipped: [...record.skipped],
  };
  return {
    plan: { ...plan, kind: "agent-plugin" }, files, contentSha256: record.installDigest, projection,
    content: projectedContent(projection, files), minAppVersion: projection.minAppVersion, hostProtocol: projection.hostProtocol,
    authoredVersion: record.manifestVersion,
  };
}

export function stagedConsent(staged: StagedContent): ConsentFingerprint {
  if (staged.content.kind === "agent-plugin") {
    return agentPluginConsent({ minAppVersion: staged.minAppVersion, hostProtocol: staged.hostProtocol, components: staged.content.components, files: staged.files });
  }
  return contentConsent(staged.plan.kind as Exclude<ContentKind, "agent-plugin">, staged.minAppVersion, staged.files);
}

export function stageLocalAgentPlugin(
  files: readonly ContentFile[],
  descriptorMinimum?: string | null,
  evidence?: AgentPluginFolderEvidence,
): StagedContent & { authoredVersion: string | null; content: Extract<ParsedContent, { kind: "agent-plugin" }> } {
  checkContentFiles("agent-plugin", files, { localAgentPlugin: true });
  const manifest = files.find((file) => file.path === "plugin.json");
  if (!manifest) throw new MarketplaceError("CONTENT_RULE_VIOLATION", "plugin.json is missing");
  const parsed = parseAgentPluginManifest(manifest.data);
  const contentSha256 = digestOf(files);
  const version = localAgentPluginVersion(parsed.version, contentSha256);
  const { components, diagnostics, mcpSubjects } = discoverAgentPluginComponents(files, {}, evidence);
  const captured = files.map((file) => ({ ...file, data: Buffer.from(file.data) }));
  const mcpDiagnostics = diagnostics.flatMap(item => toMcpDiscoveryDiagnostic(item) ?? []);
  const content = { kind: "agent-plugin" as const, components, mcpSubjects, files: captured,
    ...(mcpDiagnostics.length ? { mcpDiagnostics } : {}) };
  return {
    plan: { kind: "agent-plugin", name: parsed.name, version, sourceId: null,
      sourceOrigin: null, snapshotCommit: null, packagePath: "",
      ...(!isStableAgentPluginVersion(parsed.version) ? { authoredVersion: parsed.version ?? null } : {}) },
    files: captured,
    contentSha256, content, diagnostics, authoredVersion: parsed.version ?? null,
    minAppVersion: descriptorMinimum ?? parsed.extensions?.[AVE_EXTENSION_NAMESPACE]?.requires?.minAppVersion ?? null, hostProtocol: null,
  };
}

export interface StageOptions {
  workRoot: string;
}

function asDataPlan(plan: PackagePlan): DataContentPlan {
  if (plan.kind === "language") throw new MarketplaceError("CONTENT_RULE_VIOLATION", "Language packages are no longer supported");
  if (!isContentKind(plan.kind) || !isDataContentKind(plan.kind)) {
    throw new Error(`${plan.kind} ${plan.name} is not a content package`);
  }
  return plan as DataContentPlan;
}

/** Descriptor identity, file rules and entry parsing must all pass before staging succeeds. */
export async function stageContentPackage(plan: PackagePlan, access: RepositoryAccess, options: StageOptions): Promise<StagedContent> {
  const dataPlan = asDataPlan(plan);
  if (dataPlan.kind === "agent-plugin" && isFolderRevision(dataPlan.versionCommit)) {
    throw new Error("Folder Agent Plugin staging requires a package record");
  }
  const descriptor: PackageDescriptor = await readDescriptorAtVersion(dataPlan, access);
  const rule = CONTENT_RULES[dataPlan.kind];
  const scratch = bindAveHomeFiles(options.workRoot);
  await scratch.mkdir(options.workRoot, { recursive: true });
  const dest = await scratch.mkdtemp(join(options.workRoot, "content-"));
  try {
    const exported = await access.treeAt(dataPlan.versionCommit).exportPath(
      dataPlan.packagePath,
      dest,
      { maxFiles: rule.maxFiles + 1, maxBytes: rule.maxBytes + DESCRIPTOR_ALLOWANCE_BYTES },
    );
    const payloadFiles = exported.filter((file) => file.path !== MARKETPLACE_DESCRIPTOR_FILE);
    const files = await readContentBatch(payloadFiles, async (file) => ({
      path: file.path, data: await readFile(join(dest, ...file.path.split("/"))), executable: file.executable,
    }));
    checkContentFiles(dataPlan.kind, files);
    const contentSha256 = digestOf(files);
    const content = parseContent(dataPlan.kind, files, {
      name: dataPlan.name,
      version: descriptor.version,
      minAppVersion: descriptor.minAppVersion,
      payload: descriptor.payload,
      sourceOrigin: dataPlan.sourceOrigin,
    });
    return { plan: dataPlan, files, contentSha256, content, minAppVersion: descriptor.minAppVersion, hostProtocol: descriptor.hostProtocol ?? null };
  } finally {
    await discardMarketplaceScratch(dest);
  }
}

/** Uninstalling a selected visual package resets its setting; other kinds update connection settings. */
export interface ContentActivation {
  assertSettingsSelectionChange?(kind: "provider" | "messaging-connection", name: string): void;
  prepareHeldSettingsRepair?(key: string): Promise<void>;
  providerCredentialRevision?(preset: MarketplaceInstalledProviderPreset, installId: string): string | null;
  /** Prepare activation before calling the selection commit; adoption preserves existing settings. */
  activate(content: ParsedContent, entry: LedgerEntry, previous: LedgerEntry | null, adopt: boolean, dir?: string, componentConsents?: readonly ComponentConsent[], select?: ContentSelection | null, validateSettingsSelection?: () => void): Promise<{ retired: Promise<void> }>;
  /** Before the ledger drops the package; a throw leaves it installed. `content` is null when its files no longer parse. */
  deactivate(entry: Pick<LedgerEntry, "kind" | "name">, content: ParsedContent | null, dir?: string, select?: ContentSelection | null, validateSettingsSelection?: () => void, removal?: LedgerEntry): Promise<void | { retired: Promise<void> }>;
  /** Publish approvals only after the store validates their binding to the installed generation. */
  approveComponents(entry: LedgerEntry, content: ParsedContent & { kind: "agent-plugin" }, dir: string, consents: readonly ComponentConsent[]): Promise<void>;
}

export type ContentSelection = ContentProjectionCommit;

export interface ContentStoreOptions {
  root: string;
  activation: ContentActivation;
  now?: () => Date;
  sharedAuthority?: object;
  settingsSelections?: () => MarketplaceContentSelection;
  hasRetainedInventory?: () => Promise<boolean>;
  /** Rejects while a stored sign-in of the Agent Plugin remains. */
  revokeAgentPluginOAuth?: (name: string) => Promise<void>;
  prepareProjection?: (content: { loaded: LoadedContent[]; broken: BrokenContent[] }) => PreparedContentProjection;
}

export interface LoadedContent {
  entry: LedgerEntry;
  content: ParsedContent;
  dir: string;
}

export interface BrokenContent {
  entry: LedgerEntry;
  problem: string;
}

const SAFE_VERSION = /^[0-9A-Za-z][0-9A-Za-z.+-]*$/u;

function claimOf(content: ParsedContent): string | null {
  if (content.kind === "font") return `the ${content.family} font family`;
  return null;
}

/** Run every rollback step despite failures, then rethrow the original install error. */
async function undo(steps: ReadonlyArray<readonly [string, () => Promise<unknown>]>): Promise<boolean> {
  let held = true;
  for (const [what, step] of steps) {
    try {
      await step();
    } catch (error) {
      held = false;
      log.error({ err: errorMessage(error) }, `content install rollback could not ${what}`);
    }
  }
  return held;
}

export class ContentStore {
  /** One install or uninstall at a time; reads see the last finished write. */
  private readonly serialize = createSerialQueue();
  readonly #files: ReturnType<typeof bindAveHomeFiles>;
  /** The paths of each install directory as last verified. */
  readonly #installedPaths = new Map<string, ReadonlySet<string>>();

  private constructor(
    private readonly options: ContentStoreOptions,
    private readonly ledger: ContentLedger,
  ) {
    this.#files = bindAveHomeFiles(options.root);
  }

  /** Open the ledger and recover any interrupted install that can be resolved. */
  static async open(options: ContentStoreOptions): Promise<ContentStore> {
    const path = join(options.root, "ledger.json");
    const ledger = options.sharedAuthority && options.settingsSelections
      ? await ContentLedger.shared(path, options.settingsSelections, options.sharedAuthority) : await ContentLedger.open(path, options.settingsSelections);
    await ledger.refreshMissingInventory(options.hasRetainedInventory);
    try { await ledger.recoverPendingInstall(); }
    catch (error) {
      if (!(error instanceof WindowsAveHomeDaclRefusedError)) throw error;
      log.warn("Content recovery awaits home permissions");
    }
    return new ContentStore(options, ledger);
  }

  private mutate<T>(work: () => Promise<T>): Promise<T> {
    return withInstalledStateMutation(() => this.serialize(work));
  }

  private async settingsAdmission(kind: ContentKind, name: string, repair: boolean): Promise<{
    validate(prepared?: LedgerEntry): void;
    repairBasis?: string;
  } | undefined> {
    const { settingsSelections } = this.options;
    if (!settingsSelections || !isSettingsOwnedContent(kind)) return;
    let snapshot = settingsSelections();
    const key = `${kind}:${name}`;
    const unavailable = () => new Error("Marketplace content recovery required");
    const state = this.ledger.lifecycle(kind, name, snapshot);
    let repairBasis: string | undefined;
    if (state.state === "withheld-ambiguous" || state.state === "repairing") {
      if (!repair || !state.target.canRepair || !this.options.activation.prepareHeldSettingsRepair) throw unavailable();
      await this.options.activation.prepareHeldSettingsRepair(key);
      snapshot = settingsSelections();
      repairBasis = snapshot.repairProof?.(key);
      if (!repairBasis) throw unavailable();
    } else if (state.state === "replacing" || state.state === "settled" && state.pendingRollback) throw unavailable();
    const validate = (prepared?: LedgerEntry) => {
      this.options.activation.assertSettingsSelectionChange?.(kind, name);
      const current = settingsSelections();
      if (current.status !== snapshot.status || (current.status === "verified" && snapshot.status === "verified"
        && (current.selections[key] !== snapshot.selections[key] || current.repair?.get(key) !== snapshot.repair?.get(key)))) throw unavailable();
      this.ledger.assertSettingsSelectionCurrent(kind, name, current, prepared, repairBasis);
    };
    validate();
    return { validate, repairBasis };
  }

  lifecycle(): PackageLifecycle[] {
    return [...this.ledger.states(), ...this.ledger.leftovers().map((target): PackageLifecycle => ({ state: "withheld-ambiguous", target, retained: [] }))];
  }

  hasRecoveryHold(): boolean {
    return this.ledger.hasRecoveryHold();
  }

  restartEndsPause(): boolean {
    return this.ledger.restartEndsPause;
  }

  list(): LedgerEntry[] {
    return this.ledger.list();
  }

  hasVerifiedInventory(): boolean {
    return this.ledger.selectionDurable && !this.hasRecoveryHold() && !this.ledger.missing
      && this.ledger.states().every((state) => state.state === "settled" && !state.pendingRollback || state.state === "removed");
  }

  hasCurrentInventory(): boolean {
    return this.hasVerifiedInventory() && this.ledger.hasCurrentInventory();
  }

  installed(kind: ContentKind, name: string): InstalledPackage | null {
    const entry = this.ledger.get(kind, name);
    return entry ? {
      kind, name,
      version: entry.origin.sourceId === null && isSettingsOwnedContent(kind) ? null : entry.version,
      sourceId: entry.origin.sourceId,
      authoredVersion: entry.origin.authoredVersion,
    } : null;
  }

  /** Legacy installs use version directories; current installs have unique install directories. */
  packageDir(entry: Pick<LedgerEntry, "kind" | "name" | "version" | "origin">): string {
    if (entry.origin.payloadDir !== undefined) return join(this.options.root, ...entry.origin.payloadDir.split("/"));
    if (!SAFE_VERSION.test(entry.version)) throw new Error(`unsafe version ${entry.version}`);
    return join(this.options.root, entry.kind, entry.name, entry.version);
  }

  /** Check staged consent before writes; a refusal installs nothing. */
  async install(
    staged: StagedContent,
    options: { switchSource?: boolean; adopt?: boolean; repair?: boolean; validateCandidate?: () => Promise<() => void>; componentConsents?: readonly ComponentConsent[]; assertConsent?: (consent: ConsentFingerprint) => void } = {},
  ): Promise<{ action: InstallAction; entry: LedgerEntry }> {
    if ((staged.plan as PackagePlan).kind === "language") {
      throw new MarketplaceError("CONTENT_RULE_VIOLATION", "Language packages are no longer supported");
    }
    assertAveHomeAcceptsInstalls();
    return this.mutate(async () => {
      await this.ledger.reloadIfPending();
      await this.ledger.refreshMissingInventory(this.options.hasRetainedInventory);
      const { plan, files, contentSha256 } = staged;
      for (const item of staged.diagnostics ?? []) {
        if (!toMcpDiscoveryDiagnostic(item)) log.warn(item, "Agent plugin component refused");
      }
      if (staged.content.kind === "agent-plugin") {
        for (const diagnostic of staged.content.mcpDiagnostics ?? []) log.warn(diagnostic, "Agent plugin MCP discovery refused");
      }
      const state = this.ledger.lifecycle(plan.kind, plan.name);
      const repairing = state.state === "repairing" || state.state === "withheld-ambiguous";
      // A held name that can be repaired or removed is the person's first step, also during a pause.
      const paused = this.hasRecoveryHold() && !(repairing && state.target.canRepair);
      if (paused || (repairing && (!options.repair || !state.target.canRepair || options.adopt))
        || state.state === "replacing" || state.state === "settled" && state.pendingRollback) {
        throw new MarketplaceError("PACKAGE_ID_CONFLICT", "Content recovery requires an admitted repair",
          paused ? { detail: { reason: this.restartEndsPause() ? "restart-ends-pause" : "installs-paused" } } : undefined);
      }
      const checkSource = () => {
        if (plan.sourceId !== null) ContentLedger.assertSourceUsable(join(dirname(this.options.root), "marketplaces"), plan.sourceId);
      };
      checkSource();
      const admission = await this.settingsAdmission(plan.kind, plan.name, options.repair === true);
      const validateSettingsSelection = admission?.validate;
      const previous = this.ledger.get(plan.kind, plan.name) ?? null;
      const action: InstallAction = repairing ? { action: "replace", direction: "repair", from: null }
        : classifyInstall(plan, this.installed(plan.kind, plan.name), options);
      const projection = staged.projection && structuredClone(staged.projection);
      const content = projection ? projectedContent(projection, files) : staged.content;
      const consent = stagedConsent({ ...staged, content });
      options.assertConsent?.(consent);
      await this.assertClaimFree(staged);
      if (digestOf(files) !== contentSha256) throw new Error("the staged files do not match the package digest");
      const readbackDigest = process.platform === "win32" && !projection
        ? digestOf(files.map((file) => ({ ...file, executable: installedExecutable(installFileMode(file)) })))
        : contentSha256;
      const installId = randomUUID();
      const entry: LedgerEntry = {
        kind: plan.kind,
        name: plan.name,
        version: plan.version,
        origin: {
          sourceId: plan.sourceId,
          sourceOrigin: plan.sourceOrigin,
          commit: plan.snapshotCommit,
          packagePath: plan.packagePath,
          version: plan.version,
          ...(plan.authoredVersion !== undefined ? { authoredVersion: plan.authoredVersion } : {}),
          contentSha256,
          installedAt: (this.options.now?.() ?? new Date()).toISOString(),
          installId,
          payloadDir: installPayloadDir(plan.kind, plan.name, installId),
          consent,
        },
      };
      if (projection) {
        if (!requiresAgentPluginReceipt(entry)) throw new Error("Folder projection requires a local Agent Plugin receipt");
        entry.origin.agentPluginReceipt = bindFolderAgentPluginProjection(entry, projection);
        readFolderAgentPluginProjection(entry);
        if (content.kind !== "agent-plugin" || projection.minAppVersion !== staged.minAppVersion || projection.hostProtocol !== staged.hostProtocol
          || projection.executablePaths.length !== files.filter(({ executable }) => executable).length
          || projection.executablePaths.some((path) => !files.some((file) => file.path === path && file.executable === true))) {
          throw new Error("Staged Agent Plugin differs from its projection");
        }
      } else if (requiresAgentPluginReceipt(entry)) {
        if (entry.origin.sourceId !== null) throw new Error("Folder Agent Plugin install requires a package record");
        entry.origin.agentPluginReceipt = { provenance: "local-package" };
      }
      if (validateSettingsSelection) {
        const credentialRevision = content.kind === "provider" && "preset" in content
          ? repairing ? installId : this.options.activation.providerCredentialRevision?.(content.preset, installId)
          : undefined;
        const predecessor = previous?.origin.installId ?? this.ledger.settingsPredecessor(entry.kind, entry.name);
        entry.settingsBinding = {
          ...(credentialRevision !== undefined ? { credentialRevision } : {}),
          ...(predecessor ? { predecessor } : {}),
        };
      }
      // A directory no install has used: nothing that runs is moved or overwritten.
      const dir = this.packageDir(entry);
      validateSettingsSelection?.();
      try {
        for (const file of files) {
          const target = join(dir, ...file.path.split("/"));
          await this.#files.mkdir(dirname(target), { recursive: true });
          await this.#files.write(target, file.data, { mode: installFileMode(file), flag: "wx", flush: true });
        }
        const verified = await readVerifiedInstalledFiles(dir, readbackDigest, projection?.executablePaths);
        if (process.platform !== "win32") await this.syncPayloadDirectories(dir, files);
        await this.seal(entry, dir, files);
        const verifiedContent = projection ? projectedContent(projection, verified) : content;
        if (admission) await this.ledger.stageSettingsRevision(entry, admission.validate, admission.repairBasis);
        const validateCandidate = admission ? await options.validateCandidate?.() : undefined;
        const select: ContentSelection | null = validateSettingsSelection ? null : async (publication) => {
          const passive = await this.prepareProjection(entry, { entry, content: verifiedContent, dir });
          const validate = await options.validateCandidate?.();
          await this.ledger.put(entry, {
            validate: () => { checkSource(); passive?.validate(); publication?.validate(); validate?.(); },
            publish: () => { publication?.publish(); passive?.publish(); },
          }, repairing);
        };
        assertAveHomeAcceptsInstalls();
        const activated = await this.options.activation.activate(verifiedContent, entry, previous, options.adopt === true, dir, options.componentConsents, select,
          validateSettingsSelection && (() => { checkSource(); validateSettingsSelection(entry); validateCandidate?.(); }));
        if (this.ledger.get(entry.kind, entry.name)?.origin.installId !== installId) {
          if (validateSettingsSelection) throw new Error("Prepared content selection missing");
          await select?.();
        }
        if (previous && !admission) this.removeWhenRetired(previous, activated.retired);
        await this.ledger.collectLeftover(entry);
        return { action, entry };
      } catch (error) {
        // A refused repair keeps its intent, so that the next attempt can finish it.
        const discarded = admission && !admission.repairBasis && await this.#discardRefused(entry);
        const retained = discarded && !this.ledger.selectionDurable
          || this.ledger.list(entry.kind, undefined, "retained").some((row) => row.origin.installId === installId);
        if (!retained) {
          await undo([["remove the new files", () => this.ledger.discardInstallCandidate(entry)]]);
        }
        throw error;
      }
    });
  }

  async #discardRefused(entry: LedgerEntry): Promise<boolean> {
    return this.ledger.discardRefusedRevision(entry).catch((error: unknown) => {
      log.warn({ err: errorMessage(error) }, "Refused settings revision retained");
      return false;
    });
  }

  private async syncPayloadDirectories(dir: string, files: readonly ContentFile[]): Promise<void> {
    const root = dirname(this.options.root);
    const directories = new Set<string>();
    for (const file of files) {
      for (let parent = dirname(join(dir, file.path)); parent !== dirname(root); parent = dirname(parent)) {
        directories.add(parent);
        if (parent === root || dirname(parent) === parent) break;
      }
    }
    for (const parent of [...directories].sort((left, right) => right.length - left.length)) {
      await this.syncDirectory(parent);
    }
  }

  private async syncDirectory(path: string): Promise<void> {
    const handle = await openReadOnlyFile(path);
    try { await handle.sync(); }
    finally { await handle.close(); }
  }

  private async prepareProjection(entry: Pick<LedgerEntry, "kind" | "name">, candidate?: LoadedContent): Promise<PreparedContentProjection | undefined> {
    if (!this.options.prepareProjection) return;
    const entries = this.ledger.list().filter((prior) => prior.kind !== "language" && !(prior.kind === entry.kind && prior.name === entry.name));
    const { loaded, broken } = await this.loadEntries(entries);
    if (candidate) loaded.push(candidate);
    return this.options.prepareProjection({ loaded, broken });
  }

  /** After a verified read: nothing that runs from the package can add to it, and its paths are known while Ave runs. */
  private async seal(entry: LedgerEntry, dir: string, files: readonly ContentFile[]): Promise<void> {
    this.#installedPaths.set(dir, new Set(files.map(({ path }) => path)));
    if (entry.kind !== "agent-plugin") return;
    try { await sealInstalledFolders(dir); }
    catch (error) { log.warn({ dir, err: errorMessage(error) }, "the package's folders could not be made read-only"); }
  }

  /** Remove replaced files only after retirement, outside serialization. */
  private removeWhenRetired(previous: LedgerEntry, retired: Promise<void>): void {
    if (!this.ledger.selectionDurable) return;
    const dir = this.packageDir(previous);
    void retired
      .then(() => withInstalledStateMutation(async () => {
        await this.ledger.collectRetiredPayload(previous);
      }))
      .catch((error: unknown) => log.warn({ dir, err: errorMessage(error) }, "the replaced package's files could not be retired"));
  }

  /** Collect payloads whose verified boot rollback has committed durably. */
  async sweep(): Promise<string[]> {
    return this.mutate(async () => {
      try { return await this.ledger.sweepRetired(); }
      catch (error) {
        if (!(error instanceof WindowsAveHomeDaclRefusedError)) throw error;
        log.warn("Content retirement awaits home permissions");
        return [];
      }
    });
  }

  /** Font-family providers must be unique so removing one cannot clear another selection. */
  private async assertClaimFree(staged: StagedContent): Promise<void> {
    const claim = claimOf(staged.content);
    if (!claim) return;
    const others = this.ledger.list().filter((other) => other.kind === staged.plan.kind && other.name !== staged.plan.name);
    const { loaded } = await this.loadEntries(others);
    for (const item of loaded) {
      if (claimOf(item.content) === claim) {
        throw new MarketplaceError("PACKAGE_ID_CONFLICT", `${item.entry.name} already provides ${claim}`);
      }
    }
  }

  /** Policy-locked source bindings cannot be removed; absent packages return null. */
  async uninstall(kind: ContentKind, name: string, policy: MarketplacePolicy, expectedSelection?: LedgerEntry, validateRemoval?: () => void): Promise<LedgerEntry | RepairTarget | null> {
    return this.mutate(async () => {
      await this.ledger.reloadIfPending();
      await this.ledger.refreshMissingInventory(this.options.hasRetainedInventory);
      const selected = this.ledger.get(kind, name);
      if (expectedSelection && !isDeepStrictEqual(selected, expectedSelection)) {
        throw new MarketplaceError("PACKAGE_ID_CONFLICT", "Content selection changed before removal");
      }
      validateRemoval?.();
      const leftover = this.ledger.leftovers().find((target) => target.kind === kind && target.name === name);
      if (leftover) {
        assertNotRequiredByPolicy(policy, kind, name, requiredByPolicy(policy, kind, name)?.source ?? null, "uninstall");
        await this.ledger.removeLeftover(kind, name);
        return leftover;
      }
      const unlisted = this.ledger.lifecycle(kind, name);
      if (unlisted.state === "withheld-ambiguous" && unlisted.target.canRemove) {
        assertNotRequiredByPolicy(policy, kind, name, requiredByPolicy(policy, kind, name)?.source ?? null, "uninstall");
        const revoke = this.options.revokeAgentPluginOAuth;
        await this.ledger.removeLeftover(kind, name, kind === "agent-plugin" && revoke ? () => revoke(name) : undefined);
        await this.ledger.refreshMissingInventory(this.options.hasRetainedInventory);
        const rest = this.ledger.lifecycle(kind, name);
        // The last files are gone: the ordinary removal can now also drop the selection.
        if (rest.state !== "withheld-ambiguous" || !rest.target.canRepair) return unlisted.target;
      }
      const state = this.ledger.lifecycle(kind, name);
      if (state.state === "removed" || state.state === "settled" && !state.generation) return null;
      if (state.state === "replacing" || state.state === "settled" && state.pendingRollback
        || state.state !== "settled" && (!state.target.canRepair || expectedSelection)) {
        throw new MarketplaceError("PACKAGE_ID_CONFLICT", "Content recovery prevents removal",
          this.hasRecoveryHold() ? { detail: { reason: this.restartEndsPause() ? "restart-ends-pause" : "installs-paused" } } : undefined);
      }
      const admission = await this.settingsAdmission(kind, name, expectedSelection === undefined);
      const validateSettingsSelection = admission?.validate;
      const entry = state.state === "settled" ? state.generation : undefined;
      const target = state.state === "settled" ? state.generation : state.target;
      // A repair row's source comes from an exact selector. An unbound row preserves any requirement for the package.
      const sourceId = entry ? entry.origin.sourceId : requiredByPolicy(policy, kind, name)?.source ?? null;
      assertNotRequiredByPolicy(policy, kind, name, sourceId, "uninstall");
      const loaded = entry ? await this.loadOne(entry) : null;
      const select: ContentSelection | null = validateSettingsSelection ? null : async (publication) => {
        const passive = await this.prepareProjection(target);
        await this.ledger.remove(kind, name, {
          validate: () => { passive?.validate(); publication?.validate(); validateRemoval?.(); },
          publish: () => { publication?.publish(); passive?.publish(); },
        }, !entry);
      };
      let removal: LedgerEntry | undefined;
      if (validateSettingsSelection) {
        const installId = randomUUID();
        removal = {
          kind, name, version: entry?.version ?? "unknown",
          settingsBinding: { removed: true, ...(entry?.origin.installId ? { predecessor: entry.origin.installId } : {}) },
          origin: {
            ...(entry?.origin ?? { sourceId: null, sourceOrigin: null, commit: null, packagePath: "", version: "unknown", contentSha256: "0".repeat(64), installedAt: "" }),
            installId, payloadDir: installPayloadDir(kind, name, installId),
          },
        };
        await this.ledger.stageSettingsRevision(removal, validateSettingsSelection, admission?.repairBasis);
      }
      let activation: Awaited<ReturnType<typeof this.options.activation.deactivate>>;
      try {
        activation = await this.options.activation.deactivate(target, loaded && "content" in loaded ? loaded.content : null,
          entry ? this.packageDir(entry) : undefined, select,
          removal ? () => { validateSettingsSelection?.(removal); validateRemoval?.(); } : undefined, removal);
        if (this.ledger.lifecycle(kind, name).state !== "removed") {
          if (validateSettingsSelection) throw new Error("Content removal selection missing");
          await select?.();
        }
      } catch (error) {
        if (removal && !admission?.repairBasis) await this.#discardRefused(removal);
        throw error;
      }
      if (!entry || admission || !this.ledger.selectionDurable) return target;
      if (activation) this.removeWhenRetired(entry, activation.retired);
      else {
        try { await this.ledger.collectRetiredPayload(entry); }
        catch (error) { log.warn({ err: errorMessage(error) }, "Removed payload could not be retired"); }
      }
      return entry;
    });
  }

  /** Reconstruct missing consent from verified installed files and retained descriptor fields.
     * Unverifiable files make the entire baseline unknown. */
  async installedConsent(
    kind: ContentKind,
    name: string,
    descriptor: (entry: LedgerEntry) => Promise<{ minAppVersion: string | null; hostProtocol: string | null } | null>,
  ): Promise<ConsentFingerprint | null> {
    const entry = this.ledger.get(kind, name);
    if (!entry) return null;
    if (requiresAgentPluginReceipt(entry) && !legacyAgentPluginReceipt(entry)) {
      const loaded = await this.serialize(() => this.loadOne(entry));
      if (!("content" in loaded) || loaded.content.kind !== "agent-plugin") return unknownConsent(kind);
      const { minAppVersion, hostProtocol } = readFolderAgentPluginProjection(entry);
      return agentPluginConsent({ minAppVersion, hostProtocol, components: loaded.content.components, files: loaded.content.files });
    }
    if (entry.origin.consent) return entry.origin.consent;
    const { result: loaded, files, warnings } = await this.serialize(() => this.loadOneWithWarnings(entry, undefined, true));
    for (const warning of warnings) log.warn(warning.detail, warning.message);
    if (!("content" in loaded) || !files) return unknownConsent(kind);
    const fields = await descriptor(entry);
    if (loaded.content.kind === "agent-plugin") {
      const consent = agentPluginConsent({ minAppVersion: fields?.minAppVersion ?? null, hostProtocol: fields?.hostProtocol ?? null, components: loaded.content.components, files });
      // A hostProtocol the snapshot cannot vouch for is unknown, not "none".
      return fields ? consent : { ...consent, unknown: [...new Set([...consent.unknown, "hostProtocol"])].sort() };
    }
    return contentConsent(kind as Exclude<ContentKind, "agent-plugin">, fields?.minAppVersion ?? null, files);
  }

  /** Approvals must match the installed id and component digests under serialization or expire unchanged. */
  async approveComponents(name: string, installId: string, consents: readonly ReviewedComponentConsent[]): Promise<void> {
    await this.mutate(async () => {
      const entry = this.ledger.get("agent-plugin", name);
      const stale = () => new MarketplaceError("PLAN_EXPIRED", `agent plugin ${name} changed since it was reviewed`, { detail: { reason: "package-changed" } });
      if (!entry || entry.origin.installId !== installId) throw stale();
      const loaded = await this.loadOne(entry);
      if (!("content" in loaded) || loaded.content.kind !== "agent-plugin") throw stale();
      const digests = agentPluginComponentDigests(loaded.content.components, loaded.content.files);
      for (const consent of consents) {
        const actual = "kind" in consent ? digests.hooks[consent.index] : Object.hasOwn(digests.mcpServers, consent.name) ? digests.mcpServers[consent.name] : undefined;
        if (actual === undefined || actual !== consent.approvalDigest) throw stale();
      }
      const plain = consents.map((consent): ComponentConsent => ("kind" in consent
        ? { kind: "hook", index: consent.index, digest: consent.digest }
        : { name: consent.name, digest: consent.digest }));
      if (process.platform === "win32") assertAveHomeAcceptsInstalls();
      await this.options.activation.approveComponents(entry, loaded.content, loaded.dir, plain);
    });
  }

  async load(): Promise<{ loaded: LoadedContent[]; broken: BrokenContent[] }> {
    // Queued behind installs, so a load never reads a package directory mid-rename.
    return this.serialize(() => this.loadEntries(this.ledger.list().filter((entry) => entry.kind !== "language")));
  }

  private async loadEntries(entries: readonly LedgerEntry[]): Promise<{ loaded: LoadedContent[]; broken: BrokenContent[] }> {
    if (entries.length === 0) return { loaded: [], broken: [] };
    // Split the concurrency budget across packages and per-package file reads so peak open handles stay bounded.
    const packageConcurrency = Math.min(CONTENT_LOAD_CONCURRENCY, entries.length);
    const fileConcurrency = Math.max(1, Math.floor(CONTENT_LOAD_CONCURRENCY / packageConcurrency));
    const results = await mapBoundedInOrder(entries, packageConcurrency, (entry) => this.loadOneWithWarnings(entry, fileConcurrency));
    const loaded: LoadedContent[] = [];
    const broken: BrokenContent[] = [];
    for (const { result, warnings } of results) {
      for (const warning of warnings) log.warn(warning.detail, warning.message);
      if ("content" in result) loaded.push(result);
      else broken.push(result);
    }
    return { loaded, broken };
  }

  private async loadOne(entry: LedgerEntry): Promise<LoadedContent | BrokenContent> {
    const { result, warnings } = await this.loadOneWithWarnings(entry);
    for (const warning of warnings) log.warn(warning.detail, warning.message);
    return result;
  }

  private async loadOneWithWarnings(
    entry: LedgerEntry,
    fileConcurrency?: number,
    includeFiles = false,
  ): Promise<{ result: LoadedContent | BrokenContent; warnings: LoadWarning[]; files?: ContentFile[] }> {
    const warnings: LoadWarning[] = [];
    if (!isDataContentKind(entry.kind)) {
      return { result: { entry, problem: `${entry.kind} packages are not applied by this build` }, warnings };
    }
    try {
      const dir = this.packageDir(entry);
      if (requiresAgentPluginReceipt(entry) && !legacyAgentPluginReceipt(entry)) {
        const { projection, files } = await readVerifiedFolderAgentPlugin(entry, dir, fileConcurrency, this.#installedPaths.get(dir));
        await this.seal(entry, dir, files);
        const content = revalidateFolderHttp(projectedContent(projection, files), entry.name);
        for (const diagnostic of content.mcpDiagnostics ?? []) {
          warnings.push({ detail: diagnostic, message: "Agent plugin MCP discovery refused" });
        }
        return { result: { entry, content, dir }, warnings, ...(includeFiles ? { files } : {}) };
      }
      if (!requiresAgentPluginReceipt(entry) && entry.origin.agentPluginReceipt !== undefined) throw new Error("Unexpected Agent Plugin receipt");
      const files = await readVerifiedInstalledFiles(dir, entry.origin.contentSha256, undefined, fileConcurrency, this.#installedPaths.get(dir));
      await this.seal(entry, dir, files);
      checkContentFiles(entry.kind, files, { localAgentPlugin: entry.origin.sourceId === null });
      // The descriptor is not installed; the digest ties these bytes to the ones checked against it at install.
      const local = entry.origin.sourceId === null
        || (entry.origin.sourceOrigin === "direct" && entry.origin.commit !== null && isFolderRevision(entry.origin.commit));
      const context = {
        name: entry.name,
        version: entry.version,
        ...(local ? { requirePublishedMetadata: false } : {}),
        ...(entry.origin.authoredVersion !== undefined
          ? { localTreeSha256: entry.origin.contentSha256 } : {}),
        payload: null,
        sourceOrigin: entry.origin.sourceOrigin ?? "direct" as const,
      };
      if (entry.kind === "agent-plugin" && entry.origin.sourceId === null) {
        const { components, diagnostics, mcpSubjects } = discoverAgentPluginComponents(files, context);
        const mcpDiagnostics = [];
        for (const item of diagnostics) {
          const diagnostic = toMcpDiscoveryDiagnostic(item);
          if (diagnostic) {
            mcpDiagnostics.push(diagnostic);
            warnings.push({ detail: diagnostic, message: "Agent plugin MCP discovery refused" });
          } else {
            warnings.push({ detail: item, message: "Agent plugin component refused" });
          }
        }
        return {
          result: {
            entry,
            content: {
              kind: "agent-plugin",
              components,
              mcpSubjects,
              files,
              ...(mcpDiagnostics.length ? { mcpDiagnostics } : {}),
            },
            dir,
          },
          warnings,
          ...(includeFiles ? { files } : {}),
        };
      }
      const content = parseContent(entry.kind, files, context);
      return { result: { entry, content, dir }, warnings, ...(includeFiles ? { files } : {}) };
    } catch (error) {
      return { result: { entry, problem: errorMessage(error) }, warnings };
    }
  }
}

function legacyAgentPluginReceipt(entry: LedgerEntry): boolean {
  const receipt: unknown = entry.origin.agentPluginReceipt;
  return isRecord(receipt) && Object.keys(receipt).length === 1
    && (receipt.provenance === "legacy-v1" || (receipt.provenance === "local-package" && entry.origin.sourceId === null));
}
