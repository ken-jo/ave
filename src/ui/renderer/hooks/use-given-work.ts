/** Handing a message to another computer from one conversation: who can take it, and the jobs handed over from here. */
import { useCallback, useEffect, useRef, useState } from "react";
import type { GivenJob, GiveWorkResult, OwnComputersSnapshot } from "../../../shared/own-computers.js";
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
  /** Null: this computer. */
  readonly worker: Worker | null;
  readonly folderId: string;
  readonly choose: (computerId: string | null, folderId?: string) => void;
}

export function useGivenWork(api: AveApi, conversationId: string | undefined) {
  const [workers, setWorkers] = useState<readonly Worker[]>([]);
  const [jobs, setJobs] = useState<readonly GivenJob[]>([]);
  const [chosen, setChosen] = useState<{ readonly computerId: string; readonly folderId?: string } | null>(null);
  const [refusal, setRefusal] = useState<WorkRefusal | null>(null);
  const shown = useRef(conversationId);
  shown.current = conversationId;

  const refresh = useCallback(async () => {
    const [snapshot, given] = await Promise.all([
      api.ownComputers.snapshot().catch(() => null),
      conversationId ? api.ownComputers.givenJobs(conversationId).catch(() => []) : [],
    ]);
    if (shown.current !== conversationId) return;
    setWorkers(snapshot?.ok ? snapshot.snapshot.workers.filter(({ folders }) => folders.length > 0) : []);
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

  // Without the permission the choice falls back to this computer, in sight, before anything is sent.
  const worker = workers.find(({ computerId }) => computerId === chosen?.computerId) ?? null;
  const folderId = worker?.folders.find(({ id }) => id === chosen?.folderId)?.id ?? worker?.folders[0]?.id ?? "";
  const isChosen = worker !== null;
  useEffect(() => {
    if (!isChosen) return;
    const timer = setInterval(() => { void refresh(); }, STATE_AGAIN_MS);
    return () => clearInterval(timer);
  }, [isChosen, refresh]);

  /** Resolves to what was refused, so that the text can go back to the person. */
  const give = useCallback(async (text: string): Promise<WorkRefusal | null> => {
    if (!worker || !conversationId) return null;
    setRefusal(null);
    const result = await api.ownComputers.giveWork(conversationId, worker.computerId, folderId, text).catch(() => ({ ok: false as const, error: "own-computers-rejected" as const }));
    if (result.ok || shown.current !== conversationId) return null;
    const refused = { text, computer: worker.name, error: result.error };
    setRefusal(refused);
    return refused;
  }, [api, conversationId, folderId, worker]);

  const choice: WorkChoice = {
    workers, worker, folderId,
    choose(computerId, folder) {
      setRefusal(null);
      setChosen(computerId === null ? null : { computerId, ...(folder === undefined ? {} : { folderId: folder }) });
    },
  };
  return { choice, jobs, give, refusal };
}
