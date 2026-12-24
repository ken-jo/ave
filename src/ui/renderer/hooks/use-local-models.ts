import { useCallback, useEffect, useMemo, useState } from "react";
import type { LocalModelError, LocalModelStatus, LocalModelStatusResult, OfferedModel } from "../../../shared/local-models.js";
import type { ModelKind } from "../../../shared/model-kind.js";
import type { AveApi } from "../types.js";

const PROGRESS_EVERY_MS = 700;

/** Every view of this window that shows the server: what one learns, all show. */
const views = new Set<(status: LocalModelStatus) => void>();
let latest: LocalModelStatus | null = null;

/** The downloaded models known to lack their safeguards, from what this window was told already. It asks nobody. */
export function useKnownWithoutSafeguards(): ReadonlySet<string> {
  const [status, setStatus] = useState(latest);
  useEffect(() => {
    views.add(setStatus);
    setStatus(latest);
    return () => { views.delete(setStatus); };
  }, []);
  return useMemo(() => new Set(status?.owned.filter(({ safeguardsRemoved }) => safeguardsRemoved).map(({ name }) => name)), [status]);
}

/** Finished downloads whose model is already in the saved list, across every view of this window. */
const listedDownloads = new Set<string>();

export type LocalModelsAccess = Pick<AveApi, "localModels" | "listLlmModels" | "openExternalUrl">;

export interface LocalModelsView {
  status: LocalModelStatus | null;
  error: LocalModelError | null;
  check: () => Promise<void>;
  download: (repo: string, job: ModelKind) => Promise<void>;
  cancel: () => Promise<void>;
  remove: (name: string) => Promise<void>;
}

/** The model server on this computer, and the download that runs there also while nothing here is open. */
export function useLocalModels(api: LocalModelsAccess): LocalModelsView {
  const [status, setStatus] = useState<LocalModelStatus | null>(null);
  const [error, setError] = useState<LocalModelError | null>(null);
  const take = useCallback(async (asked: Promise<LocalModelStatusResult>) => {
    const result = await asked.catch((): LocalModelStatusResult => ({ ok: false, error: "failed" }));
    setError(result.ok ? null : result.error);
    if (!result.ok) return;
    latest = result.status;
    for (const show of views) show(result.status);
  }, []);
  useEffect(() => {
    views.add(setStatus);
    return () => { views.delete(setStatus); };
  }, []);
  const check = useCallback(() => take(api.localModels.status()), [api, take]);
  useEffect(() => { void check(); }, [check]);

  const download = status?.download ?? null;
  useEffect(() => {
    if (download?.state !== "running") return;
    const timer = setTimeout(() => { void check(); }, PROGRESS_EVERY_MS);
    return () => clearTimeout(timer);
  }, [check, download]);

  const finished = download?.state === "done" ? download.name : null;
  useEffect(() => {
    if (finished === null || listedDownloads.has(finished)) return;
    listedDownloads.add(finished);
    // The saved list is what every picker shows.
    api.listLlmModels({ vendor: "ollama" }).then(({ ok }) => { if (!ok) listedDownloads.delete(finished); }, () => listedDownloads.delete(finished));
  }, [api, finished]);

  return {
    status, error, check,
    download: (repo, job) => take(api.localModels.download(repo, job)),
    cancel: () => take(api.localModels.cancel()),
    remove: async (name) => {
      await take(api.localModels.remove(name));
      listedDownloads.delete(name);
    },
  };
}

type OffersState = { state: "idle" | "loading" } | { state: "failed"; error: LocalModelError }
  | { state: "ready"; models: readonly OfferedModel[]; fetchedAt: string };

/** The models of one job that can be downloaded. The list is asked for only when the person opens it. */
export function useOfferedModels(api: LocalModelsAccess, job: ModelKind, open: boolean) {
  const [offers, setOffers] = useState<OffersState>({ state: "idle" });
  const [wanted, setWanted] = useState({ open, refresh: false });
  useEffect(() => {
    if (!wanted.open) return;
    let dropped = false;
    setOffers({ state: "loading" });
    api.localModels.offers(job, wanted.refresh).then((result) => {
      if (!dropped) setOffers(result.ok ? { state: "ready", models: result.models, fetchedAt: result.fetchedAt } : { state: "failed", error: result.error });
    }, () => { if (!dropped) setOffers({ state: "failed", error: "failed" }); });
    return () => { dropped = true; };
  }, [api, job, wanted]);
  return { offers, load: (refresh = false) => setWanted({ open: true, refresh }) };
}
