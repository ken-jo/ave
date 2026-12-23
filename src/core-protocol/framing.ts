// JSON-RPC 2.0 framing for the core protocol.
//
// A frame is one JSON-RPC message serialized once to JSON text with no raw
// line breaks, so the same text works as a message-port string and as one
// NDJSON line on a stdio pipe. "Line break" includes U+2028 and U+2029:
// JSON.stringify emits them raw, and line readers such as Node readline and
// Python's str.splitlines split on them, so the encoder escapes them and the
// decoder refuses them raw. Both ends apply the same envelope rules: the
// writer refuses what the reader would refuse, and the reader ends the channel
// on anything else, because main and core ship in one bundle and a malformed
// frame can only mean the two ends disagree about the wire.
import {
  CoreProtocolError,
  isCoreProtocolErrorCode,
  type CoreRpcError,
} from "./errors.js";
import { isJsonObject, nonJsonValueReason, type JsonObject, type JsonValue } from "./json.js";
import {
  CORE_METHOD_NAMES,
  type CoreNotificationsFrom,
  type CoreRequestsFrom,
  type CoreSender,
} from "./methods.js";

/**
 * The largest frame either end accepts, in UTF-8 bytes of its JSON text.
 *
 * Large binary never rides in a frame (it crosses as an artifact reference),
 * and small binary is base64; this bounds what remains: transcripts, settings
 * snapshots and bounded event replays.
 */
export const CORE_FRAME_BYTES_MAX = 16 * 1024 * 1024;

/** A JSON-RPC request id: a non-empty string or a safe integer. Never null, never fractional. */
export type CoreRequestId = string | number;

export interface CoreRequestFrame {
  readonly jsonrpc: "2.0";
  readonly id: CoreRequestId;
  readonly method: string;
  readonly params: JsonObject;
}

export interface CoreNotificationFrame {
  readonly jsonrpc: "2.0";
  readonly method: string;
  readonly params: JsonObject;
}

export interface CoreResultFrame {
  readonly jsonrpc: "2.0";
  readonly id: CoreRequestId;
  /** `null` for a method without a result: JSON-RPC requires the member and JSON has no `undefined`. */
  readonly result: JsonValue;
}

export interface CoreErrorFrame {
  readonly jsonrpc: "2.0";
  readonly id: CoreRequestId;
  readonly error: CoreRpcError;
}

/** A frame as the decoder returns it, tagged with its kind. */
export type DecodedCoreFrame =
  | { readonly kind: "request"; readonly frame: CoreRequestFrame }
  | { readonly kind: "notification"; readonly frame: CoreNotificationFrame }
  | { readonly kind: "result"; readonly frame: CoreResultFrame }
  | { readonly kind: "error"; readonly frame: CoreErrorFrame };

/**
 * A frame a writer hands to {@link encodeFrame}. Params are typed per method by
 * the builders below; the encoder re-checks every value at runtime.
 */
export type CoreOutboundFrame =
  | { readonly jsonrpc: "2.0"; readonly id: CoreRequestId; readonly method: string; readonly params: object }
  | { readonly jsonrpc: "2.0"; readonly method: string; readonly params: object }
  | { readonly jsonrpc: "2.0"; readonly id: CoreRequestId; readonly result: unknown }
  | { readonly jsonrpc: "2.0"; readonly id: CoreRequestId; readonly error: CoreRpcError };

/** Build a request `sender` may send. */
export function coreRequest<S extends CoreSender, K extends keyof CoreRequestsFrom<S> & string>(
  _sender: S,
  id: CoreRequestId,
  method: K,
  params: CoreRequestsFrom<S>[K] extends { params: infer P } ? P : never,
): CoreOutboundFrame {
  return { jsonrpc: "2.0", id, method, params: params as object };
}

/** Build a notification `sender` may send. */
export function coreNotification<S extends CoreSender, K extends keyof CoreNotificationsFrom<S> & string>(
  _sender: S,
  method: K,
  params: CoreNotificationsFrom<S>[K],
): CoreOutboundFrame {
  return { jsonrpc: "2.0", method, params: params as object };
}

