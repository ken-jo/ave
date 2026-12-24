/** Models for the model server on this computer: what can be downloaded for a job, and what became of a download. */
import type { ModelKind } from "./model-kind.js";

export const LOCAL_MODEL_JOBS = ["embedding", "decision", "guard", "chat"] as const satisfies readonly ModelKind[];

/** A list of one job is this long: the most downloaded first, not everything there is. */
export const OFFERED_MODEL_LIMIT = 10;

/** What publishers call a model that no longer refuses. "Unaligned", "unfiltered", "jailbreak" and "refusal" are not here: they are
 * also used for untrained models, for data and for models that detect such things. */
const REMOVED_WORDS: ReadonlySet<string> = new Set([
  "uncensored", "decensored", "abliterated", "abliteration", "obliterated", "derestricted", "heretic",
]);

/** Whether a model says that its safeguards were taken out on purpose. A model that says nothing may lack them too. */
export function saysSafeguardsRemoved(name: string, tags: readonly string[] = []): boolean {
  // The publisher's own name says nothing about one model, nor does the tag of the server's name.
  const own = name.split("/").at(-1)?.split(":")[0] ?? "";
  // A tag with a colon names something else, such as the model this one was made from.
  return [own, ...tags.filter((tag) => !tag.includes(":"))].some((text) => text.toLowerCase().split(/[^a-z]+/u).some((word) => REMOVED_WORDS.has(word)));
}

export interface OfferedModel {
  /** `publisher/name` at the place it comes from. */
  repo: string;
  /** What the local server calls it once it is there. */
  name: string;
  licence: string | null;
  downloads: number;
  /** The publisher lets each reader in first. */
  gated: boolean;
  /** Its name or tags say so; false only means that they do not. */
  safeguardsRemoved: boolean;
  /** All files the server gets for it. Null when it could not be read, and then it cannot be downloaded from here. */
  bytes: number | null;
}

export interface LocalModelDownload {
  repo: string;
  name: string;
  job: ModelKind;
  bytes: number;
  safeguardsRemoved: boolean;
  doneBytes: number;
  state: "running" | "done" | "failed" | "cancelled";
  /** Whether the server says the model can do the job it was downloaded for. Absent on a finished one: the server did not say. */
  fits?: boolean;
  /** The server's own words on a failure. */
  detail?: string;
}

/** A model downloaded from here. Only these can be removed from here. */
export interface OwnedLocalModel {
  name: string;
  job: ModelKind;
  bytes: number;
  /** As the list said when it was downloaded, or as its name says. */
  safeguardsRemoved: boolean;
}

export interface LocalModelStatus {
  /** `not-local`: the saved address is not on this computer, so nothing is downloaded through it. */
  server: "running" | "not-running" | "not-local";
  /** Every model the server has. */
  installed: readonly string[];
  owned: readonly OwnedLocalModel[];
  download: LocalModelDownload | null;
  memoryBytes: number;
  /** Where the server keeps its models unless it was told otherwise, and the space left there. */
  disk: { path: string; freeBytes: number } | null;
}

export type LocalModelError = "not-running" | "not-local" | "unreachable" | "rate-limited" | "invalid-args" | "busy" | "too-large" | "failed";

type Result<T> = ({ ok: true } & T) | { ok: false; error: LocalModelError };
export type OfferedModelsResult = Result<{ models: readonly OfferedModel[]; fetchedAt: string }>;
export type LocalModelStatusResult = Result<{ status: LocalModelStatus }>;

export interface LocalModelsApi {
  status: () => Promise<LocalModelStatusResult>;
  offers: (job: ModelKind, refresh?: boolean) => Promise<OfferedModelsResult>;
  download: (repo: string, job: ModelKind) => Promise<LocalModelStatusResult>;
  cancel: () => Promise<LocalModelStatusResult>;
  remove: (name: string) => Promise<LocalModelStatusResult>;
}

/** Room a running model needs beside its own files. */
const RUNNING_ROOM_BYTES = 2 * 1024 ** 3;

export function memoryVerdict(bytes: number, memoryBytes: number): "fits" | "slow" | "too-large" {
  const share = (bytes + RUNNING_ROOM_BYTES) / memoryBytes;
  return share > 1 ? "too-large" : share > 0.7 ? "slow" : "fits";
}
