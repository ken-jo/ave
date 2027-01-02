import { describe, expect, it, vi } from "vitest";
import { CoreSession } from "../core-session.js";
import { coreNotification, type CoreRequestId } from "../framing.js";
import { serveInitialize } from "../handshake.js";
import { LoopbackTransport } from "../loopback-transport.js";
import type { CoreWindowsConfigurationParams } from "../messages.js";
import { CoreFrameChannel } from "../transport.js";
import { CORE_PROTOCOL_VERSION } from "../version.js";

const launch = {
  deadlineMs: 5000, epoch: 1, nonce: "a".repeat(64), latchedBootVerdict: null,
  capabilities: { browser: false, dialogs: false, terminal: "main" },
  host: {
    userDataPath: "", resourcePath: "", systemLocale: "ko", isPackaged: false, execPath: "",
    appVersion: "dev", secretBackend: "none", singleInstanceLock: false, launch: "headless",
    corpCa: { enabled: false, commonName: "", debugLog: false },
  },
} as const;

function pair(options: { sessionControl?: boolean | string; sessionPolicy?: boolean | string; localApi?: boolean; remoteTurn?: boolean; turn?: boolean; profile?: boolean;
  windowsConfiguration?: boolean; windowsQuery?: boolean; badReceipt?: boolean; wrongId?: boolean; badReady?: boolean } = {}) {
  const [a, b] = LoopbackTransport.pair();
  const session = new CoreSession(a);
  const peer = new CoreFrameChannel(b, "core");
  const requests: CoreRequestId[] = [];
  const queries: unknown[] = [];
  const capabilities: Record<string, boolean | string> = { lifecycle: true };
  if (options.sessionControl !== undefined) capabilities.sessionControl = options.sessionControl;
  if (options.sessionPolicy !== undefined) capabilities.sessionPolicy = options.sessionPolicy;
  if (options.localApi) capabilities.windowsLocalApi = true;
  if (options.remoteTurn) capabilities.windowsRemoteTurn = true;
  if (options.turn) capabilities.windowsTurn = true;
  if (options.profile) capabilities.windowsProfile = true;
  if (options.windowsQuery) capabilities.windowsQuery = true;
  if (options.windowsConfiguration) capabilities.windowsConfiguration = true;
  peer.onFrame(message => {
    if (message.kind === "notification" && message.frame.method === "initialized") {
      peer.send(coreNotification("core", "core/ready", {
        services: "ready", bootStatus: { lifecycleOnly: Boolean(options.windowsQuery || options.windowsConfiguration || options.sessionControl) === Boolean(options.badReady) },
      }));
    }
    if (message.kind !== "request") return;
    const frame = message.frame;
    switch (frame.method) {
      case "initialize":
        serveInitialize(peer, frame, () => ({
          protocolVersion: CORE_PROTOCOL_VERSION, coreVersion: "test",
          capabilities, instanceLock: "refused:not-requested",
        }));
        break;
      case "core/windowsSessionIndex":
      case "core/windowsSessionSearch":
      case "core/sessionPolicy":
      case "core/sessionLocalApi":
      case "core/sessionRemoteTurn":
      case "core/sessionTurn":
      case "core/windowsLocalApi":
      case "core/windowsRemoteTurn":
      case "core/windowsTurn":
      case "core/windowsProfile":
      case "core/windowsPolicy":
      case "core/windowsConfiguration":
      case "core/windowsQuery":
        queries.push(frame.params);
        requests.push(frame.id);
        break;
      case "core/ping":
        requests.push(frame.id);
        if (options.wrongId) peer.send({ jsonrpc: "2.0", id: "other", result: null });
        break;
      case "core/shutdown":
        peer.send({ jsonrpc: "2.0", id: frame.id, result: { receipt: { stopped: !options.badReceipt } } });
        break;
    }
  });
  return { session, peer, requests, queries, transport: a };
}

