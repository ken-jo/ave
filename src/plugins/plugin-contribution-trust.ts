import { replaceContentDocumentIf } from "../marketplace/content/removal.js";
import { readAveHomeInputSync } from "../shared/ave-home-trust.js";
import { sha256Hex } from "../lib/hex-digest-equal.js";
import { dirname, isAbsolute, join } from "node:path";
import { isMissingPathError } from "../lib/atomic-file.js";
import { bindAveHomeFilesSync, replaceAveHomeAuthorityFileIfAsync, writeAveHomeAuthorityFile } from "../shared/ave-home-authority.js";
import { openFeatureNamespace } from "../main/storage/feature-namespace.js";
import type { RetainedLocalCapture } from "./plugin-artifact-store.js";

export interface LocalReceiptScope {
  child: string;
  physicalPath: string;
}

export interface LocalContributionReceipt {
  sourceId: string;
  pluginId: string;
  localId: string;
  digest: string | null;
  declarationDigest?: string;
  scope?: LocalReceiptScope;
}

export type LocalReceiptSelector = (receipt: LocalContributionReceipt) => boolean;

export interface LocalExtensionStartBinding {
  readonly capture: RetainedLocalCapture;
  readonly signal: AbortSignal;
  assertCurrent(): void;
  assertDispatch(workspace?: string): void;
  refreshPolicy(): Promise<void>;
}

const localExtensionStarts = new WeakSet<LocalExtensionStartBinding>();

export function assertLocalExtensionStart(binding: LocalExtensionStartBinding): void {
  if (!localExtensionStarts.has(binding)) throw new Error("Local extension start has no bound consent");
  binding.signal.throwIfAborted();
  binding.assertCurrent();
}

export type PluginContributionTrustKind = "hook" | "mcpServer" | "extensionEntry";

const agentPluginTrust = openFeatureNamespace("agent-plugin-trust", undefined, { role: "authority" });

function contributionTrustDirectory(kind: PluginContributionTrustKind): string {
  return kind === "hook" ? "hooks" : kind === "mcpServer" ? "mcp" : "extensions";
}

export function agentPluginContributionTrustFile(kind: PluginContributionTrustKind, local = false): string {
  return join(agentPluginTrust.dir, contributionTrustDirectory(kind), local ? "local-approvals.json" : "approvals.json");
}

export function pluginMcpContributionTrustFile(cacheRoot: string): string {
  return join(cacheRoot, "plugin-contribution-trust", "mcp-servers.json");
}

export async function contributionTrustPath(kind: PluginContributionTrustKind, local = false): Promise<string> {
  await agentPluginTrust.childDir(contributionTrustDirectory(kind));
  return agentPluginContributionTrustFile(kind, local);
}

export interface PluginContributionTrustIdentity {
  pluginId: string;
  pluginVersion: string;
  generationId: string;
  localId: string;
  fingerprint: string;
}

type LocalContributionOwner = PluginContributionTrustIdentity & {
  localExecution?: { sourceId: string; receiptScope: LocalReceiptScope };
};

function localContributionReceiptIdentity(
  owner: LocalContributionOwner,
): PluginContributionTrustIdentity {
  if (!owner.localExecution) return owner;
  const pluginId = `${owner.localExecution.sourceId}/${owner.pluginId}`;
  const scope = sha256Hex(pluginId);
  return { pluginId, pluginVersion: "local", generationId: scope, localId: owner.localId, fingerprint: scope };
}

/** Approvals bind exact generation identity and coverage digest. */
export interface PluginContributionTrustRecord extends PluginContributionTrustIdentity {
  approvalDigest: string | null;
  declarationDigest?: string;
  carriedFrom?: string;
  mcpAccess?: string;
  localScope?: LocalReceiptScope;
}

interface TrustFileV2 {
  version: 2;
  kind: PluginContributionTrustKind;
  approvals: PluginContributionTrustIdentity[];
}

interface TrustFileV3 {
  version: 3;
  kind: PluginContributionTrustKind;
  approvals: PluginContributionTrustRecord[];
}

