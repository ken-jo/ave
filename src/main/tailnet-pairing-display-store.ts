import { isDeepStrictEqual } from "node:util";
import { createLogger } from "../lib/logger.js";
import { isRecord } from "../shared/is-record.js";
import { isNonNegativeSafeInteger } from "../shared/safe-integer.js";
import { sanitizeTailnetDeviceLabel } from "../shared/tailnet-sharing.js";
import { openFeatureNamespace, type FeatureNamespaceHandle } from "./storage/feature-namespace.js";
import type { TailnetPairingShareStore } from "./tailnet-pairing-share-store.js";

const FILE_NAME = "pairing-display.json";
const log = createLogger("tailnet-pairing-display-store");

interface PairingDisplay {
  readonly label: string | null;
  readonly lastSeenAt: number | null;
}

const displayStores = new WeakMap<TailnetPairingShareStore, ReturnType<typeof createDisplayStore>>();

export function getTailnetPairingDisplayStore(store: TailnetPairingShareStore, namespace?: FeatureNamespaceHandle) {
  let display = displayStores.get(store);
  if (display === undefined) {
    display = createDisplayStore(store, namespace ?? openFeatureNamespace("tailnet-sharing", undefined, { role: "ordinary" }));
    displayStores.set(store, display);
  }
  return display;
}

function parseDisplay(value: unknown): PairingDisplay {
  const entry = isRecord(value) ? value : {};
  return {
    label: sanitizeTailnetDeviceLabel(entry.label),
    lastSeenAt: isNonNegativeSafeInteger(entry.lastSeenAt) ? entry.lastSeenAt : null,
  };
}

const displayOptions = {
  validate: (raw: unknown) => isRecord(raw)
    && Object.values(raw).every(value => isDeepStrictEqual(value, parseDisplay(value))),
};

function createDisplayStore(store: TailnetPairingShareStore, namespace: FeatureNamespaceHandle) {
  const entries = new Map<string, Partial<PairingDisplay>>();
  let ready = false;
  let writing = false;
  let dirty = false;

  function prune() {
    const liveIds = new Set(store.ownerSnapshot().pairings.map(({ id }) => id));
    const size = entries.size;
    for (const id of entries.keys()) if (!liveIds.has(id)) entries.delete(id);
    return entries.size !== size;
  }

  function scheduleWrite() {
    if (writing || !dirty) return;
    if (!ready) return load();
    writing = true;
    void Promise.resolve().then(() => {
      dirty = false;
      prune();
      return namespace.writeJson(FILE_NAME, Object.fromEntries([...entries].map(([id, value]) => [id, parseDisplay(value)])), displayOptions);
    }).catch(() => log.warn("tailnet-pairing-display-write-failed")).finally(() => {
      writing = false;
      scheduleWrite();
    });
  }

  function update(id: string, patch: Partial<PairingDisplay>) {
    entries.set(id, { ...entries.get(id), ...patch });
    dirty = true;
    scheduleWrite();
  }

  store.subscribe(() => {
    if (prune()) dirty = true;
    scheduleWrite();
  });
  // A failed load leaves pending patches in memory. Retry on the next update, never flush an incomplete map.
  function load() {
    writing = true;
    void Promise.resolve().then(() => namespace.readJson<unknown>(FILE_NAME, null, displayOptions)).then(saved => {
      if (isRecord(saved)) {
        for (const [id, entry] of Object.entries(saved)) {
          entries.set(id, { ...parseDisplay(entry), ...entries.get(id) });
        }
        if (prune()) dirty = true;
      }
      ready = true;
    }).catch(() => log.warn("tailnet-pairing-display-read-failed")).finally(() => {
      writing = false;
      if (ready) scheduleWrite();
    });
  }
  load();

  return {
    touch: (id: string, now: number) => update(id, { lastSeenAt: now }),
    setLabel: (id: string, raw: unknown) => update(id, { label: sanitizeTailnetDeviceLabel(raw) }),
    view: (liveIds: readonly string[]) => new Map(liveIds.map(id => [id, parseDisplay(entries.get(id))])),
  };
}
