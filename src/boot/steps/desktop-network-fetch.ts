/** Use the desktop network stack for OS proxy resolution and trust-store support. */
import type { DesktopProxy } from "../desktop-proxy.js";
import { net, type Session } from "electron";
import { Readable } from "node:stream";
import type { BootHost } from "../host-runtime.js";
import { REDIRECT_STATUSES, type HostFetchTransport } from "../../main/host-fetch-guard.js";

/** The part of the proxy setting a request needs. */
export type RequestProxy = Pick<DesktopProxy, "attach" | "credentials" | "version" | "rejectRemembered">;

export function createDesktopNetworkFetch(proxy: RequestProxy): Pick<BootHost, "networkFetch" | "singleHopNetworkFetch"> {
  const electronNetFetch = net.fetch.bind(net);
  // The setting this session last signed in for, and the sign-in under way: parallel requests share it, so a wrong password is sent once.
  let signedIn: { version: number; withPassword: boolean } | undefined;
  let signingIn: Promise<void> | undefined;
  const createElectronFetch = (fetchImpl: typeof electronNetFetch): typeof fetch =>
    (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const normalizedInput = input instanceof URL ? input.toString() : input;
      const send = () => fetchImpl(normalizedInput as string | Request, { ...(init ?? {}), bypassCustomProtocolHandlers: true });
      if (!await proxy.credentials()) return send();
      // `net.fetch` never asks for a proxy password; it uses the one a request in this session signed in with.
      const { origin } = new URL(typeof normalizedInput === "string" ? normalizedInput : normalizedInput.url);
      const signInOnce = () => signingIn ??= (async () => {
        const { version } = proxy;
        const outcome = await signInToProxy(`${origin}/`, proxy);
        if (outcome !== "timed out") signedIn = { version, withPassword: outcome === "signed in" };
      })().finally(() => { signingIn = undefined; });
      const signal = init?.signal ?? (normalizedInput instanceof Request ? normalizedInput.signal : undefined);
      if (signedIn?.version !== proxy.version) await abortable(signInOnce(), signal);
      const sent = signedIn;
      const response = await send();
      const repeatable = init?.body === undefined || init.body === null || typeof init.body === "string";
      if (response.status !== 407) return response;
      // The session had signed in, so the refused request carried the password.
      if (sent?.withPassword && sent.version === proxy.version) {
        const refused = await proxy.rejectRemembered();
        if (refused) throw refused;
      }
      // The proxy asks for the first time. A body that was used up cannot be sent twice; the next request signs in.
      signedIn = undefined;
      if (!repeatable) return response;
      await abortable(signInOnce(), signal);
      return send();
    }) as typeof fetch;
  const networkFetch = createElectronFetch(electronNetFetch);

  return { networkFetch, singleHopNetworkFetch: createSingleHopFetch(proxy) };
}

const SIGN_IN_TIMEOUT_MS = 10_000;