const SHA256 = /^[a-f0-9]{64}$/;
const IDENTITY_KEYS = ["pluginId", "pluginVersion", "generationId", "localId", "fingerprint"];

function key(identity: PluginContributionTrustIdentity): string {
  return [
    identity.pluginId,
    identity.pluginVersion,
    identity.generationId,
    identity.localId,
    identity.fingerprint,
  ].join("|");
}

function identityOf(identity: PluginContributionTrustIdentity): PluginContributionTrustIdentity {
  return {
    pluginId: identity.pluginId,
    pluginVersion: identity.pluginVersion,
    generationId: identity.generationId,
    localId: identity.localId,
    fingerprint: identity.fingerprint,
  };
}

function validIdentity(identity: PluginContributionTrustIdentity | undefined): boolean {
  return Boolean(
    identity?.pluginId && identity.pluginVersion &&
    SHA256.test(identity.generationId) && identity.localId &&
    SHA256.test(identity.fingerprint),
  );
}

function validLocalScope(scope: LocalReceiptScope): boolean {
  return !!scope && typeof scope.child === "string" && !/[/\\\0]/u.test(scope.child)
    && scope.child !== "." && scope.child !== ".."
    && typeof scope.physicalPath === "string" && isAbsolute(scope.physicalPath) && !scope.physicalPath.includes("\0")
    && Object.keys(scope).length === 2;
}

/** Load trust versions strictly; only explicit approval or validated carry-forward authorizes a new generation. */
export class PluginContributionTrustStore {
  private approvals = new Map<string, Readonly<PluginContributionTrustRecord>>();
  private readonly revoking = new Map<string, Promise<void>>();
  private removingReceipts?: Promise<void>;
  private revision = 0;
  private readonly inputUntrusted: boolean = false;

  private readonly localGenerations = new Map<string, Readonly<PluginContributionTrustRecord>>();

  constructor(
    private readonly kind: PluginContributionTrustKind,
    private readonly path?: string,
  ) {
    if (!path) return;
    // One verified buffer: approvals pending review in the home content trust manifest grant nothing, and a write over them is refused.
    const input = readAveHomeInputSync(path);
    this.inputUntrusted = input.status === "untrusted";
    if (input.status !== "trusted") return;
    try {
      const parsed = JSON.parse(input.bytes.toString("utf8")) as TrustFileV2 | TrustFileV3;
      if ((parsed.version !== 2 && parsed.version !== 3) || parsed.kind !== kind || !Array.isArray(parsed.approvals)) {
        throw new Error(`invalid ${kind} plugin contribution trust file`);
      }
      for (const raw of parsed.approvals as Array<PluginContributionTrustIdentity & Partial<PluginContributionTrustRecord>>) {
        if (!validIdentity(raw)) throw new Error(`invalid ${kind} plugin contribution trust record`);
        let record: PluginContributionTrustRecord;
        if (parsed.version === 2) {
          if (Object.keys(raw).some((field) => !IDENTITY_KEYS.includes(field))) throw new Error(`invalid ${kind} plugin contribution trust record`);
          record = { ...identityOf(raw), approvalDigest: null };
        } else {
          if (Object.keys(raw).some((field) => !IDENTITY_KEYS.includes(field) && field !== "approvalDigest" && field !== "carriedFrom" && field !== "localScope" && field !== "declarationDigest" && field !== "mcpAccess")
            || !(raw.approvalDigest === null || (typeof raw.approvalDigest === "string" && SHA256.test(raw.approvalDigest)))
            || (raw.mcpAccess !== undefined && (kind !== "mcpServer" || typeof raw.mcpAccess !== "string"))
            || (raw.localScope !== undefined && !validLocalScope(raw.localScope))
            || (raw.declarationDigest !== undefined && (kind !== "mcpServer" || !raw.localScope
              || typeof raw.declarationDigest !== "string" || !SHA256.test(raw.declarationDigest)))
            || (raw.carriedFrom !== undefined && (typeof raw.carriedFrom !== "string" || !SHA256.test(raw.carriedFrom)))) {
            throw new Error(`invalid ${kind} plugin contribution trust record`);
          }
          record = { ...identityOf(raw), approvalDigest: raw.approvalDigest, ...(raw.carriedFrom ? { carriedFrom: raw.carriedFrom } : {}),
            ...(raw.localScope ? { localScope: Object.freeze(raw.localScope) } : {}),
            ...(raw.declarationDigest ? { declarationDigest: raw.declarationDigest } : {}),
            ...(raw.mcpAccess ? { mcpAccess: raw.mcpAccess } : {}) };
        }
        this.approvals.set(key(record), Object.freeze(record));
      }
    } catch (error) {
      if (!isMissingPathError(error)) throw error;
    }
  }

