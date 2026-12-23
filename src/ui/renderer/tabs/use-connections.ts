/** What this computer is connected to, read from the places that own it. */
import { useCallback, useEffect, useState } from "react";
import type { OwnComputersSnapshot } from "../../../shared/own-computers.js";
import type { TailnetSharingSnapshot } from "../../../shared/tailnet-sharing.js";
import type { TelegramConnectionSnapshot } from "../../../shared/telegram-connection.js";
import type { AveApi } from "../types.js";

export interface Connections {
  /** Null while Tailscale is not set up on this computer. */
  readonly computers: OwnComputersSnapshot | null;
  readonly sharing: TailnetSharingSnapshot | null;
  /** Null unless an account is connected. */
  readonly telegram: TelegramConnectionSnapshot | null;
  readonly localApi: boolean;
}

/** Any owner's answer to a change; what it says beyond yes or no is not shown. */
export type Change = (run: () => Promise<{ readonly ok: boolean }>) => Promise<boolean>;

export function useConnections(api: AveApi) {
  const [connections, setConnections] = useState<Connections | null>(null);
  const [failed, setFailed] = useState(false);
  const refresh = useCallback(async () => {
    const [computers, sharing, telegram, settings] = await Promise.all([
      api.ownComputers.snapshot().catch(() => null),
      api.tailnetSharing.snapshot().catch(() => null),
      api.telegramConnection.snapshot().catch(() => null),
      api.getSettings().catch(() => null),
    ]);
    setConnections({
      computers: computers?.ok ? computers.snapshot : null,
      sharing: sharing?.ok ? sharing.snapshot : null,
      telegram: telegram?.ok && telegram.snapshot.pairing !== null ? telegram.snapshot : null,
      localApi: settings?.system?.localApiServer === true || settings?.features?.a2aLoopbackServer === true,
    });
  }, [api]);
  useEffect(() => {
    const read = () => { void refresh(); };
    read();
    const stops = [api.ownComputers.onChanged(read), api.tailnetSharing.onChanged(read), api.telegramConnection.onChanged(read)];
    return () => { for (const stop of stops) stop(); };
  }, [api, refresh]);

  const change = useCallback<Change>(async (run) => {
    const result = await run().catch(() => null);
    setFailed(result?.ok !== true);
    return result?.ok === true;
  }, []);
  return { connections, failed, refresh, change };
}

export const activePhones = (sharing: TailnetSharingSnapshot | null) => sharing?.pairings.filter(({ state }) => state === "active") ?? [];

/** How many rows of the list belong to each of the other tabs. */
export function countConnections({ computers, sharing, telegram, localApi }: Connections) {
  return {
    remote: (computers?.outgoing.length ?? 0) + (computers?.incoming.length ?? 0) + activePhones(sharing).length,
    work: (computers?.workers.length ?? 0) + (computers?.work.length ?? 0),
    other: (telegram ? 1 : 0) + (localApi ? 1 : 0),
  };
}
