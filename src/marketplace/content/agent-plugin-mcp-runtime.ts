import { createSerialQueue } from "../../lib/serial-queue.js";
import type { AgentPluginMcpDiagnostic } from "../../shared/agent-plugin-mcp-diagnostic.js";
import { WindowsAveHomeDaclRefusedError } from "../../shared/ave-home.js";
import { randomUUID } from "node:crypto";
import { openFeatureNamespace } from "../../main/storage/feature-namespace.js";
import { agentPluginDataDir } from "./agent-plugin-data.js";
import { readPortableMcpSubjects } from "../../mcp/portable-mcp.js";
import { withWindowsPathInspection } from "../../shared/windows-boot-path-facts.js";
import { resolveRuntimeMcp } from "../../mcp/agent-plugin-mcp.js";
import type { McpManager } from "../../mcp/mcp-manager.js";
import { PluginMcpTrustStore, type PreparedPluginMcpProjection } from "../../mcp/plugin-mcp-projection.js";
import { agentPluginComponentDigests } from "../../plugins/contribution-approval-digest.js";
import { assertCarriedApprovalsHold, carryApprovals, contributionTrustPath, type LocalReceiptSelector } from "../../plugins/plugin-contribution-trust.js";
import { bundledCredentialDeclaration } from "../../mcp/bundled-credential.js";
import type { McpComponentConsent } from "../../shared/git-marketplace.js";
import type { PackageGenerationLease, PackageGenerationLeases } from "../../plugins/package-generation-leases.js";
import { createLogger } from "../../lib/logger.js";
import { errorMessage } from "../../shared/error-message.js";
import type { InstalledAgentPluginRuntime } from "./service.js";
import { LOCAL_AGENT_PLUGIN_OWNER_PREFIX } from "./local-content-origin.js";
import { commitContentProjections, type ContentProjectionCommit } from "./projection-turn.js";

const log = createLogger("agent-plugin-mcp-runtime");

type BundledManager = Pick<McpManager,
  | "prepareBundledGeneration"
  | "reconnectLocalBundledServer"
  | "revokeLocalBundledServer"
  | "assertBundledGenerationAdmitted"
  | "publishBundledGeneration"
  | "discardBundledGeneration"
  | "disconnectBundledGeneration"
  | "stageBundledCredentialDrop"
  | "getBundledGenerationDegraded"
>;

interface ActivePackage {
  version: string;
  generationId: string;
  dir: string;
  activationId: string;
  credentialDeclarations: Readonly<Record<string, string>>;
  projections: readonly PreparedPluginMcpProjection[];
  diagnostics: readonly AgentPluginMcpDiagnostic[];
}

/** Retired activations reject new leases and disconnect only after existing calls drain. */
interface ActivationLeases {
  name: string;
  leases: number;
  retired: boolean;
  drained: Array<() => void>;
  projections: readonly PreparedPluginMcpProjection[];
  disconnecting?: Promise<void>;
}

function credentialDeclarations(item: InstalledAgentPluginRuntime): Record<string, string> {
  const definitions = item.localExecution && agentPluginComponentDigests(item.content.components, item.content.files, !!item.localExecution).mcpServers;
  return Object.fromEntries(Object.entries(item.content.components.mcpServers)
    .filter(([, server]) => server.auth === "api-key")
    .map(([name, server]) => [name, bundledCredentialDeclaration(server, definitions ? definitions[name] ?? undefined : undefined)]));
}

export interface AgentPluginMcpRuntimeOptions {
  trust?: PluginMcpTrustStore;
  local?: true;
  onConnectionChanged?: () => void;
  dataDirForPackage?: (name: string) => Promise<string>;
}

/** Calls lease the exact published activation; updates retire old servers only after their calls drain. */
export class AgentPluginMcpRuntime {
  private readonly ownerPrefix: string;
  private active = new Map<string, ActivePackage>();
  private readonly activations = new Map<string, ActivationLeases>();
  private trust: PluginMcpTrustStore | undefined;
  private readonly queue = createSerialQueue();
  private queued = 0;

