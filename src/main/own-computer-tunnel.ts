/**
 * The way between two of the person's computers through a tunnel: open for a chosen time, paired with a one-time key, everything
 * after that encrypted between the two computers. It exists only where a tunnel starter is passed in, and stays closed until the person opens it.
 *
 * A request can arrive twice, in different sessions: an answer can be lost, and the tunnel can pretend a refusal. So the receiving
 * side starts a `messageId` once.
 *
 * Every end of a permission calls `changed`: cut, a folder withdrawn, a project removed from Ave, and the end of the way. After the
 * way closed and opened again, `peer(id)` is current again while an `isCurrent` from before stays false. So work that must end with
 * its permission stops on `changed` and asks the `isCurrent` it started with; asking `peer(id)` later would revive it.
 */
import { createLogger } from "../lib/logger.js";
import type { SecretStore } from "../lib/protected-secret-store.js";
import { isRecord } from "../shared/is-record.js";
import type { NgrokOpenFailure } from "../shared/own-computers.js";
import { registerShutdownHook } from "./app-quit.js";
import { postToTunnel } from "./own-computer-client.js";
import { startTunnelIngress } from "./own-computer-tunnel-ingress.js";
import { connectionLine, tunnelOrigin } from "./own-computer-tunnel-key.js";
import { createTunnelReceiver } from "./own-computer-tunnel-receiver.js";
import { createTunnelSender, type PostToTunnel, type TunnelSender } from "./own-computer-tunnel-sender.js";
import { createTunnelPeerStore } from "./own-computer-tunnel-store.js";
import type { AnswerPeer, ComputerWay, PairedPeer } from "./own-computer-way.js";

const log = createLogger("own-computer-tunnel");

const OPEN_HOURS: readonly unknown[] = [1, 8, 24];
const FAILURE_CODES = ["not-installed", "not-signed-in", "limit-reached", "in-use", "start-failed"] as const satisfies readonly NgrokOpenFailure["code"][];
const UNTIL_STOPPED = "until-stopped";
/** By the clock on the wall: a timer of hours stands still while the computer sleeps. */
const END_CHECK_MS = 10_000;

/**
 * `start` throws an error with a `code` the page has words for, and with `usedBy` when another feature holds the one tunnel. The
 * tunnel program can be left running then, so `stop` follows it too. The program must die with this app, also when the app is killed: the port is then free for any
 * local program, and nothing of ours stands between that program and the internet.
 */
export interface OwnComputerTunnelHost {
  readonly computerName: string;
  /** Whether the program that `start` needs is on this computer. */
  isInstalled(): boolean;
  start(options: { readonly port: number }): Promise<{
    readonly publicBaseUrl: string;
    /** Settles when the tunnel is gone, whoever ended it. */
    readonly stopped: Promise<unknown>;
  }>;
  /** Ends only what `start` started. Rejects while that still runs, and can be called again. */
  stop(): Promise<unknown>;
}

interface OpenWay {
  /** Empty until the tunnel is up. */
  origin: string;
  readonly until: number | null;
  /** False while the tunnel still runs. */
  close(): Promise<boolean>;
}

interface TunnelState {
  /** `close-failed`: every request is refused, but the tunnel still runs; `close` tries again. */
  readonly state: "closed" | "opening" | "open" | "closing" | "close-failed";
  /** Why the last opening failed; null after one that worked or that a close gave up. */
  readonly failure: NgrokOpenFailure | null;
  /** Null while it is not open, and when it stays open until it is stopped. */
  readonly until: number | null;
  /** `key host`, to be entered on the other computer once. */
  readonly key: { readonly line: string; readonly until: number; readonly isRenewal: boolean } | null;
  /** The connected computers that know only an earlier address, by name. */
  readonly moved: readonly string[];
  /** What a key can release. */
  readonly folders: PairedPeer["folders"];
  /** `isNew`: it paired and the person has not confirmed seeing it. */
  readonly incoming: readonly { readonly id: string; readonly name: string; readonly folders: readonly string[]; readonly lastUsedAt: number; readonly isNew: boolean }[];
  readonly outgoing: readonly { readonly id: string; readonly name: string; readonly state: ReturnType<TunnelSender["state"]>; readonly isOld: boolean }[];
}

export interface OwnComputerTunnel {
  readonly way: ComputerWay;
  /** List the stored pairings; without it they are listed at the first use. */
  load(): Promise<void>;
  state(): TunnelState;
  /** What a computer may use now, for work that outlives its request; null once that ended, and while the way is not open. */
  peer(id: string): PairedPeer | null;
  /** For 1, 8 or 24 hours, or `until-stopped`; it always ends with the app. Null once open. */
  open(time: unknown): Promise<NgrokOpenFailure | { readonly code: "not-allowed" } | null>;
  /** Settles when an opening in progress and the closing are over; `state` tells whether it worked. */
  close(): Promise<void>;
  /** False unless the way is open and every folder can be released. Replaces the key before it. Null renews a connected computer. */
  newKey(folderIds: readonly string[] | null): boolean;
  dropKey(): void;
  /** Pair with the computer whose line this is. */
  connect(line: string): ReturnType<TunnelSender["pair"]>;
  /** The person saw that this computer paired. */
  noticed(id: string): Promise<boolean>;
  cut(id: string): Promise<boolean>;
}

