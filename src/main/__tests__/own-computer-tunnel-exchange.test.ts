import { assert, describe, expect, it, vi } from "vitest";
import { deferred } from "../../__tests__/support/deferred.js";
import { noiseKeyPair } from "../../lib/noise.js";
import type { SecretStore } from "../../lib/protected-secret-store.js";
import { OWN_COMPUTER_UNUSED_LIMIT_MS } from "../own-computer-receiver.js";
import { connectionLine, newOneTimeKey, pairingPsk, readConnectionLine, tunnelOrigin } from "../own-computer-tunnel-key.js";
import { answerTunnelSession, startTunnelSession, TUNNEL_CONTENT_MAX_BYTES } from "../own-computer-tunnel-messages.js";
import { createTunnelReceiver, ONE_TIME_KEY_LIFETIME_MS, TUNNEL_SESSION_LIFETIME_MS } from "../own-computer-tunnel-receiver.js";
import { createTunnelSender, type PostToTunnel } from "../own-computer-tunnel-sender.js";
import { createTunnelPeerStore } from "../own-computer-tunnel-store.js";
import { WORK_NOT_PERMITTED, type PairedPeer, type PeerAnswer, type PeerRequest } from "../own-computer-way.js";

const ORIGIN = "https://office.example.test";
const FOLDERS = [{ id: "f1", name: "shop-api", path: "/work/shop-api" }, { id: "f2", name: "reports", path: "/work/reports" }];
interface Sent { readonly action: Parameters<PostToTunnel>[1]; body: Buffer; answer: Buffer | null }

function secretStore(): SecretStore & { isFull: boolean } {
  const saved = new Map<string, string>();
  const store = {
    isFull: false,
    read: (name: string) => saved.get(name) ?? null,
    async write(name: string, value: string, validate?: () => void, committed?: () => void) {
      validate?.();
      if (store.isFull) throw new Error("disk full");
      saved.set(name, value);
      committed?.();
    },
  };
  return store;
}

/** An office computer, laptops, and a tunnel between them that records and may change what passes. */
async function computers() {
  const clock = { at: 1_000_000_000_000 };
  const now = () => clock.at;
  const officeSecrets = secretStore();
  const officeStore = createTunnelPeerStore(async () => officeSecrets);
  await officeStore.load();
  const answer = vi.fn(async (_peer: PairedPeer, request: PeerRequest): Promise<PeerAnswer> => ({ status: 200, body: { echo: request.body } }));
  const office = createTunnelReceiver({ store: officeStore, origin: () => null, folders: () => FOLDERS, computerName: "office", answer, changed: () => undefined, now });
  const passed: Sent[] = [];
  const tunnel: { before?: (sent: Sent) => void; after?: (sent: Sent) => Awaited<ReturnType<PostToTunnel>> | undefined } = {};
  const deliver = async (action: Sent["action"], body: Buffer) =>
    action === "pair" ? office.pair(body) : action === "session" ? office.startSession(body) : office.request(body);
  const post: PostToTunnel = async (_origin, action, body) => {
    const sent: Sent = { action, body, answer: null };
    tunnel.before?.(sent);
    sent.answer = await deliver(action, sent.body);
    passed.push(sent);
    const instead = tunnel.after?.(sent);
    if (instead !== undefined) return instead;
    return sent.answer === null ? { status: 401, body: Buffer.alloc(0) } : { status: 200, body: sent.answer };
  };
  const computer = (name = "laptop") => {
    const secrets = secretStore();
    const store = createTunnelPeerStore(async () => secrets);
    return { secrets, store, sender: createTunnelSender({ store, post, computerName: name, changed: () => undefined, now }) };
  };
  const line = (folderIds = ["f2"]) => {
    const key = office.newKey(folderIds);
    assert(key);
    return connectionLine(ORIGIN, key);
  };
  return { clock, now, office, officeStore, officeSecrets, answer, passed, tunnel, deliver, computer, line, post };
}

