/** This computer's long-term key and the computers it is paired with through a tunnel, as one entry of the host secret store. */
import { randomBytes } from "node:crypto";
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
  /** Throws when it was not saved; then nothing changed. */
  readonly change: (patch: Partial<TunnelPeers>) => void;
  /** Takes the computer away even when that cannot be saved; then it throws. */
  readonly remove: (id: string) => void;
}

export const hasStoredTunnelPeers = (): boolean => hasHostSecret(ENTRY_NAME);

export function createTunnelPeerStore(openSecrets: () => Promise<SecretStore>): TunnelPeerStore {
  let secrets: SecretStore | null = null;
  let loading: Promise<void> | null = null;
  let peers: TunnelPeers = { incoming: [], outgoing: [] };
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
  const save = (next: TunnelPeers) => loaded().write(ENTRY_NAME, JSON.stringify({ privateKey: key(), ...next }));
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
    change(patch) {
      const next = { ...peers, ...patch };
      save(next);
      peers = next;
    },
    remove(id) {
      peers = { incoming: peers.incoming.filter((peer) => peer.id !== id), outgoing: peers.outgoing.filter((peer) => peer.id !== id) };
      save(peers);
    },
  };
}
