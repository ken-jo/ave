/** `/environment/*`: a paired computer of the person works here in a browser view. Admission of the account and the general
 * request checks happened before; here the ticket or the session decides, and a page of another origin is refused. */
import type { IncomingMessage, ServerResponse } from "node:http";
import type { RemoteEnvironmentAdmission, RemoteEnvironmentSession } from "../main/remote-environment-admission.js";
import type { TailnetShareActorId } from "../main/tailnet-pairing-share-store.js";
import { REMOTE_PAGE_TOKEN_HEADER, REMOTE_PRESS_HEADER, REMOTE_PRESS_PATH } from "../shared/remote-environment-wire.js";

export const REMOTE_ENVIRONMENT_PATH = "/environment/";
const COOKIE_NAME = "__Host-ave_environment";
/** Pictures travel inside a message. */
const MAX_BODY_BYTES = 32 * 1024 * 1024;
const SECRET = /^[A-Za-z0-9_-]{43}$/;

export interface RemoteEnvironmentRequest {
  /** Below `/environment/`; empty for the page itself. */
  readonly path: string;
  readonly session: RemoteEnvironmentSession;
  /** What came with a POST. */
  readonly body: Buffer;
}

export interface RemoteEnvironmentIngress {
  readonly admission: RemoteEnvironmentAdmission;
  /** Refused without the person's consent here, and while this computer has no address to be opened at. */
  readonly ticket: (pairingId: string) => Promise<{ readonly ok: true; readonly ticket: string } | { readonly ok: false; readonly error: "needs-consent" | "unavailable" }>;
  /** The only origin the page may come from; null while Tailscale gives none. */
  readonly origin: () => string | null;
  readonly answer: (req: IncomingMessage, res: ServerResponse, request: RemoteEnvironmentRequest) => Promise<void>;
}

const header = (req: IncomingMessage, name: string) => {
  const value = req.headers[name];
  return typeof value === "string" ? value : undefined;
};

function cookieOf(req: IncomingMessage): string | null {
  const values = (header(req, "cookie") ?? "").split(";").map((part) => part.trim())
    .filter((part) => part.startsWith(`${COOKIE_NAME}=`)).map((part) => part.slice(COOKIE_NAME.length + 1));
  const [value] = values;
  return values.length === 1 && value !== undefined && SECRET.test(value) ? value : null;
}

async function readBody(req: IncomingMessage): Promise<Buffer | null> {
  const parts: Buffer[] = [];
  let size = 0;
  for await (const part of req as AsyncIterable<Buffer>) {
    size += part.length;
    if (size > MAX_BODY_BYTES) return null;
    parts.push(part);
  }
  return Buffer.concat(parts);
}

/** Typed address or link of this app: never a page of another site, never a frame. */
function isOwnNavigation(req: IncomingMessage, origin: string): boolean {
  const from = header(req, "sec-fetch-site");
  return (from === "none" || from === "same-origin") && header(req, "sec-fetch-mode") === "navigate"
    && header(req, "sec-fetch-dest") === "document" && [undefined, origin].includes(header(req, "origin"));
}

export async function routeRemoteEnvironment(req: IncomingMessage, res: ServerResponse, { url, actorId, ingress, assertIdentity, sendJson }: {
  readonly url: URL;
  readonly actorId: TailnetShareActorId;
  readonly ingress: RemoteEnvironmentIngress;
  readonly assertIdentity: () => void;
  readonly sendJson: (res: ServerResponse, status: number, payload: unknown) => void;
}): Promise<void> {
  const refuse = (status: number, error: string) => {
    req.resume();
    sendJson(res, status, { ok: false, error });
  };
  const origin = ingress.origin();
  if (origin === null) return refuse(503, "unavailable");
  const path = url.pathname.slice(REMOTE_ENVIRONMENT_PATH.length);
  if (path === "enter") {
    if (req.method !== "GET") return refuse(405, "method-not-allowed");
    if (!isOwnNavigation(req, origin)) return refuse(403, "same-origin-required");
    const ticket = url.searchParams.get("ticket") ?? "";
    const entered = SECRET.test(ticket) ? ingress.admission.enter(ticket, actorId) : null;
    if (!entered) return refuse(401, "ticket-not-valid");
    assertIdentity();
    res.writeHead(303, {
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      location: REMOTE_ENVIRONMENT_PATH,
      "set-cookie": `${COOKIE_NAME}=${entered.cookie}; Path=/; Secure; HttpOnly; SameSite=Strict`,
    }).end();
    return;
  }
  const cookie = cookieOf(req);
  const session = cookie === null ? null : ingress.admission.session(cookie, actorId);
  if (!session) return refuse(401, "environment-not-open");
  // From the main process of the other computer, which is no page: it has the cookie, and no page can send this header.
  const press = path === REMOTE_PRESS_PATH && req.method === "POST" && header(req, REMOTE_PRESS_HEADER) !== undefined && header(req, "sec-fetch-site") === "none";
  if (path === "") {
    if (req.method !== "GET" || !isOwnNavigation(req, origin)) return refuse(403, "same-origin-required");
  } else if (!press && (header(req, "sec-fetch-site") !== "same-origin" || ![undefined, origin].includes(header(req, "origin")))) {
    return refuse(403, "same-origin-required");
  }
  if (req.method !== "GET" && req.method !== "POST") return refuse(405, "method-not-allowed");
  if (req.method === "POST" && !press && header(req, REMOTE_PAGE_TOKEN_HEADER) !== session.pageToken) return refuse(403, "page-token-required");
  const body = await readBody(req);
  if (body === null) return refuse(413, "too-large");
  // The pairing may have ended, or another view taken over, while it arrived.
  if (cookie === null || ingress.admission.session(cookie, actorId) !== session) return refuse(401, "environment-not-open");
  assertIdentity();
  const stop = () => { res.destroy(); };
  const { ended } = session.environment;
  for (const signal of [ended, session.replaced]) signal.addEventListener("abort", stop, { once: true });
  res.once("close", () => { for (const signal of [ended, session.replaced]) signal.removeEventListener("abort", stop); });
  await ingress.answer(req, res, { path, session, body });
}
