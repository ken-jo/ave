import { encodeRemote, type RemoteCall } from "./remote-environment-wire.js";

/** Below the largest body the opened computer reads; one larger call still goes, alone. */
const BATCH_CHARS = 1024 * 1024;

/**
 * Carries calls in the order they were made: one request at a time, with everything that was asked meanwhile in the next one. A
 * request whose answer was lost is sent again with the same numbers, and the opened computer carries out none of them twice.
 *
 * `post` gives the answer's status and rejects when there was none; `again` waits before the next try.
 */
export function createRemoteCallLine({ post, again, refused }: {
  readonly post: (body: string) => Promise<number>;
  readonly again: () => Promise<void>;
  /** The opened computer will not carry these out. */
  readonly refused: (ids: readonly string[]) => void;
}) {
  const unsent: { readonly number: number; readonly id: string; readonly line: string }[] = [];
  let last = 0;
  let sending = false;

  const deliver = async (body: string): Promise<number> => {
    for (;;) {
      try {
        return await post(body);
      } catch {
        await again();
      }
    }
  };
  const run = async (): Promise<void> => {
    while (unsent.length > 0) {
      const batch = unsent.slice(0, 1);
      let chars = batch[0]?.line.length ?? 0;
      for (const next of unsent.slice(1)) {
        chars += next.line.length;
        if (chars > BATCH_CHARS) break;
        batch.push(next);
      }
      const status = await deliver([batch[0]?.number, ...batch.map(({ line }) => line)].join("\n"));
      unsent.splice(0, batch.length);
      if (status !== 202) refused(batch.map(({ id }) => id));
    }
    sending = false;
  };
  return (call: RemoteCall): void => {
    last += 1;
    unsent.push({ number: last, id: call.id, line: encodeRemote(call) });
    if (sending) return;
    sending = true;
    void run();
  };
}
