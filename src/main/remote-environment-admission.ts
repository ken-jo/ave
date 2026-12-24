/** Lets a paired computer of the person open this one as a work environment: its pairing key buys a ticket, the ticket one browser session. */
import { randomBytes, randomUUID } from "node:crypto";
import { createLogger } from "../lib/logger.js";
import { sha256Hex, timingSafeEqualHexDigest } from "../lib/hex-digest-equal.js";
import { createTailnetControllerActor, type TailnetConversationCommandActor } from "./conversation-command-port.js";
import type { OwnComputerReceiver } from "./own-computer-receiver.js";
import type { TailnetShareActorId } from "./tailnet-pairing-share-store.js";

const log = createLogger("remote-environment");

const TICKET_LIFETIME_MS = 60_000;

/** One paired computer working here. It outlives a lost connection and ends with the pairing, or when this Ave closes. */
export interface RemoteEnvironment {
  /** The pairing id. */
  readonly id: string;
  readonly name: string;
  readonly ended: AbortSignal;
  /** Whom everything asked for in it acts for. */
  readonly remoteUser: TailnetConversationCommandActor;
}

/** The browser session of an environment; a newer one replaces it. */
export interface RemoteEnvironmentSession {
  readonly environment: RemoteEnvironment;
  /** Sent back by the page in a header, which a page of another origin cannot do. */
  readonly pageToken: string;
  readonly replaced: AbortSignal;
}

export interface RemoteEnvironmentAdmission {
  /** For a computer whose key was just checked. */
  ticket(pairingId: string): string;
  /** A ticket works once. */
  enter(ticket: string, actorId: TailnetShareActorId): { readonly cookie: string; readonly name: string } | null;
  /** Counts as a use of the pairing. */
  session(cookie: string, actorId: TailnetShareActorId): RemoteEnvironmentSession | null;
  /** Ends every environment whose pairing is gone. */
  refresh(): void;
  close(): void;
}

const newSecret = () => randomBytes(32).toString("base64url");

export function createRemoteEnvironmentAdmission({ receiver, ownerNow, now = Date.now }: {
  readonly receiver: Pick<OwnComputerReceiver, "pairedName" | "use">;
  /** Asks Tailscale again whose computer this is. */
  readonly ownerNow: () => Promise<TailnetShareActorId | null>;
  readonly now?: () => number;
}): RemoteEnvironmentAdmission {
  const tickets = new Map<string, { readonly digest: string; readonly expiresAt: number }>();
  const environments = new Map<string, { readonly environment: RemoteEnvironment; readonly end: AbortController }>();
  const sessions = new Map<string, { readonly digest: string; readonly session: RemoteEnvironmentSession; readonly replace: AbortController }>();

  const end = (id: string) => {
    tickets.delete(id);
    sessions.delete(id);
    const open = environments.get(id);
    environments.delete(id);
    if (!open) return;
    log.info({ computer: open.environment.name }, "remote environment ended");
    open.end.abort();
  };
  const open = (id: string, name: string, actorId: TailnetShareActorId): RemoteEnvironment => {
    const existing = environments.get(id);
    if (existing) return existing.environment;
    const controller = new AbortController();
    const isCurrent = () => !controller.signal.aborted && receiver.pairedName(id) !== null;
    const remoteUser = createTailnetControllerActor(actorId.slice("tailnet:".length), {
      pairedShare: { pairingId: id, pairingEpoch: 1, shareId: randomUUID(), shareEpoch: 1, scope: randomUUID() },
      pairedShareGuard: { isCurrent, refreshCurrent: async () => await ownerNow() === actorId && isCurrent() },
      remoteConnection: true,
    });
    const environment = { id, name, ended: controller.signal, remoteUser };
    environments.set(id, { environment, end: controller });
    log.info({ computer: name }, "remote environment opened");
    return environment;
  };

  return {
    ticket(pairingId) {
      const ticket = newSecret();
      tickets.set(pairingId, { digest: sha256Hex(ticket), expiresAt: now() + TICKET_LIFETIME_MS });
      return ticket;
    },

    enter(ticket, actorId) {
      const digest = sha256Hex(ticket);
      const [id, entry] = [...tickets].find(([, candidate]) => timingSafeEqualHexDigest(candidate.digest, digest)) ?? [];
      if (id === undefined || entry === undefined) return null;
      tickets.delete(id);
      if (entry.expiresAt <= now() || !receiver.use(id, actorId)) return null;
      const name = receiver.pairedName(id);
      if (name === null) return null;
      const cookie = newSecret();
      const replace = new AbortController();
      const earlier = sessions.get(id);
      sessions.set(id, {
        digest: sha256Hex(cookie), replace,
        session: { environment: open(id, name, actorId), pageToken: newSecret(), replaced: replace.signal },
      });
      earlier?.replace.abort();
      return { cookie, name };
    },

    session(cookie, actorId) {
      const digest = sha256Hex(cookie);
      const [id, entry] = [...sessions].find(([, candidate]) => timingSafeEqualHexDigest(candidate.digest, digest)) ?? [];
      return id !== undefined && entry !== undefined && receiver.use(id, actorId) ? entry.session : null;
    },

    refresh() {
      for (const id of [...environments.keys()]) if (receiver.pairedName(id) === null) end(id);
    },

    close() {
      for (const id of [...environments.keys()]) end(id);
    },
  };
}
