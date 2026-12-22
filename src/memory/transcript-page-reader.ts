import { lstatSync } from "node:fs";
import { dirname } from "node:path";
import { serialize } from "node:v8";
import type { GenericMessage } from "../engine/llm/types.js";
import { serializeHistoryMessage } from "../shared/chat-history.js";
import { isPlainRecord } from "../shared/is-record.js";
import { PAGE_BYTES, PAGE_ENTRIES, pageEntry, pageSchedule, type DisplayPage, type PageRequests } from "../shared/transcript-pages.js";
import { isScheduleRunRecord, storedSchedule } from "./session-scan.js";
import type { SessionRepository } from "./session-repository.js";
import { type RangeReader, ROW_FLAGS, toolIds } from "./transcript-cursor.js";
import { accessTranscript, type Snapshot } from "./transcript-index.js";
import { BLOCK, check, fingerprint, get, readAt, same, type SourceVersion, sourceVersion } from "./transcript-index-format.js";

const TARGET = 256 * 1024;
const HEADER = 2048;
const MAX_ROW = PAGE_BYTES - HEADER;
type Entry = DisplayPage["entries"][number];
type Dependency = Extract<Entry, { kind: "message" }>["dependencies"][number];
type Header = Omit<DisplayPage, "entries" | "schedules" | "requestId" | "handle" | "version" | "before" | "after" | "active">;
export interface PageBody {
  header: Header;
  payload: Uint8Array;
  cacheable: boolean;
  artifacts?: ReadonlyMap<string, SourceVersion>;
  scheduleEnd: number;
  scheduleLimit: number;
}
export interface PageRange {
  direction: PageRequests["read"]["range"]["direction"];
  boundary: number;
  scheduleBoundary?: number;
  limit: number;
}

function prefix(reader: RangeReader, first: number, turn: number, schedules: number) {
  const { dir } = reader;
  const counts = [0, 0, 0, 0, 0];
  let node = dir.trees.get("turns");
  while (node?.level) {
    node = dir.children(node).find(child => {
      if (child.last >= turn) return true;
      for (let i = 1; i < counts.length; i++) counts[i] += child.totals[i];
      return false;
    });
  }
  if (node) for (const row of dir.leaf(node)) {
    if (get(row, 0) >= turn) break;
    for (let i = 1; i < counts.length; i++) counts[i] += get(row, 16 + i * 8);
  }
  const start = first < reader.root.rows ? dir.at("turns", turn) : undefined;
  const origin = start ? get(start, 8) : first;
  check(first - origin <= 65536, "resource");
  for (const row of dir.range("rows", origin, first - 1)) {
    const flags = row.readUInt16LE(64);
    counts[1] += row.readUInt16LE(66);
    const user = !!(flags & ROW_FLAGS.start) && !(flags & ROW_FLAGS.imported);
    counts[2] += Number(user || !!(flags & ROW_FLAGS.answer));
    counts[3] += Number(user);
    counts[4] += Number(!!(flags & ROW_FLAGS.answer));
  }
  const time = start?.readDoubleLE(88);
  return {
    preceding: { entries: counts[1], stars: counts[2], users: counts[3], answers: counts[4], schedules },
    continuesTurn: origin < first, previousAnswer: !!start?.[81],
    ...(start?.[80] ? { checkpointTime: start.readDoubleLE(72) } : {}),
    ...(Number.isFinite(time) ? { scheduleTime: time } : {}),
  };
}

function schedulesBefore({ dir }: RangeReader, first: number) {
  let schedules = 0;
  let node = dir.trees.get("schedules");
  while (node?.level) {
    node = dir.children(node).find(child => {
      if (child.last >= first) return true;
      schedules += child.count;
      return false;
    });
  }
  if (node) for (const row of dir.leaf(node)) {
    if (get(row, 0) >= first) break;
    schedules++;
  }
  return schedules;
}

// Schedules at a single ordinal can span several pages. Seek by absolute rank
// using subtree counts, so resuming a tied batch never rescans its prefix.
function scheduleAt({ dir }: RangeReader, rank: number) {
  const tree = dir.trees.get("schedules");
  check(tree && rank >= 0 && rank < tree.count, "cursor");
  let node = tree;
  while (node.level) {
    const next = dir.children(node).find(child => {
      if (rank < child.count) return true;
      rank -= child.count;
      return false;
    });
    check(next);
    node = next;
  }
  return dir.leaf(node)[rank];
}