/** UTF-8 byte length of a string, counted without allocating an encoded copy. ASCII, most of any frame, is one byte a unit. */
export function utf8ByteLength(text: string): number {
  let bytes = text.length;
  for (const { 0: run } of text.matchAll(/[^\0-\x7f]+/g)) {
    for (let index = 0; index < run.length; index += 1) {
      const unit = run.charCodeAt(index);
      if (unit < 0x800) {
        bytes += 1;
      } else {
        // A surrogate pair is four bytes for two units. A lone surrogate is U+FFFD, three bytes.
        bytes += 2;
        if (unit >= 0xd800 && unit <= 0xdbff && (run.charCodeAt(index + 1) & 0xfc00) === 0xdc00) index += 1;
      }
    }
  }
  return bytes;
}

function malformed(message: string): never {
  throw new CoreProtocolError("frame-malformed", message);
}

const ENVELOPE_MEMBERS = new Set(["jsonrpc", "id", "method", "params", "result", "error"]);

function assertRequestId(id: unknown): asserts id is CoreRequestId {
  if (typeof id === "string") {
    if (id.length === 0) malformed("id is an empty string");
    return;
  }
  if (typeof id === "number") {
    if (!Number.isSafeInteger(id)) malformed(`id ${id} is not a safe integer`);
    return;
  }
  malformed(`id must be a string or an integer, not ${id === null ? "null" : typeof id}`);
}

function assertRpcError(error: unknown): asserts error is CoreRpcError {
  if (!isJsonObject(error)) malformed("error is not an object");
  for (const key of Object.keys(error)) {
    if (key !== "code" && key !== "message" && key !== "data") malformed(`error has unknown member '${key}'`);
  }
  if (typeof error.code !== "number" || !Number.isSafeInteger(error.code)) malformed("error.code is not an integer");
  if (typeof error.message !== "string") malformed("error.message is not a string");
  const data = error.data;
  if (!isJsonObject(data)) malformed("error.data is missing; it carries the error's identity");
  for (const key of Object.keys(data)) {
    if (key !== "code") malformed(`error.data has unknown member '${key}'`);
  }
  if (!isCoreProtocolErrorCode(data.code)) malformed(`error.data.code ${JSON.stringify(data.code)} is not a core protocol error code`);
}

/**
 * Check a parsed value against the envelope rules and classify it.
 * `from` is the end that wrote it: a request or notification must name a
 * method that direction carries, as that kind.
 */
function classifyFrame(value: unknown, from: CoreSender): DecodedCoreFrame {
  if (Array.isArray(value)) malformed("batches are not part of the core protocol");
  if (!isJsonObject(value)) malformed("a frame must be a JSON object");
  for (const key of Object.keys(value)) {
    if (!ENVELOPE_MEMBERS.has(key)) malformed(`unknown member '${key}'`);
  }
  if (!("jsonrpc" in value)) malformed("jsonrpc is missing");
  if (value.jsonrpc !== "2.0") malformed(`jsonrpc is ${JSON.stringify(value.jsonrpc)}, not "2.0"`);

  if ("method" in value) {
    const { method } = value;
    if (typeof method !== "string" || method.length === 0) malformed("method is not a non-empty string");
    if ("result" in value || "error" in value) malformed(`'${method}' carries a reply member`);
    if (!("params" in value)) malformed(`'${method}' has no params; every core method takes a params object`);
    if (!isJsonObject(value.params)) malformed(`'${method}' params must be an object`);
    const names = CORE_METHOD_NAMES[from];
    if ("id" in value) {
      assertRequestId(value.id);
      if (!names.request.includes(method)) {
        throw new CoreProtocolError("method-unknown", `'${method}' is not a request ${from} sends`);
      }
      return { kind: "request", frame: value as unknown as CoreRequestFrame };
    }
    if (!names.notification.includes(method)) {
      throw new CoreProtocolError("method-unknown", `'${method}' is not a notification ${from} sends`);
    }
    return { kind: "notification", frame: value as unknown as CoreNotificationFrame };
  }

  if ("params" in value) malformed("params without a method");
  if (!("id" in value)) malformed("a frame without a method must be a reply with an id");
  assertRequestId(value.id);
  const hasResult = "result" in value;
  const hasError = "error" in value;
  if (hasResult === hasError) malformed("a reply carries exactly one of result and error");
  if (hasError) {
    assertRpcError(value.error);
    return { kind: "error", frame: value as unknown as CoreErrorFrame };
  }
  return { kind: "result", frame: value as unknown as CoreResultFrame };
}