  constructor(private readonly manager: BundledManager, generations: Pick<PackageGenerationLeases, "registerPackageGenerationSource">, private readonly options: AgentPluginMcpRuntimeOptions = {}) {
    this.trust = options.trust;
    this.ownerPrefix = options.local ? LOCAL_AGENT_PLUGIN_OWNER_PREFIX : "agent-plugin/";
    generations.registerPackageGenerationSource(this.ownerPrefix, (pluginId, activationId) => this.leaseExact(pluginId, activationId));
  }

  /** A lease on the exact activation; none for one that is retired or never published here. */
  private leaseExact(pluginId: string, activationId: string): PackageGenerationLease | undefined {
    const record = this.activations.get(activationId);
    if (!record || record.retired || `${this.ownerPrefix}${record.name}` !== pluginId) return undefined;
    record.leases += 1;
    let released = false;
    return {
      release: () => {
        if (released) return;
        released = true;
        record.leases -= 1;
        if (record.leases === 0) for (const done of record.drained.splice(0)) done();
      },
    };
  }

  waitForDrain(activationId: string): Promise<void> {
    const record = this.activations.get(activationId);
    if (!record || record.leases === 0) return Promise.resolve();
    return new Promise<void>((resolve) => record.drained.push(resolve));
  }

  hasCallsInFlight(name: string): boolean {
    const current = this.active.get(name);
    return current !== undefined && (this.activations.get(current.activationId)?.leases ?? 0) > 0;
  }

  async approvedDisconnectedServers(name: string, connected: ReadonlySet<string>): Promise<readonly PreparedPluginMcpProjection[]> {
    const disconnected = this.active.get(name)?.projections.filter(({ serverId }) => !connected.has(serverId));
    if (!disconnected?.length) return [];
    const trust = await this.trustStore();
    return disconnected.filter((projection) => trust.isApproved(projection));
  }

  degraded(name: string) {
    const active = this.active.get(name);
    return active ? this.manager.getBundledGenerationDegraded(this.ownerPrefix + name, active.activationId) : [];
  }

  diagnostics(name: string, generationId: string): readonly AgentPluginMcpDiagnostic[] {
    const active = this.active.get(name);
    if (!active || active.generationId !== generationId) return [];
    const subjects = new Map(active.projections.map(({ owner }) => [owner.localId, owner.diagnosticSubject]));
    return [...active.diagnostics, ...this.degraded(name).map(({ localId, code, blocked }): AgentPluginMcpDiagnostic => {
      const subject = subjects.get(localId);
      if (subject === undefined) throw new Error("MCP connection status has no active diagnostic subject");
      return { packageName: name, subject, stage: "connection",
        reason: code, severity: "warning", ...(blocked ? { blocked } : {}) };
    })];
  }

  /** Approval digests are null when legacy approvals cannot be matched to running bytes. */
  async approvals(name: string): Promise<Array<{ name: string; approvalDigest: string | null; approved: boolean; recordDigest: string | null }>> {
    const current = this.active.get(name);
    if (!current) return [];
    const trust = await this.trustStore();
    return current.projections.map((projection) => {
      const record = trust.record(projection);
      return { name: projection.owner.localId, approvalDigest: projection.approvalDigest, approved: record !== undefined, recordDigest: record?.approvalDigest ?? null };
    });
  }

  private async trustStore(): Promise<PluginMcpTrustStore> {
    if (this.trust) return this.trust;
    const path = await contributionTrustPath("mcpServer", this.options.local);
    this.trust ??= new PluginMcpTrustStore(path);
    return this.trust;
  }

  async reconcileLocalReceipts(keep: LocalReceiptSelector): Promise<void> {
    if (!this.options.local) throw new Error("Receipt reconciliation requires a local trust store");
    const trust = await this.trustStore();
    await trust.reconcileLocalReceipts((receipt) => receipt.pluginId.startsWith(this.ownerPrefix)
      && keep({ ...receipt, pluginId: receipt.pluginId.slice(this.ownerPrefix.length) }));
  }

