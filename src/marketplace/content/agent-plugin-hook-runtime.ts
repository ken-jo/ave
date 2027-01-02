import { createSerialQueue } from "../../lib/serial-queue.js";
import { createHash, randomUUID } from "node:crypto";
import { WindowsAveHomeDaclRefusedError } from "../../shared/ave-home.js";
import { realpathSync } from "node:fs";
import { ScriptHookManager } from "../../hooks/script-hook-manager.js";
import { changedExtensionText, createApprovedFolderCheck, PluginHookTrustStore, type PreparedPluginHookProjection } from "../../hooks/plugin-hook-projection.js";
import { resolveBundledArgv } from "../../plugins/resolve-bundled-argv.js";
import { agentPluginComponentDigests } from "../../plugins/contribution-approval-digest.js";
import { assertCarriedApprovalsHold, carryApprovals, contributionTrustPath, type LocalReceiptSelector } from "../../plugins/plugin-contribution-trust.js";
import { openFeatureNamespace } from "../../main/storage/feature-namespace.js";
import { agentPluginDataDir } from "./agent-plugin-data.js";
import type { PackageGenerationLeases } from "../../plugins/package-generation-leases.js";
import { hashHookCommandFiles } from "../../hooks/hook-config-trust.js";
import type { HookComponentConsent } from "../../shared/git-marketplace.js";
import type { InstalledAgentPluginRuntime } from "./service.js";
import { commitContentProjections, type ContentProjectionCommit } from "./projection-turn.js";
import { LOCAL_AGENT_PLUGIN_OWNER_PREFIX } from "./local-content-origin.js";

interface ActiveHooks {
  item: InstalledAgentPluginRuntime;
  activationId: string;
  projections: readonly PreparedPluginHookProjection[];
  leases: number;
  drained: Array<() => void>;
}

/** Rollback runs inside the transaction; retirement waits for the predecessor to drain. */
export interface HookActivation {
  rollback(): Promise<void>;
  retired: Promise<void>;
}

export interface AgentPluginHookRuntimeOptions {
  trust?: PluginHookTrustStore;
  local?: true;
  dataDirForPackage?: (name: string) => Promise<string>;
}

export class AgentPluginHookRuntime {
  private readonly ownerPrefix: string;
  private readonly active = new Map<string, ActiveHooks>();
  private trust: PluginHookTrustStore | undefined;
  private readonly serialize = createSerialQueue();

  constructor(private readonly manager: ScriptHookManager, generations: Pick<PackageGenerationLeases, "registerPackageGenerationSource">, private readonly options: AgentPluginHookRuntimeOptions = {}) {
    this.trust = options.trust;
    this.ownerPrefix = options.local ? LOCAL_AGENT_PLUGIN_OWNER_PREFIX : "agent-plugin/";
    generations.registerPackageGenerationSource(this.ownerPrefix, (pluginId, activationId) => {
      const name = pluginId.slice(this.ownerPrefix.length);
      const current = this.active.get(name);
      if (!current || current.activationId !== activationId) return undefined;
      current.leases += 1;
      let released = false;
      return { release: () => {
        if (released) return;
        released = true;
        current.leases -= 1;
        if (current.leases === 0) for (const done of current.drained.splice(0)) done();
      } };
    });
  }

