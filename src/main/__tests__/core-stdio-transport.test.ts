import { once } from "node:events";
import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { CORE_FRAME_BYTES_MAX, coreNotification, encodeFrame } from "../../core-protocol/framing.js";
import { StdioTransport } from "../core-stdio-transport.js";
import { CoreFrameChannel } from "../../core-protocol/transport.js";

function pair() {
  const source = new PassThrough();
  const sink = new PassThrough();
  const transport = new StdioTransport(source, sink);
  const close = vi.fn();
  const receive = vi.fn();
  const channel = new CoreFrameChannel(transport, "main");
  channel.onClose(close);
  channel.onFrame(receive);
  return { source, sink, transport, receive, close, channel };
}

const frame = coreNotification("core", "core/ready", { services: "ready", bootStatus: { text: "가🌱\n한\u2028글" } });
const text = encodeFrame(frame, "core");

describe("core NDJSON transport", () => {
  it("reuses only drained upload bytes and never emits a stale tail", async () => {
    const { transport, sink, channel } = pair();
    const tx = "ae".repeat(16);
    const { signal } = new AbortController();
    const first = await transport.sendUploadPart(tx, 0, "한🌱".repeat(100), signal);
    const before = Buffer.from(sink.read());
    expect(before.subarray(41)).toEqual(Buffer.from("한🌱".repeat(100)));
    const second = await transport.sendUploadPart(tx, 1, "x", signal, first);
    expect(second).toBe(first);
    const bytes = sink.read() as Buffer;
    expect(bytes.length).toBe(42);
    expect(bytes.readUInt32LE(33)).toBe(1);
    expect(bytes.readUInt32LE(37)).toBe(1);
    expect(bytes.subarray(41)).toEqual(Buffer.from("x"));
    await expect(transport.sendUploadPart(tx, 2, "y", AbortSignal.abort(new Error("stop")), second)).rejects.toThrow("stop");
    expect(sink.read()).toBeNull();
    channel.close({ code: "closed", message: "done" });
  });

  it("writes a single bounded upload record with a byte count and a transaction", async () => {
    const { transport, sink, channel } = pair();
    const tx = "a1".repeat(16);
    const part = "한🌱\n\u0000";
    const { signal } = new AbortController();
    await transport.sendUploadPart(tx, 513, part, signal);
    const packet = sink.read() as Buffer;
    expect(packet[0]).toBe(0);
    expect(packet.toString("ascii", 1, 33)).toBe(tx);
    expect(packet.readUInt32LE(33)).toBe(513);
    expect(packet.readUInt32LE(37)).toBe(Buffer.byteLength(part));
    expect(packet.subarray(41)).toEqual(Buffer.from(part));
    for (const [id, n, data] of [[tx, -1, part], [tx, 2 ** 32, part], [tx, 0, ""], [`${tx}0`, 0, part]] as const) {
      await expect(transport.sendUploadPart(id, n, data, signal)).rejects.toMatchObject({ code: "frame-malformed" });
    }
    await expect(transport.sendUploadPart(tx, 0, "한".repeat(350000), signal)).rejects.toMatchObject({ code: "payload-too-large" });
    await expect(transport.sendUploadPart(tx, 0, part, AbortSignal.abort(new Error("stop")))).rejects.toThrow("stop");
    expect(sink.read()).toBeNull();
    channel.close({ code: "closed", message: "done" });
  });

  it("decodes split UTF-8 and multiple messages in the same chunk", async () => {
    const { source, receive, channel } = pair();
    const bytes = Buffer.from(text);
    for (const byte of bytes) source.write(Buffer.from([byte]));
    expect(receive).not.toHaveBeenCalled();
    source.write(`\n${text}\n`);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(receive).toHaveBeenCalledTimes(2);
    expect(receive).toHaveBeenNthCalledWith(1, { kind: "notification", frame });
    channel.close({ code: "closed", message: "done" });
  });

  it("writes exactly one LF and refuses a second frame injected into a string", () => {
    const { transport, sink } = pair();
    transport.send(text);
    expect(sink.read().toString()).toBe(`${text}\n`);
    expect(() => transport.send(`${text}\n${text}`)).toThrow(/frame-malformed/);
    expect(sink.readableLength).toBe(0);
    transport.close({ code: "closed", message: "done" });
  });

  it.each([
    ["empty frame", Buffer.from("\n")],
    ["broken UTF-8", Buffer.from([0xff, 10])],
    ["carriage return", Buffer.from(`${text}\r\n`)],
    ["wrong direction", Buffer.from('{"jsonrpc":"2.0","method":"initialized","params":{}}\n')],
    ["truncated", Buffer.from(text)],
  ] as const)("closes once on %s", async (reason, bytes) => {
    const { source, close, receive, transport } = pair();
    const closed = once(source, "close");
    source.end(bytes);
    await closed;
    expect(receive).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledWith(expect.objectContaining({ code: reason === "wrong direction" ? "method-unknown" : "frame-malformed" }));
    transport.close({ code: "closed", message: "duplicate" });
    expect(close).toHaveBeenCalledTimes(1);
    expect(() => transport.send(text)).toThrow(/channel-closed/);
  });

  it("bounds incomplete input before a delimiter arrives", async () => {
    const { source, close, receive } = pair();
    const closed = once(source, "close");
    source.write(Buffer.alloc(CORE_FRAME_BYTES_MAX, 0x61));
    source.write("x");
    await closed;
    expect(receive).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledWith(expect.objectContaining({ code: "payload-too-large" }));
  });

  it("does not enqueue more than the frame budget when the reader stalls", () => {
    const { transport, close } = pair();
    const chunk = "x".repeat(CORE_FRAME_BYTES_MAX / 2);
    transport.send(chunk);
    expect(() => transport.send(chunk)).toThrow(/peer-lost/);
    expect(close).toHaveBeenCalledTimes(1);
  });
});