  approve(identity: PluginContributionTrustIdentity, approvalDigest: string | null, carriedFrom?: string, current?: () => boolean): Promise<void> {
    return this.save({ ...identityOf(identity), approvalDigest, ...(carriedFrom ? { carriedFrom } : {}) }, current);
  }

  mcpAccessReceipts(): string[] {
    return this.kind !== "mcpServer" ? [] : [...this.approvals.values()].flatMap(record => record.mcpAccess === undefined ? [] : [record.mcpAccess]);
  }

  /** The scope belongs to the server's name in its package, so every generation reads the one record that holds it. */
  mcpAccess(owner: LocalContributionOwner): string | undefined {
    const { pluginId, localId } = localContributionReceiptIdentity(owner);
    return [...this.approvals.values()].find(record => record.pluginId === pluginId && record.localId === localId && record.mcpAccess)?.mcpAccess;
  }

  setMcpAccess(owner: LocalContributionOwner, access: string, canCommit?: () => boolean): Promise<void> {
    const identity = localContributionReceiptIdentity(owner);
    const current = this.record(identity);
    if (this.kind !== "mcpServer" || !current || (owner.localExecution && !this.localRecord(owner))) {
      throw new Error("mcp-trust-stale: Bundled server approval changed");
    }
    const next = this.withoutMcpAccess(record => record.pluginId === identity.pluginId && record.localId === identity.localId);
    next.set(key(current), Object.freeze({ ...current, mcpAccess: access }));
    return this.publish(next, canCommit);
  }

  async clearMcpAccess(pluginId: string, localId?: string): Promise<void> {
    if (this.kind !== "mcpServer") throw new Error("Expected MCP contribution trust");
    const selects = (record: PluginContributionTrustRecord) => record.pluginId === pluginId && (localId === undefined || record.localId === localId);
    if (![...this.approvals.values()].some(record => selects(record) && record.mcpAccess)) return;
    const next = this.withoutMcpAccess(selects);
    await this.publish(next);
  }

  private withoutMcpAccess(selects: (record: PluginContributionTrustRecord) => boolean): typeof this.approvals {
    return new Map([...this.approvals].map(([id, record]) => {
      const { mcpAccess: _access, ...approval } = record;
      return [id, selects(record) ? Object.freeze(approval) : record];
    }));
  }

  private save(record: PluginContributionTrustRecord, current?: () => boolean, committed?: () => void): Promise<void> {
    const next = new Map(this.approvals);
    const mcpAccess = next.get(key(record))?.mcpAccess;
    next.set(key(record), Object.freeze({ ...record, ...(mcpAccess ? { mcpAccess } : {}) }));
    return this.publish(next, current, committed);
  }

  isApproved(identity: PluginContributionTrustIdentity): boolean {
    return this.record(identity) !== undefined;
  }

  record(identity: PluginContributionTrustIdentity): Readonly<PluginContributionTrustRecord> | undefined {
    const id = key(identity);
    return this.revoking.has(id) ? undefined : this.approvals.get(id);
  }

