import { CoreProtocolError, toCoreRpcError } from "./errors.js";
import { coreNotification, coreRequest, prepareLoopbackMessage, type CoreOutboundFrame, type DecodedCoreFrame } from "./framing.js";
import { LoopbackTransport } from "./loopback-transport.js";
import type { CoreNotificationsFrom, CoreSender, CoreToMainRequests } from "./methods.js";
import { CoreFrameChannel } from "./transport.js";

/** One typed subscription. Only the serialized payload reaches the listener. */
export function loopbackNotice<S extends CoreSender, K extends keyof CoreNotificationsFrom<S> & string>(
  sender: S, method: K, receive: (params: CoreNotificationsFrom<S>[K]) => void,
) {
  const [out, incoming] = LoopbackTransport.pair();
  const writer = new CoreFrameChannel(out, sender);
  const reader = new CoreFrameChannel(incoming, sender === "main" ? "core" : "main");
  reader.onFrame(({ kind, frame }) => {
    if (kind !== "notification" || frame.method !== method) throw new Error("Unexpected notification");
    receive(frame.params as CoreNotificationsFrom<S>[K]);
  });
  return (params: CoreNotificationsFrom<S>[K]) => writer.send(coreNotification(sender, method, params));
}

// Keep one physical frame in flight. Dispatch on receipt so a small call still takes one queue hop.
function transfer(
  writer: LoopbackTransport, reader: CoreFrameChannel, from: CoreSender, message: CoreOutboundFrame,
  deliver: (message: DecodedCoreFrame) => void, reject: (error: unknown) => void,
): void {
  let prepared: ReturnType<typeof prepareLoopbackMessage> | undefined = prepareLoopbackMessage(message, from);
  reader.onFrame(part => {
    try {
      if (!prepared) throw new Error("Unexpected extra desktop frame");
      const next = prepared.accept(part);
      if (typeof next === "string") writer.send(next);
      else {
        prepared = undefined;
        deliver(next);
      }
    } catch (error) {
      reject(error);
    }
  });
  writer.send(prepared.first);
}

const ERROR_MAX_CHARS = 4096;

/** Each call has its own reply channel, including concurrent invocations of the same method. */
export function loopbackRequest<K extends keyof CoreToMainRequests>(
  method: K,
  receive: (params: CoreToMainRequests[K]["params"]) => CoreToMainRequests[K]["result"] | Promise<CoreToMainRequests[K]["result"]>,
) {
  type Params = CoreToMainRequests[K]["params"];
  type Result = CoreToMainRequests[K]["result"];
  return (params: Params) => new Promise<Result>((resolve, reject) => {
    const [out, incoming] = LoopbackTransport.pair();
    const core = new CoreFrameChannel(out, "core");
    const main = new CoreFrameChannel(incoming, "main");
    core.onClose(reason => reject(new CoreProtocolError("peer-lost", reason.message)));
    const handleReply = ({ kind, frame }: DecodedCoreFrame) => {
      if (kind === "result" && frame.id === 1) resolve(frame.result as Result);
      else if (kind === "error" && frame.id === 1) reject(new Error(frame.error.message));
      else reject(new Error("Unexpected desktop reply"));
    };
    const answer = async ({ kind, frame }: DecodedCoreFrame) => {
      if (kind !== "request" || frame.method !== method || frame.id !== 1) throw new Error("Unexpected desktop method");
      const { id } = frame;
      let reply: CoreOutboundFrame;
      try {
        const result = await receive(frame.params as unknown as Params);
        reply = { jsonrpc: "2.0", id, result };
      } catch (error) {
        const code = error instanceof CoreProtocolError ? error.code : "core-internal";
        const detail = error instanceof Error ? error.message : error;
        reply = { jsonrpc: "2.0", id, error: toCoreRpcError(code, String(detail).slice(0, ERROR_MAX_CHARS)) };
      }
      transfer(incoming, core, "main", reply, handleReply, reject);
    };
    const request = coreRequest("core", 1, method, params as CoreToMainRequests[K] extends { params: infer P } ? P : never);
    transfer(out, main, "core", request, frame => { void answer(frame).catch(reject); }, reject);
  });
}
