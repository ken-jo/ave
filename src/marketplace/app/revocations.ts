/** Each installed package receives revocations only from its bound source. */
import { errorMessage } from "../../shared/error-message.js";
import type { RevocationRule } from "../../plugins/revocation/revocation-registry.js";
import type { PackageKind, Revocation } from "../catalog/types.js";

export interface BoundInstall {
  kind: PackageKind;
  name: string;
  sourceId: string;
}

export interface RevocationFeed {
  rules: RevocationRule[];
  /** Sources whose snapshot could not be read: their packages get no rules until it can. */
  unreadable: Array<{ sourceId: string; message: string }>;
}

/** Reads revocations at the source pin; unreadable snapshots are reported and stop supplying rules. */
export async function revocationFeed(
  installed: readonly BoundInstall[],
  revocationsOf: (sourceId: string) => Promise<readonly Revocation[]>,
): Promise<RevocationFeed> {
  const bySource = new Map<string, Set<string>>();
  for (const { sourceId, kind, name } of installed) {
    const key = `${kind}:${name}`;
    const keys = bySource.get(sourceId);
    if (keys) keys.add(key);
    else bySource.set(sourceId, new Set([key]));
  }
  const rules: RevocationRule[] = [];
  const unreadable: RevocationFeed["unreadable"] = [];
  for (const [sourceId, keys] of bySource) {
    let revocations: readonly Revocation[];
    try {
      revocations = await revocationsOf(sourceId);
    } catch (error) {
      unreadable.push({ sourceId, message: errorMessage(error) });
      continue;
    }
    for (const revocation of revocations) {
      if (keys.has(`${revocation.kind}:${revocation.name}`)) rules.push({ ...revocation, sourceId });
    }
  }
  return { rules, unreadable };
}
