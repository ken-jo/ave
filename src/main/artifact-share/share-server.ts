/**
 * The HTTP server of one share. It listens on loopback only and holds one document in memory: there is no file access, no listing
 * and nothing else of this app behind it.
 */
import { randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { ArtifactShareMode } from "../../shared/artifact-share.js";
import type { SharedDocument } from "./share-input.js";
import { endedPage, framePage, numberPage, visitorLocale } from "./visitor-page.js";

const NUMBER_DIGITS = 6;
const MAX_WRONG_NUMBERS = 10;
const COOKIE_NAME = "__Secure-ave-share";
const MAX_CONNECTIONS = 64;
const MAX_HEADER_BYTES = 16 * 1024;
const MAX_FORM_BYTES = 1024;
const REQUEST_TIMEOUT_MS = 10_000;

const OWN_PAGE_CSP = "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-src 'self'; base-uri 'none'; frame-ancestors 'none'";

function documentCsp(allowScripts: boolean): string {
  return `sandbox${allowScripts ? " allow-scripts" : ""}; default-src 'none'; ${allowScripts ? "script-src 'unsafe-inline' 'unsafe-eval'; " : ""}`
    + "style-src 'unsafe-inline' data:; img-src data:; font-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'self'";
}

export interface ShareServer {
  readonly port: number;
  /** Only in a private share. */
  readonly number?: string;
  /** Requests are answered only for the public host, and only from this call until `endsAt`; null has no end of its own. Returns the link. */
  open(publicBaseUrl: string, endsAt: number | null): string;
  /** Refuses every request from now on but keeps the port, so that no other program can take it while the address still leads here. */
  refuseAll(): void;
  close(): Promise<void>;
}

interface ShareServerOptions {
  readonly mode: ArtifactShareMode;
  readonly document: SharedDocument;
  readonly onTooManyWrongNumbers: () => void;
}

function sameText(given: string, expected: string): boolean {
  const left = Buffer.from(given);
  const right = Buffer.from(expected);
  return left.length === right.length && timingSafeEqual(left, right);
}

function cookieOf(request: IncomingMessage): string | undefined {
  return request.headers.cookie?.split(";").map((pair) => pair.trim()).find((pair) => pair.startsWith(`${COOKIE_NAME}=`))?.slice(COOKIE_NAME.length + 1);
}

/** The form body, or null when it is larger than a number needs. */
async function readForm(request: IncomingMessage): Promise<URLSearchParams | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_FORM_BYTES) return null;
    chunks.push(chunk);
  }
  return new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
}

export async function startShareServer({ mode, document, onTooManyWrongNumbers }: ShareServerOptions): Promise<ShareServer> {
  const base = `/s/${randomBytes(24).toString("base64url")}/`;
  const number = mode === "private" ? randomInt(10 ** NUMBER_DIGITS).toString().padStart(NUMBER_DIGITS, "0") : undefined;
  const session = randomBytes(32).toString("base64url");
  let publicUrl: URL | null = null;
  let closesAt = 0;
  let wrongNumbers = 0;

  const send = (response: ServerResponse, status: number, body: string, headers: Record<string, string> = {}) => {
    response.writeHead(status, {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Length": Buffer.byteLength(body),
      "Content-Security-Policy": OWN_PAGE_CSP,
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
      "X-Robots-Tag": "noindex, nofollow",
      ...headers,
    });
    response.end(body);
  };
  const refuse = (response: ServerResponse, status: number, headers: Record<string, string> = {}) => send(response, status, "", { Connection: "close", ...headers });
  // A form post carries its origin only when the page that sent it has a referrer for its own site.
  const askNumber = (response: ServerResponse, request: IncomingMessage, status: number, problem?: "wrong" | "format") =>
    send(response, status, numberPage(visitorLocale(request.headers["accept-language"]), problem), { "Referrer-Policy": "same-origin" });

  const checkNumber = async (request: IncomingMessage, response: ServerResponse, expected: string, origin: string): Promise<void> => {
    if (request.headers.origin !== origin) return refuse(response, 403);
    const form = await readForm(request);
    if (form === null) return refuse(response, 413);
    const given = (form.get("n") ?? "").replace(/[\s-]/gu, "");
    if (wrongNumbers >= MAX_WRONG_NUMBERS) return send(response, 410, endedPage(visitorLocale(request.headers["accept-language"])));
    if (!/^\d{6}$/u.test(given)) return askNumber(response, request, 400, "format");
    if (sameText(given, expected)) {
      return send(response, 303, "", { Location: base, "Set-Cookie": `${COOKIE_NAME}=${session}; Path=${base}; HttpOnly; Secure; SameSite=Lax` });
    }
    wrongNumbers += 1;
    if (wrongNumbers < MAX_WRONG_NUMBERS) return askNumber(response, request, 403, "wrong");
    response.once("close", onTooManyWrongNumbers);
    send(response, 410, endedPage(visitorLocale(request.headers["accept-language"])), { Connection: "close" });
  };

  const answer = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    if (publicUrl === null || request.headers.host !== publicUrl.host) return refuse(response, 421);
    if (Date.now() >= closesAt) return refuse(response, 410);
    const page = request.url === base ? "shell" : request.url === `${base}page` ? "document" : null;
    if (page === null) return refuse(response, 404);
    const reading = request.method === "GET" || request.method === "HEAD";
    const takesNumber = page === "shell" && number !== undefined;
    if (!reading && !(takesNumber && request.method === "POST")) return refuse(response, 405, { Allow: takesNumber ? "GET, HEAD, POST" : "GET, HEAD" });
    if (!reading) return checkNumber(request, response, number as string, publicUrl.origin);
    if (wrongNumbers >= MAX_WRONG_NUMBERS) return refuse(response, 410);
    if (number !== undefined && !sameText(cookieOf(request) ?? "", session)) {
      return page === "shell" ? askNumber(response, request, 200) : refuse(response, 403);
    }
    if (page === "shell") return send(response, 200, framePage(visitorLocale(request.headers["accept-language"]), document.title, document.allowScripts));
    return send(response, 200, document.html, { "Content-Security-Policy": documentCsp(document.allowScripts) });
  };

  const server = createServer({ maxHeaderSize: MAX_HEADER_BYTES, headersTimeout: REQUEST_TIMEOUT_MS, requestTimeout: REQUEST_TIMEOUT_MS }, (request, response) => {
    answer(request, response).catch(() => response.destroy());
  });
  server.maxConnections = MAX_CONNECTIONS;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return {
    port: (server.address() as AddressInfo).port,
    ...(number === undefined ? {} : { number }),
    open(publicBaseUrl, endsAt) {
      closesAt = endsAt ?? Number.POSITIVE_INFINITY;
      publicUrl = new URL(publicBaseUrl);
      return `${publicUrl.origin}${base}`;
    },
    refuseAll() {
      closesAt = 0;
      server.closeIdleConnections();
    },
    close: () => new Promise((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    }),
  };
}
