/** Installs use unique directories and roll back failed activation without moving live files.
 * Loading verifies installed bytes; replaced directories survive until their activation retires. */
import { assertAveHomeAcceptsInstalls, WindowsAveHomeDaclRefusedError } from "../../shared/ave-home.js";
import { bindAveHomeFiles } from "../../shared/ave-home-authority.js";
import { isMissingPathError } from "../../lib/atomic-file.js";
import { isStableAgentPluginVersion, localAgentPluginVersion, parseAgentPluginManifest, type AgentPluginReceiptProvenance } from "../../plugins/agent-plugin-manifest.js";
import { AVE_EXTENSION_NAMESPACE } from "../../plugins/public-contract.js";
import { isFolderRevision } from "../sources/source-tree.js";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { withInstalledStateMutation } from "../../main/installed-state-mutation.js";
import { lstat, readdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createMarketplaceLogger } from "../log.js";
import { errorMessage } from "../../shared/error-message.js";
import { assertNotRequiredByPolicy, requiredByPolicy } from "../boot-installs/run.js";
import { MARKETPLACE_DESCRIPTOR_FILE, type PackageDescriptor } from "../catalog/types.js";
import type { ComponentConsent, ReviewedComponentConsent } from "../../shared/git-marketplace.js";
import { MarketplaceError } from "../errors.js";
import { readDescriptorAtVersion, type PackagePlan, type RepositoryAccess } from "../resolve/descriptor.js";
import { classifyInstall, type InstallAction, type InstalledPackage } from "../resolve/identity.js";
import { discoverAgentPluginComponents } from "./agent-plugin-components.js";
import type { AgentPluginFolderEvidence } from "./agent-plugin-folder-evidence.js";
import type { MarketplacePolicy } from "../sources/policy.js";
import { isDataContentKind, parseContent, type ContentFile, type DataContentKind, type ParsedContent } from "./kinds.js";
import type { AgentPluginComponents } from "../catalog/types.js";
import type { AgentPluginPackageRecord } from "../sources/agent-plugin-package-record.js";
import { bindFolderAgentPluginProjection, readFolderAgentPluginProjection, readVerifiedFolderAgentPlugin, verifyAgentPluginProjectionFiles, type InstalledAgentPluginProjection } from "./installed-agent-plugin-projection.js";
import { isRecord } from "../../shared/is-record.js";
import type { MarketplaceInstalledProviderPreset } from "../../shared/marketplace-package-assets.js";
import { digestOf, installedExecutable, installFileMode, readVerifiedInstalledFiles } from "./installed-files.js";
import type { ContentProjectionCommit, PreparedContentProjection } from "./projection-turn.js";
import { ContentLedger, contentStorageName, hasContentPayloadSync, installPayloadDir, isSettingsOwnedContent, requiresAgentPluginReceipt, updateRecoveryIdentities, type LedgerEntry, type MarketplaceContentSelection } from "./ledger.js";
import { agentPluginConsent, contentConsent, unknownConsent, type ConsentFingerprint } from "../updates/consent.js";
import { agentPluginComponentDigests } from "../../plugins/contribution-approval-digest.js";
import { CONTENT_KINDS, CONTENT_RULES, DESCRIPTOR_ALLOWANCE_BYTES, checkContentFiles, isContentKind, type ContentKind } from "./rules.js";

const log = createMarketplaceLogger("marketplace-content-store");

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
  return { kind: "agent-plugin", components: projection.components, references: projection.references, files };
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
  const { components, diagnostics } = discoverAgentPluginComponents(files, {}, evidence);
  const captured = files.map((file) => ({ ...file, data: Buffer.from(file.data) }));
  const content = { kind: "agent-plugin" as const, components, files: captured };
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
    const files: ContentFile[] = [];
    for (const file of exported) {
      if (file.path === MARKETPLACE_DESCRIPTOR_FILE) continue;
      files.push({ path: file.path, data: await readFile(join(dest, ...file.path.split("/"))), executable: file.executable });
    }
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
    await scratch.remove(dest, { recursive: true, force: true });
  }
}

