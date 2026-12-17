import type { MxcConfinedChildSpawn } from "./confined-child.js";

/** Retain native and listener ownership until cleanup establishes termination. */
interface MxcHolderLifetime {
  readonly label: string;
  readonly cleanup: () => Promise<void>;
  readonly replacementScope?: string;
  readonly revoke?: () => void;
  readonly deferUnverified?: () => boolean;
  readonly settle: (verified: boolean) => void;
  pending?: Promise<void>;
}

const holders = new Set<MxcHolderLifetime>();
const replacementScopes = new Set<string>();
const admissionSealListeners = new Set<() => void>();
let admissionClosedReason: string | undefined;
let draining: Promise<void> | undefined;

export function sealMxcHolderLifetimeAdmission(reason: string): void {
  if (admissionClosedReason !== undefined) return;
  admissionClosedReason = reason;
  for (const listener of admissionSealListeners) listener();
  admissionSealListeners.clear();
}

export function onMxcHolderLifetimeAdmissionSealed(listener: () => void): () => void {
  if (admissionClosedReason !== undefined) listener();
  else admissionSealListeners.add(listener);
  return () => { admissionSealListeners.delete(listener); };
}

function releaseHolder(holder: MxcHolderLifetime): Promise<void> {
  if (!holders.has(holder)) return Promise.resolve();
  if (holder.pending) return holder.pending;
  holder.pending = Promise.resolve().then(holder.cleanup).then(() => {
    holders.delete(holder);
    if (holder.replacementScope !== undefined) replacementScopes.delete(holder.replacementScope);
    holder.settle(true);
  }, (error: unknown) => {
    if (!holder.deferUnverified?.()) holder.settle(false);
    throw error;
  }).finally(() => {
    if (holder.replacementScope === undefined) holder.pending = undefined;
  });
  holder.revoke?.();
  return holder.pending;
}

export function assertMxcHolderLifetimeAdmissionOpen(replacementScope?: string): void {
  if (admissionClosedReason !== undefined) throw new Error(`Container holder admission is closed: ${admissionClosedReason}`);
  if (replacementScope !== undefined) assertMxcHolderReplacementScopeAvailable(replacementScope);
}

export function assertMxcHolderReplacementScopeAvailable(replacementScope: string): void {
  if (replacementScopes.has(replacementScope)) {
    throw new Error("Container holder scope is still owned");
  }
}

/** Register before native creation; the closure also owns resources allocated by a failed start. */
export function registerMxcHolderLifetime(label: string, cleanup: () => Promise<void>,
  options?: { readonly replacementScope?: string; readonly revoke?: () => void; readonly deferUnverified?: () => boolean }) {
  assertMxcHolderLifetimeAdmissionOpen(options?.replacementScope);
  let settle!: (verified: boolean) => void;
  const termination = new Promise<boolean>(resolve => { settle = resolve; });
  let confirmRelease!: () => void;
  const released = new Promise<void>(resolve => { confirmRelease = resolve; });
  const holder: MxcHolderLifetime = { label, cleanup, settle: (verified) => {
    if (verified) confirmRelease();
    settle(verified);
  }, ...options };
  if (holder.replacementScope !== undefined) replacementScopes.add(holder.replacementScope);
  holders.add(holder);
  return { release: () => releaseHolder(holder), termination, released, quarantine: () => holder.settle(false) };
}

/** Failed releases remain owned. Unscoped lifetimes may retry on the next drain. */
export function drainMxcHolderLifetimes(): Promise<void> {
  if (draining) return draining;
  draining = (async () => {
    const pending = [...holders];
    const results = await Promise.allSettled(pending.map(releaseHolder));
    const failures = results.flatMap((result, index) => result.status === "rejected"
      ? [new Error(`Container holder cleanup is unverified: ${pending[index]!.label}`, { cause: result.reason })]
      : []);
    if (failures.length) throw new AggregateError(failures, "Container holder cleanup is unverified");
  })().finally(() => { draining = undefined; });
  return draining;
}

const pluginChildHolders = new Map<string, { readonly holder: MxcConfinedChildSpawn; readonly isLive: () => boolean }>();

/** A plugin's native child holder, from its admission until its termination begins or row 2 stops admitting its
 * descendants (`isLive`): the parent every contained worker of that plugin is bound to. The returned function withdraws
 * this incarnation only, never a later one. */
export function registerMxcPluginChildHolder(pluginId: string, holder: MxcConfinedChildSpawn, isLive: () => boolean): () => void {
  pluginChildHolders.set(pluginId, { holder, isLive });
  return () => {
    if (pluginChildHolders.get(pluginId)?.holder === holder) pluginChildHolders.delete(pluginId);
  };
}

export function liveMxcPluginChildHolder(pluginId: string): MxcConfinedChildSpawn | undefined {
  const entry = pluginChildHolders.get(pluginId);
  if (entry?.isLive() === true) return entry.holder;
  if (entry !== undefined) pluginChildHolders.delete(pluginId);
  return undefined;
}
