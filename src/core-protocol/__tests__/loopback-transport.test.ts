import { describe, expect, it } from "vitest";
import { CORE_FRAME_BYTES_MAX, coreNotification, coreRequest, type DecodedCoreFrame } from "../framing.js";
import { LoopbackTransport } from "../loopback-transport.js";
import { CoreFrameChannel, type CoreCloseReason } from "../transport.js";
import { settle, thrownCoreCode } from "./support.js";

function channels() {
  const [mainEnd, coreEnd] = LoopbackTransport.pair();
  const main = new CoreFrameChannel(mainEnd, "main");
  const core = new CoreFrameChannel(coreEnd, "core");
  const received: DecodedCoreFrame[] = [];
  const closed: { main: CoreCloseReason[]; core: CoreCloseReason[] } = { main: [], core: [] };
  core.onFrame((frame) => received.push(frame));
  main.onClose((reason) => closed.main.push(reason));
  core.onClose((reason) => closed.core.push(reason));
  return { mainEnd, coreEnd, main, core, received, closed };
}


function sparse(): number[] {
  const list: number[] = [];
  list[1] = 2;
  return list;
}

class Point {
  constructor(readonly x: number) {}
}

describe("LoopbackTransport", () => {
  it("delivers frames asynchronously, in order, as parsed copies", async () => {
    const { main, received } = channels();
    const params = { deadlineMs: 1000, turnId: "t1", reason: "user" };
    main.send(coreRequest("main", 1, "turn/cancel", params));
    main.send(coreNotification("main", "$/ack", { seq: 4 }));
    expect(received).toEqual([]);
    await settle();
    expect(received.map((frame) => frame.kind)).toEqual(["request", "notification"]);
    const first = received[0]?.frame as { params: unknown };
    expect(first.params).toEqual(params);
    expect(first.params).not.toBe(params);
  });

  it("holds frames sent before the listener registers", async () => {
    const [a, b] = LoopbackTransport.pair();
    a.send("one");
    a.send("two");
    await settle();
    const seen: string[] = [];
    b.onFrame((frame) => seen.push(frame));
    expect(seen).toEqual(["one", "two"]);
  });

  it.each([
    ["a function", { cb: () => 1 }, /params\.request\.cb is a function/u],
    ["a class instance", { at: new Point(1) }, /instance of Point/u],
    ["a Uint8Array", { bytes: new Uint8Array([1, 2]) }, /instance of Uint8Array/u],
    ["a Map", { map: new Map([["a", 1]]) }, /instance of Map/u],
    ["a Date", { when: new Date(0) }, /instance of Date/u],
    ["undefined", { missing: undefined }, /undefined; omit the key/u],
    ["NaN", { n: Number.NaN }, /NaN/u],
    ["Infinity", { n: Number.POSITIVE_INFINITY }, /Infinity/u],
    ["a bigint", { n: 1n }, /bigint/u],
    ["a sparse array", { list: sparse() }, /hole/u],
  ])("refuses %s before it reaches the transport", async (_label, request, message) => {
    const { main, received } = channels();
    const frame = coreRequest("main", 1, "browser/site.authorize", {
      deadlineMs: 1,
      tabId: "tab",
      request: request as never,
    });
    expect(() => main.send(frame)).toThrow(message);
    expect(thrownCoreCode(() => main.send(frame))).toBe("value-not-json");
    await settle();
    expect(received).toEqual([]);
  });

  it("refuses a cycle", async () => {
    const { main, received } = channels();
    const request: Record<string, unknown> = { a: 1 };
    request.self = request;
    const frame = coreRequest("main", 1, "browser/site.authorize", { deadlineMs: 1, tabId: "t", request: request as never });
    expect(() => main.send(frame)).toThrow(/cycle/u);
    await settle();
    expect(received).toEqual([]);
  });

  it("accepts a value shared twice without a cycle", async () => {
    const { main, received } = channels();
    const shared = { k: 1 };
    main.send(coreRequest("main", 1, "browser/site.authorize", { deadlineMs: 1, tabId: "t", request: { a: shared, b: shared } }));
    await settle();
    expect(received).toHaveLength(1);
  });

  it("ends the channel when the reader receives a malformed frame", async () => {
    const { mainEnd, received, closed } = channels();
    mainEnd.send("{\"jsonrpc\":\"2.0\",\"method\":\"$/ack\"}");
    await settle();
    expect(received).toEqual([]);
    expect(closed.core).toEqual([expect.objectContaining({ code: "frame-malformed" })]);
    expect(closed.main).toEqual([expect.objectContaining({ code: "frame-malformed" })]);
    expect(thrownCoreCode(() => mainEnd.send("x"))).toBe("channel-closed");
  });

  it("ends the channel when the reader receives an oversize frame a writer forced through", async () => {
    const { mainEnd, received, closed } = channels();
    mainEnd.send("a".repeat(CORE_FRAME_BYTES_MAX + 1));
    await settle();
    expect(received).toEqual([]);
    expect(closed.core).toEqual([expect.objectContaining({ code: "payload-too-large" })]);
  });

  it("ends the channel on a method the sender does not carry", async () => {
    const { mainEnd, closed } = channels();
    mainEnd.send(JSON.stringify({ jsonrpc: "2.0", method: "turn/event", params: {} }));
    await settle();
    expect(closed.core).toEqual([expect.objectContaining({ code: "method-unknown" })]);
  });

  it("closes both ends once with the first reason and refuses later sends", async () => {
    const { main, core, closed } = channels();
    main.close({ code: "closed", message: "quit" });
    core.close({ code: "peer-lost", message: "late" });
    await settle();
    expect(closed.main).toEqual([{ code: "closed", message: "quit" }]);
    expect(closed.core).toEqual([{ code: "closed", message: "quit" }]);
    expect(thrownCoreCode(() => core.send(coreNotification("core", "core/bootStatus", { bootStatus: {} })))).toBe("channel-closed");
  });

  it("refuses a second listener", () => {
    const [a] = LoopbackTransport.pair();
    a.onFrame(() => undefined);
    expect(() => a.onFrame(() => undefined)).toThrow(/one listener/u);
  });
});