/** Uninstalling a selected visual package resets its setting; other kinds update connection settings. */
export interface ContentActivation {
  assertSettingsSelectionChange?(kind: "provider" | "messaging-connection", name: string): void;
  prepareHeldSettingsRepair?(key: string, releaseJournal?: (selection: PreparedContentProjection) => Promise<void>): Promise<void>;
  providerCredentialRevision?(preset: MarketplaceInstalledProviderPreset, installId: string): string | null;
  /** Activation failure rolls back the recorded install; adoption preserves existing settings. */
  activate(content: ParsedContent, entry: LedgerEntry, previous: LedgerEntry | null, adopt: boolean, dir?: string, componentConsents?: readonly ComponentConsent[], select?: ContentSelection | null, validateSettingsSelection?: () => void): Promise<{ retired: Promise<void> }>;
  /** Before the ledger drops the package; a throw leaves it installed. `content` is null when its files no longer parse. */
  deactivate(entry: LedgerEntry, content: ParsedContent | null, dir?: string, select?: ContentSelection | null, validateSettingsSelection?: () => void, removal?: LedgerEntry): Promise<void | { retired: Promise<void> }>;
  /** Publish approvals only after the store validates their binding to the installed generation. */
  approveComponents(entry: LedgerEntry, content: ParsedContent & { kind: "agent-plugin" }, dir: string, consents: readonly ComponentConsent[]): Promise<void>;
}

export type ContentSelection = ContentProjectionCommit;

export interface ContentStoreOptions {
  root: string;
  activation: ContentActivation;
  now?: () => Date;
  settingsSelections?: () => MarketplaceContentSelection;
  hasRetainedInventory?: () => Promise<boolean>;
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
  private queue: Promise<unknown> = Promise.resolve();
  readonly #files: ReturnType<typeof bindAveHomeFiles>;

  private constructor(
    private readonly options: ContentStoreOptions,
    private readonly ledger: ContentLedger,
  ) {
    this.#files = bindAveHomeFiles(options.root);
  }

  /** Open the ledger and recover any interrupted install that can be resolved. */
  static async open(options: ContentStoreOptions): Promise<ContentStore> {
    const ledger = await ContentLedger.open(join(options.root, "ledger.json"), options.settingsSelections);
    if (process.platform === "win32") {
      try { await ledger.recoverPendingInstall(); }
      catch (error) {
        if (!(error instanceof WindowsAveHomeDaclRefusedError)) throw error;
        log.warn("Content recovery awaits home permissions");
      }
    }
    return new ContentStore(options, ledger);
  }

  /** One install or uninstall at a time; reads see the last finished write. */
  private serialize<T>(work: () => Promise<T>): Promise<T> {
    const next = this.queue.then(work, work);
    this.queue = next.catch(() => undefined);
    return next;
  }

  private mutate<T>(work: () => Promise<T>): Promise<T> {
    return withInstalledStateMutation(() => this.serialize(work));
  }

