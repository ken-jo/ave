/** The side that hands work over: asks one of the person's computers for a pairing and keeps the key it gets. */
import { createLogger } from "../lib/logger.js";
import { createSerialQueue } from "../lib/with-file-lock.js";
import type { SecretStore } from "../lib/protected-secret-store.js";
import { isRecord } from "../shared/is-record.js";
import { agreePairing, commitmentHolds, isRaw32Bytes, newPairingKeyPair, newPairingNonce } from "./own-computer-keys.js";
import type { OwnComputerList } from "./own-computer-list.js";
import type { OwnComputerRecords } from "./own-computer-records.js";
import type { OwnComputerOpenFailure, OwnComputerPairingFailure } from "../shared/own-computers.js";
import { reportDamagedCopy } from "./storage/feature-namespace.js";
import { isUuid } from "./tailnet-pairing-binding.js";

const log = createLogger("own-computers");

const KEYS_NAME = "own-computer-keys-v1";
const DAMAGED_KEYS_NAME = `${KEYS_NAME}-damaged`;
const KEYS_MAX_BYTES = 64 * 1024;
const POLL_MS = 2_000;

type OwnComputerPath = "request" | "confirm" | "status" | "withdraw" | "self" | "open" | "leave";
/** One request to another computer of the person; null when no usable answer came. */
export type SendToOwnComputer = (origin: string, path: OwnComputerPath, body: object, key?: string) => Promise<{ readonly status: number; readonly body: Record<string, unknown> } | null>;

interface OutgoingPairing {
  readonly nodeId: string;
  readonly name: string;
  readonly digits: string | null;
  readonly failure: OwnComputerPairingFailure | null;
}

type OutgoingState = "connected" | "offline" | "ended";

export interface OwnComputerSender {
  /** Ends when the other computer answered, the request expired, or it was cancelled; `pairing` tells how far it is. */
  start(nodeId: string): Promise<void>;
  cancel(): void;
  pairing(): OutgoingPairing | null;
  /** Ask each paired computer whether it still takes this one. */
  check(): Promise<void>;
  state(id: string): OutgoingState;
  /** Where a paired computer answers now, and the key it knows this one by. */
  access(id: string): Promise<{ readonly origin: string; readonly key: string } | null>;
  /** The address that opens a paired computer as a work environment, once and for a minute. */
  open(id: string): Promise<{ readonly ok: true; readonly name: string; readonly url: string } | { readonly ok: false; readonly error: OwnComputerOpenFailure }>;
  cut(id: string): Promise<boolean>;
}

