import { createLogger } from "../lib/logger.js";
import { watchPairingEnds } from "./pairing-end-watch.js";
import type { TailnetPairedSharingRuntime } from "./tailnet-paired-sharing-runtime.js";
import { createTailnetSharingOwnerService, type TailnetSharingOwnerService } from "./tailnet-sharing-owner-service.js";

const log = createLogger("tailnet-sharing");

/** The one owner of the pairing service. The start of the app and the person's press in the settings both start it here. */
export interface TailnetSharing {
  runtime(): TailnetPairedSharingRuntime | null;
  owner(): TailnetSharingOwnerService | null;
  /** The last start failed and nothing has started since. */
  failed(): boolean;
  /** True when this call started it, false when it was already running. */
  start(): Promise<boolean>;
  end(): Promise<void>;
  /** At each start, each end, and each change of the pairings in between. */
  subscribe(listener: () => void): () => void;
}

export function createTailnetSharing({ createRuntime, getCurrentConversationId, pairingsEnded, handOver }: {
  readonly createRuntime: () => Promise<TailnetPairedSharingRuntime>;
  readonly getCurrentConversationId: () => string;
  readonly pairingsEnded: () => void;
  /** Gives own computers the running service, or takes it away. */
  readonly handOver: (authorizer: TailnetPairedSharingRuntime["authorizer"] | undefined) => Promise<void>;
}): TailnetSharing {
  let running: { readonly runtime: TailnetPairedSharingRuntime; readonly owner: TailnetSharingOwnerService; readonly stop: () => void } | null = null;
  /** One service for the whole run: what the person ended stays ended over off and on, also when it could not be saved. */
  let kept: TailnetPairedSharingRuntime | null = null;
  let failed = false;
  let chain: Promise<unknown> = Promise.resolve();
  const listeners = new Set<() => void>();
  const changed = () => { for (const listener of [...listeners]) listener(); };
  const inTurn = <T>(step: () => Promise<T>): Promise<T> => {
    const next = chain.then(step, step);
    chain = next.catch(() => undefined);
    return next;
  };
  // Own computers can fail on their own; the phone connection does not depend on them.
  const give = (authorizer: TailnetPairedSharingRuntime["authorizer"] | undefined) =>
    handOver(authorizer).catch((err: unknown) => log.error({ err }, "own computers did not follow the phone connection"));

  return {
    runtime: () => running?.runtime ?? null,
    owner: () => running?.owner ?? null,
    failed: () => failed,
    start: () => inTurn(async () => {
      if (running) return false;
      try {
        if (kept) {
          await kept.authorizer.probeOwnerIdentity();
          await kept.store.open();
        }
        const runtime = kept ?? await createRuntime();
        kept = runtime;
        const owner = createTailnetSharingOwnerService({ runtime, getCurrentConversationId });
        const stops = [watchPairingEnds(runtime.store, pairingsEnded), owner.subscribe(changed)];
        running = { runtime, owner, stop: () => { for (const stop of stops) stop(); } };
        failed = false;
      } catch (err) {
        failed = true;
        log.error({ err }, "the phone connection did not start");
        throw new Error("tailnet-paired-sharing-runtime-unavailable", { cause: err });
      }
      await give(running.runtime.authorizer);
      changed();
      return true;
    }),
    end: () => inTurn(async () => {
      failed = false;
      if (!running) return;
      const { stop } = running;
      running = null;
      stop();
      await give(undefined);
      pairingsEnded();
      changed();
    }),
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}
