/** The side work is handed to: one one-time key at a time, the sessions of paired computers, and their requests. Every refusal is
 * null, whatever the reason, so the tunnel and strangers learn nothing from it. */
import { randomUUID } from "node:crypto";
import { createLogger } from "../lib/logger.js";
import { OWN_COMPUTER_UNUSED_LIMIT_MS } from "./own-computer-receiver.js";
import { newOneTimeKey, pairingPsk } from "./own-computer-tunnel-key.js";
import { answerTunnelPairing, answerTunnelSession, tunnelSessionIdOf, type IncomingTunnelSession } from "./own-computer-tunnel-messages.js";
import type { IncomingTunnelPeer, TunnelPeerStore } from "./own-computer-tunnel-store.js";
import { WORK_NOT_PERMITTED, type AnswerPeer, type PairedPeer, type PeerAnswer } from "./own-computer-way.js";

const log = createLogger("own-computer-tunnel");

export const ONE_TIME_KEY_LIFETIME_MS = 10 * 60_000;
export const TUNNEL_SESSION_LIFETIME_MS = 60 * 60_000;
/** How far the saved last use may lag behind. */
const LAST_USE_SAVE_MS = 60 * 60_000;
/** Unanswered requests of one computer. */
const MAX_RUNNING_REQUESTS = 8;

interface OneTimeKey {
  readonly text: string;
  readonly psk: Buffer;
  /** Null: for a computer that is connected already and only needs the new address. Nobody else can use it. */
  readonly folders: readonly string[] | null;
  readonly expiresAt: number;
}

interface LiveSession {
  readonly peerId: string;
  readonly session: IncomingTunnelSession;
  readonly expiresAt: number;
  /** A message opened, so the computer itself started it and not somebody who repeats an old start. */
  isProven: boolean;
}

export interface TunnelReceiver {
  /** Null unless every folder can be released; replaces the key before it. Without folders it renews: name, folders and permission of
   * the connected computer that uses it stay as they are. */
  newKey(folderIds: readonly string[] | null): string | null;
  key(): { readonly text: string; readonly expiresAt: number; readonly isRenewal: boolean } | null;
  dropKey(): void;
  pair(message: Buffer): Promise<Buffer | null>;
  startSession(message: Buffer): Promise<Buffer | null>;
  request(message: Buffer): Promise<Buffer | null>;
  /** What a computer may use now, for work that outlives its request; null once that ended. */
  peer(id: string): PairedPeer | null;
  /** The computers that may still hand work here. */
  peers(): readonly IncomingTunnelPeer[];
  /** Those of them that know only another address than the one of now. */
  moved(): readonly IncomingTunnelPeer[];
  noticed(id: string): Promise<boolean>;
  cut(id: string, reason: "here" | "there" | "expired"): false | Promise<true>;
  /** Ends the key and every session; the pairings stay. */
  close(): void;
}

