// Both halves of the `initialize` exchange. A version mismatch on either side
// ends the channel with `protocol-version-mismatch`; nothing downgrades.
import { CoreProtocolError, toCoreRpcError } from "./errors.js";
import type { CoreRequestFrame, CoreRequestId, DecodedCoreFrame } from "./framing.js";
import type { JsonObject } from "./json.js";
import type { InitializeResult } from "./messages.js";
import type { CoreFrameChannel } from "./transport.js";
import { CORE_PROTOCOL_VERSION, assertCoreProtocolVersion } from "./version.js";

/**
 * Core side: answer one `initialize` request on `channel`.
 *
 * On a version mismatch the core answers the request with a
 * `protocol-version-mismatch` error, ends the channel and returns false; the
 * caller then exits. Otherwise it answers with what `accept` returns and
 * returns true. `accept` sees params only after the version matched.
 */
export function serveInitialize(
  channel: CoreFrameChannel,
  frame: CoreRequestFrame,
  accept: (params: JsonObject) => InitializeResult,
): boolean {
  if (frame.method !== "initialize") {
    throw new Error(`serveInitialize was handed '${frame.method}'`);
  }
  try {
    assertCoreProtocolVersion(frame.params.protocolVersion, "initialize protocolVersion");
  } catch (error) {
    if (!(error instanceof CoreProtocolError)) throw error;
    channel.send({ jsonrpc: "2.0", id: frame.id, error: toCoreRpcError(error.code, error.message) });
    channel.close({ code: error.code, message: error.message });
    return false;
  }
  const result = accept(frame.params);
  if (result.protocolVersion !== CORE_PROTOCOL_VERSION) {
    throw new Error(`initialize result names protocol ${result.protocolVersion}; this core speaks ${CORE_PROTOCOL_VERSION}`);
  }
  channel.send({ jsonrpc: "2.0", id: frame.id, result });
  return true;
}

/**
 * Main side: check the reply to the `initialize` request main sent as
 * `requestId`, and return its result.
 *
 * A reply to any other id, an error reply, or a result naming another
 * protocol version ends the channel and throws: `frame-malformed` for a reply
 * that does not answer the request, `protocol-version-mismatch` for a version
 * disagreement in either direction, otherwise the error the core answered.
 */
export function acceptInitializeReply(
  channel: CoreFrameChannel,
  requestId: CoreRequestId,
  reply: DecodedCoreFrame,
): JsonObject {
  const refuse = (error: CoreProtocolError): never => {
    channel.close({ code: error.code, message: error.message });
    throw error;
  };
  if (reply.kind !== "result" && reply.kind !== "error") {
    refuse(new CoreProtocolError("frame-malformed", `expected the initialize reply, got a ${reply.kind}`));
  }
  const answered = (reply as Extract<DecodedCoreFrame, { kind: "result" | "error" }>).frame.id;
  if (answered !== requestId) {
    refuse(new CoreProtocolError(
      "frame-malformed",
      `the initialize reply answers id ${JSON.stringify(answered)}, but initialize was sent as ${JSON.stringify(requestId)}`,
    ));
  }
  if (reply.kind === "error") {
    const { data, message } = reply.frame.error;
    refuse(new CoreProtocolError(data.code, `the core refused initialize: ${message}`));
  }
  const { result } = (reply as Extract<DecodedCoreFrame, { kind: "result" }>).frame;
  if (typeof result !== "object" || result === null || Array.isArray(result)) {
    return refuse(new CoreProtocolError("frame-malformed", "the initialize result is not an object"));
  }
  try {
    assertCoreProtocolVersion(result.protocolVersion, "initialize result protocolVersion");
  } catch (error) {
    if (!(error instanceof CoreProtocolError)) throw error;
    refuse(error);
  }
  return result;
}