export function createOwnComputerTunnel({ host, secrets, folders, changed, paired, post = postToTunnel, now = Date.now }: {
  readonly host: OwnComputerTunnelHost;
  /** Opened when a person first uses the way, or by `load`. */
  readonly secrets: () => Promise<SecretStore>;
  readonly folders: () => PairedPeer["folders"];
  readonly changed: () => void;
  readonly paired?: (id: string) => void;
  readonly post?: PostToTunnel;
  readonly now?: () => number;
}): OwnComputerTunnel {
  const store = createTunnelPeerStore(secrets);
  const { computerName } = host;
  let answer: AnswerPeer = async () => ({ status: 404, body: { error: "not-found" } });
  const receiver = createTunnelReceiver({ store, origin: () => openWay()?.origin ?? null, folders, computerName, changed, now, answer: (peer, request) => answer(peer, request) });
  const sender = createTunnelSender({ store, post, computerName, changed, paired, now });

  let way: OpenWay | null = null;
  /** The opening in progress; it gives up when a close takes over. */
  let opening: Promise<unknown> | null = null;
  let closing: Promise<void> | null = null;
  let isCloseFailed = false;
  let isGivenUp = false;
  let failure: NgrokOpenFailure | null = null;
  const openWay = () => opening || closing || isCloseFailed ? null : way;

  const end = async () => {
    if (opening) {
      // A start that hangs would run out its time first. Whether the tunnel is gone is asked again below.
      await host.stop().catch(() => undefined);
      await opening;
    }
    isCloseFailed = way !== null && !await way.close();
    if (!isCloseFailed) way = null;
    closing = null;
    changed();
  };
  const close = () => {
    closing ??= Promise.resolve().then(end);
    // Permissions end now, not when the tunnel is gone.
    receiver.close();
    return closing;
  };

  const start = async (until: number | null) => {
    await store.load();
    const ingress = await startTunnelIngress(receiver);
    const timer = setInterval(() => { if (until !== null && now() >= until) void close(); }, END_CHECK_MS);
    timer.unref();
    const opened: OpenWay = {
      origin: "",
      until,
      async close() {
        ingress.refuse();
        try {
          await host.stop();
        } catch (err) {
          log.error({ err }, "the tunnel for own computers still runs");
          return false;
        }
        clearInterval(timer);
        // Only now may another program take the port.
        await ingress.close();
        log.info("the way for own computers is closed");
        return true;
      },
    };
    // Before the start: one that fails can leave a tunnel that leads to this port.
    way = opened;
    if (closing) throw new Error("given-up");
    const tunnel = await host.start({ port: ingress.port });
    const origin = tunnelOrigin(tunnel.publicBaseUrl);
    const ended = () => { if (way === opened) void close(); };
    tunnel.stopped.then(ended, ended);
    if (origin === null || closing) throw new Error("tunnel-not-usable");
    opened.origin = origin;
    ingress.accept();
    log.info({ until: until === null ? UNTIL_STOPPED : new Date(until).toISOString() }, "the way for own computers is open");
  };
  registerShutdownHook("own-computer-tunnel", () => { void close(); });

  return {
    way: {
      address: () => openWay()?.origin ?? null,
      send: sender.send,
      receive(next) { answer = next; },
    },
    load: store.load,
    state() {
      const opened = openWay();
      const key = opened && receiver.key();
      const projects = folders();
      return {
        state: closing ? "closing" : opening ? "opening" : isCloseFailed ? "close-failed" : opened ? "open" : "closed",
        failure,
        until: opened?.until ?? null,
        key: opened && key ? { line: connectionLine(opened.origin, key.text), until: key.expiresAt, isRenewal: key.isRenewal } : null,
        moved: receiver.moved().map(({ name }) => name),
        folders: projects,
        incoming: receiver.peers().map(({ id, name, folders: paths, lastUsedAt, noticed }) => ({
          id, name, lastUsedAt, isNew: !noticed, folders: projects.filter(({ path }) => paths.includes(path)).map((folder) => folder.name),
        })),
        outgoing: store.current().outgoing.map(({ id, name }) => ({ id, name, state: sender.state(id), isOld: sender.isOld(id) })),
      };
    },
    peer: (id) => openWay() && receiver.peer(id),
    async open(time) {
      if (way || opening || closing || (time !== UNTIL_STOPPED && !OPEN_HOURS.includes(time))) return { code: "not-allowed" };
      isGivenUp = false;
      failure = null;
      const attempt = start(time === UNTIL_STOPPED ? null : now() + Number(time) * 60 * 60_000);
      opening = attempt.catch(() => undefined);
      changed();
      try {
        await attempt;
        return null;
      } catch (err) {
        opening = null;
        if (way) void close();
        await closing;
        const { code, usedBy } = isRecord(err) ? err : {};
        log.warn({ code }, "the way for own computers did not open");
        const found: NgrokOpenFailure = { code: FAILURE_CODES.find((known) => known === code) ?? "start-failed", ...(typeof usedBy === "string" ? { usedBy } : {}) };
        if (!isGivenUp) failure = found;
        return found;
      } finally {
        opening = null;
        changed();
      }
    },
    close() {
      isGivenUp = true;
      return close();
    },
    newKey: (folderIds) => openWay() !== null && receiver.newKey(folderIds) !== null,
    dropKey: receiver.dropKey,
    connect: sender.pair,
    noticed: receiver.noticed,
    cut: (id) => receiver.cut(id, "here") || sender.cut(id),
  };
}
