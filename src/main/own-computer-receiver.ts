/** The side work is handed to: takes pairing requests, lets the person allow one, and checks every later request's key. */
import { randomUUID } from "node:crypto";
import { basename } from "node:path";
import { createLogger } from "../lib/logger.js";
import { sha256Hex, timingSafeEqualHexDigest } from "../lib/hex-digest-equal.js";
import { agreePairing, isRaw32Bytes, newPairingKeyPair, newPairingNonce, pairingCommitment, type PairingFacts, type PairingKeyPair } from "./own-computer-keys.js";
import type { OwnComputerList } from "./own-computer-list.js";
import type { IncomingComputer, OwnComputerRecords } from "./own-computer-records.js";
import type { TailnetShareActorId } from "./tailnet-pairing-share-store.js";

const log = createLogger("own-computers");

export const OWN_COMPUTER_UNUSED_LIMIT_MS = 30 * 24 * 60 * 60 * 1_000;
const REQUEST_LIFETIME_MS = 5 * 60_000;
/** A request that never shows digits must not keep the only place for long. */
const UNCONFIRMED_LIFETIME_MS = 30_000;
const MAX_REQUESTS_PER_LIFETIME = 5;
/** How far the saved last use may lag behind. */
const LAST_USE_SAVE_MS = 60 * 60_000;

type Refusal = "bad-request" | "busy" | "too-many-requests" | "unknown-computer" | "unavailable" | "gone";
type Answer<T> = ({ readonly ok: true } & T) | { readonly ok: false; readonly error: Refusal };
const refused = (error: Refusal) => ({ ok: false as const, error });

interface PairingRequest {
  readonly id: string;
  readonly name: string;
  readonly actorId: TailnetShareActorId;
  readonly facts: PairingFacts;
  readonly own: PairingKeyPair;
  readonly nonce: string;
  readonly expiresAt: number;
  readonly state: "unconfirmed" | "waiting" | "saving" | "allowed" | "declined";
  readonly digits?: string;
  readonly keyDigest?: string;
  readonly pairingId?: string;
}

interface WaitingPairingRequest {
  readonly id: string;
  readonly name: string;
  readonly digits: string;
}

interface ReleasableFolder {
  readonly id: string;
  readonly name: string;
  readonly path: string;
}

/** What a computer with a valid key may use now. Nothing keeps it: each request is checked again once it arrived whole. */
interface OwnComputerAccess {
  readonly id: string;
  readonly folders: readonly Omit<ReleasableFolder, "path">[];
}

export interface OwnComputerReceiver {
  request(input: { readonly publicKey?: unknown; readonly nodeId?: unknown }, actorId: TailnetShareActorId): Promise<Answer<{ id: string; publicKey: string; commitment: string }>>;
  confirm(id: unknown, nonce: unknown, actorId: TailnetShareActorId): Answer<{ nonce: string }>;
  status(id: unknown, actorId: TailnetShareActorId): Answer<{ state: "waiting" | "declined" } | { state: "allowed"; pairingId: string }>;
  withdraw(id: unknown, actorId: TailnetShareActorId): void;
  authenticate(key: string, actorId: TailnetShareActorId): OwnComputerAccess | null;
  cut(id: string, reason: "here" | "there" | "expired" | "account-changed"): Promise<boolean>;
  waiting(): WaitingPairingRequest | null;
  releasableFolders(): readonly ReleasableFolder[];
  allow(id: string, folderIds: readonly string[]): Promise<boolean>;
  decline(id: string): boolean;
  /** End what is unused for too long, and what another account allowed on this computer. */
  prune(): void;
}