  private async assertSettingsSelectionAvailable(kind: ContentKind, name: string, repairPendingInstall = false): Promise<((prepared?: LedgerEntry) => void) | undefined> {
    const { settingsSelections } = this.options;
    if (process.platform !== "win32" || !settingsSelections || !isSettingsOwnedContent(kind)) return;
    let snapshot = settingsSelections();
    const key = `${kind}:${name}`;
    const unavailable = () => new Error("Marketplace content recovery required");
    const assertNoRetainedInventory = async () => {
      // A first ledger makes boot and sync treat its package inventory as complete.
      if (hasContentPayloadSync(this.options.root, CONTENT_KINDS) || await this.options.hasRetainedInventory?.()) throw unavailable();
    };
    if (repairPendingInstall && snapshot.status === "verified" && snapshot.withheld === key) {
      if (!this.options.activation.prepareHeldSettingsRepair) throw unavailable();
      await this.options.activation.prepareHeldSettingsRepair(key, async (selection) => {
        // Persist the settings fence before dropping the old ledger selection.
        const ledgerPath = join(this.options.root, "ledger.json");
        if (!updateRecoveryIdentities(ledgerPath, { add: [key] })?.has(key)) throw unavailable();
        const released = await this.ledger.remove(kind, name, {
          repairPendingInstall,
          validate: () => {
            selection.validate();
            if (!updateRecoveryIdentities(ledgerPath)?.has(key)) throw unavailable();
          },
          publish: selection.publish,
        });
        if (!released) throw unavailable();
      });
      snapshot = settingsSelections();
      if (snapshot.status !== "verified" || !snapshot.repair?.has(key)) throw unavailable();
    }
    if (snapshot.status === "unavailable" && snapshot.repair?.has(key)) {
      if (this.ledger.missing) await assertNoRetainedInventory();
      if (!this.options.activation.prepareHeldSettingsRepair) throw unavailable();
      await this.options.activation.prepareHeldSettingsRepair(key);
      snapshot = settingsSelections();
      if (snapshot.status !== "verified" || !snapshot.repair?.has(key)) throw unavailable();
    }
    const validate = (prepared?: LedgerEntry) => {
      this.options.activation.assertSettingsSelectionChange?.(kind, name);
      const current = settingsSelections();
      if (current.status !== snapshot.status || (current.status === "verified" && snapshot.status === "verified"
        && (current.selections[key] !== snapshot.selections[key]
          || current.repair?.get(key) !== snapshot.repair?.get(key)))) throw unavailable();
      this.ledger.assertSettingsSelectionCurrent(kind, name, current, prepared);
    };
    validate();
    if (this.ledger.missing) {
      await assertNoRetainedInventory();
      return validate;
    }
    if (snapshot.status === "verified") return validate;
    try {
      await lstat(join(this.options.root, kind, name));
    } catch (error) {
      if (isMissingPathError(error)) return validate;
      throw error;
    }
    throw unavailable();
  }

  list(purpose: "active" | "management" | "repair" = "active"): LedgerEntry[] {
    return this.ledger.list(undefined, undefined, purpose);
  }

  hasVerifiedInventory(): boolean {
    return process.platform !== "win32" || !(this.ledger.missing || this.ledger.pendingReview || this.ledger.hasPendingInstall);
  }

