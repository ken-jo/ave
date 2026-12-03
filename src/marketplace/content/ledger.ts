/** Ledger entries bind installed bytes and provenance; unreadable ledgers stop the store.
 * Current installs have unique payload directories; legacy installs use version directories. */
import { lstatSync, readdirSync } from "node:fs";
import { lstat, realpath } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { createHash } from "node:crypto";
import type { MarketplaceSettings } from "../../data/settings-store.js";
import { type AtomicFileIdentity, isCommittedAtomicWriteError, isMissingPathError } from "../../lib/atomic-file.js";
import { createMarketplaceLogger } from "../log.js";
import { withInstalledStateMutation } from "../../main/installed-state-mutation.js";
import { AVE_HOME_INPUT_MAX_BYTES, readAveHomeInput, readAveHomeInputSync } from "../../shared/ave-home-trust.js";
import { AveHomeConfigurationRefusedWriteError } from "../../shared/ave-home.js";
import { writeAuthorityFileAtomicAtPath } from "../../main/storage/feature-namespace.js";
import { bindAveHomeFiles, replaceAveHomeAuthorityFileIf, writeAveHomeAuthorityFile } from "../../shared/ave-home-authority.js";
import { canonicalStringify } from "../../shared/canonical-json.js";
import { CONTENT_INSTALL_ID as INSTALL_ID, isSettingsContentKey } from "../../shared/marketplace-content-key.js";
import { normalizeMarketplaceProviderPreset } from "../../shared/marketplace-package-assets.js";
import { parseStrictJson } from "../catalog/strict-json.js";
import { isPackageName } from "../catalog/types.js";
import type { SourceOrigin } from "../sources/registry.js";
import type { OriginReader } from "../sources/retained.js";
import { agentPluginStorageName, type AgentPluginReceiptProvenance } from "../../plugins/agent-plugin-manifest.js";
import { isPortablePluginName } from "../../shared/portable-plugin-name.js";
import { isFolderRevision, isSourcePin } from "../sources/source-tree.js";
import { treeDigest } from "../resolve/tree-digest.js";
import { checkContentFiles, CONTENT_KINDS, CONTENT_RULES, type ContentKind } from "./rules.js";
import { parseContent } from "./kinds.js";
import { digestOf, readInstalledFiles } from "./installed-files.js";
import { parseConsentFingerprint, assertRetiredThemeConsent, type ConsentFingerprint } from "../updates/consent-record.js";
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
  version: 1 | 2;
  packages: LedgerEntry[];
  pendingInstall?: PendingInstall;
  settingsRevisions?: LedgerEntry[];
  legacySettings?: Record<string, string>;
  legacySettingsSupersessions?: Record<string, SettingsSelectionStage>;
}

interface SettingsSelectionStage {
  installId: string;
  file: string;
  identity: string;
}

export type MarketplaceContentSelection =
  | { status: "verified"; selections: Readonly<Record<string, string | null>>; withheld?: string; repair?: ReadonlyMap<string, string | null> }
  | { status: "missing" }
  | { status: "unavailable"; retainedPayload?: true; repair?: ReadonlyMap<string, string | null> };
type SettingsSelections = () => MarketplaceContentSelection;
type LedgerSelection = { validate(): void; publish(): void; repairPendingInstall?: boolean };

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
const ORIGIN_KEYS = new Set(["sourceId", "sourceOrigin", "commit", "packagePath", "version", "contentSha256", "installedAt", "installId", "payloadDir", "consent", "authoredVersion"]);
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