  async revokeLocal(name: string, localId: string): Promise<void> {
    await this.serialize(async () => {
      const projection = this.active.get(name)?.projections.find(({ owner }) => owner.localId === localId);
      if (!projection?.owner.localExecution) throw new Error("Local MCP server is unavailable");
      const trust = await this.trustStore();
      await trust.revoke(projection);
      await this.manager.revokeLocalBundledServer(projection);
    });
  }

  private async dataDir(name: string): Promise<string> {
    if (this.options.local && !this.options.dataDirForPackage) {
      return openFeatureNamespace("plugins", undefined, { role: "authority" }).childDir(`local-data/${name}`);
    }
    return agentPluginDataDir(name, this.options.dataDirForPackage);
  }

  private serialize<T>(work: () => Promise<T>): Promise<T> {
    this.queued += 1;
    return this.queue(async () => {
      try {
        return await work();
      } finally {
        this.queued -= 1;
      }
    });
  }

  /** Close admission, wait for the calls in flight, then disconnect: the activation's servers stop only once unused. */
  private async retire(name: string, activationId: string): Promise<void> {
    const record = this.activations.get(activationId);
    if (record) record.retired = true;
    await this.waitForDrain(activationId);
    await this.disconnect(name, activationId, record);

    if (this.options.local && record && this.active.get(name)?.generationId !== record.projections[0]?.owner.generationId) {
      const trust = await this.trustStore();
      for (const projection of record.projections) trust.forgetLocalGeneration(projection);
    }
    this.activations.delete(activationId);
  }

  private disconnect(name: string, activationId: string, record?: ActivationLeases): Promise<void> {
    if (!record) return this.manager.disconnectBundledGeneration(this.ownerPrefix + name, activationId);
    record.disconnecting ??= this.manager.disconnectBundledGeneration(this.ownerPrefix + name, activationId);
    return record.disconnecting;
  }

  private async removeOne(name: string, revoke = false): Promise<void> {
    const previous = this.active.get(name);
    if (!previous) return;
    this.active.delete(name);
    if (revoke) {
      const retiring = [...this.activations].filter(([, record]) => record.name === name);
      for (const [, record] of retiring) record.retired = true;
      await Promise.all(retiring.map(([activationId, record]) => this.disconnect(name, activationId, record)));
    }
    await this.retire(name, previous.activationId);
  }

  private async stageChangedCredentials(name: string, previous: ActivePackage | undefined, next: Readonly<Record<string, string>>, serverNames: readonly string[]): Promise<() => Promise<void>> {
    const restores: Array<() => Promise<void>> = [];
    const restore = async () => {
      const results = await Promise.allSettled(restores.reverse().map((run) => run()));
      const failures = results.filter((result): result is PromiseRejectedResult => result.status === "rejected");
      if (failures.length > 0) throw new AggregateError(failures.map((result) => result.reason), "bundled credential rollback failed");
    };
    try {
      for (const serverName of new Set([...Object.keys(previous?.credentialDeclarations ?? {}), ...serverNames])) {
        const declaration = Object.hasOwn(next, serverName) ? next[serverName] : undefined;
        restores.push(await this.manager.stageBundledCredentialDrop({ kind: this.options.local ? "local-agent-plugin" : "agent-plugin", name }, serverName, declaration));
      }
    } catch (error) {
      try { await restore(); }
      catch (restoreError) { throw new AggregateError([error, restoreError], "bundled credential staging rollback failed"); }
      throw error;
    }
    return restore;
  }

