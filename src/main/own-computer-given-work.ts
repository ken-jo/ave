/** Work this computer handed to others: which of them take work and in which folders, and what became of each job. Knows nothing about
 * the way. A job is on disk before it is sent and keeps its message id, so asking again after a lost answer starts nothing twice. */
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { isMissingPathError } from "../lib/atomic-file.js";
import { createLogger } from "../lib/logger.js";
import { isRecord } from "../shared/is-record.js";
import type { GivenJob, GiveWorkResult, WorkFolder } from "../shared/own-computers.js";
import type { OwnComputerJobClient } from "./own-computer-job-client.js";
import { openFeatureNamespace, type FeatureNamespaceHandle } from "./storage/feature-namespace.js";

const log = createLogger("own-computers");
const FILE_NAME = "given-work.json";
const KEPT_LIMIT = 50;
const ASK_AGAIN_MS = 2_000;
const UNREACHED_ASK_AGAIN_MS = 10_000;

interface Worker {
  readonly computerId: string;
  readonly name: string;
  readonly folders: readonly WorkFolder[];
  /** Ended here while the other computer could not be reached; it is told at the next contact. */
  readonly leaving?: true;
}

const isText = (value: unknown): value is string => typeof value === "string" && value.length > 0;
const isFolder = (value: unknown): value is WorkFolder => isRecord(value) && isText(value.id) && isText(value.name);
const isWorker = (value: unknown): value is Worker => isRecord(value) && isText(value.computerId) && isText(value.name)
  && Array.isArray(value.folders) && value.folders.every(isFolder);
const isGivenJob = (value: unknown): value is GivenJob => isRecord(value)
  && [value.id, value.conversationId, value.computerId, value.computerName, value.text].every(isText) && isFolder(value.folder)
  && typeof value.createdAt === "number" && (value.job === null || isRecord(value.job)) && typeof value.reached === "boolean";

const isGivenJobOver = ({ failure, job }: GivenJob): boolean => failure !== undefined || job?.phase === "done" || job?.phase === "failed" || job?.phase === "stopped";

export interface GivenWork {
  workers(): readonly Worker[];
  /** Ask the paired computers which folders they let this one work in, each when its wait is over. After an act of the person (`now`)
   * and after a pairing all that is open there is asked at once. */
  check(now?: boolean): Promise<void>;
  /** This computer paired: a permission given up before and not yet heard there must not end the new one. */
  paired(computerId: string): void;
  give(input: { readonly conversationId: string; readonly computerId: string; readonly folderId: string; readonly text: string }): Promise<GiveWorkResult>;
  jobs(conversationId: string): readonly GivenJob[];
  stop(id: string): Promise<boolean>;
  /** Take a job off its conversation. */
  close(id: string): Promise<boolean>;
  /** Give up the permission from this side; its jobs stop there. */
  leave(computerId: string): Promise<boolean>;
  /** After a pairing ended: nothing can be asked over it any more. */
  refresh(): void;
  dispose(): void;
}

