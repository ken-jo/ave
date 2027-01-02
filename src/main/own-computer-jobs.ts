/** Jobs the owner's other computers handed over: kept on disk, run two at a time, stopped with their pairing. */
import { createSerialQueue } from "../lib/serial-queue.js";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { SubAgentRunner } from "../engine/subagent-runner.js";
import { t } from "../i18n/runtime.js";
import { isMissingPathError } from "../lib/atomic-file.js";
import { createLogger } from "../lib/logger.js";
import { A2ATaskState, isA2ATaskState, isA2ATerminalTaskState } from "../shared/a2a.js";
import { getTurnChangeReview, restoreCodeCheckpoint, type CodeRestoreResult } from "../memory/code-checkpoints.js";
import { maskSensitiveData } from "../shared/dlp.js";
import { isRecord, isStringArray } from "../shared/is-record.js";
import type { PairedPeer, WorkSource } from "./own-computer-way.js";
import { openFeatureNamespace, type FeatureNamespaceHandle } from "./storage/feature-namespace.js";

const log = createLogger("own-computers");
const FILE_NAME = "own-computer-jobs.json";
const RUNNING_LIMIT = 2;
const WAITING_LIMIT = 20;
const KEPT_LIMIT = 100;
const REFUSED_LIMIT = 50;
/** An answer stays under 60 KiB: this much for the result, the rest for its state and what was refused. */
const RESULT_JSON_BYTES = 48 * 1024;

export interface OwnComputerJob {
  readonly id: string;
  /** Chosen by the sender. Sending it again finds this job, because a lost answer looks like a lost request. */
  readonly messageId: string;
  readonly computerId: string;
  readonly folderId: string;
  /** Their names when it came, for the list after the permission ended. */
  readonly computer: string;
  readonly folder: string;
  readonly title: string;
  /** Kept until the job starts; afterwards it is in the job's conversation. */
  readonly text: string;
  readonly state: A2ATaskState;
  readonly updatedAt: number;
  readonly note?: string;
  readonly refused: readonly string[];
  readonly result?: string;
  readonly childSessionId?: string;
  /** The folder on this computer, to undo in. */
  readonly root?: string;
  /** Files it changed that can still be put back; gone once they were. */
  readonly undoable?: number;
}

export type JobRunner = Pick<SubAgentRunner, "runOwnComputerJob" | "stopOwnComputerJob" | "listRunStatuses">;

export interface OwnComputerJobs {
  /** The job for this message, started at most once. "busy": too many wait already. */
  start(peer: PairedPeer, folderId: string, messageId: string, text: string): Promise<OwnComputerJob | "busy">;
  /** The jobs of one computer in one folder, newest first. */
  list(computerId: string, folderId?: string): readonly OwnComputerJob[];
  /** Every job on record, newest first. */
  all(): readonly OwnComputerJob[];
  /** Put the files back that a finished job changed. */
  undo(id: string): Promise<CodeRestoreResult>;
  /** "ended": it was over already. */
  stop(id: string, reason: keyof typeof STOP_NOTES): Promise<"stopped" | "ended" | "unknown">;
  /** Stops what a computer handed over whose pairing is over, and starts what waits. */
  refresh(): void;
  /** Ave is quitting: stop dispatch now and let callers wait for writes already queued. */
  close(): Promise<void>;
}

const STOP_NOTES = {
  here: "ownComputerJob.stoppedHere",
  there: "ownComputerJob.stopped",
  cut: "ownComputerJob.cut",
  closed: "ownComputerJob.closed",
  quit: "ownComputerJob.interrupted",
} as const;

const isOver = ({ state }: OwnComputerJob) => isA2ATerminalTaskState(state);

function isJob(value: unknown): value is OwnComputerJob {
  return isRecord(value) && [value.id, value.messageId, value.computerId, value.folderId, value.computer, value.folder, value.title, value.text].every((entry) => typeof entry === "string")
    && isA2ATaskState(value.state) && typeof value.updatedAt === "number" && (value.undoable === undefined || typeof value.undoable === "number") && isStringArray(value.refused)
    && [value.note, value.result, value.childSessionId, value.root].every((entry) => entry === undefined || typeof entry === "string");
}

/** Shortened so that its JSON form fits; the whole text stays in the job's conversation. */
export function fitResult(text: string, limit = RESULT_JSON_BYTES): string {
  const size = (value: string) => Buffer.byteLength(JSON.stringify(value));
  if (size(text) <= limit) return text;
  const end = `\n\n${t("ownComputerJob.shortened")}`;
  let low = 0;
  let high = text.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (size(text.slice(0, middle) + end) <= limit) low = middle;
    else high = middle - 1;
  }
  return text.slice(0, low).replace(/[\uD800-\uDBFF]$/, "") + end;
}

