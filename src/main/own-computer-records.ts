/** Which of the person's computers were paired with this one, and by whom. Says nothing about what they may do. Holds no key, only digests. */
import { createSerialQueue } from "../lib/serial-queue.js";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { SHA256_HEX } from "../lib/hex-digest-equal.js";
import { createLogger } from "../lib/logger.js";
import { isMissingPathError } from "../lib/atomic-file.js";
import { hasExactKeys, isRecord } from "../shared/is-record.js";
import { isNonNegativeSafeInteger } from "../shared/safe-integer.js";
import { openFeatureNamespace, type FeatureNamespaceHandle } from "./storage/feature-namespace.js";
import { isUuid } from "./tailnet-pairing-binding.js";
import { isTailnetShareActorId, type TailnetShareActorId } from "./tailnet-pairing-share-store.js";

const log = createLogger("own-computers");
const FILE_NAME = "own-computers.json";

/** A computer that asked, and was allowed here. */
export interface IncomingComputer {
  readonly id: string;
  readonly nodeId: string;
  readonly name: string;
  /** The account it was allowed for. */
  readonly actorId: TailnetShareActorId;
  readonly keyDigest: string;
  readonly pairedAt: number;
  readonly lastUsedAt: number;
  /** The person allowed it, on a card that said so, to open this computer as a work environment. Missing for a pairing without that. */
  readonly environment?: true;
}

/** A computer this one asked. */
interface OutgoingComputer {
  readonly id: string;
  readonly nodeId: string;
  readonly name: string;
  readonly pairedAt: number;
}

interface Records {
  readonly incoming: readonly IncomingComputer[];
  readonly outgoing: readonly OutgoingComputer[];
}

const isText = (value: unknown): value is string => typeof value === "string" && value.length > 0;

function isOutgoing(value: unknown): value is OutgoingComputer {
  return isRecord(value) && hasExactKeys(value, ["id", "nodeId", "name", "pairedAt"])
    && isUuid(value.id) && isText(value.nodeId) && isText(value.name) && isNonNegativeSafeInteger(value.pairedAt);
}

function isIncoming(value: unknown): value is IncomingComputer {
  return isRecord(value)
    && hasExactKeys(value, ["id", "nodeId", "name", "actorId", "keyDigest", "pairedAt", "lastUsedAt", ...("environment" in value ? ["environment"] : [])])
    && (value.environment === undefined || value.environment === true)
    && isUuid(value.id) && isText(value.nodeId) && isText(value.name) && isTailnetShareActorId(value.actorId)
    && typeof value.keyDigest === "string" && SHA256_HEX.test(value.keyDigest)
    && isNonNegativeSafeInteger(value.pairedAt) && isNonNegativeSafeInteger(value.lastUsedAt);
}

export interface OwnComputerRecords {
  readonly current: () => Records;
  /** In force at once; resolves when it is on disk. */
  readonly change: (patch: Partial<Records>) => Promise<void>;
  /** A new last use: no listener needs it, and it is saved only when asked. */
  readonly used: (incoming: readonly IncomingComputer[], save: boolean) => void;
  readonly subscribe: (listener: () => void) => () => void;
  readonly changed: () => void;
}

/** An unreadable file is an error, never an empty list. */
export async function openOwnComputerRecords(
  namespace: FeatureNamespaceHandle = openFeatureNamespace("tailnet-sharing", undefined, { role: "authority" }),
): Promise<OwnComputerRecords> {
  let records: Records = { incoming: [], outgoing: [] };
  try {
    const saved: unknown = JSON.parse(await readFile(join(namespace.dir, FILE_NAME), "utf8"));
    if (!isRecord(saved) || saved.version !== 1 || !Array.isArray(saved.incoming) || !saved.incoming.every(isIncoming)
      || !Array.isArray(saved.outgoing) || !saved.outgoing.every(isOutgoing)) throw new Error("own-computers-invalid");
    records = { incoming: saved.incoming, outgoing: saved.outgoing };
  } catch (error) {
    if (!isMissingPathError(error)) throw new Error("own-computers-unreadable", { cause: error });
  }
  const listeners = new Set<() => void>();
  const changed = () => { for (const listener of [...listeners]) listener(); };
  const enqueue = createSerialQueue();
  const save = () => enqueue(() => namespace.writeJson(FILE_NAME, { version: 1, ...records }));
  return {
    current: () => records,
    change(patch) {
      records = { ...records, ...patch };
      changed();
      return save();
    },
    used(incoming, saveNow) {
      records = { ...records, incoming };
      if (saveNow) save().catch((err: unknown) => log.warn({ err }, "last use of an own computer was not saved"));
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    changed,
  };
}
