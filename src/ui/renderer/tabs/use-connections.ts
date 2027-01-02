/** What this computer is connected to, read from the places that own it. */
import { ENDED_NOT_SAVED } from "../../../shared/ended-not-saved.js";
import { useCallback, useEffect, useState } from "react";
import type { OwnComputersSnapshot, OwnComputerWay } from "../../../shared/own-computers.js";
import type { TailnetSharingSnapshot } from "../../../shared/tailnet-sharing.js";
import type { TelegramConnectionSnapshot } from "../../../shared/telegram-connection.js";
import type { AveApi } from "../types.js";

export interface Connections {
  /** Null when they could not be read. */
  readonly computers: OwnComputersSnapshot | null;
  readonly sharing: TailnetSharingSnapshot | null;
  /** Null unless an account is connected. */
  readonly telegram: TelegramConnectionSnapshot | null;
  /** Its switches count at the next start only, so what runs can differ from what is saved. Null while it is off for both. */
  readonly localApi: "on" | "until-restart" | "after-restart" | null;
}

/** Any owner's answer to a change; of its refusals only an ending that was not saved has words of its own. */
export type Change = (run: () => Promise<{ readonly ok: boolean; readonly error?: string }>) => Promise<boolean>;

const READ_AGAIN_MS = 15_000;

export function useConnections(api: AveApi) {
  const [connections, setConnections] = useState<Connections | null>(null);
  const [problem, setProblem] = useState<"formatIpcError.endedNotSaved" | "ownComputers.changeFailed" | null>(null);
  const refresh = useCallback(async () => {
    const [computers, sharing, telegram, settings, app, forced] = await Promise.all([
      api.ownComputers.snapshot().catch(() => null),
      api.tailnetSharing.snapshot().catch(() => null),
      api.telegramConnection.snapshot().catch(() => null),
      api.getSettings().catch(() => null),
      api.getAppInfo().catch(() => null),
      api.envForcedSettings().catch((): readonly string[] => []),
    ]);
    const isSaved = settings?.system?.localApiServer === true || settings?.features?.a2aLoopbackServer === true
      || forced.includes("system.localApiServer") || forced.includes("features.a2aLoopbackServer");
    const runs = app?.bootLocalApi ?? isSaved;
    setConnections({
      computers: computers?.ok ? computers.snapshot : null,
      sharing: sharing?.ok ? sharing.snapshot : null,
      telegram: telegram?.ok && telegram.snapshot.pairing !== null ? telegram.snapshot : null,
      localApi: runs ? isSaved ? "on" : "until-restart" : isSaved ? "after-restart" : null,
    });
  }, [api]);
  useEffect(() => {
    const read = () => { void refresh(); };
    read();
    const stops = [api.ownComputers.onChanged(read), api.tailnetSharing.onChanged(read), api.telegramConnection.onChanged(read), api.onSettingsUpdated(read)];
    return () => { for (const stop of stops) stop(); };
  }, [api, refresh]);

  const isTold = connections?.computers?.outgoing.some(isOverNgrok) !== true;
  useEffect(() => {
    if (isTold) return;
    // Over ngrok only a question shows whether a computer is still there, and reading asks it.
    const timer = setInterval(() => { void refresh(); }, READ_AGAIN_MS);
    return () => clearInterval(timer);
  }, [isTold, refresh]);

  const change = useCallback<Change>(async (run) => {
    const result = await run().catch(() => null);
    setProblem(result?.ok === true ? null : result?.error === ENDED_NOT_SAVED ? "formatIpcError.endedNotSaved" : "ownComputers.changeFailed");
    return result?.ok === true;
  }, []);
  return { connections, problem, refresh, change };
}

export const activePhones = (sharing: TailnetSharingSnapshot | null) => sharing?.pairings.filter(({ state }) => state === "active") ?? [];

interface HasWay { readonly way: OwnComputerWay }
export const isOverTailscale = ({ way }: HasWay) => way === "tailscale";
export const isOverNgrok = ({ way }: HasWay) => way === "ngrok";

/** How many rows of the list belong to each of the other tabs. */
export function countConnections({ computers, sharing, telegram, localApi }: Connections) {
  const paired = [...computers?.outgoing ?? [], ...computers?.incoming ?? []];
  return {
    remote: paired.filter(isOverTailscale).length + activePhones(sharing).length,
    // Over ngrok a computer is connected for work only, and its pairing is the whole connection.
    work: [...computers?.workers ?? [], ...computers?.work ?? []].filter(isOverTailscale).length + paired.filter(isOverNgrok).length,
    other: (telegram ? 1 : 0) + (localApi ? 1 : 0),
  };
}
