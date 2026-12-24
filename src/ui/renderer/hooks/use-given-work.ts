/** Handing a message to another computer from one conversation: who can take it, and the jobs handed over from here. */
import { useCallback, useEffect, useRef, useState } from "react";
import type { GivenJob, GiveWorkResult, OwnComputersSnapshot } from "../../../shared/own-computers.js";
import { parkComposerDraft, takeComposerDraft } from "../state/composer-draft-store.js";
import type { AveApi } from "../types.js";

const STATE_AGAIN_MS = 15_000;

type Worker = OwnComputersSnapshot["workers"][number];
export interface WorkRefusal {
  readonly text: string;
  readonly computer: string;
  readonly error: Extract<GiveWorkResult, { ok: false }>["error"];
}

export interface WorkChoice {
  readonly workers: readonly Worker[];
  /** Null: this computer. Stays the chosen one, as last known, when it can no longer be asked. */
  readonly worker: Worker | null;
  readonly folder: Worker["folders"][number] | null;
  /** What was chosen and is no longer permitted. Nothing is sent, here or there, until the person chooses again. */
  readonly gone: "not-permitted" | "folder-gone" | null;
  readonly choose: (computerId: string | null, folderId?: string) => void;
}

export function useGivenWork(api: AveApi, conversationId: string | undefined) {
  const [workers, setWorkers] = useState<readonly Worker[]>([]);
  const [jobs, setJobs] = useState<readonly GivenJob[]>([]);
  const [chosen, setChosen] = useState<{ readonly worker: Worker; readonly folder: Worker["folders"][number] } | null>(null);
  const [refusal, setRefusal] = useState<WorkRefusal | null>(null);
  const shown = useRef(conversationId);
  shown.current = conversationId;
  useEffect(() => {
    shown.current = conversationId;
    return () => { shown.current = undefined; };
  }, [conversationId]);

  const refresh = useCallback(async () => {
    const [snapshot, given] = await Promise.all([
      api.ownComputers.snapshot().catch(() => null),
      conversationId ? api.ownComputers.givenJobs(conversationId).catch(() => []) : [],
    ]);
    if (shown.current !== conversationId) return;
    // A read that failed says nothing about the permissions.
    if (snapshot?.ok) setWorkers(snapshot.snapshot.workers.filter(({ folders }) => folders.length > 0));
    setJobs(given);
  }, [api, conversationId]);
  useEffect(() => {
    // Another conversation starts with this computer again.
    setJobs([]);
    setChosen(null);
    setRefusal(null);
    void refresh();
    return api.ownComputers.onChanged(() => { void refresh(); });
  }, [api, refresh]);

  // What was written for one computer or folder never goes to another by itself.
  const permitted = workers.find(({ computerId }) => computerId === chosen?.worker.computerId);
  const worker = permitted ?? chosen?.worker ?? null;
  const folder = chosen?.folder ?? null;
  const gone = !chosen ? null : !permitted ? "not-permitted" : permitted.folders.some(({ id }) => id === chosen.folder.id) ? null : "folder-gone";
  const isChosen = chosen !== null;
  useEffect(() => {
    if (!isChosen) return;
    const timer = setInterval(() => { void refresh(); }, STATE_AGAIN_MS);
    return () => clearInterval(timer);
  }, [isChosen, refresh]);

  /** Resolves to what was refused, so that the text can go back to the person. After a switch it waits in its own conversation. */
  const give = useCallback(async (text: string): Promise<WorkRefusal | null> => {
    if (!worker || !folder || !conversationId) return null;
    setRefusal(null);
    const result = await api.ownComputers.giveWork(conversationId, worker.computerId, folder.id, text).catch(() => ({ ok: false as const, error: "own-computers-rejected" as const }));
    if (result.ok) return null;
    if (shown.current !== conversationId) {
      const parked = takeComposerDraft(conversationId);
      parkComposerDraft(conversationId, parked.text ? `${text}\n\n${parked.text}` : text, parked.appSource, parked.pendingAppDrafts);
      return null;
    }
    const refused = { text, computer: worker.name, error: result.error };
    setRefusal(refused);
    return refused;
  }, [api, conversationId, folder, worker]);

  const choice: WorkChoice = {
    workers, worker, folder, gone,
    choose(computerId, folderId) {
      setRefusal(null);
      const next = workers.find((entry) => entry.computerId === computerId);
      const nextFolder = next?.folders.find(({ id }) => id === folderId) ?? next?.folders[0];
      setChosen(next && nextFolder ? { worker: next, folder: nextFolder } : null);
    },
  };
  return { choice, jobs, give, refusal };
}
