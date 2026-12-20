// Coded failures of the core protocol, raised on either end of the channel.

/**
 * Every coded failure the core protocol names.
 *
 * - `frame-malformed`: received text is not one well-formed frame. The reader ends the channel.
 * - `payload-too-large`: a frame exceeds the frame cap. The writer refuses it; a reader that receives one ends the channel.
 * - `value-not-json`: a value the writer was asked to send would not survive JSON text unchanged.
 * - `protocol-version-mismatch`: the two ends speak different protocol versions. The core exits; there is no fallback.
 * - `method-unknown`: a frame names a method this direction does not carry, or carries it as the other kind.
 * - `channel-closed`: a send after either end closed the channel.
 * - `peer-lost`: the peer went away with this request pending.
 * - `timeout`: a request passed its `deadlineMs`.
 * - `cancelled`: the requester sent `$/cancelRequest`.
 * - `no-surface`: an approval card has no live window to land on.
 * - `presentation-unavailable`: main cannot present UI (unattended or windowless).
 * - `core-internal`: anything else the answering end threw. Deliberately opaque.
 */
export const CORE_PROTOCOL_ERROR_CODES = [
  "frame-malformed",
  "payload-too-large",
  "value-not-json",
  "protocol-version-mismatch",
  "method-unknown",
  "channel-closed",
  "peer-lost",
  "timeout",
  "cancelled",
  "no-surface",
  "presentation-unavailable",
  "core-internal",
] as const;

/** One of {@link CORE_PROTOCOL_ERROR_CODES}. */
export type CoreProtocolErrorCode = (typeof CORE_PROTOCOL_ERROR_CODES)[number];

/** JSON-RPC 2.0 reserved codes used where a generic client should understand the failure. */
export const JSON_RPC_INVALID_REQUEST = -32600;
export const JSON_RPC_METHOD_NOT_FOUND = -32601;
/** The first code of JSON-RPC's implementation-defined server-error range; `data.code` carries the identity. */
export const CORE_RPC_ERROR = -32000;

/**
 * A JSON-RPC `error` member.
 *
 * `data.code` is the identity. The numeric `code` is what a generic JSON-RPC
 * reader can see; nothing on either end branches on it.
 */
export interface CoreRpcError {
  readonly code: number;
  readonly message: string;
  readonly data: {
    readonly code: CoreProtocolErrorCode;
  };
}

/** A coded refusal raised by the protocol layer on either end. */
export class CoreProtocolError extends Error {
  readonly code: CoreProtocolErrorCode;

  constructor(code: CoreProtocolErrorCode, message: string) {
    super(`${code}: ${message}`);
    this.name = "CoreProtocolError";
    this.code = code;
  }
}

/** Put a coded failure on the wire. */
export function toCoreRpcError(code: CoreProtocolErrorCode, message: string): CoreRpcError {
  const numeric = code === "method-unknown" ? JSON_RPC_METHOD_NOT_FOUND
    : code === "frame-malformed" ? JSON_RPC_INVALID_REQUEST
    : CORE_RPC_ERROR;
  return { code: numeric, message, data: { code } };
}

export function isCoreProtocolErrorCode(value: unknown): value is CoreProtocolErrorCode {
  return typeof value === "string" && (CORE_PROTOCOL_ERROR_CODES as readonly string[]).includes(value);
}
