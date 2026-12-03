/** Installs use unique directories and roll back failed activation without moving live files.
 * Loading verifies installed bytes; replaced directories survive until their activation retires. */
import { assertAveHomeAcceptsInstalls, WindowsAveHomeDaclRefusedError } from "../../shared/ave-home.js";
import { bindAveHomeFiles, openReadOnlyFile } from "../../shared/ave-home-authority.js";
import { admitWindowsReparse, pinWindowsPaths } from "../../shared/windows-path-facts.js";
import { isStableAgentPluginVersion, localAgentPluginVersion, parseAgentPluginManifest, type AgentPluginReceiptProvenance } from "../../plugins/agent-plugin-manifest.js";
import { AVE_EXTENSION_NAMESPACE } from "../../plugins/public-contract.js";
import { isFolderRevision } from "../sources/source-tree.js";
import { randomUUID } from "node:crypto";
import { withInstalledStateMutation } from "../../main/installed-state-mutation.js";
import { lstat, readdir, readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { createMarketplaceLogger } from "../log.js";
import { errorMessage } from "../../shared/error-message.js";
import { assertNotRequiredByPolicy } from "../boot-installs/run.js";
import { MARKETPLACE_DESCRIPTOR_FILE, type PackageDescriptor } from "../catalog/types.js";
import type { ComponentConsent, ReviewedComponentConsent } from "../../shared/git-marketplace.js";
import { MarketplaceError } from "../errors.js";
import { readDescriptorAtVersion, type PackagePlan, type RepositoryAccess } from "../resolve/descriptor.js";
import { classifyInstall, type InstallAction, type InstalledPackage } from "../resolve/identity.js";
import { treeDigest } from "../resolve/plugin-ladder.js";
import { discoverAgentPluginComponents } from "./agent-plugin-components.js";
import type { AgentPluginFolderEvidence } from "./agent-plugin-folder-evidence.js";
import type { MarketplacePolicy } from "../sources/policy.js";
import { isDataContentKind, parseContent, type ContentFile, type DataContentKind, type ParsedContent } from "./kinds.js";
import { ContentLedger, contentStorageName, installPayloadDir, requiresAgentPluginReceipt, type LedgerEntry } from "./ledger.js";
import type { AgentPluginComponents } from "../catalog/types.js";
import type { AgentPluginPackageRecord } from "../sources/agent-plugin-package-record.js";
import { bindFolderAgentPluginProjection, readFolderAgentPluginProjection, verifyAgentPluginProjectionFiles, type InstalledAgentPluginProjection } from "./installed-agent-plugin-projection.js";
import { isRecord } from "../../shared/is-record.js";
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

function digestOf(files: readonly ContentFile[]): string {
  return treeDigest(files.map((file) => ({ ...file, executable: file.executable === true })));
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
  /** Complete validation, then await beforePublish when supplied before changing active state. */
  activate(content: ParsedContent, entry: LedgerEntry, previous: LedgerEntry | null, adopt: boolean, dir?: string, componentConsents?: readonly ComponentConsent[], beforePublish?: () => Promise<void>): Promise<{ retired: Promise<void> }>;
  /** Before the ledger drops the package; a throw leaves it installed. `content` is null when its files no longer parse. */
  deactivate(entry: LedgerEntry, content: ParsedContent | null, dir?: string): Promise<void>;
  /** Publish approvals only after the store validates their binding to the installed generation. */
  approveComponents(entry: LedgerEntry, content: ParsedContent & { kind: "agent-plugin" }, dir: string, consents: readonly ComponentConsent[]): Promise<void>;
}

export interface ContentStoreOptions {
  root: string;
  activation: ContentActivation;
  now?: () => Date;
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
const WINDOWS_JUNCTION_TAG = 0xa0000003;
const WINDOWS_SYMLINK_TAG = 0xa000000c;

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

function assertInstalledDirectoryLayout(files: readonly ContentFile[], directories: ReadonlySet<string>): void {
  // The writer creates only file parents. The verified file paths therefore
  // define the layout even when the receipt predates folder evidence.
  const expected = new Set<string>();
  for (const { path } of files) {
    for (let slash = path.lastIndexOf("/"); slash > 0; slash = path.lastIndexOf("/", slash - 1)) {
      const parent = path.slice(0, slash);
      if (expected.has(parent)) break;
      expected.add(parent);
    }
  }
  for (const path of directories) {
    if (!expected.delete(path)) throw new Error(`Unexpected installed directory: ${path}`);
  }
  for (const path of expected) throw new Error(`Missing installed directory: ${path}`);
}

function installedExecutable(mode: number): boolean {
  return process.platform !== "win32" && (mode & 0o111) !== 0;
}

function installFileMode(file: ContentFile): number {
  return file.executable === true ? 0o700 : 0o600;
}

async function assertInstalledDirectory(dir: string): Promise<void> {
  if (process.platform !== "win32") {
    if (!(await lstat(dir)).isDirectory()) throw new Error("Installed package root is not a directory");
    return;
  }
  const [facts] = pinWindowsPaths([resolve(dir)]);
  if (facts?.exists === true && (!facts.directory || facts.reparseTag === WINDOWS_JUNCTION_TAG || facts.reparseTag === WINDOWS_SYMLINK_TAG)) {
    throw new Error("Installed package root is not a directory");
  }
  if (facts?.exists !== true || facts.volumeSerialNumber === null || facts.fileIndex === null
    || admitWindowsReparse(facts) !== true) {
    throw new Error("Installed package root failed Windows path evidence");
  }
  const stat = await lstat(dir, { bigint: true });
  if (!stat.isDirectory() || stat.dev !== BigInt(facts.volumeSerialNumber) || stat.ino !== BigInt(facts.fileIndex)) {
    throw new Error("Installed package root changed after Windows path evidence");
  }
}

async function readInstalledFiles(dir: string, expectedDigest: string, projection?: InstalledAgentPluginProjection): Promise<ContentFile[]> {
  await assertInstalledDirectory(dir);
  const files: ContentFile[] = [];
  const directories = new Set<string>();
  const walk = async (current: string, prefix: string): Promise<void> => {
    const entries = await readdir(current, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const path = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = join(current, entry.name);
      const before = await lstat(full, { bigint: true });
      if (entry.isDirectory() && before.isDirectory()) {
        directories.add(path);
        await walk(full, path);
      } else if (entry.isFile() && before.isFile()) {
        const handle = await openReadOnlyFile(full);
        try {
          const opened = await handle.stat({ bigint: true });
          if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino || opened.mode !== before.mode) {
            throw new Error(`${path} changed before installed content verification`);
          }
          files.push({ path, data: await handle.readFile(), executable: installedExecutable(Number(opened.mode)) });
        } finally {
          await handle.close();
        }
      } else throw new Error(`${path} is not a regular file or directory`);
      const after = await lstat(full, { bigint: true });
      if (after.dev !== before.dev || after.ino !== before.ino || after.mode !== before.mode) {
        throw new Error(`${path} changed during installed content verification`);
      }
    }
  };
  await walk(dir, "");
  if (projection) {
    const executable = new Set(projection.executablePaths);
    for (const file of files) {
      if (process.platform === "win32") file.executable = executable.has(file.path);
      else if (file.executable !== executable.has(file.path)) throw new Error("the installed files changed executable mode");
    }
  }
  if (digestOf(files) !== expectedDigest) throw new Error("the installed files changed after install");
  assertInstalledDirectoryLayout(files, directories);
  return files;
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

  /** Reads the ledger only; nothing is created until the first install. */
  static async open(options: ContentStoreOptions): Promise<ContentStore> {
    const ledger = await ContentLedger.open(join(options.root, "ledger.json"));
    if (process.platform === "win32") await ledger.recoverPendingInstall();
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

  list(): LedgerEntry[] {
    return this.ledger.list();
  }

  installed(kind: ContentKind, name: string): InstalledPackage | null {
    const entry = this.ledger.get(kind, name);
    return entry ? { kind, name, version: entry.version, sourceId: entry.origin.sourceId, authoredVersion: entry.origin.authoredVersion } : null;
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
    options: { switchSource?: boolean; adopt?: boolean; componentConsents?: readonly ComponentConsent[]; assertConsent?: (consent: ConsentFingerprint) => void } = {},
  ): Promise<{ action: InstallAction; entry: LedgerEntry }> {
    if ((staged.plan as PackagePlan).kind === "language") {
      throw new MarketplaceError("CONTENT_RULE_VIOLATION", "Language packages are no longer supported");
    }
    assertAveHomeAcceptsInstalls();
    return this.mutate(async () => {
      const { plan, files, contentSha256 } = staged;
      for (const item of staged.diagnostics ?? []) log.warn(item, "Agent plugin component refused");
      const previous = this.ledger.get(plan.kind, plan.name) ?? null;
      const action = classifyInstall(plan, this.installed(plan.kind, plan.name), options);
      const projection = staged.projection && structuredClone(staged.projection);
      const content = projection ? projectedContent(projection, files) : staged.content;
      const consent = stagedConsent({ ...staged, content });
      options.assertConsent?.(consent);
      await this.assertClaimFree(staged);
      if (digestOf(files) !== contentSha256) throw new Error("the staged files do not match the package digest");
      // Project executable mode from the verified staged tree for install readback.
      const readbackDigest = process.platform === "win32"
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
      // A directory no install has used: nothing that runs is moved or overwritten.
      const dir = this.packageDir(entry);
      try {
        for (const file of files) {
          const target = join(dir, ...file.path.split("/"));
          await this.#files.mkdir(dirname(target), { recursive: true });
          await this.#files.write(target, file.data, { mode: installFileMode(file), flag: "wx" });
        }
        const verified = await readInstalledFiles(dir, readbackDigest);
        const executable = projection && new Set(projection.executablePaths);
        const verifiedContent = projection && executable
          ? projectedContent(projection, verified.map((file) => ({ ...file, executable: executable.has(file.path) })))
          : content;
        await this.ledger.put(entry, process.platform === "win32" ? previous : undefined);
        let activated: { retired: Promise<void> };
        try {
          const args = [verifiedContent, entry, previous, options.adopt === true, dir, options.componentConsents] as const;
          if (process.platform === "win32") {
            assertAveHomeAcceptsInstalls();
            activated = await this.options.activation.activate(...args, () => this.ledger.finishPendingInstall());
            if (this.ledger.hasPendingInstall) throw new Error("Content activation did not commit the pending install");
          } else {
            activated = await this.options.activation.activate(...args);
          }
        } catch (error) {
          if (this.ledger.hasPendingInstall) {
            try { await this.ledger.recoverPendingInstall(); }
            catch (rollbackError) {
              log.warn({ err: errorMessage(rollbackError) }, "content install will recover its predecessor on restart");
              if (rollbackError instanceof WindowsAveHomeDaclRefusedError) throw rollbackError;
            }
          } else {
            await undo([["restore the ledger entry", () => (previous ? this.ledger.put(previous) : this.ledger.remove(entry.kind, entry.name))]]);
          }
          throw error;
        }
        if (previous) this.removeWhenRetired(previous, activated.retired);
        return { action, entry };
      } catch (error) {
        if (process.platform !== "win32" || !this.ledger.hasRecordedInstall(entry.kind, entry.name, installId)) {
          await undo([["remove the new files", () => this.#files.remove(dir, { recursive: true, force: true })]]);
        }
        throw error;
      }
    });
  }

  /** Remove replaced files only after retirement, outside serialization; boot sweeps abandoned directories. */
  private removeWhenRetired(previous: LedgerEntry, retired: Promise<void>): void {
    const dir = this.packageDir(previous);
    void retired
      .then(() => withInstalledStateMutation(async () => {
        // A same-version legacy reinstall leaves nothing to remove twice; a directory a live entry names is never removed.
        const current = this.ledger.get(previous.kind, previous.name);
        if (current && this.packageDir(current) === dir) return;
        await this.#files.remove(dir, { recursive: true, force: true });
      }))
      .catch((error: unknown) => log.warn({ dir, err: errorMessage(error) }, "the replaced package's files stay until the next start"));
  }

  /** Before activation, remove install directories not named by the ledger. */
  async sweep(): Promise<string[]> {
    return this.mutate(async () => {
      // A ledger pending review names nothing it can vouch for; sweeping by it would delete every installed package before the
      // user has reviewed anything. Nothing is swept until the ledger is approved.
      if (this.ledger.pendingReview || this.ledger.hasPendingInstall) {
        log.warn("installed content sweep skipped: the installed content ledger is awaiting review or recovery");
        return [];
      }
      const removed: string[] = [];
      const named = new Set(this.ledger.list().map((entry) => this.packageDir(entry)));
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
  async uninstall(kind: ContentKind, name: string, policy: MarketplacePolicy): Promise<LedgerEntry | null> {
    return this.mutate(async () => {
      const entry = this.ledger.get(kind, name);
      if (!entry) return null;
      assertNotRequiredByPolicy(policy, kind, name, entry.origin.sourceId, "uninstall");
      this.ledger.assertNoPendingInstall();
      const loaded = await this.loadOne(entry);
      await this.options.activation.deactivate(entry, "content" in loaded ? loaded.content : null, this.packageDir(entry));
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
    const files = await readInstalledFiles(loaded.dir, entry.origin.contentSha256);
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
        const projection = readFolderAgentPluginProjection(entry);
        const files = await readInstalledFiles(dir, entry.origin.contentSha256, projection);
        return { entry, content: projectedContent(projection, files), dir };
      }
      if (!requiresAgentPluginReceipt(entry) && entry.origin.agentPluginReceipt !== undefined) throw new Error("Unexpected Agent Plugin receipt");
      const files = await readInstalledFiles(dir, entry.origin.contentSha256);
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
