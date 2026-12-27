import { fetch as undiciFetch, type Dispatcher } from "undici";
import { WIRE_BYTES_MAX } from "../plugins/isolation/host-api-wire.js";

async function prepareBufferedBody(input: string, init: RequestInit): Promise<RequestInit> {
  if (init.body === null || init.body === undefined) return init;
  // Buffer bodies before dispatch so the request-start hook and header write share a synchronous stack.
  const request = new Request(input, { ...init, duplex: "half" } as RequestInit);
  if (!request.body) return { ...init, headers: request.headers, body: null };
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let completed = false;
  const onAbort = () => { void reader.cancel(init.signal?.reason).catch(() => {}); };
  init.signal?.addEventListener("abort", onAbort, { once: true });
  try {
    for (;;) {
      if (init.signal?.aborted) throw init.signal.reason;
      const next = await reader.read();
      if (init.signal?.aborted) throw init.signal.reason;
      if (next.done) { completed = true; break; }
      total += next.value.byteLength;
      if (total > WIRE_BYTES_MAX) throw new TypeError("hostFetch body exceeds 16 MiB");
      chunks.push(next.value);
    }
  } finally {
    init.signal?.removeEventListener("abort", onAbort);
    if (!completed) void reader.cancel().catch(() => {});
  }
  const body = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { body.set(chunk, offset); offset += chunk.byteLength; }
  return { ...init, headers: request.headers, body };
}

/** Send one hop through `dispatcher`, running `beforeSend` when the HTTP stack starts the send. */
export async function sendWithDispatcherHandoff(
  dispatcher: Dispatcher,
  input: string,
  init: RequestInit,
  beforeSend: () => void,
): Promise<Response> {
  const bufferedInit = await prepareBufferedBody(input, init);
  // Runs after connection waits and before headers; retries invoke the hook again on the same dispatcher.
  const guardedDispatcher = dispatcher.compose((dispatch) => (options, handler) => {
    const guardedHandler = new Proxy(handler, {
      get(target, property) {
        if (property === "onRequestStart") return (controller: Parameters<NonNullable<typeof handler.onRequestStart>>[0], context: unknown) => {
          try { beforeSend(); } catch (error) {
            controller.abort(error instanceof Error ? error : new Error(String(error)));
            return;
          }
          target.onRequestStart?.(controller, context);
        };
        const value = Reflect.get(target, property, target) as unknown;
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    return dispatch(options, guardedHandler);
  });
  return undiciFetch(input, { ...bufferedInit, dispatcher: guardedDispatcher, redirect: "manual" } as Parameters<typeof undiciFetch>[1]) as unknown as Promise<Response>;
}
