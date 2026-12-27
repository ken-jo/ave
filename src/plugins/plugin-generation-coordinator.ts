import type { MaterializedPluginContribution } from "./plugin-contributions.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { CommittedPluginGenerationPublicationError } from "./committed-generation-publication-error.js";
import { bindAveHomeAuthority, publishAveHomeAuthority } from "../shared/ave-home-authority.js";
import { raceWithAbort } from "../shared/abortable-deadline.js";
import { ExtensionSwitchedOffAbortError } from "../shared/extension-switched-off-abort.js";

interface PluginGenerationIdentity {
  pluginId: string;
  pluginVersion: string;
  artifactGenerationId: string;
  generationId: string;
  manifestSha256: string;
  receiptSha256: string;
}

/** Prepare subsystem projections hidden and never mutate the immutable view after publication. */
export interface ActivePluginGeneration<TState = unknown> extends PluginGenerationIdentity {
  contributions: readonly MaterializedPluginContribution[];
  state: TState;
}

export interface PluginGenerationLease<TState = unknown> {
  readonly generation: ActivePluginGeneration<TState>;
  /** Aborts once the person's switch-off stops waiting for this generation's calls; the lease still ends with its work. */
  readonly switchedOff?: AbortSignal;
  release(): void;
}

export interface PublishedPluginGenerationTransition {
  readonly retired: Promise<void>;
  markDispatchReady(): Promise<void>;
  markDispatchUnavailable(error: unknown): void;
}

/** Belongs to one published generation: a local build that starts again brings its id back. */
interface GenerationLeases {
  count: number;
  readonly drainWaiters: Set<() => void>;
  readonly switchedOff: AbortController;
}

interface GenerationState<TState> {
  active?: ActivePluginGeneration<TState>;
  restartAdmission?: Error;
  restartAdmissionWaiters: Set<(reason: Error) => void>;
  dispatchReadiness?: {
    readonly generationId: string;
    readonly promise: Promise<void>;
  };
  pendingTransitions: number;
  transitionWaiters: Array<() => void>;
  transitionTail: Promise<void>;
}

export interface RetiringPluginGeneration<TState = unknown> {
  readonly generation: ActivePluginGeneration<TState>;
  readonly retired: Promise<void>;
}

interface GenerationAdmission<TState> {
  readonly generation: ActivePluginGeneration<TState>;
  readonly isActive: () => boolean;
  readonly released: Promise<void>;
  readonly switchedOff: AbortSignal;
}

function freezeGeneration<TState>(candidate: ActivePluginGeneration<TState>): ActivePluginGeneration<TState> {
  if (!candidate.pluginId || !candidate.pluginVersion || !candidate.generationId) {
    throw new Error("plugin generation identity must be complete");
  }
  if (
    !/^[a-f0-9]{64}$/.test(candidate.artifactGenerationId) ||
    !/^[a-f0-9]{64}$/.test(candidate.manifestSha256) ||
    !/^[a-f0-9]{64}$/.test(candidate.receiptSha256)
  ) {
    throw new Error("plugin generation artifact, manifest, and receipt identities must be SHA-256 digests");
  }
  return Object.freeze({
    ...candidate,
    contributions: Object.freeze([...candidate.contributions]),
  });
}

// Durable commit is the last fallible pre-pointer step; publish prepared projections in the same turn.
// Retire the predecessor only after its leases drain.
export class PluginGenerationCoordinator<TState = unknown> {
  private readonly plugins = new Map<string, GenerationState<TState>>();
  private readonly retirements = new Map<Promise<void>, ActivePluginGeneration<TState>>();
  /** Closing admission permanently refuses queued and new leases and candidate publication; existing leases remain valid. */
  private admissionClosure: { readonly reason: (pluginId: string) => Error } | undefined;
  private readonly admissionClosureWaiters = new Set<() => void>();
  private readonly admittedGenerations = new AsyncLocalStorage<
    ReadonlyMap<string, GenerationAdmission<TState>>
  >();
  private readonly leaseAdmissions = new WeakMap<
    PluginGenerationLease<TState>,
    GenerationAdmission<TState>
  >();

  private readonly generationLeases = new WeakMap<ActivePluginGeneration<TState>, GenerationLeases>();

  private leasesOf(generation: ActivePluginGeneration<TState>): GenerationLeases {
    let leases = this.generationLeases.get(generation);
    if (!leases) {
      leases = { count: 0, drainWaiters: new Set(), switchedOff: new AbortController() };
      this.generationLeases.set(generation, leases);
    }
    return leases;
  }