function serializeMessage(frame: CoreOutboundFrame, from: CoreSender): string {
  const reason = nonJsonValueReason(frame, "frame");
  if (reason) throw new CoreProtocolError("value-not-json", reason);
  classifyFrame(frame, from);
  // Inside JSON text these two can only occur within strings, where the escape is equivalent.
  return JSON.stringify(frame).replace(/\u2028/gu, "\\u2028").replace(/\u2029/gu, "\\u2029");
}

/**
 * Serialize a frame `from` writes. Throws `value-not-json` for a value JSON
 * text would change, `frame-malformed` for an envelope the reader would
 * refuse, and `payload-too-large` past {@link CORE_FRAME_BYTES_MAX}.
 */
export function encodeFrame(frame: CoreOutboundFrame, from: CoreSender): string {
  const text = serializeMessage(frame, from);
  const bytes = utf8ByteLength(text);
  if (bytes > CORE_FRAME_BYTES_MAX) {
    throw new CoreProtocolError(
      "payload-too-large",
      `frame is ${bytes} bytes; the cap is ${CORE_FRAME_BYTES_MAX}. Send large payloads as artifact references`,
    );
  }
  return text;
}

/**
 * Parse one frame `from` wrote. Every failure throws a {@link CoreProtocolError};
 * the reader ends the channel on it.
 */
export function decodeFrame(text: unknown, from: CoreSender): DecodedCoreFrame {
  if (typeof text !== "string") malformed(`a frame is JSON text, not ${typeof text}`);
  const bytes = utf8ByteLength(text);
  if (bytes > CORE_FRAME_BYTES_MAX) {
    throw new CoreProtocolError("payload-too-large", `received a ${bytes}-byte frame; the cap is ${CORE_FRAME_BYTES_MAX}`);
  }
  return parseMessage(text, from);
}

function parseMessage(text: string, from: CoreSender): DecodedCoreFrame {
  if (/[\n\r\u2028\u2029]/u.test(text)) malformed("a frame contains a raw line break (LF, CR, U+2028 or U+2029)");
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    // JSON.parse without a reviver throws only SyntaxError.
    malformed(`not JSON: ${(error as SyntaxError).message}`);
  }
  return classifyFrame(parsed, from);
}

// Reserve ample room for the envelope even if every UTF-16 unit expands to a six-byte JSON escape.
const CHUNK_UNITS = Math.floor(CORE_FRAME_BYTES_MAX / 8);

/**
 * A private loopback pair knows the exact size before delivery. Never allocate from a peer-supplied length.
 * In-process delivery assumes no lost or corrupted fragments, so a process transport must revisit deadlines and integrity checks.
 */
export function prepareLoopbackMessage(frame: CoreOutboundFrame, from: CoreSender, maxBytes = Infinity) {
  const text = serializeMessage(frame, from);
  const bytes = utf8ByteLength(text);
  if (bytes > maxBytes) throw new CoreProtocolError("payload-too-large", "Loopback message exceeds its byte limit");
  if (bytes <= CORE_FRAME_BYTES_MAX) {
    return { first: text, next: () => undefined, accept: (part: DecodedCoreFrame) => part };
  }

  let offset = 0;
  const parts: string[] = [];
  const chunkAt = (start: number) => encodeFrame(coreNotification(from, "$/chunk", {
    offset: start, text: text.slice(start, start + CHUNK_UNITS),
  }), from);
  let sent = CHUNK_UNITS;
  return {
    first: chunkAt(0),
    next() {
      if (sent >= text.length) return undefined;
      const part = chunkAt(sent);
      sent += CHUNK_UNITS;
      return part;
    },
    accept(part: DecodedCoreFrame): DecodedCoreFrame | undefined {
      if (part.kind !== "notification" || part.frame.method !== "$/chunk") malformed("Expected a message fragment");
      const chunk = part.frame.params;
      if (chunk.offset !== offset || typeof chunk.text !== "string" ||
          chunk.text.length !== Math.min(text.length - offset, CHUNK_UNITS)) malformed("Unexpected message fragment");
      parts.push(chunk.text);
      offset += chunk.text.length;
      if (offset < text.length) return undefined;
      return parseMessage(parts.join(""), from);
    },
  };
}