export function createOwnComputerSender({ records, computers, secrets, send, now = Date.now, wait = (ms) => new Promise((done) => { setTimeout(done, ms).unref(); }) }: {
  readonly records: OwnComputerRecords;
  readonly computers: () => Promise<OwnComputerList | null>;
  readonly secrets: SecretStore;
  readonly send: SendToOwnComputer;
  readonly now?: () => number;
  readonly wait?: (ms: number) => Promise<unknown>;
}): OwnComputerSender {
  let pairing: OutgoingPairing | null = null;
  let withdraw: (() => void) | undefined;
  const states = new Map<string, OutgoingState>();

  /** Null: the keys cannot be read now, which says nothing about them. */
  const readKeys = (): { readonly keys: Record<string, string>; readonly damaged?: string } | null => {
    let text: string;
    try {
      text = secrets.read(KEYS_NAME, KEYS_MAX_BYTES) ?? "{}";
    } catch (err) {
      log.warn({ err }, "own computer keys could not be read");
      return null;
    }
    try {
      const parsed: unknown = JSON.parse(text);
      if (isRecord(parsed) && Object.values(parsed).every(isRaw32Bytes)) return { keys: parsed as Record<string, string> };
    } catch { /* Damaged, as below. The parser's message could quote a key. */ }
    log.warn("own computer keys are damaged");
    // Lost keys mean pairing again: each computer then shows as ended and can be removed.
    return { keys: {}, damaged: text };
  };
  const storedCopy = (): string | undefined => {
    try {
      return secrets.read(DAMAGED_KEYS_NAME, KEYS_MAX_BYTES) || undefined;
    } catch {
      // No key can be taken out of a copy that cannot be read, so it does not stay.
      return "unreadable";
    }
  };
  /** The copy of damaged keys once `id` is withdrawn: only what the computers still paired need. Empty when none does, or when
   * the text cannot be taken apart and could still hold the withdrawn key. */
  const copyWithout = (id: string, text: string | undefined): string | undefined => {
    if (text === undefined) return undefined;
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch { /* The parser's message could quote a key. */ }
    if (!isRecord(parsed)) return "";
    const paired = new Set(records.current().outgoing.map((entry) => entry.id).filter((other) => other !== id));
    const needed = Object.entries(parsed).filter(([other]) => paired.has(other));
    return needed.length > 0 ? JSON.stringify(Object.fromEntries(needed)) : "";
  };
  const updateKeys = createSerialQueue();
  const setKey = (id: string, key: string | undefined, validate?: () => void) => updateKeys(async () => {
    const saved = readKeys();
    if (!saved) throw new Error("The saved keys cannot be read now");
    // Encrypted like the keys themselves, never a plain file. A withdrawn key stays in no copy.
    const copy = key === undefined ? copyWithout(id, saved.damaged ?? storedCopy()) : saved.damaged;
    if (copy !== undefined) await secrets.write(DAMAGED_KEYS_NAME, copy);
    if (copy && saved.damaged !== undefined) reportDamagedCopy();
    const { [id]: _previous, ...rest } = saved.keys;
    const next = JSON.stringify(key === undefined ? rest : { ...rest, [id]: key });
    validate?.();
    await secrets.write(KEYS_NAME, next, validate);
  });
  const remove = async (ids: readonly string[]) => {
    for (const id of ids) {
      await setKey(id, undefined);
      states.delete(id);
    }
    await records.change({ outgoing: records.current().outgoing.filter((entry) => !ids.includes(entry.id)) });
  };

  const run = async (nodeId: string, show: (next: Partial<OutgoingPairing>) => boolean, isCurrent: () => boolean): Promise<OwnComputerPairingFailure | null> => {
    const list = await computers();
    const target = list?.others.find((computer) => computer.nodeId === nodeId);
    if (!list || !target) return "offline";
    if (!show({ name: target.name }) || !target.online) return "offline";
    const { origin } = target;
    const own = newPairingKeyPair();
    const asked = await send(origin, "request", { publicKey: own.publicKey, nodeId: list.self.nodeId });
    if (asked === null) return "no-answer";
    if (asked.status === 409 || asked.status === 429) return "busy";
    const { id, publicKey: receivingKey, commitment } = asked.body;
    if (asked.status !== 200 || !isUuid(id) || !isRaw32Bytes(receivingKey)) return "not-ready";
    const takeBack = () => { void send(origin, "withdraw", { id }); };
    if (!isCurrent()) {
      takeBack();
      return null;
    }
    withdraw = takeBack;
    const facts = { askingKey: own.publicKey, receivingKey, askingNodeId: list.self.nodeId, receivingNodeId: nodeId };
    const nonce = newPairingNonce();
    const confirmed = await send(origin, "confirm", { id, nonce });
    const receivingNonce = confirmed?.body.nonce;
    if (confirmed?.status !== 200 || !isRaw32Bytes(receivingNonce) || !commitmentHolds(commitment, facts, receivingNonce)) return "not-ready";
    const { digits, key } = agreePairing(own, receivingKey, facts, { asking: nonce, receiving: receivingNonce });
    if (!show({ digits })) return null;
    for (const until = now() + 5 * 60_000; now() < until;) {
      await wait(POLL_MS);
      if (!isCurrent()) return null;
      const answer = await send(origin, "status", { id });
      if (!isCurrent()) return null;
      if (answer === null) continue;
      if (answer.status !== 200) return "expired";
      if (answer.body.state === "declined") return "declined";
      if (answer.body.state !== "allowed") continue;
      const { pairingId } = answer.body;
      if (!isUuid(pairingId)) return "not-ready";
      withdraw = undefined;
      try {
        await remove(records.current().outgoing.filter((entry) => entry.nodeId === nodeId).map((entry) => entry.id));
        await setKey(pairingId, key, () => {
          if (!isCurrent()) throw new Error("Pairing is no longer current");
        });
        states.set(pairingId, "connected");
        await records.change({ outgoing: [...records.current().outgoing, { id: pairingId, nodeId, name: target.name, pairedAt: now() }] });
      } catch (err) {
        log.error({ err }, "own computer pairing was not saved");
        void send(origin, "leave", {}, key);
        return "not-saved";
      }
      log.info({ computer: target.name }, "paired with own computer");
      return null;
    }
    return "expired";
  };

  const cancel = () => {
    withdraw?.();
    withdraw = undefined;
    pairing = null;
    records.changed();
  };

  const access: OwnComputerSender["access"] = async (id) => {
    const computer = records.current().outgoing.find((entry) => entry.id === id);
    const key = readKeys()?.keys[id];
    const target = computer && key ? (await computers())?.others.find(({ nodeId }) => nodeId === computer.nodeId) : undefined;
    return target?.online && key ? { origin: target.origin, key } : null;
  };

  return {
    async start(nodeId) {
      if (pairing) cancel();
      let shown: OutgoingPairing = { nodeId, name: "", digits: null, failure: null };
      const isCurrent = () => pairing === shown;
      const show = (next: Partial<OutgoingPairing>) => {
        if (!isCurrent()) return false;
        pairing = shown = { ...shown, ...next };
        records.changed();
        return true;
      };
      pairing = shown;
      let failure: OwnComputerPairingFailure | null;
      try {
        failure = await run(nodeId, show, isCurrent);
      } catch (err) {
        log.warn({ err }, "pairing with own computer failed");
        failure = "not-ready";
      }
      if (!isCurrent()) return;
      if (failure) {
        withdraw?.();
        withdraw = undefined;
        show({ digits: null, failure });
      } else {
        pairing = null;
        records.changed();
      }
    },

    cancel,
    pairing: () => pairing,

    async check() {
      const list = await computers();
      const saved = readKeys()?.keys;
      if (!saved) return;
      await Promise.all(records.current().outgoing.map(async ({ id, nodeId }) => {
        const target = list?.others.find((computer) => computer.nodeId === nodeId);
        const key = saved[id];
        const answer = target?.online && key ? await send(target.origin, "self", {}, key) : null;
        const state = !key || answer?.status === 401 ? "ended" : answer?.status === 200 ? "connected" : "offline";
        if (states.get(id) === state || !records.current().outgoing.some((entry) => entry.id === id)) return;
        states.set(id, state);
        records.changed();
      }));
    },

    state: (id) => states.get(id) ?? "offline",

    access,

    async open(id) {
      const computer = records.current().outgoing.find((entry) => entry.id === id);
      const saved = readKeys();
      if (computer && !saved) return { ok: false, error: "keys-unreadable" };
      if (!computer || saved?.keys[id] === undefined) return { ok: false, error: "not-paired" };
      const target = await access(id);
      if (!target) return { ok: false, error: "offline" };
      const answer = await send(target.origin, "open", {}, target.key);
      if (answer === null) return { ok: false, error: "no-answer" };
      if (answer.status === 401) return { ok: false, error: "not-paired" };
      if (answer.status === 403 && answer.body.error === "needs-consent") return { ok: false, error: "needs-consent" };
      const { ticket } = answer.body;
      if (answer.status !== 200 || !isRaw32Bytes(ticket)) return { ok: false, error: "not-available" };
      return { ok: true, name: computer.name, url: `${target.origin}/environment/enter?ticket=${ticket}` };
    },

    async cut(id) {
      const computer = records.current().outgoing.find((entry) => entry.id === id);
      const saved = readKeys();
      if (!computer || !saved) return false;
      const key = saved.keys[id];
      await remove([id]);
      log.info({ computer: computer.name }, "own computer cut off from here");
      // The other computer forgets the key too if it can be reached; if not, nobody holds it any more.
      if (key) void computers().then((list) => {
        const target = list?.others.find(({ nodeId }) => nodeId === computer.nodeId);
        return target?.online ? send(target.origin, "leave", {}, key) : null;
      });
      return true;
    },
  };
}