  private async trustStore(): Promise<PluginHookTrustStore> {
    if (this.trust) return this.trust;
    const path = await contributionTrustPath("hook", this.options.local);
    this.trust ??= new PluginHookTrustStore(path);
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
      const current = this.active.get(name);
      const projection = current?.projections.find(({ owner }) => owner.localId === localId);
      if (!current || !projection?.owner.localExecution) throw new Error("Local hook is unavailable");
      const trust = await this.trustStore();
      await trust.revoke(projection);
      this.manager.publishPluginGeneration(current.projections, trust);
    });
  }

  private async dataDir(name: string): Promise<string> {
    if (this.options.local && !this.options.dataDirForPackage) {
      return openFeatureNamespace("plugins", undefined, { role: "authority" }).childDir(`local-data/${name}`);
    }
    return agentPluginDataDir(name, this.options.dataDirForPackage);
  }

  private async waitForDrain(record: ActiveHooks): Promise<void> {
    if (record.leases !== 0) await new Promise<void>((resolve) => record.drained.push(resolve));
    if (this.options.local && this.active.get(record.item.name)?.item.generationId !== record.item.generationId) {
      const trust = await this.trustStore();
      for (const projection of record.projections) trust.forgetLocalGeneration(projection);
    }
  }

  private async removeOne(name: string): Promise<void> {
    const old = this.active.get(name);
    if (!old) return;
    this.manager.removePluginGeneration(`${this.ownerPrefix}${name}`, old.activationId);
    this.active.delete(name);
    await this.waitForDrain(old);
  }

  private async restore(record: ActiveHooks): Promise<void> {
    const trust = await this.trustStore();
    const publication = this.manager.preparePluginGeneration(record.projections, trust,
      { pluginId: `${this.ownerPrefix}${record.item.name}`, generationId: record.activationId });
    this.active.set(record.item.name, record);
    publication.publish();
  }

  async approvals(name: string): Promise<Array<{ index: number; approvalDigest: string | null; approved: boolean; recordDigest: string | null }>> {
    const current = this.active.get(name);
    if (!current) return [];
    const trust = await this.trustStore();
    return current.projections.map((projection) => {
      const record = trust.record(projection);
      return { index: Number(projection.owner.localId), approvalDigest: projection.packageDigest, approved: record !== undefined, recordDigest: record?.approvalDigest ?? null };
    });
  }

  hasCallsInFlight(name: string): boolean {
    return (this.active.get(name)?.leases ?? 0) > 0;
  }

  private async projections(item: InstalledAgentPluginRuntime, activationId: string): Promise<PreparedPluginHookProjection[]> {
    const dataDir = await this.dataDir(item.name);
    const pluginId = `${this.ownerPrefix}${item.name}`;
    const digests = agentPluginComponentDigests(item.content.components, item.content.files, !!item.localExecution).hooks;
    // A local package is checked as a whole by its own sealed generation.
    const folder = item.localExecution ? undefined : createApprovedFolderCheck(item.dir, item.content.files);
    return item.content.components.hooks.map((hook, index) => {
      const generationRoot = item.localExecution?.componentDir("hook", String(index)) ?? item.dir;
      const configDir = realpathSync(generationRoot);
      const envEntries = Object.entries(hook.env ?? {});
      const resolved = hook.handlerType === "http" ? { argv: [] } : resolveBundledArgv({ generationRoot, dataDir,
        argv: [...hook.command, ...envEntries.map(([, value]) => value)],
        baseFingerprint: hook.digest, label: `hook ${item.name}#${index}`, policy: "hook" });
      const command = [...resolved.argv.slice(0, hook.command.length)];
      Object.freeze(command);
      const checked = hook.handlerType === "http" ? undefined : hashHookCommandFiles(command, configDir, configDir);
      if (checked && checked.errors.length > 0) throw new Error(`hook ${item.name}#${index} has unreadable command files`);
      const fingerprint = checked ? createHash("sha256").update(hook.digest).update(checked.hash).digest("hex") : hook.digest;
      const approvalDigest = digests[index];
      if (approvalDigest === undefined) throw new Error(`hook ${item.name}#${index} has no approval digest`);
      return {
        owner: { pluginId, pluginVersion: item.version,
          ...(item.localExecution ? { localExecution: item.localExecution } : {}),
          activationId, generationId: item.generationId, localId: String(index), fingerprint },
        entries: [{ id: String(index), event: hook.event as PreparedPluginHookProjection["entries"][number]["event"],
          ...(hook.matcher ? { matcher: hook.matcher } : {}), command, configDir, reviewedHash: fingerprint,
          ...(checked ? { fileDependencies: Object.freeze(checked.files) } : {}),
          ...(checked || item.localExecution ? { validateTrust: () => {
            item.localExecution?.assertStart();
            if (!checked) return true;
            const current = hashHookCommandFiles(command, configDir, configDir);
            return current.errors.length === 0 && current.hash === checked.hash && folder?.changed() === undefined;
          } } : {}),
          ...(checked && folder ? { unreviewedFile: folder.added, changedText: () => changedExtensionText(item.name, folder, command, configDir, configDir, checked.hash) } : {}),
          ...(hook.handlerType ? { handlerType: hook.handlerType, http: hook.http } : {}),
          ...(hook.env ? { env: Object.fromEntries(envEntries.map(([key], offset) => [key, resolved.argv[hook.command.length + offset]!])) } : {}),
          timeoutMs: hook.timeoutMs, source: "config" }],
        confinement: { kind: "bundled" as const, pluginId, dataDir, generationRoot },
        approvalDigest: !item.localExecution && checked && approvalDigest !== null ? createHash("sha256").update(approvalDigest).update(fingerprint).digest("hex") : approvalDigest,
        packageDigest: approvalDigest,
      };
    });
  }

  private async publishOne(item: InstalledAgentPluginRuntime, consents: readonly HookComponentConsent[] = [], commit?: ContentProjectionCommit, restoreApprovals = false): Promise<HookActivation> {
    const old = this.active.get(item.name);
    const selected = new Set<number>();
    for (const consent of consents) {
      if (!Number.isInteger(consent.index) || consent.index < 0 || selected.has(consent.index)
        || item.content.components.hooks[consent.index]?.digest !== consent.digest) {
        throw new Error(`hook consent does not match installed component ${consent.index}`);
      }
      selected.add(consent.index);
    }
    if (item.content.components.hooks.length === 0) {
      if (commit) return this.prepareRemoval(item.name, commit);
      if (!old) return { rollback: async () => undefined, retired: Promise.resolve() };
      // Close admission now; retain old files until its running hooks drain.
      this.manager.removePluginGeneration(`${this.ownerPrefix}${item.name}`, old.activationId);
      this.active.delete(item.name);
      return { rollback: async () => { await this.restore(old); }, retired: this.waitForDrain(old) };
    }
    if (!restoreApprovals && old && old.item.version === item.version && old.item.generationId === item.generationId
      && old.item.dir === item.dir && selected.size === 0) {
      await commit?.();
      return { rollback: async () => undefined, retired: Promise.resolve() };
    }
    const activationId = randomUUID();
    const projections = await this.projections(item, activationId);
    const trust = await this.trustStore();
    // Bind legacy approvals to the exact running generation bytes.
    for (const projection of projections) await trust.recordDigest(projection);
    const newlyApproved = projections.filter((projection, index) => selected.has(index) && !trust.isApproved(projection));
    try {
      for (const projection of newlyApproved) await trust.approve(projection);
      // Carry approval only when the active generation has identical hook bytes.
      const carried = this.options.local ? [] : await carryApprovals(trust, old?.projections ?? [], projections);
      for (const { to } of carried) newlyApproved.push(to);
      const publication = this.manager.preparePluginGeneration(projections, trust,
        { pluginId: `${this.ownerPrefix}${item.name}`, generationId: activationId });
      const validate = () => assertCarriedApprovalsHold(trust, carried);
      const publish = () => {
        publication.publish();
        this.active.set(item.name, { item, activationId, projections, leases: 0, drained: [] });
        if (old) this.manager.removePluginGeneration(`${this.ownerPrefix}${item.name}`, old.activationId);
      };
      if (commit) await commit({ validate, publish });
      else {
        validate();
        publish();
      }
    } catch (error) {
      if (old) this.active.set(item.name, old);
      else this.active.delete(item.name);
      for (const projection of newlyApproved) {
        try { await trust.rollbackApproval(projection); }
        catch (rollbackError) {
          if (!(error instanceof WindowsAveHomeDaclRefusedError)) throw rollbackError;
        }
      }
      throw error;
    }
    return {
      rollback: async () => {
        await this.removeOne(item.name);
        for (const projection of newlyApproved) await trust.rollbackApproval(projection);
        if (old) await this.restore(old);
      },
      retired: old ? this.waitForDrain(old) : Promise.resolve(),
    };
  }

  /** Transactional rollback undoes activation; retirement resolves after replaced hooks drain. */
  async activate(item: InstalledAgentPluginRuntime, consents: readonly HookComponentConsent[] = [], commit?: ContentProjectionCommit, restoreApprovals = false): Promise<HookActivation> {
    return this.serialize(() => this.publishOne(item, consents, commit, restoreApprovals));
  }

  private async prepareRemoval(name: string, commit: ContentProjectionCommit): Promise<HookActivation> {
    const old = this.active.get(name);
    await commit({
      validate() {},
      publish: () => {
        if (!old) return;
        this.manager.removePluginGeneration(`${this.ownerPrefix}${name}`, old.activationId);
        this.active.delete(name);
      },
    });
    return { rollback: async () => undefined, retired: old ? this.waitForDrain(old) : Promise.resolve() };
  }

  async deactivate(name: string, commit?: ContentProjectionCommit): Promise<HookActivation | undefined> {
    return this.serialize(async () => {
      if (commit) return this.prepareRemoval(name, commit);
      await this.removeOne(name);
      return undefined;
    });
  }

  async sync(packages: readonly InstalledAgentPluginRuntime[], commit?: ContentProjectionCommit): Promise<void> {
    await this.serialize(async () => {
      if (commit) {
        const names = new Set(packages.map((item) => item.name));
        const preparations: Array<(publish: ContentProjectionCommit) => Promise<HookActivation>> =
          packages.map((item) => (publish) => this.publishOne(item, [], publish));
        for (const name of this.active.keys()) {
          if (!names.has(name)) preparations.push((publish) => this.prepareRemoval(name, publish));
        }
        await commitContentProjections(preparations, commit);
        return;
      }
      const desired = new Set<string>();
      for (const item of packages) {
        if (item.content.components.hooks.length > 0) desired.add(item.name);
        await this.publishOne(item);
      }
      for (const name of this.active.keys()) if (!desired.has(name)) await this.removeOne(name);
    });
  }
}