async function paired() {
  const net = await computers();
  const laptop = net.computer();
  await expect(laptop.sender.pair(net.line())).resolves.toBe("paired");
  const [there] = laptop.store.current().outgoing;
  const [here] = net.office.peers();
  assert(there && here);
  const ask = (body: unknown = "hello") => laptop.sender.send(there.id, { method: "POST", path: "/a2a/f2", body });
  /** A session of the laptop outside its sender. */
  const session = async () => {
    const started = startTunnelSession(laptop.store.identity(), net.officeStore.identity().publicKey.toString("base64url"));
    const reply = await net.office.startSession(started.message);
    assert(reply);
    return started.finish(reply);
  };
  return { ...net, laptop, there, here, ask, session };
}

const tampered = (bytes: Buffer) => Buffer.from(bytes.map((byte, index) => index === bytes.length - 1 ? byte ^ 1 : byte));

describe("the one-time key", () => {
  it("has 52 characters of five random bits, and is read from a copied line in any spelling", () => {
    const key = newOneTimeKey();
    expect(key.replaceAll("-", "")).toMatch(/^[0-9A-HJKMNP-TV-Z]{52}$/);
    expect(newOneTimeKey()).not.toBe(key);
    expect(pairingPsk(key)).toHaveLength(32);
    expect(readConnectionLine(` ${connectionLine(ORIGIN, key).toLowerCase()}\n`)).toEqual({ origin: ORIGIN, psk: pairingPsk(key) });
  });

  it.each(["", "office.example.test", "7QK4-M2ZD office.example.test", `${newOneTimeKey()}`, `office.example.test#${newOneTimeKey()}`, `${newOneTimeKey()}@office.example.test`, `${newOneTimeKey()} office.example.test more`])("is not read from %j", (text) => {
    expect(readConnectionLine(text)).toBeNull();
  });

  it("is copied in a line that is no web address", () => {
    const line = connectionLine(ORIGIN, newOneTimeKey());
    expect(() => new URL(line)).toThrow();
    expect(() => new URL(`https://${line}`)).toThrow();
  });

  it.each(["http://office.example.test", "127.0.0.1", "localhost", "[::1]", "office.example.test:8443", "user@office.example.test", "office.example.test/path"])("goes to no address like %j", (address) => {
    expect(tunnelOrigin(address)).toBeNull();
  });
});

