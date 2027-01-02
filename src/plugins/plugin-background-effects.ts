import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { replaceAveHomeAuthorityFileIfAsync } from "../shared/ave-home-authority.js";
import { createLogger } from "../lib/logger.js";
import { normalizeHost, urlHostMatchesAllowList } from "../main/host-allow-list.js";
import { fileStamp, prepareJsonWrite } from "../main/storage/feature-namespace.js";
import { readAveHomeInputSync } from "../shared/ave-home-trust.js";
import { errorMessage } from "../shared/error-message.js";
import { CAPABILITY_BACKGROUND_CALL_LLM, CAPABILITY_BACKGROUND_SPAWN_WORKER } from "./capabilities.js";
import { getDeclaredAlertKinds, getDeclaredSuggestionSources } from "./runtime/manifest-validation.js";
import type { PluginBackgroundWork } from "../shared/plugin-background-work.js";
import { flattenAgentPluginsManifest } from "./public-contract.js";
import type { PluginManifest, PluginRegistryEntryOrigin, PluginRegistryTrust } from "./types.js";

const log = createLogger("plugin-background-effects");

/** What a plugin may do outside a tool call once approved; each target is already bounded by the host. */
export interface PluginBackgroundEffects {
  /** The plugin's own host storage folder. */
  readonly ownStorage: true;
  readonly networkDestinations: readonly string[];
  readonly alertKinds: readonly string[];
  readonly suggestionSources: readonly string[];
  readonly llm: boolean;
  readonly workers: boolean;
}

/** The part of a declaration a person allowed. */
type AllowedEffects = Omit<PluginBackgroundEffects, "ownStorage">;

function canonicalList(values: readonly string[], normalize: (value: string) => string = (value) => value): string[] {
  return [...new Set(values.map(normalize).filter((value) => value.length > 0))].sort();
}

export function declaredBackgroundEffects(manifest: PluginManifest): PluginBackgroundEffects {
  return {
    ownStorage: true,
    networkDestinations: canonicalList(manifest.networkAccess?.allowedDomains ?? [], normalizeHost),
    alertKinds: canonicalList(getDeclaredAlertKinds(manifest, manifest.id).map((kind) => kind.id)),
    suggestionSources: canonicalList(getDeclaredSuggestionSources(manifest, manifest.id) ?? []),
    llm: manifest.capabilities?.includes(CAPABILITY_BACKGROUND_CALL_LLM) === true,
    workers: manifest.capabilities?.includes(CAPABILITY_BACKGROUND_SPAWN_WORKER) === true,
  };
}

/** The same declaration for a person to read: hosts as the scope hashes them, plus the labels and reason that carry no authority. */
function declaredBackgroundWork(manifest: PluginManifest): PluginBackgroundWork {
  const effects = declaredBackgroundEffects(manifest);
  const reason = manifest.networkAccess?.reasoning?.trim();
  return {
    networkHosts: [...effects.networkDestinations],
    networkReason: effects.networkDestinations.length > 0 && reason ? reason : null,
    alerts: getDeclaredAlertKinds(manifest, manifest.id).map(({ id, label }) => ({ id, label })),
    suggestions: [...effects.suggestionSources],
    llm: effects.llm,
    workers: effects.workers,
  };
}

/** A plugin that declares nothing beyond its own storage has nothing to allow; it still writes that storage. */
function hasBackgroundEffects(effects: PluginBackgroundEffects): boolean {
  return effects.networkDestinations.length > 0 || effects.alertKinds.length > 0 || effects.suggestionSources.length > 0
    || effects.llm || effects.workers;
}

