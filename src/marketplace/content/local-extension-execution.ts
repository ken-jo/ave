import { randomUUID } from "node:crypto";
import type { ConversationActivityCoordinator } from "../../engine/conversation-activity-coordinator.js";
import { createLogger } from "../../lib/logger.js";
import { logPermissionEvent, permissionLogId } from "../../lib/permission-log.js";
import { deferExtensionStart, dropExtensionStart, isExtensionStartConsentRequired, pluginChildStartKey, TrustedWindowsDesktopRequiredError } from "../../permissions/extension-start-consent.js";
import { probeExtensionStart } from "../../permissions/os-sandbox.js";
import type { RetainedLocalCapture } from "../../plugins/plugin-artifact-store.js";
import { contributionTrustPath, PluginContributionTrustStore } from "../../plugins/plugin-contribution-trust.js";
import type { PluginMarketplaceService } from "../../plugins/marketplace.js";
import type { PluginRuntime } from "../../plugins/runtime.js";
import type { LocalExtensionConsent, LocalExtensionReview } from "../../shared/plugin-studio.js";
import { localExtensionPrincipal } from "../../shared/local-extension-principal.js";
import type { LocalExecutionCandidate } from "./local-execution.js";
import type { LocalExtensionBuild } from "./local-content-capture.js";

const log = createLogger("local-extension-execution");

export interface LocalExtensionCandidate {
  binding: string;
  path: string;
  build: LocalExtensionBuild;
  source: LocalExecutionCandidate["source"];
}

interface LocalExtensionActivation {
  id: string;
  candidate: LocalExtensionCandidate;
  capture: RetainedLocalCapture;
  controller: AbortController;
  published: boolean;
  failed?: boolean;
  waiting?: boolean;
  starting?: Promise<void>;
}

export class LocalExtensionExecution {
  private readonly builds = new Map<string, LocalExtensionActivation>();
  private readonly retiring = new Map<string, { sourceId: string; completion: Promise<void> }>();

  constructor(
    private readonly marketplace: Pick<PluginMarketplaceService, "retainLocalCapture">,
    private readonly runtime: Pick<PluginRuntime, "activateLocalArtifact" | "retireLocalArtifact" | "getRuntimeGenerationProjection">,
    private readonly activity: Pick<ConversationActivityCoordinator, "isBusy" | "onIdle">,
    private readonly trust: PluginContributionTrustStore,
    private readonly workspace: () => string | undefined,
    private readonly withPackage: <T>(name: string, run: () => Promise<T>) => Promise<T>,
  ) {}

  static async open(
    marketplace: ConstructorParameters<typeof LocalExtensionExecution>[0],
    runtime: ConstructorParameters<typeof LocalExtensionExecution>[1],
    activity: ConstructorParameters<typeof LocalExtensionExecution>[2],
    workspace: () => string | undefined,
    withPackage: ConstructorParameters<typeof LocalExtensionExecution>[5],
  ): Promise<LocalExtensionExecution> {
    return new LocalExtensionExecution(marketplace, runtime, activity,
      new PluginContributionTrustStore("extensionEntry", await contributionTrustPath("extensionEntry", true)), workspace, withPackage);
  }

  reviews(sourceId: string): LocalExtensionReview[] {
    return [...this.builds.values()].filter(({ candidate }) => candidate.source.sourceId === sourceId)
      .map((build) => ({
        id: build.id, name: build.candidate.build.name, version: build.candidate.build.version,
        digest: build.capture.receipt.artifactSha256, active: this.isServing(build),
      }));
  }

