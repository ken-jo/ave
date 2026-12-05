import { isPluginWorkerConfinementActive } from "../../permissions/asrt-sandbox.js";
import { isMxcExtensionBackendSelected } from "../../sandbox/wrap-bundled-command.js";
import type { StudioLocalPreview } from "../../shared/plugin-studio.js";
import { randomUUID } from "node:crypto";
import type { ConversationActivityCoordinator } from "../../engine/conversation-activity-coordinator.js";
import type { ScriptHookManager } from "../../hooks/script-hook-manager.js";
import { createLogger } from "../../lib/logger.js";
import { BundledMcpCleanupError, type McpManager } from "../../mcp/mcp-manager.js";
import { agentPluginComponentDigests } from "../../plugins/contribution-approval-digest.js";
import { canonicalStringify } from "../../shared/canonical-json.js";
import { projectRootEquals } from "../../shared/project-identity.js";
import type { LocalContributionReceipt } from "../../plugins/plugin-contribution-trust.js";
import type { HookComponentConsent, McpComponentConsent } from "../../shared/git-marketplace.js";
import type { LocalApprovedComponent, LocalExecutionReview } from "../../shared/plugin-studio.js";
import { AgentPluginHookRuntime } from "./agent-plugin-hook-runtime.js";
import { AgentPluginMcpRuntime } from "./agent-plugin-mcp-runtime.js";
import { stageLocalGeneration, type LocalGeneration } from "./local-generation.js";
import { LOCAL_AGENT_PLUGIN_OWNER_PREFIX, publishWithLocalPolicy } from "./local-content-origin.js";
import { commitContentProjections, type ContentProjectionCommit } from "./projection-turn.js";
import type { InstalledAgentPluginRuntime, LocalExecutionAuthority } from "./service.js";

const log = createLogger("local-execution");

function candidateCleanupUnverified(error: unknown): boolean {
  return error instanceof BundledMcpCleanupError ||
    (error instanceof AggregateError && error.errors.some(candidateCleanupUnverified));
}

export interface LocalExecutionCandidate extends Omit<InstalledAgentPluginRuntime, "dir" | "generationId"> {
  source: Omit<LocalExecutionAuthority, "assertStart" | "assertReconnect" | "componentDir" | "componentLaunchEvidence" | "signal" | "launchReason">;
  path: string;
}

export function localHookConfinement(): StudioLocalPreview["hookConfinement"] {
  return isPluginWorkerConfinementActive() || (process.platform !== "win32" && isMxcExtensionBackendSelected())
    ? process.platform === "win32" ? "unavailable" : "sandboxed" : "user-permissions";
}

interface LocalActivation {
  candidate: LocalExecutionCandidate;
  generation: LocalGeneration;
  definition: string;
  item: InstalledAgentPluginRuntime & { localExecution: LocalExecutionAuthority };
  revoked: AbortController;
  retirements: Promise<void>[];
  approvedComponents: LocalApprovedComponent[];
  review?: LocalExecutionReview;
  approvalInterrupted?: boolean;
}

// A failed capture leaves that package unobserved. An observed absence removes its receipts.
type ObservedContent = LocalExecutionCandidate["content"] | "unobserved" | undefined;

type Activity = Pick<ConversationActivityCoordinator, "isBusy" | "onIdle">;

export class LocalExecution {
  private readonly mcp: AgentPluginMcpRuntime;
  private readonly hooks: AgentPluginHookRuntime;
  private readonly active = new Map<string, LocalActivation>();
  private readonly staging = new Map<LocalActivation, Promise<void>>();
  private readonly retiring = new Map<LocalActivation, Promise<void>>();
  private readonly removals = new Map<string, Promise<void>>();

  constructor(private readonly manager: McpManager, hooks: ScriptHookManager, private readonly activity: Activity, private readonly workspace: () => string | undefined) {
    this.mcp = new AgentPluginMcpRuntime(manager, { local: true });
    this.hooks = new AgentPluginHookRuntime(hooks, { local: true });
    manager.registerBundledCredentialSource("local-agent-plugin", {
      installedPackages: async () => undefined,
      list: () => [...this.active.values()].flatMap(({ candidate }) => {
        if (!candidate.source.isCurrent(this.workspace())) return [];
        const { components, files } = candidate.content;
        const digests = agentPluginComponentDigests(components, files, true).mcpServers;
        return Object.entries(components.mcpServers).flatMap(([serverName, server]) => {
          const credentialDefinition = digests[serverName];
          return credentialDefinition ? [{ ...server, credentialDefinition, packageName: candidate.name, serverName }] : [];
        });
      }),
      reconnect: async (name, server) => {
        const active = this.active.get(name);
        if (!active?.item.localExecution?.isCurrent(this.workspace())) throw new Error("Local MCP source is unavailable");
        await this.mcp.reconnectLocal(name, server);
      },
    });
  }