/** Hashes only the canonical declared set; it names what a review showed. */
export function backgroundEffectScopeSha256(effects: PluginBackgroundEffects): string {
  const canonical = {
    v: 1,
    storage: "own",
    network: canonicalList(effects.networkDestinations, normalizeHost),
    alerts: canonicalList(effects.alertKinds),
    suggestions: canonicalList(effects.suggestionSources),
    llm: effects.llm,
    workers: effects.workers,
  };
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

type PackageSource = Pick<PluginRegistryEntryOrigin, "sourceOrigin" | "sourceId" | "packagePath">;

function packageSource(origin: PackageSource): string {
  return JSON.stringify(["source", origin.sourceOrigin, origin.sourceId, origin.packagePath]);
}

/** The install source the host pinned in the registry; commit and version are left out so an update keeps it. */
function backgroundEffectSource(entry: PluginRegistryTrust | undefined): string | null {
  const origin = entry?.origin;
  if (origin) return packageSource(origin);
  // A dev install pins no folder, only the manifest it installed, so each reinstalled manifest asks again.
  if (entry?.installSource === "local-dev" && entry.manifestSha256) return JSON.stringify(["local-dev", entry.manifestSha256]);
  return null;
}

/** A reinstall writes a new stamp: an installed source's origin carries it, a local development install its own entry. */
export function registryInstallStamp(entry: PluginRegistryTrust | undefined): string | null {
  return entry?.origin?.installedAt ?? entry?.installedAt ?? null;
}

/** The (plugin, install source, scope hash) an approval binds to; the install review, the settings review and the gate derive it here alike. */
export interface PluginBackgroundEffectSubject {
  readonly pluginId: string;
  readonly source: string | null;
  readonly scopeSha256: string;
  readonly effects: PluginBackgroundEffects;
  readonly work: PluginBackgroundWork;
  readonly declared: boolean;
  /** Names the source and scope a person was shown, so an approval binds only if both are still current. */
  readonly reviewSha256: string;
  /** The registry stamp of this install; a reinstall writes a new one, and so does an update. */
  readonly installedAt: string | null;
  /** Whether that stamp is the registry's committed install rather than an update candidate's; only a committed one moves an approval. */
  readonly committed: boolean;
}

export function backgroundEffectSubject(
  manifest: PluginManifest,
  entry: PluginRegistryTrust | undefined,
  committed = false,
): PluginBackgroundEffectSubject {
  const effects = declaredBackgroundEffects(manifest);
  const source = backgroundEffectSource(entry);
  const scopeSha256 = backgroundEffectScopeSha256(effects);
  return {
    pluginId: manifest.id,
    source,
    scopeSha256,
    effects,
    work: declaredBackgroundWork(manifest),
    declared: hasBackgroundEffects(effects),
    reviewSha256: sourceReviewSha256(manifest.id, source, scopeSha256),
    installedAt: registryInstallStamp(entry),
    committed,
  };
}

function sourceReviewSha256(pluginId: string, source: string | null, scopeSha256: string): string {
  return createHash("sha256").update(JSON.stringify([pluginId, source, scopeSha256])).digest("hex");
}

/** What a staged package declares and the source it will be installed from. */
export type StagedBackgroundScope = Pick<PluginBackgroundEffectSubject, "source" | "scopeSha256" | "effects" | "work" | "declared" | "reviewSha256">;

/** The review a staged package will have once it is installed from `origin`; null when it declares nothing to allow. */
export function stagedBackgroundReview(pluginId: string, document: unknown, origin: PackageSource): StagedBackgroundScope | null {
  const manifest = { ...flattenAgentPluginsManifest(document), id: pluginId } as PluginManifest;
  const effects = declaredBackgroundEffects(manifest);
  if (!hasBackgroundEffects(effects)) return null;
  const source = packageSource(origin);
  const scopeSha256 = backgroundEffectScopeSha256(effects);
  return { source, scopeSha256, effects, work: declaredBackgroundWork(manifest), declared: true, reviewSha256: sourceReviewSha256(pluginId, source, scopeSha256) };
}

/** Whether an update declares work that the installed version does not. */
export function addsBackgroundWork(staged: StagedBackgroundScope | null, installed: StagedBackgroundScope | null): boolean {
  return staged !== null && (!installed || workParts(workWithin(staged.work, installed.effects)) < workParts(staged.work));
}

/** Whether a standalone effect's own target is one the manifest declares; the gate keeps own-storage writes inside that storage. */
export function withinBackgroundScope(effects: AllowedEffects, methodPath: string, target: string | undefined): boolean {
  switch (methodPath) {
    case "hostFetch": {
      if (typeof target !== "string") return false;
      try {
        return urlHostMatchesAllowList(new URL(target).hostname, effects.networkDestinations);
      } catch {
        return false;
      }
    }
    case "raiseAlert": return typeof target === "string" && effects.alertKinds.includes(target);
    case "triggerConversation": return typeof target === "string" && effects.suggestionSources.includes(target);
    case "callLlm": return effects.llm;
    case "spawnWorker": return effects.workers;
    default: return false;
  }
}

export function backgroundEffectApprovalsPath(cacheRoot: string): string {
  return resolve(cacheRoot, "plugin-contribution-trust", "background-effects.json");
}

interface ApprovalRecord {
  pluginId: string;
  source: string;
  scopeSha256: string;
  /** Everything allowed for this source. A record from before this list names only the hash, and allows just that exact scope. */
  allowed?: AllowedEffects;
  installedAt?: string;
}

interface ApprovalsFile {
  version: 2;
  approvals: ApprovalRecord[];
}

const SHA256 = /^[a-f0-9]{64}$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isAllowedEffects(value: unknown): value is AllowedEffects {
  if (!isPlainObject(value)) return false;
  const lists = [value.networkDestinations, value.alertKinds, value.suggestionSources];
  return lists.every((list) => Array.isArray(list) && list.every((entry) => typeof entry === "string"))
    && typeof value.llm === "boolean" && typeof value.workers === "boolean";
}

/** What a person allowed before stays allowed beside what is allowed now. */
function mergeAllowed(before: AllowedEffects | null, { networkDestinations, alertKinds, suggestionSources, llm, workers }: AllowedEffects): AllowedEffects {
  return {
    networkDestinations: canonicalList([...(before?.networkDestinations ?? []), ...networkDestinations]),
    alertKinds: canonicalList([...(before?.alertKinds ?? []), ...alertKinds]),
    suggestionSources: canonicalList([...(before?.suggestionSources ?? []), ...suggestionSources]),
    llm: before?.llm === true || llm,
    workers: before?.workers === true || workers,
  };
}

/** The part of the declared work that is allowed. */
function workWithin(work: PluginBackgroundWork, allowed: AllowedEffects): PluginBackgroundWork {
  return {
    ...work,
    networkHosts: work.networkHosts.filter((host) => urlHostMatchesAllowList(host, allowed.networkDestinations)),
    alerts: work.alerts.filter(({ id }) => allowed.alertKinds.includes(id)),
    suggestions: work.suggestions.filter((source) => allowed.suggestionSources.includes(source)),
    llm: work.llm && allowed.llm,
    workers: work.workers && allowed.workers,
  };
}

const workParts = (work: PluginBackgroundWork): number =>
  work.networkHosts.length + work.alerts.length + work.suggestions.length + Number(work.llm) + Number(work.workers);

function parseApprovals(value: unknown): Map<string, ApprovalRecord> | null {
  if (!isPlainObject(value) || value.version !== 2 || !Array.isArray(value.approvals)) return null;
  const approvals = new Map<string, ApprovalRecord>();
  for (const record of value.approvals) {
    if (!isPlainObject(record)) return null;
    const { pluginId, source, scopeSha256, installedAt, allowed } = record;
    if (typeof pluginId !== "string" || !pluginId || approvals.has(pluginId) || typeof source !== "string" || !source
      || typeof scopeSha256 !== "string" || !SHA256.test(scopeSha256)
      || (installedAt !== undefined && (typeof installedAt !== "string" || !installedAt))
      || (allowed !== undefined && !isAllowedEffects(allowed))) return null;
    approvals.set(pluginId, { ...approvalRecord(pluginId, source, scopeSha256, installedAt ?? null), ...(allowed === undefined ? {} : { allowed }) });
  }
  return approvals;
}

function approvalRecord(pluginId: string, source: string, scopeSha256: string, installedAt: string | null): ApprovalRecord {
  return { pluginId, source, scopeSha256, ...(installedAt === null ? {} : { installedAt }) };
}

/** The install a record was given for; with no stamp on either side only a committed install counts, never an update candidate. */
function sameInstall(record: ApprovalRecord, subject: PluginBackgroundEffectSubject): boolean {
  return record.installedAt === (subject.installedAt ?? undefined) && (subject.installedAt !== null || subject.committed);
}

/**
 * One approval per plugin, bound to its install source and the install it was given for. It lists what was allowed, so an
 * update that adds work leaves only the added part open, and one that removes work leaves nothing open. An unreadable file
 * approves nothing and never stops boot. A removal whose write failed leaves the old record on disk, and its older install stamp
 * keeps it from approving a reinstall.
 */
export class PluginBackgroundEffectApprovals {
  private approvals = new Map<string, ApprovalRecord>();
  private loaded = false;
  private stamp?: string;
  // A lock must not turn a removal or a boot prune into a grant on the next read.
  private readonly removed = new Set<string>();
  private retained?: ReadonlyMap<string, string | null>;
  private readonly subjects = new Map<string, Array<() => Promise<PluginBackgroundEffectSubject>>>();
  /** Installs in progress whose page showed a review and whose person pressed Install: plugin id -> that review. */
  private readonly installConsents = new Map<string, string>();
  private unsaved = false;
  private revocation = 0;
  /** Plugins whose record this process gave or matched to a live install, so an update may move it to the new stamp. */
  private readonly current = new Set<string>();

  constructor(private readonly path?: string) {
    this.load();
  }

  private load(allowRepair = false): boolean {
    const path = this.path;
    if (!path || this.loaded) return true;
    try {
      const stamp = fileStamp(path);
      const input = readAveHomeInputSync(path, { requireRegularFile: true });
      if (input.status === "untrusted" || (input.status === "absent") !== (stamp === undefined) || stamp !== fileStamp(path)) {
        throw new Error("Background effect approvals are not trusted or changed during read");
      }
      if (input.status === "trusted") {
        let value: unknown;
        try {
          value = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(input.bytes));
        } catch (error) {
          if (!(error instanceof SyntaxError || error instanceof TypeError)) throw error;
        }
        if (isPlainObject(value) && value.version !== undefined && value.version !== 2) {
          throw new Error("Unsupported background effect approval version");
        }
        const approvals = parseApprovals(value);
        if (!approvals) {
          log.warn({ path }, "background effect approvals are malformed; nothing is approved");
          if (!allowRepair) return false;
          this.stamp = stamp;
          return true;
        }
        for (const [id, record] of approvals) {
          if (this.removed.has(id) || (this.retained && (!this.retained.has(id)
            || record.installedAt !== (this.retained.get(id) ?? undefined)))) {
            approvals.delete(id);
            this.unsaved = true;
          } else if (this.retained) this.current.add(id);
        }
        this.approvals = approvals;
      }
      this.removed.clear();
      this.retained = undefined;
      this.stamp = stamp;
      this.loaded = true;
      return true;
    } catch (error) {
      log.warn({ path, err: errorMessage(error) }, "background effect approvals are unreadable; nothing is approved");
      return false;
    }
  }

  /** Each HostApi registers how its gate derives the subject, so a review reads the newest live one; the returned call unbinds it. */
  bindSubject(pluginId: string, read: () => Promise<PluginBackgroundEffectSubject>): () => void {
    this.load();
    if (this.unsaved) void this.save(this.approvals, "background effect approvals were not saved");
    const reads = this.subjects.get(pluginId) ?? [];
    const own = () => read();
    this.subjects.set(pluginId, [...reads, own]);
    void this.carry(pluginId, own);
    return () => {
      const rest = (this.subjects.get(pluginId) ?? []).filter((candidate) => candidate !== own);
      if (rest.length > 0) this.subjects.set(pluginId, rest);
      else this.subjects.delete(pluginId);
    };
  }

  async currentSubject(pluginId: string): Promise<PluginBackgroundEffectSubject | null> {
    const read = this.subjects.get(pluginId)?.at(-1);
    return read ? await read() : null;
  }

  private allowedEffects(subject: PluginBackgroundEffectSubject): AllowedEffects | null {
    if (!subject.declared || subject.source === null) return null;
    if (this.installConsents.get(subject.pluginId) === subject.reviewSha256) return subject.effects;
    return this.load() ? this.savedEffects(subject) : null;
  }

  /** Another install stamp is approved only for a record this process already matched, so an update is not denied before it moves. */
  private savedEffects(subject: PluginBackgroundEffectSubject): AllowedEffects | null {
    const record = this.approvals.get(subject.pluginId);
    if (record?.source !== subject.source || !(sameInstall(record, subject) || this.current.has(subject.pluginId))) return null;
    return record.allowed ?? (record.scopeSha256 === subject.scopeSha256 ? subject.effects : null);
  }

  /** Whether this one effect was allowed; the caller has already checked that the running version declares it. */
  allows(subject: PluginBackgroundEffectSubject, methodPath: string, target: string | undefined): boolean {
    const allowed = this.allowedEffects(subject);
    return allowed !== null && withinBackgroundScope(allowed, methodPath, target);
  }

  /** The part of what this version declares that is allowed; null when none of it is. */
  allowedWork(subject: PluginBackgroundEffectSubject): PluginBackgroundWork | null {
    const allowed = this.allowedEffects(subject);
    const work = allowed && workWithin(subject.work, allowed);
    return work && workParts(work) > 0 ? work : null;
  }

  /** Whether everything this version declares is allowed, so nothing is left to ask. */
  isApproved(subject: PluginBackgroundEffectSubject): boolean {
    const work = this.allowedWork(subject);
    return work !== null && workParts(work) === workParts(subject.work);
  }

  /**
   * Runs an install the person started from a page that showed `reviewSha256`. The new generation publishes, and does its
   * startup work, before the install returns, so the consent answers for it until then. It is recorded only for the committed
   * install that declares exactly that source and scope. Any other scope, or an install that fails, records nothing.
   */
  async withInstallConsent<T>(pluginId: string, reviewSha256: string, install: () => Promise<T>): Promise<T> {
    if (this.installConsents.has(pluginId)) throw new Error(`plugin '${pluginId}' already has an install with a consent in progress`);
    this.installConsents.set(pluginId, reviewSha256);
    try {
      const result = await install();
      try {
        const subject = await this.currentSubject(pluginId);
        if (subject?.committed && subject.reviewSha256 === reviewSha256) await this.approve(subject);
        else log.warn({ pluginId }, "the installed background scope is not the one shown before the install; nothing new is approved");
      } catch (error) {
        log.warn({ pluginId, err: errorMessage(error) }, "the install consent was not recorded; nothing new is approved");
      }
      return result;
    } finally {
      this.installConsents.delete(pluginId);
    }
  }

  approve(subject: PluginBackgroundEffectSubject): Promise<void> {
    if (!subject.pluginId || !subject.declared || subject.source === null || !SHA256.test(subject.scopeSha256)) {
      throw new Error("A background effect approval needs a declared scope from a pinned install source");
    }
    if (subject.installedAt === "") throw new Error("A background effect approval needs a non-empty install stamp");
    if (!this.load(true)) return Promise.reject(new Error("Background effect approvals are unreadable"));
    const next = new Map(this.approvals).set(subject.pluginId, {
      ...approvalRecord(subject.pluginId, subject.source, subject.scopeSha256, subject.installedAt),
      allowed: mergeAllowed(this.savedEffects(subject), subject.effects),
    });
    const previous = this.approvals;
    const bound = this.subjects.get(subject.pluginId)?.at(-1);
    const revocation = this.revocation;
    // Retry only for the reviewed binding. A competing grant, removal or
    // rebind must never be overwritten by an older staged document.
    return this.persist(next, () => this.approvals === previous && revocation === this.revocation
      && bound === this.subjects.get(subject.pluginId)?.at(-1), () => {
      this.approvals = next;
      this.unsaved = false;
      this.current.add(subject.pluginId);
    });
  }

  /** Uninstall drops the approval; a failed write is logged and retried at the next save, bind or boot prune. */
  async revoke(pluginId: string): Promise<void> {
    this.revocation++;
    this.current.delete(pluginId);
    if (!this.load()) {
      this.removed.add(pluginId);
      return;
    }
    if (!this.approvals.has(pluginId)) return;
    const next = new Map(this.approvals);
    next.delete(pluginId);
    this.approvals = next;
    await this.save(next, "background effect approval removal was not saved");
  }

  /** Boot keeps only approvals for the install each plugin id has now (id -> install stamp); the kept ones may follow an update. */
  async retain(installs: ReadonlyMap<string, string | null>): Promise<void> {
    this.revocation++;
    if (!this.load()) {
      this.retained = new Map(this.retained
        ? [...this.retained].filter(([id, stamp]) => installs.get(id) === stamp)
        : installs);
      return;
    }
    const next = new Map([...this.approvals].filter(([pluginId, record]) =>
      installs.has(pluginId) && record.installedAt === (installs.get(pluginId) ?? undefined)));
    for (const pluginId of next.keys()) this.current.add(pluginId);
    if (next.size === this.approvals.size) return;
    this.approvals = next;
    await this.save(next, "background effect approval prune was not saved");
  }

  /** Re-reads the newest binding once its generation publishes, so an update's approval follows the stamp the registry committed. */
  followInstall(pluginId: string): void {
    const read = this.subjects.get(pluginId)?.at(-1);
    if (read) void this.carry(pluginId, read);
  }

  /** A record this process matched moves to a committed update's stamp; a candidate's stamp, or a record only read from disk, never moves. */
  private async carry(pluginId: string, read: () => Promise<PluginBackgroundEffectSubject>): Promise<void> {
    let subject: PluginBackgroundEffectSubject;
    try {
      subject = await read();
    } catch {
      return;
    }
    if (this.subjects.get(pluginId)?.at(-1) !== read) return;
    await this.moveTo(subject);
  }

  /** `carry` calls this for a live binding; the update of a switched-off plugin, which binds none, calls it once it has committed. */
  async moveTo(subject: PluginBackgroundEffectSubject): Promise<void> {
    if (!this.load()) return;
    const record = this.approvals.get(subject.pluginId);
    if (!record || record.source !== subject.source || !(record.allowed || record.scopeSha256 === subject.scopeSha256)) return;
    if (sameInstall(record, subject)) {
      this.current.add(subject.pluginId);
      return;
    }
    if (!this.current.has(subject.pluginId) || !subject.committed || !subject.installedAt) return;
    const next = new Map(this.approvals).set(subject.pluginId, { ...record, installedAt: subject.installedAt });
    this.approvals = next;
    await this.save(next, "background effect approval was not moved to the updated install");
  }

  /** A write that failed is retried when a plugin next binds, so a reinstall before restart cannot revive a removed approval. */
  private async save(approvals: ReadonlyMap<string, ApprovalRecord>, failure: string): Promise<void> {
    this.unsaved = true;
    try {
      await this.persist(approvals, () => this.approvals === approvals, () => { this.unsaved = false; });
    } catch (error) {
      if (this.approvals !== approvals) return;
      log.warn({ err: errorMessage(error) }, failure);
    }
  }

  private async persist(approvals: ReadonlyMap<string, ApprovalRecord>, canCommit: () => boolean, committed: () => void): Promise<void> {
    const path = this.path;
    if (!path) return committed();
    const stamp = this.stamp;
    if (!this.loaded) {
      // Only a fresh explicit approval can replace malformed trusted bytes.
      if (stamp !== fileStamp(path)) throw new Error("Background effect approval changed before repair");
      await prepareJsonWrite(path, { authority: true, policy: "preserve", validate: (raw) => parseApprovals(raw) !== null });
    }
    const body: ApprovalsFile = { version: 2, approvals: [...approvals.values()] };
    const current = () => canCommit() && stamp === fileStamp(path)
      && readAveHomeInputSync(path, { requireRegularFile: true }).status === (stamp === undefined ? "absent" : "trusted");
    if (!await replaceAveHomeAuthorityFileIfAsync(path, `${JSON.stringify(body, null, 2)}\n`, current, 0o600, undefined, () => {
      this.stamp = fileStamp(path);
      this.loaded = true;
      this.removed.clear();
      this.retained = undefined;
      committed();
    })) {
      throw new Error("Background effect approval changed before publication");
    }
  }
}
