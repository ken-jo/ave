/** Where this computer is reached by the person's others. Tailscale may start after Ave, and a computer can be renamed. */
import type { OwnComputerList } from "./own-computer-list.js";

export interface OwnComputerAddress {
  /** The last known one. While there is none, asking reads it again for the next time. */
  known(): string | null;
  /** Null when Tailscale gives none now. */
  read(): Promise<string | null>;
}

export function createOwnComputerAddress(computers: () => Promise<OwnComputerList | null>): OwnComputerAddress {
  let known: string | null = null;
  let reading: Promise<string | null> | null = null;
  const read = () => reading ??= computers().then((list) => list?.self.origin ?? null, () => null).then((origin) => {
    known = origin ?? known;
    return origin;
  }).finally(() => { reading = null; });
  return {
    known() {
      if (known === null) void read();
      return known;
    },
    read,
  };
}
