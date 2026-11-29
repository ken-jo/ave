/** Ledger entries bind installed bytes and provenance; unreadable ledgers stop the store.
 * Current installs have unique payload directories; legacy installs use version directories. */
import { lstat, readdir, realpath } from "node:fs/promises";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { isCommittedAtomicWriteError, isMissingPathError } from "../../lib/atomic-file.js";
import { createMarketplaceLogger } from "../log.js";
import { withInstalledStateMutation } from "../../main/installed-state-mutation.js";
import { readAveHomeInput, readAveHomeInputSync } from "../../shared/ave-home-trust.js";
import { AveHomeConfigurationRefusedWriteError } from "../../shared/ave-home.js";
import { writeAuthorityFileAtomicAtPath } from "../../main/storage/feature-namespace.js";
import { bindAveHomeFiles } from "../../shared/ave-home-authority.js";
import { parseStrictJson } from "../catalog/strict-json.js";
import { isPackageName } from "../catalog/types.js";
import type { SourceOrigin } from "../sources/registry.js";
import type { OriginReader } from "../sources/retained.js";
import { isSourcePin } from "../sources/source-tree.js";
import { treeDigest } from "../resolve/tree-digest.js";
import { CONTENT_KINDS, type ContentKind } from "./rules.js";
import { readInstalledFiles } from "./installed-files.js";
import { parseConsentFingerprint, assertRetiredThemeConsent, type ConsentFingerprint } from "../updates/consent-record.js";
import { isRecord } from "../../shared/is-record.js";

interface ContentOrigin {
  sourceId: string | null;
  sourceOrigin: SourceOrigin | null;
  /** The snapshot commit the install plan was bound to (kept by snapshot pruning). */
  commit: string | null;
  packagePath: string;
  version: string;
  contentSha256: string;
  installedAt: string;
  /** Unique install UUID; absent on legacy entries. */
  installId?: string;
  /** `<kind>/<name>/.installs/<installId>`, relative to the packages root; absent for a legacy install. */
  payloadDir?: string;
  /** Accepted consent fingerprint; absent on legacy entries. */
  consent?: ConsentFingerprint;
}

export interface LedgerEntry {
  kind: ContentKind;
  name: string;
  version: string;
  origin: ContentOrigin;
}

interface PendingInstall {
  installId: string;
  previous: LedgerEntry | null;
}

interface LedgerFile {
  version: 1;
  packages: LedgerEntry[];
  pendingInstall?: PendingInstall;
  settingsRevisions?: LedgerEntry[];
}

export type MarketplaceContentSelection =
  | { status: "verified"; selections: Readonly<Record<string, string | null>>; withheld?: string }
  | { status: "missing" | "unavailable" };
type SettingsSelections = () => MarketplaceContentSelection;
type LedgerSelection = { validate(): void; publish(): void };

function findSettingsRevision(revisions: readonly LedgerEntry[], key: string, installId: string | null): LedgerEntry | undefined {
  return revisions.find((entry) => entry.origin.installId === installId && ledgerKey(entry.kind, entry.name) === key);
}

const log = createMarketplaceLogger("content-ledger");

const SOURCE_ORIGINS = new Set<SourceOrigin>(["official", "managed", "custom", "direct"]);
const ENTRY_KEYS = new Set(["kind", "name", "version", "origin"]);
const ORIGIN_KEYS = new Set(["sourceId", "sourceOrigin", "commit", "packagePath", "version", "contentSha256", "installedAt", "installId", "payloadDir", "consent"]);
const INSTALL_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const SAFE_LEGACY_VERSION = /^[0-9A-Za-z][0-9A-Za-z.+-]*$/u;

export function installPayloadDir(kind: ContentKind, name: string, installId: string): string {
  return `${kind}/${name}/.installs/${installId}`;
}

function pendingMayHaveActivated(kind: ContentKind): boolean {
  return kind === "provider" || kind === "messaging-connection" || kind === "agent-plugin";
}

function ledgerKey(kind: ContentKind, name: string): string {
  return `${kind}:${name}`;
}

export function isSettingsOwnedContent(kind: string): kind is "provider" | "messaging-connection" {
  return kind === "provider" || kind === "messaging-connection";
}

interface RetiredPayload {
  relative: string;
  digest: string;
}