  async replace(candidates: readonly LocalExtensionCandidate[], workspace: string | undefined, signal: AbortSignal): Promise<void> {
    const present = new Set(candidates.map(({ binding }) => binding));
    for (const active of this.builds.values()) {
      if (!present.has(active.candidate.binding) && active.candidate.source.isCurrent(workspace)) {
        await this.waitForIdle(signal);
        signal.throwIfAborted();
        await this.retireGracefully(active, "withdraw");
        await this.trust.revokeLocal(this.owner(active));
      }
    }
    for (const candidate of candidates) {
      if (!candidate.source.isCurrent(workspace)) continue;
      signal.throwIfAborted();
      let previous = this.builds.get(candidate.binding);
      if (previous?.candidate.build.digest === candidate.build.digest && !previous.failed && !previous.waiting) {
        try {
          await previous.capture.verify();
          signal.throwIfAborted();
          continue;
        } catch {
          await this.waitForIdle(signal);
          signal.throwIfAborted();
          await this.retireGracefully(previous, "withdraw");
          previous = undefined;
        }
      }
      await this.retiring.get(candidate.binding)?.completion;
      const capture = await this.stage(candidate);
      try {
        await this.waitForIdle(signal);
        signal.throwIfAborted();
        if (!candidate.source.isCurrent(workspace)) throw new Error("Local build source changed before staging completed");
        if (this.builds.get(candidate.binding) !== previous) throw new Error("Local build changed during staging");
        if (previous) await this.retireGracefully(previous, "withdraw");
        const assertCurrent = () => {
          signal.throwIfAborted();
          if (this.builds.has(candidate.binding) || !candidate.source.isCurrent(workspace)) {
            throw new Error("Local build changed before staging was published");
          }
        };
        assertCurrent();
        await this.trust.reconcileLocalReceipts(({ pluginId, digest }) =>
          pluginId !== candidate.binding || digest === capture.receipt.artifactSha256);
        assertCurrent();
        const active = { id: randomUUID(), candidate, capture, controller: new AbortController(), published: false };
        this.builds.set(candidate.binding, active);
      } catch (error) {
        await capture.release();
        throw error;
      }
    }
  }

  async decide(id: string, decision: LocalExtensionConsent, workspace: string | undefined, signal: AbortSignal,
    askReview: (candidate: LocalExtensionCandidate, digest: string) => Promise<boolean>): Promise<void> {
    const active = [...this.builds.values()].find((item) => item.id === id);
    if (!active?.candidate.source.isCurrent(workspace) || active.capture.receipt.artifactSha256 !== decision.digest
      || (active.failed && decision.action === "use")) {
      throw new Error("Local extension review changed; reload local content");
    }
    if (decision.action !== "use") {
      if (decision.action === "revoke") {
        await this.trust.revokeLocal(this.owner(active));
        await this.withdrawActivation(active);
      } else {
        await this.waitForIdle(signal);
        signal.throwIfAborted();
        await this.retireGracefully(active, "switch");
      }
      return;
    }
    if (this.isServing(active)) return;
    const selected = active.published || active.waiting ? await this.restage(active, workspace, signal) : active;
    await selected.capture.verify();
    signal.throwIfAborted();
    if (this.builds.get(selected.candidate.binding) !== selected || !selected.candidate.source.isCurrent(workspace)) {
      throw new Error("Local extension review changed; reload local content");
    }
    const owner = this.owner(selected);
    this.trust.bindLocalGeneration(owner, decision.digest);
    if (!this.trust.localRecord(owner) && !await askReview(selected.candidate, decision.digest)) return;
    signal.throwIfAborted();
    await selected.candidate.source.refreshPolicy();
    signal.throwIfAborted();
    if (this.builds.get(selected.candidate.binding) !== selected || !selected.candidate.source.isCurrent(workspace)) {
      throw new Error("Local extension source changed before approval");
    }
    await selected.capture.verify();
    signal.throwIfAborted();
    await this.trust.approveLocal(owner, decision.digest, undefined, () => !signal.aborted
      && this.builds.get(selected.candidate.binding) === selected && selected.candidate.source.isCurrent(workspace));
    signal.throwIfAborted();
    await this.runStart(selected, workspace, signal, true);
  }

  private isServing(active: LocalExtensionActivation): boolean {
    return this.runtime.getRuntimeGenerationProjection(active.candidate.build.name)?.localCapture?.capture === active.capture;
  }