  /** Publication resolves first; retired resolves after the predecessor drains and disconnects. */
  private async publishOne(item: InstalledAgentPluginRuntime, consents: readonly McpComponentConsent[] = [], force = false, commit?: ContentProjectionCommit, stageCredentials = commit === undefined, options?: { deferConnections?: boolean; signal?: AbortSignal; reconnectServer?: string }): Promise<{ retired: Promise<void> }> {
    const { deferConnections, signal, reconnectServer } = options ?? {};
    const pluginId = `${this.ownerPrefix}${item.name}`;
    const previous = this.active.get(item.name);
    const nextCredentials = credentialDeclarations(item);
    const selected = new Set<string>();
    for (const consent of consents) {
      const server = Object.hasOwn(item.content.components.mcpServers, consent.name)
        ? item.content.components.mcpServers[consent.name] : undefined;
      if (!server || server.digest !== consent.digest || selected.has(consent.name)) {
        throw new Error(`agent plugin ${item.name} MCP consent does not match the installed component ${consent.name}`);
      }
      selected.add(consent.name);
    }
    const serverIds = Object.keys(item.content.components.mcpServers);
    if (serverIds.length === 0) {
      if (commit && !stageCredentials) return this.prepareRemoval(item.name, commit);
      const restoreCredentials = await this.stageChangedCredentials(item.name, previous, nextCredentials, []);
      const publish = () => {
        if (!previous) return;
        this.active.delete(item.name);
        const record = this.activations.get(previous.activationId);
        if (record) record.retired = true;
      };
      try {
        if (commit) await commit({ validate() {}, publish });
        else publish();
      } catch (error) {
        await restoreCredentials();
        throw error;
      }
      if (!previous) return { retired: Promise.resolve() };
      const retired = this.retire(item.name, previous.activationId).catch(async (error: unknown) => {
        await restoreCredentials();
        throw error;
      });
      return { retired };
    }
    const sameGeneration = previous?.version === item.version && previous.generationId === item.generationId && previous.dir === item.dir;
    if (!force && consents.length === 0 && sameGeneration) {
      await commit?.();
      return { retired: Promise.resolve() };
    }
    const activationId = force && sameGeneration ? previous.activationId : randomUUID();
    const dataDir = await this.dataDir(item.name);
    const { projections, diagnostics } = await withWindowsPathInspection(() => resolveRuntimeMcp(item.content.components.mcpServers, {
      packageName: item.name,
      localExecution: item.localExecution,
      version: item.version,
      generationRoot: item.dir,
      dataDir,
      activationId,
      generationId: item.generationId,
      publisher: item.publisher,
      files: item.content.files,
      diagnosticSubjects: item.content.mcpSubjects === undefined
        ? readPortableMcpSubjects(item.content.files.find(({ path }) => path === "mcp.json")?.data)
        : new Map(Object.entries(item.content.mcpSubjects)),
      approvalDigests: agentPluginComponentDigests(item.content.components, item.content.files, !!item.localExecution).mcpServers,
    }), { signal });
    if (!deferConnections) {
      for (const diagnostic of diagnostics) log.warn(diagnostic, "Agent plugin MCP preparation refused");
    }
    if (reconnectServer !== undefined && !projections.some(({ owner }) => owner.localId === reconnectServer)) {
      throw new Error("MCP server preparation was refused");
    }
    const trust = await this.trustStore();
    // Bind legacy approvals to the exact running generation bytes.
    for (const projection of projections) await trust.recordDigest(projection);
    const newApprovals = projections.filter((projection) => selected.has(projection.owner.localId) && !trust.isApproved(projection));
    // Reload prepares declaration-bound connections while leaving stored credentials intact.
    const restoreCredentials = stageCredentials
      ? await this.stageChangedCredentials(item.name, previous, nextCredentials, serverIds)
      : undefined;
    const replacing = previous !== undefined && previous.activationId !== activationId;
    const leases = this.activations.get(activationId) ?? { name: item.name, leases: 0, retired: false, drained: [], projections };
    this.activations.set(activationId, leases);
    const status: AgentPluginMcpDiagnostic[] = [...diagnostics];
    if (deferConnections) {
      status.push(...projections.map(({ owner }): AgentPluginMcpDiagnostic => {
        if (owner.diagnosticSubject === undefined) throw new Error("Portable MCP projection has no diagnostic subject");
        return { packageName: item.name, subject: owner.diagnosticSubject, stage: "connection",
          reason: "connection-deferred", severity: "warning" };
      }));
    }
    const selectActivation = () => {
      leases.projections = projections;
      this.active.set(item.name, { version: item.version, generationId: item.generationId, dir: item.dir,
        activationId, credentialDeclarations: nextCredentials, projections, diagnostics: status });
    };
    try {
      for (const projection of newApprovals) await trust.approve(projection);
      // Carry approval only for identical active-generation server bytes.
      const carried = this.options.local ? [] : await carryApprovals(trust, previous?.projections ?? [], projections);
      for (const { to } of carried) newApprovals.push(to);
      const prepared = await this.manager.prepareBundledGeneration(
        { pluginId, generationId: activationId }, deferConnections ? [] : projections, trust, {
          isGenerationCurrent: () => this.active.get(item.name)?.activationId === activationId,
          onPendingStartChanged: this.options.onConnectionChanged,
          ...(item.localExecution ? {
            signal, retryLocalStart: (projection, turnSignal, assertTakeoverCurrent) =>
              this.retryLocalStart(item.name, projection, turnSignal, assertTakeoverCurrent),
          } : {}),
        },
      );
      try {
        // Revalidate carried approval before changing the active generation.
        const validate = () => {
          assertCarriedApprovalsHold(trust, carried);
          if (this.active.get(item.name) !== previous) throw new Error(`agent plugin ${item.name} changed generation while it was prepared`);
        };
        if (commit) {
          await commit({
            validate: () => { validate(); this.manager.assertBundledGenerationAdmitted(prepared); },
            publish: () => {
              this.manager.publishBundledGeneration(prepared);
              const retiring = replacing ? this.activations.get(previous.activationId) : undefined;
              if (retiring) retiring.retired = true;
              selectActivation();
            },
          });
        } else {
          validate();
          if (replacing) this.activations.get(previous.activationId)!.retired = true;
          this.manager.publishBundledGeneration(prepared);
        }
      } catch (error) {
        if (replacing) {
          const record = this.activations.get(previous.activationId);
          if (record) record.retired = false;
        }
        await this.manager.discardBundledGeneration(prepared);
        throw error;
      }
    } catch (error) {
      if (activationId !== previous?.activationId) this.activations.delete(activationId);
      const rollbackErrors: unknown[] = [];
      for (const projection of newApprovals) {
        try { await trust.rollbackApproval(projection); } catch (rollbackError) { rollbackErrors.push(rollbackError); }
      }
      try { await restoreCredentials?.(); } catch (rollbackError) { rollbackErrors.push(rollbackError); }
      if (rollbackErrors.length > 0) {
        if (!(error instanceof WindowsAveHomeDaclRefusedError)) {
          throw new AggregateError([error, ...rollbackErrors], "agent plugin MCP activation rollback failed");
        }
        log.warn({ errors: rollbackErrors.length }, "MCP activation could not finish rollback after home permissions refusal");
      }
      throw error;
    }
    if (deferConnections) {
      void this.serialize(async () => {
        const active = this.active.get(item.name);
        if (active?.activationId !== activationId) return;
        try {
          await this.publishOne(item, [], true, undefined, false);
        } catch {
          active.diagnostics = active.diagnostics.map((diagnostic): AgentPluginMcpDiagnostic => {
            if (diagnostic.stage !== "connection" || diagnostic.reason !== "connection-deferred") return diagnostic;
            const failed = { ...diagnostic, reason: "connection-check-failed" } as const;
            log.warn(failed, "Agent plugin MCP connection checks failed");
            return failed;
          });
        }
        this.options.onConnectionChanged?.();
      }).catch(() => log.warn("Could not notify listeners of MCP connection changes"));
    }
    if (!commit) {
      selectActivation();
    }
    return { retired: replacing ? this.retire(item.name, previous.activationId) : Promise.resolve() };
  }