  /** The version in which the person last approved this component with another content, when no approval covers it as it is now. */
  changedSince(identity: PluginContributionTrustIdentity, approvalDigest: string | null): string | undefined {
    const earlier = [...this.approvals.values()].filter((record) => record.pluginId === identity.pluginId && record.localId === identity.localId);
    return earlier.some((record) => record.approvalDigest === approvalDigest) ? undefined : earlier.at(-1)?.pluginVersion;
  }

  /** Backfill a missing digest only from its exact running generation; never replace a recorded digest. */
  async recordDigest(identity: PluginContributionTrustIdentity, approvalDigest: string | null): Promise<void> {
    const current = this.approvals.get(key(identity));
    if (!current || current.approvalDigest !== null || approvalDigest === null) return;
    const next = new Map(this.approvals);
    next.set(key(identity), Object.freeze({ ...current, approvalDigest }));
    await this.publish(next);
  }

  /** `everyVersion`: the person turned the component off, so what they approved of its earlier versions does not count either. */
  revoke(identity: PluginContributionTrustIdentity, everyVersion = false): Promise<void> {
    const id = key(identity);
    const pending = this.revoking.get(id);
    if (pending) return pending;
    this.revision++;
    const next = new Map([...this.approvals].filter(([other, record]) =>
      other !== id && !(everyVersion && record.pluginId === identity.pluginId && record.localId === identity.localId)));
    if (next.size === this.approvals.size) return Promise.resolve();
    // Deny dispatch while a locked file is being retried. If persistence
    // fails, the previous approval remains the committed state.
    const write = this.publish(next).finally(() => this.revoking.delete(id));
    this.revoking.set(id, write);
    return write;
  }

  /** A synchronous definition check must durably invalidate trust before returning. */
  revokeInvalidDefinition(identity: PluginContributionTrustIdentity): void {
    this.revision++;
    const next = new Map(this.approvals);
    if (!next.delete(key(identity))) return;
    if (this.path) writeAveHomeAuthorityFile(this.path, this.encode(this.path, next), 0o600);
    this.approvals = next;
  }

  approveLocal(owner: LocalContributionOwner, digest: string | null, declarationDigest?: string, current?: () => boolean): Promise<void> {
    if (digest === null) throw new Error("Local component definition cannot be verified");
    const scope = owner.localExecution?.receiptScope;
    if (!scope || !validLocalScope(scope)) throw new Error("Local component admission scope is invalid");
    return this.save({ ...localContributionReceiptIdentity(owner), approvalDigest: digest, localScope: Object.freeze({ ...scope }),
      ...(declarationDigest === undefined ? {} : { declarationDigest }) }, current, () => this.bindLocalGeneration(owner, digest));
  }

  // The package id seals the source, physical child and workspace identities.
  // Each receipt also binds one component and its verified definition digest.
  // Live admission can suspend use without erasing consent. Rebinding requires
  // an admitted capture of the same definition. Unlink, explicit revocation,
  // workspace removal and a verified definition change delete saved consent.
  bindLocalGeneration(owner: LocalContributionOwner, digest: string | null): void {
    const identity = localContributionReceiptIdentity(owner);
    const receipt = this.record(identity);
    const scope = owner.localExecution?.receiptScope;
    if (!receipt || digest === null || receipt.approvalDigest !== digest || !scope
      || receipt.localScope?.child !== scope.child || receipt.localScope.physicalPath !== scope.physicalPath) {
      this.forgetLocalGeneration(owner);
      return;
    }
    this.localGenerations.set(key(owner), Object.freeze({ ...identityOf(owner), approvalDigest: digest }));
  }

  localRecord(owner: LocalContributionOwner): Readonly<PluginContributionTrustRecord> | undefined {
    const generation = key(owner);
    if (this.revoking.has(generation)) return undefined;
    return this.localGenerations.get(generation);
  }