  private stage({ build, binding }: LocalExtensionCandidate): Promise<RetainedLocalCapture> {
    return this.marketplace.retainLocalCapture(build.name,
      { sourceBinding: binding, files: build.files, expectedDigest: build.digest });
  }

  private async restage(active: LocalExtensionActivation, workspace: string | undefined, signal: AbortSignal): Promise<LocalExtensionActivation> {
    const { candidate } = active;
    const capture = await this.stage(candidate);
    try {
      signal.throwIfAborted();
      if (this.builds.get(candidate.binding) !== active || !candidate.source.isCurrent(workspace)
        || capture.receipt.artifactSha256 !== active.capture.receipt.artifactSha256) {
        throw new Error("Local extension review changed; reload local content");
      }
      active.controller.abort(new Error("Local extension generation was replaced"));
      dropExtensionStart(pluginChildStartKey(localExtensionPrincipal(candidate.binding)));
      const replacement = { id: active.id, candidate, capture, controller: new AbortController(), published: false };
      this.trust.forgetLocalGeneration(this.owner(active));
      this.builds.set(candidate.binding, replacement);
      return replacement;
    } catch (error) {
      await capture.release();
      throw error;
    }
  }

  retireUnavailable(): void {
    for (const active of this.builds.values()) {
      if (!active.candidate.source.isCurrent(this.workspace())) {
        void this.withdrawActivation(active).catch((error: unknown) => log.warn({ error }, "Local extension retirement failed"));
      }
    }
  }

  async withdraw(sourceId?: string, forget = false): Promise<void> {
    for (const active of this.builds.values()) {
      if (sourceId === undefined || active.candidate.source.sourceId === sourceId) this.withdrawActivation(active);
    }
    const retiring = [...this.retiring.values()].filter((item) => sourceId === undefined || item.sourceId === sourceId)
      .map(({ completion }) => completion);
    await Promise.all([
      ...retiring,
      forget ? this.trust.reconcileLocalReceipts((receipt) => receipt.sourceId !== sourceId) : undefined,
    ]);
  }

  private owner({ capture, candidate }: LocalExtensionActivation) {
    return {
      pluginId: candidate.binding, pluginVersion: capture.receipt.version, generationId: capture.generationId,
      localId: "entry", fingerprint: capture.receipt.artifactSha256,
      localExecution: { sourceId: candidate.source.sourceId, receiptScope: candidate.source.receiptScope },
    };
  }

  private async waitForIdle(signal: AbortSignal): Promise<void> {
    while (this.activity.isBusy()) {
      signal.throwIfAborted();
      await new Promise<void>((resolve, reject) => {
        const onAbort = () => { unsubscribe(); reject(signal.reason); };
        const unsubscribe = this.activity.onIdle(() => {
          unsubscribe();
          signal.removeEventListener("abort", onAbort);
          resolve();
        });
        signal.addEventListener("abort", onAbort, { once: true });
      });
    }
  }

  private async runStart(active: LocalExtensionActivation, workspace: string | undefined, signal: AbortSignal, confirmSwitch: boolean): Promise<void> {
    if (active.starting) throw new Error("Local build is already starting");
    const starting = this.start(active, workspace, signal, confirmSwitch);
    active.starting = starting;
    try {
      await starting;
    } catch (error) {
      active.failed = true;
      throw error;
    } finally {
      if (active.starting === starting) active.starting = undefined;
    }
  }