export function createTunnelReceiver({ store, origin, folders, computerName, answer, changed, now = Date.now }: {
  readonly store: TunnelPeerStore;
  /** The address of now; null while there is none. */
  readonly origin: () => string | null;
  readonly folders: () => PairedPeer["folders"];
  readonly computerName: string;
  readonly answer: AnswerPeer;
  /** Called at once after a permission ended, when `isCurrent` is already false. */
  readonly changed: () => void;
  readonly now?: () => number;
}): TunnelReceiver {
  let oneTimeKey: OneTimeKey | null = null;
  const sessions = new Map<string, LiveSession>();
  const running = new Map<string, number>();
  /** Replaced when the way closes: what a computer was permitted ends with it. */
  let opening = Symbol("opening");

  const liveKey = () => {
    if (oneTimeKey !== null && oneTimeKey.expiresAt <= now()) oneTimeKey = null;
    return oneTimeKey;
  };
  const incoming = () => store.current().incoming;
  const endSessions = (peerId: string, isEnding: (session: LiveSession) => boolean = () => true) => {
    for (const [id, session] of sessions) if (session.peerId === peerId && isEnding(session)) sessions.delete(id);
  };

  const cut: TunnelReceiver["cut"] = (id, reason) => {
    const peer = incoming().find((entry) => entry.id === id);
    if (!peer) return false;
    endSessions(id);
    try {
      return store.remove(id).then(() => true as const);
    } finally {
      log.info({ computer: peer.name, reason }, "own computer cut off from the tunnel");
      changed();
    }
  };
  const expired = (peer: IncomingTunnelPeer) => now() - peer.lastUsedAt >= OWN_COMPUTER_UNUSED_LIMIT_MS;
  const current = (matches: (peer: IncomingTunnelPeer) => boolean): IncomingTunnelPeer | undefined => {
    const peer = incoming().find(matches);
    if (peer === undefined || !expired(peer)) return peer;
    const removal = cut(peer.id, "expired");
    if (removal) void removal.catch((err) => log.error({ err }, "expired computer removal was not saved"));
    return undefined;
  };
  /** The projects in Ave now: none while their list cannot be read. */
  const releasable = () => refusedAsNull(folders) ?? [];
  const permitted = ({ id, name, folders: paths }: IncomingTunnelPeer): PairedPeer => {
    const released = releasable().filter(({ path }) => paths.includes(path));
    const since = opening;
    return {
      id, name, folders: released,
      isCurrent() {
        const entry = opening === since ? current((other) => other.id === id) : undefined;
        if (entry === undefined) return false;
        const still = releasable();
        return released.every(({ path }) => entry.folders.includes(path) && still.some((folder) => folder.path === path));
      },
    };
  };
  const isMoved = (peer: IncomingTunnelPeer) => {
    const address = origin();
    return address !== null && peer.origin !== undefined && peer.origin !== address;
  };
  const used = (peer: IncomingTunnelPeer) => {
    const at = now();
    const address = origin() ?? peer.origin;
    if (at - peer.lastUsedAt < LAST_USE_SAVE_MS && address === peer.origin) return;
    const wasMoved = isMoved(peer);
    const since = opening;
    return store.change(({ incoming }) => ({
      incoming: incoming.map((entry) => entry === peer ? { ...entry, lastUsedAt: at, origin: address } : entry),
    }), () => opening === since && incoming().includes(peer) && !expired(peer)).then(() => { if (wasMoved) changed(); });
  };

  return {
    newKey(folderIds) {
      const chosen = folderIds && folders().filter(({ id }) => folderIds.includes(id));
      if (chosen ? chosen.length === 0 || chosen.length !== new Set(folderIds).size : incoming().length === 0) return null;
      const text = newOneTimeKey();
      const psk = pairingPsk(text);
      if (psk === null) return null;
      oneTimeKey = { text, psk, folders: chosen?.map(({ path }) => path) ?? null, expiresAt: now() + ONE_TIME_KEY_LIFETIME_MS };
      changed();
      return text;
    },
    key() {
      const key = liveKey();
      return key && { text: key.text, expiresAt: key.expiresAt, isRenewal: key.folders === null };
    },
    dropKey() {
      oneTimeKey = null;
      changed();
    },

    async pair(message) {
      const key = liveKey();
      if (key === null) return null;
      const attempt = refusedAsNull(() => answerTunnelPairing(key.psk, message));
      if (attempt === null) return null;
      // Used up by the first computer that holds it, whatever comes next.
      oneTimeKey = null;
      const { publicKey, name } = attempt.peer;
      const own = store.identity().publicKey.toString("base64url");
      if (publicKey === own) {
        changed();
        return null;
      }
      const at = now();
      // Its long-term key says which computer it is, never its name. Here the key is only stated, inside the encryption; the first
      // session proves it.
      const before = current((entry) => entry.publicKey === publicKey);
      if (key.folders === null && !before) {
        changed();
        return null;
      }
      // Pairing again replaces the computer's earlier entry, under the same id.
      const peer: IncomingTunnelPeer = {
        id: before?.id ?? randomUUID(), name: before?.name ?? name, publicKey, folders: key.folders ?? before?.folders ?? [], pairedAt: at, lastUsedAt: at,
        noticed: key.folders === null && before?.noticed === true, origin: origin() ?? undefined,
      };
      try {
        const reply = attempt.answer({ publicKey: own, name: computerName, id: peer.id });
        const since = opening;
        await store.change(({ incoming }) => ({ incoming: [...incoming.filter((entry) => entry.publicKey !== publicKey), peer] }),
          () => opening === since && now() < key.expiresAt && (origin() ?? undefined) === peer.origin
            && incoming().find((entry) => entry.publicKey === publicKey) === before);
        endSessions(peer.id);
        log.info({ computer: name }, "own computer paired through the tunnel");
        return reply;
      } catch (err) {
        log.error({ err }, "own computer pairing through the tunnel was not saved");
        return null;
      } finally {
        changed();
      }
    },

    async startSession(message) {
      const attempt = refusedAsNull(() => answerTunnelSession(store.identity(), message));
      const peer = attempt && incoming().find(({ publicKey }) => publicKey === attempt.peerKey);
      if (!peer) return null;
      if (expired(peer)) {
        await cut(peer.id, "expired");
        return null;
      }
      const accepted = refusedAsNull(() => attempt.accept());
      if (accepted === null) return null;
      // Two at most for each computer: the one in use, and the newest start that proved nothing yet.
      endSessions(peer.id, ({ isProven, expiresAt }) => !isProven || expiresAt <= now());
      sessions.set(accepted.id, { peerId: peer.id, session: accepted.session, expiresAt: now() + TUNNEL_SESSION_LIFETIME_MS, isProven: false });
      return accepted.reply;
    },

    async request(message) {
      const id = tunnelSessionIdOf(message);
      const live = id === null ? undefined : sessions.get(id);
      if (id === null || live === undefined || live.expiresAt <= now()) return null;
      const opened = refusedAsNull(() => live.session.open(message));
      if (opened === null) return null;
      const { peerId } = live;
      const peer = current((entry) => entry.id === peerId);
      if (!peer) return null;
      if (!live.isProven) {
        live.isProven = true;
        endSessions(peerId, (other) => other !== live && other.isProven);
      }
      const from = permitted(peer);
      const { request } = opened;
      if (request.path === "/peers/leave") {
        const reply = opened.answer({ status: 200, body: {} });
        return await cut(peerId, "there") ? reply : null;
      }
      const saving = used(peer);
      if (saving) {
        await saving.catch((err) => log.warn({ err }, "last use of own computer was not saved"));
        if (sessions.get(id) !== live || live.expiresAt <= now() || !from.isCurrent()) return null;
      }
      if (request.path === "/peers/self") return opened.answer({ status: 200, body: { folders: from.folders.map(({ id: folderId, name }) => ({ id: folderId, name })) } });
      const count = running.get(peerId) ?? 0;
      if (count >= MAX_RUNNING_REQUESTS) return opened.answer({ status: 429, body: { error: "too-many-requests" } });
      running.set(peerId, count + 1);
      let result: PeerAnswer;
      try {
        result = await answer(from, request);
      } catch (err) {
        log.warn({ err }, "a request of an own computer failed");
        result = { status: 500, body: { error: "internal" } };
      } finally {
        const left = (running.get(peerId) ?? 1) - 1;
        if (left > 0) running.set(peerId, left);
        else running.delete(peerId);
      }
      return opened.answer(from.isCurrent() ? result : WORK_NOT_PERMITTED);
    },

    peer(id) {
      const peer = current((entry) => entry.id === id);
      return peer ? permitted(peer) : null;
    },
    peers: () => incoming().filter(({ lastUsedAt }) => now() - lastUsedAt < OWN_COMPUTER_UNUSED_LIMIT_MS),
    moved: () => incoming().filter((peer) => now() - peer.lastUsedAt < OWN_COMPUTER_UNUSED_LIMIT_MS && isMoved(peer)),
    async noticed(id) {
      const seen = incoming().find((peer) => peer.id === id);
      if (!seen) return false;
      await store.change(({ incoming }) => ({ incoming: incoming.map((peer) => peer === seen ? { ...peer, noticed: true } : peer) }),
        () => incoming().includes(seen));
      changed();
      return true;
    },
    cut,
    close() {
      oneTimeKey = null;
      opening = Symbol("opening");
      sessions.clear();
      changed();
    },
  };
}

/** Never logged: a message of a stranger that does not open may hold part of a key. */
function refusedAsNull<T>(run: () => T): T | null {
  try {
    return run();
  } catch {
    return null;
  }
}
