import { CoreProtocolError, toCoreRpcError } from "./errors.js";
import { coreNotification, coreRequest } from "./framing.js";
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
    core.onFrame(({ kind, frame }) => {
      if (kind === "result") resolve(frame.result as Result);
      else if (kind === "error") reject(new Error(frame.error.message));
      else reject(new Error("Unexpected desktop reply"));
    });
    main.onFrame(async ({ kind, frame }) => {
      if (kind !== "request" || frame.method !== method) throw new Error("Unexpected desktop method");
      const { id } = frame;
      try {
        const result = await receive(frame.params as unknown as Params);
        main.send({ jsonrpc: "2.0", id, result });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const code = error instanceof CoreProtocolError ? error.code : "core-internal";
        main.send({ jsonrpc: "2.0", id, error: toCoreRpcError(code, message) });
      }
    });
    core.send(coreRequest("core", 1, method, params as CoreToMainRequests[K] extends { params: infer P } ? P : never));
  });
}
