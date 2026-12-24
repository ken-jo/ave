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
  readonly folders: readonly string[];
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
  /** Null unless every folder can be released; replaces the key before it. */
  newKey(folderIds: readonly string[]): string | null;
  key(): { readonly text: string; readonly expiresAt: number } | null;
  dropKey(): void;
  pair(message: Buffer): Buffer | null;
  startSession(message: Buffer): Buffer | null;
  request(message: Buffer): Promise<Buffer | null>;
  /** What a computer may use now, for work that outlives its request; null once that ended. */
  peer(id: string): PairedPeer | null;
  /** The computers that may still hand work here. */
  peers(): readonly IncomingTunnelPeer[];
  noticed(id: string): boolean;
  cut(id: string, reason: "here" | "there" | "expired"): boolean;
  /** Ends the key and every session; the pairings stay. */
  close(): void;
}

export function createTunnelReceiver({ store, folders, computerName, answer, changed, now = Date.now }: {
  readonly store: TunnelPeerStore;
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
      store.remove(id);
    } finally {
      log.info({ computer: peer.name, reason }, "own computer cut off from the tunnel");
      changed();
    }
    return true;
  };
  const current = (matches: (peer: IncomingTunnelPeer) => boolean): IncomingTunnelPeer | undefined => {
    const peer = incoming().find(matches);
    if (peer === undefined || now() - peer.lastUsedAt < OWN_COMPUTER_UNUSED_LIMIT_MS) return peer;
    cut(peer.id, "expired");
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
  const used = ({ id, lastUsedAt }: IncomingTunnelPeer) => {
    const at = now();
    if (at - lastUsedAt < LAST_USE_SAVE_MS) return;
    store.change({ incoming: incoming().map((entry) => entry.id === id ? { ...entry, lastUsedAt: at } : entry) });
  };

  return {
    newKey(folderIds) {
      const chosen = folders().filter(({ id }) => folderIds.includes(id));
      if (chosen.length === 0 || chosen.length !== new Set(folderIds).size) return null;
      const text = newOneTimeKey();
      const psk = pairingPsk(text);
      if (psk === null) return null;
      oneTimeKey = { text, psk, folders: chosen.map(({ path }) => path), expiresAt: now() + ONE_TIME_KEY_LIFETIME_MS };
      changed();
      return text;
    },
    key() {
      const key = liveKey();
      return key && { text: key.text, expiresAt: key.expiresAt };
    },
    dropKey() {
      oneTimeKey = null;
      changed();
    },

    pair(message) {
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
      // Pairing again replaces the computer's earlier entry, under the same id.
      const before = incoming().find((entry) => entry.publicKey === publicKey);
      const peer: IncomingTunnelPeer = { id: before?.id ?? randomUUID(), name, publicKey, folders: key.folders, pairedAt: at, lastUsedAt: at, noticed: false };
      try {
        const reply = attempt.answer({ publicKey: own, name: computerName, id: peer.id });
        store.change({ incoming: [...incoming().filter((entry) => entry.publicKey !== publicKey), peer] });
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

    startSession(message) {
      const attempt = refusedAsNull(() => answerTunnelSession(store.identity(), message));
      const peer = attempt && current(({ publicKey }) => publicKey === attempt.peerKey);
      if (!peer) return null;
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
      if (live === undefined || live.expiresAt <= now()) return null;
      const opened = refusedAsNull(() => live.session.open(message));
      if (opened === null) return null;
      const { peerId } = live;
      const peer = current((entry) => entry.id === peerId);
      if (!peer) return null;
      if (!live.isProven) {
        live.isProven = true;
        endSessions(peerId, (other) => other !== live && other.isProven);
      }
      refusedAsNull(() => used(peer));

      const from = permitted(peer);
      const { request } = opened;
      if (request.path === "/peers/leave") {
        const reply = opened.answer({ status: 200, body: {} });
        refusedAsNull(() => cut(peerId, "there"));
        return reply;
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
    noticed(id) {
      if (!incoming().some((peer) => peer.id === id)) return false;
      store.change({ incoming: incoming().map((peer) => peer.id === id ? { ...peer, noticed: true } : peer) });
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
