/** `/environment/*`: a paired computer of the person works here in a browser view. Admission of the account and the general
 * request checks happened before; here the ticket or the session decides, and a page of another origin is refused. */
import type { IncomingMessage, ServerResponse } from "node:http";
import type { RemoteEnvironmentAdmission, RemoteEnvironmentSession } from "../main/remote-environment-admission.js";
import type { TailnetShareActorId } from "../main/tailnet-pairing-share-store.js";

export const REMOTE_ENVIRONMENT_PATH = "/environment/";
const REMOTE_ENVIRONMENT_PAGE_TOKEN_HEADER = "x-ave-page";
const COOKIE_NAME = "__Host-ave_environment";
const SECRET = /^[A-Za-z0-9_-]{43}$/;

interface RemoteEnvironmentRequest {
  /** Below `/environment/`; empty for the page itself. */
  readonly path: string;
  readonly session: RemoteEnvironmentSession;
}

export interface RemoteEnvironmentIngress {
  readonly admission: RemoteEnvironmentAdmission;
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
  if (path === "") {
    if (req.method !== "GET" || !isOwnNavigation(req, origin)) return refuse(403, "same-origin-required");
  } else if (header(req, "sec-fetch-site") !== "same-origin" || ![undefined, origin].includes(header(req, "origin"))) {
    return refuse(403, "same-origin-required");
  }
  if (req.method !== "GET" && header(req, REMOTE_ENVIRONMENT_PAGE_TOKEN_HEADER) !== session.pageToken) return refuse(403, "page-token-required");
  assertIdentity();
  await ingress.answer(req, res, { path, session });
}