function parse(text: string, path: string): { entries: LedgerEntry[]; retiredPayloads: RetiredPayload[]; pendingInstall?: PendingInstall; settingsRevisions?: LedgerEntry[] } {
  const fail = (why: string): never => {
    throw new Error(`${path}: ${why}`);
  };
  const value = parseStrictJson(text);
  if (!isRecord(value)) return fail("not an object");
  if (Object.keys(value).some((key) => key !== "version" && key !== "packages" && !(process.platform === "win32" && (key === "pendingInstall" || key === "settingsRevisions")))) fail("unknown field");
  if (value.version !== 1) fail("version must be 1");
  if (!Array.isArray(value.packages)) fail("packages must be a list");
  const seen = new Set<string>();
  const entries: LedgerEntry[] = [];
  const retiredPayloads: RetiredPayload[] = [];
  (value.packages as unknown[]).forEach((entry, index) => {
    const at = `packages[${index}]`;
    if (!isRecord(entry)) return fail(`${at} is not an object`);
    if (Object.keys(entry).some((key) => !ENTRY_KEYS.has(key))) fail(`${at} has an unknown field`);
    if (entry.kind !== "theme" && !CONTENT_KINDS.includes(entry.kind as ContentKind)) fail(`${at}.kind is not a content kind`);
    if (!isPackageName(entry.name)) fail(`${at}.name is not a package name`);
    if (typeof entry.version !== "string" || entry.version.length === 0) fail(`${at}.version is missing`);
    const origin = entry.origin;
    if (!isRecord(origin)) return fail(`${at}.origin is not an object`);
    if (Object.keys(origin).some((key) => !ORIGIN_KEYS.has(key))) fail(`${at}.origin has an unknown field`);
    if (!(origin.sourceId === null && origin.sourceOrigin === null && origin.commit === null)
      && !(typeof origin.sourceId === "string" && origin.sourceId.length > 0
        && SOURCE_ORIGINS.has(origin.sourceOrigin as SourceOrigin)
        && isSourcePin(origin.commit))
      || typeof origin.packagePath !== "string"
      || origin.version !== entry.version
      || typeof origin.contentSha256 !== "string" || !/^[0-9a-f]{64}$/u.test(origin.contentSha256)
      || typeof origin.installedAt !== "string") {
      fail(`${at}.origin is malformed`);
    }
    if (origin.sourceId === null && entry.kind !== "agent-plugin") fail(`${at}.origin is only local for agent plugins`);
    if ((origin.installId === undefined) !== (origin.payloadDir === undefined)) fail(`${at}.origin names an install directory only in part`);
    if (origin.installId !== undefined
      && (typeof origin.installId !== "string" || !INSTALL_ID.test(origin.installId)
        || origin.payloadDir !== `${String(entry.kind)}/${entry.name as string}/.installs/${origin.installId}`)) {
      fail(`${at}.origin.payloadDir is not its install directory`);
    }
    if (origin.consent !== undefined) {
      if (entry.kind === "theme") assertRetiredThemeConsent(origin.consent, `${path}: ${at}.origin.consent`);
      else {
        const consent = parseConsentFingerprint(origin.consent, `${path}: ${at}.origin.consent`);
        if (consent.kind !== entry.kind) fail(`${at}.origin.consent is not a ${String(entry.kind)} fingerprint`);
      }
    }
    const key = `${String(entry.kind)}:${entry.name as string}`;
    if (seen.has(key)) fail(`${key} is recorded twice`);
    seen.add(key);
    if (entry.kind === "theme") {
      if (typeof origin.payloadDir !== "string" && !SAFE_LEGACY_VERSION.test(entry.version as string)) {
        fail(`${at}.version is not a safe payload directory`);
      }
      const relative = typeof origin.payloadDir === "string" ? origin.payloadDir : `theme/${entry.name as string}/${entry.version as string}`;
      retiredPayloads.push({ relative, digest: origin.contentSha256 as string });
    } else entries.push(entry as unknown as LedgerEntry);
  });
  let settingsRevisions: LedgerEntry[] | undefined;
  if (process.platform === "win32" && value.settingsRevisions !== undefined) {
    if (!Array.isArray(value.settingsRevisions)) return fail("settings revisions must be a list");
    const ids = new Set<string>();
    settingsRevisions = value.settingsRevisions.map((revision) => {
      const [entry] = parse(JSON.stringify({ version: 1, packages: [revision] }), path).entries;
      if (!entry?.origin.installId || ids.has(entry.origin.installId) || (entry.kind !== "provider" && entry.kind !== "messaging-connection")) {
        return fail("invalid settings revision");
      }
      ids.add(entry.origin.installId);
      return entry;
    });
  }
  if (value.pendingInstall === undefined) return { entries, retiredPayloads, settingsRevisions };
  const pending = value.pendingInstall;
  if (!isRecord(pending) || Object.keys(pending).length !== 2 || typeof pending.installId !== "string"
    || pending.previous === undefined) return fail("invalid pending install");
  const candidates = entries.filter((entry) => entry.origin.installId === pending.installId);
  const [candidate] = candidates;
  if (!candidate || candidates.length !== 1) return fail("pending install does not identify one replacement");
  let previous: LedgerEntry | null = null;
  if (pending.previous !== null) {
    const predecessor = parse(JSON.stringify({ version: 1, packages: [pending.previous] }), path).entries[0];
    if (!predecessor || predecessor.kind !== candidate.kind || predecessor.name !== candidate.name
      || predecessor.origin.installId === candidate.origin.installId
      || (predecessor.origin.installId === undefined && !SAFE_LEGACY_VERSION.test(predecessor.version))) {
      return fail("invalid pending install predecessor");
    }
    previous = predecessor;
  }
  return { entries, retiredPayloads, settingsRevisions, pendingInstall: { installId: pending.installId, previous } };
}