  private stateFor(pluginId: string): GenerationState<TState> {
    let state = this.plugins.get(pluginId);
    if (!state) {
      state = {
        pendingTransitions: 0,
        transitionWaiters: [],
        restartAdmissionWaiters: new Set(),
        transitionTail: Promise.resolve(),
      };
      this.plugins.set(pluginId, state);
    }
    return state;
  }

  getActive(pluginId: string): ActivePluginGeneration<TState> | undefined {
    return this.stateFor(pluginId).active;
  }

  /** Close once, preserve the first reason and reject every queued acquisition. */
  closeAdmission(reason: (pluginId: string) => Error): void {
    if (this.admissionClosure) return;
    this.admissionClosure = Object.freeze({ reason });
    for (const wake of this.admissionClosureWaiters) wake();
    this.admissionClosureWaiters.clear();
  }

  isAdmissionClosed(): boolean {
    return this.admissionClosure !== undefined;
  }

  admissionClosedError(pluginId: string): Error | undefined {
    return this.admissionClosure?.reason(pluginId);
  }

  listRetiring(): readonly RetiringPluginGeneration<TState>[] {
    return Object.freeze(
      [...this.retirements].map(([retired, generation]) => Object.freeze({ generation, retired })),
    );
  }

  private assertAdmissionOpen(pluginId: string): void {
    if (this.admissionClosure) throw this.admissionClosure.reason(pluginId);
  }

  private assertFreshAdmissionOpen(pluginId: string, state: GenerationState<TState>): void {
    this.assertAdmissionOpen(pluginId);
    if (state.restartAdmission) throw state.restartAdmission;
  }

  /** Reject waits promptly when admission closes. */
  private async waitWhileAdmissionOpen(
    pluginId: string,
    state: GenerationState<TState>,
    waited: Promise<unknown>,
  ): Promise<void> {
    this.assertFreshAdmissionOpen(pluginId, state);
    let wake!: () => void;
    let refuseRestart!: (reason: Error) => void;
    const closed = new Promise<void>((resolve, reject) => {
      wake = resolve;
      refuseRestart = reject;
    });
    this.admissionClosureWaiters.add(wake);
    state.restartAdmissionWaiters.add(refuseRestart);
    try {
      await Promise.race([waited, closed]);
    } finally {
      this.admissionClosureWaiters.delete(wake);
      state.restartAdmissionWaiters.delete(refuseRestart);
    }
    this.assertFreshAdmissionOpen(pluginId, state);
  }

  listActive(): readonly ActivePluginGeneration<TState>[] {
    return Object.freeze(
      [...this.plugins.values()]
        .map((state) => state.active)
        .filter((generation): generation is ActivePluginGeneration<TState> => Boolean(generation)),
    );
  }

  async acquire(pluginId: string): Promise<PluginGenerationLease<TState>> {
    this.assertAdmissionOpen(pluginId);
    const admitted = this.admittedGenerations.getStore()?.get(pluginId);
    if (admitted) {
      if (!admitted.isActive()) {
        throw new Error(`plugin '${pluginId}' generation admission has expired`);
      }
      return this.createNestedLease(admitted);
    }
    const state = this.stateFor(pluginId);
    let generation: ActivePluginGeneration<TState> | undefined;
    while (!generation) {
      this.assertFreshAdmissionOpen(pluginId, state);
      while (state.pendingTransitions > 0) {
        await this.waitWhileAdmissionOpen(
          pluginId,
          state,
          new Promise<void>((resolve) => state.transitionWaiters.push(resolve)),
        );
      }
      const candidate = state.active;
      if (!candidate) throw new Error(`plugin '${pluginId}' has no active generation`);
      const readiness = state.dispatchReadiness;
      if (readiness?.generationId === candidate.generationId) {
        await this.waitWhileAdmissionOpen(pluginId, state, readiness.promise);
      }
      if (state.pendingTransitions > 0 || state.active?.generationId !== candidate.generationId) {
        continue;
      }
      generation = candidate;
    }
    // Check closure at actual lease creation, after every await.
    this.assertFreshAdmissionOpen(pluginId, state);
    return this.createLease(generation);
  }