  reviews(sourceId: string): LocalExecutionReview[] {
    return [...this.active.values()].flatMap(({ candidate, review }) => candidate.source.sourceId === sourceId && review ? [review] : []);
  }

  approvedComponents(sourceId: string): LocalApprovedComponent[] {
    return [...this.active.values()].flatMap(({ candidate, approvedComponents }) =>
      candidate.source.sourceId === sourceId ? approvedComponents : []);
  }

  warning(sourceId: string): string | undefined {
    const warnings: string[] = [];
    for (const { candidate } of this.active.values()) {
      if (candidate.source.sourceId !== sourceId) continue;
      for (const { localId, message } of this.mcp.degraded(candidate.name)) warnings.push(`${localId}: ${message}`);
      const digests = agentPluginComponentDigests(candidate.content.components, candidate.content.files, true);
      const components = [...digests.wholePackageMcp, ...digests.wholePackageHooks.map((index) => `hook ${index + 1}`)];
      if (components.length) warnings.push(`Static dependencies could not be verified for ${components.join(", ")}. Approval covers the entire package.`);
    }
    return warnings.join(" ") || undefined;
  }

  invalidateReviews(): void {
    for (const active of this.active.values()) active.review = undefined;
  }

  async replace(candidate: LocalExecutionCandidate, signal: AbortSignal): Promise<void> {
    await this.removals.get(candidate.name);
    signal.throwIfAborted();
    if (!Object.keys(candidate.content.components.mcpServers).length && !candidate.content.components.hooks.length) {
      if (this.active.has(candidate.name)) await this.removeAtIdle(candidate.name, signal);
      return;
    }
    signal.throwIfAborted();
    const { components, files } = candidate.content;
    const digests = agentPluginComponentDigests(components, files, true);
    const { reachableHooks, reachableMcp } = digests;
    const definition = canonicalStringify({
      version: candidate.version,
      hooks: components.hooks.map(({ digest }, index) => [digest, digests.hooks[index]]),
      mcp: Object.fromEntries(Object.entries(components.mcpServers).map(([id, { digest }]) => [id, [digest, digests.mcpServers[id]]])),
    });
    const active = this.active.get(candidate.name);
    if (active?.definition === definition && active.item.localExecution.isCurrent(candidate.source.workspace)
      && candidate.source.isCurrent(candidate.source.workspace)) {
      try {
        active.generation.verify();
      } catch (error) {
        active.revoked.abort(error);
        await this.deactivate(candidate.name);
        signal.throwIfAborted();
      }
      if (!active.revoked.signal.aborted) {
        if (active.approvalInterrupted) {
          active.retirements.push(...await this.publish(active, signal, [], [], () => { active.approvalInterrupted = false; }, true));
        } else {
          await this.retryDisconnectedMcp(active, signal);
        }
        await this.updateReview(active);
        return;
      }
    }
    const componentFiles = new Map([
      ...components.hooks.map((_, index) => [`hook:${index}`, reachableHooks.get(index) ?? null] as const),
      ...Object.keys(components.mcpServers).map((name) => [`mcp:${name}`, reachableMcp.get(name) ?? null] as const),
    ]);
    const commandDefinitions = new Map<string, string | undefined>([
      ...components.hooks.map(({ command }, index) => [`hook:${index}`, command[0]] as const),
      ...Object.entries(components.mcpServers).map(([id, server]) => [`mcp:${id}`, server.transport === "stdio" ? server.command : undefined] as const),
    ]);
    const generation = await stageLocalGeneration(files, componentFiles);
    const revoked = new AbortController();
    let published = false;
    let cleanupUnverified = false;
    const localExecution: LocalExecutionAuthority = {
      ...candidate.source,
      signal: revoked.signal,
      launchReason: "reload",
      componentDir: (kind, id) => generation.componentDir(`${kind}:${id}`),
      componentLaunchEvidence: (kind, id) => {
        const commandDefinition = commandDefinitions.get(`${kind}:${id}`);
        const packageHash = kind === "hook" ? digests.hooks[Number(id)] : digests.mcpServers[id];
        if (!commandDefinition || !packageHash) throw new Error("Local command has no sealed launch definition");
        return Object.freeze({ generation: JSON.stringify([candidate.name, generation.generationId]), commandDefinition,
          packageHash, assertPackageCurrent: localExecution.assertStart });
      },
      isCurrent: (workspace) => !revoked.signal.aborted && candidate.source.isCurrent(workspace),
      assertReconnect: () => {
        if (!candidate.source.isCurrent(this.workspace())) throw new Error("Local MCP source is unavailable in this workspace");
        localExecution.assertStart();
      },
      assertStart: () => {
        if (!published) signal.throwIfAborted();
        revoked.signal.throwIfAborted();
        if (!candidate.source.isCurrent(candidate.source.workspace)) throw new Error("Local execution source is unavailable");
        generation.verify();
      },
    };
    const item = { ...candidate, dir: generation.dir, generationId: generation.generationId, localExecution };
    const next: LocalActivation = { candidate, generation, definition, item, revoked, retirements: [], approvedComponents: [] };
    let previous: LocalActivation | undefined;
    let finishStaging!: () => void;
    const stagingSettled = new Promise<void>((resolve) => { finishStaging = resolve; });
    this.staging.set(next, stagingSettled);
    try {
      const retired = await this.publish(next, signal, [], [], () => {
        previous = this.active.get(candidate.name);
        published = true;
        this.active.set(candidate.name, next);
      });
      if (previous) this.cleanAfter(previous, retired);
      await this.updateReview(next);
    } catch (error) {
      cleanupUnverified = candidateCleanupUnverified(error);
      throw error;
    } finally {
      this.staging.delete(next);
      try {
        if (!published && !cleanupUnverified) await this.discardGeneration(next);
      } finally {
        finishStaging();
      }
    }
  }