  /** Publish inside the store transaction so refusal rolls back the ledger; retirement waits for draining. */
  async activate(item: InstalledAgentPluginRuntime, consents: readonly McpComponentConsent[] = [], commit?: ContentProjectionCommit, options?: { deferConnections?: boolean; signal?: AbortSignal; restoreApprovals?: boolean }): Promise<{ retired: Promise<void> }> {
    const stageCredentials = commit === undefined || item.localExecution !== undefined;
    return this.serialize(() => this.publishOne(item, consents, options?.restoreApprovals, commit, stageCredentials, options));
  }

  private async prepareRemoval(name: string, commit: ContentProjectionCommit): Promise<{ retired: Promise<void> }> {
    const previous = this.active.get(name);
    const trust = await this.trustStore();
    const forgetAccess = () => { if (!this.options.local) trust.clearAccess(this.ownerPrefix + name); };
    if (!previous) {
      await commit();
      forgetAccess();
      return { retired: Promise.resolve() };
    }
    const prepared = await this.manager.prepareBundledGeneration(
      { pluginId: this.ownerPrefix + name, generationId: randomUUID() }, [], trust,
    );
    try {
      await commit({
        validate: () => this.manager.assertBundledGenerationAdmitted(prepared),
        publish: () => {
          this.manager.publishBundledGeneration(prepared);
          const leases = this.activations.get(previous.activationId);
          if (leases) leases.retired = true;
          this.active.delete(name);
        },
      });
    } catch (error) {
      await this.manager.discardBundledGeneration(prepared);
      throw error;
    }
    forgetAccess();
    return { retired: this.retire(name, previous.activationId) };
  }

