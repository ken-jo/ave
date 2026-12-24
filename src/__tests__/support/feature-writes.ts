/** For tests whose subject saves in the background: how to wait for it, and how to end its writes before the next test. */
import { vi } from "vitest";

type FeatureNamespaces = typeof import("../../main/storage/feature-namespace.js");

const writes = new Set<Promise<void>>();

/** What a test puts in place of `main/storage/feature-namespace.js`, so that `writesEnded` knows of every write. */
export function countWrites(original: FeatureNamespaces) {
  return {
    ...original,
    openFeatureNamespace: (...args: Parameters<FeatureNamespaces["openFeatureNamespace"]>) => {
      const namespace = original.openFeatureNamespace(...args);
      const { writeJson } = namespace;
      return Object.assign(namespace, {
        writeJson: (name: string, value: unknown) => {
          const write = writeJson(name, value).finally(() => { writes.delete(write); });
          writes.add(write);
          return write;
        },
      });
    },
  };
}

/** A write goes to the Ave home of its moment, so one that is left over would land in the next test. One that waits for another starts right after it. */
export async function writesEnded(): Promise<void> {
  do {
    await Promise.allSettled(writes);
    await new Promise((resolve) => setImmediate(resolve));
  } while (writes.size > 0);
}

/** One write has taken four seconds on a Windows machine in CI. */
const WAIT_MS = 15_000;
/** For `vi.setConfig`: a test, and its clean-up, has several such waits. */
export const SLOW_DISK_TIMEOUTS = { testTimeout: 4 * WAIT_MS, hookTimeout: 4 * WAIT_MS };
export const eventually = <T>(check: () => T | Promise<T>): Promise<T> => vi.waitFor(check, WAIT_MS);
