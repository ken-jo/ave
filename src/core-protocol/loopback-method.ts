import { CoreProtocolError, toCoreRpcError } from "./errors.js";
import { CORE_FRAME_BYTES_MAX, coreNotification, coreRequest, utf8ByteLength, prepareLoopbackMessage, type CoreOutboundFrame, type DecodedCoreFrame } from "./framing.js";
import { LoopbackTransport } from "./loopback-transport.js";
import type { CoreNotificationsFrom, CoreSender, CoreRequestsFrom } from "./methods.js";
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

type ParamsOf<T> = T extends { params: infer P } ? P : never;
type ResultOf<T> = T extends { result: infer R } ? R : never;
/** What the asker is asked again while main works: the request itself, or one page its effect would load. */
export interface EffectQuestion { url: string; popup?: true }
type Admit = (question?: EffectQuestion, signal?: AbortSignal) => void | Promise<void>;

const ERROR_MAX_CHARS = 4096;
let requestId = 0;

/** One lifetime for private calls in both directions. A closed peer cannot be reused. */
export function createLoopbackCalls(bounded = true, logFrame?: (method: string, bytes: number) => void) {
  const lifetime = new AbortController();

  function request<S extends CoreSender, K extends keyof CoreRequestsFrom<S> & string>(
    from: S,
    method: K,
    receive: (params: ParamsOf<CoreRequestsFrom<S>[K]>, signal: AbortSignal, check: (question?: EffectQuestion, signal?: AbortSignal) => Promise<void>) =>
      ResultOf<CoreRequestsFrom<S>[K]> | Promise<ResultOf<CoreRequestsFrom<S>[K]>>,
    /** The receiver sees a cancelled signal and still answers, for work whose own cleanup decides the result. */
    options?: { settleAfterCancel: true },
  ) {
    const settles = options?.settleAfterCancel === true;
    type Params = ParamsOf<CoreRequestsFrom<S>[K]>;
    type Result = ResultOf<CoreRequestsFrom<S>[K]>;
    return (params: Params, signal?: AbortSignal, admit?: Admit) => new Promise<Result>((resolve, reject) => {
      const { deadlineMs } = params as { deadlineMs: number };
      if (!Number.isSafeInteger(deadlineMs) || deadlineMs <= 0) {
        reject(new CoreProtocolError("timeout", method));
        return;
      }
      lifetime.signal.throwIfAborted();
      const id = ++requestId;
      const startedAt = performance.now();
      const remaining = () => deadlineMs - (performance.now() - startedAt);
      const to = from === "core" ? "main" : "core";
      const [out, incoming] = LoopbackTransport.pair();
      const caller = new CoreFrameChannel(out, from);
      const handler = new CoreFrameChannel(incoming, to);
      const abort = new AbortController();
      const local = signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal;
      const active = AbortSignal.any([local, abort.signal]);
      let timer: ReturnType<typeof setTimeout> | undefined;
      let settled = false;

      function finish(error?: unknown, result?: Result) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        local.removeEventListener("abort", cancel);
        caller.close({ code: "closed", message: method });
        if (error !== undefined) reject(error);
        else resolve(result as Result);
      }

      function stop(error: CoreProtocolError, waitForReply = false) {
        abort.abort(error);
        try { caller.send(coreNotification(from, "$/cancelRequest", { id })); }
        catch { /* The peer already closed. */ }
        if (!waitForReply) finish(error);
      }

      function cancel() {
        stop(lifetime.signal.aborted ? lifetime.signal.reason : new CoreProtocolError("cancelled", method),
          settles && !lifetime.signal.aborted);
      }

      function startTransfer(writer: LoopbackTransport, sender: CoreSender, message: CoreOutboundFrame) {
        const prepared = prepareLoopbackMessage(message, sender, bounded ? CORE_FRAME_BYTES_MAX : undefined);
        // A broken log sink must not fail the call it describes.
        try { logFrame?.(method, utf8ByteLength(prepared.first)); } catch { /* Nowhere left to report it. */ }
        writer.send(prepared.first);
        if (method === "notify/show") {
          for (let next = prepared.next(); next !== undefined; next = prepared.next()) writer.send(next);
        }
        return (part: DecodedCoreFrame) => {
          const received = prepared.accept(part);
          if (!received && method !== "notify/show") {
            const next = prepared.next();
            if (next !== undefined) writer.send(next);
          }
          return received;
        };
      }

      let readRequest: ReturnType<typeof startTransfer> | undefined;
      let readReply: ReturnType<typeof startTransfer> | undefined;
      const unexpected = () => new CoreProtocolError("frame-malformed", method);
      const recheck = request("main", "effect/check", async ({ requestId, question }, signal) => {
        if (requestId !== id || settled || !admit) throw unexpected();
        await admit(question, signal);
        active.throwIfAborted();
        return null;
      });
      const check = async (question?: EffectQuestion, signal?: AbortSignal) => {
        active.throwIfAborted();
        if (from !== "core" || !admit) throw unexpected();
        await recheck({ requestId: id, deadlineMs: Math.max(0, Math.floor(remaining())), ...(question && { question }) },
          signal ? AbortSignal.any([active, signal]) : active);
        active.throwIfAborted();
      };
      async function answer(params: Params) {
        let reply: CoreOutboundFrame;
        try {
          const result = await receive(params, active, check);
          reply = { jsonrpc: "2.0", id, result };
        } catch (error) {
          const code = error instanceof CoreProtocolError ? error.code : "core-internal";
          const detail = error instanceof Error ? error.message : error;
          reply = { jsonrpc: "2.0", id, error: toCoreRpcError(code, String(detail).slice(0, ERROR_MAX_CHARS)) };
        }
        if (!settled) readReply = startTransfer(incoming, to, reply);
      }

      handler.onFrame(part => {
        try {
          if (part.kind === "notification" && part.frame.method === "$/cancelRequest") {
            if (part.frame.params.id !== id) throw unexpected();
            abort.abort(new CoreProtocolError("cancelled", method));
            return;
          }
          if (settled) return;
          const message = readRequest?.(part);
          if (!readRequest) throw unexpected();
          if (!message) return;
          readRequest = undefined;
          if (message.kind !== "request" || message.frame.method !== method || message.frame.id !== id) throw unexpected();
          if (local.aborted && !settles) return cancel();
          if (remaining() <= 0) return stop(new CoreProtocolError("timeout", method));
          void answer(message.frame.params as unknown as Params).catch(finish);
        } catch (error) { finish(error); }
      });
      caller.onFrame(part => {
        try {
          if (settled) return;
          const message = readReply?.(part);
          if (!readReply) throw unexpected();
          if (!message) return;
          if (remaining() <= 0) return stop(new CoreProtocolError("timeout", method));
          if (local.aborted && !settles) return cancel();
          if ((message.kind !== "result" && message.kind !== "error") || message.frame.id !== id) throw unexpected();
          if (message.kind === "result") finish(undefined, message.frame.result as Result);
          else finish(new Error(message.frame.error.message));
        } catch (error) { finish(error); }
      });
      const peerClosed = () => {
        const error = new CoreProtocolError("peer-lost", method);
        if (!settled) abort.abort(error);
        finish(error);
      };
      handler.onClose(peerClosed);
      caller.onClose(peerClosed);
      if (local.aborted && !settles) return cancel();
      try {
        readRequest = startTransfer(out, from, coreRequest(from, id, method, params as CoreRequestsFrom<S>[K] extends { params: infer P } ? P : never));
      } catch (error) {
        finish(error);
        return;
      }
      if (local.aborted) cancel();
      else local.addEventListener("abort", cancel, { once: true });
      if (deadlineMs <= 0x7fff_ffff) timer = setTimeout(() => stop(new CoreProtocolError("timeout", method)), deadlineMs);
    });
  }

  return {
    request,
    signal: lifetime.signal,
    close(side: CoreSender) { lifetime.abort(new CoreProtocolError("peer-lost", side)); },
  };
}

export const loopbackRequest = createLoopbackCalls(false).request;
