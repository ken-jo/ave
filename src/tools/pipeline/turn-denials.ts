/** Calls refused in the current turn. One the user denied is refused again without a new card. One nobody could approve is checked anew each time
 * and only counted. A new turn, or a message delivered into the running turn, starts empty. */
import { AsyncLocalStorage } from "node:async_hooks";
import { canonicalStringify } from "../../shared/canonical-json.js";
import { sha256Hex } from "../../lib/hex-digest-equal.js";
import { selectDeclaredPathValues } from "../../shared/dotted-field-value.js";
import { resolveToolPathForPermission } from "../../shared/tool-path-resolution.js";

const turnDenials = new AsyncLocalStorage<{ denied: Set<string>; unanswered: Map<string, number> }>();

/** So many identical refusals end the turn: the model is not finding another way, and a run may have no round limit. */
export const UNANSWERED_REPEAT_LIMIT = 3;

/** Run one turn with its own, initially empty, record of denied calls. */
export function runWithTurnDenials<T>(run: () => Promise<T>): Promise<T> {
  return turnDenials.run({ denied: new Set(), unanswered: new Map() }, run);
}

/** The identity of a call: its tool, each path field with its targets in the permission matching form (case and separators
 * folded), its other arguments and, for a command typed into the user's terminal, that terminal's tab and folder. */
export function deniedCallKey(call: {
  source: string;
  toolName: string;
  input: Record<string, unknown>;
  pathFields: readonly string[];
  cwd: string;
  /** The call's resolved targets, as the permission check matches them. */
  canonicalTargets: readonly { filePath: string; canonicalPath: string }[];
  /** The sealed terminal target: the arguments name neither its folder nor, usually, its tab. */
  terminal?: { tabId: string; cwdForMatch: string } | undefined;
}): string {
  // A path value is compared through its resolved target, so d:\x, D:\x and D:/x are one call; a value with no target stays as
  // written. Each stays under its field: the same path under another field is another call.
  const target = (value: unknown): unknown => {
    if (typeof value !== "string" || value.length === 0) return { raw: value ?? null };
    const resolved = resolveToolPathForPermission(value, call.cwd);
    const found = call.canonicalTargets.find(({ filePath }) => filePath === resolved);
    return found === undefined ? { raw: value } : { path: found.canonicalPath };
  };
  const values = (field: string): unknown[] => {
    try { return selectDeclaredPathValues(call.input, field); } catch { return []; }
  };
  const targets = call.pathFields.map((field) => [field, values(field).map(target)]);
  const args = Object.fromEntries(Object.entries(call.input).filter(([field]) => !call.pathFields.includes(field)));
  const terminal = call.terminal === undefined ? null : { tabId: call.terminal.tabId, folder: call.terminal.cwdForMatch };
  return sha256Hex(canonicalStringify({ source: call.source, tool: call.toolName, targets, args, terminal }));
}

/** True when the user denied this exact call earlier in the turn the caller runs inside. */
export function deniedEarlierInTurn(key: string): boolean {
  return turnDenials.getStore()?.denied.has(key) === true;
}

/** Record that the user denied this call in the turn the caller runs inside; outside a turn nothing is recorded. */
export function noteDeniedInTurn(key: string): void {
  turnDenials.getStore()?.denied.add(key);
}

/** A message entered the running turn (the user's guidance after a denial, say): earlier denials no longer stand for it. */
export function clearTurnDenials(): void {
  const refused = turnDenials.getStore();
  refused?.denied.clear();
  refused?.unanswered.clear();
}

/** A call as the model wrote it, in the folder it was made for. */
const unansweredCallKey = (source: string, call: { name: string; input: Record<string, unknown> }, cwd: string): string =>
  `${deniedCallKey({ source, toolName: call.name, input: call.input, pathFields: [], cwd, canonicalTargets: [] })}:${cwd}`;

/** Record one more refusal of this exact call for want of an approver and return how many there are since something could last change. */
export function noteUnansweredInTurn(...call: Parameters<typeof unansweredCallKey>): number {
  const key = unansweredCallKey(...call);
  const counts = turnDenials.getStore()?.unanswered;
  const count = (counts?.get(key) ?? 0) + 1;
  counts?.set(key, count);
  return count;
}

/** A call that can change something ran, so the next check may decide otherwise: count from the start. */
export function clearUnansweredInTurn(): void {
  turnDenials.getStore()?.unanswered.clear();
}