  private async retryDisconnectedMcp(active: LocalActivation, signal: AbortSignal): Promise<void> {
    const connected = new Set(this.manager.listServers().filter(({ status }) => status === "connected").map(({ id }) => id));
    const disconnected = await this.mcp.approvedDisconnectedServers(active.candidate.name, connected);
    for (const { owner, serverId } of disconnected) {
      try {
        await this.mcp.reconnectLocal(active.candidate.name, owner.localId, serverId, signal);
      } catch (error) {
        signal.throwIfAborted();
        active.item.localExecution.assertStart();
        if (candidateCleanupUnverified(error)) throw error;
        log.warn({ server: owner.localId }, "Local MCP server is still disconnected");
      }
    }
  }

  async approve(token: string, selected: readonly (McpComponentConsent | HookComponentConsent)[], workspace: string | undefined, signal: AbortSignal): Promise<void> {
    const active = [...this.active.values()].find(({ review }) => review?.previewId === token);
    const review = active?.review;
    if (!active || !review || !active.candidate.source.isCurrent(workspace)) throw new Error("Local component review expired; reload local content");
    active.review = undefined;
    const mcp: McpComponentConsent[] = [];
    const hooks: HookComponentConsent[] = [];
    for (const consent of selected) {
      if ("kind" in consent) {
        if (consent.kind !== "hook" || localHookConfinement() === "unavailable" || !review.pendingHooks.includes(consent.index)
          || review.components.hooks[consent.index]?.digest !== consent.digest) throw new Error("Local hook approval does not match its review");
        hooks.push(consent);
      } else {
        if (!review.pendingMcp.includes(consent.name) || review.components.mcpServers[consent.name]?.digest !== consent.digest) {
          throw new Error("Local MCP approval does not match its review");
        }
        mcp.push(consent);
      }
    }
    try {
      active.retirements.push(...await this.publish(active, signal, mcp, hooks, () => { active.approvalInterrupted = false; }));
    } catch (error) {
      // A failed preparation rolls back live projections while retaining explicit consent.
      active.approvalInterrupted = true;
      throw error;
    } finally {
      if (!signal.aborted) await this.updateReview(active);
    }
  }

