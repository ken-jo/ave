/** Lists models that can be downloaded, and downloads and removes them through the model server that runs on this computer. */
import { statfs } from "node:fs/promises";
import { homedir, totalmem } from "node:os";
import { dirname, join, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { fetchPublicHttpResponse } from "../../core/network-guard.js";
import { JsonLineReader } from "../../lib/json-line-reader.js";
import { createLogger } from "../../lib/logger.js";
import type { FeatureNamespaceHandle } from "../../main/storage/feature-namespace.js";
import { errorMessage } from "../../shared/error-message.js";
import {
  LOCAL_MODEL_JOBS, memoryVerdict, OFFERED_MODEL_LIMIT,
  type LocalModelDownload, type LocalModelError, type LocalModelStatus, type LocalModelStatusResult,
  type OfferedModel, type OfferedModelsResult, type OwnedLocalModel,
  saysSafeguardsRemoved,
} from "../../shared/local-models.js";
import { isLoopbackUrlHostname } from "../../shared/loopback-url.js";
import type { ModelKind } from "../../shared/model-kind.js";
import { readResponseTextLimited } from "./model-list.js";

const log = createLogger("local-models");

const HUB = "https://huggingface.co";
/** The tags publishers sort their models under. There is none for a model that guards, only two for the subject. */
const JOB_QUERIES: Readonly<Record<ModelKind, readonly string[]>> = {
  embedding: ["pipeline_tag=sentence-similarity", "pipeline_tag=feature-extraction"],
  decision: ["filter=decision-model"],
  guard: ["filter=safety", "filter=guardrail"],
  chat: ["pipeline_tag=text-generation"],
};
/** What the server says a model can do, by the job it is wanted for. */
const JOB_CAPABILITY: Readonly<Record<ModelKind, string>> = {
  embedding: "embedding", decision: "decision", guard: "completion", chat: "completion",
};
const REPO = /^[\w-][\w.-]{0,95}\/[\w-][\w.-]{0,95}$/u;
/** For a whole answer; a download has no limit of its own. */
const REPLY_MS = 20_000;
const LICENCE_MAX_LENGTH = 60;
const LIST_MAX_BYTES = 4 * 1024 * 1024;
const PULL_LINE_MAX_BYTES = 64 * 1024;
const OWNED_FILE = "downloads.json";

class LocalModelFailure extends Error {
  constructor(readonly code: LocalModelError, message: string = code) {
    super(message);
  }
}

export interface LocalModelsDeps {
  fetchImpl: typeof fetch;
  /** The server's saved address, as chat uses it. */
  baseUrl: () => string;
  store: Pick<FeatureNamespaceHandle, "readJson" | "writeJson">;
  modelsFolder?: string;
  memoryBytes?: number;
}

export const isLocalModelJob = (value: unknown): value is ModelKind => LOCAL_MODEL_JOBS.some((job) => job === value);

const asRecord = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const asList = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
const asSize = (value: unknown): number => typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : 0;

function ownedModels(raw: unknown): OwnedLocalModel[] {
  return asList(asRecord(raw).models).flatMap((value) => {
    const { name, job, bytes, safeguardsRemoved } = asRecord(value);
    return typeof name === "string" && isLocalModelJob(job)
      ? [{ name, job, bytes: asSize(bytes), safeguardsRemoved: safeguardsRemoved === true || saysSafeguardsRemoved(name) }] : [];
  });
}

const ownedOptions = { validate: (raw: unknown) => isDeepStrictEqual(raw, { models: ownedModels(raw) }) };

/** The server's default folder. It cannot be asked where it really keeps its models. */
async function defaultModelsFolder(): Promise<string> {
  if (process.env.OLLAMA_MODELS) return process.env.OLLAMA_MODELS;
  const service = "/usr/share/ollama/.ollama/models";
  const own = join(homedir(), ".ollama", "models");
  return process.platform === "linux" && await statfs(service).then(() => true, () => false) ? service : own;
}

/** The home folder is written short, as people write it. */
const shownPath = (path: string) => path.startsWith(`${homedir()}${sep}`) ? `~${path.slice(homedir().length)}` : path;

/** The space left where `folder` is or would be made. */
async function freeSpace(folder: string): Promise<number | null> {
  for (let at = folder; ; at = dirname(at)) {
    try {
      const { bavail, bsize } = await statfs(at);
      return bavail * bsize;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" || dirname(at) === at) return null;
    }
  }
}

export class LocalModels {
  private readonly lists = new Map<ModelKind, { models: OfferedModel[]; fetchedAt: string }>();
  /** What the person was shown, by repository. Nothing else can be downloaded. */
  private readonly offered = new Map<string, OfferedModel>();
  private download: LocalModelDownload | null = null;
  private controller: AbortController | null = null;
  private started = 0;

  constructor(private readonly deps: LocalModelsDeps) {}

  async offers(job: ModelKind, refresh = false): Promise<OfferedModelsResult> {
    const known = this.lists.get(job);
    if (known && !refresh) return { ok: true, ...known };
    try {
      const answers = await Promise.all(JOB_QUERIES[job].map((query) => this.hubRows(query)));
      const rows = new Map(answers.flat().map((row) => [row.repo, row]));
      const first = [...rows.values()].sort((a, b) => b.downloads - a.downloads).slice(0, OFFERED_MODEL_LIMIT);
      const models = (await Promise.all(first.map(async (row) => {
        // One size that cannot be read does not take the list with it.
        const bytes = row.gated ? null : await this.hubSize(row.repo).catch(() => null);
        // Without files the server can use there is nothing to download.
        return bytes === 0 ? [] : [{ ...row, bytes }];
      }))).flat();
      const list = { models, fetchedAt: new Date().toISOString() };
      this.lists.set(job, list);
      for (const model of models) this.offered.set(model.repo, model);
      return { ok: true, ...list };
    } catch (error) {
      log.warn({ err: error }, "could not list models to download");
      return { ok: false, error: error instanceof LocalModelFailure ? error.code : "unreachable" };
    }
  }

  async status(): Promise<LocalModelStatusResult> {
    const folder = this.deps.modelsFolder ?? await defaultModelsFolder();
    const { started } = this;
    const [server, owned, freeBytes] = await Promise.all([this.server(), this.owned(), freeSpace(folder)]);
    const installed = server.state === "running" ? server.installed : [];
    const here = server.state === "running" ? owned.filter(({ name }) => installed.includes(name)) : owned;
    // What was removed elsewhere is no longer ours, also when the person gets it again there. A download meanwhile outdates the answer.
    if (here.length < owned.length && !this.controller && started === this.started) await this.deps.store.writeJson(OWNED_FILE, { models: here }, ownedOptions);
    const status: LocalModelStatus = {
      server: server.state,
      installed,
      owned: here,
      download: this.download,
      memoryBytes: this.memoryBytes,
      disk: freeBytes === null ? null : { path: shownPath(folder), freeBytes },
    };
    return { ok: true, status };
  }

  async start(repo: unknown, job: ModelKind): Promise<LocalModelStatusResult> {
    const model = typeof repo === "string" ? this.offered.get(repo) : undefined;
    if (!model?.bytes) return { ok: false, error: "invalid-args" };
    if (memoryVerdict(model.bytes, this.memoryBytes) === "too-large") return { ok: false, error: "too-large" };
    if (this.controller) return { ok: false, error: "busy" };
    const controller = new AbortController();
    this.controller = controller;
    this.started += 1;
    const server = await this.server();
    if (server.state !== "running") {
      this.controller = null;
      return { ok: false, error: server.state };
    }
    this.download = { repo: model.repo, name: model.name, job, bytes: model.bytes, safeguardsRemoved: model.safeguardsRemoved, doneBytes: 0, state: "running" };
    void this.pull(this.download, server.installed.includes(model.name), controller.signal).finally(() => { this.controller = null; });
    return this.status();
  }

  /** Closes the connection, which is how the server is told to stop. It keeps what it has, and a later download goes on from there. */
  cancel(): Promise<LocalModelStatusResult> {
    this.controller?.abort();
    return this.status();
  }

  async remove(name: unknown): Promise<LocalModelStatusResult> {
    const owned = await this.owned();
    if (typeof name !== "string" || !owned.some((model) => model.name === name)) return { ok: false, error: "invalid-args" };
    try {
      const response = await this.ask("/api/delete", { method: "DELETE", body: JSON.stringify({ model: name }) });
      void response.body?.cancel().catch(() => undefined);
      // It may have been removed in the server itself meanwhile.
      if (!response.ok && response.status !== 404) return { ok: false, error: "failed" };
    } catch (error) {
      return { ok: false, error: error instanceof LocalModelFailure ? error.code : "not-running" };
    }
    await this.deps.store.writeJson(OWNED_FILE, { models: owned.filter((model) => model.name !== name) }, ownedOptions);
    return this.status();
  }

  private get memoryBytes(): number {
    return this.deps.memoryBytes ?? totalmem();
  }

  private async owned(): Promise<OwnedLocalModel[]> {
    return ownedModels(await this.deps.store.readJson<unknown>(OWNED_FILE, null, ownedOptions));
  }

  private async pull(download: LocalModelDownload, wasHere: boolean, signal: AbortSignal): Promise<void> {
    const report = (change: Partial<LocalModelDownload>) => { this.download = { ...(this.download ?? download), ...change }; };
    try {
      const response = await this.ask("/api/pull", { method: "POST", body: JSON.stringify({ model: download.name, stream: true }), signal });
      if (!response.ok || !response.body) {
        const { error } = asRecord(JSON.parse(await readResponseTextLimited(response, PULL_LINE_MAX_BYTES)));
        throw new Error(typeof error === "string" ? error : `status ${response.status}`);
      }
      const done = new Map<string, number>();
      let failure: string | undefined;
      let finished = false;
      const lines = new JsonLineReader({
        maxLineBytes: PULL_LINE_MAX_BYTES,
        onMessage: (value) => {
          const { status, digest, completed, error } = asRecord(value);
          if (typeof error === "string") failure = error;
          finished ||= status === "success";
          if (typeof digest !== "string") return;
          done.set(digest, asSize(completed));
          const doneBytes = [...done.values()].reduce((sum, bytes) => sum + bytes, 0);
          report({ doneBytes: Math.min(download.bytes, doneBytes) });
        },
        onError: (reason) => { failure = reason; },
      });
      for await (const chunk of response.body) {
        lines.write(Buffer.from(chunk));
        if (failure !== undefined) throw new Error(failure);
      }
      // A connection that closes early ends like a finished one, only without this word.
      if (!finished) throw new Error("the download ended early");
      // A model the person already had stays theirs.
      if (!wasHere) {
        const owned = (await this.owned()).filter(({ name }) => name !== download.name);
        const { name, job, bytes, safeguardsRemoved } = download;
        await this.deps.store.writeJson(OWNED_FILE, { models: [...owned, { name, job, bytes, safeguardsRemoved }] }, ownedOptions);
      }
      const fits = await this.canDo(download).catch(() => undefined);
      report({ state: "done", doneBytes: download.bytes, ...(fits === undefined ? {} : { fits }) });
    } catch (error) {
      if (signal.aborted) return report({ state: "cancelled" });
      log.warn({ err: error }, "model download failed");
      report({ state: "failed", detail: errorMessage(error).slice(0, 300) });
    }
  }

  private async canDo({ name, job }: LocalModelDownload): Promise<boolean | undefined> {
    const response = await this.ask("/api/show", { method: "POST", body: JSON.stringify({ model: name }) });
    if (!response.ok) return undefined;
    const { capabilities } = asRecord(JSON.parse(await readResponseTextLimited(response, LIST_MAX_BYTES)));
    return asList(capabilities).includes(JOB_CAPABILITY[job]);
  }

  private async server(): Promise<{ state: "running"; installed: string[] } | { state: "not-running" | "not-local" }> {
    try {
      const response = await this.ask("/api/tags", { method: "GET" });
      if (!response.ok) return { state: "not-running" };
      const { models } = asRecord(JSON.parse(await readResponseTextLimited(response, LIST_MAX_BYTES)));
      // An answer without the list says nothing about what is there, and taking it for an empty one would drop every record.
      if (!Array.isArray(models)) return { state: "not-running" };
      return { state: "running", installed: asList(models).flatMap((model) => {
        const { name } = asRecord(model);
        return typeof name === "string" ? [name] : [];
      }) };
    } catch (error) {
      return { state: error instanceof LocalModelFailure && error.code === "not-local" ? "not-local" : "not-running" };
    }
  }

  private async ask(path: string, init: RequestInit): Promise<Response> {
    const address = URL.parse(this.deps.baseUrl());
    if (!address || !isLoopbackUrlHostname(address.hostname)) throw new LocalModelFailure("not-local");
    return await fetchPublicHttpResponse(new URL(path, address.origin).toString(), {
      signal: AbortSignal.timeout(REPLY_MS),
      ...init,
      ...(init.body ? { headers: { "Content-Type": "application/json" } } : {}),
      fetchImpl: this.deps.fetchImpl,
      allowLoopback: true,
      maxRedirects: 0,
    });
  }

  private async hub(path: string): Promise<Response> {
    const response = await fetchPublicHttpResponse(`${HUB}${path}`, {
      method: "GET",
      // Named here, because the app's network layer would add the system, the exact version and the person's languages.
      headers: { Accept: "application/json", "User-Agent": "Ave", "Accept-Language": "en" },
      credentials: "omit", signal: AbortSignal.timeout(REPLY_MS), fetchImpl: this.deps.fetchImpl, maxRedirects: 2,
    });
    if (response.status === 429) throw new LocalModelFailure("rate-limited");
    if (response.status >= 500) throw new LocalModelFailure("unreachable");
    return response;
  }

  private async hubRows(query: string): Promise<Omit<OfferedModel, "bytes">[]> {
    const fields = ["downloads", "gated", "tags"].map((field) => `&expand[]=${field}`).join("");
    const response = await this.hub(`/api/models?${query}&filter=gguf&apps=ollama&sort=downloads&direction=-1&limit=${OFFERED_MODEL_LIMIT * 2}${fields}`);
    if (!response.ok) throw new LocalModelFailure("unreachable");
    return asList(JSON.parse(await readResponseTextLimited(response, LIST_MAX_BYTES))).flatMap((value) => {
      const { id, downloads, gated, tags } = asRecord(value);
      const words = asList(tags).filter((tag) => typeof tag === "string");
      if (typeof id !== "string" || !REPO.test(id) || words.includes("testing")) return [];
      const licence = words.find((tag) => tag.startsWith("license:"))?.slice("license:".length).slice(0, LICENCE_MAX_LENGTH) || null;
      return [{ repo: id, name: `hf.co/${id}:latest`, licence, downloads: asSize(downloads), gated: Boolean(gated),
        safeguardsRemoved: saysSafeguardsRemoved(id, words) }];
    });
  }

  /** The size of everything the server downloads for the repository: it reads the same answer. */
  private async hubSize(repo: string): Promise<number> {
    const response = await this.hub(`/v2/${repo}/manifests/latest`);
    if (!response.ok) return 0;
    const { layers, config } = asRecord(JSON.parse(await readResponseTextLimited(response, LIST_MAX_BYTES)));
    const sizes = [...asList(layers), config].map((part) => asSize(asRecord(part).size));
    return sizes.reduce((sum, size) => sum + size, 0);
  }
}