function select(reader: RangeReader, { boundary, direction, limit, scheduleBoundary }: PageRange) {
  const reverse = direction === "latest" || direction === "before";
  const { dir } = reader;
  check(boundary >= 0 && boundary <= limit && limit <= reader.root.rows, "cursor");
  let first = boundary;
  if (direction === "around") {
    const owner = get(dir.at("turns", get(dir.at("rows", first), 32)), 8);
    if (first - owner < PAGE_ENTRIES) first = owner;
  }
  const scheduleLimit = limit === reader.root.rows ? dir.trees.get("schedules")?.count ?? 0 : schedulesBefore(reader, limit);
  const initial = scheduleBoundary ?? (reverse ? scheduleLimit : schedulesBefore(reader, first));
  check(initial >= 0 && initial <= scheduleLimit, "cursor");
  let pos = first, rank = initial;
  const items: { row: Buffer; schedule: boolean }[] = [];
  let bytes = 0, turns = 0, previous = -1, complete = 0, units = 0;
  let candidate: Buffer | undefined;
  while (units < PAGE_ENTRIES) {
    if (!candidate && (reverse ? rank > 0 : rank < scheduleLimit)) candidate = scheduleAt(reader, reverse ? rank - 1 : rank);
    const schedule = !!candidate && get(candidate, 0) === pos;
    if (!schedule && (reverse ? pos === 0 : pos === limit)) break;
    const row = schedule ? candidate : dir.at("rows", reverse ? pos - 1 : pos);
    if (!schedule && get(row, 32) !== previous) {
      complete = items.length;
      if (turns === 16 || bytes >= TARGET) break;
      turns++;
      previous = get(row, 32);
    }
    const size = schedule ? get(row, 24) - get(row, 16) : get(row, 16) - get(row, 8);
    const weight = schedule ? 1 : Math.max(1, row.readUInt16LE(66));
    if (items.length && (units + weight > PAGE_ENTRIES || bytes + size > MAX_ROW)) {
      if (complete) items.length = complete;
      break;
    }
    units += weight;
    bytes += size;
    items.push({ row, schedule });
    if (schedule) {
      rank += reverse ? -1 : 1;
      candidate = undefined;
    } else pos += reverse ? -1 : 1;
  }
  return { items, first, initial, scheduleLimit, reverse };
}

function encodeSchedule(reader: RangeReader, row: Buffer) {
  const ordinal = get(row, 0), recordedAt = row.readDoubleLE(32);
  const start = get(row, 16), end = get(row, 24);
  if (end - start <= MAX_ROW) {
    const raw = JSON.parse(reader.span(start, end));
    const valid = isScheduleRunRecord(raw) && storedSchedule(raw);
    check(valid && valid.recordedAt === recordedAt);
    const item = { ordinal, recordedAt, id: valid.id, title: valid.title, status: valid.run.status };
    if (fits(item, MAX_ROW) && pageSchedule.safeParse(item).success) return JSON.stringify(item);
  }
  return JSON.stringify({ ordinal, recordedAt, kind: "large-block" });
}

function displayMessage(raw: unknown, ordinal: number) {
  check(isPlainRecord(raw) && ["user", "assistant", "tool_result"].includes(String(raw.role)));
  if (Array.isArray(raw.toolCalls) && raw.toolCalls.length > PAGE_ENTRIES) return;
  const message = serializeHistoryMessage(raw as unknown as GenericMessage, ordinal);
  if (message.toolCalls) message.toolCalls = message.toolCalls.map(({ id, name }) => ({ id, name }));
  if (message.checkpointMeta) {
    const { removedMessages, freedTokens, compactNum, contextTokensAfter, trigger, compactStatus, summaryCounts } = message.checkpointMeta;
    message.checkpointMeta = { removedMessages, freedTokens, compactNum, contextTokensAfter, trigger, compactStatus, summaryCounts };
  }
  if (message.turnSummary) {
    const { endedByEndTurn, turnDurationMs, toolCount, cumulativeToolMs, tokensIn, freshInputTokens, tokensOut } = message.turnSummary;
    message.turnSummary = { endedByEndTurn, turnDurationMs, toolCount, cumulativeToolMs, tokensIn, freshInputTokens, tokensOut };
  }
  if (message.subAgentReport) message.subAgentReport = { title: message.subAgentReport.title };
  return message;
}