  bindLocalExtensionStart(
    owner: LocalContributionOwner,
    capture: RetainedLocalCapture,
    signal: AbortSignal,
    assertSourceCurrent: () => void,
    assertDispatch: (workspace?: string) => void = assertSourceCurrent,
    refreshPolicy: () => Promise<void> = async () => {},
  ): LocalExtensionStartBinding {
    if (this.kind !== "extensionEntry" || !owner.localExecution
      || owner.generationId !== capture.generationId || owner.pluginVersion !== capture.receipt.version
      || owner.pluginId !== capture.receipt.sourceBinding || owner.fingerprint !== capture.receipt.artifactSha256) {
      throw new Error("Local extension consent does not match its retained capture");
    }
    const scopedOwner = Object.freeze({
      ...identityOf(owner), localExecution: Object.freeze({
        sourceId: owner.localExecution.sourceId, receiptScope: Object.freeze({ ...owner.localExecution.receiptScope }),
      }),
    });
    const assertCurrent = () => {
      assertSourceCurrent();
      this.bindLocalGeneration(scopedOwner, capture.receipt.artifactSha256);
      if (!this.localRecord(scopedOwner)) throw new Error("Local extension consent is no longer valid");
    };
    const binding = Object.freeze({ capture, signal, assertCurrent, assertDispatch, refreshPolicy });
    localExtensionStarts.add(binding);
    assertLocalExtensionStart(binding);
    return binding;
  }

  forgetLocalGeneration(owner: LocalContributionOwner): void {
    this.localGenerations.delete(key(owner));
  }

  async revokeLocal(owner: LocalContributionOwner): Promise<void> {
    const source = owner.localExecution;
    if (!source) throw new Error("Local component revocation requires a source");
    const generation = key(owner);
    const removal = this.reconcileLocalReceipts(({ sourceId, pluginId, localId }) =>
      sourceId !== source.sourceId || pluginId !== owner.pluginId || localId !== owner.localId);
    this.revoking.set(generation, removal);
    try {
      await removal;
    } finally {
      // A directory flush can fail after the new receipt map has committed.
      if (!this.approvals.has(key(localContributionReceiptIdentity(owner)))) this.forgetLocalGeneration(owner);
      if (this.revoking.get(generation) === removal) this.revoking.delete(generation);
    }
  }

  async reconcileLocalReceipts(keep: LocalReceiptSelector): Promise<void> {
    this.revision++;
    if (this.inputUntrusted) throw new Error("Local component receipts need Home Trust review");
    const removed: string[] = [];
    for (const [id, record] of this.approvals) {
      const separator = record.pluginId.indexOf("/");
      if (separator <= 0 || !keep({
        sourceId: record.pluginId.slice(0, separator),
        pluginId: record.pluginId.slice(separator + 1),
        localId: record.localId,
        digest: record.approvalDigest,
        ...(record.declarationDigest === undefined ? {} : { declarationDigest: record.declarationDigest }),
        scope: record.localScope,
      })) removed.push(id);
    }
    if (!removed.length) return;
    // Mask dispatch immediately. Serialize overlapping removals against the
    // last committed map, even when the previous write failed.
    const remove = () => this.removeReceipts(removed);
    const write = this.removingReceipts?.then(remove, remove) ?? remove();
    this.removingReceipts = write;
    for (const id of removed) this.revoking.set(id, write);
    try {
      await write;
    } finally {
      if (this.removingReceipts === write) this.removingReceipts = undefined;
      for (const id of removed) if (this.revoking.get(id) === write) this.revoking.delete(id);
    }
  }

  private encode(path: string, approvals: ReadonlyMap<string, PluginContributionTrustRecord>): string {
    bindAveHomeFilesSync(path).mkdir(dirname(path), { recursive: true, mode: 0o700 });
    const body: TrustFileV3 = {
      version: 3,
      kind: this.kind,
      approvals: [...approvals.values()],
    };
    return `${JSON.stringify(body, null, 2)}\n`;
  }

  private async publish(next: typeof this.approvals, current?: () => boolean, committed?: () => void): Promise<void> {
    const previous = this.approvals;
    const revision = this.revision;
    const valid = () => (current?.() ?? true) && !this.removingReceipts && this.approvals === previous && this.revision === revision;
    const commit = () => { this.approvals = next; committed?.(); };
    if (this.path) {
      if (await replaceAveHomeAuthorityFileIfAsync(this.path, this.encode(this.path, next), valid, 0o600, undefined, commit)) return;
    } else if (valid()) return commit();
    throw new Error("Plugin contribution changed before trust publication");
  }

