import { PassThrough, Writable } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { deferred } from "../../__tests__/support/deferred.js";
import { MxcExtensionChannel } from "../mxc-extension-channel.js";
import { encodeMxcFrame, MxcFrameDecoder, MXC_STREAM_CHUNK_BYTES, type MxcStreamFrame } from "../mxc-extension-protocol.js";
import { MxcProcessContractError } from "../mxc-extension-errors.js";

const GENERATION = "c".repeat(64);
const KEY = Buffer.alloc(32, 7);

describe("launch rejection receipt", () => {
  const LAUNCH = { code: "backend_error", operation: "Container.CreateProcess", nativeCode: "0x80070005", ffiStatus: 12 };
  const encode = (launch: unknown, protocol: "shell" | "windows-extension" = "windows-extension") => () => encodeMxcFrame(
    { type: "error", code: "launch-rejected", message: "refused", launch, version: 1, generation: GENERATION, sequence: 0 } as MxcStreamFrame, KEY, "supervisor", protocol);

  it("carries exactly the native creation call's failure on the extension protocol", () => {
    expect(encode(LAUNCH)).not.toThrow();
    const decoded = [...new MxcFrameDecoder(GENERATION, KEY, "supervisor", "windows-extension").read(encode(LAUNCH)())];
    expect(decoded).toEqual([expect.objectContaining({ code: "launch-rejected", launch: LAUNCH })]);
  });

  it.each([
    ["the shell protocol", LAUNCH, "shell"],
    ["a missing receipt", undefined, "windows-extension"],
    ["an extra field", { ...LAUNCH, details: {} }, "windows-extension"],
    ["no native operation", { ...LAUNCH, operation: "" }, "windows-extension"],
    ["a free-text native code", { ...LAUNCH, nativeCode: "access denied" }, "windows-extension"],
    ["a zero native status", { ...LAUNCH, ffiStatus: 0 }, "windows-extension"],
    ["lost base containment", { ...LAUNCH, code: "backend_unavailable" }, "windows-extension"],
  ] as const)("refuses %s", (_name, launch, protocol) => {
    expect(encode(launch, protocol)).toThrow(MxcProcessContractError);
  });
});

describe("native kill timestamp", () => {
  const encode = (nativeKillStartedAt: string, protocol: "shell" | "windows-extension") => encodeMxcFrame(
    { type: "exit", exitCode: 1, timedOut: false, nativeKillStartedAt, version: 1, generation: GENERATION, sequence: 0 },
    KEY, "supervisor", protocol);

  it("accepts a Windows FILETIME only on the extension protocol", () => {
    const value = "134000000000000000";
    const decoder = new MxcFrameDecoder(GENERATION, KEY, "supervisor", "windows-extension");
    expect([...decoder.read(encode(value, "windows-extension"))]).toEqual([expect.objectContaining({ nativeKillStartedAt: value })]);
    expect(() => encode(value, "shell")).toThrow(MxcProcessContractError);
    expect(() => encode("18446744073709551616", "windows-extension")).toThrow(MxcProcessContractError);
    expect(() => encode("0", "windows-extension")).toThrow(MxcProcessContractError);
  });
});

describe("bounded supervisor channel writer", () => {
  it("caps queued frames while a slow consumer blocks the pipe", async () => {
    const callbacks: Array<() => void> = [];
    const packets: Buffer[] = [];
    const output = new Writable({ write(chunk: Buffer, _encoding, callback) { packets.push(Buffer.from(chunk)); callbacks.push(callback); } });
    const channel = new MxcExtensionChannel(new PassThrough(), output, GENERATION, KEY, "host");
    const data = Array.from({ length: 4 }, (_unused, index) => Buffer.alloc(MXC_STREAM_CHUNK_BYTES, index).toString("base64"));
    const writes = data.map((chunk) => channel.send({ type: "stdin", data: chunk }));
    await expect(channel.send({ type: "stop" })).rejects.toBeInstanceOf(MxcProcessContractError);
    expect(packets).toHaveLength(1);
    for (const write of writes) {
      callbacks.shift()!(); await write;
      await Promise.resolve();
    }
    const decoder = new MxcFrameDecoder(GENERATION, KEY, "host");
    expect(packets.flatMap((packet) => [...decoder.read(packet)])).toEqual(data.map((chunk, sequence) => ({
      type: "stdin", data: chunk, version: 1, generation: GENERATION, sequence,
    })));
    await channel.end();
  });

  it("throws synchronously on an invalid shell frame and keeps the channel open with its sequence assigned", async () => {
    const packets: Buffer[] = [];
    const output = new Writable({ write(chunk: Buffer, _encoding, callback) { packets.push(Buffer.from(chunk)); callback(); } });
    const channel = new MxcExtensionChannel(new PassThrough(), output, GENERATION, KEY, "host");
    const first = channel.send({ type: "stdin-end" });
    expect(() => {
      void channel.send({ type: "stdin", data: "invalid!" }).catch(() => {});
    }).toThrow(MxcProcessContractError);
    const last = channel.send({ type: "stop" });
    expect(packets).toHaveLength(0);
    await Promise.all([first, last]);
    // The invalid send consumes sequence 1, so inspect the framing before strict sequence validation.
    const frames = packets.map((packet) => JSON.parse(packet.toString("utf8", 4, packet.length - 32)));
    expect(frames.map(({ type, sequence }) => [type, sequence])).toEqual([["stdin-end", 0], ["stop", 2]]);
    await channel.end();
  });

  it("checks Windows extension admission just before writing and preserves the sequence on refusal", async () => {
    const order: string[] = [];
    const packets: Buffer[] = [];
    const firstWrite = deferred<void>();
    const output = new Writable({
      write(chunk: Buffer, _encoding, callback) {
        packets.push(Buffer.from(chunk));
        order.push("write");
        if (packets.length === 1) { void firstWrite.promise.then(() => callback()); }
        else callback();
      },
    });
    const channel = new MxcExtensionChannel(new PassThrough(), output, GENERATION, KEY, "host", "windows-extension");
    const error = new MxcProcessContractError("Admission refused");
    const refuse = vi.fn(() => { order.push("refuse"); throw error; });
    const first = channel.send({ type: "stdin-end" });
    const refused = expect(channel.send({ type: "spawn-authorized" }, refuse)).rejects.toBe(error);
    const last = channel.send({ type: "stop" }, () => { order.push("admit"); });
    await Promise.resolve();
    expect(order).toEqual(["write"]);
    firstWrite.resolve();
    await Promise.all([first, refused, last]);
    expect(order).toEqual(["write", "refuse", "admit", "write"]);
    const decoder = new MxcFrameDecoder(GENERATION, KEY, "host", "windows-extension");
    const frames = packets.flatMap((packet) => [...decoder.read(packet)]);
    expect(frames.map(({ type, sequence }) => [type, sequence])).toEqual([["stdin-end", 0], ["stop", 1]]);
    await channel.end();
  });
});