// Large stored results have a sparse field directory. Read verified slices only,
// and keep masking at display time so a cached index never freezes a privacy policy.
function resultProjection(reader: RangeReader, row: Buffer) {
  const start = get(row, 8), end = get(row, 16);
  const flags = row.readUInt16LE(64);
  if (!(flags & ROW_FLAGS.result) || flags & ROW_FLAGS.journal || end - start <= BLOCK) return;
  const fields = reader.dir.at("resultFields", get(row, 0));
  let bytes = 0;
  function field(offset: number, limit: number): string | undefined {
    const a = start + fields.readUInt32LE(offset), b = start + fields.readUInt32LE(offset + 4);
    check(a <= b && b <= end);
    if (a === b || b - a > limit) return;
    bytes += b - a;
    const value = JSON.parse(reader.span(a, b));
    check(typeof value === "string");
    return value;
  }
  const toolUseId = field(8, 6 * 1024 + 2);
  const permissionReview = { status: field(16, 128), verdictLevel: field(24, 64), reason: field(32, BLOCK) };
  return { bytes, raw: { role: "tool_result", content: "", toolUseId, meta: { permissionReview } } };
}

// Stream postings in original order. A result without a start creates a fallback row in restored history.
// The first verdict owns the slot even when a later verdict replaces its contents.
function dependencies(reader: RangeReader, limit: number) {
  const cache = new Map<string, Dependency>();
  let remaining = 4 * 1024 * 1024;
  return (toolUseId: string) => {
    const found = cache.get(toolUseId);
    if (found) return found;
    const result: Dependency = { toolUseId, group: 0, order: 0, revision: 0, hasRow: false };
    let visited = 0;
    let call: { ordinal: number; ids: string[] } | undefined;
    for (const link of reader.dir.range("tools", fingerprint(toolUseId))) {
      const ordinal = get(link, 8);
      if (ordinal >= limit) continue;
      const b = reader.dir.at("rows", ordinal);
      if (++visited > 1024) return;
      // A recovered cancellation spans the entire tool batch. Its verified
      // assistant and call slot identify the result without reading that tail.
      const flags = b.readUInt16LE(64);
      if (flags & ROW_FLAGS.journal && flags & ROW_FLAGS.result && !link[28]) {
        if (call?.ordinal === get(b, 48) - 1 && call.ids[get(b, 56)] === toolUseId) result.revision = ordinal;
        continue;
      }
      const projection = resultProjection(reader, b);
      const cost = projection?.bytes ?? get(b, 16) - get(b, 8);
      remaining -= cost;
      if (remaining < 0 || cost > MAX_ROW || (projection && !projection.raw.toolUseId)) return;
      const raw = projection?.raw ?? reader.message(b);
      const ids = toolIds(raw);
      if (!ids.includes(toolUseId)) continue;
      if (link[29]) call = { ordinal, ids };
      result.hasRow = true;
      result.revision = ordinal;
      if (!link[28]) continue;
      const verdict = displayMessage(raw, ordinal)?.permissionReview;
      if (!verdict) continue;
      result.firstReview ??= ordinal;
      result.lastReview = ordinal;
      result.verdict = verdict;
      result.group = get(link, 16);
      result.order = link.readUInt32LE(24);
    }
    check(result.hasRow);
    cache.set(toolUseId, result);
    return result;
  };
}

// Check expansion before stringification, including repeated shared verdicts and escaped control characters.
function fits(value: unknown, available: number) {
  let left = available;
  function visit(v: unknown): boolean {
    if (typeof v === "string") {
      if (v.length > left) return false;
      left -= Buffer.byteLength(JSON.stringify(v));
    } else if (typeof v === "number") {
      if (!Number.isFinite(v) || Object.is(v, -0)) return false;
      left -= String(v).length;
    } else if (Array.isArray(v)) {
      left -= 2 + Math.max(0, v.length - 1);
      return v.every(visit) && left >= 0;
    } else if (isPlainRecord(v)) {
      left -= 2;
      let comma = 0;
      for (const [key, child] of Object.entries(v)) {
        if (child === undefined) continue;
        left -= 1 + comma;
        if (!visit(key) || !visit(child)) return false;
        comma = 1;
      }
    } else left -= v === false ? 5 : 4;
    return left >= 0;
  }
  return visit(value);
}