  /** Keep fresh dispatch closed through replacement readiness, while draining the incumbent. */
  pauseRestartAdmission(pluginId: string, generationId: string | undefined, reason: Error) {
    this.assertAdmissionOpen(pluginId);
    const state = this.stateFor(pluginId);
    const active = state.active;
    if (active?.generationId !== generationId || state.restartAdmission) {
      throw new Error(`plugin '${pluginId}' generation changed before restart admission closed`);
    }
    state.restartAdmission = reason;
    for (const refuse of state.restartAdmissionWaiters) refuse(reason);
    state.restartAdmissionWaiters.clear();
    const readiness = state.dispatchReadiness;
    const drain = new AbortController();
    return {
      // Post-publication startup has its own admission and can still take a lease before readiness settles.
      drained: active === undefined ? Promise.resolve()
        : readiness?.generationId === active.generationId
          ? raceWithAbort(readiness.promise.catch(() => undefined), drain.signal)
            .then(() => this.waitForDrain(active, drain.signal))
          : this.waitForDrain(active, drain.signal),
      resume: (cancelDrain = true) => {
        if (state.restartAdmission === reason) delete state.restartAdmission;
        if (cancelDrain) drain.abort();
      },
    };
  }

  private createLease(
    generation: ActivePluginGeneration<TState>,
  ): PluginGenerationLease<TState> {
    const leases = this.leasesOf(generation);
    leases.count += 1;
    let released = false;
    let signalReleased!: () => void;
    const releaseSettlement = new Promise<void>((resolve) => { signalReleased = resolve; });
    const admission: GenerationAdmission<TState> = Object.freeze({
      generation,
      isActive: () => !released,
      released: releaseSettlement,
      switchedOff: leases.switchedOff.signal,
    });
    const lease = Object.freeze({
      generation,
      switchedOff: leases.switchedOff.signal,
      release: () => {
        if (released) return;
        released = true;
        signalReleased();
        leases.count -= 1;
        if (leases.count === 0) for (const resolve of leases.drainWaiters) resolve();
      },
    });
    this.leaseAdmissions.set(lease, admission);
    return lease;
  }

  /** Run committed host startup under exact admission while public dispatch remains closed. */
  async runPostCommitWithGeneration<T>(
    pluginId: string,
    generationId: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    this.assertAdmissionOpen(pluginId);
    const state = this.stateFor(pluginId);
    const generation = state.active;
    if (!generation || generation.generationId !== generationId) {
      throw new Error(
        `plugin '${pluginId}' generation '${generationId}' is not active for post-commit startup`,
      );
    }
    const lease = this.createLease(generation);
    try {
      return await this.runWithLease(lease, operation);
    } finally {
      lease.release();
    }
  }

  async acquireExact(pluginId: string, generationId: string): Promise<PluginGenerationLease<TState>> {
    this.assertAdmissionOpen(pluginId);
    const admitted = this.admittedGenerations.getStore()?.get(pluginId);
    if (admitted) {
      if (!admitted.isActive()) {
        throw new Error(`plugin '${pluginId}' generation admission has expired`);
      }
      if (admitted.generation.generationId !== generationId) {
        throw new Error(`plugin '${pluginId}' generation '${generationId}' is not admitted`);
      }
      return this.createNestedLease(admitted);
    }
    const state = this.stateFor(pluginId);
    this.assertFreshAdmissionOpen(pluginId, state);
    while (state.pendingTransitions > 0) {
      await this.waitWhileAdmissionOpen(
        pluginId,
        state,
        new Promise<void>((resolve) => state.transitionWaiters.push(resolve)),
      );
    }
    if (state.active?.generationId !== generationId) {
      throw new Error(`plugin '${pluginId}' generation '${generationId}' is not active`);
    }
    const lease = await this.acquire(pluginId);
    if (lease.generation.generationId === generationId) return lease;
    lease.release();
    throw new Error(`plugin '${pluginId}' generation '${generationId}' is not active`);
  }

  isExactAdmitted(pluginId: string, generationId: string): boolean {
    const admitted = this.admittedGenerations.getStore()?.get(pluginId);
    return admitted?.generation.generationId === generationId && admitted.isActive();
  }

  exactAdmissionRelease(pluginId: string, generationId: string): Promise<void> | undefined {
    const admission = this.admittedGenerations.getStore()?.get(pluginId);
    if (admission?.generation.generationId === generationId && admission.isActive()) return admission.released;
    return undefined;
  }

  currentAdmissionGenerationId(pluginId: string): string | undefined {
    const admitted = this.admittedGenerations.getStore()?.get(pluginId);
    return admitted?.isActive() ? admitted.generation.generationId : undefined;
  }

