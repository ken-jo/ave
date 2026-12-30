/** The side that hands work over: pairs with a one-time key, keeps one session for each computer, and sends requests through it. */
import { createLogger } from "../lib/logger.js";
import { readConnectionLine } from "./own-computer-tunnel-key.js";
import { startTunnelPairing, startTunnelSession, type OutgoingTunnelSession } from "./own-computer-tunnel-messages.js";
import { TUNNEL_SESSION_LIFETIME_MS } from "./own-computer-tunnel-receiver.js";
import type { OutgoingTunnelPeer, TunnelPeerStore } from "./own-computer-tunnel-store.js";
import type { PeerAnswer, PeerRequest } from "./own-computer-way.js";

const log = createLogger("own-computer-tunnel");

/** One request to a tunnel address; null when nothing usable came back, `gone` when the tunnel service says that nothing is open there. */
export type PostToTunnel = (origin: string, action: "pair" | "session" | "message", body: Buffer) => Promise<{ readonly status: number; readonly body: Buffer } | "gone" | null>;

/** `refused`: it answers but does not take this computer. The tunnel service could pretend that, so nothing is deleted for it. */
type Unanswered = "offline" | "refused" | "gone";
type PeerState = "connected" | Unanswered;
/** Longer than any wait between two questions while somebody looks. */
const OLD_ANSWER_MS = 90_000;

interface KeptSession {
  readonly started: Promise<OutgoingTunnelSession | Unanswered>;
  readonly renewAt: number;
}

export interface TunnelSender {
  pair(line: string): Promise<"paired" | "bad-key" | "not-saved" | "offline" | "refused">;
  send(id: string, request: PeerRequest): Promise<PeerAnswer | null>;
  state(id: string): PeerState;
  /** It answered, but that is a while ago and says little about now. */
  isOld(id: string): boolean;
  cut(id: string): Promise<boolean>;
}