export function projectPage(snapshot: Snapshot, range: PageRange, child?: SessionRepository): PageBody {
  return accessTranscript(snapshot, reader => {
    const { items, first, initial, scheduleLimit, reverse } = select(reader, range);
    const dependency = dependencies(reader, range.limit);
    let left = Infinity, right = 0, artifactBudget = MAX_ROW;
    for (const { row: b, schedule } of items) {
      if (schedule) continue;
      if (b.readUInt16LE(64) & (ROW_FLAGS.journal | ROW_FLAGS.checkpoint)) continue;
      left = Math.min(left, get(b, 8));
      right = Math.max(right, get(b, 16));
    }
    if (right > left && right - left <= MAX_ROW) reader.span(left, right);
    let cacheable = true;
    const artifacts = new Map<string, SourceVersion>();
    const candidate = new Map<string, SourceVersion>();
    function hydrate(path: string) {
      cacheable = false;
      if (!lstatSync(dirname(path), { throwIfNoEntry: false })?.isDirectory()) return null;
      const version = sourceVersion(path);
      if (!version || version.size > artifactBudget) return null;
      artifactBudget -= version.size;
      const content = readAt(path, 0, version.size, version).toString("utf8");
      candidate.set(path, version);
      return content;
    }
    function encode(row: Buffer) {
      const ordinal = get(row, 0), group = get(row, 48);
      const position = { ordinal, turn: get(row, 32), order: get(row, 56), ...(group ? { group: group - 1 } : {}) };
      const large = (reason: Extract<Entry, { kind: "large-block" }>["reason"], links?: Dependency[]) => {
        candidate.clear();
        const descriptor = { ...position, kind: "large-block", reason };
        if (links?.length && fits(links, MAX_ROW - 256)) {
          const parsed = pageEntry.safeParse({ ...descriptor, dependencies: links });
          if (parsed.success) return JSON.stringify(parsed.data);
        }
        return JSON.stringify(descriptor);
      };
      if (get(row, 16) - get(row, 8) > MAX_ROW) {
        const id = resultProjection(reader, row)?.raw.toolUseId;
        const link = id && dependency(id);
        return large("content", link ? [link] : undefined);
      }
      const stored = reader.message(row);
      const display = child?.childDisplayMessage(reader.source.sessionId, stored, hydrate);
      if (display && !display.hydrated) candidate.clear();
      const raw = display ? display.message : stored;
      const message = displayMessage(raw, ordinal);
      if (!message) return large("metadata");
      const links = [];
      for (const id of new Set(toolIds(raw))) {
        const link = dependency(id);
        if (!link) return large("dependencies");
        links.push(link);
      }
      const value = { ...position, kind: "message", message, dependencies: links };
      if (!fits(value, MAX_ROW)) return large("content", links);
      const parsed = pageEntry.safeParse(value);
      return parsed.success ? JSON.stringify(parsed.data) : large("metadata", links);
    }
    const entries: string[] = [], schedules: string[] = [];
    let size = 0;
    for (const { row, schedule } of items) {
      const text = schedule ? encodeSchedule(reader, row) : encode(row);
      const target = schedule ? schedules : entries;
      const bytes = Buffer.byteLength(text) + Number(target.length > 0);
      if (size + bytes > MAX_ROW) break;
      for (const [path, version] of candidate) {
        const previous = artifacts.get(path);
        check(!previous || same(previous, version), "stale");
        artifacts.set(path, version);
      }
      candidate.clear();
      target.push(text);
      size += bytes;
    }
    if (reverse) {
      entries.reverse();
      schedules.reverse();
    }
    const start = reverse ? first - entries.length : first;
    const end = start + entries.length;
    const scheduleStart = reverse ? initial - schedules.length : initial;
    if (range.direction === "around" && end <= range.boundary) {
      // Start immediately at the target. Its preceding schedules remain reachable via before.
      return projectPage(snapshot, { ...range, direction: "after",
        scheduleBoundary: schedulesBefore(reader, range.boundary + 1) }, child);
    }
    const turn = start < snapshot.rows ? get(reader.dir.at("rows", start), 32) : snapshot.turns;
    const header = { start, end, ...prefix(reader, start, turn, scheduleStart),
      continuesAfter: end > start && end < range.limit && get(reader.dir.at("rows", end), 32) === get(reader.dir.at("rows", end - 1), 32) };
    const payload = Buffer.from(`,"entries":[${entries.join(",")}],"schedules":[${schedules.join(",")}]}`);
    return { header, payload, cacheable, artifacts: artifacts.size ? artifacts : undefined, scheduleEnd: scheduleStart + schedules.length, scheduleLimit };
  });
}

export function pageEnvelope(body: PageBody, request: PageRequests["read"], active: boolean,
  before?: string, after?: string) {
  const { handle, version, requestId } = request;
  const head = Buffer.from(JSON.stringify({ ...body.header, handle, version, requestId, active, before, after }).slice(0, -1));
  check(head.length + body.payload.length <= PAGE_BYTES, "resource");
  const result = new Uint8Array(head.length + body.payload.length);
  result.set(head);
  result.set(body.payload, head.length);
  check(serialize(result).byteLength <= PAGE_BYTES, "resource");
  return result;
}