/** Ends this caller's wait only; others may still wait for the same work. */
function abortable(work: Promise<void>, signal: AbortSignal | null | undefined): Promise<void> {
  if (!signal) return work;
  return new Promise((resolve, reject) => {
    const stop = () => reject(signal.reason);
    if (signal.aborted) return stop();
    signal.addEventListener("abort", stop, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
  });
}

/** One `HEAD` without a key. The session then remembers the proxy's password until the setting changes. */
export function signInToProxy(url: string, proxy: Pick<RequestProxy, "attach">, session?: Session): Promise<"signed in" | "not asked" | "timed out"> {
  return new Promise((settle, reject) => {
    let asked = false;
    const timer = setTimeout(() => { settle("timed out"); request.abort(); }, SIGN_IN_TIMEOUT_MS);
    const resolve = () => { clearTimeout(timer); settle(asked ? "signed in" : "not asked"); };
    const request = net.request({ url, method: "HEAD", redirect: "manual", bypassCustomProtocolHandlers: true, credentials: "omit", ...(session ? { session } : {}) });
    proxy.attach(request, (error) => { clearTimeout(timer); reject(error); request.abort(); }, () => { asked = true; });
    const done = () => { resolve(); request.abort(); };
    request.on("redirect", done);
    request.on("response", done);
    // Not the proxy's question: the request itself reports what is wrong.
    request.on("error", () => { asked = false; resolve(); });
    request.end();
  });
}

/** Return redirects without following them, regardless of init.redirect; callers recheck policy on every hop. */
function createSingleHopFetch(proxy: RequestProxy): HostFetchTransport {
  const send = async (input: Parameters<typeof fetch>[0], init: RequestInit = {}, beforeSend: () => void = () => {}): Promise<Response> => {
    const url =
      input instanceof URL ? input.toString()
      : typeof input === "string" ? input
      : input.url;
    const method = (init?.method ?? "GET").toUpperCase();
    return await new Promise<Response>((resolve, reject) => {
      // Settle once; aborting after a redirect can emit a later error.
      let settled = false;
      const settle = <T>(fn: (v: T) => void, value: T): void => {
        if (settled) return;
        settled = true;
        fn(value);
      };
      const request = net.request({
        url, method, redirect: "manual", bypassCustomProtocolHandlers: true,
        // Public data downloads must not inherit cached session authentication.
        ...(init.credentials === "omit" ? { credentials: "omit" as const } : {}),
      });
      proxy.attach(request, (error) => { settle(reject, error); request.abort(); });
      let handoffStarted = false;
      const handoff = (sendHeaders: () => void): void => {
        try {
          if (!handoffStarted) { beforeSend(); handoffStarted = true; }
          sendHeaders();
        } catch (error) {
          request.abort();
          throw error;
        }
      };
      const requestHeaders = new Headers((init?.headers as HeadersInit | undefined) ?? {});
      requestHeaders.forEach((value, key) => request.setHeader(key, value));
      const signal = init?.signal ?? undefined;
      const onAbort = (): void => {
        request.abort();
        settle(reject, new DOMException("This operation was aborted", "AbortError"));
      };
      if (signal) {
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
      }
      request.on("redirect", (statusCode, _method, redirectUrl, responseHeaders) => {
        // Expose the resolved redirect location and original headers, then cancel the hop.
        request.abort();
        const headers = new Headers();
        for (const [key, value] of Object.entries(responseHeaders)) {
          for (const item of Array.isArray(value) ? value : [value]) headers.append(key, item);
        }
        headers.set("location", redirectUrl);
        settle(resolve, new Response(null, { status: statusCode, headers }));
      });
      request.on("response", (response) => {
        const headers = new Headers();
        for (const [key, value] of Object.entries(response.headers)) {
          for (const item of Array.isArray(value) ? value : [value]) headers.append(key, item);
        }
        const status = response.statusCode;
        // HEAD and null-body statuses carry no body; some 3xx responses arrive without a redirect event.
        const bodyless =
          status === 204 || status === 205 || status === 304 || method === "HEAD"
          || REDIRECT_STATUSES.has(status);
        const body = bodyless
          ? null
          : (Readable.toWeb(response as unknown as Readable) as ReadableStream<Uint8Array>);
        settle(
          resolve,
          new Response(body, {
            status,
            statusText: response.statusMessage ?? "",
            headers,
          }),
        );
      });
      request.on("error", (error) => settle(reject, error));
      const body = init?.body ?? null;
      if (body === null) {
        handoff(() => request.end());
      } else if (typeof body === "string") {
        handoff(() => request.end(Buffer.from(body)));
      } else if (body instanceof Uint8Array) {
        handoff(() => request.end(Buffer.from(body)));
      } else if (body instanceof ArrayBuffer) {
        handoff(() => request.end(Buffer.from(body)));
      } else if (body instanceof URLSearchParams) {
        requestHeaders.has("content-type")
          || request.setHeader("content-type", "application/x-www-form-urlencoded;charset=UTF-8");
        handoff(() => request.end(Buffer.from(body.toString())));
      } else if (typeof (body as ReadableStream).getReader === "function") {
        void (async () => {
          const reader = (body as ReadableStream<Uint8Array>).getReader();
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            handoff(() => request.write(Buffer.from(value)));
          }
          handoff(() => request.end());
        })().catch((error: unknown) => {
          request.abort();
          settle(reject, error instanceof Error ? error : new Error(String(error)));
        });
      } else {
        // Reject FormData and Blob bodies because this transport does not assemble multipart data.
        request.abort();
        settle(
          reject,
          new TypeError("hostFetch transport: unsupported body type (use string/bytes/stream)"),
        );
      }
    });
  };
  const fetchImpl = ((input, init) => send(input, init)) as HostFetchTransport;
  fetchImpl.sendWithHandoff = (input, init, beforeSend) => send(input, init, beforeSend);
  return fetchImpl;
}