  async revokeComponent(pluginId: string, kind: LocalApprovedComponent["kind"], localId: string, workspace?: string): Promise<void> {
    if (!pluginId.startsWith(LOCAL_AGENT_PLUGIN_OWNER_PREFIX)) throw new Error("Local plugin identity is invalid");
    const name = pluginId.slice(LOCAL_AGENT_PLUGIN_OWNER_PREFIX.length);
    const active = this.active.get(name);
    const sourceWorkspace = active?.candidate.source.workspace;
    if (!active || (sourceWorkspace && !projectRootEquals(sourceWorkspace, workspace))) throw new Error("Local component is unavailable");
    try {
      if (kind === "hook") await this.hooks.revokeLocal(name, localId);
      else await this.mcp.revokeLocal(name, localId);
    } finally {
      await this.updateReview(active);
    }
  }

  private async updateReview(active: LocalActivation): Promise<void> {
    const { candidate, item } = active;
    const components = item.content.components;
    const digests = agentPluginComponentDigests(components, item.content.files, true);
    const mcp = await this.mcp.approvals(item.name);
    const hooks = await this.hooks.approvals(item.name);
    const pluginId = LOCAL_AGENT_PLUGIN_OWNER_PREFIX + item.name;
    const packageName = item.localOrigin?.label ?? item.name;
    active.approvedComponents = [
      ...hooks.filter(({ approved }) => approved).map(({ index }): LocalApprovedComponent =>
        ({ pluginId, packageName, kind: "hook", localId: String(index) })),
      ...mcp.filter(({ approved }) => approved).map(({ name }): LocalApprovedComponent =>
        ({ pluginId, packageName, kind: "mcpServer", localId: name })),
    ];
    const pendingMcp = mcp.filter(({ name, approved }) => !approved && digests.mcpServers[name] !== null).map(({ name }) => name);
    const pendingHooks = hooks.filter(({ index, approved }) => !approved && digests.hooks[index] !== null).map(({ index }) => index);
    active.review = pendingMcp.length || pendingHooks.length ? {
      previewId: randomUUID(), name: packageName, path: candidate.path, scope: candidate.source.scope,
      components, pendingMcp, pendingHooks, hookConfinement: localHookConfinement(),
    } : undefined;
  }

  private async publish(
    active: LocalActivation, signal: AbortSignal, mcp: readonly McpComponentConsent[], hooks: readonly HookComponentConsent[], onPublished: () => void,
    restoreApprovals = false,
  ): Promise<Promise<void>[]> {
    const retired: Promise<void>[] = [];
    const base = active.item.localExecution;
    let preparing = true;
    const preparationSignal = AbortSignal.any([signal, base.signal]);
    const localExecution: LocalExecutionAuthority = {
      ...base,
      launchReason: mcp.length || hooks.length ? "component-approval" : "reload",
      assertStart: () => {
        if (preparing) {
          preparationSignal.throwIfAborted();
          if (base.workspace && !base.isCurrent(this.workspace())) throw new Error("Workspace changed during local reload");
        }
        base.assertStart();
      },
    };
    const item = { ...active.item, localExecution };
    const prepare = (commit: ContentProjectionCommit) => async (publication?: Parameters<ContentProjectionCommit>[0]) => {
      signal.throwIfAborted();
      await commit(publication);
    };
    await commitContentProjections([
      async (commit) => { retired.push((await this.hooks.activate(item, hooks, prepare(commit), restoreApprovals)).retired); },
      async (commit) => { retired.push((await this.mcp.activate(item, mcp, prepare(commit), { signal: preparationSignal, restoreApprovals })).retired); },
    ], async (publication) => {
      await this.atIdle(preparationSignal, () => {
        localExecution.assertStart();
        publication?.validate();
        publication?.publish();
        onPublished();
        preparing = false;
      }, localExecution.refreshPolicy);
    });
    return retired;
  }

  private async atIdle(signal: AbortSignal, publish: () => void, refresh?: () => Promise<void>): Promise<void> {
    for (;;) {
      signal.throwIfAborted();
      if (!this.activity.isBusy()) {
        if (!refresh) {
          publish();
          return;
        }
        const published = await publishWithLocalPolicy(refresh, signal, () => {
          if (this.activity.isBusy()) return false;
          publish();
          return true;
        });
        if (published) return;
        continue;
      }
      await new Promise<void>((resolve, reject) => {
        const stop = () => { unsubscribe(); reject(signal.reason); };
        const unsubscribe = this.activity.onIdle(() => {
          unsubscribe();
          signal.removeEventListener("abort", stop);
          resolve();
        });
        signal.addEventListener("abort", stop, { once: true });
      });
    }
  }