  private async start(active: LocalExtensionActivation, workspace: string | undefined, requestSignal: AbortSignal, confirmSwitch: boolean): Promise<void> {
    const { candidate, controller, capture } = active;
    const signal = AbortSignal.any([requestSignal, controller.signal]);
    const assertCurrent = (workspaceForUse: string | undefined) => {
      controller.signal.throwIfAborted();
      if (!active.published) signal.throwIfAborted();
      if (this.builds.get(candidate.binding) !== active || !candidate.source.isCurrent(workspaceForUse)) {
        throw new Error("Local extension source is no longer admitted");
      }
    };
    await this.waitForIdle(signal);
    await candidate.source.refreshPolicy();
    await this.waitForIdle(signal);
    assertCurrent(workspace);
    const binding = this.trust.bindLocalExtensionStart(this.owner(active), capture, controller.signal,
      () => assertCurrent(this.workspace()), (currentWorkspace) => assertCurrent(currentWorkspace), candidate.source.refreshPolicy);
    try {
      const result = await this.withPackage(candidate.build.name, () => this.runtime.activateLocalArtifact({
        localCapture: binding, confirmSwitch,
        assertPublicationAllowed: () => {
          assertCurrent(workspace);
          if (this.activity.isBusy()) throw new Error("Local extension publication requires an idle conversation");
        },
      }));
      active.published = true;
      logPermissionEvent("local_extension_started", {
        sourceId: permissionLogId(candidate.source.sourceId, "local-source"), scope: candidate.source.scope,
        source: candidate.source.source, launch: candidate.build.manifest.process ? "process" : "entry",
      });
      await result.completion;
    } catch (error) {
      const retry = isExtensionStartConsentRequired(error) && error.start;
      if (!retry) throw error;
      assertCurrent(workspace);
      active.waiting = true;
      deferExtensionStart({
        ...retry, kind: "plugin-child", label: candidate.build.name, cause: error.unconfinedCause,
        ...(error instanceof TrustedWindowsDesktopRequiredError
          ? { trustedWindowsTakeover: error.admission, recheck: error.recheck }
          : { recheck: probeExtensionStart }),
        retry: async (startSignal) => {
          assertCurrent(workspace);
          const retrySignal = startSignal ? AbortSignal.any([signal, startSignal]) : signal;
          retrySignal.throwIfAborted();
          // The refused attempt releases the staged generation; retry uses the same captured bytes.
          const next = await this.stage(candidate);
          try {
            assertCurrent(workspace);
            retrySignal.throwIfAborted();
            const replacement = { ...active, capture: next, starting: undefined, waiting: false };
            this.builds.set(candidate.binding, replacement);
            await this.runStart(replacement, workspace, retrySignal, confirmSwitch);
          } catch (error) {
            if (this.runtime.getRuntimeGenerationProjection(candidate.build.name)?.localCapture?.capture !== next) await next.release();
            throw error;
          }
        },
      });
    }
  }

  private async retireGracefully(active: LocalExtensionActivation, mode: "switch" | "withdraw"): Promise<void> {
    const { candidate } = active;
    // Keep the binding live until the runtime closes admission and drains the generation.
    try {
      if (this.isServing(active)) {
        const retire = () => this.runtime.retireLocalArtifact(candidate.build.name, candidate.binding, mode);
        if (mode === "switch") await this.withPackage(candidate.build.name, retire);
        else await retire();
      }
    } finally {
      if (!this.isServing(active)) await this.withdrawActivation(active, false);
    }
  }

  private withdrawActivation(active: LocalExtensionActivation, withdraw = true): Promise<void> {
    const { candidate, capture } = active;
    if (this.builds.get(candidate.binding) !== active) return Promise.resolve();
    if (withdraw) active.controller.abort(new Error("Local extension generation was withdrawn"));
    this.builds.delete(candidate.binding);
    this.trust.forgetLocalGeneration(this.owner(active));
    dropExtensionStart(pluginChildStartKey(localExtensionPrincipal(candidate.binding)));
    const retired = (async () => {
      // The start owns the retained payload until its cancellation and cleanup settle.
      await active.starting?.catch(() => undefined);
      if (this.isServing(active)) await this.runtime.retireLocalArtifact(candidate.build.name, candidate.binding);
      else if (!active.published) await capture.release();
    })().finally(() => this.retiring.delete(candidate.binding));
    this.retiring.set(candidate.binding, { sourceId: candidate.source.sourceId, completion: retired });
    return retired;
  }
}
