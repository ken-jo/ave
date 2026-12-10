/** All surfaces share one mutable main loop and must acquire its process-wide lease. */

interface ConversationActivityAdmission {
  readonly owner: Promise<unknown> | null;
  release(): void;
  /** Give the caller the first opportunity to acquire the next turn. */
  handoff<T>(start: () => T): T;
}

export interface ConversationActivityCoordinator {
  allocateStreamId(): number;
  // Includes every state in which mutating the shared main loop would be unsafe.
  isBusy(): boolean;
  activeTurn(): Promise<unknown> | null;
  /** Cancel the admitted lease, including preparation before the loop creates its controller. */
  abortActiveTurn(reason?: Error): void;
  activeMutation(): Promise<unknown> | null;
  /** Share the loop transition guard so every surface sees busy before cleanup yields.
   * Transition settlement must notify idle listeners even outside a coordinator lease. */
  bindSessionTransitionGuard(guard: () => boolean, onSettled: (notify: () => void) => () => void): () => void;
  /** Close admission synchronously, capture its owner, then let the caller drain before transition. */
  sealForRetirement(): void;
  beginRetirementAdmission(): ConversationActivityAdmission | null;
  beginSessionTransitionAdmission(): ConversationActivityAdmission | null;
  /** Reserve admission while the interrupted turn finishes settling. */
  beginTurnHandoff(): ConversationActivityAdmission | null;
  /** Defer factory work until its exclusive lease is visible to re-entrant callers. */
  trackTurn<T>(factory: (signal: AbortSignal) => Promise<T>): Promise<T>;
  /** Fail admission before a command mutates state, without constructing a rejected promise. */
  tryTrackTurn<T>(factory: (signal: AbortSignal) => Promise<T>): Promise<T> | null;
  trackMutation<T>(factory: () => Promise<T>): Promise<T> | null;
  /** Notify once the turn is cancellable, before its factory runs. */
  onTurnAcquired(listener: () => void): () => void;
  /** Notify only after the turn and every overlapping admission or transition clear. These listeners run before background idle work. */
  onTurnSettled(listener: () => void): () => void;
  /** Subscribe before checking isBusy to avoid missing an idle transition.
   * Turns, mutations, admission release, and loop transitions can each produce idle. */
  onIdle(listener: () => void): () => void;
  /** Synchronous user-input opportunity after settlement and before background idle work. */
  onAdmissionOpen(listener: () => void): () => void;
  onTurnOutcome(listener: (result: unknown) => void): () => void;
}