export function createOwnComputerReceiver({ records, computers, folderPaths, ownerActorId, now = Date.now }: {
  readonly records: OwnComputerRecords;
  readonly computers: () => Promise<OwnComputerList | null>;
  /** The projects of this computer the person can release. */
  readonly folderPaths: () => readonly string[];
  readonly ownerActorId: () => TailnetShareActorId | null;
  readonly now?: () => number;
}): OwnComputerReceiver {
  const requests = new Map<string, PairingRequest>();
  let recentRequests: number[] = [];
  let expiry: NodeJS.Timeout | undefined;

  const live = (): PairingRequest | undefined => {
    for (const [id, request] of requests) if (request.expiresAt <= now()) requests.delete(id);
    return [...requests.values()].find(({ state }) => state === "unconfirmed" || state === "waiting");
  };
  const find = (id: unknown, actorId?: TailnetShareActorId): PairingRequest | undefined => {
    live();
    const request = typeof id === "string" ? requests.get(id) : undefined;
    return actorId === undefined || request?.actorId === actorId ? request : undefined;
  };
  const settle = (request: PairingRequest, patch: Partial<PairingRequest>) => {
    requests.set(request.id, { ...request, ...patch });
    records.changed();
  };
  const expired = (computer: IncomingComputer) => now() - computer.lastUsedAt >= OWN_COMPUTER_UNUSED_LIMIT_MS;
  const incoming = (id: string) => records.current().incoming.find((computer) => computer.id === id);
  const releasableFolders = () => folderPaths().map((path) => ({ id: sha256Hex(path).slice(0, 24), name: basename(path) || path, path }));

  const cut: OwnComputerReceiver["cut"] = async (id, reason) => {
    const computer = incoming(id);
    if (!computer) return false;
    log.info({ computer: computer.name, reason }, "own computer cut off");
    await records.change({ incoming: records.current().incoming.filter((entry) => entry.id !== id) });
    return true;
  };
  const cutInBackground = (id: string, reason: Parameters<typeof cut>[1]) => {
    void cut(id, reason).catch((err: unknown) => log.error({ err }, "own computer cut-off was not saved"));
  };

  /** Per computer. The first use after a start is always saved, so short sessions count too. */
  const savedUseAt = new Map<string, number>();
  const used = (id: string) => {
    const at = now();
    const next = records.current().incoming.map((entry) => entry.id === id ? { ...entry, lastUsedAt: at } : entry);
    const save = at - (savedUseAt.get(id) ?? 0) >= LAST_USE_SAVE_MS;
    if (save) savedUseAt.set(id, at);
    records.used(next, save);
  };

  return {
    async request({ publicKey, nodeId }, actorId) {
      if (!isRaw32Bytes(publicKey) || typeof nodeId !== "string") return refused("bad-request");
      recentRequests = recentRequests.filter((at) => now() - at < REQUEST_LIFETIME_MS);
      if (recentRequests.length >= MAX_REQUESTS_PER_LIFETIME) return refused("too-many-requests");
      recentRequests.push(now());
      const list = await computers();
      if (list === null) return refused("unavailable");
      const asking = list.others.find((computer) => computer.nodeId === nodeId);
      if (!asking) return refused("unknown-computer");
      const earlier = live();
      if (earlier && earlier.facts.askingNodeId !== nodeId) return refused("busy");
      // The same computer asking again, after a restart for example, replaces its own request.
      if (earlier) {
        requests.delete(earlier.id);
        records.changed();
      }
      const own = newPairingKeyPair();
      const nonce = newPairingNonce();
      const facts = { askingKey: publicKey, receivingKey: own.publicKey, askingNodeId: nodeId, receivingNodeId: list.self.nodeId };
      const id = randomUUID();
      requests.set(id, { id, name: asking.name, actorId, facts, own, nonce, expiresAt: now() + UNCONFIRMED_LIFETIME_MS, state: "unconfirmed" });
      return { ok: true, id, publicKey: own.publicKey, commitment: pairingCommitment(facts, nonce) };
    },

    confirm(id, nonce, actorId) {
      const request = find(id, actorId);
      if (request?.state !== "unconfirmed") return refused("gone");
      if (!isRaw32Bytes(nonce)) return refused("bad-request");
      let agreed: ReturnType<typeof agreePairing>;
      try {
        agreed = agreePairing(request.own, request.facts.askingKey, request.facts, { asking: nonce, receiving: request.nonce });
      } catch {
        requests.delete(request.id);
        return refused("bad-request");
      }
      settle(request, { state: "waiting", digits: agreed.digits, keyDigest: sha256Hex(agreed.key), expiresAt: now() + REQUEST_LIFETIME_MS });
      clearTimeout(expiry);
      expiry = setTimeout(records.changed, REQUEST_LIFETIME_MS + 100);
      expiry.unref();
      return { ok: true, nonce: request.nonce };
    },

    status(id, actorId) {
      const request = find(id, actorId);
      if (request?.pairingId !== undefined) return { ok: true, state: "allowed", pairingId: request.pairingId };
      if (request?.state === "saving") return { ok: true, state: "waiting" };
      return request?.state === "waiting" || request?.state === "declined" ? { ok: true, state: request.state } : refused("gone");
    },

    withdraw(id, actorId) {
      const request = find(id, actorId);
      if (request?.state !== "waiting" && request?.state !== "unconfirmed") return;
      requests.delete(request.id);
      records.changed();
    },

    authenticate(key, actorId) {
      const keyDigest = sha256Hex(key);
      const computer = records.current().incoming.find((entry) => timingSafeEqualHexDigest(entry.keyDigest, keyDigest));
      if (!computer || computer.actorId !== actorId) return null;
      if (expired(computer)) {
        cutInBackground(computer.id, "expired");
        return null;
      }
      const { id } = computer;
      used(id);
      return {
        id,
        folders: releasableFolders().filter(({ path }) => computer.folders.includes(path)).map((folder) => ({ id: folder.id, name: folder.name })),
      };
    },

    cut,

    waiting() {
      const request = live();
      return request?.state === "waiting" && request.digits !== undefined ? { id: request.id, name: request.name, digits: request.digits } : null;
    },

    releasableFolders,

    async allow(id, folderIds) {
      const request = find(id);
      if (request?.state !== "waiting" || request.keyDigest === undefined || request.actorId !== ownerActorId()) return false;
      const folders = releasableFolders().filter((folder) => folderIds.includes(folder.id));
      if (folders.length === 0 || folders.length !== new Set(folderIds).size) return false;
      const { askingNodeId: nodeId } = request.facts;
      const at = now();
      const computer: IncomingComputer = {
        id: randomUUID(), nodeId, name: request.name, actorId: request.actorId, keyDigest: request.keyDigest,
        folders: folders.map(({ path }) => path), pairedAt: at, lastUsedAt: at,
      };
      // Pairing again replaces the computer's earlier key.
      const before = records.current().incoming;
      requests.set(id, { ...request, state: "saving" });
      try {
        await records.change({ incoming: [...before.filter((entry) => entry.nodeId !== nodeId), computer] });
      } catch (error) {
        requests.set(id, { ...request, state: "declined" });
        await cut(computer.id, "here").catch(() => undefined);
        throw error;
      }
      requests.set(id, { ...request, state: "allowed", pairingId: computer.id });
      log.info({ computer: computer.name, folders: folders.map(({ name }) => name) }, "own computer paired");
      return true;
    },

    decline(id) {
      const request = find(id);
      if (request?.state !== "waiting") return false;
      settle(request, { state: "declined" });
      log.info({ computer: request.name }, "own computer refused");
      return true;
    },

    prune() {
      const owner = ownerActorId();
      for (const computer of records.current().incoming) {
        if (expired(computer)) cutInBackground(computer.id, "expired");
        else if (owner !== null && computer.actorId !== owner) cutInBackground(computer.id, "account-changed");
      }
    },
  };
}