  installed(kind: ContentKind, name: string): InstalledPackage | null {
    const entry = this.ledger.list(kind, undefined, "management").find((entry) => entry.name === name);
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
    options: { switchSource?: boolean; adopt?: boolean; repairPendingInstall?: boolean; componentConsents?: readonly ComponentConsent[]; assertConsent?: (consent: ConsentFingerprint) => void } = {},
  ): Promise<{ action: InstallAction; entry: LedgerEntry }> {
    if ((staged.plan as PackagePlan).kind === "language") {
      throw new MarketplaceError("CONTENT_RULE_VIOLATION", "Language packages are no longer supported");
    }
    assertAveHomeAcceptsInstalls();
    return this.mutate(async () => {
      const { plan, files, contentSha256 } = staged;
      for (const item of staged.diagnostics ?? []) log.warn(item, "Agent plugin component refused");
      const repairPendingInstall = options.repairPendingInstall === true;
      this.ledger.assertNoPendingInstall(plan.kind, plan.name, repairPendingInstall);
      const previous = this.ledger.get(plan.kind, plan.name) ?? null;
      const action = classifyInstall(plan, this.installed(plan.kind, plan.name), options);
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
      const validateSettingsSelection = await this.assertSettingsSelectionAvailable(plan.kind, plan.name, repairPendingInstall);
      if (validateSettingsSelection) {
        const credentialRevision = content.kind === "provider" && "preset" in content
          ? this.options.activation.providerCredentialRevision?.(content.preset, installId) : undefined;
        entry.settingsBinding = {
          ...(credentialRevision !== undefined ? { credentialRevision } : {}),
          ...(previous?.origin.installId ? { predecessor: previous.origin.installId } : {}),
        };
      }
      // A directory no install has used: nothing that runs is moved or overwritten.
      const dir = this.packageDir(entry);
      validateSettingsSelection?.();
      try {
        for (const file of files) {
          const target = join(dir, ...file.path.split("/"));
          await this.#files.mkdir(dirname(target), { recursive: true });
          await this.#files.write(target, file.data, { mode: installFileMode(file), flag: "wx" });
        }
        const verified = await readVerifiedInstalledFiles(dir, readbackDigest, projection?.executablePaths);
        const verifiedContent = projection ? projectedContent(projection, verified) : content;
        let activated: { retired: Promise<void> };
        if (process.platform === "win32") {
          if (validateSettingsSelection) await this.ledger.stageSettingsRevision(entry, validateSettingsSelection);
          const select: ContentSelection | null = validateSettingsSelection ? null : async (publication) => {
            const passive = await this.prepareProjection(entry, { entry, content: verifiedContent, dir });
            await this.ledger.put(entry, {
              repairPendingInstall,
              validate: () => { passive?.validate(); publication?.validate(); },
              publish: () => { publication?.publish(); passive?.publish(); },
            });
          };
          assertAveHomeAcceptsInstalls();
          activated = await this.options.activation.activate(verifiedContent, entry, previous, options.adopt === true, dir, options.componentConsents, select,
            validateSettingsSelection && (() => validateSettingsSelection(entry)));
          if (this.ledger.get(entry.kind, entry.name)?.origin.installId !== installId) {
            if (validateSettingsSelection) throw new Error("Prepared content selection missing");
            await select?.();
          }
          if (previous) this.removeWhenRetired(previous, activated.retired);
          return { action, entry };
        }
        await this.ledger.put(entry);
        try {
          assertAveHomeAcceptsInstalls();
          activated = await this.options.activation.activate(verifiedContent, entry, previous, options.adopt === true, dir, options.componentConsents);
        } catch (error) {
          await undo([["restore the ledger entry", () => (previous ? this.ledger.put(previous) : this.ledger.remove(entry.kind, entry.name))]]);
          throw error;
        }
        if (previous) this.removeWhenRetired(previous, activated.retired);
        return { action, entry };
      } catch (error) {
        const selected = this.ledger.get(entry.kind, entry.name);
        if (process.platform !== "win32" || selected?.origin.installId !== installId) {
          await undo([["remove the new files", () => this.#files.remove(dir, { recursive: true, force: true })]]);
        }
        throw error;
      }
    });
  }

  private async prepareProjection(entry: LedgerEntry, candidate?: LoadedContent): Promise<PreparedContentProjection | undefined> {
    if (!this.options.prepareProjection) return;
    const loaded: LoadedContent[] = [];
    const broken: BrokenContent[] = [];
    for (const prior of this.ledger.list()) {
      if (prior.kind === "language" || (prior.kind === entry.kind && prior.name === entry.name)) continue;
      const item = await this.loadOne(prior);
      if ("content" in item) loaded.push(item);
      else broken.push(item);
    }
    if (candidate) loaded.push(candidate);
    return this.options.prepareProjection({ loaded, broken });
  }

  /** Remove replaced files only after retirement, outside serialization. */
  private removeWhenRetired(previous: LedgerEntry, retired: Promise<void>): void {
    const dir = this.packageDir(previous);
    void retired
      .then(() => withInstalledStateMutation(async () => {
        const settings = this.options.settingsSelections?.();
        const key = `${previous.kind}:${previous.name}`;
        if (settings && isSettingsOwnedContent(previous.kind)
          && (settings.status !== "verified" || settings.withheld === key || settings.repair?.has(key))) return;
        // A same-version legacy reinstall leaves nothing to remove twice; a directory a live entry names is never removed.
        const current = this.ledger.get(previous.kind, previous.name);
        if (current && this.packageDir(current) === dir) return;
        await this.#files.remove(dir, { recursive: true, force: true });
      }))
      .catch((error: unknown) => log.warn({ dir, err: errorMessage(error) }, "the replaced package's files could not be retired"));
  }

  /** Collect retired payloads before activation. */
  async sweep(): Promise<string[]> {
    return this.mutate(async () => {
      // A ledger pending review names nothing it can vouch for; sweeping by it would delete every installed package before the
      // user has reviewed anything. Nothing is swept until the ledger is approved.
      if (this.ledger.pendingReview || this.ledger.hasPendingInstall) {
        log.warn("Content sweep awaits ledger review or recovery");
        return [];
      }
      const settings = this.options.settingsSelections?.();
      if (settings && (settings.status !== "verified" || this.ledger.missing)) return [];
      const selected = this.ledger.list(undefined, settings);
      const removed: string[] = [];
      if (process.platform === "win32" && settings?.status === "verified") {
        const verifiedPayloads = new Set<string>();
        for (const entry of selected) {
          if (!isSettingsOwnedContent(entry.kind)) continue;
          const key = `${entry.kind}:${entry.name}`;
          if (settings.selections[key] !== entry.origin.installId) continue;
          const payload = await this.loadOne(entry);
          if ("content" in payload) verifiedPayloads.add(key);
        }
        removed.push(...await this.ledger.sweepSettingsRevisions(settings, verifiedPayloads));
      }
      // Unknown directories carry no Windows retirement evidence.
      if (process.platform === "win32") return removed;
      const named = new Set(selected.map((entry) => this.packageDir(entry)));
      const entries = async (dir: string) => readdir(dir, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return [];
        throw error;
      });
      for (const kind of await entries(this.options.root)) {
        // Preserve legacy language payloads, including directories no ledger entry names.
        if (kind.name === "language") continue;
        if (!kind.isDirectory() || !(CONTENT_KINDS as readonly string[]).includes(kind.name)) continue;
        for (const name of await entries(join(this.options.root, kind.name))) {
          if (!name.isDirectory()) continue;
          const packageRoot = join(this.options.root, kind.name, name.name);
          for (const child of await entries(packageRoot)) {
            if (!child.isDirectory()) continue;
            const candidates = child.name === ".installs"
              ? (await entries(join(packageRoot, ".installs"))).filter((item) => item.isDirectory()).map((item) => join(packageRoot, ".installs", item.name))
              : SAFE_VERSION.test(child.name) ? [join(packageRoot, child.name)] : [];
            for (const candidate of candidates) {
              if (named.has(candidate)) continue;
              await this.#files.remove(candidate, { recursive: true, force: true });
              removed.push(candidate);
            }
          }
        }
      }
      return removed;
    });
  }

  /** Font-family providers must be unique so removing one cannot clear another selection. */
  private async assertClaimFree(staged: StagedContent): Promise<void> {
    const claim = claimOf(staged.content);
    if (!claim) return;
    for (const other of this.ledger.list()) {
      if (other.kind !== staged.plan.kind || other.name === staged.plan.name) continue;
      const loaded = await this.loadOne(other);
      if ("content" in loaded && claimOf(loaded.content) === claim) {
        throw new MarketplaceError("PACKAGE_ID_CONFLICT", `${other.name} already provides ${claim}`);
      }
    }
  }

  /** Policy-locked source bindings cannot be removed; absent packages return null. */
  async uninstall(kind: ContentKind, name: string, policy: MarketplacePolicy, expectedSelection?: LedgerEntry): Promise<LedgerEntry | null> {
    return this.mutate(async () => {
      const selected = this.ledger.get(kind, name);
      if (expectedSelection && !isDeepStrictEqual(selected, expectedSelection)) {
        throw new MarketplaceError("PACKAGE_ID_CONFLICT", "Content selection changed before removal");
      }
      const entry = expectedSelection ? selected : this.ledger.list(kind, undefined, "management").find((entry) => entry.name === name);
      if (!entry) {
        await this.assertSettingsSelectionAvailable(kind, name);
        return null;
      }
      const repairPendingInstall = this.ledger.hasHeldJournal(kind, name);
      this.ledger.assertNoPendingInstall(kind, name, repairPendingInstall);
      const repairing = selected === undefined;
      // An unresolved install journal cannot establish a policy binding.
      const sourceId = repairPendingInstall || (repairing && entry.origin.sourceId === null)
        ? requiredByPolicy(policy, kind, name)?.source ?? entry.origin.sourceId : entry.origin.sourceId;
      assertNotRequiredByPolicy(policy, kind, name, sourceId, "uninstall");
      const validateSettingsSelection = await this.assertSettingsSelectionAvailable(kind, name, repairPendingInstall);
      const loaded = repairing ? null : await this.loadOne(entry);
      if (process.platform === "win32") {
        const select: ContentSelection | null = validateSettingsSelection ? null : async (publication) => {
          const passive = await this.prepareProjection(entry);
          await this.ledger.remove(kind, name, {
            repairPendingInstall,
            validate: () => { passive?.validate(); publication?.validate(); },
            publish: () => { publication?.publish(); passive?.publish(); },
          });
        };
        let removal: LedgerEntry | undefined;
        if (validateSettingsSelection) {
          const installId = randomUUID();
          removal = {
            ...entry, settingsBinding: { removed: true, ...(!repairing && entry.origin.installId ? { predecessor: entry.origin.installId } : {}) },
            origin: { ...entry.origin, installId, payloadDir: installPayloadDir(kind, name, installId) },
          };
          await this.ledger.stageSettingsRevision(removal, validateSettingsSelection);
        }
        const activation = await this.options.activation.deactivate(entry, loaded && "content" in loaded ? loaded.content : null,
          repairing ? undefined : this.packageDir(entry), select,
          removal ? () => validateSettingsSelection?.(removal) : validateSettingsSelection, removal);
        if (this.ledger.get(kind, name) || (repairPendingInstall && this.ledger.hasPendingInstall)) {
          if (validateSettingsSelection) throw new Error("Content removal selection missing");
          await select?.();
        }
        if (repairing) return entry;
        if (activation) this.removeWhenRetired(entry, activation.retired);
        else {
          const target = validateSettingsSelection ? this.packageDir(entry) : join(this.options.root, kind, name);
          try { await this.#files.remove(target, { recursive: true, force: true }); }
          catch (error) { log.warn({ err: errorMessage(error) }, "Removed payload awaits sweep"); }
        }
        return entry;
      }
      await this.options.activation.deactivate(entry, loaded && "content" in loaded ? loaded.content : null, this.packageDir(entry));
      await this.ledger.remove(kind, name);
      const target = join(this.options.root, kind, contentStorageName(kind, name));
      await this.#files.remove(target, { recursive: true, force: true });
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
    const loaded = await this.serialize(() => this.loadOne(entry));
    if (!("content" in loaded)) return unknownConsent(kind);
    const files = await readVerifiedInstalledFiles(loaded.dir, entry.origin.contentSha256);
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
    return this.serialize(async () => {
      const loaded: LoadedContent[] = [];
      const broken: BrokenContent[] = [];
      for (const entry of this.ledger.list()) {
        if (entry.kind === "language") continue;
        const result = await this.loadOne(entry);
        if ("content" in result) loaded.push(result);
        else broken.push(result);
      }
      return { loaded, broken };
    });
  }

  private async loadOne(entry: LedgerEntry): Promise<LoadedContent | BrokenContent> {
    if (!isDataContentKind(entry.kind)) return { entry, problem: `${entry.kind} packages are not applied by this build` };
    try {
      const dir = this.packageDir(entry);
      if (requiresAgentPluginReceipt(entry) && !legacyAgentPluginReceipt(entry)) {
        const { projection, files } = await readVerifiedFolderAgentPlugin(entry, dir);
        return { entry, content: { kind: "agent-plugin", components: projection.components, references: projection.references, files }, dir };
      }
      if (!requiresAgentPluginReceipt(entry) && entry.origin.agentPluginReceipt !== undefined) throw new Error("Unexpected Agent Plugin receipt");
      const files = await readVerifiedInstalledFiles(dir, entry.origin.contentSha256);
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
        const { components, diagnostics } = discoverAgentPluginComponents(files, context);
        for (const item of diagnostics) log.warn(item, "Agent plugin component refused");
        return { entry, content: { kind: "agent-plugin", components, files }, dir };
      }
      const content = parseContent(entry.kind, files, context);
      return { entry, content, dir };
    } catch (error) {
      return { entry, problem: errorMessage(error) };
    }
  }
}

function legacyAgentPluginReceipt(entry: LedgerEntry): boolean {
  const receipt: unknown = entry.origin.agentPluginReceipt;
  return isRecord(receipt) && Object.keys(receipt).length === 1
    && (receipt.provenance === "legacy-v1" || (receipt.provenance === "local-package" && entry.origin.sourceId === null));
}