  async removeMissing(present: ReadonlySet<string>, workspace: string | undefined, signal: AbortSignal): Promise<void> {
    for (const [name, { candidate }] of this.active) {
      if (present.has(name) || !candidate.source.isCurrent(workspace)) continue;
      await this.removeAtIdle(name, signal);
    }
  }

  private async removeAtIdle(name: string, signal: AbortSignal): Promise<void> {
    if (!this.active.has(name)) return;
    let removed: Promise<void> | undefined;
    await this.atIdle(signal, () => { removed = this.deactivate(name); });
    await removed;
  }

  async reconcileReceipts(observed: (receipt: LocalContributionReceipt) => ObservedContent): Promise<void> {
    const digests = new Map<string, ReturnType<typeof agentPluginComponentDigests>>();
    const keep = (kind: "hooks" | "mcpServers", receipt: LocalContributionReceipt): boolean => {
      const { pluginId, localId, digest } = receipt;
      const content = observed(receipt);
      if (content === "unobserved") return true;
      if (!content || digest === null) return false;
      let current = digests.get(pluginId);
      if (!current) {
        current = agentPluginComponentDigests(content.components, content.files, true);
        digests.set(pluginId, current);
      }
      return (receipt.declarationDigest ?? digest) === (kind === "hooks" ? current.hooks[Number(localId)] : current.mcpServers[localId]);
    };
    await Promise.all([
      this.mcp.reconcileLocalReceipts((receipt) => keep("mcpServers", receipt)),
      this.hooks.reconcileLocalReceipts((receipt) => keep("hooks", receipt)),
    ]);
  }

  retireUnavailable(): void {
    const unavailable = [...this.active.values(), ...this.staging.keys()].filter(({ candidate }) =>
      !candidate.source.isCurrent(candidate.source.workspace));
    for (const { candidate } of unavailable) {
      const { sourceId } = candidate.source;
      // Close admission immediately. Retirement can wait on the start that is refreshing policy.
      void this.withdraw(sourceId, candidate.name).catch((err: unknown) => log.warn({ err }, "Local generation withdrawal failed"));
    }
  }

  async withdraw(sourceId: string, name?: string): Promise<void> {
    const matches = ({ candidate }: LocalActivation) => candidate.source.sourceId === sourceId && (name === undefined || candidate.name === name);
    for (const active of [...this.staging.keys(), ...this.retiring.keys()]) {
      if (matches(active)) active.revoked.abort(new Error("Local execution source is unavailable"));
    }
    const removals: Promise<void>[] = [];
    for (const active of this.active.values()) {
      if (!matches(active)) continue;
      active.revoked.abort(new Error("Local execution source is unavailable"));
      const removed = this.deactivate(active.item.name, true);
      removals.push(removed);
      this.cleanAfter(active, [removed]);
    }
    await Promise.all(removals);
  }

  async close(): Promise<void> {
    const staging = [...this.staging.values()];
    const sourceIds = new Set([...this.active.values(), ...this.staging.keys(), ...this.retiring.keys()].map(({ candidate }) => candidate.source.sourceId));
    const withdrawals = [...sourceIds].map((id) =>
      this.withdraw(id).catch((err: unknown) => log.warn({ err }, "Local generation withdrawal failed")));
    await Promise.all([...withdrawals, ...staging, ...this.retiring.values()]);
  }

  private deactivate(name: string, revoke = false): Promise<void> {
    const active = this.active.get(name);
    if (!active) return Promise.resolve();
    this.active.delete(name);
    const retirement = Promise.all([this.mcp.deactivateLocal(name, revoke), this.hooks.deactivate(name)]).then(() => undefined);
    const removal = retirement.finally(() => this.removals.delete(name));
    this.removals.set(name, removal);
    if (!revoke) this.cleanAfter(active, [retirement]);
    return removal;
  }

  private cleanAfter(active: LocalActivation, retired: readonly Promise<unknown>[]): void {
    // Withdrawal can drain the projections while a published generation is still refreshing its review.
    const removal = Promise.all([...retired, ...active.retirements, this.staging.get(active)]).then(() => this.discardGeneration(active)).catch((error: unknown) => {
      log.warn({ err: error }, "Local generation retirement failed");
    }).finally(() => this.retiring.delete(active));
    this.retiring.set(active, removal);
  }

  private discardGeneration(activation: LocalActivation): Promise<void> {
    return activation.generation.discard(() => !this.staging.has(activation)
      && this.active.get(activation.item.name) !== activation);
  }
}
