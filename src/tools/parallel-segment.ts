// Concurrent execution of adjacent independent read-only calls from one model turn.
//
// Decisions stay in tool_use order. Member N+1 starts only after member N's decision is final: its hooks, rules,
// remembered answers, reviewer and any card (including a late card raised at handler admission) are done and its
// handler is about to run, or it ended without running. So at most one card is open per segment, cards appear in
// tool_use order, and every decision sees the same session state it would see serially (a remembered answer, a site
// grant, the reviewer's denial counters, the rate-limit buckets). Only handler bodies overlap.
//
// Taint is not part of that state inside one batch: the turn's trust origin is passed to every call of the batch by
// value and recomputed from the whole batch's results only after the batch (query-loop `nextToolTrustOrigin`), so
// one read's untrusted content can never change a sibling's decision in the same batch, serially or concurrently.
// (Only read_file and grep_files results taint that origin; web results do not.) State written when a result is
// delivered (the transcript row, and the turn's external-content mark that host terminal approvals read) is in place
// before the next ordered call: a segment returns only after every member's result is delivered. Inside a segment it
// can lag a sibling's decision, so a tool whose decision reads such state must not declare `parallelSafe`.
// A hook that runs after a handler can open its own card after the turn has passed on, so the executor keeps a batch
// ordered while any post-execution hook exists (ScriptHookManager.hasPostExecutionHooks).
import type { ParallelSafetyContext, Tool } from "./base.js";
import type { ExecuteOptions } from "./executor-contract.js";

/** Most handlers of one segment that may be in flight at once. */
export const MAX_PARALLEL_TOOL_INVOCATIONS = 6;

/** Released by the invocation when its decision is final, right before its handler runs. Idempotent. */
export interface OrderedDecisionTurn {
  readonly release: () => void;
}

/**
 * Whether adjacent calls of this tool may join a concurrent segment: the tool's own declaration, `parallelSafe`,
 * which may depend on the batch's execution context (agent_spawn is parallel-safe only when it runs in the background).
 * Only a builtin can declare it, and it declares it only when its handler neither writes nor changes shared session
 * state nor opens a card of its own. A "read" category alone is not enough: several read-category builtins keep
 * session bookkeeping or change tool activation.
 * Plugin and MCP tools stay ordered even when they declare themselves read-only, because their handlers can open a
 * card after the decision is final (HostApi `hostFetch` and path-read effect cards for plugins, elicitation for MCP
 * servers); concurrent handlers could then show two cards at once. Neither adapter copies `parallelSafe` from the
 * wire, and the source check below keeps it that way.
 */
export function isParallelSafeInvocation(tool: Tool | undefined, context: ParallelSafetyContext): boolean {
  if (tool?.source !== "builtin") return false;
  const declared = tool.parallelSafe;
  return typeof declared === "function" ? declared(context) : declared === true;
}

/** The execution metadata a handler of this batch will see (invocation-execution builds the same fields; with no
 * approval gate the invocation runs with an unavailable approval surface). */
export function parallelSafetyContext(opts: ExecuteOptions, hasApprovalGate: boolean): ParallelSafetyContext {
  const approvalSurface = hasApprovalGate ? opts.permissionContext?.approvalSurface : "unavailable";
  return {
    metadata: Object.freeze({
      spawnDepth: opts.spawnDepth ?? 0,
      ...(opts.stageSubAgents === true ? { stageSubAgents: true } : {}),
      supportsA2AParentDelivery: opts.supportsA2AParentDelivery === true,
      ...(approvalSurface ? { approvalSurface } : {}),
    }),
  };
}

/**
 * Runs one segment of parallel-safe members. `start` begins member `offset` and hands it its decision turn;
 * `deliver` publishes a started member's result as soon as it completes. Results are returned in member order.
 * A member whose settled value `stopsSegment` (or that throws) stops later members from starting, as the serial
 * loop would; members already started still finish and are delivered, and a thrown error is rethrown after them.
 */
export async function runOrderedParallelSegment<S, D>(segment: {
  count: number;
  start: (offset: number, turn: OrderedDecisionTurn) => Promise<S>;
  deliver: (offset: number, started: Promise<S>) => Promise<D>;
  stopsSegment?: (settled: S) => boolean;
}): Promise<D[]> {
  const deliveries: Promise<D>[] = [];
  const running = new Set<Promise<void>>();
  let failed = false;
  for (let offset = 0; offset < segment.count; offset += 1) {
    while (running.size >= MAX_PARALLEL_TOOL_INVOCATIONS) await Promise.race(running);
    if (failed) break;
    let release!: () => void;
    const decided = new Promise<void>((resolve) => { release = resolve; });
    let settled: { value: S } | undefined;
    const started = segment.start(offset, { release });
    const done = started.then(
      (value) => { settled = { value }; },
      () => { failed = true; },
    ).finally(release);
    const tracked: Promise<void> = done.then(() => { running.delete(tracked); });
    running.add(tracked);
    // Delivered as each member completes, so a finished result is persisted while a sibling still runs; the
    // transcript places each result at its call's position, and the returned array is in member order.
    const delivery = segment.deliver(offset, started);
    delivery.catch(() => { failed = true; });
    deliveries.push(delivery);
    await Promise.race([decided, done]);
    if (failed || (settled !== undefined && segment.stopsSegment?.(settled.value))) break;
  }
  const outcomes = await Promise.allSettled(deliveries);
  const rejected = outcomes.find((outcome) => outcome.status === "rejected");
  if (rejected) throw rejected.reason;
  return outcomes.map((outcome) => (outcome as PromiseFulfilledResult<D>).value);
}
