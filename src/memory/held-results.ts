// What the safety filter held back, and the passages the person sees. Kept apart from the conversation: whatever reads a session's rows
// finds only the mark there. The agent's shell cannot read the folder, its file tools only after the person allows it on a card
// (src/permissions/sensitive-paths.ts).
import { createHash } from "node:crypto";
import { lstat, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { createLogger } from "../lib/logger.js";
import { openFeatureNamespace, removeDamageCopy } from "../main/storage/feature-namespace.js";
import { bindAveHomeFiles } from "../shared/ave-home-authority.js";
import { isRecord } from "../shared/is-record.js";
import type { HeldResultDetail } from "../shared/safety-filter.js";

const log = createLogger("held-results");
const namespace = openFeatureNamespace("safety-filter", undefined, { role: "authority" });
const MAX_RECORDS = 50;
const ID = /^[0-9a-f-]{36}$/;

export interface HeldRecord extends HeldResultDetail {
  toolName: string;
  /** Only while the person can still show it. */
  content?: string;
}

const folderOf = (sessionId: string) => createHash("sha256").update(sessionId).digest("hex").slice(0, 32);
const fileOf = (sessionId: string, id: string) => join(folderOf(sessionId), `${id}.json`);
function validHeldRecord(raw: unknown): raw is HeldRecord {
  if (!isRecord(raw) || typeof raw.source !== "string" || typeof raw.toolName !== "string"
    || (raw.passage !== undefined && typeof raw.passage !== "string")
    || (raw.content !== undefined && typeof raw.content !== "string")) return false;
  if (raw.canShow !== undefined) return raw.canShow === true && raw.answer === undefined && raw.content !== undefined;
  return raw.answer === "shown" || ((raw.answer === "kept" || raw.answer === undefined) && raw.content === undefined);
}

const heldOptions = { validate: validHeldRecord };
async function read(sessionId: string, id: string): Promise<HeldRecord | null> {
  const raw = await namespace.readJson<unknown>(fileOf(sessionId, id), null, heldOptions);
  return validHeldRecord(raw) ? raw : null;
}

/** Records still being completed. */
const open = new Map<string, Promise<void>>();
/** Keep only ids, never content. After attachment a failed write owes cleanup, not another delivery. */
type ShownIndex = Map<string, "waiting" | "delivered">;
const shown = new Map<string, Promise<ShownIndex>>();

/** The conversation's folder to write in. A link in its place is refused, not followed. */
async function ownFolder(sessionId: string): Promise<string> {
  const folder = await namespace.childDir(folderOf(sessionId));
  if (!(await lstat(folder)).isDirectory()) throw new Error("The folder of held results is not a plain directory");
  return folder;
}

async function write(sessionId: string, id: string, record: HeldRecord): Promise<void> {
  await ownFolder(sessionId);
  await namespace.writeJson(fileOf(sessionId, id), record, heldOptions);
}

async function dropOldest(sessionId: string): Promise<void> {
  const folder = await ownFolder(sessionId);
  const names = (await readdir(folder)).filter(name => name.endsWith(".json"));
  if (names.length <= MAX_RECORDS) return;
  const aged = await Promise.all(names.map(async (name) => ({ name, at: (await stat(join(folder, name))).mtimeMs })));
  const files = bindAveHomeFiles(folder);
  for (const { name } of aged.sort((a, b) => a.at - b.at).slice(0, names.length - MAX_RECORDS)) {
    await removeDamageCopy(join(folder, name));
    await files.remove(join(folder, name), { force: true });
  }
}

/** Keeps a result for the person beside the turn, which waits for neither the file nor the passage. */
export function keepForPerson(sessionId: string, id: string, record: HeldRecord, findPassage: () => Promise<string | undefined>): void {
  const work = (async () => {
    await write(sessionId, id, record);
    const passage = await findPassage();
    if (passage) await write(sessionId, id, { ...record, passage });
    await dropOldest(sessionId);
  })().catch((error: unknown) => { log.warn({ err: error }, "could not keep what the safety filter found"); }).finally(() => { open.delete(id); });
  open.set(id, work);
}

export async function readHeldResult(sessionId: string, id: string): Promise<HeldResultDetail | undefined> {
  if (!ID.test(id)) return undefined;
  await open.get(id);
  const record = await read(sessionId, id);
  if (!record) return undefined;
  const { source, passage, answer, canShow } = record;
  return { source, ...(passage ? { passage } : {}), ...(answer ? { answer } : {}), ...(canShow ? { canShow } : {}) };
}

function shownIn(sessionId: string): Promise<ShownIndex> {
  let ids = shown.get(sessionId);
  if (!ids) {
    ids = (async () => {
      const names = await readdir(join(namespace.dir, folderOf(sessionId))).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return [];
        throw error;
      });
      const waiting: ShownIndex = new Map();
      for (const name of names) {
        const id = name.slice(0, -".json".length);
        const record = ID.test(id) ? await read(sessionId, id) : null;
        if (record?.answer === "shown" && record.content !== undefined) waiting.set(id, "waiting");
      }
      return waiting;
    })();
    shown.set(sessionId, ids);
    void ids.catch(() => { if (shown.get(sessionId) === ids) shown.delete(sessionId); });
  }
  return ids;
}

/** The person's one answer. False when the result is gone or already has another answer. */
export async function answerHeldResult(sessionId: string, id: string, answer: "shown" | "kept"): Promise<boolean> {
  if (!ID.test(id)) return false;
  await open.get(id);
  const waiting = await shownIn(sessionId);
  const record = await read(sessionId, id);
  if (!record?.canShow) return false;
  const { content, canShow: _asked, ...rest } = record;
  await write(sessionId, id, { ...rest, answer, ...(answer === "shown" ? { content } : {}) });
  if (answer === "shown") waiting.set(id, "waiting");
  return true;
}

/** What the person chose to show since the last request. The caller calls `delivered` once the conversation holds it. */
export async function takeShownResults(sessionId: string): Promise<{ results: HeldRecord[]; delivered: () => Promise<void> }> {
  const index = await shownIn(sessionId).catch(() => {
    log.warn("Could not check held results, deferring until the next request");
    return undefined;
  });
  if (!index) return { results: [], delivered: async () => {} };

  const retire = async (id: string, { content: _delivered, ...rest }: HeldRecord) => {
    try {
      await write(sessionId, id, rest);
      index.delete(id);
    } catch {
      log.warn("Could not clear an attached result, deferring cleanup");
    }
  };

  const taken: { id: string; record: HeldRecord }[] = [];
  for (const id of index.keys()) {
    const record = await read(sessionId, id).catch(() => {
      log.warn("Could not read a held result, deferring until the next request");
      return null;
    });
    if (record?.answer !== "shown" || record.content === undefined) continue;
    const state = index.get(id);
    if (state === "delivered") await retire(id, record);
    else if (state === "waiting") taken.push({ id, record });
  }
  return {
    results: taken.map(({ record }) => record),
    delivered: async () => {
      // Mark the entire batch before the first await. A locked file must not
      // cause this or a later entry to appear in another request.
      for (const { id } of taken) index.set(id, "delivered");
      for (const { id, record } of taken) await retire(id, record);
    },
  };
}

/** Invalidate the delivery list when the conversation's files are retired. */
export function forgetHeldResults(sessionId: string): void {
  shown.delete(sessionId);
}

/** Goes with the conversation. */
export async function deleteHeldResults(sessionId: string): Promise<void> {
  forgetHeldResults(sessionId);
  const folder = join(namespace.dir, folderOf(sessionId));
  await bindAveHomeFiles(folder).remove(folder, { recursive: true, force: true });
}