export async function openGivenWork({ client, computers, askAgainMs, left, keepConversation, changed, namespace = openFeatureNamespace("tailnet-sharing", undefined, { role: "authority" }) }: {
  readonly client: OwnComputerJobClient;
  /** The computers this one is paired with. */
  readonly computers: () => readonly { readonly id: string; readonly name: string }[];
  /** Where a question costs something, it is asked less often: how long to wait after the last result. */
  readonly askAgainMs?: (computerId: string, last: "reached" | "unreached" | "refused") => number | undefined;
  /** The other computer has heard that this one gives the permission up. */
  readonly left?: (computerId: string) => void;
  /** A conversation that has no message yet is saved, so that the job is found again. */
  readonly keepConversation: (id: string, title: string) => Promise<void>;
  readonly changed: () => void;
  readonly namespace?: FeatureNamespaceHandle;
}): Promise<GivenWork> {
  let workers: readonly Worker[] = [];
  let jobs: readonly GivenJob[] = [];
  try {
    const saved: unknown = JSON.parse(await readFile(join(namespace.dir, FILE_NAME), "utf8"));
    if (!isRecord(saved) || saved.version !== 1 || !Array.isArray(saved.workers) || !saved.workers.every(isWorker)
      || !Array.isArray(saved.jobs) || !saved.jobs.every(isGivenJob)) throw new Error("given-work-invalid");
    ({ workers, jobs } = saved as { workers: readonly Worker[]; jobs: readonly GivenJob[] });
  } catch (error) {
    if (!isMissingPathError(error)) throw new Error("given-work-unreadable", { cause: error });
  }

  let written: Promise<void> = Promise.resolve();
  const save = () => {
    changed();
    written = written.catch(() => undefined).then(() => namespace.writeJson(FILE_NAME, { version: 1, workers, jobs }));
    return written;
  };
  const saveInBackground = () => { save().catch((err: unknown) => log.error({ err }, "given work was not saved")); };
  const find = (id: string) => jobs.find((job) => job.id === id);
  const update = (id: string, patch: Partial<GivenJob>) => {
    const before = find(id);
    if (!before) return;
    const after = { ...before, ...patch };
    if (JSON.stringify(after) === JSON.stringify(before)) return;
    jobs = jobs.map((job) => job.id === id ? after : job);
    saveInBackground();
  };
  const setWorker = (computerId: string, worker: Worker | null) => {
    const before = workers.find((entry) => entry.computerId === computerId);
    if (JSON.stringify(before ?? null) === JSON.stringify(worker)) return;
    workers = [...workers.filter((entry) => entry.computerId !== computerId), ...(worker ? [worker] : [])];
    saveInBackground();
  };

  /** Hand a job over, or ask how it is going: the first is repeated until the other computer has answered once. */
  const ask = async ({ id, computerId, folder, text, job }: GivenJob) => {
    const answer = job ? await client.read(computerId, folder.id, job.id) : await client.send(computerId, folder.id, id, text);
    if (answer.ok) update(id, { job: answer.job, reached: true });
    else if (answer.error === "no-answer") update(id, { reached: false });
    else update(id, { failure: answer.error, reached: true });
    return answer;
  };

  const isLeaving = (computerId: string) => workers.some((worker) => worker.computerId === computerId && worker.leaving);
  /** Until the other computer has heard it, what runs there goes on. */
  const tellLeft = async (computerId: string) => {
    // Paired anew in the meantime: the answer is about the pairing before.
    if (!await client.leave(computerId) || !isLeaving(computerId)) return;
    setWorker(computerId, null);
    left?.(computerId);
  };

  /** One for each computer, so that none waits for another. */
  const timers = new Map<string, { readonly timer: NodeJS.Timeout; readonly due: number }>();
  const asking = new Map<string, Promise<unknown>>();
  let disposed = false;
  const askOpen = async (computerId: string) => {
    while (asking.has(computerId)) await asking.get(computerId);
    clearTimeout(timers.get(computerId)?.timer);
    timers.delete(computerId);
    const answers = Promise.all([
      ...jobs.filter((job) => job.computerId === computerId && !isGivenJobOver(job)).map(ask),
      ...(isLeaving(computerId) ? [tellLeft(computerId)] : []),
    ]).catch((err: unknown) => log.warn({ err }, "given work could not be asked for"));
    asking.set(computerId, answers);
    await answers;
    asking.delete(computerId);
    follow();
  };
  const follow = () => {
    if (disposed) return;
    const allOpen = jobs.filter((job) => !isGivenJobOver(job));
    for (const computerId of new Set([...allOpen, ...workers.filter(({ leaving }) => leaving)].map((entry) => entry.computerId))) {
      if (asking.has(computerId)) continue;
      const isReached = allOpen.some((job) => job.computerId === computerId && job.reached);
      const wait = askAgainMs?.(computerId, isReached ? "reached" : "unreached") ?? (isReached ? ASK_AGAIN_MS : UNREACHED_ASK_AGAIN_MS);
      const due = Date.now() + wait;
      const planned = timers.get(computerId);
      // The last result can shorten a wait that has begun.
      if (planned && planned.due <= due) continue;
      clearTimeout(planned?.timer);
      const timer = setTimeout(() => { void askOpen(computerId); }, wait);
      timer.unref();
      timers.set(computerId, { timer, due });
    }
  };
  /** When each computer was last asked for its folders, and whether it refused. */
  const folderAsks = new Map<string, { readonly at: number; readonly refused: boolean }>();
  const isFoldersDue = (computerId: string) => {
    const last = folderAsks.get(computerId);
    const wait = last && askAgainMs?.(computerId, last.refused ? "refused" : "unreached");
    return !last || wait === undefined || Date.now() - last.at >= wait;
  };
  /** Paired since the last check. */
  const renewed = new Set<string>();
  follow();

  return {
    workers: () => workers.filter(({ leaving }) => !leaving),

    async check(now = false) {
      await Promise.all(computers().map(async ({ id: computerId, name }) => {
        const isAtOnce = renewed.delete(computerId) || now;
        const isCostly = askAgainMs?.(computerId, "unreached") !== undefined;
        if (isLeaving(computerId)) {
          if (isAtOnce || !isCostly) await askOpen(computerId);
          return;
        }
        if (!isAtOnce && !isFoldersDue(computerId)) return;
        const at = Date.now();
        folderAsks.set(computerId, { at, refused: false });
        if (isAtOnce && isCostly) await askOpen(computerId);
        const answer = await client.folders(computerId);
        folderAsks.set(computerId, { at, refused: answer === "not-permitted" });
        follow();
        // No answer says nothing about the permission.
        if (answer === null || !computers().some(({ id }) => id === computerId) || workers.find((entry) => entry.computerId === computerId)?.leaving) return;
        setWorker(computerId, answer === "not-permitted" ? null : { computerId, name, folders: answer });
      }));
    },

    paired(computerId) {
      if (isLeaving(computerId)) setWorker(computerId, null);
      renewed.add(computerId);
    },

    async give({ conversationId, computerId, folderId, text }) {
      const worker = workers.find((entry) => entry.computerId === computerId && !entry.leaving);
      const folder = worker?.folders.find(({ id }) => id === folderId);
      if (!worker || !folder) return { ok: false, error: "not-permitted" };
      await keepConversation(conversationId, (text.trim().split("\n", 1)[0] ?? "").slice(0, 80));
      const job: GivenJob = { id: randomUUID(), conversationId, computerId, computerName: worker.name, folder, text, createdAt: Date.now(), job: null, reached: true };
      const over = jobs.filter(isGivenJobOver);
      jobs = [job, ...jobs.filter((entry) => !isGivenJobOver(entry) || over.indexOf(entry) < KEPT_LIMIT)];
      try {
        await save();
      } catch (error) {
        jobs = jobs.filter(({ id }) => id !== job.id);
        changed();
        throw error;
      }
      const answer = await ask(job);
      if (!answer.ok && answer.error !== "no-answer") {
        // Nothing started there: the text goes back to the person.
        jobs = jobs.filter(({ id }) => id !== job.id);
        saveInBackground();
        return { ok: false, error: answer.error };
      }
      follow();
      return { ok: true };
    },

    jobs: (conversationId) => jobs.filter((job) => job.conversationId === conversationId).toReversed(),

    async stop(id) {
      const given = find(id);
      if (!given?.job || isGivenJobOver(given)) return false;
      const answer = await client.stop(given.computerId, given.folder.id, given.job.id);
      if (answer.ok) update(id, { job: answer.job, reached: true });
      return answer.ok;
    },

    async close(id) {
      const given = find(id);
      // One that may still be running stays in sight.
      if (!given || (!isGivenJobOver(given) && given.reached)) return false;
      jobs = jobs.filter((job) => job.id !== id);
      await save();
      return true;
    },

    async leave(computerId) {
      const worker = workers.find((entry) => entry.computerId === computerId && !entry.leaving);
      if (!worker) return false;
      workers = workers.map((entry) => entry === worker ? { ...worker, leaving: true } : entry);
      jobs = jobs.map((job) => job.computerId === computerId && !isGivenJobOver(job) ? { ...job, failure: "not-permitted" } : job);
      await save();
      log.info({ computer: worker.name }, "work connection ended from here");
      await askOpen(computerId);
      return true;
    },

    refresh() {
      const paired = new Set(computers().map(({ id }) => id));
      if (workers.every(({ computerId }) => paired.has(computerId)) && jobs.every((job) => paired.has(job.computerId) || isGivenJobOver(job))) return;
      workers = workers.filter(({ computerId }) => paired.has(computerId));
      jobs = jobs.map((job) => paired.has(job.computerId) || isGivenJobOver(job) ? job : { ...job, failure: "not-paired" });
      saveInBackground();
    },

    dispose() {
      disposed = true;
      for (const { timer } of timers.values()) clearTimeout(timer);
    },
  };
}