  /** Reuse one exact immutable lease through nested approval, runtime and audit awaits, even after the pointer advances. */
  runWithLease<T>(
    lease: PluginGenerationLease<TState>,
    operation: () => Promise<T>,
  ): Promise<T> {
    const admission = this.leaseAdmissions.get(lease);
    if (!admission || !admission.isActive()) {
      throw new Error(
        `plugin '${lease.generation.pluginId}' generation lease is not active`,
      );
    }
    const next = new Map(
      [...(this.admittedGenerations.getStore() ?? [])]
        .filter(([, current]) => current.isActive()),
    );
    next.set(lease.generation.pluginId, admission);
    return this.admittedGenerations.run(
      Object.freeze(next) as ReadonlyMap<string, GenerationAdmission<TState>>,
      operation,
    );
  }

  private createNestedLease(
    admission: GenerationAdmission<TState>,
  ): PluginGenerationLease<TState> {
    const lease = Object.freeze({
      generation: admission.generation,
      switchedOff: admission.switchedOff,
      release: () => undefined,
    });
    this.leaseAdmissions.set(lease, admission);
    return lease;
  }

  /** `cutCallsAfterMs` bounds the wait for the predecessor's open calls, counted from the published transition. */
  async commit(
    candidate: ActivePluginGeneration<TState> | undefined,
    durableCommit: () => Promise<void>,
    retire?: (predecessor: ActivePluginGeneration<TState>) => Promise<void>,
    pluginId = candidate?.pluginId,
    publish: () => void = () => undefined,
    cutCallsAfterMs?: number,
  ): Promise<PublishedPluginGenerationTransition> {
    if (!pluginId) throw new Error("pluginId is required for an inactive generation transition");
    if (candidate && candidate.pluginId !== pluginId) throw new Error("candidate plugin identity mismatch");
    const prepared = candidate ? freezeGeneration(candidate) : undefined;
    const admitPublication = bindAveHomeAuthority();
    const state = this.stateFor(pluginId);

    const priorTail = state.transitionTail;
    let releaseTail!: () => void;
    state.transitionTail = new Promise<void>((resolve) => { releaseTail = resolve; });
    // Close the admission barrier before yielding to the serialized commit slot.
    state.pendingTransitions += 1;
    await priorTail;

    let predecessor: ActivePluginGeneration<TState> | undefined;
    let openDispatch: (() => void) | undefined;
    let rejectDispatch: ((error: unknown) => void) | undefined;
    let dispatchSettled = false;
    let candidateReadiness: GenerationState<TState>["dispatchReadiness"];
    let publishError: unknown;
    try {
      try {
        // Check admission before durable work and again after it settles.
        if (prepared) this.assertAdmissionOpen(pluginId);
        predecessor = state.active;
        if (prepared) {
          const promise = new Promise<void>((resolve, reject) => {
            openDispatch = resolve;
            rejectDispatch = reject;
          });
          void promise.catch(() => undefined);
          candidateReadiness = Object.freeze({
            generationId: prepared.generationId,
            promise,
          });
        }
        await durableCommit();
        try {
          if (prepared && this.admissionClosure) throw this.admissionClosure.reason(pluginId);
          publishAveHomeAuthority(admitPublication, () => {
            // An in-place change keeps the calls that the same generation already has.
            if (prepared && predecessor?.generationId === prepared.generationId) {
              this.generationLeases.set(prepared, this.leasesOf(predecessor));
            }
            state.active = prepared;
            state.dispatchReadiness = candidateReadiness;
            // Publish prepared assignment-only projections in the pointer turn with dispatch still closed.
            try {
              publish();
            } catch (error) {
              publishError = error;
              dispatchSettled = true;
              rejectDispatch?.(
                new Error(
                  `plugin '${pluginId}' generation '${candidateReadiness?.generationId ?? "unknown"}' dispatch blocked by publication failure`,
                  { cause: error },
                ),
              );
            }
          });
        } catch (refusal) {
          // Withhold the pointer and projections together; next launch loads the committed bytes.
          dispatchSettled = true;
          rejectDispatch?.(refusal);
          throw new CommittedPluginGenerationPublicationError(
            pluginId,
            prepared?.generationId,
            refusal,
            Object.freeze({
              retired: Promise.resolve(),
              markDispatchReady: async () => { throw refusal; },
              markDispatchUnavailable: () => undefined,
            }),
            undefined,
            "withheld",
          );
        }
      } finally {
        state.pendingTransitions -= 1;
        if (state.pendingTransitions === 0) {
          for (const resolve of state.transitionWaiters.splice(0)) resolve();
        }
      }

    } finally {
      releaseTail();
    }
    const retired = predecessor && predecessor.generationId !== prepared?.generationId
      ? (async () => {
          if (cutCallsAfterMs === undefined) await this.waitForDrain(predecessor);
          else await this.cutCalls(predecessor, cutCallsAfterMs);
          await retire?.(predecessor);
        })()
      : Promise.resolve();
    if (predecessor && predecessor.generationId !== prepared?.generationId) {
      this.retirements.set(retired, predecessor);
      void retired.finally(() => this.retirements.delete(retired)).catch(() => undefined);
    }
    const transition = Object.freeze({
      retired,
      markDispatchReady: async () => {
        if (!candidateReadiness || dispatchSettled) return;
        try {
          await retired;
        } catch (error) {
          dispatchSettled = true;
          rejectDispatch?.(
            new Error(
              `plugin '${pluginId}' generation '${candidateReadiness.generationId}' dispatch blocked by predecessor retirement failure`,
              { cause: error },
            ),
          );
          throw error;
        }
        if (state.active?.generationId !== candidateReadiness.generationId) {
          const error = new Error(
            `plugin '${pluginId}' generation '${candidateReadiness.generationId}' is no longer active at dispatch readiness`,
          );
          dispatchSettled = true;
          rejectDispatch?.(error);
          throw error;
        }
        dispatchSettled = true;
        openDispatch?.();
      },
      markDispatchUnavailable: (error: unknown) => {
        if (!candidateReadiness || dispatchSettled) return;
        dispatchSettled = true;
        rejectDispatch?.(
          new Error(
            `plugin '${pluginId}' generation '${candidateReadiness.generationId}' dispatch blocked by post-commit readiness failure`,
            { cause: error },
          ),
        );
      },
    });
    if (publishError !== undefined) {
      throw new CommittedPluginGenerationPublicationError(
        pluginId,
        prepared?.generationId,
        publishError,
        transition,
      );
    }
    return transition;
  }

