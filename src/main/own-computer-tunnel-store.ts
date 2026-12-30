/** This computer's long-term key and the computers it is paired with through a tunnel, as one entry of the host secret store. */
import { randomBytes } from "node:crypto";
import { createSerialQueue } from "../lib/with-file-lock.js";
import { sha256Hex } from "../lib/hex-digest-equal.js";
import { hasHostSecret } from "../lib/host-secret-store.js";
import { noiseKeyPair, type NoiseKeyPair } from "../lib/noise.js";
import type { SecretStore } from "../lib/protected-secret-store.js";
import { isRecord, isStringArray } from "../shared/is-record.js";
import { isNonNegativeSafeInteger } from "../shared/safe-integer.js";
import { isRaw32Bytes } from "./own-computer-keys.js";
import { tunnelOrigin } from "./own-computer-tunnel-key.js";
import { isUuid } from "./tailnet-pairing-binding.js";

const ENTRY_NAME = "own-computer-tunnel-v1";
const ENTRY_MAX_BYTES = 256 * 1024;

interface TunnelPeer {
  readonly id: string;
  readonly name: string;
  readonly publicKey: string;
  readonly pairedAt: number;
}

/** A computer that may hand work to this one. */
export interface IncomingTunnelPeer extends TunnelPeer {
  readonly folders: readonly string[];
  readonly lastUsedAt: number;
  /** The person has seen that this computer paired. */
  readonly noticed: boolean;
  /** This computer's own address when the other one last came. */
  readonly origin?: string;
}

/** A computer this one may hand work to. */
export interface OutgoingTunnelPeer extends TunnelPeer {
  readonly origin: string;
}

interface TunnelPeers {
  readonly incoming: readonly IncomingTunnelPeer[];
  readonly outgoing: readonly OutgoingTunnelPeer[];
}

const isPeer = (value: unknown): value is Record<string, unknown> => isRecord(value) && isUuid(value.id)
  && typeof value.name === "string" && isRaw32Bytes(value.publicKey) && isNonNegativeSafeInteger(value.pairedAt);
const isOrigin = (value: unknown): boolean => typeof value === "string" && tunnelOrigin(value) === value;
const isIncoming = (value: unknown): boolean => isPeer(value) && isStringArray(value.folders)
  && isNonNegativeSafeInteger(value.lastUsedAt) && typeof value.noticed === "boolean" && (value.origin === undefined || isOrigin(value.origin));
const isOutgoing = (value: unknown): boolean => isPeer(value) && isOrigin(value.origin);

export interface TunnelPeerStore {
  /** Reads what is stored, once; until then nothing is listed and nothing can be changed. Can be tried again after it failed. */
  readonly load: () => Promise<void>;
  readonly identity: () => NoiseKeyPair;
  readonly current: () => TunnelPeers;
  /** Derive changes under the queue so independent writes cannot discard each other. */
  readonly change: (patch: (before: TunnelPeers) => Partial<TunnelPeers>, current?: () => boolean) => Promise<void>;
  /** Takes the computer away even when that cannot be saved; then it throws. */
  readonly remove: (id: string) => Promise<void>;
}

export const hasStoredTunnelPeers = (): boolean => hasHostSecret(ENTRY_NAME);

export function createTunnelPeerStore(openSecrets: () => Promise<SecretStore>): TunnelPeerStore {
  let secrets: SecretStore | null = null;
  let loading: Promise<void> | null = null;
  let peers: TunnelPeers = { incoming: [], outgoing: [] };
  const queue = createSerialQueue();
  let cutRevision = 0;
  let storedDigest: string | null = null;
  let privateKey: string | null = null;
  /** An entry of another shape is an error, never a new key. */
  const read = async () => {
    const opened = await openSecrets();
    const saved = opened.read(ENTRY_NAME, ENTRY_MAX_BYTES);
    if (saved === null) {
      secrets = opened;
      return;
    }
    const value: unknown = JSON.parse(saved);
    if (!isRecord(value) || !isRaw32Bytes(value.privateKey) || !Array.isArray(value.incoming) || !value.incoming.every(isIncoming)
      || !Array.isArray(value.outgoing) || !value.outgoing.every(isOutgoing)) throw new Error("own-computer-tunnel-invalid");
    storedDigest = sha256Hex(saved);
    privateKey = value.privateKey;
    peers = { incoming: value.incoming as IncomingTunnelPeer[], outgoing: value.outgoing as OutgoingTunnelPeer[] };
    secrets = opened;
  };
  let identity: NoiseKeyPair | null = null;
  const loaded = () => {
    if (secrets === null) throw new Error("own-computer-tunnel-not-loaded");
    return secrets;
  };
  const key = () => {
    loaded();
    privateKey ??= randomBytes(32).toString("base64url");
    return privateKey;
  };
  const save = async (next: TunnelPeers, current: () => boolean) => {
    const store = loaded();
    const value = JSON.stringify({ privateKey: key(), ...next });
    if (Buffer.byteLength(value) > ENTRY_MAX_BYTES) throw new Error("own-computer-tunnel-full");
    const validate = () => {
      const saved = store.read(ENTRY_NAME, ENTRY_MAX_BYTES);
      if (!current() || (saved === null ? null : sha256Hex(saved)) !== storedDigest) {
        throw new Error("own-computer-tunnel-changed");
      }
    };
    await store.write(ENTRY_NAME, value, validate, () => {
      storedDigest = sha256Hex(value);
      peers = next;
    });
  };
  return {
    load() {
      loading ??= read().catch((err: unknown) => {
        loading = null;
        throw err;
      });
      return loading;
    },
    identity: () => identity ??= noiseKeyPair(Buffer.from(key(), "base64url")),
    current: () => peers,
    change(patch, current) {
      const revision = cutRevision;
      return queue(() => save({ ...peers, ...patch(peers) }, () => revision === cutRevision && (current?.() ?? true)));
    },
    remove(id) {
      // Revocation precedes any await, invalidating grants already queued or paused at rename.
      cutRevision++;
      peers = { incoming: peers.incoming.filter((peer) => peer.id !== id), outgoing: peers.outgoing.filter((peer) => peer.id !== id) };
      return queue(() => {
        const removed = peers;
        return save(removed, () => removed === peers);
      });
    },
  };
}