describe("pairing through a tunnel", () => {
  it("pairs both computers with the right key, under one id, with the chosen folders", async () => {
    const { laptop, there, here, officeStore } = await paired();
    expect(there).toMatchObject({ id: here.id, name: "office", origin: ORIGIN, publicKey: officeStore.identity().publicKey.toString("base64url") });
    expect(here).toMatchObject({ name: "laptop", folders: ["/work/reports"], noticed: false, publicKey: laptop.store.identity().publicKey.toString("base64url") });
    expect(laptop.sender.state(there.id)).toBe("connected");
  });

  it("refuses a wrong key as often as it comes, and still takes the right one", async () => {
    const net = await computers();
    const line = net.line();
    for (let attempt = 0; attempt < 20; attempt++) {
      await expect(net.computer().sender.pair(connectionLine(ORIGIN, newOneTimeKey()))).resolves.toBe("refused");
    }
    expect(net.office.peers()).toEqual([]);
    await expect(net.computer().sender.pair(line)).resolves.toBe("paired");
  });

  it("takes a key once, and not again when its first message is repeated", async () => {
    const net = await computers();
    const line = net.line();
    await expect(net.computer().sender.pair(line)).resolves.toBe("paired");
    await expect(net.computer("other").sender.pair(line)).resolves.toBe("refused");
    const [first] = net.passed;
    assert(first?.action === "pair");
    expect(await net.office.pair(first.body)).toBeNull();
    net.line();
    expect(await net.office.pair(first.body)).toBeNull();
    expect(net.office.peers()).toHaveLength(1);
  });

  it("refuses a key after ten minutes, when withdrawn, after a newer one, and when the way closed", async () => {
    const net = await computers();
    const expectRefused = (line: string) => expect(net.computer().sender.pair(line)).resolves.toBe("refused");
    const expired = net.line();
    net.clock.at += ONE_TIME_KEY_LIFETIME_MS;
    expect(net.office.key()).toBeNull();
    await expectRefused(expired);
    const withdrawn = net.line();
    net.office.dropKey();
    await expectRefused(withdrawn);
    const older = net.line();
    net.line();
    await expectRefused(older);
    const closed = net.line();
    net.office.close();
    await expectRefused(closed);
    expect(net.office.peers()).toEqual([]);
  });

  it("believes no answer that was changed or came from somebody without the key", async () => {
    const net = await computers();
    const laptop = net.computer();
    net.tunnel.after = ({ answer }) => answer ? { status: 200, body: tampered(answer) } : undefined;
    await expect(laptop.sender.pair(net.line())).resolves.toBe("refused");
    net.tunnel.after = ({ body }) => ({ status: 200, body });
    await expect(laptop.sender.pair(net.line())).resolves.toBe("refused");
    expect(laptop.store.current().outgoing).toEqual([]);
  });

  it("needs a folder that can be released, and uses the key up when the pairing cannot be saved", async () => {
    const net = await computers();
    for (const ids of [[], ["unknown"], ["f1", "unknown"]]) expect(net.office.newKey(ids)).toBeNull();
    const line = net.line();
    net.officeSecrets.isFull = true;
    await expect(net.computer().sender.pair(line)).resolves.toBe("refused");
    net.officeSecrets.isFull = false;
    await expect(net.computer().sender.pair(line)).resolves.toBe("refused");
    expect(net.office.peers()).toEqual([]);
  });

  it("replaces the earlier pairing of the same computer", async () => {
    const { laptop, line, office, here, ask, passed } = await paired();
    await expect(laptop.sender.pair(line(["f1"]))).resolves.toBe("paired");
    expect(office.peers()).toMatchObject([{ folders: ["/work/shop-api"] }]);
    // The same computer keeps its id, and requests go on at once.
    expect(office.peers()[0]?.id).toBe(here.id);
    expect(laptop.store.current().outgoing).toHaveLength(1);
    const before = passed.length;
    await expect(ask()).resolves.toMatchObject({ status: 200 });
    expect(passed).toHaveLength(before + 1);
  });

  it("shows a name without characters that change how it reads", async () => {
    const net = await computers();
    await net.computer("\u202Eoffice\u0000 PC").sender.pair(net.line());
    expect(net.office.peers()[0]?.name).toBe("office PC");
  });
});