  /** Block new admissions and drain existing leases before in-place projection changes; do not restart the runtime. */
  async quiesce(
    pluginId: string,
    expectedGenerationId: string,
    prepare: () => Promise<void>,
    publish: () => void,
  ): Promise<void> {
    const admitPublication = bindAveHomeAuthority();
    const state = this.stateFor(pluginId);
    const priorTail = state.transitionTail;
    let releaseTail!: () => void;
    state.transitionTail = new Promise<void>((resolve) => { releaseTail = resolve; });
    state.pendingTransitions += 1;
    await priorTail;

    try {
      try {
        // Projection changes also stop once admission closes.
        this.assertAdmissionOpen(pluginId);
        const active = state.active;
        if (!active || active.generationId !== expectedGenerationId) {
          throw new Error(`plugin '${pluginId}' generation changed before projection transition`);
        }
        await this.waitForDrain(active);
        await prepare();
        this.assertAdmissionOpen(pluginId);
        publishAveHomeAuthority(admitPublication, publish);
      } finally {
        state.pendingTransitions -= 1;
        if (state.pendingTransitions === 0) {
          for (const resolve of state.transitionWaiters.splice(0)) resolve();
        }
      }
    } finally {
      releaseTail();
    }
  }

  async waitForRetirements(): Promise<void> {
    await Promise.all([...this.retirements.keys()]);
  }

  private async cutCalls(generation: ActivePluginGeneration<TState>, afterMs: number): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        this.waitForDrain(generation),
        new Promise<void>((resolve) => { timer = setTimeout(resolve, afterMs); }),
      ]);
    } finally {
      clearTimeout(timer);
    }
    this.leasesOf(generation).switchedOff.abort(new ExtensionSwitchedOffAbortError());
  }

  private async waitForDrain(
    generation: ActivePluginGeneration<TState>,
    signal?: AbortSignal,
  ): Promise<void> {
    const { drainWaiters, count } = this.leasesOf(generation);
    if (count === 0) return;
    let wake: () => void = () => undefined;
    const settled = new Promise<void>((resolve) => { wake = resolve; });
    drainWaiters.add(wake);
    try {
      await raceWithAbort(settled, signal);
    } finally {
      drainWaiters.delete(wake);
    }
  }
}