function parse(text: string, path: string, settingsRevision = false): Omit<LedgerFile, "packages"> & { entries: LedgerEntry[]; retiredPayloads: RetiredPayload[] } {
  const fail = (why: string): never => {
    throw new Error(`${path}: ${why}`);
  };
  const value = parseStrictJson(text);
  if (!isRecord(value)) return fail("not an object");
  if (Object.keys(value).some((key) => key !== "version" && key !== "packages"
    && !(process.platform === "win32" && (key === "pendingInstall" || key === "settingsRevisions" || key === "legacySettings"
      || key === "legacySettingsSupersessions")))) fail("unknown field");
  const version = value.version;
  if (version !== 1 && version !== 2) return fail("version must be 1 or 2");
  if (!Array.isArray(value.packages)) fail("packages must be a list");
  const seen = new Set<string>();
  const entries: LedgerEntry[] = [];
  const retiredPayloads: RetiredPayload[] = [];
  (value.packages as unknown[]).forEach((entry, index) => {
    const at = `packages[${index}]`;
    if (!isRecord(entry)) return fail(`${at} is not an object`);
    if (Object.keys(entry).some((key) => !ENTRY_KEYS.has(key) && !(process.platform === "win32" && key === "settingsBinding"))) {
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
    const sourceFreeRemoval = process.platform === "win32" && settingsRevision && isRecord(binding) && binding.removed === true
      && binding.predecessor === undefined && binding.credentialRevision === undefined
      && typeof entry.name === "string" && isSettingsContentKey(ledgerKey(entry.kind as ContentKind, entry.name));
    if (typeof entry.version !== "string" || entry.version.length === 0) fail(`${at}.version is missing`);
    const origin = entry.origin;
    if (!isRecord(origin)) return fail(`${at}.origin is not an object`);
    if (Object.keys(origin).some((key) => !ORIGIN_KEYS.has(key) && !(version === 2 && key === "agentPluginReceipt"))) fail(`${at}.origin has an unknown field`);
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
      retiredPayloads.push({ relative, digest: origin.contentSha256 as string });
    } else {
      const row = entry as unknown as LedgerEntry;
      if (version === 1 && requiresAgentPluginReceipt(row)) row.origin.agentPluginReceipt = { provenance: "legacy-v1" };
      entries.push(row);
    }
  });
  let settingsRevisions: LedgerEntry[] | undefined;
  if (process.platform === "win32" && value.settingsRevisions !== undefined) {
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
  const parsed: ReturnType<typeof parse> = { version, entries, retiredPayloads, settingsRevisions, legacySettings, legacySettingsSupersessions };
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
  return { version: hasReceipts ? 2 : version, ...file };
}

export type MarketplaceContentRecovery =
  | { kind: "provider" | "messaging-connection"; name: string }
  | { kind: "unavailable"; retainedPayload?: true };

/** Read the former settings activation intent before providers and messaging are initialized. */
export function readPendingSettingsContent(path: string): MarketplaceContentRecovery | undefined {
  if (process.platform !== "win32") return;
  try {
    const input = readAveHomeInputSync(path, { requireRegularFile: true });
    if (input.status === "absent") return hasContentPayloadSync(dirname(path)) ? { kind: "unavailable", retainedPayload: true } : undefined;
    if (input.status === "untrusted") return { kind: "unavailable" };
    const { entries, pendingInstall } = parse(input.bytes.toString("utf8"), path);
    if (!pendingInstall) return;
    const candidate = entries.find((entry) => entry.origin.installId === pendingInstall.installId);
    if (candidate?.kind === "provider" || candidate?.kind === "messaging-connection") {
      return { kind: candidate.kind, name: candidate.name };
    }
  } catch (error) {
    log.warn({ err: error }, "Content recovery unreadable");
    return { kind: "unavailable" };
  }
}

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
export function recordLegacySettingsSupersession(
  ledgerPath: string,
  settingsPath: string,
  selectionChanges: MarketplaceSettings["contentSelections"],
  stageIdentity: AtomicFileIdentity,
  stagePath: string,
  beforeDiscard: (discardEvidence: () => void) => void,
): void {
  const input = readAveHomeInputSync(ledgerPath, { requireRegularFile: true });
  if (input.status === "absent") return;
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
  if (!changed) return;
  const body = `${JSON.stringify({ ...JSON.parse(original), legacySettingsSupersessions: next }, null, 2)}\n`;
  beforeDiscard(() => {
    const current = readAveHomeInputSync(ledgerPath, { requireRegularFile: true });
    if (current.status === "trusted") {
      const text = current.bytes.toString("utf8");
      if (text === original) return;
      if (text === body) {
        writeAveHomeAuthorityFile(ledgerPath, original);
        return;
      }
    }
    throw new Error("Settings receipt changed before discard");
  });
  writeAveHomeAuthorityFile(ledgerPath, body);
}

/** Return the package keys without exact selection evidence, or null when the entire ledger view is unavailable. */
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
    const { entries, pendingInstall, settingsRevisions = [], legacySettings, legacySettingsSupersessions } = input.status === "trusted"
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
    for (const [key, installId] of Object.entries(selectors)) {
      const entry = findSettingsRevision(settingsRevisions, key, installId);
      if (key !== pendingKey) verify(key, entry, true);
    }
    for (const key of recordKeys) {
      if (key === pendingKey || !Object.hasOwn(selectors, key)) invalid.add(key);
    }
    for (const entry of entries) {
      const key = ledgerKey(entry.kind, entry.name);
      if (!isSettingsOwnedContent(entry.kind) || key === pendingKey || Object.hasOwn(selectors, key)) continue;
      verify(key, entry, false);
    }
    for (const name of Object.keys(references)) {
      const key = ledgerKey("provider", name);
      if (key !== pendingKey && !verifiedReferences.has(name)) invalid.add(key);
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
    if (input.status === "absent" && hasContentPayloadSync(dirname(path))) return null;
    const oldFormat = Object.keys(selectors).length === 0 && settingsRevisions.length === 0 && !pendingInstall;
    if (!oldFormat || invalid.size > 0) {
      for (const key of Object.keys(unrecorded)) invalid.add(key);
    } else if (sealLegacy) {
      // Older profiles may have settings-owned declarations without any package payload.
      // Record their original declaration and base credential slot before publishing them.
      const file: LedgerFile = { version: 1, packages: entries, legacySettings: unrecorded };
      // Preserve every original ledger field, including entries migrated by ContentLedger.open.
      const original = input.status === "trusted" ? parseStrictJson(input.bytes.toString("utf8")) as object : file;
      writeAveHomeAuthorityFile(path, `${JSON.stringify({ ...original, legacySettings: unrecorded }, null, 2)}\n`);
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

/** Read or update the protected management identities. A failed read or update returns undefined. */
export function updateRecoveryIdentities(
  ledgerPath: string, change?: { add: Iterable<string> } | { clear: Iterable<string> },
): ReadonlySet<string> | undefined {
  const path = join(dirname(ledgerPath), "recovery-identities.json");
  try {
    const { bytes, keys } = readRecoveryIdentities(path);
    if (!change) return keys;
    const previous = [...keys].sort();
    if ("add" in change) {
      for (const key of change.add) if (isSettingsContentKey(key)) keys.add(key);
    } else {
      for (const key of change.clear) keys.delete(key);
    }
    const sorted = [...keys].sort();
    if (isDeepStrictEqual(previous, sorted)) return keys;
    const body = JSON.stringify({ version: 1, keys: sorted });
    if (Buffer.byteLength(body) > AVE_HOME_INPUT_MAX_BYTES) throw new Error("Recovery identities exceed the size limit");
    const replaced = replaceAveHomeAuthorityFileIf(path, body, () => {
      const current = readAveHomeInputSync(path, { requireRegularFile: true });
      return bytes === undefined ? current.status === "absent" && !lstatSync(path, { throwIfNoEntry: false })
        : current.status === "trusted" && current.bytes.equals(bytes);
    });
    if (replaced) return keys;
    throw new Error("Recovery identities changed during publication");
  } catch (error) {
    log.warn({ err: error }, "Recovery identities unavailable");
  }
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
  const directories = (path: string) => {
    try {
      if (lstatSync(path).isDirectory()) return readdirSync(path, { withFileTypes: true }).filter((item) => item.isDirectory());
    } catch { /* An unreadable subtree cannot supply an identity. */ }
    return [];
  };
  const collected = { repair, record };
  if (!inventory) return collected;
  try {
    if (!lstatSync(root).isDirectory()) return collected;
  } catch {
    return collected;
  }
  for (const kind of CONTENT_KINDS) {
    if (!isSettingsOwnedContent(kind)) continue;
    const kindDir = join(root, kind);
    for (const { name } of directories(kindDir)) {
      const key = ledgerKey(kind, name);
      if (!isSettingsContentKey(key) || repair.has(key)) continue;
      const dir = join(kindDir, name);
      if (directories(dir).some((entry) => SAFE_LEGACY_VERSION.test(entry.name)
        || entry.name === ".installs" && directories(join(dir, entry.name)).some((install) => INSTALL_ID.test(install.name)))) add(key);
    }
  }
  return collected;
}

export function hasContentPayloadSync(root: string, kinds: readonly ContentKind[] = CONTENT_KINDS.filter(isSettingsOwnedContent)): boolean {
  for (const kind of kinds) {
    try {
      const path = join(root, kind);
      if (!lstatSync(path).isDirectory() || readdirSync(path).length > 0) return true;
    } catch (error) {
      if (!isMissingPathError(error)) throw error;
    }
  }
  return false;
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

/** Validate every target before deleting payloads; prune only empty package-owned parent directories. */
async function removeRetiredPayloads(root: string, payloads: readonly RetiredPayload[]): Promise<string[]> {
  const files = bindAveHomeFiles(root);
  const existing: string[] = [];
  const parents = new Set<string>();
  for (const { relative, digest } of payloads) {
    if (await retiredPathExists(root, relative)) {
      const path = join(root, relative);
      if (process.platform === "win32") {
        const installed = await readInstalledFiles(path);
        if (digestOf(installed) !== digest) {
          throw new RetiredPayloadDigestMismatchError(`Retired payload does not match its ledger digest: ${relative}`);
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
  return existing;
}

export class ContentLedger {
  #verifiedPendingPredecessor?: LedgerEntry;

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
  ) {}

  static async open(path: string, selections?: SettingsSelections): Promise<ContentLedger> {
    // The ledger's digests vouch for installed packages, like a plugin install receipt: one verified buffer, and a ledger
    // pending review installs nothing.
    const input = await readAveHomeInput(path);
    if (input.status === "untrusted") return new ContentLedger(path, new Map(), true, undefined, selections);
    const { entries, retiredPayloads, version, ...metadata }: ReturnType<typeof parse> = input.status === "absent"
      ? { version: 1, entries: [], retiredPayloads: [] } : parse(input.bytes.toString("utf8"), path);
    let storedVersion = version;
    if (retiredPayloads.length > 0) {
      await withInstalledStateMutation(async () => {
        const payloadsRemoved = await removeRetiredPayloads(await realpath(dirname(path)), retiredPayloads);
        const file = ledgerFile(version, { packages: entries, ...metadata });
        await writeAuthorityFileAtomicAtPath(path, `${JSON.stringify(file, null, 2)}\n`);
        storedVersion = file.version;
        log.info({ entriesRemoved: retiredPayloads.length, payloadsRemoved: payloadsRemoved.length }, "Retired content migrated");
      });
    }
    const ledger = new ContentLedger(path, new Map(entries.map((entry) => [ledgerKey(entry.kind, entry.name), entry])),
      false, metadata.pendingInstall, selections, metadata.settingsRevisions, input.status === "absent", metadata.legacySettings, storedVersion);
    const previous = metadata.pendingInstall?.previous;
    const candidate = ledger.pendingCandidate()?.[1];
    if (process.platform === "win32" && candidate && isFolderAgentPlugin(candidate)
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
    return process.platform === "win32" ? this.list(kind).find((entry) => entry.name === name) : this.entries.get(ledgerKey(kind, name));
  }

  list(kind?: ContentKind, settings = this.selections?.(), purpose: "active" | "retained" | "management" | "repair" = "active"): LedgerEntry[] {
    const journal = this.#pendingInstallView();
    const repair = journal?.withheld;
    const repairs = new Map<string, LedgerEntry>();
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
        if (revision && !revision.settingsBinding?.removed) selected.set(key, revision);
      }
      if (settings && settings.status !== "missing") {
        const withheld = settings.status === "verified" ? settings.withheld : undefined;
        if (withheld) selected.delete(withheld);
        for (const [key, installId] of settings.repair ?? []) {
          selected.delete(key);
          if ((purpose !== "management" && purpose !== "repair") || key === withheld || !isSettingsContentKey(key)) continue;
          // Repair rows supply package controls only. Only the original selector can attribute a source.
          const evidence = settings.status === "verified" ? findSettingsRevision(this.settingsRevisions, key, installId) : undefined;
          const kind = key.startsWith("provider:") ? "provider" : "messaging-connection";
          repairs.set(key, evidence ?? {
            kind, name: key.slice(kind.length + 1), version: "unknown",
            origin: { sourceId: null, sourceOrigin: null, commit: null, packagePath: "", version: "unknown", contentSha256: "0".repeat(64), installedAt: "" },
          });
        }
      }
      if (journal) {
        selected.delete(journal.key);
        repairs.delete(journal.key);
        if (journal.predecessor) selected.set(journal.key, journal.predecessor);
        else if (repair) repairs.set(journal.key, repair);
      }
    }
    const all = purpose === "repair" ? [...repairs.values()]
      : purpose === "management" ? [...selected.values(), ...repairs.values()] : [...selected.values()];
    return kind ? all.filter((entry) => entry.kind === kind) : all;
  }

  get hasPendingInstall(): boolean {
    return this.pendingInstall !== undefined;
  }

  hasHeldJournal(kind: ContentKind, name: string): boolean {
    const journal = this.#pendingInstallView();
    return journal?.key === ledgerKey(kind, name) && journal.withheld !== undefined;
  }

  async put(entry: LedgerEntry, selection?: LedgerSelection): Promise<void> {
    return withInstalledStateMutation(async () => {
      await this.reloadIfPending();
      const repair = selection?.repairPendingInstall === true;
      this.assertNoPendingInstall(entry.kind, entry.name, repair);
      const next = new Map(this.entries);
      next.set(ledgerKey(entry.kind, entry.name), entry);
      const pending = repair && this.pendingCandidate()?.[0] === ledgerKey(entry.kind, entry.name) ? null : this.pendingInstall;
      await this.write(next, selection, this.settingsRevisions, pending);
    });
  }

  /** Resolve the item from the current ledger without performing boot recovery or publishing a new view. */
  assertSettingsSelectionCurrent(kind: ContentKind, name: string, settings: MarketplaceContentSelection, prepared?: LedgerEntry): void {
    const key = ledgerKey(kind, name);
    const unavailable = () => new Error("Marketplace content recovery required");
    if (settings.status === "unavailable" || (settings.status === "verified" && settings.withheld === key)) throw unavailable();
    this.assertNoPendingInstall(kind, name);
    const input = readAveHomeInputSync(this.path);
    if (this.pendingReview || input.status === "untrusted") {
      throw new AveHomeConfigurationRefusedWriteError(this.path, "change content ledger", "pending");
    }
    if (this.missing !== (input.status === "absent")) throw unavailable();
    const disk: ReturnType<typeof parse> = input.status === "trusted"
      ? parse(input.bytes.toString("utf8"), this.path) : { version: 1, entries: [], retiredPayloads: [] };
    const { entries, pendingInstall, settingsRevisions = [] } = disk;
    const matches = (entry: LedgerEntry) => entry.kind === kind && entry.name === name;
    const legacy = entries.find(matches);
    if (pendingInstall && legacy?.origin.installId === pendingInstall.installId) throw unavailable();
    if (settings.status === "missing" && (legacy || settingsRevisions.some((entry) =>
      matches(entry) && entry.origin.installId !== prepared?.origin.installId))) throw unavailable();
    const revision = settings.status === "verified" ? settings.selections[key] : undefined;
    const selected = typeof revision === "string" ? findSettingsRevision(settingsRevisions, key, revision) : undefined;
    const fromDisk = typeof revision === "string" ? (selected?.settingsBinding?.removed ? undefined : selected)
      : settings.status === "verified" && revision !== null ? legacy : undefined;
    // Repair starts from the protected ledger check above and the store's inventory check for clean absence.
    if (!(settings.status === "verified" && settings.repair?.has(key))
      && (revision === null || (typeof revision === "string" && !selected)
        || !isDeepStrictEqual(fromDisk, this.list(kind, settings).find(matches)))) throw unavailable();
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

  async sweepSettingsRevisions(
    settings: Extract<MarketplaceContentSelection, { status: "verified" }>,
    verifiedPayloads: ReadonlySet<string>,
  ): Promise<string[]> {
    const collected = new Set<LedgerEntry>();
    const removed: string[] = [];
    for (const [key, selection] of Object.entries(settings.selections)) {
      if (key === settings.withheld || settings.repair?.has(key) || selection === null) continue;
      const selected = findSettingsRevision(this.settingsRevisions, key, selection);
      if (!selected || (!selected.settingsBinding?.removed && !verifiedPayloads.has(key))) continue;
      const seen = new Set([selection]);
      const predecessors: LedgerEntry[] = [];
      let predecessor = selected.settingsBinding?.predecessor;
      while (predecessor && !seen.has(predecessor)) {
        const entry = findSettingsRevision(this.settingsRevisions, key, predecessor);
        if (!entry) break;
        predecessors.push(entry);
        seen.add(predecessor);
        predecessor = entry.settingsBinding?.predecessor;
      }
      if (predecessors.length === 0) continue;
      const payloads = predecessors.flatMap(({ settingsBinding, origin }) => settingsBinding?.removed || !origin.payloadDir ? []
        : [{ relative: origin.payloadDir, digest: origin.contentSha256 }]);
      try {
        removed.push(...await removeRetiredPayloads(dirname(this.path), payloads));
      } catch (error) {
        if (!(error instanceof RetiredPayloadDigestMismatchError)) throw error;
        // Keep the predecessor chain intact so a later sweep can verify it again.
        log.warn({ key, err: error }, "Retaining retired payload and revision");
        continue;
      }
      for (const entry of predecessors) collected.add(entry);
    }
    if (collected.size > 0) {
      await this.write(this.entries, undefined, this.settingsRevisions.filter((entry) => !collected.has(entry)));
    }
    return removed;
  }

  /** Restore a proven predecessor and retire the recorded, uncommitted candidate. */
  async recoverPendingInstall(): Promise<void> {
    const pending = this.pendingInstall;
    if (!pending) return;
    await withInstalledStateMutation(async () => {
      const next = new Map(this.entries);
      const candidate = this.pendingCandidate();
      if (!candidate) throw new Error("Pending replacement missing");
      if (this.#verifiedPendingPredecessor) {
        // The v2 folder journal names the committed generation in its predecessor slot.
        next.set(candidate[0], this.#verifiedPendingPredecessor);
        await this.write(next, undefined, this.settingsRevisions, null);
        return;
      }
      // The former protocol could publish effects before recording selection.
      if (pendingMayHaveActivated(candidate[1].kind)) return;
      const { payloadDir, contentSha256 } = candidate[1].origin;
      if (process.platform === "win32" && payloadDir) {
        try {
          await removeRetiredPayloads(dirname(this.path), [{ relative: payloadDir, digest: contentSha256 }]);
        } catch (error) {
          log.warn({ err: error }, "Pending payload retained");
          return;
        }
      }
      if (pending.previous === null) next.delete(candidate[0]);
      else next.set(candidate[0], pending.previous);
      await this.write(next, undefined, this.settingsRevisions, null);
    });
  }

  private pendingCandidate(): [string, LedgerEntry] | undefined {
    const id = this.pendingInstall?.installId;
    return id ? [...this.entries].find(([, entry]) => entry.origin.installId === id) : undefined;
  }

  /** An unselected generation supplies a management target, never an activation or retirement target. */
  #pendingInstallView(): { key: string; predecessor?: LedgerEntry; withheld?: LedgerEntry } | undefined {
    if (process.platform !== "win32" || !this.pendingInstall) return;
    const candidate = this.pendingCandidate();
    if (!candidate) throw new Error("Pending replacement missing");
    const [key, entry] = candidate;
    const predecessor = pendingMayHaveActivated(entry.kind) ? this.#verifiedPendingPredecessor : this.pendingInstall.previous;
    return predecessor ? { key, predecessor } : { key, withheld: this.pendingInstall.previous ?? entry };
  }

  assertNoPendingInstall(kind: ContentKind, name: string, repair = false): void {
    const key = ledgerKey(kind, name);
    if (this.pendingCandidate()?.[0] === key && !(repair && this.#pendingInstallView()?.withheld)) {
      throw new AveHomeConfigurationRefusedWriteError(this.path, "change content ledger", "permissions");
    }
  }

  async remove(kind: ContentKind, name: string, selection?: LedgerSelection): Promise<boolean> {
    return withInstalledStateMutation(async () => {
      await this.reloadIfPending();
      const repair = selection?.repairPendingInstall === true;
      this.assertNoPendingInstall(kind, name, repair);
      const key = ledgerKey(kind, name);
      if (!this.entries.has(key)) return false;
      const next = new Map(this.entries);
      next.delete(key);
      const pending = repair && this.pendingCandidate()?.[0] === key ? null : this.pendingInstall;
      await this.write(next, selection, this.settingsRevisions, pending);
      return true;
    });
  }

  /** A view opened while the file was pending review re-reads it; still pending, the mutation is refused, never applied to the empty view. */
  private async reloadIfPending(): Promise<void> {
    if (!this.pendingReview) return;
    const reopened = await ContentLedger.open(this.path, this.selections);
    if (reopened.pendingReview) throw new AveHomeConfigurationRefusedWriteError(this.path, "change content ledger", "pending");
    this.entries.clear();
    for (const [key, entry] of reopened.entries) this.entries.set(key, entry);
    this.pendingReview = false;
    this.missing = reopened.missing;
    this.pendingInstall = reopened.pendingInstall;
    this.#verifiedPendingPredecessor = reopened.#verifiedPendingPredecessor;
    this.version = reopened.version;
    this.settingsRevisions = reopened.settingsRevisions;
    this.legacySettings = reopened.legacySettings;
  }

  /** The file is written first, so a failed write leaves memory and disk agreeing. */
  private async write(next: Map<string, LedgerEntry>, selection?: LedgerSelection, revisions = this.settingsRevisions, pending = this.pendingInstall ?? null): Promise<void> {
    const file = ledgerFile(this.version, { packages: [...next.values()], pendingInstall: pending ?? undefined,
      settingsRevisions: revisions.length > 0 ? revisions : undefined, legacySettings: this.legacySettings });
    const clearedCandidate = pending === null ? this.pendingCandidate()?.[1] : undefined;
    const readCurrent = () => {
      // Settings records commit receipts under the same installed-state mutation lock.
      const input = readAveHomeInputSync(this.path, { requireRegularFile: true });
      if (input.status === "untrusted") throw new AveHomeConfigurationRefusedWriteError(this.path, "change content ledger", "pending");
      return input.status === "trusted" ? parse(input.bytes.toString("utf8"), this.path) : undefined;
    };
    if (process.platform === "win32") {
      file.legacySettingsSupersessions = readCurrent()?.legacySettingsSupersessions;
    }

    const body = `${JSON.stringify(file, null, 2)}\n`;
    const apply = () => {
      if (next !== this.entries) {
        this.entries.clear();
        for (const [key, entry] of next) this.entries.set(key, entry);
      }
      this.pendingInstall = pending ?? undefined;
      if (!pending) this.#verifiedPendingPredecessor = undefined;
      this.settingsRevisions = revisions;
      this.missing = false;
      this.version = file.version;
    };
    if (process.platform !== "win32") {
      await writeAuthorityFileAtomicAtPath(this.path, body);
      apply();
      return;
    }
    try {
      await writeAuthorityFileAtomicAtPath(this.path, body, {
        validate: () => {
          if (clearedCandidate) {
            const current = readCurrent();
            if (!isDeepStrictEqual(current?.pendingInstall, this.pendingInstall)
              || !isDeepStrictEqual(current?.entries.find((entry) => entry.origin.installId === clearedCandidate.origin.installId), clearedCandidate)) {
              throw new Error("Content journal changed during recovery");
            }
          }
          selection?.validate();
        },
        publish: () => { apply(); selection?.publish(); },
      });
    } catch (error) {
      if (!isCommittedAtomicWriteError(error)) throw error;
      log.warn({ err: error }, "Content committed. Durability check failed");
    }
  }
}

export function contentLedgerOrigins(ledgerPath: string, selections?: SettingsSelections, purpose: "active" | "retained" = "active"): OriginReader {
  return async () => {
    const ledger = await openVouchingLedger(ledgerPath, selections);
    if (process.platform === "win32" && purpose === "retained" && ledger.missing && hasContentPayloadSync(dirname(ledgerPath))) {
      throw new Error("Settings provenance unavailable");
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