describe("requests between paired computers", () => {
  it("carries method, path, body and status, and shows the tunnel none of it", async () => {
    const { ask, answer, passed } = await paired();
    answer.mockResolvedValueOnce({ status: 202, body: { text: "private-answer" } });
    await expect(ask({ text: "private-question" })).resolves.toEqual({ status: 202, body: { text: "private-answer" } });
    expect(answer.mock.lastCall?.[0]).toMatchObject({ name: "laptop", folders: [FOLDERS[1]] });
    expect(answer.mock.lastCall?.[1]).toEqual({ method: "POST", path: "/a2a/f2", body: { text: "private-question" } });
    const seen = Buffer.concat(passed.flatMap(({ body, answer: reply }) => reply ? [body, reply] : [body])).toString("latin1");
    for (const text of ["private-", "/a2a/", "reports", "laptop", "office"]) expect(seen).not.toContain(text);
  });

  it("acts on a request once, however often the tunnel repeats it", async () => {
    const { ask, answer, passed, deliver } = await paired();
    await ask();
    const sent = passed.at(-1);
    assert(sent?.action === "message");
    await expect(deliver("message", sent.body)).resolves.toBeNull();
    expect(answer).toHaveBeenCalledOnce();
  });

  it("takes requests in another order, but none from far behind", async () => {
    const { session, deliver, answer } = await paired();
    const sender = await session();
    const sealed = Array.from({ length: 1_026 }, (_, body) => sender.seal({ method: "POST", path: "/a2a/f2", body }));
    const deliverAt = async (index: number) => {
      const request = sealed[index];
      assert(request);
      const got = await deliver("message", request.message);
      return got && request.open(got).body;
    };
    await expect(deliverAt(2)).resolves.toEqual({ echo: 2 });
    await expect(deliverAt(1)).resolves.toEqual({ echo: 1 });
    await expect(deliverAt(1)).resolves.toBeNull();
    await expect(deliverAt(1_025)).resolves.toEqual({ echo: 1_025 });
    await expect(deliverAt(0)).resolves.toBeNull();
    await expect(deliverAt(2)).resolves.toBeNull();
    await expect(deliverAt(3)).resolves.toEqual({ echo: 3 });
    expect(answer).toHaveBeenCalledTimes(4);
  });

  it("does not let a forged message with a high counter shut out the real ones", async () => {
    const { session, deliver } = await paired();
    const request = (await session()).seal({ method: "GET", path: "/a2a/f2" });
    assert(request);
    const forged = Buffer.from(request.message);
    forged.writeBigUInt64BE(1_000_000n, 16);
    await expect(deliver("message", forged)).resolves.toBeNull();
    await expect(deliver("message", request.message)).resolves.not.toBeNull();
  });

  it("refuses changed requests, and one direction's message in the other direction", async () => {
    const { ask, answer, tunnel, session, deliver } = await paired();
    tunnel.before = (sent) => { if (sent.action === "message") sent.body = tampered(sent.body); };
    await expect(ask()).resolves.toBeNull();
    expect(answer).not.toHaveBeenCalled();
    delete tunnel.before;
    tunnel.after = ({ action, body }) => action === "message" ? { status: 200, body: body.subarray(24) } : undefined;
    await expect(ask()).resolves.toBeNull();

    const sender = await session();
    const [first, second] = [sender.seal({ method: "GET", path: "/a2a/f2" }), sender.seal({ method: "GET", path: "/a2a/f2" })];
    assert(first && second);
    const reply = await deliver("message", first.message);
    assert(reply);
    // Under its own counter and under a fresh one.
    for (const { message } of [first, second]) {
      await expect(deliver("message", Buffer.concat([message.subarray(0, 24), reply]))).resolves.toBeNull();
    }
  });

  it("does not take the answer to one request for the answer to another", async () => {
    const { ask, tunnel, passed } = await paired();
    await ask("first");
    const first = passed.at(-1)?.answer;
    assert(first);
    tunnel.after = () => ({ status: 200, body: first });
    await expect(ask("second")).resolves.toBeNull();
  });

  it("sends once more after a refusal, and never after a lost answer", async () => {
    const { ask, answer, tunnel, office, passed } = await paired();
    office.close();
    await expect(ask()).resolves.toMatchObject({ status: 200 });
    expect(answer).toHaveBeenCalledOnce();
    const before = passed.length;
    tunnel.after = () => null;
    await expect(ask()).resolves.toBeNull();
    expect(passed).toHaveLength(before + 1);
  });

  it("passes on no refusal that has no proof, as when the tunnel answers a refusal in place of the other computer", async () => {
    const { ask, answer, tunnel, laptop, there } = await paired();
    const refusal = { status: 401, body: Buffer.alloc(0) };
    tunnel.after = ({ action }) => action === "message" ? refusal : undefined;
    await expect(ask({ messageId: "m1" })).resolves.toBeNull();
    // The same job twice: the receiving side has to know its messageId.
    expect(answer.mock.calls.map(([, { body }]) => body)).toEqual([{ messageId: "m1" }, { messageId: "m1" }]);
    expect(laptop.sender.state(there.id)).toBe("refused");

    const runs = answer.mock.calls.length;
    const isSentAgain = () => answer.mock.calls.length > runs;
    tunnel.after = ({ action }) => action === "message" || isSentAgain() ? refusal : undefined;
    await expect(ask()).resolves.toBeNull();
    expect(answer).toHaveBeenCalledTimes(runs + 1);
    // The start of a session refused, before anything was sent.
    await expect(ask()).resolves.toBeNull();
    expect(answer).toHaveBeenCalledTimes(runs + 1);
  });

  it("answers 413 for a request, and for an answer, that does not fit", async () => {
    const { ask, answer } = await paired();
    const large = "x".repeat(TUNNEL_CONTENT_MAX_BYTES);
    await expect(ask(large)).resolves.toEqual({ status: 413, body: { error: "request-too-large" } });
    expect(answer).not.toHaveBeenCalled();
    answer.mockResolvedValueOnce({ status: 200, body: large });
    await expect(ask()).resolves.toEqual({ status: 413, body: { error: "answer-too-large" } });
    await expect(ask("x".repeat(TUNNEL_CONTENT_MAX_BYTES - 100))).resolves.toMatchObject({ status: 200 });
  });

  it("starts a new session after an hour, and the receiving side ends the old one too", async () => {
    const { ask, clock, passed, session, deliver } = await paired();
    const starts = () => passed.filter(({ action }) => action === "session").length;
    await ask();
    expect(starts()).toBe(1);
    const old = (await session()).seal({ method: "GET", path: "/a2a/f2" });
    assert(old);
    clock.at += TUNNEL_SESSION_LIFETIME_MS;
    await expect(deliver("message", old.message)).resolves.toBeNull();
    await expect(ask()).resolves.toMatchObject({ status: 200 });
    expect(starts()).toBe(2);
  });

  it("keeps the session in use when old session starts are repeated or another computer starts its own", async () => {
    const { ask, passed, deliver, computer, line } = await paired();
    const start = passed.find(({ action }) => action === "session");
    assert(start);
    for (let count = 0; count < 100; count++) await expect(deliver("session", start.body)).resolves.not.toBeNull();
    await expect(computer("other").sender.pair(line())).resolves.toBe("paired");
    const before = passed.length;
    await expect(ask()).resolves.toMatchObject({ status: 200 });
    expect(passed).toHaveLength(before + 1);
  });

  it("starts no session for a computer that is not paired", async () => {
    const { office, officeStore } = await paired();
    const stranger = startTunnelSession(noiseKeyPair(), officeStore.identity().publicKey.toString("base64url"));
    expect(await office.startSession(stranger.message)).toBeNull();
  });

  it("answers eight requests of one computer at a time", async () => {
    const { ask, answer } = await paired();
    const release: Array<() => void> = [];
    answer.mockImplementation(() => new Promise((resolve) => { release.push(() => resolve({ status: 200, body: null })); }));
    const asked = Array.from({ length: 9 }, () => ask());
    await vi.waitFor(() => expect(answer).toHaveBeenCalledTimes(8));
    for (const finish of release) finish();
    expect((await Promise.all(asked)).filter((got) => got?.status === 429)).toHaveLength(1);
    answer.mockResolvedValue({ status: 200, body: null });
    await expect(ask()).resolves.toMatchObject({ status: 200 });
  });

  it("keeps recorded messages closed to somebody who later gets both long-term keys", async () => {
    const { passed, ask, laptop, officeStore } = await paired();
    await ask();
    const start = passed.find(({ action }) => action === "session");
    const message = passed.at(-1);
    assert(start && message);
    // They can read who started the session. Its message keys came from ephemeral keys that are gone.
    const again = answerTunnelSession(officeStore.identity(), start.body);
    expect(again.peerKey).toBe(laptop.store.identity().publicKey.toString("base64url"));
    expect(() => again.accept().session.open(message.body)).toThrow();
  });
});