  async deactivate(name: string, commit?: ContentProjectionCommit): Promise<void | { retired: Promise<void> }> {
    return this.serialize(async () => commit ? this.prepareRemoval(name, commit) : this.removeOne(name));
  }

  async deactivateLocal(name: string, revoke: boolean): Promise<void> {
    await this.serialize(() => this.removeOne(name, revoke));
  }

  private async retryLocalStart(name: string, projection: PreparedPluginMcpProjection, signal?: AbortSignal,
    assertTakeoverCurrent?: () => void): Promise<boolean> {
    signal?.throwIfAborted();
    // An attended turn may be the lease a queued Reload is waiting for.
    if (this.queued > 0) return false;
    await this.reconnectLocal(name, projection.owner.localId, projection.serverId, signal, assertTakeoverCurrent);
    return true;
  }

  async reconnectLocal(name: string, server: string, expectedServerId?: string, signal?: AbortSignal,
    assertTakeoverCurrent?: () => void): Promise<void> {
    await this.serialize(async () => {
      signal?.throwIfAborted();
      const projection = this.active.get(name)?.projections.find(({ owner }) => owner.localId === server);
      if (!projection || (expectedServerId !== undefined && projection.serverId !== expectedServerId)) {
        throw new Error("Local MCP generation changed; reload local content");
      }
      await this.manager.reconnectLocalBundledServer(projection, await this.trustStore(),
        (next, turnSignal, assertRetryCurrent) => this.retryLocalStart(name, next, turnSignal, assertRetryCurrent),
        signal, assertTakeoverCurrent);
    });
  }

  async reconnect(item: InstalledAgentPluginRuntime, server?: string): Promise<void> {
    await this.serialize(async () => {
      this.reportRetirement(item.name, (await this.publishOne(item, [], true, undefined, true, { reconnectServer: server })).retired);
    });
  }

  private reportRetirement(name: string, retired: Promise<void>): void {
    retired.catch((error: unknown) => log.warn({ name, err: errorMessage(error) }, "agent plugin MCP predecessor retirement failed"));
  }

  async sync(packages: readonly InstalledAgentPluginRuntime[], commit?: ContentProjectionCommit): Promise<void> {
    await this.serialize(async () => {
      if (commit) {
        const names = new Set(packages.map((item) => item.name));
        const preparations = packages.map((item) => async (publish: ContentProjectionCommit) => {
          this.reportRetirement(item.name, (await this.publishOne(item, [], false, publish)).retired);
        });
        for (const name of this.active.keys()) {
          if (names.has(name)) continue;
          preparations.push(async (publish) => {
            this.reportRetirement(name, (await this.prepareRemoval(name, publish)).retired);
          });
        }
        await commitContentProjections(preparations, commit);
        return;
      }
      const desired = new Set<string>();
      for (const item of packages) {
        if (Object.keys(item.content.components.mcpServers).length > 0) desired.add(item.name);
        this.reportRetirement(item.name, (await this.publishOne(item)).retired);
      }
      for (const name of this.active.keys()) {
        if (desired.has(name)) continue;
        await this.removeOne(name);
      }
    });
  }
}