  private async removeReceipts(removed: string[]): Promise<void> {
    const approvalsBefore = this.approvals;
    const next = new Map(approvalsBefore);
    for (const id of removed) next.delete(id);
    if (next.size === approvalsBefore.size) return;
    const commit = () => { this.approvals = next; };
    if (!this.path) return commit();
    const path = this.path;
    const encoded = this.encode(path, next);
    const before = readAveHomeInputSync(path, { requireRegularFile: true });
    const replaced = before.status === "trusted" && await replaceContentDocumentIf(path, encoded, () => {
      const current = readAveHomeInputSync(path, { requireRegularFile: true });
      return this.approvals === approvalsBefore && current.status === "trusted" && current.bytes.equals(before.bytes);
    }, 0o600, undefined, commit);
    if (!replaced) throw new Error("Local component receipts changed before removal");

  }
}

export interface ApprovableProjection {
  owner: PluginContributionTrustIdentity;
  approvalDigest: string | null;
}

export interface ProjectionTrust<P extends ApprovableProjection> {
  approve(projection: P, carriedFrom?: string, current?: () => boolean): Promise<void>;
  isApproved(projection: P): boolean;
  record(projection: P): Readonly<PluginContributionTrustRecord> | undefined;
  revoke(projection: P): Promise<void>;
}

/** Carry only matching non-null component digests; revalidate source approvals before publishing and revoke failed candidates. */
export async function carryApprovals<P extends ApprovableProjection>(
  trust: ProjectionTrust<P>,
  previous: readonly P[],
  next: readonly P[],
): Promise<Array<{ from: P; to: P }>> {
  const carried: Array<{ from: P; to: P }> = [];
  try {
    for (const to of next) {
      if (to.approvalDigest === null || trust.isApproved(to)) continue;
      const from = previous.find((item) => item.owner.pluginId === to.owner.pluginId && item.owner.localId === to.owner.localId);
      if (!from) continue;
      const record = trust.record(from);
      if (!record || record.approvalDigest === null || record.approvalDigest !== to.approvalDigest) continue;
      await trust.approve(to, from.owner.generationId, () => trust.record(from)?.approvalDigest === to.approvalDigest);
      carried.push({ from, to });
    }
    return carried;
  } catch (error) {
    const failures: unknown[] = [error];
    for (const { to } of carried.reverse()) {
      try { await trust.revoke(to); } catch (cleanup) { failures.push(cleanup); }
    }
    if (failures.length > 1) throw new AggregateError(failures, "Could not roll back carried plugin approvals");
    throw error;
  }
}

/** Recheck source approval and digest under publication serialization so concurrent revocation cannot be undone. */
export function assertCarriedApprovalsHold<P extends ApprovableProjection>(
  trust: Pick<ProjectionTrust<P>, "record">,
  carried: ReadonlyArray<{ from: P; to: P }>,
): void {
  for (const { from, to } of carried) {
    const record = trust.record(from);
    if (!record || record.approvalDigest !== to.approvalDigest) {
      throw new CarriedApprovalWithdrawnError(to.owner.pluginId, to.owner.localId);
    }
  }
}

/** Withdrawn source consent aborts publication and requires a new update review. */
export class CarriedApprovalWithdrawnError extends Error {
  constructor(readonly pluginId: string, readonly localId: string) {
    super(`the approval of ${pluginId}:${localId} was withdrawn while its update was prepared`);
    this.name = "CarriedApprovalWithdrawnError";
  }
}

/** Installed approval must match the exact generation and digest the user reviewed. */
export class ContributionTrustReviewStaleError extends Error {
  constructor(readonly pluginId: string, readonly localId: string) {
    super(`${pluginId}:${localId} changed since it was reviewed`);
    this.name = "ContributionTrustReviewStaleError";
  }
}
