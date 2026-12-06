/** Calls the user denied in the current turn. A later identical call in the same turn is refused without a new card; a new turn, or a
 * message delivered into the running turn, starts empty. */
import { AsyncLocalStorage } from "node:async_hooks";
import { canonicalStringify } from "../../shared/canonical-json.js";
import { sha256Hex } from "../../lib/hex-digest-equal.js";

const turnDenials = new AsyncLocalStorage<Set<string>>();

/** Run one turn with its own, initially empty, record of denied calls. */
export function runWithTurnDenials<T>(run: () => Promise<T>): Promise<T> {
  return turnDenials.run(new Set(), run);
}

/** The identity of a call: its tool, its targets in the permission matching form (case and separators folded), and its other arguments. */
export function deniedCallKey(call: {
  source: string;
  toolName: string;
  input: Record<string, unknown>;
  pathFields: readonly string[];
  /** The call's resolved targets, as the permission check matches them. */
  canonicalPaths: readonly string[];
}): string {
  // Top-level path arguments are compared through their resolved targets, so d:\x, D:\x and D:/x are one call.
  const args = call.canonicalPaths.length === 0 ? call.input
    : Object.fromEntries(Object.entries(call.input).filter(([field]) => !call.pathFields.includes(field)));
  return sha256Hex(canonicalStringify({ source: call.source, tool: call.toolName, targets: call.canonicalPaths, args }));
}

/** True when the user denied this exact call earlier in the turn the caller runs inside. */
export function deniedEarlierInTurn(key: string): boolean {
  return turnDenials.getStore()?.has(key) === true;
}

/** Record that the user denied this call in the turn the caller runs inside; outside a turn nothing is recorded. */
export function noteDeniedInTurn(key: string): void {
  turnDenials.getStore()?.add(key);
}

/** A message entered the running turn (the user's guidance after a denial, say): earlier denials no longer stand for it. */
export function clearTurnDenials(): void {
  turnDenials.getStore()?.clear();
}