function pauseWrite(store: SecretStore) {
  const started = deferred<void>();
  const resume = deferred<void>();
  const write = store.write.bind(store);
  vi.spyOn(store, "write").mockImplementationOnce(async (...args) => {
    started.resolve();
    await resume.promise;
    return write(...args);
  });
  return { started: started.promise, resume: () => resume.resolve() };
}

describe("the end of a pairing", () => {
  it("denies access immediately and cannot resurrect a cut peer on a delayed write", async () => {
    const { office, officeSecrets, here } = await paired();
    const paused = pauseWrite(officeSecrets);
    const notice = office.noticed(here.id);
    await paused.started;
    const removed = office.cut(here.id, "here");
    expect(office.peer(here.id)).toBeNull();
    paused.resume();
    await expect(notice).rejects.toThrow("own-computer-tunnel-changed");
    await expect(removed).resolves.toBe(true);
    const reloaded = createTunnelPeerStore(async () => officeSecrets);
    await reloaded.load();
    expect(reloaded.current().incoming).toEqual([]);
  });

  it("does not return a pairing or save its grant after the way closed during a retry", async () => {
    const { office, officeSecrets, computer, line } = await computers();
    const paused = pauseWrite(officeSecrets);
    const pairing = computer().sender.pair(line());
    await paused.started;
    expect(office.peers()).toEqual([]);
    office.close();
    paused.resume();
    await expect(pairing).resolves.toBe("refused");
    expect(officeSecrets.read("own-computer-tunnel-v1", 4096)).toBeNull();
  });

  it("cuts off at once: no session, no request, and a running one hears only that work is not permitted", async () => {
    const { ask, answer, office, here, laptop, there } = await paired();
    const seen: boolean[] = [];
    answer.mockImplementationOnce(async (peer) => {
      seen.push(peer.isCurrent());
      const saving = office.cut(here.id, "here");
      seen.push(peer.isCurrent());
      await saving;
      return { status: 200, body: "too late" };
    });
    await expect(ask()).resolves.toEqual(WORK_NOT_PERMITTED);
    expect(seen).toEqual([true, false]);
    await expect(ask()).resolves.toBeNull();
    expect(answer).toHaveBeenCalledOnce();
    expect(laptop.sender.state(there.id)).toBe("refused");
  });

  it("ends a running request whose folder a new pairing withdraws, and no other", async () => {
    const { ask, answer, laptop, line } = await paired();
    const pairAgainWith = (folderIds: string[]) => async (peer: PairedPeer): Promise<PeerAnswer> => {
      await laptop.sender.pair(line(folderIds));
      return { status: 200, body: peer.isCurrent() };
    };
    answer.mockImplementationOnce(pairAgainWith(["f1", "f2"]));
    await expect(ask()).resolves.toEqual({ status: 200, body: true });
    answer.mockImplementationOnce(pairAgainWith(["f1"]));
    await expect(ask()).resolves.toEqual(WORK_NOT_PERMITTED);
  });

  it("is told to the other computer when the sending side ends it", async () => {
    const { laptop, there, office, officeSecrets } = await paired();
    expect(await laptop.sender.cut(there.id)).toBe(true);
    await vi.waitFor(() => expect(office.peers()).toEqual([]));
    const stored = createTunnelPeerStore(async () => officeSecrets);
    await stored.load();
    expect(stored.current().incoming).toEqual([]);
    await expect(laptop.sender.send(there.id, { method: "GET", path: "/a2a/f2" })).resolves.toMatchObject({ status: 401 });
  });

  it("comes after thirty days without use, which every use puts off", async () => {
    const { ask, clock, office } = await paired();
    clock.at += OWN_COMPUTER_UNUSED_LIMIT_MS - 1;
    await expect(ask()).resolves.toMatchObject({ status: 200 });
    clock.at += OWN_COMPUTER_UNUSED_LIMIT_MS - 1;
    expect(office.peers()).toHaveLength(1);
    clock.at += 1;
    expect(office.peers()).toEqual([]);
    await expect(ask()).resolves.toBeNull();
  });

  it("does not come from a restart: key pair and pairings are read back", async () => {
    const { laptop, there, post, now } = await paired();
    const store = createTunnelPeerStore(async () => laptop.secrets);
    await store.load();
    const again = createTunnelSender({ store, post, computerName: "laptop", changed: () => undefined, now });
    await expect(again.send(there.id, { method: "POST", path: "/peers/self" })).resolves.toEqual({ status: 200, body: { folders: [{ id: "f2", name: "reports" }] } });
  });

  it("does not hide a damaged entry behind a new key", async () => {
    const secrets = secretStore();
    await secrets.write("own-computer-tunnel-v1", JSON.stringify({ privateKey: "short", incoming: [], outgoing: [] }));
    await expect(createTunnelPeerStore(async () => secrets).load()).rejects.toThrow("own-computer-tunnel-invalid");
  });
});
