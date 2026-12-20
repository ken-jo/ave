import { describe, expect, it } from "vitest";
import { coreRequest, type DecodedCoreFrame } from "../framing.js";
import { acceptInitializeReply, serveInitialize } from "../handshake.js";
import { LoopbackTransport } from "../loopback-transport.js";
import type { InitializeParams, InitializeResult } from "../messages.js";
import { CoreFrameChannel, type CoreCloseReason } from "../transport.js";
import { CORE_PROTOCOL_VERSION, assertCoreProtocolVersion } from "../version.js";
import { settle, thrownCoreError } from "./support.js";


function initializeParams(protocolVersion: string): InitializeParams {
  return {
    deadlineMs: 10_000,
    protocolVersion,
    nonce: "n",
    epoch: 1,
    host: {
      userDataPath: "/data",
      resourcePath: "/resources",
      systemLocale: "en-US",
      isPackaged: false,
      execPath: "/app",
      appVersion: "0.0.0",
      secretBackend: "basic_text",
      singleInstanceLock: true,
      corpCa: { enabled: false, commonName: "", debugLog: false },
      launch: "interactive",
    },
    capabilities: { browser: true, dialogs: true, terminal: "main" },
    latchedBootVerdict: null,
  };
}

const RESULT: InitializeResult = {
  protocolVersion: CORE_PROTOCOL_VERSION,
  coreVersion: "0.0.0",
  capabilities: {},
  instanceLock: "held",
};

function connect() {
  const [mainEnd, coreEnd] = LoopbackTransport.pair();
  const main = new CoreFrameChannel(mainEnd, "main");
  const core = new CoreFrameChannel(coreEnd, "core");
  const replies: DecodedCoreFrame[] = [];
  const requests: DecodedCoreFrame[] = [];
  const closed: { main: CoreCloseReason[]; core: CoreCloseReason[] } = { main: [], core: [] };
  main.onFrame((frame) => replies.push(frame));
  core.onFrame((frame) => requests.push(frame));
  main.onClose((reason) => closed.main.push(reason));
  core.onClose((reason) => closed.core.push(reason));
  return { main, core, replies, requests, closed };
}

/** Main sends initialize with `sent`; the core serves it and its answer reaches main. */
async function handshake(sent: string) {
  const ends = connect();
  ends.main.send(coreRequest("main", 1, "initialize", initializeParams(sent)));
  await settle();
  const [request] = ends.requests;
  if (request?.kind !== "request") throw new Error("the core received no initialize request");
  const served = serveInitialize(ends.core, request.frame, () => RESULT);
  await settle();
  return { ...ends, served };
}

const thrown = thrownCoreError;

describe("core protocol version", () => {
  it("accepts only the exact version string", () => {
    expect(CORE_PROTOCOL_VERSION).toBe("1");
    expect(() => assertCoreProtocolVersion("1", "v")).not.toThrow();
    for (const value of ["2", "1.0", " 1", 1, undefined, null]) {
      expect(() => assertCoreProtocolVersion(value, "v")).toThrow(/protocol-version-mismatch/u);
    }
  });

  it("completes the handshake when both ends match", async () => {
    const { main, replies, closed, served } = await handshake(CORE_PROTOCOL_VERSION);
    expect(served).toBe(true);
    const [reply] = replies;
    if (!reply) throw new Error("main received no reply");
    expect(acceptInitializeReply(main, 1, reply)).toEqual(RESULT);
    await settle();
    expect(closed).toEqual({ main: [], core: [] });
  });

  it("fails main's older or newer version on the core: error reply, then the channel ends", async () => {
    const { main, replies, closed, served } = await handshake("2");
    expect(served).toBe(false);
    expect(replies).toHaveLength(1);
    const [reply] = replies;
    if (reply?.kind !== "error") throw new Error(`expected an error reply, got ${reply?.kind}`);
    expect(reply.frame.error.data.code).toBe("protocol-version-mismatch");
    expect(reply.frame.error.message).toMatch(/"2".*"1"/u);
    expect(closed.core).toEqual([expect.objectContaining({ code: "protocol-version-mismatch" })]);
    expect(closed.main).toEqual([expect.objectContaining({ code: "protocol-version-mismatch" })]);
    expect(thrown(() => acceptInitializeReply(main, 1, reply)).code).toBe("protocol-version-mismatch");
  });

  it("fails a core that answers with another version on main and ends the channel", async () => {
    const { main, closed } = connect();
    const reply: DecodedCoreFrame = {
      kind: "result",
      frame: { jsonrpc: "2.0", id: 1, result: { ...RESULT, protocolVersion: "2" } },
    };
    const error = thrown(() => acceptInitializeReply(main, 1, reply));
    expect(error.code).toBe("protocol-version-mismatch");
    expect(error.message).toMatch(/initialize result protocolVersion is "2"/u);
    await settle();
    expect(closed.main).toEqual([expect.objectContaining({ code: "protocol-version-mismatch" })]);
  });

  it("fails a reply that answers another request id and ends the channel", async () => {
    const { main, closed } = connect();
    for (const id of [2, "1"]) {
      const reply: DecodedCoreFrame = { kind: "result", frame: { jsonrpc: "2.0", id, result: { ...RESULT } } };
      const error = thrown(() => acceptInitializeReply(main, 1, reply));
      expect(error.code).toBe("frame-malformed");
      expect(error.message).toMatch(/answers id .* but initialize was sent as 1/u);
    }
    const errorReply: DecodedCoreFrame = {
      kind: "error",
      frame: { jsonrpc: "2.0", id: 9, error: { code: -32000, message: "m", data: { code: "protocol-version-mismatch" } } },
    };
    expect(thrown(() => acceptInitializeReply(main, 1, errorReply)).code).toBe("frame-malformed");
    await settle();
    expect(closed.main).toEqual([expect.objectContaining({ code: "frame-malformed" })]);
  });

  it("refuses a numeric version in the result as a mismatch, not a near match", async () => {
    const { main } = connect();
    const reply: DecodedCoreFrame = {
      kind: "result",
      frame: { jsonrpc: "2.0", id: 1, result: { ...RESULT, protocolVersion: 1 } },
    };
    expect(thrown(() => acceptInitializeReply(main, 1, reply)).code).toBe("protocol-version-mismatch");
  });
});