describe("session control negotiation", () => {
  const requested = { ...launch, sessionControl: true } as const;
  const malformed = { code: "frame-malformed" };
  const digest = "ab".repeat(32);

  it("accepts only explicit opt-in and requires matching capabilities before initialized", async () => {
    const invalid = pair();
    const send = vi.spyOn(invalid.transport, "send");
    for (const value of [false, null, "true"]) {
      await expect(invalid.session.start({ ...launch, sessionControl: value as true })).rejects.toMatchObject(malformed);
    }
    expect(send).not.toHaveBeenCalled();
    invalid.session.close();
    for (const offered of [undefined, false, "true", true]) {
      const { session, transport } = pair({ sessionControl: offered });
      const sent = vi.spyOn(transport, "send");
      await expect(session.start(offered === true ? launch : requested)).rejects.toMatchObject(malformed);
      expect(sent).toHaveBeenCalledTimes(1);
    }
    await expect(pair({ sessionControl: true, badReady: true }).session.start(requested)).rejects.toMatchObject(malformed);
  });

  it("admits policy only on an opted-in connection with an explicit policy capability", async () => {
    await expect(pair({ sessionPolicy: true }).session.start(launch)).rejects.toMatchObject(malformed);
    for (const sessionPolicy of ["true", false]) {
      const { session } = pair({ sessionControl: true, sessionPolicy });
      await expect(session.start(requested)).rejects.toMatchObject(malformed);
    }
    // An older peer can own turns but cannot decide policy, even with a Windows profile.
    const earlier = pair({ sessionControl: true, windowsConfiguration: true, profile: true });
    await earlier.session.start({ ...requested, windowsConfigurationRoot: "4300" });
    await expect(earlier.session.sessionPolicy("{}", 500)).rejects.toMatchObject({ code: "channel-closed" });
    expect(earlier.requests).toEqual([]);
    await earlier.session.shutdown(500);
  });

  it("checks session policy evidence before writing and validates the reply shape", async () => {
    const { session, queries, requests, peer } = pair({ sessionControl: true, sessionPolicy: true });
    await session.start(requested);
    await expect(session.windowsPolicy("{}", 500)).rejects.toMatchObject({ code: "channel-closed" });
    for (const evidence of ["", "{", "[]", '{"projections":1}', "{}".padEnd(2049), "한".repeat(683)]) {
      await expect(session.sessionPolicy(evidence, 500)).rejects.toMatchObject(malformed);
    }
    expect(requests).toEqual([]);
    const evidence = "{}".padEnd(2048);
    const decision = session.sessionPolicy(evidence, 500);
    await Promise.resolve();
    expect(queries).toEqual([{ evidence, deadlineMs: 500 }]);
    peer.send({ jsonrpc: "2.0", id: requests[0], result: { decision: "invalid-evidence" } });
    await expect(decision).resolves.toBe("invalid-evidence");
    const invalid = session.sessionPolicy('{"projections":true}', 500);
    await Promise.resolve();
    peer.send({ jsonrpc: "2.0", id: requests[1], result: { decision: "allow" } });
    await expect(invalid).rejects.toMatchObject(malformed);
    session.close();
  });

  it("keeps control and Windows capabilities independent and validates requests before sending", async () => {
    const legacy = pair({ windowsConfiguration: true, profile: true, turn: true, remoteTurn: true, localApi: true });
    await legacy.session.start({ ...launch, windowsConfigurationRoot: "4300" });
    const closed = { code: "channel-closed" };
    await expect(legacy.session.sessionTurn("s", 0, 500)).rejects.toMatchObject(closed);
    await expect(legacy.session.sessionLocalApi("open", digest, 500)).rejects.toMatchObject(closed);
    await expect(legacy.session.sessionRemoteTurn("register", digest, 0, 500)).rejects.toMatchObject(closed);
    expect(legacy.requests).toEqual([]);
    await legacy.session.shutdown(500);

    const { session, requests, peer, queries } = pair({ sessionControl: true });
    await session.start(requested);
    await expect(session.windowsTurn("s", 0, 500)).rejects.toMatchObject(closed);
    await expect(session.windowsLocalApi("open", digest, 500)).rejects.toMatchObject(closed);
    await expect(session.windowsRemoteTurn("register", digest, 0, 500)).rejects.toMatchObject(closed);
    await expect(session.sessionTurn("", 0, 500)).rejects.toMatchObject(malformed);
    await expect(session.sessionLocalApi("open", digest.toUpperCase(), 500)).rejects.toMatchObject(malformed);
    await expect(session.sessionRemoteTurn("cancel", digest, 0, 500)).rejects.toMatchObject(malformed);
    expect(requests).toEqual([]);
    const turn = session.sessionTurn("s", 0, 500);
    const api = session.sessionLocalApi("check", digest, 500);
    const remote = session.sessionRemoteTurn("cancel", digest, 7, 500);
    await Promise.resolve();
    expect(queries).toEqual([
      { sessionId: "s", ticket: 0, deadlineMs: 500 },
      { operation: "check", digest, deadlineMs: 500 },
      { operation: "cancel", binding: digest, ticket: 7, deadlineMs: 500 },
    ]);
    peer.send({ jsonrpc: "2.0", id: requests[0], result: { ticket: null } });
    peer.send({ jsonrpc: "2.0", id: requests[1], result: { accepted: false } });
    peer.send({ jsonrpc: "2.0", id: requests[2], result: { ticket: null } });
    await expect(turn).rejects.toMatchObject({ code: "core-internal" });
    await expect(api).resolves.toBe(false);
    await expect(remote).resolves.toBeNull();
    const settle = session.sessionTurn("s", 7, 500);
    await Promise.resolve();
    peer.send({ jsonrpc: "2.0", id: requests[3], result: { ticket: 8 } });
    await expect(settle).rejects.toMatchObject(malformed);
    await expect(session.sessionTurn("s", 0, 500)).rejects.toMatchObject(closed);
    expect(requests).toHaveLength(4);
    session.close();
  });
});