export async function openOwnComputerJobs({ runner, ways, changed, namespace = openFeatureNamespace("tailnet-sharing", undefined, { role: "authority" }) }: {
  readonly runner: () => JobRunner | undefined;
  /** Every way a computer may hand over work; the first that knows it counts. Its notice stops at once what it no longer permits. */
  readonly ways: readonly WorkSource[];
  readonly changed: () => void;
  readonly namespace?: FeatureNamespaceHandle;
}): Promise<OwnComputerJobs> {
  let jobs: readonly OwnComputerJob[] = [];
  try {
    const saved: unknown = JSON.parse(await readFile(join(namespace.dir, FILE_NAME), "utf8"));
    if (!isRecord(saved) || saved.version !== 1 || !Array.isArray(saved.jobs) || !saved.jobs.every(isJob)) throw new Error("own-computer-jobs-invalid");
    // What ran when Ave ended may have done half of its work, so it is never started again by itself.
    jobs = saved.jobs.map((job) => job.state === A2ATaskState.WORKING
      ? { ...job, state: A2ATaskState.FAILED, note: t("ownComputerJob.interrupted") } : job);
  } catch (error) {
    if (!isMissingPathError(error)) throw new Error("own-computer-jobs-unreadable", { cause: error });
  }

  /** Not on disk yet, so not to be run. */
  const starting = new Map<string, Promise<void>>();
  const enqueue = createSerialQueue();
  const save = () => enqueue(() => namespace.writeJson(FILE_NAME, { version: 1, jobs }));
  const find = (id: string) => jobs.find((job) => job.id === id);
  const update = (id: string, patch: Partial<OwnComputerJob>, persist = true) => {
    jobs = jobs.map((job) => job.id === id ? { ...job, ...patch, updatedAt: Date.now() } : job);
    if (!persist) return Promise.resolve();
    changed();
    return save();
  };
  const inBackground = (saving: Promise<void>) => { saving.catch((err: unknown) => log.error({ err }, "own computer jobs were not saved")); };

  const peer = (computerId: string): PairedPeer | null => {
    for (const way of ways) {
      const found = way.peer(computerId);
      if (found) return found;
    }
    return null;
  };
  /** Permitted still, but over a way that is not there since this start: such a job waits until it is there again. */
  const isAway = (computerId: string) => ways.some((way) => way.isAway?.(computerId));
  const away = new Set<string>();
  /** What each job came in under. A later permission for the same computer does not carry it on. */
  const cameUnder = new Map<string, PairedPeer>();
  /** Still permitted, and in this folder. */
  const folderOf = ({ id, computerId, folderId }: OwnComputerJob) => cameUnder.get(id)?.isCurrent() === false ? undefined
    : peer(computerId)?.folders.find((folder) => folder.id === folderId);

  const countUndoable = async (id: string, cwd: string) => {
    const childSessionId = find(id)?.childSessionId;
    if (childSessionId === undefined) return 0;
    const read = await getTurnChangeReview(childSessionId, id, () => ({ cwd, extraAllowedDirectories: [] }));
    return read.ok ? read.review.files.length : 0;
  };

  const run = async (job: OwnComputerJob, from: PairedPeer, projectRoot: string, runOwnComputerJob: JobRunner["runOwnComputerJob"]) => {
    // On disk as started before it does anything: after a crash it must not run a second time.
    await update(job.id, { state: A2ATaskState.WORKING, text: "" });
    if (find(job.id)?.state !== A2ATaskState.WORKING) return;
    log.info({ job: job.id, computer: from.name }, "own computer job started");
    const { id: computerId } = from;
    const outcome = await runOwnComputerJob({
      id: job.id, title: `${from.name}: ${job.title}`, text: job.text, projectRoot,
      authority: { kind: "own-computer", actorId: `own-computer:${computerId}`, computer: from.name, isCurrent: () => folderOf(job) !== undefined && find(job.id)?.state === A2ATaskState.WORKING },
    }, {
      onLinked: ({ childSessionId }) => { inBackground(update(job.id, { childSessionId })); },
      onActivity: ({ entries }) => {
        const last = entries.findLast((entry) => entry.kind === "tool_group");
        const step = last?.kind === "tool_group" ? last.tools.at(-1)?.name : undefined;
        if (step !== undefined && step !== find(job.id)?.note) void update(job.id, { note: step }, false);
      },
      onToolRefused: (name) => {
        const refused = find(job.id)?.refused ?? [];
        if (refused.length < REFUSED_LIMIT) void update(job.id, { refused: [...refused, name] }, false);
      },
    });
    const undoable = await countUndoable(job.id, projectRoot);
    if (find(job.id)?.state !== A2ATaskState.WORKING) {
      // Stopped: what it had changed until then can be undone too.
      if (undoable) await update(job.id, { root: projectRoot, undoable });
      return;
    }
    const complete = outcome.ok && outcome.suspension === undefined;
    // The detail may name files of this computer, so it stays here.
    if (!outcome.ok) log.warn({ job: job.id, error: outcome.error }, "own computer job failed");
    const text = maskSensitiveData(outcome.summary).masked;
    await update(job.id, {
      state: complete ? A2ATaskState.COMPLETED : A2ATaskState.FAILED,
      note: complete ? undefined : outcome.ok ? t("ownComputerJob.unfinished") : t("ownComputerJob.failed"),
      ...(outcome.ok && text ? { result: fitResult(text) } : {}),
      ...(undoable ? { root: projectRoot, undoable } : {}),
    });
    log.info({ job: job.id, computer: from.name, complete, refused: find(job.id)?.refused.length }, "own computer job ended");
  };

  let closed = false;
  const startWaiting = () => {
    const active = runner();
    if (!active || closed) return;
    for (const job of jobs.toReversed()) {
      if (jobs.filter(({ state }) => state === A2ATaskState.WORKING).length >= RUNNING_LIMIT) return;
      if (job.state !== A2ATaskState.SUBMITTED || starting.has(job.id) || isAway(job.computerId)) continue;
      const from = peer(job.computerId);
      const folder = folderOf(job);
      if (!from || !folder) {
        inBackground(update(job.id, { state: A2ATaskState.FAILED, note: t("ownComputerJob.folderGone"), text: "" }));
        continue;
      }
      void run(job, from, folder.path, (...args) => active.runOwnComputerJob(...args)).catch((err: unknown) => {
        log.error({ err, job: job.id }, "own computer job failed");
        if (find(job.id)?.state === A2ATaskState.WORKING) inBackground(update(job.id, { state: A2ATaskState.FAILED, note: t("ownComputerJob.failed") }));
      }).finally(() => {
        cameUnder.delete(job.id);
        startWaiting();
      });
    }
  };

  const stop: OwnComputerJobs["stop"] = async (id, reason) => {
    const job = find(id);
    if (!job) return "unknown";
    if (isOver(job)) return "ended";
    // The new state comes first: it takes the job's authority away before the run hears of it.
    const saving = update(id, { state: A2ATaskState.CANCELED, text: "", note: t(STOP_NOTES[reason]) });
    if (job.childSessionId) runner()?.stopOwnComputerJob(id, job.childSessionId);
    log.info({ job: id, reason }, "own computer job stopped");
    await saving;
    return "stopped";
  };

  const refresh = () => {
    for (const job of jobs) {
      if (isOver(job)) continue;
      if (isAway(job.computerId)) {
        away.add(job.id);
        continue;
      }
      if (folderOf(job)) {
        const from = peer(job.computerId);
        // Waited since before Ave started.
        if (from && !cameUnder.has(job.id)) cameUnder.set(job.id, from);
        continue;
      }
      // Ave quits, or the way it came over did not outlive the restart: nobody took the permission away.
      const reason = closed || !(cameUnder.has(job.id) || away.has(job.id)) ? "quit"
        : ways.some((way) => way.isClosed?.(job.computerId)) ? "closed" : "cut";
      void stop(job.id, reason).catch((err: unknown) => log.error({ err }, "own computer jobs were not saved"));
    }
    startWaiting();
  };
  for (const way of ways) way.subscribe(refresh);

  return {
    close() { closed = true; return enqueue.flush(); },
    async start(from, folderId, messageId, text) {
      const { id: computerId, name: computer, folders } = from;
      const known = jobs.find((job) => job.computerId === computerId && job.messageId === messageId);
      if (known) {
        await starting.get(known.id);
        return find(known.id) ?? known;
      }
      if (jobs.filter((job) => !isOver(job)).length >= WAITING_LIMIT) return "busy";
      const job: OwnComputerJob = {
        id: randomUUID(), messageId, computerId, folderId, computer, folder: folders.find(({ id }) => id === folderId)?.name ?? "", title: (text.trim().split("\n", 1)[0] ?? "").slice(0, 80), text,
        state: A2ATaskState.SUBMITTED, updatedAt: Date.now(), refused: [],
      };
      cameUnder.set(job.id, from);
      const over = jobs.filter(isOver);
      jobs = [job, ...jobs.filter((entry) => !isOver(entry) || over.indexOf(entry) < KEPT_LIMIT)];
      changed();
      const saving = save();
      starting.set(job.id, saving);
      try {
        await saving;
      } catch (error) {
        jobs = jobs.filter(({ id }) => id !== job.id);
        cameUnder.delete(job.id);
        throw error;
      } finally {
        starting.delete(job.id);
      }
      startWaiting();
      return find(job.id) ?? job;
    },
    list: (computerId, folderId) => jobs.filter((job) => job.computerId === computerId && (folderId === undefined || job.folderId === folderId)).map((job) =>
      job.state === A2ATaskState.WORKING && runner()?.listRunStatuses(job.id)[0]?.status === "waiting" ? { ...job, note: t("ownComputerJob.asking") } : job),
    all: () => jobs,
    stop,
    async undo(id) {
      const job = find(id);
      if (!job?.undoable || !job.childSessionId || job.root === undefined) return { ok: false, error: "code-checkpoint-unavailable" };
      const restored = await restoreCodeCheckpoint(job.childSessionId, id, { cwd: job.root, extraAllowedDirectories: [] });
      if (restored.ok) await update(id, { undoable: undefined });
      return restored;
    },
    refresh,
  };
}
