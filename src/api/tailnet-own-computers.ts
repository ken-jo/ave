/** `/tailnet/v4/peers/*`: pairing requests of the owner's other computers, and what a paired one may ask. Admission (owner
 * account, native client, general rate limit) happened before; a pairing request needs nothing more, everything else its key. */
import type { IncomingMessage, ServerResponse } from "node:http";
import type { OwnComputerReceiver } from "../main/own-computer-receiver.js";
import type { TailnetShareActorId } from "../main/tailnet-pairing-share-store.js";
import type { AnswerPaired } from "../main/own-computer-tailscale-way.js";
import { A2A_PROTOCOL_VERSION, A2A_VERSION_HEADER } from "../shared/a2a-wire.js";
import type { RemoteEnvironmentIngress } from "./tailnet-remote-environment.js";
import { isRecord } from "../shared/is-record.js";

export const OWN_COMPUTER_PATH = "/tailnet/v4/peers/";
export const OWN_COMPUTER_MAX_BODY_BYTES = 4 * 1024;

const STATUS_OF = { "bad-request": 400, "unknown-computer": 403, gone: 404, busy: 409, "too-many-requests": 429, unavailable: 503, "needs-consent": 403 } as const;
const BEARER = /^Bearer ([A-Za-z0-9_-]{43})$/;

/** `/a2a/<folder id>`: the jobs behind it know nothing about HTTP or Tailscale. */
export const OWN_COMPUTER_JOB_PATH = "/a2a/";
export const OWN_COMPUTER_JOB_MAX_BODY_BYTES = 60 * 1024;

export async function routeOwnComputerJob(
  req: IncomingMessage,
  res: ServerResponse,
  { path, body, actorId, receiver, answer, assertIdentity, sendJson }: {
    readonly path: string;
    readonly body: unknown;
    readonly actorId: TailnetShareActorId;
    readonly receiver: OwnComputerReceiver;
    readonly answer: AnswerPaired;
    readonly assertIdentity: () => void;
    readonly sendJson: (res: ServerResponse, status: number, payload: unknown) => void;
  },
): Promise<void> {
  const pairingId = pairedId(req, receiver, actorId);
  if (pairingId === null) return sendJson(res, 401, { ok: false, error: "computer-not-paired" });
  if (req.headers[A2A_VERSION_HEADER] !== A2A_PROTOCOL_VERSION) return sendJson(res, 400, { ok: false, error: "a2a-version-not-supported" });
  assertIdentity();
  const reply = await answer(pairingId, { method: req.method === "GET" ? "GET" : "POST", path, body });
  res.setHeader(A2A_VERSION_HEADER, A2A_PROTOCOL_VERSION);
  sendJson(res, reply.status, reply.body);
}

function pairedId(req: IncomingMessage, receiver: OwnComputerReceiver, actorId: TailnetShareActorId): string | null {
  const key = BEARER.exec(req.headers.authorization ?? "")?.[1];
  return key === undefined ? null : receiver.authenticate(key, actorId);
}

export async function routeOwnComputer(
  req: IncomingMessage,
  res: ServerResponse,
  { path, body, actorId, receiver, environmentTicket, assertIdentity, sendJson }: {
    readonly path: string;
    readonly body: unknown;
    readonly actorId: TailnetShareActorId;
    readonly receiver: OwnComputerReceiver;
    /** Absent while this computer cannot be opened as a work environment. */
    readonly environmentTicket?: RemoteEnvironmentIngress["ticket"];
    readonly assertIdentity: () => void;
    readonly sendJson: (res: ServerResponse, status: number, payload: unknown) => void;
  },
): Promise<void> {
  const accept = (payload: object) => {
    assertIdentity();
    sendJson(res, 200, { ok: true, ...payload });
  };
  const answer = (result: { readonly ok: true } | { readonly ok: false; readonly error: keyof typeof STATUS_OF }) => {
    if (result.ok) accept(result);
    else sendJson(res, STATUS_OF[result.error], result);
  };
  if (!isRecord(body)) return answer({ ok: false, error: "bad-request" });
  const action = path.slice(OWN_COMPUTER_PATH.length);
  switch (action) {
    case "request": return answer(await receiver.request(body, actorId));
    case "confirm": return answer(receiver.confirm(body.id, body.nonce, actorId));
    case "status": return answer(receiver.status(body.id, actorId));
    case "withdraw": receiver.withdraw(body.id, actorId); return accept({});
  }
  const refuse = () => sendJson(res, 401, { ok: false, error: "computer-not-paired" });
  const pairingId = pairedId(req, receiver, actorId);
  if (pairingId === null) return refuse();
  switch (action) {
    case "self": return accept({});
    case "open": {
      return answer(await environmentTicket?.(pairingId) ?? { ok: false, error: "unavailable" });
    }
    case "leave": await receiver.cut(pairingId, "there"); return accept({});
    default: return sendJson(res, 404, { ok: false, error: "not-found" });
  }
}