describe("Windows configuration ownership", () => {
  const configured = { ...launch, windowsConfigurationRoot: "43003a005c006100" };
  const transaction = "c7".repeat(16);
  const request = (operation: CoreWindowsConfigurationParams["operation"]): CoreWindowsConfigurationParams => {
    const common = { deadlineMs: 1000, transaction };
    return operation === "grant" || operation === "cancel" || operation === "sealTranscript"
      ? { ...common, operation }
      : { ...common, operation, message: "payload" };
  };

  it("binds the capability to the opted-in root of this epoch", async () => {
    const unsolicited = pair({ windowsConfiguration: true });
    await expect(unsolicited.session.start(launch)).rejects.toMatchObject({ code: "frame-malformed" });
    const missing = pair();
    await expect(missing.session.start(configured)).rejects.toMatchObject({ code: "frame-malformed" });
    const { session, transport } = pair({ windowsConfiguration: true });
    const send = vi.spyOn(transport, "send");
    for (const root of ["", "c1", "FF00", "xxxx", "00ab".repeat(32768)]) {
      await expect(session.start({ ...launch, windowsConfigurationRoot: root })).rejects.toMatchObject({ code: "frame-malformed" });
    }
    expect(send).not.toHaveBeenCalled();
    session.close();
  });

  it("only sends bounded index updates to a profile owner and limits its receipts", async () => {
    const unbound = pair({ windowsConfiguration: true });
    await unbound.session.start(configured);
    await expect(unbound.session.windowsSessionIndex("{}", 500)).rejects.toMatchObject({ code: "channel-closed" });
    expect(unbound.requests).toEqual([]);
    await unbound.session.shutdown(500);

    const { session, peer, requests } = pair({ windowsConfiguration: true, profile: true });
    await session.start(configured);
    await expect(session.windowsSessionIndex("한".repeat(1048577), 500)).rejects.toMatchObject({ code: "frame-malformed" });
    expect(requests).toEqual([]);
    const start = session.windowsSessionIndex("x".repeat(65537), 1000);
    await Promise.resolve();
    peer.send({ jsonrpc: "2.0", id: requests[0], result: { response: "staged" } });
    await expect(start).resolves.toBe("staged");
    const end = session.windowsSessionIndex("{}", 1000);
    await Promise.resolve();
    peer.send({ jsonrpc: "2.0", id: requests[1], result: { response: "한".repeat(22) } });
    await expect(end).rejects.toMatchObject({ code: "frame-malformed" });
    session.close();
  });

  it("bounds session search in UTF-8 and rejects an ambiguous owner reply", async () => {
    const { session, peer, requests } = pair({ windowsConfiguration: true, profile: true });
    await session.start(configured);
    await expect(session.windowsSessionSearch("한".repeat(21846), 500)).rejects.toMatchObject({ code: "frame-malformed" });
    expect(requests).toEqual([]);
    const first = session.windowsSessionSearch("x".repeat(65536), 1000);
    await Promise.resolve();
    peer.send({ jsonrpc: "2.0", id: requests[0], result: { response: "[]" } });
    await expect(first).resolves.toBe("[]");
    const next = session.windowsSessionSearch("{}", 1000);
    await Promise.resolve();
    peer.send({ jsonrpc: "2.0", id: requests[1], result: { response: "[]", extra: true } });
    await expect(next).rejects.toMatchObject({ code: "frame-malformed" });
    session.close();
  });

  it("negotiates local API ownership separately and sends only well-formed digests", async () => {
    const digest = "ab".repeat(32);
    for (const options of [{ profile: true }, { localApi: true }]) {
      const { session, requests } = pair({ windowsConfiguration: true, ...options });
      await session.start(configured);
      await expect(session.windowsLocalApi("open", digest, 500)).rejects.toMatchObject({ code: "channel-closed" });
      expect(requests).toEqual([]);
      await session.shutdown(500);
    }
    const { session, peer, queries, requests } = pair({ windowsConfiguration: true, profile: true, localApi: true });
    await session.start(configured);
    for (const invalid of [digest.toUpperCase(), digest.slice(1), `${digest}0`, "g".repeat(64)]) {
      await expect(session.windowsLocalApi("check", invalid, 500)).rejects.toMatchObject({ code: "frame-malformed" });
    }
    await expect(session.windowsLocalApi("reset" as "close", digest, 500)).rejects.toMatchObject({ code: "frame-malformed" });
    expect(requests).toEqual([]);
    const requestId = () => {
      const id = requests.at(-1);
      if (id === undefined) throw new Error("Missing local API request");
      return id;
    };
    for (const operation of ["open", "check", "close"] as const) {
      const reply = session.windowsLocalApi(operation, digest, 500);
      await Promise.resolve();
      expect(queries.at(-1)).toEqual({ operation, digest, deadlineMs: 500 });
      const accepted = operation !== "check";
      peer.send({ jsonrpc: "2.0", id: requestId(), result: { accepted } });
      await expect(reply).resolves.toBe(accepted);
    }
    const invalid = session.windowsLocalApi("open", digest, 500);
    await Promise.resolve();
    peer.send({ jsonrpc: "2.0", id: requestId(), result: { accepted: true, extra: true } });
    await expect(invalid).rejects.toMatchObject({ code: "frame-malformed" });
    session.close();
  });

  it("requires the remote turn capability, the profile and a matching operation and ticket", async () => {
    const binding = "ab".repeat(32);
    for (const options of [{ profile: true, localApi: true, turn: true }, { remoteTurn: true }]) {
      const { session, requests } = pair({ windowsConfiguration: true, ...options });
      await session.start(configured);
      await expect(session.windowsRemoteTurn("register", binding, 0, 500)).rejects.toMatchObject({ code: "channel-closed" });
      expect(requests).toEqual([]);
      await session.shutdown(500);
    }
    const { session, peer, queries, requests } = pair({ windowsConfiguration: true, profile: true, remoteTurn: true });
    await session.start(configured);
    const malformed = { code: "frame-malformed" };
    for (const invalid of [binding.toUpperCase(), binding.slice(1), "g".repeat(64), "actor:share:text"]) {
      await expect(session.windowsRemoteTurn("register", invalid, 0, 500)).rejects.toMatchObject(malformed);
    }
    await expect(session.windowsRemoteTurn("open" as "register", binding, 0, 500)).rejects.toMatchObject(malformed);
    await expect(session.windowsRemoteTurn("register", binding, 1, 500)).rejects.toMatchObject(malformed);
    for (const operation of ["cancel", "finish"] as const) {
      for (const ticket of [0, -1, 1.5, 0x1_0000_0000]) {
        await expect(session.windowsRemoteTurn(operation, binding, ticket, 500)).rejects.toMatchObject(malformed);
      }
    }
    expect(requests).toEqual([]);
    const issued = 0xffff_ffff;
    for (const operation of ["register", "cancel", "finish"] as const) {
      const ticket = operation === "register" ? 0 : issued;
      for (const result of [issued, null]) {
        const index = requests.length;
        const reply = session.windowsRemoteTurn(operation, binding, ticket, 500);
        await Promise.resolve();
        expect(queries[index]).toEqual({ operation, binding, ticket, deadlineMs: 500 });
        peer.send({ jsonrpc: "2.0", id: requests[index], result: { ticket: result } });
        await expect(reply).resolves.toBe(result);
      }
    }
    await session.shutdown(500);
  });

  it.each([
    ["register", 0, 0], ["register", 0, 0x1_0000_0000], ["cancel", 1, 2], ["finish", 2, 1],
  ] as const)("rejects a malformed remote %s receipt for %i with ticket %i", async (operation, ticket, result) => {
    const { session, peer, requests } = pair({ windowsConfiguration: true, profile: true, remoteTurn: true });
    await session.start(configured);
    const reply = session.windowsRemoteTurn(operation, "ab".repeat(32), ticket, 500);
    await Promise.resolve();
    peer.send({ jsonrpc: "2.0", id: requests[0], result: { ticket: result } });
    await expect(reply).rejects.toMatchObject({ code: "frame-malformed" });
    session.close();
  });

  it("admits turns only with a negotiated owner and rejects mismatched settlements", async () => {
    const sessionId = "00000000-0000-0000-0000-000000000001";
    const legacy = pair({ windowsConfiguration: true, profile: true });
    await legacy.session.start(configured);
    await expect(legacy.session.windowsTurn(sessionId, 0, 500)).rejects.toMatchObject({ code: "channel-closed" });
    expect(legacy.requests).toEqual([]);
    await legacy.session.shutdown(500);
    const { session, peer, requests, queries } = pair({ windowsConfiguration: true, profile: true, turn: true });
    await session.start(configured);
    await expect(session.windowsTurn(sessionId, -1, 500)).rejects.toMatchObject({ code: "frame-malformed" });
    expect(requests).toEqual([]);
    const claim = session.windowsTurn(sessionId, 0, 1000);
    await Promise.resolve();
    expect(queries[0]).toEqual({ sessionId, ticket: 0, deadlineMs: 1000 });
    peer.send({ jsonrpc: "2.0", id: requests[0], result: { ticket: 1 } });
    expect(await claim).toBe(1);
    const duplicate = session.windowsTurn(sessionId, 0, 1000);
    await Promise.resolve();
    peer.send({ jsonrpc: "2.0", id: requests[1], result: { ticket: null } });
    await expect(duplicate).rejects.toThrow("Turn ownership refused");
    const release = session.windowsTurn(sessionId, 1, 1000);
    await Promise.resolve();
    peer.send({ jsonrpc: "2.0", id: requests[2], result: { ticket: 2 } });
    await expect(release).rejects.toMatchObject({ code: "frame-malformed" });
    session.close();
  });

  it("requires the separate profile capability and precise lock receipts", async () => {
    const legacy = pair({ windowsConfiguration: true });
    await legacy.session.start(configured);
    await expect(legacy.session.windowsProfile("reserve", 500)).rejects.toMatchObject({ code: "channel-closed" });
    expect(legacy.requests).toEqual([]);
    await legacy.session.shutdown(500);

    const { session, peer, requests } = pair({ windowsConfiguration: true, profile: true });
    await session.start(configured);
    const first = session.windowsProfile("reserve", 1000);
    await Promise.resolve();
    peer.send({ jsonrpc: "2.0", id: requests[0], result: { status: "refused" } });
    await expect(first).rejects.toThrow("Profile lock refused");
    const pending = session.windowsProfile("confirm", 1000);
    await Promise.resolve();
    peer.send({ jsonrpc: "2.0", id: requests[1], result: { status: "reserved" } });
    await expect(pending).rejects.toMatchObject({ code: "frame-malformed" });
    session.close();
  });

  it("requires the negotiated capability even on an active query channel", async () => {
    const { session, requests } = pair({ windowsQuery: true });
    await expect(session.windowsConfiguration(request("grant"))).rejects.toMatchObject({ code: "channel-closed" });
    await session.start(launch);
    await expect(session.windowsConfiguration(request("grant"))).rejects.toMatchObject({ code: "method-unknown" });
    expect(requests).toHaveLength(0);
    await session.shutdown(1000);
  });

  it("dispatches a grant before yielding and correlates with the sent transaction", async () => {
    const { session, transport, peer, requests, queries } = pair({ windowsConfiguration: true });
    await session.start(configured);
    const send = vi.spyOn(transport, "send");
    const grant = { ...request("grant") };
    const answer = session.windowsConfiguration(grant);
    expect(send).toHaveBeenCalledOnce();
    grant.transaction = "d".repeat(32);
    await Promise.resolve();
    expect(queries).toEqual([request("grant")]);
    const result = { transaction, status: "C" };
    peer.send({ jsonrpc: "2.0", id: requests[0], result });
    expect(await answer).toEqual(result);
    await session.shutdown(1000);
  });

  it("validates early completion, grant results, cancellation, migration, recovery and explicit refusal", async () => {
    const { session, peer, requests } = pair({ windowsConfiguration: true });
    await session.start(configured);
    const done = ["C", "B", "A", "F", "X"];
    for (const [operation, statuses] of [
      ["prepare", [...done, "ready", "uploading"]], ["prepareUpload", ["uploading"]], ["transcriptPart", ["uploading"]],
      ["sealTranscript", ["ready"]], ["settleJournal", ["retained", "retired"]], ["grant", done], ["cancel", ["cancelled"]],
      ["migrate", ["migrated"]], ["recover", ["recovered"]],
    ] as const) {
      for (const status of [...statuses, "refused"]) {
        const answer = session.windowsConfiguration(request(operation));
        await Promise.resolve();
        const result = status === "migrated" || status === "recovered" ? { transaction, status, output: "complete" } : { transaction, status };
        peer.send({ jsonrpc: "2.0", id: requests[requests.length - 1], result });
        expect(await answer).toEqual(result);
      }
    }
    const answer = session.windowsConfiguration(request("grant"));
    await Promise.resolve();
    const result = { transaction, status: "C", output: "stamp\n1048577\n1" };
    peer.send({ jsonrpc: "2.0", id: requests[requests.length - 1], result });
    expect(await answer).toEqual(result);
    await session.shutdown(1000);
  });

  it("never sends malformed transactions or operation payloads", async () => {
    const { session, requests } = pair({ windowsConfiguration: true });
    await session.start(configured);
    for (const invalid of [
      { ...request("cancel"), transaction: transaction.toUpperCase() },
      { ...request("grant"), transaction: "a".repeat(31) },
      { ...request("grant"), transaction: "z".repeat(32) },
      { ...request("grant"), message: "unexpected" },
      { ...request("prepare"), message: null },
      { ...request("prepare"), operation: "unknown" },
      { deadlineMs: 100, operation: "migrate", transaction },
    ]) {
      await expect(session.windowsConfiguration(invalid as CoreWindowsConfigurationParams)).rejects.toMatchObject({ code: "frame-malformed" });
    }
    await expect(session.windowsConfiguration({ ...request("grant"), deadlineMs: -1 })).rejects.toMatchObject({ code: "timeout" });
    expect(requests).toHaveLength(0);
    await session.shutdown(1000);
  });

  it.each([
    ["prepare", { status: "cancelled" }],
    ["grant", { status: "ready" }],
    ["prepareUpload", { status: "ready" }],
    ["grant", { status: "C", output: "stamp\n-1\n0" }],
    ["prepareUpload", { status: "C", output: "stamp\n1\n0" }],
    ["transcriptPart", { status: "ready" }],
    ["sealTranscript", { status: "uploading" }],
    ["settleJournal", { status: "ready" }],
    ["grant", { status: "C", transaction: "1".repeat(32) }],
    ["grant", { status: "C", output: "" }],
    ["cancel", { status: "X" }],
    ["cancel", { status: "cancelled", extra: true }],
    ["migrate", { status: "migrated" }],
    ["migrate", { status: "migrated", output: null }],
    ["migrate", { status: "refused", output: "partial" }],
    ["migrate", { status: "C" }],
    ["migrate", { status: "recovered", output: "ok" }],
    ["recover", { status: "migrated", output: "ok" }],
    ["recover", { status: "recovered" }],
  ] as const)("seals the epoch on invalid %s reply %#", async (operation, fields) => {
    const { session, peer, requests } = pair({ windowsConfiguration: true });
    await session.start(configured);
    const pending = expect(session.windowsConfiguration(request(operation))).rejects.toMatchObject({ code: "frame-malformed" });
    await Promise.resolve();
    peer.send({ jsonrpc: "2.0", id: requests[0], result: { transaction, ...fields } });
    await pending;
    await expect(session.windowsConfiguration(request("grant"))).rejects.toMatchObject({ code: "channel-closed" });
  });

  it.each(["timeout", "peer-lost"] as const)("does not replay a grant on %s", async code => {
    const { session, peer, requests } = pair({ windowsConfiguration: true });
    await session.start(configured);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const pending = expect(session.windowsConfiguration(request("grant"))).rejects.toMatchObject({ code });
      await Promise.resolve();
      if (code === "timeout") await vi.advanceTimersByTimeAsync(1000);
      else peer.close({ code, message: "lost" });
      await pending;
      await expect(session.windowsConfiguration(request("grant"))).rejects.toMatchObject({ code: "channel-closed" });
      expect(requests).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("Windows query ownership", () => {
  it("requires a ready, capable epoch and never probes a legacy endpoint", async () => {
    const { session, requests } = pair();
    await expect(session.windowsQuery("dosDevice", "C:", 200)).rejects.toMatchObject({ code: "channel-closed" });
    await session.start(launch);
    await expect(session.windowsQuery("dosDevice", "C:", 200)).rejects.toMatchObject({ code: "method-unknown" });
    expect(requests).toHaveLength(0);
    await session.shutdown(1000);
    const inconsistent = pair({ windowsQuery: true, badReady: true });
    await expect(inconsistent.session.start(launch)).rejects.toMatchObject({ code: "frame-malformed" });
  });

  it("sends only valid drive and operation combinations", async () => {
    const { session, requests } = pair({ windowsQuery: true });
    await session.start(launch);
    for (const drive of [undefined, "C", "C:/", "C:\n", "\\\\host", "1:", "C:\0"]) {
      await expect(session.windowsQuery("dosDevice", drive, 1000)).rejects.toMatchObject({ code: "frame-malformed" });
    }
    await expect(session.windowsQuery("systemDirectory", "D:", 1000)).rejects.toMatchObject({ code: "frame-malformed" });
    await expect(session.windowsQuery("oemCodePage", "", 1000)).rejects.toMatchObject({ code: "frame-malformed" });
    await expect(session.windowsQuery("dosDevice", "C:", 0)).rejects.toMatchObject({ code: "timeout" });
    expect(requests).toHaveLength(0);
    await session.shutdown(1000);
  });

  it("matches out-of-order replies and distinguishes an OS error from a missing drive", async () => {
    const { session, requests, queries, peer } = pair({ windowsQuery: true });
    await session.start(launch);
    const missing = session.windowsQuery("dosDevice", "z:", 1000);
    const codePage = session.windowsQuery("oemCodePage", undefined, 1000);
    const denied = expect(session.windowsQuery("dosDevice", "C:", 1000)).rejects.toMatchObject({ code: "core-internal" });
    const system = session.windowsQuery("systemDirectory", undefined, 1000);
    const mapping = session.windowsQuery("dosDevice", "C:", 1000);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(queries).toEqual([
      { deadlineMs: 1000, operation: "dosDevice", drive: "z:" },
      { deadlineMs: 1000, operation: "oemCodePage" },
      { deadlineMs: 1000, operation: "dosDevice", drive: "C:" },
      { deadlineMs: 1000, operation: "systemDirectory" },
      { deadlineMs: 1000, operation: "dosDevice", drive: "C:" },
    ]);
    peer.send({ jsonrpc: "2.0", id: requests[2], result: { ok: false, value: null } });
    await denied;
    peer.send({ jsonrpc: "2.0", id: requests[1], result: { ok: true, value: "65001" } });
    peer.send({ jsonrpc: "2.0", id: requests[0], result: { ok: true, value: null } });
    peer.send({ jsonrpc: "2.0", id: requests[3], result: { ok: true, value: "C:\\Windows\\System32" } });
    peer.send({ jsonrpc: "2.0", id: requests[4], result: { ok: true, value: "\\Device\\HarddiskVolume1" } });
    expect(await mapping).toBe("\\Device\\HarddiskVolume1");
    expect(await Promise.all([missing, codePage, system])).toEqual([null, "65001", "C:\\Windows\\System32"]);
    await session.shutdown(1000);
  });

  it.each([
    ["dosDevice", { ok: "true", value: null }],
    ["dosDevice", { ok: false, value: "\\Device\\HarddiskVolume1" }],
    ["dosDevice", { ok: true, value: "first\nsecond" }],
    ["dosDevice", { ok: true, value: "" }],
    ["dosDevice", { ok: true, value: null, extra: false }],
    ["dosDevice", { ok: true }],
    ["systemDirectory", { ok: true, value: `C:\\${"x".repeat(32765)}` }],
    ["systemDirectory", { ok: true, value: "relative" }],
    ["systemDirectory", { ok: true, value: null }],
    ["oemCodePage", { ok: true, value: "0" }],
    ["oemCodePage", { ok: true, value: "65536" }],
    ["oemCodePage", { ok: true, value: 65001 }],
    ["oemCodePage", { ok: true, value: null }],
  ] as const)("closes on malformed %s result %#", async (operation, result) => {
    const { session, requests, peer } = pair({ windowsQuery: true });
    await session.start(launch);
    const pending = expect(session.windowsQuery(operation, operation === "dosDevice" ? "C:" : undefined, 1000))
      .rejects.toMatchObject({ code: "frame-malformed" });
    await new Promise<void>(resolve => setImmediate(resolve));
    peer.send({ jsonrpc: "2.0", id: requests[0], result });
    await pending;
    await expect(session.ping(1000)).rejects.toMatchObject({ code: "channel-closed" });
  });

  it("expires a stalled query and closes the epoch", async () => {
    const { session, requests } = pair({ windowsQuery: true });
    await session.start(launch);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const pending = expect(session.windowsQuery("dosDevice", "C:", 90)).rejects.toMatchObject({ code: "timeout" });
      await vi.advanceTimersByTimeAsync(90);
      await pending;
      expect(requests).toHaveLength(1);
      await expect(session.ping(1000)).rejects.toMatchObject({ code: "channel-closed" });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("private core lifetime", () => {
  it("associates overlapping replies by id, then seals the epoch", async () => {
    const { session, peer, requests } = pair();
    await expect(session.ping(1000)).rejects.toMatchObject({ code: "channel-closed" });
    expect(await session.start(launch)).toBe("test");
    const first = session.ping(1000);
    const second = session.ping(1000);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(requests).toHaveLength(2);
    peer.send({ jsonrpc: "2.0", id: requests[1], result: null });
    await second;
    peer.send({ jsonrpc: "2.0", id: requests[0], result: null });
    await first;
    await session.shutdown(1000);
    await expect(session.start(launch)).rejects.toThrow();
    await expect(session.ping(1000)).rejects.toThrow();
  });

  it("refuses application ownership and unverifiable readiness", async () => {
    const { session } = pair({ badReady: true });
    await expect(session.start({ ...launch, latchedBootVerdict: {} })).rejects.toThrow();
    await expect(session.start({ ...launch, host: { ...launch.host, singleInstanceLock: true } })).rejects.toThrow();
    await expect(session.start(launch)).rejects.toMatchObject({ code: "frame-malformed" });
  });

  it("rejects outstanding work on peer loss without replaying a request", async () => {
    const { session, peer, requests } = pair();
    await session.start(launch);
    const results = Promise.allSettled([session.ping(500), session.ping(500)]);
    await new Promise<void>(resolve => setImmediate(resolve));
    peer.close({ code: "peer-lost", message: "peer exited" });
    const failures = await results;
    expect(failures.map(item => item.status)).toEqual(["rejected", "rejected"]);
    expect(requests).toHaveLength(2);
  });

  it("does not accept another request's reply", async () => {
    const { session } = pair({ wrongId: true });
    await session.start(launch);
    await expect(session.ping(1000)).rejects.toMatchObject({ code: "frame-malformed" });
  });

  it("requires a valid shutdown receipt", async () => {
    const { session } = pair({ badReceipt: true });
    await session.start(launch);
    await expect(session.shutdown(1000)).rejects.toMatchObject({ code: "frame-malformed" });
  });

  it("expires a stalled handshake and never revives the same channel", async () => {
    vi.useFakeTimers();
    try {
      const session = new CoreSession(LoopbackTransport.pair()[0]);
      const expired = expect(session.start(launch)).rejects.toMatchObject({ code: "timeout" });
      await vi.advanceTimersByTimeAsync(launch.deadlineMs);
      await expired;
      await expect(session.start(launch)).rejects.toThrow();
    } finally {
      vi.useRealTimers();
    }
  });
});
