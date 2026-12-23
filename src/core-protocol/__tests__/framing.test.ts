import { describe, expect, it } from "vitest";
import { toCoreRpcError } from "../errors.js";
import {
  CORE_FRAME_BYTES_MAX,
  coreNotification,
  coreRequest,
  decodeFrame,
  encodeFrame,
  utf8ByteLength,
  type CoreOutboundFrame,
} from "../framing.js";
import { CORE_METHOD_NAMES } from "../methods.js";
import { thrownCoreCode } from "./support.js";


const ping = (id: number | string = 1) => JSON.stringify({ jsonrpc: "2.0", id, method: "core/ping", params: { deadlineMs: 5000 } });

describe("core protocol framing", () => {
  it("round-trips every frame kind with the direction checked", () => {
    const request = coreRequest("main", 7, "turn/cancel", { deadlineMs: 1000, loop: "main" });
    const notification = coreNotification("core", "core/bootStatus", { bootStatus: { phase: "loading" } });
    const result: CoreOutboundFrame = { jsonrpc: "2.0", id: 7, result: null };
    const error: CoreOutboundFrame = { jsonrpc: "2.0", id: "a", error: toCoreRpcError("no-surface", "no live window") };

    expect(decodeFrame(encodeFrame(request, "main"), "main")).toEqual({ kind: "request", frame: request });
    expect(decodeFrame(encodeFrame(notification, "core"), "core")).toEqual({ kind: "notification", frame: notification });
    expect(decodeFrame(encodeFrame(result, "core"), "core")).toEqual({ kind: "result", frame: result });
    expect(decodeFrame(encodeFrame(error, "main"), "main")).toEqual({ kind: "error", frame: error });
    expect(toCoreRpcError("method-unknown", "x").code).toBe(-32601);
    expect(toCoreRpcError("frame-malformed", "x").code).toBe(-32600);
    expect(toCoreRpcError("timeout", "x").code).toBe(-32000);
  });

  it("never emits a raw line break, so a frame is one NDJSON line", () => {
    const text = encodeFrame(
      coreRequest("main", 1, "turn/steer", { deadlineMs: 1, loop: "main", guidance: "line one\nline two\r\n" }),
      "main",
    );
    expect(text).not.toMatch(/[\n\r]/u);
    expect(thrownCoreCode(() => decodeFrame(`${ping()}\n`, "main"))).toBe("frame-malformed");
    expect(thrownCoreCode(() => decodeFrame(JSON.stringify(JSON.parse(ping()), null, 2), "main"))).toBe("frame-malformed");
  });

  it("escapes U+2028 and U+2029 on the writer and refuses them raw on the reader", () => {
    const guidance = "a\u2028b\u2029c";
    const text = encodeFrame(coreRequest("main", 1, "turn/steer", { deadlineMs: 1, loop: "main", guidance }), "main");
    expect(text).not.toMatch(/[\u2028\u2029]/u);
    expect(text).toContain("a\\u2028b\\u2029c");
    // Line readers split exactly where these would sit raw; the escaped frame stays one line.
    expect(text.split(/\r?\n|\r|\u2028|\u2029/u)).toHaveLength(1);
    const decoded = decodeFrame(text, "main");
    expect(decoded.kind === "request" && decoded.frame.params.guidance).toBe(guidance);
    for (const separator of ["\u2028", "\u2029"]) {
      const raw = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "turn/steer", params: { deadlineMs: 1, loop: "main", guidance: `x${separator}y` } });
      expect(raw).toContain(separator);
      expect(thrownCoreCode(() => decodeFrame(raw, "main"))).toBe("frame-malformed");
    }
  });

  describe("frame cap", () => {
    const steer = (guidance: string) =>
      coreRequest("main", 1, "turn/steer", { deadlineMs: 1, loop: "main", guidance });
    const envelope = encodeFrame(steer(""), "main").length;

    it("accepts a frame exactly at the cap and refuses one byte more, on the writer", () => {
      const fits = "a".repeat(CORE_FRAME_BYTES_MAX - envelope);
      const text = encodeFrame(steer(fits), "main");
      expect(utf8ByteLength(text)).toBe(CORE_FRAME_BYTES_MAX);
      expect(decodeFrame(text, "main").kind).toBe("request");
      expect(thrownCoreCode(() => encodeFrame(steer(`${fits}a`), "main"))).toBe("payload-too-large");
    });

    it("measures UTF-8 bytes, not string length", () => {
      // Each "한" is one UTF-16 unit and three UTF-8 bytes.
      const units = Math.floor((CORE_FRAME_BYTES_MAX - envelope) / 2);
      const text = "한".repeat(units);
      expect(envelope + text.length).toBeLessThan(CORE_FRAME_BYTES_MAX);
      expect(thrownCoreCode(() => encodeFrame(steer(text), "main"))).toBe("payload-too-large");
      expect(utf8ByteLength("aé\u{1f600}")).toBe(1 + 2 + 4);
      expect(utf8ByteLength("\ud800")).toBe(3);
      for (const text of ["", "plain", "한글 and é", "\u07ff\u0800", "a\u{1f600}\u{1f600}b", "\udc00\ud800", "\ud800\ud800\udc00", "x\ud800", "\ud800y\udc00"]) {
        expect(utf8ByteLength(text), JSON.stringify(text)).toBe(Buffer.byteLength(text, "utf8"));
      }
    });

    it("refuses an oversize frame on the reader before parsing it", () => {
      const raw = `{"jsonrpc":"2.0","method":"$/ack","params":{"seq":1},"pad":"${"a".repeat(CORE_FRAME_BYTES_MAX)}"}`;
      expect(thrownCoreCode(() => decodeFrame(raw, "main"))).toBe("payload-too-large");
    });
  });

  it.each([
    ["not JSON", "{\"jsonrpc\":"],
    ["a JSON string", "\"hello\""],
    ["a batch", `[${ping()}]`],
    ["missing jsonrpc", JSON.stringify({ id: 1, method: "core/ping", params: { deadlineMs: 1 } })],
    ["jsonrpc 1.0", JSON.stringify({ jsonrpc: "1.0", id: 1, method: "core/ping", params: { deadlineMs: 1 } })],
    ["jsonrpc as a number", JSON.stringify({ jsonrpc: 2, id: 1, method: "core/ping", params: { deadlineMs: 1 } })],
    ["a null id", ping(null as unknown as number)],
    ["a fractional id", ping(1.5)],
    ["an unsafe integer id", JSON.stringify({ jsonrpc: "2.0", id: 2 ** 53, method: "core/ping", params: { deadlineMs: 1 } })],
    ["a boolean id", ping(true as unknown as number)],
    ["an object id", ping({ n: 1 } as unknown as number)],
    ["an empty string id", ping("")],
    ["absent params", JSON.stringify({ jsonrpc: "2.0", id: 1, method: "core/ping" })],
    ["array params", JSON.stringify({ jsonrpc: "2.0", id: 1, method: "core/ping", params: [5000] })],
    ["an unknown member", JSON.stringify({ jsonrpc: "2.0", id: 1, method: "core/ping", params: { deadlineMs: 1 }, extra: 1 })],
    ["a request carrying a result", JSON.stringify({ jsonrpc: "2.0", id: 1, method: "core/ping", params: { deadlineMs: 1 }, result: null })],
    ["a reply with both result and error", JSON.stringify({ jsonrpc: "2.0", id: 1, result: null, error: toCoreRpcError("timeout", "t") })],
    ["a reply with neither", JSON.stringify({ jsonrpc: "2.0", id: 1 })],
    ["a reply without an id", JSON.stringify({ jsonrpc: "2.0", result: null })],
    ["an error without data.code", JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32000, message: "m" } })],
    ["an error with an unknown code", JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32000, message: "m", data: { code: "nope" } } })],
    ["an error with extra data", JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32000, message: "m", data: { code: "timeout", x: 1 } } })],
  ])("refuses %s as frame-malformed", (_label, text) => {
    expect(thrownCoreCode(() => decodeFrame(text, "main"))).toBe("frame-malformed");
  });

  it("refuses a method the sending direction does not carry, or carries as the other kind", () => {
    // card/show is a core → main request.
    const present = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "card/show", params: { deadlineMs: 1 } });
    expect(thrownCoreCode(() => decodeFrame(present, "main"))).toBe("method-unknown");
    expect(decodeFrame(present, "core").kind).toBe("request");
    // initialized is a notification; sent with an id it is not a request anyone serves.
    const initialized = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialized", params: { epoch: 1 } });
    expect(thrownCoreCode(() => decodeFrame(initialized, "main"))).toBe("method-unknown");
    const unknown = JSON.stringify({ jsonrpc: "2.0", method: "thread/delete", params: {} });
    expect(thrownCoreCode(() => decodeFrame(unknown, "main"))).toBe("method-unknown");
  });

  it("refuses on the writer what the reader would refuse", () => {
    const wrongDirection = { jsonrpc: "2.0", id: 1, method: "card/show", params: { deadlineMs: 1 } } as const;
    expect(thrownCoreCode(() => encodeFrame(wrongDirection, "main"))).toBe("method-unknown");
    const nullId = { jsonrpc: "2.0", id: null, result: null } as unknown as CoreOutboundFrame;
    expect(thrownCoreCode(() => encodeFrame(nullId, "core"))).toBe("frame-malformed");
  });

  it("keeps the method tables free of overlap within one direction and kind", () => {
    for (const sender of ["main", "core"] as const) {
      for (const kind of ["request", "notification"] as const) {
        const names = CORE_METHOD_NAMES[sender][kind];
        expect(new Set(names).size).toBe(names.length);
        expect(names.length).toBeGreaterThan(0);
      }
    }
  });
});
