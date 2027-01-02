/** Ledger entries bind installed bytes and provenance; unreadable ledgers stop the store.
 * Current installs have unique payload directories; legacy installs use version directories. */
import { lstatSync, readdirSync, realpathSync } from "node:fs";
import { lstat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { createHash } from "node:crypto";
import type { MarketplaceSettings } from "../../data/settings-store.js";
import { type AtomicFileIdentity, isCommittedAtomicWriteError, isMissingPathError } from "../../lib/atomic-file.js";
import { isTransientFsLockError } from "../../lib/transient-fs-lock-retry.js";
import { createMarketplaceLogger } from "../log.js";
import { MarketplaceError } from "../errors.js";
import { withInstalledStateMutation } from "../../main/installed-state-mutation.js";
import { AVE_HOME_INPUT_MAX_BYTES, readAveHomeInput, readAveHomeInputSync } from "../../shared/ave-home-trust.js";
import { AveHomeConfigurationRefusedWriteError } from "../../shared/ave-home.js";
import { bindAveHomeFiles, openReadOnlyFile } from "../../shared/ave-home-authority.js";
import { canonicalStringify } from "../../shared/canonical-json.js";
import { CONTENT_INSTALL_ID as INSTALL_ID, isMarketplaceContentKey, isSettingsContentKey } from "../../shared/marketplace-content-key.js";
import { normalizeMarketplaceProviderPreset } from "../../shared/marketplace-package-assets.js";
import { parseStrictJson } from "../catalog/strict-json.js";
import { isPackageName } from "../catalog/types.js";
import { parseSourceState, SOURCES_FILE, type SourceOrigin } from "../sources/registry.js";
import { SERVICE_MOVE_RECORD_FILES } from "../service/client.js";
import { UPDATE_HISTORY_FILE } from "../updates/history.js";
import { SOURCE_ID_RE } from "../sources/official.js";
import type { OriginReader } from "../sources/retained.js";
import { agentPluginStorageName, type AgentPluginReceiptProvenance } from "../../plugins/agent-plugin-manifest.js";
import { isPortablePluginName } from "../../shared/portable-plugin-name.js";
import { isFolderRevision, isSourcePin } from "../sources/source-tree.js";
import { treeDigest } from "../resolve/tree-digest.js";
import { checkContentFiles, CONTENT_KINDS, CONTENT_RULES, type ContentKind } from "./rules.js";
import { parseContent } from "./kinds.js";
import { digestOf, readInstalledFiles } from "./installed-files.js";
import { proveRemoval, removeContent, replaceContentDocumentIf, replaceContentDocumentSyncIf } from "./removal.js";
import { parseConsentFingerprint, assertRetiredThemeConsent, type ConsentFingerprint } from "../updates/consent-record.js";
import { resolvePackageLifecycle, type PackageLifecycle, type RepairTarget } from "./package-lifecycle.js";
import { unreadSettingsPath } from "../../data/settings-read-state.js";
import { isRecord } from "../../shared/is-record.js";
import type { FolderAgentPluginReceipt } from "./installed-agent-plugin-projection.js";

interface ContentOrigin extends AgentPluginReceiptProvenance {
  sourceId: string | null;
  sourceOrigin: SourceOrigin | null;
  /** The snapshot commit the install plan was bound to (kept by snapshot pruning). */
  commit: string | null;
  packagePath: string;
  version: string;
  contentSha256: string;
  /** The paths `contentSha256` covers. Another file in the folder is no part of the package. Only on agent plugins; absent on older entries. */
  files?: string[];
  installedAt: string;
  /** Unique install UUID; absent on legacy entries. */
  installId?: string;
  /** `<kind>/<name>/.installs/<installId>`, relative to the packages root; absent for a legacy install. */
  payloadDir?: string;
  /** Accepted consent fingerprint; absent on legacy entries. */
  consent?: ConsentFingerprint;
  agentPluginReceipt?: FolderAgentPluginReceipt | { provenance: "legacy-v1" | "local-package" };
}

export interface LedgerEntry {
  kind: ContentKind;
  name: string;
  version: string;
  origin: ContentOrigin;
  settingsBinding?: {
    credentialRevision?: string | null;
    predecessor?: string;
    removed?: true;
  };
}

interface PendingInstall {
  installId: string;
  previous: LedgerEntry | null;
}

interface LedgerFile {
  version: 1 | 2 | 3;
  packages: LedgerEntry[];
  pendingInstall?: PendingInstall;
  selectionPublication?: "write-through" | "rename";
  retainedEntries?: LedgerEntry[];
  settingsRepairs?: Record<string, SettingsRepairIntent>;
  settingsRevisions?: LedgerEntry[];
  legacySettings?: Record<string, string>;
  legacySettingsSupersessions?: Record<string, SettingsSelectionStage>;
}

interface SettingsRepairIntent {
  installId: string;
  journalId: string | null;
  before: string;
}

interface SettingsSelectionStage {
  installId: string;
  file: string;
  identity: string;
}

export type MarketplaceContentSelection = (
  | { status: "verified"; selections: Readonly<Record<string, string | null>>; repair?: ReadonlyMap<string, string | null>; settingsPath?: string; declaredKeys?: readonly string[] }
  | { status: "missing"; settingsPath?: string }
  | { status: "unavailable"; retainedPayload?: true; repair?: ReadonlyMap<string, string | null> }
) & { repairProof?: (key: string) => string | undefined };
type SettingsSelections = () => MarketplaceContentSelection;
type LedgerSelection = { validate(): void; publish(): void };

function isFolderAgentPlugin(entry: LedgerEntry): boolean {
  return entry.kind === "agent-plugin" && (entry.origin.agentPluginReceipt?.provenance === "folder-record"
    || (entry.origin.commit !== null && isFolderRevision(entry.origin.commit)));
}

function findSettingsRevision(revisions: readonly LedgerEntry[], key: string, installId: string | null): LedgerEntry | undefined {
  return revisions.find((entry) => entry.origin.installId === installId && ledgerKey(entry.kind, entry.name) === key);
}

const log = createMarketplaceLogger("content-ledger");

const SOURCE_ORIGINS = new Set<SourceOrigin>(["official", "managed", "custom", "direct"]);
const ENTRY_KEYS = new Set(["kind", "name", "version", "origin"]);
const ORIGIN_KEYS = new Set(["sourceId", "sourceOrigin", "commit", "packagePath", "version", "contentSha256", "files", "installedAt", "installId", "payloadDir", "consent", "authoredVersion"]);
const SAFE_LEGACY_VERSION = /^[0-9A-Za-z][0-9A-Za-z.+-]*$/u;

export function contentStorageName(kind: ContentKind, name: string): string {
  return kind === "agent-plugin" ? agentPluginStorageName(name) : name;
}

export function installPayloadDir(kind: ContentKind, name: string, installId: string): string {
  return `${kind}/${contentStorageName(kind, name)}/.installs/${installId}`;
}

function pendingMayHaveActivated(kind: ContentKind): boolean {
  return kind === "provider" || kind === "messaging-connection" || kind === "agent-plugin";
}

function ledgerKey(kind: ContentKind, name: string): string {
  return `${kind}:${name}`;
}

export function requiresAgentPluginReceipt(entry: LedgerEntry): boolean {
  return entry.kind === "agent-plugin" && (entry.origin.sourceId === null
    || (entry.origin.commit !== null && isFolderRevision(entry.origin.commit)));
}

export function isSettingsOwnedContent(kind: string): kind is "provider" | "messaging-connection" {
  return kind === "provider" || kind === "messaging-connection";
}

interface RetiredPayload {
  relative: string;
  digest: string;
}

type RetiredTheme = RetiredPayload & { row: Omit<LedgerEntry, "kind"> & { kind: "theme" } };

function parse(text: string, path: string, settingsRevision = false): Omit<LedgerFile, "packages"> & { entries: LedgerEntry[]; retiredPayloads: RetiredTheme[] } {
  const fail = (why: string): never => {
    throw new Error(`${path}: ${why}`);
  };
  const value = parseStrictJson(text);
  if (!isRecord(value)) return fail("not an object");
  const version = value.version;
  if (version !== 1 && version !== 2 && version !== 3) return fail("unsupported ledger version");
  if (Object.keys(value).some((key) => key !== "version" && key !== "packages"
    && key !== "settingsRevisions" && key !== "legacySettings" && key !== "legacySettingsSupersessions"
    && key !== "pendingInstall"
    && !(version === 3 && (key === "retainedEntries" || key === "settingsRepairs" || key === "selectionPublication")))) fail("unknown field");
  const selectionPublication = value.selectionPublication;
  if (selectionPublication !== undefined && selectionPublication !== "write-through" && selectionPublication !== "rename") {
    return fail("invalid selection publication");
  }
  if (!Array.isArray(value.packages)) fail("packages must be a list");
  const seen = new Set<string>();
  const entries: LedgerEntry[] = [];
  const retiredPayloads: RetiredTheme[] = [];
  (value.packages as unknown[]).forEach((entry, index) => {
    const at = `packages[${index}]`;
    if (!isRecord(entry)) return fail(`${at} is not an object`);
    if (Object.keys(entry).some((key) => !ENTRY_KEYS.has(key) && !(settingsRevision && key === "settingsBinding"))) {
      return fail(`${at} has an unknown field`);
    }
    if (entry.kind !== "theme" && !CONTENT_KINDS.includes(entry.kind as ContentKind)) fail(`${at}.kind is not a content kind`);
    const binding = entry.settingsBinding;
    if (binding !== undefined && (!isRecord(binding) || !isSettingsOwnedContent(entry.kind as string)
      || Object.keys(binding).some((key) => key !== "credentialRevision" && key !== "predecessor" && key !== "removed")
      || (binding.credentialRevision !== undefined && (entry.kind !== "provider" || (binding.credentialRevision !== null
        && (typeof binding.credentialRevision !== "string" || !INSTALL_ID.test(binding.credentialRevision)))))
      || (binding.predecessor !== undefined && (typeof binding.predecessor !== "string" || !INSTALL_ID.test(binding.predecessor)))
      || (binding.removed !== undefined && binding.removed !== true))) return fail(`${at} has an invalid settings binding`);
    const sourceFreeRemoval = settingsRevision && isRecord(binding) && binding.removed === true
      && binding.predecessor === undefined && binding.credentialRevision === undefined
      && typeof entry.name === "string" && isSettingsContentKey(ledgerKey(entry.kind as ContentKind, entry.name));
    if (typeof entry.version !== "string" || entry.version.length === 0) fail(`${at}.version is missing`);
    const origin = entry.origin;
    if (!isRecord(origin)) return fail(`${at}.origin is not an object`);
    if (Object.keys(origin).some((key) => !ORIGIN_KEYS.has(key) && !(version >= 2 && key === "agentPluginReceipt"))) fail(`${at}.origin has an unknown field`);
    if (!(origin.sourceId === null && origin.sourceOrigin === null && origin.commit === null)
      && !(typeof origin.sourceId === "string" && origin.sourceId.length > 0
        && SOURCE_ORIGINS.has(origin.sourceOrigin as SourceOrigin)
        && isSourcePin(origin.commit))
      || typeof origin.packagePath !== "string"
      || origin.version !== entry.version
      || typeof origin.contentSha256 !== "string" || !/^[0-9a-f]{64}$/u.test(origin.contentSha256)
      || origin.files !== undefined && !(Array.isArray(origin.files) && origin.files.every((file) => typeof file === "string"))
      || typeof origin.installedAt !== "string") {
      fail(`${at}.origin is malformed`);
    }
    const localAgentPlugin = entry.kind === "agent-plugin" && (origin.sourceId === null
      || (origin.sourceOrigin === "direct" && typeof origin.commit === "string" && isFolderRevision(origin.commit)));
    if (origin.authoredVersion !== undefined && (!localAgentPlugin
      || (origin.authoredVersion !== null && typeof origin.authoredVersion !== "string"))) {
      fail(`${at}.origin.authoredVersion is invalid receipt provenance`);
    }
    if (!(isPackageName(entry.name) || sourceFreeRemoval || (localAgentPlugin && origin.installId !== undefined && isPortablePluginName(entry.name)))) {
      fail(`${at}.name is not a package name`);
    }
    if (origin.sourceId === null && entry.kind !== "agent-plugin" && !sourceFreeRemoval) fail(`${at}.origin is only local for agent plugins`);
    if ((origin.installId === undefined) !== (origin.payloadDir === undefined)) fail(`${at}.origin names an install directory only in part`);
    if (origin.installId !== undefined
      && (typeof origin.installId !== "string" || !INSTALL_ID.test(origin.installId)
        || origin.payloadDir !== installPayloadDir(entry.kind as ContentKind, entry.name as string, origin.installId))) {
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
      retiredPayloads.push({ relative, digest: origin.contentSha256 as string, row: entry as unknown as RetiredTheme["row"] });
    } else {
      const row = entry as unknown as LedgerEntry;
      if (version === 1 && requiresAgentPluginReceipt(row)) row.origin.agentPluginReceipt = { provenance: "legacy-v1" };
      entries.push(row);
    }
  });
  let settingsRevisions: LedgerEntry[] | undefined;
  if (value.settingsRevisions !== undefined) {
    if (!Array.isArray(value.settingsRevisions)) return fail("settings revisions must be a list");
    const ids = new Set<string>();
    settingsRevisions = value.settingsRevisions.map((revision) => {
      const [entry] = parse(JSON.stringify({ version, packages: [revision] }), path, true).entries;
      if (!entry?.origin.installId || ids.has(entry.origin.installId) || (entry.kind !== "provider" && entry.kind !== "messaging-connection")) {
        return fail("invalid settings revision");
      }
      ids.add(entry.origin.installId);
      return entry;
    });
  }
  let legacySettings: Record<string, string> | undefined;
  if (value.legacySettings !== undefined) {
    if (!isRecord(value.legacySettings) || Object.entries(value.legacySettings).some(([key, digest]) =>
      !isSettingsContentKey(key) || typeof digest !== "string" || !/^[0-9a-f]{64}$/u.test(digest))) return fail("invalid legacy settings evidence");
    legacySettings = value.legacySettings as Record<string, string>;
  }
  let legacySettingsSupersessions: LedgerFile["legacySettingsSupersessions"];
  if (value.legacySettingsSupersessions !== undefined) {
    if (!isRecord(value.legacySettingsSupersessions) || Object.entries(value.legacySettingsSupersessions).some(([key, stage]) =>
      !isSettingsContentKey(key) || !isRecord(stage) || Object.keys(stage).length !== 3
      || typeof stage.installId !== "string" || !INSTALL_ID.test(stage.installId)
      || typeof stage.file !== "string" || !/^\.[a-z0-9.-]+\.tmp$/u.test(stage.file)
      || typeof stage.identity !== "string" || !/^\d+:\d+:\d+$/u.test(stage.identity))) return fail("invalid legacy settings supersession");
    legacySettingsSupersessions = value.legacySettingsSupersessions as LedgerFile["legacySettingsSupersessions"];
  }
  let retainedEntries: LedgerEntry[] | undefined;
  if (value.retainedEntries !== undefined) {
    if (!Array.isArray(value.retainedEntries)) return fail("retained entries must be a list");
    retainedEntries = value.retainedEntries.map((row) => {
      const [entry] = parse(JSON.stringify({ version, packages: [row] }), path).entries;
      return entry ?? fail("invalid retained entry");
    });
  }
  let settingsRepairs: LedgerFile["settingsRepairs"];
  if (value.settingsRepairs !== undefined) {
    if (!isRecord(value.settingsRepairs)) return fail("invalid settings repairs");
    settingsRepairs = {};
    for (const [key, intent] of Object.entries(value.settingsRepairs)) {
      if (!isSettingsContentKey(key) || !isRecord(intent) || Object.keys(intent).length !== 3
        || typeof intent.installId !== "string" || !INSTALL_ID.test(intent.installId)
        || !findSettingsRevision(settingsRevisions ?? [], key, intent.installId)
        || (intent.journalId !== null && (typeof intent.journalId !== "string" || !INSTALL_ID.test(intent.journalId)
          || !isRecord(value.pendingInstall) || intent.journalId !== value.pendingInstall.installId
          || entries.find((entry) => entry.origin.installId === intent.journalId
            && ledgerKey(entry.kind, entry.name) === key) === undefined))
        || typeof intent.before !== "string" || !/^[0-9a-f]{64}$/u.test(intent.before)) return fail("invalid settings repair");
      settingsRepairs[key] = { installId: intent.installId, journalId: intent.journalId, before: intent.before };
    }
  }
  const parsed: ReturnType<typeof parse> = { version, entries, retiredPayloads, retainedEntries, settingsRevisions, legacySettings, legacySettingsSupersessions, settingsRepairs, selectionPublication };
  if (value.pendingInstall === undefined) return parsed;
  const pending = value.pendingInstall;
  if (!isRecord(pending) || Object.keys(pending).length !== 2 || typeof pending.installId !== "string"
    || pending.previous === undefined) return fail("invalid pending install");
  const candidates = entries.filter((entry) => entry.origin.installId === pending.installId);
  const [candidate] = candidates;
  if (!candidate || candidates.length !== 1) return fail("pending install does not identify one replacement");
  let previous: LedgerEntry | null = null;
  if (pending.previous !== null) {
    const predecessor = parse(JSON.stringify({ version, packages: [pending.previous] }), path).entries[0];
    if (!predecessor || predecessor.kind !== candidate.kind || predecessor.name !== candidate.name
      || predecessor.origin.installId === candidate.origin.installId
      || (predecessor.origin.installId === undefined && !SAFE_LEGACY_VERSION.test(predecessor.version))) {
      return fail("invalid pending install predecessor");
    }
    previous = predecessor;
  }
  return { ...parsed, pendingInstall: { installId: pending.installId, previous } };
}

function ledgerFile(version: LedgerFile["version"], file: Omit<LedgerFile, "version">): LedgerFile {
  const hasReceipts = file.packages.some((entry) => entry.origin.agentPluginReceipt !== undefined)
    || file.pendingInstall?.previous?.origin.agentPluginReceipt !== undefined;
  return { version: file.selectionPublication || file.retainedEntries?.length || file.settingsRepairs || version === 3 ? 3 : hasReceipts ? 2 : version, ...file };
}

function durableSelection(version: LedgerFile["version"], publication: LedgerFile["selectionPublication"], pending?: PendingInstall | null): boolean {
  // Earlier formats cannot encode a retained Windows rollback.
  return process.platform !== "win32" || !pending && (publication === "write-through" || version < 3);
}

function repairSelection(revisions: readonly LedgerEntry[], key: string, installId: string | null | undefined, anchor: string): LedgerEntry | undefined {
  if (!installId) return;
  const selected = findSettingsRevision(revisions, key, installId);
  const seen = new Set<string>();
  let current = selected;
  while (current?.origin.installId && !seen.has(current.origin.installId)) {
    if (current.origin.installId === anchor) return selected;
    seen.add(current.origin.installId);
    const predecessor = current.settingsBinding?.predecessor;
    current = predecessor ? findSettingsRevision(revisions, key, predecessor) : undefined;
  }
}

export function settingsRepairProof(path: string, key: string): string | undefined {
  return readSettingsRepairEvidence(path, key)?.digest;
}

const settingsRepairDigest = (evidence: unknown) => createHash("sha256").update(canonicalStringify(evidence)).digest("hex");

/** The first save after the settings file was lost creates one that names nothing of the package. */
const settingsRepairStands = (before: string, now: string | undefined) => now === before
  || before === settingsRepairDigest({ absent: true }) && now === settingsRepairDigest({ selector: [], credential: [], vendor: false, declarations: [] });

function readSettingsRepairEvidence(path: string, key: string): { digest: string; selector?: unknown } | undefined {
  try {
    const input = readAveHomeInputSync(path, { requireRegularFile: true });
    if (input.status === "untrusted") return;
    const digest = settingsRepairDigest;
    if (input.status === "absent") return { digest: digest({ absent: true }) };
    const settings = parseStrictJson(input.bytes.toString("utf8"));
    if (!isRecord(settings)) return;
    const marketplace = settings.marketplace;
    if (marketplace !== undefined && !isRecord(marketplace)) return;
    const content = marketplace ?? {};
    const name = key.slice(key.indexOf(":") + 1);
    const provider = key.startsWith("provider:");
    const declarations = provider ? content.installedProviderPresets : content.installedMessagingConnections;
    const id = provider ? "providerId" : "connectionId";
    const selector = isRecord(content.contentSelections) && Object.hasOwn(content.contentSelections, key) ? [content.contentSelections[key]] : [];
    return { selector: selector[0], digest: digest({
      selector,
      credential: provider && isRecord(content.contentProviderKeyRevisions) && Object.hasOwn(content.contentProviderKeyRevisions, name)
        ? [content.contentProviderKeyRevisions[name]] : [],
      vendor: provider && Array.isArray(content.installedProviderIds) && content.installedProviderIds.includes(name),
      declarations: Array.isArray(declarations) ? declarations.filter((item) => isRecord(item) && item[id] === name) : declarations ?? [],
    }) };
  } catch (error) {
    log.warn({ err: error }, "Settings repair proof unavailable");
  }
}

export type MarketplaceContentRecovery =
  | { kind: "provider" | "messaging-connection"; name: string }
  | { kind: "unavailable"; retainedPayload?: true };

function selectedDeclaration(path: string, entry: LedgerEntry) {
  if (!isSettingsOwnedContent(entry.kind)) throw new Error("Invalid settings package kind");
  if (!entry.origin.payloadDir && !SAFE_LEGACY_VERSION.test(entry.version)) throw new Error("Invalid legacy directory");
  let dir = dirname(path);
  const parts = entry.origin.payloadDir?.split("/") ?? [entry.kind, entry.name, entry.version];
  if (!lstatSync(dir).isDirectory()) throw new Error("Invalid package root");
  for (const part of parts) {
    dir = join(dir, part);
    if (!lstatSync(dir).isDirectory()) throw new Error("Invalid payload directory");
  }
  const name = CONTENT_RULES[entry.kind].describe;
  const children = readdirSync(dir, { withFileTypes: true });
  if (children.length !== 1 || children[0]?.name !== name || !children[0].isFile()) throw new Error("Invalid payload files");
  const file = join(dir, name);
  const input = readAveHomeInputSync(file, { requireRegularFile: true });
  if (input.status !== "trusted") throw new Error("Payload unavailable");
  const files = [{ path: name, data: input.bytes, executable: (lstatSync(file).mode & 0o111) !== 0 }];
  checkContentFiles(entry.kind, files);
  if (treeDigest(files) !== entry.origin.contentSha256) throw new Error("Payload digest mismatch");
  return parseContent(entry.kind, files, {
    name: entry.name, version: entry.version, payload: null, sourceOrigin: entry.origin.sourceOrigin ?? "direct",
  });
}

function fileIdentity({ dev, ino, birthtimeNs }: AtomicFileIdentity): string {
  return `${dev}:${ino}:${birthtimeNs}`;
}

function settingsStageStillPresent(settingsPath: string, stage: SettingsSelectionStage): boolean {
  if (!stage.file.startsWith(`.${basename(settingsPath)}.`)) return false;
  const file = lstatSync(join(dirname(settingsPath), stage.file), { bigint: true, throwIfNoEntry: false });
  return file?.isFile() === true && file.nlink === 1n && fileIdentity(file) === stage.identity;
}

/** Write the receipt before the settings rename. The rename consumes the exact stage and fences legacy fallback
 * at the same instant it selects the revision. A refused write must withdraw its receipt before discarding that stage. */
export async function recordLegacySettingsSupersession(
  ledgerPath: string,
  settingsPath: string,
  selectionChanges: MarketplaceSettings["contentSelections"],
  stageIdentity: AtomicFileIdentity,
  stagePath: string,
  beforeDiscard: (discardEvidence: () => Promise<void>) => void,
): Promise<() => boolean> {
  const read = () => readAveHomeInputSync(ledgerPath, { requireRegularFile: true });
  const input = read();
  if (input.status === "absent") return () => read().status === "absent";
  if (input.status === "untrusted") throw new AveHomeConfigurationRefusedWriteError(ledgerPath, "change content ledger", "pending");
  const original = input.bytes.toString("utf8");
  const { entries, settingsRevisions = [], legacySettings, legacySettingsSupersessions } = parse(original, ledgerPath);
  const next = { ...legacySettingsSupersessions };
  let changed = false;
  for (const [key, installId] of Object.entries(selectionChanges ?? {})) {
    if (!installId || !findSettingsRevision(settingsRevisions, key, installId)) continue;
    const legacy = Object.hasOwn(legacySettings ?? {}, key) || entries.some((entry) => ledgerKey(entry.kind, entry.name) === key);
    if (!legacy) continue;
    const prior = next[key];
    // The staging files for a settings document share its directory. A consumed receipt remains authoritative.
    if (prior && !settingsStageStillPresent(settingsPath, prior)) continue;
    next[key] = { installId, file: basename(stagePath), identity: fileIdentity(stageIdentity) };
    changed = true;
  }
  const matches = (expected: Buffer) => {
    const current = read();
    return current.status === "trusted" && current.bytes.equals(expected);
  };
  if (!changed) return () => matches(input.bytes);
  const body = `${JSON.stringify({ ...JSON.parse(original), legacySettingsSupersessions: next }, null, 2)}\n`;
  const replaceReceipt = async (text: string, current: () => boolean) => {
    try {
      return await replaceContentDocumentIf(ledgerPath, text, current);
    } catch (error) {
      // The ledger can commit while its enclosing settings rename is still pending.
      // Never report a nested durability error as a committed settings write.
      if (!isCommittedAtomicWriteError(error)) throw error;
      throw new Error("Settings receipt durability check failed", { cause: error });
    }
  };
  const receipt = Buffer.from(body);
  const receiptCurrent = () => matches(receipt);
  beforeDiscard(async () => {
    if (matches(input.bytes)) return;
    if (!receiptCurrent() || !await replaceReceipt(original, receiptCurrent)) {
      throw new Error("Settings receipt changed before discard");
    }
  });
  if (!await replaceReceipt(body, () => matches(input.bytes))) {
    throw new Error("Settings receipt changed before publication");
  }
  return receiptCurrent;
}

/** Return the package keys without exact selection evidence, or null when the entire ledger view is unavailable. */
export function hasSettingsRepairIntent(path: string, key: string): boolean {
  const input = readAveHomeInputSync(path, { requireRegularFile: true });
  if (input.status !== "trusted") return false;
  return Object.hasOwn(parse(input.bytes.toString("utf8"), path).settingsRepairs ?? {}, key);
}

export function settingsSelectionsResolve(
  path: string, settingsPath: string, marketplace: MarketplaceSettings, raw: Record<string, unknown>, sealLegacy: boolean,
  withheld: readonly string[] = [], recordKeys: Iterable<string> = [],
): Set<string> | null {
  const selectors = marketplace.contentSelections ?? {};
  const references = marketplace.contentProviderKeyRevisions ?? {};
  const presets = new Map(marketplace.installedProviderPresets.map((preset) => [preset.providerId, preset]));
  const connections = new Map(marketplace.installedMessagingConnections.map((connection) => [connection.connectionId, connection]));
  try {
    const input = readAveHomeInputSync(path, { requireRegularFile: true });
    if (input.status === "untrusted") return null;
    const { entries, pendingInstall, settingsRevisions = [], legacySettings, legacySettingsSupersessions, settingsRepairs } = input.status === "trusted"
      ? parse(input.bytes.toString("utf8"), path) : { entries: [] };
    const invalid = new Set(withheld);
    for (const [key, stage] of Object.entries(legacySettingsSupersessions ?? {})) {
      if (invalid.has(key)) continue;
      const selection = selectors[key];
      if ((selection === undefined || selection === stage.installId)
        && settingsStageStillPresent(settingsPath, stage) === (selection !== undefined)) invalid.add(key);
    }
    const pending = pendingInstall && entries.find((entry) => entry.origin.installId === pendingInstall.installId);
    const pendingKey = pending && ledgerKey(pending.kind, pending.name);
    if (Object.keys(selectors).length > 0) {
      for (const field of ["installedProviderPresets", "installedMessagingConnections"] as const) {
        const declarations = raw[field];
        if (declarations === undefined) continue;
        // Parse provider rows independently so a parseable duplicate can withhold just its own package.
        const providers = field === "installedProviderPresets";
        if (!Array.isArray(declarations) || (!providers && declarations.length !== connections.size)) return null;
        const seen = new Set<string>();
        for (const [index, rawDeclaration] of declarations.entries()) {
          const declaration = providers ? normalizeMarketplaceProviderPreset(rawDeclaration) : marketplace.installedMessagingConnections[index];
          if (!declaration) return null;
          const key = "providerId" in declaration
            ? ledgerKey("provider", declaration.providerId) : ledgerKey("messaging-connection", declaration.connectionId);
          const duplicate = seen.has(key);
          seen.add(key);
          if (!duplicate && isDeepStrictEqual(rawDeclaration, JSON.parse(JSON.stringify(declaration)))) continue;
          if (!isSettingsContentKey(key)) return null;
          invalid.add(key);
        }
      }
    }
    const verifiedReferences = new Set<string>();
    const matches = (entry: LedgerEntry, selected: boolean) => {
      if (entry.settingsBinding?.removed) {
        return entry.kind === "provider"
          ? !presets.has(entry.name) && !marketplace.installedProviderIds.some((id) => id === entry.name)
          : !connections.has(entry.name);
      }
      const content = selectedDeclaration(path, entry);
      if (content.kind === "messaging-connection") return isDeepStrictEqual(content.connection, connections.get(entry.name));
      if (content.kind !== "provider") return false;
      // Built-in vendor settings are independent of a package and cannot stand in for a custom preset.
      if ("vendor" in content) return !presets.has(entry.name);
      const expected = entry.settingsBinding?.credentialRevision;
      if (selected && expected === undefined) return false;
      if ((expected ?? undefined) !== references[entry.name]) return false;
      if (expected) verifiedReferences.add(entry.name);
      return isDeepStrictEqual(content.preset, presets.get(entry.name));
    };
    const verify = (key: string, entry: LedgerEntry | undefined, selected: boolean) => {
      if (invalid.has(key)) return;
      try {
        if (entry && matches(entry, selected)) return;
      } catch (error) {
        log.warn({ key, err: error }, "Unverified settings content");
      }
      invalid.add(key);
    };
    for (const [key, intent] of Object.entries(settingsRepairs ?? {})) {
      if (!repairSelection(settingsRevisions, key, selectors[key], intent.installId)
        && (key !== pendingKey || settingsRepairProof(settingsPath, key) !== intent.before)) invalid.add(key);
    }
    for (const [key, installId] of Object.entries(selectors)) {
      const entry = findSettingsRevision(settingsRevisions, key, installId);
      if (key !== pendingKey || settingsRepairs?.[key]) verify(key, entry, true);
    }
    for (const key of recordKeys) {
      if (key === pendingKey && settingsRepairs?.[key]
        && settingsRepairProof(settingsPath, key) === settingsRepairs[key].before) continue;
      if (key === pendingKey && !settingsRepairs?.[key] || !Object.hasOwn(selectors, key)) invalid.add(key);
    }
    for (const entry of entries) {
      const key = ledgerKey(entry.kind, entry.name);
      if (!isSettingsOwnedContent(entry.kind) || key === pendingKey || Object.hasOwn(selectors, key)) continue;
      verify(key, entry, false);
    }
    for (const name of Object.keys(references)) {
      const key = ledgerKey("provider", name);
      if ((key !== pendingKey || settingsRepairs?.[key]) && !verifiedReferences.has(name)) invalid.add(key);
    }
    // Staged revisions carry no selection authority. An unselected declaration still needs
    // the exact legacy package checked above or its sealed settings-only digest below.
    const known = new Set([...entries.map((entry) => ledgerKey(entry.kind, entry.name)), ...Object.keys(selectors)]);
    const unrecorded = Object.fromEntries([
      ...[...presets.values()].map((preset) => [ledgerKey("provider", preset.providerId), preset] as const),
      ...[...connections.values()].map((connection) => [ledgerKey("messaging-connection", connection.connectionId), connection] as const),
    ].filter(([key]) => !known.has(key) && !invalid.has(key)).map(([key, declaration]) => [
      key, createHash("sha256").update(canonicalStringify(JSON.parse(JSON.stringify(declaration)))).digest("hex"),
    ]));
    if (legacySettings) {
      for (const [key, digest] of Object.entries(unrecorded)) if (legacySettings[key] !== digest) invalid.add(key);
      return invalid;
    }

    const oldFormat = Object.keys(selectors).length === 0 && settingsRevisions.length === 0 && !pendingInstall;
    if (!oldFormat || invalid.size > 0) {
      for (const key of Object.keys(unrecorded)) invalid.add(key);
    } else if (sealLegacy && proveContentAbsence(path, { purpose: "seal", settingsPath }).complete) {
      // Older profiles may have settings-owned declarations without any package payload.
      // Record their original declaration and base credential slot before publishing them.
      const file: LedgerFile = { version: 1, packages: entries, legacySettings: unrecorded };
      // Preserve every original ledger field, including entries migrated by ContentLedger.open.
      const original = input.status === "trusted" ? parseStrictJson(input.bytes.toString("utf8")) as object : file;
      let stagedFile: string | undefined;
      const replaced = replaceContentDocumentSyncIf(path, `${JSON.stringify({ ...original, legacySettings: unrecorded }, null, 2)}\n`, () => {
        const current = readAveHomeInputSync(path, { requireRegularFile: true });
        const same = input.status === "absent" ? current.status === "absent"
          : current.status === "trusted" && input.bytes.equals(current.bytes);
        return same && proveContentAbsence(path, { purpose: "seal", settingsPath, stagedFile }).complete;
      }, undefined, (_identity, file) => { stagedFile = basename(file); });
      if (!replaced) return null;
    } else if (sealLegacy) {
      for (const key of Object.keys(unrecorded)) invalid.add(key);
    }
    return invalid;
  } catch (error) {
    log.warn({ err: error }, "Settings generations unresolved");
    return null;
  }
}

function readRecoveryIdentities(path: string) {
  const input = readAveHomeInputSync(path, { requireRegularFile: true });
  if (input.status === "absent" && !lstatSync(path, { throwIfNoEntry: false })) {
    return { keys: new Set<string>(), bytes: undefined };
  }
  if (input.status === "trusted" && input.bytes.length <= AVE_HOME_INPUT_MAX_BYTES) {
    const record: unknown = parseStrictJson(input.bytes.toString("utf8"));
    if (isRecord(record) && Object.keys(record).length === 2 && record.version === 1
      && Array.isArray(record.keys) && record.keys.every(isSettingsContentKey)) {
      const keys = new Set<string>(record.keys);
      if (keys.size === record.keys.length) return { keys, bytes: input.bytes };
    }
  }
  throw new Error("Invalid recovery identities");
}

type RecoveryChange = { add: Iterable<string> } | { clear: Iterable<string> };

function prepareRecoveryIdentities(ledgerPath: string, change?: RecoveryChange) {
  const path = join(dirname(ledgerPath), HOST_PACKAGE_RECORDS.recoveryIdentities);
  const { bytes, keys } = readRecoveryIdentities(path);
  if (!change) return { keys };
  const previous = [...keys].sort();
  if ("add" in change) {
    for (const key of change.add) if (isSettingsContentKey(key)) keys.add(key);
  } else {
    for (const key of change.clear) keys.delete(key);
  }
  const sorted = [...keys].sort();
  if (isDeepStrictEqual(previous, sorted)) return { keys };
  const body = JSON.stringify({ version: 1, keys: sorted });
  if (Buffer.byteLength(body) > AVE_HOME_INPUT_MAX_BYTES) throw new Error("Recovery identities exceed the size limit");
  const current = () => {
    const input = readAveHomeInputSync(path, { requireRegularFile: true });
    return bytes === undefined ? input.status === "absent" && !lstatSync(path, { throwIfNoEntry: false })
      : input.status === "trusted" && input.bytes.equals(bytes);
  };
  return { keys, write: { path, body, current } };
}

/** Startup reads and synchronous repair proofs must return only durable identities. */
export function updateRecoveryIdentities(ledgerPath: string, change?: RecoveryChange): ReadonlySet<string> | undefined {
  try {
    const { keys, write } = prepareRecoveryIdentities(ledgerPath, change);
    if (!write || replaceContentDocumentSyncIf(write.path, write.body, write.current)) return keys;
    throw new Error("Recovery identities changed during publication");
  } catch (error) {
    log.warn({ err: error }, "Recovery identities unavailable");
  }
}

export async function clearRepairedIdentities(ledgerPath: string, cleared: readonly string[]): Promise<ReadonlySet<string> | undefined> {
  try {
    const { keys, write } = prepareRecoveryIdentities(ledgerPath, { clear: cleared });
    if (!write || await replaceContentDocumentIf(write.path, write.body,
      () => write.current() && cleared.every(key => !hasSettingsRepairIntent(ledgerPath, key)))) return keys;
    throw new Error("Recovery identities changed during publication");
  } catch (error) {
    log.warn({ err: error }, "Recovery identities unavailable");
  }
}

function recoveryDirectories(path: string) {
  try {
    if (lstatSync(path).isDirectory()) return readdirSync(path, { withFileTypes: true }).filter((item) => item.isDirectory());
  } catch (error) {
    if (!isMissingPathError(error)) return undefined;
  }
  return [];
}

function hasSettingsRecoveryPayload(path: string): boolean | undefined {
  const entries = recoveryDirectories(path);
  if (!entries) return;
  if (entries.some((entry) => SAFE_LEGACY_VERSION.test(entry.name))) return true;
  if (!entries.some((entry) => entry.name === ".installs")) return false;
  return recoveryDirectories(join(path, ".installs"))?.some((install) => INSTALL_ID.test(install.name));
}

/** The settings packages a readable ledger names. Its rows cannot tell a refused install or update from an accepted one, so a name never selects. */
export function ledgerSettingsNames(path: string): { listed: string[]; removed: ReadonlySet<string> } {
  const newest = new Map<string, LedgerEntry>();
  try {
    const input = readAveHomeInputSync(path, { requireRegularFile: true });
    if (input.status === "trusted") {
      for (const entry of parse(input.bytes.toString("utf8"), path).settingsRevisions ?? []) newest.set(ledgerKey(entry.kind, entry.name), entry);
    }
  } catch (error) {
    log.warn({ err: error }, "Ledger names unavailable");
  }
  const removed = new Set([...newest].filter(([, entry]) => entry.settingsBinding?.removed).map(([key]) => key));
  return { listed: [...newest.keys()].filter((key) => isSettingsContentKey(key) && !removed.has(key)), removed };
}

export function collectRecoveryIdentities(
  ledgerPath: string,
  previous: ReadonlyMap<string, string | null>,
  inventory: boolean,
  ...marketplaces: readonly MarketplaceSettings[]
): { repair: Map<string, string | null>; record: ReadonlySet<string> | undefined } {
  const root = dirname(ledgerPath);
  const record = updateRecoveryIdentities(ledgerPath);
  const repair = new Map<string, string | null>();
  const add = (key: string, value: string | null = null) => {
    if (isSettingsContentKey(key) && !repair.has(key)) repair.set(key, value);
  };
  for (const [key, value] of previous) add(key, value);
  for (const key of record ?? []) add(key);
  for (const marketplace of marketplaces) {
    for (const key of Object.keys(marketplace.contentSelections ?? {})) add(key);
    for (const id of marketplace.installedProviderIds) add(ledgerKey("provider", id));
    for (const { providerId } of marketplace.installedProviderPresets) add(ledgerKey("provider", providerId));
    for (const { connectionId } of marketplace.installedMessagingConnections) add(ledgerKey("messaging-connection", connectionId));
  }
  const collected = { repair, record };
  if (!inventory) return collected;
  try {
    if (!lstatSync(root).isDirectory()) return collected;
  } catch {
    return collected;
  }
  const { removed } = ledgerSettingsNames(ledgerPath);
  for (const kind of CONTENT_KINDS) {
    if (!isSettingsOwnedContent(kind)) continue;
    const kindDir = join(root, kind);
    for (const { name } of recoveryDirectories(kindDir) ?? []) {
      const key = ledgerKey(kind, name);
      if (!isSettingsContentKey(key) || repair.has(key) || removed.has(key)) continue;
      if (hasSettingsRecoveryPayload(join(kindDir, name))) add(key);
    }
  }
  return collected;
}

const PAYLOAD_KINDS = [...CONTENT_KINDS, "theme"] as const;

/** Their files alone name them; the other kinds also need their settings, their journal or their sign-in. */
const LEFTOVER_KINDS = ["skill", "agent", "font"] as const;
/** Keeps a leftover named once the ledger has entries again: files without it may be those of an ordinary removal. */
const LEFTOVER_MARK = ".unlisted";

type AbsenceProof = { complete: boolean; synthesized: boolean; missing: boolean; entries: readonly LedgerEntry[]; leftovers?: ReadonlySet<string>; unattributed?: boolean };

type AbsenceRequest =
  | { purpose: "seal"; settingsPath: string; stagedFile?: string }
  | { purpose: "release-retained"; retiring: readonly RetiredPayload[]; settings?: MarketplaceContentSelection }
  | { purpose: "absence" | "pause" | "marker" | "inventory" | "prune" | "remove-source" | "sweep" | "migration"; sourceId?: string; retiring?: readonly RetiredPayload[]; settings?: MarketplaceContentSelection; retainedOAuth?: boolean };

/** Files no install can depend on: what an interrupted atomic write leaves (stagedName, writeFileAtomic), and what file managers add. */
const STRAY_FILE = /^(?:\..+\.\d+\.[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.tmp|.+\.[0-9a-f]{32}\.tmp|\.DS_Store|desktop\.ini|Thumbs\.db)$/u;

function directoryEntries(path: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return [];
  if (!stat.isDirectory()) throw new Error("Content evidence path is not a directory");
  return readdirSync(path, { withFileTypes: true }).filter((entry) => !entry.isFile() || !STRAY_FILE.test(entry.name));
}

/**
 * App-owned records in the packages root, beside the ledger. Each is read by its own owner and none holds a package
 * payload, so the absence proof accounts for exactly these files. Every writer and the marketplace readers build
 * their paths from this table (home-trust and sensitive-path lists name some of them separately): a new host record
 * added anywhere else would read as unknown content and withhold the whole marketplace selection.
 */
export const HOST_PACKAGE_RECORDS = Object.freeze({
  defaultInstalls: "default-installs.json",
  legacyMigration: "legacy-migration.json",
  mcpInstalls: "mcp-installs.json",
  recoveryIdentities: "recovery-identities.json",
} as const);
const HOST_PACKAGE_RECORD_NAMES: readonly string[] = Object.values(HOST_PACKAGE_RECORDS);

/** Host records in the marketplaces root, each read by its own owner: none holds a pin, snapshot or package payload. */
const HOST_MARKETPLACE_RECORDS: readonly string[] = [SOURCES_FILE, UPDATE_HISTORY_FILE, ...Object.values(SERVICE_MOVE_RECORD_FILES)];

const REPAIR_TRASH = /^\.trash-.+-[0-9a-f]{12}$/u;

function unaccountedSourceEvidence(root: string, inventoryEstablished: boolean, ledgerEmpty: boolean) {
  const withheld = new Set<string>();
  let unattributed = false;
  let sources: ReturnType<typeof directoryEntries>;
  try {
    sources = directoryEntries(root);
  } catch {
    return { unattributed: true, withheld };
  }
  for (const source of sources) {
    if (HOST_MARKETPLACE_RECORDS.includes(source.name) && source.isFile()) continue;
    // Preview clones are detached from persisted source and package identities.
    if ([".previews", ".work", ".git-env"].includes(source.name) && source.isDirectory()) continue;
    // The person asked for the repair that moved this folder aside.
    if (REPAIR_TRASH.test(source.name) && source.isDirectory()) continue;
    if (!SOURCE_ID_RE.test(source.name) || !source.isDirectory()) {
      unattributed = true;
      continue;
    }
    try {
      if (sourceFolderWithheld(join(root, source.name), inventoryEstablished, ledgerEmpty)) withheld.add(source.name);
    } catch {
      // Only errors inside a known, real source directory belong to that source.
      withheld.add(source.name);
    }
  }
  return { unattributed, withheld };
}

function sourceFolderWithheld(dir: string, inventoryEstablished: boolean, ledgerEmpty: boolean): boolean {
  const files = directoryEntries(dir);
  const snapshots = directoryEntries(join(dir, "snapshots"));
  if (files.some((file) => file.name !== "state.json" && file.name !== "snapshots" && file.name !== "repo.git")) return true;
  const input = readAveHomeInputSync(join(dir, "state.json"), { requireRegularFile: true });
  if (input.status === "untrusted") return true;
  if (input.status === "absent") return snapshots.length > 0 || files.some((file) => file.name === "repo.git");
  const state = parseSourceState(input.bytes.toString("utf8"), process.platform);
  if (snapshots.some((file) => !file.isFile() || !file.name.endsWith(".json") || !isSourcePin(file.name.slice(0, -5)))) return true;
  if (state.pinnedCommit !== null && !snapshots.some((file) => file.name === `${state.pinnedCommit}.json`)) return true;
  // Other installs (plugins and MCP servers) may retain older snapshots.
  if (inventoryEstablished || ledgerEmpty) return false;
  // An unfinished rewrite does not indicate an install. The syncer records a
  // publication before writing its snapshot, alongside the current and previous pins.
  const expected = [state.pinnedCommit, state.previousPin, state.publishing].map((pin) => `${pin}.json`);
  return snapshots.some((file) => !expected.includes(file.name));
}

/** The installed versions below `kind/name`, or undefined when anything else lies there. */
function installedVersions(root: string, relative: string): string[] | undefined {
  const versions = directoryEntries(join(root, relative)).filter(({ name }) => name !== LEFTOVER_MARK).flatMap((item) => {
    if (!item.isDirectory()) return [undefined];
    if (item.name !== ".installs") return [SAFE_LEGACY_VERSION.test(item.name) ? item.name : undefined];
    return directoryEntries(join(root, relative, item.name)).map((install) =>
      install.isDirectory() && INSTALL_ID.test(install.name) ? `.installs/${install.name}` : undefined);
  });
  return versions.every((version) => version !== undefined) ? versions.map((version) => `${relative}/${version}`) : undefined;
}

/** Packages, as `kind/name`, whose files lie beside a readable ledger that does not speak of them. */
function leftoverPackages(root: string, known: readonly string[], established: boolean): Set<string> {
  return new Set(LEFTOVER_KINDS.flatMap((kind) => directoryEntries(join(root, kind))
    .filter(({ name }) => isPackageName(name)).map(({ name }) => `${kind}/${name}`)
    .filter((relative) => !known.some((path) => path.startsWith(`${relative}/`))
      && (!established || lstatSync(join(root, relative, LEFTOVER_MARK), { throwIfNoEntry: false })?.isDirectory()) && !!installedVersions(root, relative)?.length)));
}

/** While no ledger lies at `path`: the keys of package folders that hold installs and nothing else. An empty one is a removal cut short. */
function unlistedPackages(path: string): Set<string> {
  const root = dirname(path);
  return new Set(CONTENT_KINDS.filter((kind) => kind !== "language").flatMap((kind) => {
    try {
      if (lstatSync(path, { throwIfNoEntry: false })) return [];
      return directoryEntries(join(root, kind)).filter((entry) => entry.isDirectory() && isMarketplaceContentKey(ledgerKey(kind, entry.name))
        && installedVersions(root, `${kind}/${entry.name}`)).map(({ name }) => ledgerKey(kind, name));
    } catch (error) {
      log.warn({ err: error, kind }, "Unlisted packages unavailable");
      return [];
    }
  }));
}

/** Account for durable content evidence before claiming an inventory or deleting anything. */
function proveContentAbsence(path: string, request: AbsenceRequest): AbsenceProof {
  let missing = false;
  let synthesized = false;
  try {
    const input = readAveHomeInputSync(path, { requireRegularFile: true });
    if (input.status === "untrusted") return { complete: false, synthesized, missing, entries: [] };
    missing = input.status === "absent";
    const ledger = input.status === "trusted" ? parse(input.bytes.toString("utf8"), path) : undefined;
    const retained = ledger?.retainedEntries ?? [];
    const references = [...ledger?.entries ?? [], ...ledger?.settingsRevisions ?? [],
      ...(ledger?.pendingInstall?.previous ? [ledger.pendingInstall.previous] : [])];
    const entries = [...references, ...retained];
    synthesized = ledger?.legacySettings !== undefined && ledger.selectionPublication === undefined
      && !ledger.entries.length && !ledger.retainedEntries?.length;
    const settings = request.purpose === "seal" ? undefined : request.settings;
    const settingsPath = request.purpose === "seal" ? request.settingsPath
      : settings?.status !== "unavailable" ? settings?.settingsPath : undefined;
    let selectors: Record<string, unknown> = {};
    if (settingsPath) {
      const saved = readAveHomeInputSync(settingsPath, { requireRegularFile: true });
      if (saved.status === "untrusted") return { complete: false, synthesized, missing, entries };
      if (saved.status === "trusted") {
        const document: unknown = parseStrictJson(saved.bytes.toString("utf8"));
        if (!isRecord(document) || (document.marketplace !== undefined && !isRecord(document.marketplace))) {
          return { complete: false, synthesized, missing, entries };
        }
        if (isRecord(document.marketplace) && document.marketplace.contentSelections !== undefined) {
          if (!isRecord(document.marketplace.contentSelections)) return { complete: false, synthesized, missing, entries };
          selectors = document.marketplace.contentSelections;
        }
      }
    } else if (settings?.status === "verified") selectors = settings.selections;
    const unresolvedSelectors = Object.entries(selectors).some(([key, id]) => !isSettingsContentKey(key)
      || id !== null && (typeof id !== "string" || !findSettingsRevision(ledger?.settingsRevisions ?? [], key, id)));
    if (synthesized && !unresolvedSelectors && Object.values(selectors).some((id) => typeof id === "string")) {
      synthesized = false;
    }
    const established = !missing && !synthesized;
    // Stored content cannot make an established ledger absent.
    if (established && request.purpose === "absence") return { complete: false, synthesized, missing, entries };
    const root = dirname(path);
    const namespace = established && lstatSync(root, { throwIfNoEntry: false }) ? realpathSync(root) : root;
    const retiring = request.purpose === "seal" ? [] : request.retiring ?? [];
    const known = [
      ...entries.filter((entry) => !entry.settingsBinding?.removed).map((entry) => entry.origin.payloadDir
        ?? `${entry.kind}/${contentStorageName(entry.kind, entry.name)}/${entry.version}`),
      ...ledger?.retiredPayloads.map(({ relative }) => relative) ?? [],
      ...retiring.map(({ relative }) => relative),
    ];
    const checkingPause = request.purpose === "absence" || request.purpose === "pause";
    const checkingSweep = request.purpose === "sweep" || request.purpose === "marker";
    const naming = checkingPause || request.purpose === "inventory" || checkingSweep;
    const leftovers = naming && !missing && !ledger?.pendingInstall ? leftoverPackages(namespace, known, established) : undefined;
    const containsUnknown = (relative: string): boolean => {
      if (leftovers?.has(relative)) return false;
      if (known.includes(relative)) return !lstatSync(join(namespace, relative)).isDirectory();
      const depth = relative.split("/").length;
      if (depth >= 3 && !relative.endsWith("/.installs")) return true;
      const children = directoryEntries(join(namespace, relative));
      return depth === 2 && children.length === 0 && !retiring.some(({ relative: target }) => target.startsWith(`${relative}/`)) || children.some((child) =>
        !child.isDirectory() || containsUnknown(`${relative}/${child.name}`));
    };
    // A released retired record authorizes only its exact, digest-checked version.
    const checkPayloads = request.purpose !== "migration" && (!established || request.purpose !== "inventory" && request.purpose !== "pause");
    const payload = checkPayloads && directoryEntries(namespace).some((item) => {
      if (PAYLOAD_KINDS.some((kind) => kind === item.name)) return !item.isDirectory() || containsUnknown(item.name);
      if (item.name === "artifacts" && item.isDirectory()) return false;
      // These authorities are owned by their respective readers, outside the content ledger.
      return !(item.name === basename(path) || (item.isFile() && HOST_PACKAGE_RECORD_NAMES.includes(item.name)))
        && !(request.purpose === "seal" && item.isFile() && item.name === request.stagedFile);
    });
    const recovery = readRecoveryIdentities(join(root, HOST_PACKAGE_RECORDS.recoveryIdentities)).keys;
    // A keys-only hold may still admit explicitly reviewed settings repair. It cannot
    // certify absence to an observer that is about to discard independent evidence.
    const accountedKeys = new Set([
      ...entries.map(({ kind, name }) => ledgerKey(kind, name)),
      ...Object.keys(ledger?.legacySettings ?? {}),
    ]);
    const repairKeys = settings?.status === "missing" ? [] : settings?.repair?.keys() ?? [];
    const unresolvedSettings = unresolvedSelectors || [...recovery, ...repairKeys]
      .some((key) => !accountedKeys.has(key))
      || !established && (Object.keys(selectors).length > 0 || settings?.status === "unavailable"
        || settings?.status === "verified" && (settings.declaredKeys ?? []).some((key) => !accountedKeys.has(key)));
    const ledgerEmpty = (missing || synthesized) && !ledger?.pendingInstall && !ledger?.retiredPayloads.length && !unresolvedSelectors;
    const source = unaccountedSourceEvidence(join(dirname(root), "marketplaces"), established, ledgerEmpty);
    const sealing = request.purpose === "seal";
    // A catalogue cannot hold installed content. Ignore local damage for the
    // pause decision, but never use that weaker proof to discard content.
    const sourceBlocked = source.unattributed || !(checkingPause || sealing || request.purpose === "marker" || request.purpose === "remove-source")
      && (request.purpose === "prune" && request.sourceId !== undefined
        ? source.withheld.has(request.sourceId) : source.withheld.size !== 0);
    // Only refreshMissingInventory can tell a lost Agent Plugin's sign-in from that of an ordinary MCP server.
    const retainedOAuth = "retainedOAuth" in request && request.retainedOAuth;
    const complete = !payload && !sourceBlocked && (established || !retainedOAuth)
      && (checkingPause || request.purpose === "inventory" || !unresolvedSettings)
      && (!sealing || recovery.size === 0)
      && (request.purpose !== "prune" && request.purpose !== "remove-source" || !ledger?.retiredPayloads.length)
      && (!checkingSweep && request.purpose !== "release-retained" || !ledger?.pendingInstall)
      && (request.purpose !== "migration" || isDeepStrictEqual(ledger?.retiredPayloads, retiring));
    return { complete, synthesized, missing, leftovers, unattributed: source.unattributed, entries: request.purpose === "release-retained"
      ? [...references, ...retained.filter((entry) => {
        const key = ledgerKey(entry.kind, entry.name);
        return recovery.has(key) || settings?.status !== "missing" && settings?.repair?.has(key)
          || !retiring.some(({ relative, digest }) => relative === payloadPath(entry) && digest === entry.origin.contentSha256);
      })]
      : entries };
  } catch (error) {
    log.warn({ err: error }, "Content absence could not be verified");
    return { complete: false, synthesized, missing, entries: [] };
  }
}

export function absentLedgerInventory(path: string, settings?: MarketplaceContentSelection): boolean | undefined {
  const proof = proveContentAbsence(path, { purpose: "absence", settings });
  return proof.missing || proof.synthesized && !proof.complete ? !proof.complete : undefined;
}

/** Paths identify recovery targets without proving that a generation was selected. */
function retainedPayloadKeys(root: string): string[] {
  const keys: string[] = [];
  try {
    if (!lstatSync(root).isDirectory()) return keys;
  } catch (error) {
    if (!isMissingPathError(error)) log.warn({ err: error }, "Content namespace unavailable");
    return keys;
  }
  for (const kind of PAYLOAD_KINDS) {
    try {
      const path = join(root, kind);
      if (!lstatSync(path).isDirectory()) continue;
      for (const entry of readdirSync(path, { withFileTypes: true })) {
        if (entry.isDirectory() && (isPackageName(entry.name) || kind === "agent-plugin" && isPortablePluginName(entry.name))) {
          if (isSettingsOwnedContent(kind) && hasSettingsRecoveryPayload(join(path, entry.name)) === false) continue;
          const key = `${kind}:${entry.name}`;
          if (kind !== "language" && isMarketplaceContentKey(key)) keys.push(key);
          else log.warn({ kind }, "Payload retained without a supported recovery identity");
        }
      }
    } catch (error) {
      if (!isMissingPathError(error)) log.warn({ err: error }, "Content payload identities unavailable");
    }
  }
  return keys;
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

class RetiredPayloadDigestMismatchError extends Error {}

const RETIREMENT_IO_CODES: ReadonlySet<string> = new Set([
  "EAGAIN", "EDQUOT", "EINTR", "EIO", "EMFILE", "ENFILE", "ENOSPC", "EROFS", "ESTALE", "ETIMEDOUT",
]);

function canDeferRetirement(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return error instanceof RetiredPayloadDigestMismatchError || isTransientFsLockError(error)
    || (typeof code === "string" && RETIREMENT_IO_CODES.has(code));
}

/** Validate all receipt digests before beginning retirement. */
async function verifyRetiredPayloads(root: string, payloads: readonly RetiredPayload[]): Promise<string[]> {
  const existing: string[] = [];
  for (const { relative, digest } of payloads) {
    if (!await retiredPathExists(root, relative)) continue;
    const path = join(root, relative);
    if (digestOf(await readInstalledFiles(path)) !== digest) {
      throw new RetiredPayloadDigestMismatchError(`Retired payload does not match its ledger digest: ${relative}`);
    }
    existing.push(path);
  }
  return existing;
}

function payloadPath(entry: LedgerEntry): string {
  return entry.origin.payloadDir ?? `${entry.kind}/${contentStorageName(entry.kind, entry.name)}/${entry.version}`;
}

function provePayloadUnreachable(ledgerPath: string, retiring: readonly RetiredPayload[], settings?: MarketplaceContentSelection, releaseRetained = false): boolean {
  const proof = proveContentAbsence(ledgerPath, { purpose: releaseRetained ? "release-retained" : "sweep", retiring, settings });
  return proof.complete && !proof.missing && !proof.synthesized
    && !proof.entries.some((entry) => retiring.some(({ relative }) => payloadPath(entry) === relative));
}

async function removeRetiredPayloads(root: string, payloads: readonly RetiredPayload[], check: () => boolean): Promise<string[] | undefined> {
  const proofs = [];
  const existing = await verifyRetiredPayloads(root, payloads);
  for (const payload of payloads) {
    const path = join(root, payload.relative);
    if (!existing.includes(path)) continue;
    const proof = await proveRemoval({ kind: "tree", path }, async () =>
      (await verifyRetiredPayloads(root, [payload])).includes(path) && check());
    if (!proof) return undefined;
    proofs.push(proof);
  }
  for (const proof of proofs) await removeContent(proof);
  const parents = new Set<string>();
  for (const { relative } of payloads) {
    const parent = dirname(relative);
    if (parent.endsWith("/.installs")) parents.add(parent);
    parents.add(relative.split("/").slice(0, 2).join("/"));
  }
  for (const relative of parents) {
    if (!await retiredPathExists(root, relative)) continue;
    const proof = await proveRemoval({ kind: "empty-directory", path: join(root, relative) }, check);
    if (proof) await removeContent(proof);
  }
  return existing;
}

interface SharedLedger {
  opening: Promise<ContentLedger>;
  published?: ContentLedger;
}
const sharedLedgers = new WeakMap<object, Map<string, SharedLedger>>();

export class ContentLedger {
  /** Check only this source. A readable catalogue may still have unexplained siblings. */
  static assertSourceUsable(root: string, sourceId: string): void {
    if (!SOURCE_ID_RE.test(sourceId)) throw new MarketplaceError("SOURCE_ID_INVALID", "Invalid marketplace source id");
    const dir = join(root, sourceId);
    try {
      const parent = lstatSync(root, { throwIfNoEntry: false });
      if (!parent) return;
      if (parent.isDirectory()) {
        const folder = lstatSync(dir, { throwIfNoEntry: false });
        if (!folder || folder.isDirectory() && !sourceFolderWithheld(dir, true, false)) return;
      }
    } catch {
      // Reading evidence at a known source location failed. Do not replace its pin.
    }
    throw new MarketplaceError("SOURCE_LOCAL_DATA_DAMAGED", `Repair the downloaded copy of source ${sourceId} before using it`, {
      detail: { reason: "unexpected-files", sourceId },
    });
  }

  static current(path: string, owner: object): ContentLedger | undefined {
    return sharedLedgers.get(owner)?.get(path)?.published;
  }

  /** Settings startup verifies declarations before the asynchronous runtime is opened. */
  static settingsSnapshot(path: string, settings: MarketplaceContentSelection, owner: object) {
    const ledger = ContentLedger.current(path, owner) ?? ContentLedger.readSnapshot(path, settings);
    const journal = ledger.pendingCandidate()?.[1];
    const state = journal && isSettingsOwnedContent(journal.kind) ? ledger.lifecycle(journal.kind, journal.name, settings) : undefined;
    const settingsJournal: MarketplaceContentRecovery | undefined = ledger.pendingReview || ledger.lostInventory
      ? { kind: "unavailable", ...(ledger.lostInventory && { retainedPayload: true }) }
      : state && state.state !== "settled" && state.state !== "removed" && isSettingsOwnedContent(state.target.kind)
        ? { kind: state.target.kind, name: state.target.name } : undefined;
    return { states: ledger.states(settings), hold: ledger.hasRecoveryHold(settings), settingsJournal, settingsRevisions: ledger.settingsRevisions,
      absentInventory: ledger.missing || ledger.lostInventory ? ledger.lostInventory : undefined };
  }

  private static readSnapshot(path: string, settings?: MarketplaceContentSelection): ContentLedger {
    try {
      const input = readAveHomeInputSync(path, { requireRegularFile: true });
      const { entries, pendingInstall, settingsRevisions, legacySettings, version, retainedEntries, settingsRepairs, selectionPublication } = input.status === "trusted"
        ? parse(input.bytes.toString("utf8"), path) : { entries: [] };
      const ledger = new ContentLedger(path, new Map(entries.map((entry) => [ledgerKey(entry.kind, entry.name), entry])),
        input.status === "untrusted", pendingInstall, undefined, settingsRevisions, input.status === "absent",
        legacySettings, version, retainedEntries, settingsRepairs);
      ledger.#selectionPublication = selectionPublication;
      ledger.applyInventoryProof(proveContentAbsence(path, { purpose: "pause", settings }));
      return ledger;
    } catch (error) {
      log.warn({ err: error }, "Content authority unavailable at settings startup");
      return new ContentLedger(path, new Map(), true);
    }
  }

  static shared(path: string, selections: SettingsSelections, owner: object): Promise<ContentLedger> {
    const ledgers = sharedLedgers.get(owner) ?? new Map<string, SharedLedger>();
    if (!sharedLedgers.has(owner)) sharedLedgers.set(owner, ledgers);
    const existing = ledgers.get(path);
    if (existing) return existing.opening;
    const entry: SharedLedger = { opening: ContentLedger.open(path, selections).then((ledger) => {
      entry.published = ledger;
      return ledger;
    }, (error: unknown) => {
      ledgers.delete(path);
      throw error;
    }) };
    ledgers.set(path, entry);
    return entry.opening;
  }

  #verifiedPendingPredecessor?: LedgerEntry;
  #lostInventory = false;
  #payloadKeys: string[] = [];
  #unlisted = new Set<string>();
  /** Read once: later, files of a package just removed wait there for their last user. */
  #leftovers: Set<string> | undefined;
  #selectionDurable = process.platform !== "win32";
  #selectionPublication?: LedgerFile["selectionPublication"];
  #publishedInSession = false;
  #unsyncedEntries: LedgerEntry[] = [];
  #sweepCandidates: RetiredPayload[] = [];
  #stagedFromAbsence = new Set<string>();

  get selectionDurable(): boolean {
    return this.#selectionDurable;
  }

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
    private legacySettings?: Record<string, string>,
    private version: LedgerFile["version"] = 1,
    private retainedEntries: LedgerEntry[] = [],
    private settingsRepairs: NonNullable<LedgerFile["settingsRepairs"]> = {},
  ) {}

  get lostInventory(): boolean { return this.#lostInventory; }

  private applyInventoryProof(proof: ReturnType<typeof proveContentAbsence>): void {
    this.#lostInventory = proof.unattributed === true || !proof.complete && (proof.missing || proof.synthesized);
    this.#payloadKeys = this.#lostInventory ? retainedPayloadKeys(dirname(this.path)) : [];
    this.#unlisted = this.#lostInventory && this.missing ? unlistedPackages(this.path) : new Set();
    if (proof.complete && proof.leftovers) this.#leftovers ??= new Set(proof.leftovers);
  }

  async refreshMissingInventory(hasRetainedInventory?: () => Promise<boolean>): Promise<void> {
    let proof = proveContentAbsence(this.path, { purpose: "pause", settings: this.selections?.() });
    if ((proof.missing || proof.synthesized) && hasRetainedInventory) {
      const retainedOAuth = await hasRetainedInventory().catch(() => true);
      proof = proveContentAbsence(this.path, { purpose: "pause", retainedOAuth, settings: this.selections?.() });
    }
    this.applyInventoryProof(proof);
  }

  hasCurrentInventory(): boolean {
    const settings = this.selections?.();
    const proof = proveContentAbsence(this.path, { purpose: "inventory", settings });
    if (!proof.complete || proof.synthesized || proof.missing) return false;
    const current = ContentLedger.readSnapshot(this.path, settings);
    return !current.hasRecoveryHold(settings) && isDeepStrictEqual(current.entries, this.entries)
      && isDeepStrictEqual(current.pendingInstall, this.pendingInstall)
      && isDeepStrictEqual(current.settingsRevisions, this.settingsRevisions)
      && isDeepStrictEqual(current.retainedEntries, this.retainedEntries)
      && isDeepStrictEqual(current.settingsRepairs, this.settingsRepairs)
      && current.#selectionPublication === this.#selectionPublication;
  }

  /** The files are gone, but the settings service keeps its pause for this run. */
  get restartEndsPause(): boolean {
    const settings = this.selections?.();
    return unreadSettingsPath() === undefined && this.missing && !this.pendingReview && !this.lostInventory
      && settings?.status === "unavailable" && settings.retainedPayload === true && !settings.repair?.size;
  }

  hasRecoveryHold(settings = this.selections?.()): boolean {
    return this.pendingReview || this.lostInventory || settings?.status === "unavailable";
  }

  static async open(path: string, selections?: SettingsSelections): Promise<ContentLedger> {
    // The ledger's digests vouch for installed packages, like a plugin install receipt: one verified buffer, and a ledger
    // pending review installs nothing.
    const input = await readAveHomeInput(path);
    if (input.status === "untrusted") {
      const ledger = new ContentLedger(path, new Map(), true, undefined, selections);
      ledger.applyInventoryProof(proveContentAbsence(path, { purpose: "pause", settings: selections?.() }));
      return ledger;
    }
    const { entries, retiredPayloads, version, ...metadata }: ReturnType<typeof parse> = input.status === "absent"
      ? { version: 1, entries: [], retiredPayloads: [] } : parse(input.bytes.toString("utf8"), path);
    let storedVersion = version;
    if (retiredPayloads.length > 0) {
      await withInstalledStateMutation(async () => {
        try {
          const root = dirname(path);
          const canonicalRoot = realpathSync(root);
          const sameLedger = () => {
            const current = readAveHomeInputSync(path, { requireRegularFile: true });
            return input.status === "trusted" && current.status === "trusted" && input.bytes.equals(current.bytes);
          };
          // The store root may be an alias. Payload paths below it still reject links.
          const check = () => realpathSync(root) === canonicalRoot && sameLedger()
            && proveContentAbsence(path, { purpose: "migration", retiring: retiredPayloads, settings: selections?.() }).complete;
          if (!check()) return;
          const payloadsRemoved = await removeRetiredPayloads(canonicalRoot, retiredPayloads, check);
          if (!payloadsRemoved || input.status !== "trusted") return;
          const file = ledgerFile(version, { packages: entries, ...metadata });
          const proof = await proveRemoval({
            kind: "replace", path, previous: input.bytes, body: `${JSON.stringify(file, null, 2)}\n`,
          }, check);
          if (!proof) return;
          await removeContent(proof);
          storedVersion = file.version;
          log.info({ entriesRemoved: retiredPayloads.length, payloadsRemoved: payloadsRemoved.length }, "Retired content migrated");
        } catch (error) {
          if (!canDeferRetirement(error)) throw error;
          log.warn({ err: error }, "Retired theme payloads retained");
        }
      });
    }
    const ledger = new ContentLedger(path, new Map(entries.map((entry) => [ledgerKey(entry.kind, entry.name), entry])),
      false, metadata.pendingInstall, selections, metadata.settingsRevisions, input.status === "absent", metadata.legacySettings, storedVersion, metadata.retainedEntries, metadata.settingsRepairs);
    ledger.applyInventoryProof(proveContentAbsence(path, { purpose: "pause", settings: selections?.() }));
    ledger.#selectionPublication = metadata.selectionPublication;
    if (input.status === "trusted") ledger.#selectionDurable = durableSelection(storedVersion, metadata.selectionPublication, metadata.pendingInstall);
    const previous = metadata.pendingInstall?.previous;
    const candidate = ledger.pendingCandidate()?.[1];
    if (candidate && isFolderAgentPlugin(candidate)
      && previous?.origin.agentPluginReceipt?.provenance === "folder-record" && previous.origin.payloadDir) {
      try {
        if (!await retiredPathExists(dirname(path), previous.origin.payloadDir)) throw new Error("Missing predecessor payload");
        const { readVerifiedFolderAgentPlugin } = await import("./installed-agent-plugin-projection.js");
        await readVerifiedFolderAgentPlugin(previous, join(dirname(path), previous.origin.payloadDir));
        ledger.#verifiedPendingPredecessor = previous;
      } catch (error) {
        log.warn({ err: error }, "Folder Agent Plugin predecessor could not be verified");
      }
    }
    return ledger;
  }

  get(kind: ContentKind, name: string): LedgerEntry | undefined {
    const state = this.lifecycle(kind, name, this.selections?.());
    return state.state === "settled" ? state.generation : undefined;
  }

  lifecycle(kind: ContentKind, name: string, settings = this.selections?.()): PackageLifecycle {
    return this.resolve(kind, name, settings);
  }

  private resolve(kind: ContentKind, name: string, settings: MarketplaceContentSelection | undefined, prepared?: LedgerEntry): PackageLifecycle {
    const key = ledgerKey(kind, name);
    const row = this.entries.get(key);
    const owned = isSettingsOwnedContent(kind);
    const journal = row?.origin.installId !== undefined && row.origin.installId === this.pendingInstall?.installId ? this.pendingInstall : undefined;
    const selector = owned && settings?.status === "verified" ? settings.selections[key] : undefined;
    const held = owned && settings?.status !== "missing" ? settings?.repair?.has(key) === true : false;
    const selected = selector === undefined ? row : typeof selector === "string" ? findSettingsRevision(this.settingsRevisions, key, selector) : undefined;
    const intent = this.settingsRepairs[key];
    const retained = [...(row ? [row] : []), ...this.settingsRevisions, ...this.retainedEntries, ...this.#unsyncedEntries, ...(journal?.previous ? [journal.previous] : [])]
      .filter((entry) => ledgerKey(entry.kind, entry.name) === key);
    const target: RepairTarget = {
      kind, name, version: journal?.previous?.version ?? row?.version,
      canRepair: !this.pendingReview && (owned ? settings?.repairProof?.(key) !== undefined : kind === "agent-plugin" && !!journal),
      ...(this.#unlisted.has(key) ? { canRemove: true } : {}),
    };
    const removed = owned && this.settingsRevisions.findLast((entry) => ledgerKey(entry.kind, entry.name) === key)?.settingsBinding?.removed;
    const unavailable = this.pendingReview || this.lostInventory || (owned && !removed && (settings?.status === "unavailable" && !held
      || settings?.status === "missing" && retained.some((entry) => entry.origin.installId === undefined
        || entry.origin.installId !== prepared?.origin.installId && !this.#stagedFromAbsence.has(entry.origin.installId))))
      || (selector !== undefined && !selected && !held);
    return resolvePackageLifecycle({
      target, retained, unavailable, held, selected,
      isRemoved: (entry) => entry.settingsBinding?.removed === true,
      standalone: owned && settings?.status === "verified" && selector === undefined && settings.declaredKeys?.includes(key) === true,
      repair: intent && {
        selected: !held && settings?.status === "verified"
          ? repairSelection(this.settingsRevisions, key, selector, intent.installId) : undefined,
        beforeMatches: settings?.status === "verified" && settingsRepairStands(intent.before, settings.repairProof?.(key)),
      },
      journal: journal && {
        predecessor: pendingMayHaveActivated(kind) ? this.#verifiedPendingPredecessor : journal.previous ?? undefined,
        abortToAbsence: !pendingMayHaveActivated(kind) && journal.previous === null,
      },
    });
  }

  states(settings = this.selections?.()): PackageLifecycle[] {
    const keys = new Set([...this.#payloadKeys, ...this.#unlisted, ...this.entries.keys(), ...[...this.settingsRevisions, ...this.retainedEntries, ...this.#unsyncedEntries].map((entry) => ledgerKey(entry.kind, entry.name))]);
    if (settings?.status === "verified") {
      for (const key of Object.keys(settings.selections)) keys.add(key);
      for (const key of settings.declaredKeys ?? []) keys.add(key);
    }
    if (settings && settings.status !== "missing") for (const key of settings.repair?.keys() ?? []) keys.add(key);
    return [...keys].flatMap((key) => {
      const separator = key.indexOf(":");
      const kind = CONTENT_KINDS.find((value) => value === key.slice(0, separator));
      return kind && isMarketplaceContentKey(key) ? [this.lifecycle(kind, key.slice(separator + 1), settings)] : [];
    });
  }

  /** Packages known from their files alone: never active; a new install or a removal settles them. */
  leftovers(): RepairTarget[] {
    if (this.hasRecoveryHold()) return [];
    return LEFTOVER_KINDS.flatMap((kind) => [...this.#leftovers ?? []]
      .filter((relative) => relative.startsWith(`${kind}/`) && !this.entries.has(relative.replace("/", ":")))
      .map((relative) => ({ kind, name: relative.slice(kind.length + 1), canRepair: true })));
  }

  async removeLeftover(kind: ContentKind, name: string, beforeRemoval?: () => Promise<void>): Promise<void> {
    const relative = `${kind}/${name}`;
    const proof = await proveRemoval({ kind: "tree", path: join(dirname(this.path), relative) }, () => {
      if (this.lostInventory) {
        const sources = unaccountedSourceEvidence(join(dirname(dirname(this.path)), "marketplaces"), false, true);
        return !sources.unattributed && !sources.withheld.size && unlistedPackages(this.path).has(ledgerKey(kind, name));
      }
      const current = proveContentAbsence(this.path, { purpose: "inventory", settings: this.selections?.() });
      return !this.hasRecoveryHold() && current.complete && current.leftovers?.has(relative) === true;
    });
    if (!proof) throw new Error("Leftover files changed before removal");
    // The sign-in goes first, but only once the removal itself is admissible.
    await beforeRemoval?.();
    await removeContent(proof);
    this.#leftovers?.delete(relative);
  }

  /** After a reinstall only files identical to the installed ones go. */
  async collectLeftover(entry: LedgerEntry): Promise<void> {
    const root = dirname(this.path);
    const relative = `${entry.kind}/${entry.name}`;
    if (!this.#leftovers?.has(relative)) return;
    const accounted = () => !this.hasRecoveryHold() && proveContentAbsence(this.path, { purpose: "inventory", settings: this.selections?.() }).complete;
    if (!accounted()) return;
    const check = (version: string) => accounted()
      && !this.list(entry.kind, undefined, "retained").some((row) => payloadPath(row) === version);
    try {
      for (const version of (installedVersions(root, relative) ?? []).filter(check)) {
        await removeRetiredPayloads(root, [{ relative: version, digest: entry.origin.contentSha256 }], () => check(version));
      }
      const mark = await proveRemoval({ kind: "empty-directory", path: join(root, relative, LEFTOVER_MARK) }, accounted);
      if (!mark) return;
      await removeContent(mark);
      this.#leftovers.delete(relative);
    } catch (error) {
      log.warn({ err: error }, "Leftover files retained");
    }
  }

  list(kind?: ContentKind, settings = this.selections?.(), purpose: "active" | "retained" = "active"): LedgerEntry[] {
    const entries = this.states(settings).flatMap((state) =>
      purpose === "retained" ? state.retained : state.state === "settled" && state.generation ? [state.generation] : []);
    return kind ? entries.filter((entry) => entry.kind === kind) : entries;
  }

  get hasPendingInstall(): boolean {
    return this.pendingInstall !== undefined;
  }

  async put(entry: LedgerEntry, selection?: LedgerSelection, repair = false): Promise<void> {
    return withInstalledStateMutation(async () => {
      await this.reloadIfPending();
      const journal = this.admitJournalMutation(entry.kind, entry.name, repair);
      const next = new Map(this.entries);
      next.set(ledgerKey(entry.kind, entry.name), entry);
      await this.write(next, selection, this.settingsRevisions, journal ? null : this.pendingInstall ?? null,
        journal ? [...this.retainedEntries, ...journal] : this.retainedEntries, this.settingsRepairs, !journal);
    });
  }

  /** Resolve the item from the current ledger without performing boot recovery or publishing a new view. */
  assertSettingsSelectionCurrent(kind: ContentKind, name: string, settings: MarketplaceContentSelection, prepared?: LedgerEntry, repairBasis?: string): void {
    const key = ledgerKey(kind, name);
    const unavailable = () => new Error("Marketplace content recovery required");
    if (settings.status === "unavailable") throw unavailable();
    const input = readAveHomeInputSync(this.path);
    if (this.pendingReview || input.status === "untrusted") {
      throw new AveHomeConfigurationRefusedWriteError(this.path, "change content ledger", "pending");
    }
    if (this.missing !== (input.status === "absent")) throw unavailable();
    const disk: ReturnType<typeof parse> = input.status === "trusted"
      ? parse(input.bytes.toString("utf8"), this.path) : { version: 1, entries: [], retiredPayloads: [] };
    const { entries, pendingInstall, settingsRevisions = [] } = disk;
    if (repairBasis) {
      if (settings.status !== "verified" || !settings.settingsPath || repairBasis !== settingsRepairProof(settings.settingsPath, key)
        || !updateRecoveryIdentities(this.path)?.has(key)
        || !isDeepStrictEqual(pendingInstall, this.pendingInstall)
        || (prepared && disk.settingsRepairs?.[key]?.installId !== prepared.origin.installId)
        || (prepared && !isDeepStrictEqual(findSettingsRevision(settingsRevisions, key, prepared.origin.installId ?? null), prepared))) throw unavailable();
      return;
    }
    const authority = new ContentLedger(this.path, new Map(entries.map((entry) => [ledgerKey(entry.kind, entry.name), entry])),
      false, pendingInstall, undefined, settingsRevisions, false, disk.legacySettings, disk.version, disk.retainedEntries, disk.settingsRepairs);
    const selected = authority.resolve(kind, name, settings, prepared);
    const published = this.resolve(kind, name, settings, prepared);
    if (selected.state !== published.state || selected.state !== "settled" && selected.state !== "removed"
      || selected.state === "settled" && (published.state !== "settled" || selected.pendingRollback
        || !isDeepStrictEqual(selected.generation, published.generation)
        || !isDeepStrictEqual(selected.standalone, published.standalone))) throw unavailable();
    if (prepared && !isDeepStrictEqual(
      findSettingsRevision(settingsRevisions, key, prepared.origin.installId ?? null), prepared,
    )) throw unavailable();
  }

  settingsPredecessor(kind: ContentKind, name: string): string | undefined {
    const settings = this.selections?.();
    const key = ledgerKey(kind, name);
    if (settings?.status !== "verified" || settings.repair?.has(key)) return;
    const installId = settings.selections[key];
    if (typeof installId !== "string") return;
    const revision = findSettingsRevision(this.settingsRevisions, key, installId);
    if (revision?.settingsBinding?.removed && this.lifecycle(kind, name, settings).state === "removed") return installId;
  }

  async stageSettingsRevision(entry: LedgerEntry, validate: () => void, repairBasis?: string): Promise<void> {
    await withInstalledStateMutation(async () => {
      await this.reloadIfPending();
      const key = ledgerKey(entry.kind, entry.name);
      const installId = entry.origin.installId;
      if (!installId) throw new Error("Settings revision has no generation");
      const repairs = repairBasis ? { ...this.settingsRepairs, [key]: {
        installId, journalId: this.pendingCandidate()?.[0] === key ? this.pendingInstall?.installId ?? null : null, before: repairBasis,
      } } : this.settingsRepairs;
      const settings = this.selections?.();
      const fromAbsence = !repairBasis && settings?.status === "missing" && this.lifecycle(entry.kind, entry.name, settings).state === "removed";
      await this.write(this.entries, { validate, publish: () => {
        if (fromAbsence) this.#stagedFromAbsence.add(installId);
      } }, [...this.settingsRevisions, entry],
        this.pendingInstall ?? null, this.retainedEntries, repairs);
    });
  }

  /** A refused install or removal leaves no revision of its own, provided the settings on disk never selected it. */
  async discardRefusedRevision(entry: LedgerEntry): Promise<boolean> {
    const key = ledgerKey(entry.kind, entry.name);
    const installId = entry.origin.installId;
    const settings = this.selections?.();
    const settingsPath = settings?.status === "unavailable" ? undefined : settings?.settingsPath;
    if (!settingsPath || !installId || !this.settingsRevisions.includes(entry)) return false;
    const validate = () => {
      const evidence = readSettingsRepairEvidence(settingsPath, key);
      if (!evidence || evidence.selector === installId || this.settingsRevisions.some((row) => row.settingsBinding?.predecessor === installId)) {
        throw new Error("Refused settings revision may be selected");
      }
    };
    await this.write(this.entries, { validate, publish: () => this.#stagedFromAbsence.delete(installId) },
      this.settingsRevisions.filter((revision) => revision !== entry), undefined, undefined, undefined, true);
    return true;
  }

  /** Finalize only a rollback admitted by the current lifecycle. */
  async recoverPendingInstall(): Promise<void> {
    if (!this.pendingInstall) return;
    await withInstalledStateMutation(async () => {
      if (!this.pendingInstall) return;
      const candidate = this.pendingCandidate();
      if (!candidate) throw new Error("Pending replacement missing");
      const [key, entry] = candidate;
      const state = this.lifecycle(entry.kind, entry.name);
      if (state.state !== "replacing" && (state.state !== "settled" || !state.pendingRollback)) return;
      const { payloadDir, contentSha256 } = entry.origin;
      if (!pendingMayHaveActivated(entry.kind) && payloadDir) {
        try {
          await verifyRetiredPayloads(dirname(this.path), [{ relative: payloadDir, digest: contentSha256 }]);
        } catch (error) {
          log.warn({ err: error }, "Pending payload retained");
          return;
        }
      }
      const next = new Map(this.entries);
      if (state.state === "settled" && state.generation) next.set(key, state.generation);
      else next.delete(key);
      await this.write(next, undefined, this.settingsRevisions, null, this.retainForRollback(entry));
      if (this.selectionDurable && !pendingMayHaveActivated(entry.kind) && payloadDir) {
        this.#sweepCandidates.push({ relative: payloadDir, digest: contentSha256 });
      }
    });
  }

  async collectRetiredPayload(entry: LedgerEntry): Promise<void> {
    const retiring = [{ relative: payloadPath(entry), digest: entry.origin.contentSha256 }];
    const check = () => this.selectionDurable && !this.hasRecoveryHold()
      && !this.list(entry.kind, undefined, "retained").some((current) => payloadPath(current) === retiring[0]?.relative)
      && provePayloadUnreachable(this.path, retiring, this.selections?.());
    if (check()) await removeRetiredPayloads(dirname(this.path), retiring, check);
  }

  async discardInstallCandidate(entry: LedgerEntry): Promise<void> {
    const retiring = [{ relative: payloadPath(entry), digest: entry.origin.contentSha256 }];
    const check = () => {
      const proof = proveContentAbsence(this.path, { purpose: "inventory", settings: this.selections?.(), retiring });
      return proof.complete && !this.hasRecoveryHold() && !proof.entries.some((row) => payloadPath(row) === payloadPath(entry));
    };
    const proof = await proveRemoval({ kind: "tree", path: join(dirname(this.path), payloadPath(entry)) }, check);
    if (proof) await removeContent(proof);
  }

  async sweepRetired(): Promise<string[]> {
    if (this.hasRecoveryHold() || this.missing) return [];
    if (!await this.#settleSettingsRepairs()) return [];
    const settings = this.selections?.();
    const settled = (state: PackageLifecycle) => state.state === "settled" ? !state.pendingRollback : state.state === "removed";
    if (!this.states(settings).every(settled)) return [];
    if (!this.selectionDurable && !this.hasPendingInstall && !this.#publishedInSession && this.hasCurrentInventory()) {
      // Reopen can establish durability for an admitted snapshot left by an interrupted session.
      if (!await this.#trySweepWrite("establish selection durability", () =>
        this.write(this.entries, undefined, undefined, undefined, undefined, undefined, true))) return [];
    }
    if (!this.selectionDurable) return [];
    const disk = ContentLedger.readSnapshot(this.path, settings);
    if (disk.missing || disk.hasRecoveryHold(settings)) return [];
    const states = [...this.states(settings), ...disk.states(settings)];
    if (!states.every(settled)) return [];
    const released = this.#selectionPublication === "write-through" ? await this.#releaseRetainedPayloads() : [];
    if (this.#sweepCandidates.length === 0) return released;
    const retained = new Set(states.flatMap(({ retained }) => retained.map((entry) => entry.origin.payloadDir)));
    const unreachable = this.#sweepCandidates.filter(({ relative }) => !retained.has(relative));
    const check = () => provePayloadUnreachable(this.path, unreachable, this.selections?.());
    if (!check()) return released;
    const removed = await removeRetiredPayloads(dirname(this.path), unreachable, check);
    if (!removed) return released;
    this.#sweepCandidates = this.#sweepCandidates.filter((entry) => !unreachable.includes(entry));
    return [...released, ...removed];
  }

  async #trySweepWrite(operation: string, write: () => Promise<void>): Promise<boolean> {
    try {
      await write();
      return true;
    } catch (error) {
      // Defer maintenance only while the ledger still supplies readable authority.
      const input = readAveHomeInputSync(this.path, { requireRegularFile: true });
      if (input.status !== "trusted" || this.pendingReview) throw error;
      parse(input.bytes.toString("utf8"), this.path);
      log.warn({ err: error, operation }, "Content ledger maintenance deferred");
      return false;
    }
  }

  async #settleSettingsRepairs(): Promise<boolean> {
    const settings = this.selections?.();
    if (settings?.status !== "verified" || !settings.settingsPath) return true;
    const settingsPath = settings.settingsPath;
    const proofs = new Map<string, { digest: string; abandoned: boolean }>();
    const repairs = { ...this.settingsRepairs };
    let pending = this.pendingInstall ?? null;
    let retained = this.retainedEntries;
    for (const [key, intent] of Object.entries(this.settingsRepairs)) {
      const evidence = readSettingsRepairEvidence(settingsPath, key);
      if (!evidence) continue;
      const selected = evidence.selector === settings.selections[key] && !settings.repair?.has(key)
        && repairSelection(this.settingsRevisions, key, settings.selections[key], intent.installId);
      // An abandoned attempt can drop its fence only when independent evidence
      // still holds the original package for repair.
      const journal = intent.journalId !== null && pending?.installId === intent.journalId;
      const abandoned = (settings.repair?.has(key) === true ? evidence.selector !== intent.installId : journal && evidence.digest === intent.before)
        && updateRecoveryIdentities(this.path)?.has(key) === true;
      if (!selected && !abandoned) continue;
      if (selected && journal && pending) {
        if (pending.previous) retained = [...retained, pending.previous];
        pending = null;
      }
      proofs.set(key, { digest: evidence.digest, abandoned });
      delete repairs[key];
    }
    if (proofs.size === 0) return true;
    return this.#trySweepWrite("settle settings repairs", () => this.write(this.entries, {
      validate: () => {
        for (const [key, { digest, abandoned }] of proofs) {
          if (settingsRepairProof(settingsPath, key) !== digest || abandoned && !updateRecoveryIdentities(this.path)?.has(key)) {
            throw new Error("Settings repair changed before settlement");
          }
        }
      },
      publish: () => {},
    }, this.settingsRevisions, pending, retained, repairs, true));
  }

  async #releaseRetainedPayloads(): Promise<string[]> {
    const removed: string[] = [];
    if (this.retainedEntries.length === 0 || !this.hasCurrentInventory()) return removed;
    const snapshot = readAveHomeInputSync(this.path, { requireRegularFile: true });
    if (snapshot.status !== "trusted") return removed;
    const root = realpathSync(dirname(this.path));
    const released = new Set<LedgerEntry>();
    for (const entry of this.retainedEntries) {
      if (released.has(entry)) continue;
      const retiring = [{ relative: payloadPath(entry), digest: entry.origin.contentSha256 }];
      const check = () => {
        const current = readAveHomeInputSync(this.path, { requireRegularFile: true });
        return current.status === "trusted" && snapshot.bytes.equals(current.bytes)
          && realpathSync(dirname(this.path)) === root
          && provePayloadUnreachable(this.path, retiring, this.selections?.(), true);
      };
      if (!check()) continue;
      try {
        // Keep the receipt until the payload is gone so an interrupted sweep can retry.
        const paths = await removeRetiredPayloads(root, retiring, check);
        if (!paths || !check()) continue;
        removed.push(...paths);
        for (const row of this.retainedEntries) {
          if (payloadPath(row) === payloadPath(entry)) released.add(row);
        }
      } catch (error) {
        if (!canDeferRetirement(error)) throw error;
        log.warn({ err: error }, "Retained payload could not be released");
      }
    }
    if (released.size > 0) {
      await this.#trySweepWrite("release retained rows", () =>
        this.write(this.entries, undefined, undefined, undefined, this.retainedEntries.filter((entry) => !released.has(entry)), undefined, true));
    }
    return removed;
  }

  private pendingCandidate(): [string, LedgerEntry] | undefined {
    const id = this.pendingInstall?.installId;
    return id ? [...this.entries].find(([, entry]) => entry.origin.installId === id) : undefined;
  }

  assertNoPendingInstall(kind: ContentKind, name: string): void {
    if (this.pendingCandidate()?.[0] === ledgerKey(kind, name)) {
      throw new AveHomeConfigurationRefusedWriteError(this.path, "change content ledger", "permissions");
    }
  }

  private admitJournalMutation(kind: ContentKind, name: string, repair: boolean): LedgerEntry[] | undefined {
    const candidate = this.pendingCandidate();
    if (candidate?.[0] !== ledgerKey(kind, name)) return;
    if (repair && kind === "agent-plugin" && this.lifecycle(kind, name).state === "withheld-ambiguous") {
      return this.pendingInstall?.previous ? [candidate[1], this.pendingInstall.previous] : [candidate[1]];
    }
    this.assertNoPendingInstall(kind, name);
  }

  async remove(kind: ContentKind, name: string, selection?: LedgerSelection, repair = false): Promise<boolean> {
    return withInstalledStateMutation(async () => {
      await this.reloadIfPending();
      const journal = this.admitJournalMutation(kind, name, repair);
      const key = ledgerKey(kind, name);
      if (!this.entries.has(key)) return false;
      const next = new Map(this.entries);
      next.delete(key);
      await this.write(next, selection, this.settingsRevisions, journal ? null : this.pendingInstall ?? null,
        journal ? [...this.retainedEntries, ...journal] : this.retainedEntries, this.settingsRepairs, !journal);
      return true;
    });
  }

  /** A view opened while the file was pending review re-reads it; still pending, the mutation is refused, never applied to the empty view. */
  async reloadIfPending(): Promise<void> {
    if (!this.pendingReview) return;
    const reopened = await ContentLedger.open(this.path, this.selections);
    if (reopened.pendingReview) throw new AveHomeConfigurationRefusedWriteError(this.path, "change content ledger", "pending");
    this.entries.clear();
    for (const [key, entry] of reopened.entries) this.entries.set(key, entry);
    this.pendingReview = false;
    this.missing = reopened.missing;
    this.#lostInventory = reopened.#lostInventory;
    this.#payloadKeys = reopened.#payloadKeys;
    this.#leftovers = reopened.#leftovers;
    this.#selectionDurable = reopened.#selectionDurable;
    this.#selectionPublication = reopened.#selectionPublication;
    this.pendingInstall = reopened.pendingInstall;
    this.#verifiedPendingPredecessor = reopened.#verifiedPendingPredecessor;
    this.version = reopened.version;
    this.settingsRevisions = reopened.settingsRevisions;
    this.legacySettings = reopened.legacySettings;
    this.retainedEntries = reopened.retainedEntries;
    this.settingsRepairs = reopened.settingsRepairs;
  }

  private retainForRollback(entry: LedgerEntry | undefined): LedgerEntry[] {
    // Native Windows does not flush the renamed directory entry. Preserve the old
    // payload and its source until the old ledger can no longer be recovered.
    return entry && process.platform === "win32" ? [...this.retainedEntries, entry] : this.retainedEntries;
  }

  /** The guarded rename replaces the active selection and its projections together. */
  private async write(next: Map<string, LedgerEntry>, selection?: LedgerSelection, revisions = this.settingsRevisions, pending = this.pendingInstall ?? null, retained = this.retainedEntries, repairs = this.settingsRepairs, writeThrough = false): Promise<void> {
    const file = ledgerFile(this.version, { packages: [...next.values()], pendingInstall: pending ?? undefined,
      selectionPublication: writeThrough && process.platform === "win32" ? "write-through" : "rename",
      settingsRevisions: revisions.length > 0 ? revisions : undefined, legacySettings: this.legacySettings,
      retainedEntries: retained.length > 0 ? retained : undefined,
      settingsRepairs: Object.keys(repairs).length > 0 ? repairs : undefined });
    const readCurrent = () => {
      // Settings records commit receipts under the same installed-state mutation lock.
      const input = readAveHomeInputSync(this.path, { requireRegularFile: true });
      if (input.status === "untrusted") throw new AveHomeConfigurationRefusedWriteError(this.path, "change content ledger", "pending");
      return input.status === "trusted" ? parse(input.bytes.toString("utf8"), this.path) : undefined;
    };
    const { mkdir } = bindAveHomeFiles(this.path);
    for (const relative of this.#leftovers ?? []) await mkdir(join(dirname(this.path), relative, LEFTOVER_MARK), { recursive: true });
    const previousInput = readAveHomeInputSync(this.path, { requireRegularFile: true });
    const before = readCurrent();
    if (!isDeepStrictEqual(before?.entries ?? [], [...this.entries.values()])
      || !isDeepStrictEqual(before?.pendingInstall, this.pendingInstall)
      || !isDeepStrictEqual(before?.settingsRevisions ?? [], this.settingsRevisions)
      || !isDeepStrictEqual(before?.retainedEntries ?? [], this.retainedEntries)
      || before?.selectionPublication !== this.#selectionPublication
      || !isDeepStrictEqual(before?.settingsRepairs ?? {}, this.settingsRepairs)) throw new Error("Content ledger differs from the admitted snapshot");
    file.legacySettingsSupersessions = before?.legacySettingsSupersessions;

    const body = `${JSON.stringify({ ...file, packages: [...file.packages, ...before?.retiredPayloads.map(({ row }) => row) ?? []] }, null, 2)}\n`;
    if (Buffer.byteLength(body) > AVE_HOME_INPUT_MAX_BYTES) throw new Error("Content ledger exceeds the authority size limit");
    const pendingPredecessor = this.pendingInstall?.previous;
    const apply = () => {
      if (process.platform !== "win32" || writeThrough) {
        for (const [key, previous] of this.entries) {
          if (!isDeepStrictEqual(previous, next.get(key))) this.#unsyncedEntries.push(previous);
        }
        if (pending === null && pendingPredecessor && !isDeepStrictEqual(next.get(ledgerKey(pendingPredecessor.kind, pendingPredecessor.name)), pendingPredecessor)) {
          this.#unsyncedEntries.push(pendingPredecessor);
        }
      }
      if (next !== this.entries) {
        this.entries.clear();
        for (const [key, entry] of next) this.entries.set(key, entry);
      }
      this.pendingInstall = pending ?? undefined;
      if (!pending) this.#verifiedPendingPredecessor = undefined;
      this.settingsRevisions = revisions;
      this.retainedEntries = retained;
      this.settingsRepairs = repairs;
      this.#selectionPublication = file.selectionPublication;
      this.#publishedInSession = true;
      this.#selectionDurable = false;
      this.missing = false;
      this.version = file.version;
    };
    try {
      const currentMatches = () => isDeepStrictEqual(readCurrent(), before);
      if (previousInput.status === "untrusted") throw new Error("Content ledger unreadable before selection");
      const proof = await proveRemoval({
        kind: "replace", path: this.path, body, previous: previousInput.status === "trusted" ? previousInput.bytes : null,
        options: {
          writeThrough,
          validate: () => {
            if (!currentMatches()) throw new Error("Content ledger changed before selection");
            selection?.validate();
          },
          publish: () => { apply(); selection?.publish(); },
        },
      }, currentMatches);
      if (!proof) throw new Error("Content ledger changed before selection");
      await removeContent(proof);
      this.#selectionDurable = durableSelection(file.version, file.selectionPublication, pending);
      this.#unsyncedEntries = [];
    } catch (error) {
      if (!isCommittedAtomicWriteError(error)) throw error;
      const committed = readAveHomeInputSync(this.path, { requireRegularFile: true });
      if (committed.status !== "trusted" || committed.bytes.toString("utf8") !== body) {
        this.pendingReview = true;
        throw error;
      }
      log.warn({ err: error }, "Content committed. Durability check failed");
    }
  }
}

/** Registry-only callers still require an established content ledger. Production
 * callers also compose the independently owned plugin and MCP origins. */
export function agentPluginDataUnreachable(path: string, storageName: string, settings: MarketplaceContentSelection): boolean {
  const proof = proveContentAbsence(path, { purpose: "inventory", settings });
  return proof.complete && !proof.missing && !proof.synthesized
    && !proof.entries.some(({ kind, name }) => kind === "agent-plugin" && agentPluginStorageName(name) === storageName);
}

/** A bare pause marker can clear when only individual catalogues are withheld. */
export function contentInventoryAccounted(ledgerPath: string): boolean {
  return proveContentAbsence(ledgerPath, { purpose: "marker" }).complete;
}

/** Only a complete inventory with a ledger lets the retained set vouch that an unpinned source snapshot is no install's history. */
export function contentInventoryEstablished(ledgerPath: string): boolean {
  const proof = proveContentAbsence(ledgerPath, { purpose: "inventory" });
  return proof.complete && !proof.missing && !(proof.synthesized && proof.leftovers?.size);
}

export function sourceHasNoRetainedContent(ledgerPath: string, sourceId: string): boolean {
  const proof = proveContentAbsence(ledgerPath, { purpose: "remove-source" });
  return proof.complete && !proof.missing && !proof.synthesized
    && !proof.entries.some(({ origin }) => origin.sourceId === sourceId);
}

export function contentLedgerOrigins(
  ledgerPath: string, selections?: SettingsSelections, purpose: "active" | "retained" = "active", owner?: object,
  hasRetainedInventory?: () => Promise<boolean>,
): OriginReader {
  return async (sourceId, maintenance) => {
    const ledger = owner && selections
      ? await ContentLedger.shared(ledgerPath, selections, owner) : await ContentLedger.open(ledgerPath, selections);
    if (ledger.pendingReview || readAveHomeInputSync(ledgerPath).status === "untrusted") {
      throw new Error("Installed content provenance unavailable");
    }
    if (purpose === "retained" && process.platform !== "win32" && !ledger.missing) {
      const directory = await openReadOnlyFile(dirname(ledgerPath));
      try { await directory.sync(); }
      finally { await directory.close(); }
    }
    await ledger.refreshMissingInventory(hasRetainedInventory);
    const entries = ledger.list(undefined, undefined, purpose);
    if (purpose === "retained") {
      // A kept folder cannot certify its own removal. Only the installed lists
      // can do that. Repair can rebuild a missing pin without deleting history.
      const proof = proveContentAbsence(ledgerPath, { purpose: maintenance ? "remove-source" : "prune", settings: selections?.(), sourceId });
      if (ledger.lostInventory || !proof.complete || ledger.missing !== proof.missing
        || maintenance === "remove-source" && (proof.missing || proof.synthesized)) {
        throw new Error("Content provenance unavailable");
      }
      for (const entry of proof.entries) if (!entries.some((current) => isDeepStrictEqual(current, entry))) entries.push(entry);
    }
    return entries.filter((entry) => entry.origin.sourceId !== null && entry.origin.commit !== null)
      .map((entry) => ({ kind: entry.kind, name: entry.name, sourceId: entry.origin.sourceId!, commit: entry.origin.commit! }));
  };
}