/** Share one transport-neutral coordinator while preserving caller-specific busy errors. */
export function createConversationActivityCoordinator(
  busyError = "streaming-active",
): ConversationActivityCoordinator {
  let sealed = false;
  let nextStreamId = 0;
  let activeTurn: Promise<unknown> | null = null;
  let activeTurnController: AbortController | null = null;
  let activeMutation: Promise<unknown> | null = null;
  let activeAdmission: object | null = null;
  let sessionTransitionGuard: (() => boolean) | null = null;
  const turnAcquiredListeners = new Set<() => void>();
  const turnSettledListeners = new Set<() => void>();
  const idleListeners = new Set<() => void>();
  const admissionListeners = new Set<() => void>();
  const outcomeListeners = new Set<(result: unknown) => void>();
  let unsubscribeSettled: (() => void) | null = null;
  let turnSettlementPending = false;

  const notifyTurnSettled = (): void => {
    for (const listener of turnSettledListeners) listener();
  };

  const isSessionTransitioning = (): boolean => sessionTransitionGuard?.() ?? false;

  const isBusy = () => activeAdmission !== null
    || isSessionTransitioning()
    || activeTurn !== null
    || activeMutation !== null;

  const publishTurnSettlement = (): void => {
    if (!isBusy() && turnSettlementPending) {
      turnSettlementPending = false;
      // Turn completion may synchronously admit user work; background idle listeners must observe that new lease.
      notifyTurnSettled();
    }
  };

  const notifyIfIdle = (): void => {
    publishTurnSettlement();
    // A turn-settled listener may synchronously acquire the next turn.
    if (isBusy()) return;
    for (const listener of [...admissionListeners]) {
      try { listener(); } catch { /* Admission observers cannot prevent idle notification. */ }
      if (isBusy()) return;
    }
    for (const listener of [...idleListeners]) listener();
  };

  const beginAdmission = (): ConversationActivityAdmission | null => {
    if (activeAdmission !== null) return null;
    const token = Object.freeze({});
    const owner = activeTurn ?? activeMutation;
    activeAdmission = token;
    return Object.freeze({
      owner,
      release: () => {
        if (activeAdmission !== token) return;
        activeAdmission = null;
        notifyIfIdle();
      },
      handoff: <T>(start: () => T): T => {
        if (sealed || activeAdmission !== token) throw new Error(busyError);
        activeAdmission = null;
        try {
          publishTurnSettlement();
          return start();
        } finally {
          notifyIfIdle();
        }
      },
    });
  };

  const allocateStreamId = () => {
    if (nextStreamId >= Number.MAX_SAFE_INTEGER) {
      throw new Error("stream-id-exhausted");
    }
    nextStreamId += 1;
    return nextStreamId;
  };

  const tryTrackTurn = <T>(factory: (signal: AbortSignal) => Promise<T>): Promise<T> | null => {
    if (sealed || isBusy()) return null;
    const controller = new AbortController();
    const reportOutcome = (result: unknown): void => {
      for (const listener of [...outcomeListeners]) {
        try { listener(result); } catch { /* Outcome observers cannot change the settled result. */ }
      }
    };
    const lease = Promise.resolve().then(() => factory(controller.signal)).then(result => {
      reportOutcome(result);
      return result;
    }, (error: unknown) => {
      reportOutcome(error);
      throw error;
    }).finally(() => {
      if (activeTurn === lease) {
        activeTurn = null;
        activeTurnController = null;
      }
      turnSettlementPending = true;
      notifyIfIdle();
    });
    activeTurn = lease;
    activeTurnController = controller;
    for (const listener of [...turnAcquiredListeners]) {
      try { listener(); } catch { /* Observers cannot prevent an admitted lease from running. */ }
    }
    return lease;
  };

  const trackTurn = <T>(factory: (signal: AbortSignal) => Promise<T>): Promise<T> =>
    tryTrackTurn(factory) ?? Promise.reject(new Error(busyError));

  const trackMutation = <T>(factory: () => Promise<T>): Promise<T> | null => {
    if (sealed || isBusy()) return null;
    const lease = Promise.resolve().then(factory).finally(() => {
      if (activeMutation === lease) activeMutation = null;
      notifyIfIdle();
    });
    activeMutation = lease;
    return lease;
  };

  return {
    allocateStreamId,
    isBusy,
    activeTurn: () => activeTurn,
    abortActiveTurn: (reason = new Error("user cancelled turn")) => activeTurnController?.abort(reason),
    activeMutation: () => activeMutation,
    bindSessionTransitionGuard: (guard: () => boolean, onSettled: (notify: () => void) => () => void) => {
      unsubscribeSettled?.();
      sessionTransitionGuard = guard;
      const unsubscribe = onSettled(notifyIfIdle);
      unsubscribeSettled = unsubscribe;
      return () => {
        if (sessionTransitionGuard === guard) sessionTransitionGuard = null;
        if (unsubscribeSettled === unsubscribe) unsubscribeSettled = null;
        unsubscribe();
        notifyIfIdle();
      };
    },
    sealForRetirement: () => { sealed = true; },
    beginRetirementAdmission: () => sealed ? beginAdmission() : null,
    beginSessionTransitionAdmission: () => sealed ? null : beginAdmission(),
    beginTurnHandoff: () => sealed || activeMutation !== null || isSessionTransitioning() ? null : beginAdmission(),
    trackTurn,
    tryTrackTurn,
    trackMutation,
    onTurnAcquired: (listener) => {
      turnAcquiredListeners.add(listener);
      return () => turnAcquiredListeners.delete(listener);
    },
    onTurnSettled: (listener: () => void) => {
      turnSettledListeners.add(listener);
      return () => turnSettledListeners.delete(listener);
    },
    onAdmissionOpen: (listener) => {
      admissionListeners.add(listener);
      return () => admissionListeners.delete(listener);
    },
    onTurnOutcome: (listener) => {
      outcomeListeners.add(listener);
      return () => outcomeListeners.delete(listener);
    },
    onIdle: (listener: () => void) => {
      idleListeners.add(listener);
      return () => idleListeners.delete(listener);
    },
  };
}