export type MarketplaceContentRecovery =
  | { kind: "provider" | "messaging-connection"; name: string }
  | { kind: "unavailable" };

async function hasSettingsPayload(packagesRoot: string): Promise<boolean> {
  for (const kind of CONTENT_KINDS.filter(isSettingsOwnedContent)) {
    const path = join(packagesRoot, kind);
    try {
      if (!(await lstat(path)).isDirectory() || (await readdir(path)).length > 0) return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  return false;
}

/** Read the former settings activation intent before providers and messaging are initialized. */
export async function readPendingSettingsContent(path: string): Promise<MarketplaceContentRecovery | undefined> {
  if (process.platform !== "win32") return;
  try {
    const input = await readAveHomeInput(path);
    if (input.status === "absent") return await hasSettingsPayload(dirname(path)) ? { kind: "unavailable" } : undefined;
    if (input.status === "untrusted") return { kind: "unavailable" };
    const { entries, pendingInstall } = parse(input.bytes.toString("utf8"), path);
    if (!pendingInstall) return;
    const candidate = entries.find((entry) => entry.origin.installId === pendingInstall.installId);
    if (candidate?.kind === "provider" || candidate?.kind === "messaging-connection") {
      return { kind: candidate.kind, name: candidate.name };
    }
  } catch (error) {
    log.warn({ err: error }, "Could not read installed-content recovery state");
    return { kind: "unavailable" };
  }
}

/** Resolve the settings-owned generations from a verified, read-only ledger snapshot before boot consumers run. */
export function settingsSelectionsResolve(path: string, selections: Readonly<Record<string, string | null>>): boolean {
  const active = Object.entries(selections).filter(([, installId]) => installId !== null);
  if (active.length === 0) return true;
  try {
    const input = readAveHomeInputSync(path);
    if (input.status !== "trusted") return false;
    const { entries, pendingInstall, settingsRevisions = [] } = parse(input.bytes.toString("utf8"), path);
    const pending = pendingInstall && entries.find((entry) => entry.origin.installId === pendingInstall.installId);
    const pendingKey = pending && ledgerKey(pending.kind, pending.name);
    return active.every(([key, installId]) => key !== pendingKey && findSettingsRevision(settingsRevisions, key, installId));
  } catch (error) {
    log.warn({ err: error }, "Could not resolve settings-owned content generations");
    return false;
  }
}

/** A missing directory permits an interrupted cleanup to resume; tampered paths fail with their location. */
async function retiredDirectoryExists(path: string): Promise<boolean> {
  try {
    const entry = await lstat(path);
    if (entry.isSymbolicLink()) throw new Error(`Retired package payload is a symbolic link: ${path}`);
    if (!entry.isDirectory()) throw new Error(`Retired package payload is not a directory: ${path}`);
    return true;
  } catch (error) {
    if (isMissingPathError(error)) return false;
    throw error;
  }
}

/** The canonical store root and every component below it are inspected without following links. */
async function retiredPathExists(root: string, relative: string): Promise<boolean> {
  let path = root;
  if (!await retiredDirectoryExists(path)) return false;
  for (const segment of relative.split("/")) {
    path = join(path, segment);
    if (!await retiredDirectoryExists(path)) return false;
  }
  return true;
}

/** Validate every target before deleting payloads; prune only empty package-owned parent directories. */
async function removeRetiredPayloads(root: string, payloads: readonly RetiredPayload[]): Promise<number> {
  const files = bindAveHomeFiles(root);
  const existing: string[] = [];
  const parents = new Set<string>();
  for (const { relative, digest } of payloads) {
    if (await retiredPathExists(root, relative)) {
      const path = join(root, relative);
      if (process.platform === "win32") {
        const installed = await readInstalledFiles(path);
        if (treeDigest(installed.map((file) => ({ ...file, executable: file.executable === true }))) !== digest) {
          throw new Error(`Retired package payload does not match its ledger digest: ${relative}`);
        }
      }
      existing.push(path);
    }
    const parent = dirname(relative);
    if (parent.endsWith("/.installs")) parents.add(parent);
    parents.add(relative.split("/").slice(0, 2).join("/"));
  }
  for (const path of existing) await files.remove(path, { recursive: true, force: true });
  for (const relative of parents) {
    if (!await retiredPathExists(root, relative)) continue;
    try { await files.rmdir(join(root, relative)); }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (!isMissingPathError(error) && code !== "ENOTEMPTY" && code !== "EEXIST") throw error;
    }
  }
  return existing.length;
}

export class ContentLedger {
  private constructor(
    private readonly path: string,
    private readonly entries: Map<string, LedgerEntry>,
    /**
     * The file was pending review in the home content trust manifest when this view was opened: it lists nothing, sweeps
     * nothing and is never rewritten from that empty view. A mutation re-reads it, so an approval made since is honoured.
     */
    public pendingReview = false,
    private pendingInstall?: PendingInstall,
    private readonly selections?: SettingsSelections,
    private settingsRevisions: LedgerEntry[] = [],
    public missing = false,
  ) {}

  static async open(path: string, selections?: SettingsSelections): Promise<ContentLedger> {
    // The ledger's digests vouch for installed packages, like a plugin install receipt: one verified buffer, and a ledger
    // pending review installs nothing.
    const input = await readAveHomeInput(path);
    if (input.status === "untrusted") return new ContentLedger(path, new Map(), true, undefined, selections);
    const parsed: ReturnType<typeof parse> = input.status === "absent" ? { entries: [], retiredPayloads: [] } : parse(input.bytes.toString("utf8"), path);
    if (parsed.retiredPayloads.length > 0) {
      await withInstalledStateMutation(async () => {
        const payloadsRemoved = await removeRetiredPayloads(await realpath(dirname(path)), parsed.retiredPayloads);
        await writeAuthorityFileAtomicAtPath(path, `${JSON.stringify({ version: 1, packages: parsed.entries, pendingInstall: parsed.pendingInstall, settingsRevisions: parsed.settingsRevisions }, null, 2)}\n`);
        log.info({ entriesRemoved: parsed.retiredPayloads.length, payloadsRemoved }, "Retired content migrated");
      });
    }
    return new ContentLedger(path, new Map(parsed.entries.map((entry) => [ledgerKey(entry.kind, entry.name), entry])),
      false, parsed.pendingInstall, selections, parsed.settingsRevisions, input.status === "absent");
  }

  get(kind: ContentKind, name: string): LedgerEntry | undefined {
    return process.platform === "win32" ? this.list(kind).find((entry) => entry.name === name) : this.entries.get(ledgerKey(kind, name));
  }

  list(kind?: ContentKind, settings = this.selections?.(), purpose: "active" | "retained" = "active"): LedgerEntry[] {
    if (process.platform === "win32" && purpose === "retained") {
      const entries = [...this.entries.values(), ...this.settingsRevisions];
      if (this.pendingInstall?.previous) entries.push(this.pendingInstall.previous);
      return kind ? entries.filter((entry) => entry.kind === kind) : entries;
    }
    const selected = new Map(this.entries);
    if (process.platform === "win32") {
      if (settings && settings.status !== "verified") {
        for (const [key, entry] of selected) if (isSettingsOwnedContent(entry.kind)) selected.delete(key);
      }
      if (settings?.status === "verified") for (const [key, installId] of Object.entries(settings.selections)) {
        if (key === settings.withheld) continue;
        selected.delete(key);
        const revision = findSettingsRevision(this.settingsRevisions, key, installId);
        if (revision) selected.set(key, revision);
      }
      const candidate = this.pendingCandidate();
      if (candidate && this.pendingInstall) {
        const [key, entry] = candidate;
        if (pendingMayHaveActivated(entry.kind) || !this.pendingInstall.previous) selected.delete(key);
        else selected.set(key, this.pendingInstall.previous);
      }
      if (settings?.status === "verified" && settings.withheld) selected.delete(settings.withheld);
    }
    const all = [...selected.values()];
    return kind ? all.filter((entry) => entry.kind === kind) : all;
  }

  get hasPendingInstall(): boolean {
    return this.pendingInstall !== undefined;
  }

  async put(entry: LedgerEntry, selection?: LedgerSelection): Promise<void> {
    return withInstalledStateMutation(async () => {
      await this.reloadIfPending();
      this.assertNoPendingInstall(entry.kind, entry.name);
      const next = new Map(this.entries);
      next.set(ledgerKey(entry.kind, entry.name), entry);
      await this.write(next, selection);
    });
  }

  /** Resolve the item from the current ledger without performing boot recovery or publishing a new view. */
  assertSettingsSelectionCurrent(kind: ContentKind, name: string, settings: MarketplaceContentSelection, prepared?: LedgerEntry): void {
    const key = ledgerKey(kind, name);
    const unavailable = () => new Error("Marketplace content recovery must finish before changing its selection");
    if (settings.status === "unavailable" || (settings.status === "verified" && settings.withheld === key)) throw unavailable();
    this.assertNoPendingInstall(kind, name);
    const input = readAveHomeInputSync(this.path);
    if (this.pendingReview || input.status === "untrusted") {
      throw new AveHomeConfigurationRefusedWriteError(this.path, "change the installed content ledger", "pending");
    }
    if (this.missing !== (input.status === "absent")) throw unavailable();
    const disk: ReturnType<typeof parse> = input.status === "trusted"
      ? parse(input.bytes.toString("utf8"), this.path) : { entries: [], retiredPayloads: [] };
    const { entries, pendingInstall, settingsRevisions = [] } = disk;
    const matches = (entry: LedgerEntry) => entry.kind === kind && entry.name === name;
    const legacy = entries.find(matches);
    if (pendingInstall && legacy?.origin.installId === pendingInstall.installId) throw unavailable();
    if (settings.status === "missing" && (legacy || settingsRevisions.some((entry) =>
      matches(entry) && entry.origin.installId !== prepared?.origin.installId))) throw unavailable();
    const revision = settings.status === "verified" ? settings.selections[key] : undefined;
    const fromDisk = typeof revision === "string" ? findSettingsRevision(settingsRevisions, key, revision)
      : settings.status === "verified" && revision !== null ? legacy : undefined;
    const fromMemory = this.list(kind, settings).find(matches);
    if ((typeof revision === "string" && !fromDisk) || !isDeepStrictEqual(fromDisk, fromMemory)) throw unavailable();
    if (prepared && !isDeepStrictEqual(
      findSettingsRevision(settingsRevisions, key, prepared.origin.installId ?? null), prepared,
    )) throw unavailable();
  }

  async stageSettingsRevision(entry: LedgerEntry, validate: () => void): Promise<void> {
    await withInstalledStateMutation(async () => {
      await this.reloadIfPending();
      this.assertNoPendingInstall(entry.kind, entry.name);
      await this.write(this.entries, { validate, publish() {} }, [...this.settingsRevisions, entry]);
    });
  }

  async sweepSettingsRevisions(settings: MarketplaceContentSelection | undefined, verifiedPayloads: ReadonlySet<string>): Promise<void> {
    if (settings?.status !== "verified" || this.settingsRevisions.length === 0) return;
    const revisions = this.settingsRevisions.filter((entry) => {
      const key = ledgerKey(entry.kind, entry.name);
      const selection = settings.selections[key];
      return key === settings.withheld || (selection !== null && !verifiedPayloads.has(key)) || selection === undefined
        || selection === entry.origin.installId;
    });
    if (revisions.length !== this.settingsRevisions.length) await this.write(this.entries, undefined, revisions);
  }

  /** Recover before the boot sweep can remove the predecessor's payload. */
  async recoverPendingInstall(): Promise<void> {
    const pending = this.pendingInstall;
    if (!pending) return;
    await withInstalledStateMutation(async () => {
      const next = new Map(this.entries);
      const candidate = this.pendingCandidate();
      if (!candidate) throw new Error("Pending install is missing its replacement");
      // The former protocol could update settings before recording selection. Without proof of that
      // replacement, withhold the item and retain both payloads for installed-content repair.
      if (pendingMayHaveActivated(candidate[1].kind)) return;
      if (pending.previous === null) next.delete(candidate[0]);
      else next.set(candidate[0], pending.previous);
      await this.write(next, undefined, this.settingsRevisions, null);
    });
  }

  private pendingCandidate(): [string, LedgerEntry] | undefined {
    const id = this.pendingInstall?.installId;
    return id ? [...this.entries].find(([, entry]) => entry.origin.installId === id) : undefined;
  }

  assertNoPendingInstall(kind: ContentKind, name: string): void {
    if (this.pendingCandidate()?.[0] === ledgerKey(kind, name)) {
      throw new AveHomeConfigurationRefusedWriteError(this.path, "change the installed content ledger", "permissions");
    }
  }

  async remove(kind: ContentKind, name: string, selection?: LedgerSelection): Promise<boolean> {
    return withInstalledStateMutation(async () => {
      await this.reloadIfPending();
      this.assertNoPendingInstall(kind, name);
      const key = ledgerKey(kind, name);
      if (!this.entries.has(key)) return false;
      const next = new Map(this.entries);
      next.delete(key);
      await this.write(next, selection);
      return true;
    });
  }

  /** A view opened while the file was pending review re-reads it; still pending, the mutation is refused, never applied to the empty view. */
  private async reloadIfPending(): Promise<void> {
    if (!this.pendingReview) return;
    const reopened = await ContentLedger.open(this.path, this.selections);
    if (reopened.pendingReview) throw new AveHomeConfigurationRefusedWriteError(this.path, "change the installed content ledger", "pending");
    this.entries.clear();
    for (const [key, entry] of reopened.entries) this.entries.set(key, entry);
    this.pendingReview = false;
    this.missing = reopened.missing;
    this.pendingInstall = reopened.pendingInstall;
    this.settingsRevisions = reopened.settingsRevisions;
  }

  /** The file is written first, so a failed write leaves memory and disk agreeing. */
  private async write(next: Map<string, LedgerEntry>, selection?: LedgerSelection, revisions = this.settingsRevisions, pending = this.pendingInstall ?? null): Promise<void> {
    const file: LedgerFile = { version: 1, packages: [...next.values()], pendingInstall: pending ?? undefined,
      settingsRevisions: revisions.length > 0 ? revisions : undefined };

    const body = `${JSON.stringify(file, null, 2)}\n`;
    const apply = () => {
      if (next !== this.entries) {
        this.entries.clear();
        for (const [key, entry] of next) this.entries.set(key, entry);
      }
      this.pendingInstall = pending ?? undefined;
      this.settingsRevisions = revisions;
      this.missing = false;
    };
    if (process.platform !== "win32") {
      await writeAuthorityFileAtomicAtPath(this.path, body);
      apply();
      return;
    }
    try {
      await writeAuthorityFileAtomicAtPath(this.path, body, {
        validate: () => selection?.validate(),
        publish: () => { apply(); selection?.publish(); },
      });
    } catch (error) {
      if (!isCommittedAtomicWriteError(error)) throw error;
      log.warn({ err: error }, "Content selection committed before the durability check failed");
    }
  }
}

export function contentLedgerOrigins(ledgerPath: string, selections?: SettingsSelections, purpose: "active" | "retained" = "active"): OriginReader {
  return async () => {
    const ledger = await openVouchingLedger(ledgerPath, selections);
    if (process.platform === "win32" && purpose === "retained" && ledger.missing && await hasSettingsPayload(dirname(ledgerPath))) {
      throw new Error("Settings content provenance is unavailable");
    }
    return ledger.list(undefined, undefined, purpose)
      .filter((entry) => entry.origin.sourceId !== null && entry.origin.commit !== null)
      .map((entry) => ({ kind: entry.kind, name: entry.name, sourceId: entry.origin.sourceId!, commit: entry.origin.commit! }));
  };
}

async function openVouchingLedger(ledgerPath: string, selections?: SettingsSelections): Promise<ContentLedger> {
  const ledger = await ContentLedger.open(ledgerPath, selections);
  if (ledger.pendingReview) throw new Error("the installed content ledger is waiting for review");
  return ledger;
}