export function createTunnelSender({ store, post, computerName, changed, paired, now = Date.now }: {
  readonly store: TunnelPeerStore;
  readonly post: PostToTunnel;
  readonly computerName: string;
  readonly changed: () => void;
  /** Called before anything is sent over the new pairing. */
  readonly paired?: (id: string) => void;
  readonly now?: () => number;
}): TunnelSender {
  const sessions = new Map<string, KeptSession>();
  const states = new Map<string, PeerState>();
  const answeredAt = new Map<string, number>();
  const isOld = (id: string) => states.get(id) === "connected" && now() - (answeredAt.get(id) ?? 0) > OLD_ANSWER_MS;
  const outgoing = (id: string) => store.current().outgoing.find((peer) => peer.id === id);

  const startSession = async (peer: OutgoingTunnelPeer): Promise<OutgoingTunnelSession | Unanswered> => {
    const { message, finish } = startTunnelSession(store.identity(), peer.publicKey);
    const answer = await post(peer.origin, "session", message);
    if (answer === "gone") return answer;
    if (answer?.status !== 200) return answer?.status === 401 ? "refused" : "offline";
    try {
      return finish(answer.body);
    } catch {
      return "offline";
    }
  };
  const sessionOf = (peer: OutgoingTunnelPeer): KeptSession => {
    const kept = sessions.get(peer.id);
    if (kept !== undefined && now() < kept.renewAt) return kept;
    // Before the other side ends it, so the usual request needs no second try.
    const next: KeptSession = { started: startSession(peer), renewAt: now() + TUNNEL_SESSION_LIFETIME_MS * 0.9 };
    sessions.set(peer.id, next);
    return next;
  };
  const forget = (id: string, session: KeptSession) => { if (sessions.get(id) === session) sessions.delete(id); };

  /**
   * One more try after a refusal, because the other side may have started anew and forgotten the session. The tunnel service can
   * pretend a refusal, so the request may have run already. After a lost answer the caller decides.
   */
  const exchange = async (peer: OutgoingTunnelPeer, request: PeerRequest, mayRetry = true): Promise<PeerAnswer | Unanswered> => {
    const kept = sessionOf(peer);
    const session = await kept.started;
    if (typeof session === "string") {
      forget(peer.id, kept);
      return session;
    }
    const sealed = session.seal(request);
    if (sealed === null) return { status: 413, body: { error: "request-too-large" } };
    const answer = await post(peer.origin, "message", sealed.message);
    if (answer === "gone") {
      forget(peer.id, kept);
      return answer;
    }
    if (answer?.status === 401) {
      forget(peer.id, kept);
      return mayRetry ? exchange(peer, request, false) : "refused";
    }
    try {
      if (answer?.status === 200) return sealed.open(answer.body);
    } catch {
      // Not from the other computer.
    }
    return "offline";
  };
  const setState = (id: string, state: PeerState) => {
    if (outgoing(id) === undefined) return;
    const isSame = states.get(id) === state && !isOld(id);
    if (state === "connected") answeredAt.set(id, now());
    if (isSame) return;
    states.set(id, state);
    changed();
  };
  const send: TunnelSender["send"] = async (id, request) => {
    const peer = outgoing(id);
    if (peer === undefined) return { status: 401, body: { error: "not-paired" } };
    const answer = await exchange(peer, request);
    const isUnanswered = typeof answer === "string";
    // Connected anew in the meantime: this is about the old address.
    if (isUnanswered && outgoing(id)?.origin !== peer.origin) return null;
    setState(id, isUnanswered ? answer : "connected");
    // A refusal carries no proof of who made it. And a computer cut off in the meantime is not heard any more.
    return isUnanswered || outgoing(id) === undefined ? null : answer;
  };
  const leave = (peer: OutgoingTunnelPeer) => {
    void exchange(peer, { method: "POST", path: "/peers/leave" }).catch(() => undefined).finally(() => { sessions.delete(peer.id); });
  };

  return {
    async pair(line) {
      const target = readConnectionLine(line);
      if (target === null) return "bad-key";
      try {
        await store.load();
      } catch (err) {
        log.error({ err }, "the key for own computers could not be read");
        return "not-saved";
      }
      const { message, finish } = startTunnelPairing(target.psk, { publicKey: store.identity().publicKey.toString("base64url"), name: computerName });
      const answer = await post(target.origin, "pair", message);
      if (answer === "gone") return "offline";
      if (answer?.status !== 200) return answer?.status === 401 ? "refused" : "offline";
      let found: ReturnType<typeof finish>;
      try {
        found = finish(answer.body);
      } catch {
        return "refused";
      }
      // The same long-term key is the same computer: it is renewed, not listed twice.
      const before = store.current().outgoing.find(({ publicKey }) => publicKey === found.publicKey);
      const peer: OutgoingTunnelPeer = { ...found, name: before?.name ?? found.name, origin: target.origin, pairedAt: now() };
      try {
        await store.change(({ outgoing }) => ({ outgoing: [...outgoing.filter(({ publicKey }) => publicKey !== peer.publicKey), peer] }),
          () => store.current().outgoing.find(({ publicKey }) => publicKey === peer.publicKey) === before);
      } catch (err) {
        log.error({ err }, "own computer pairing through the tunnel was not saved");
        leave(peer);
        return "not-saved";
      }
      sessions.delete(peer.id);
      paired?.(peer.id);
      log.info({ computer: peer.name }, "paired with own computer through the tunnel");
      changed();
      // The first session proves both long-term keys.
      await send(peer.id, { method: "POST", path: "/peers/self" });
      return "paired";
    },
    send,
    state: (id) => states.get(id) ?? "offline",
    isOld,
    async cut(id) {
      const peer = outgoing(id);
      if (peer === undefined) return false;
      states.delete(id);
      try {
        await store.remove(id);
      } finally {
        log.info({ computer: peer.name }, "own computer cut off from here");
        // The other computer forgets this one too if it can be reached.
        leave(peer);
        changed();
      }
      return true;
    },
  };
}
