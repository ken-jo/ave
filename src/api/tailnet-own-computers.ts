/** `/tailnet/v4/peers/*`: pairing requests of the owner's other computers, and what a paired one may ask. Admission (owner
 * account, native client, general rate limit) happened before; a pairing request needs nothing more, everything else its key. */
import type { IncomingMessage, ServerResponse } from "node:http";
import type { OwnComputerReceiver } from "../main/own-computer-receiver.js";
import type { TailnetShareActorId } from "../main/tailnet-pairing-share-store.js";
import { isRecord } from "../shared/is-record.js";

export const OWN_COMPUTER_PATH = "/tailnet/v4/peers/";
export const OWN_COMPUTER_MAX_BODY_BYTES = 4 * 1024;

const STATUS_OF = { "bad-request": 400, "unknown-computer": 403, gone: 404, busy: 409, "too-many-requests": 429, unavailable: 503 } as const;
const BEARER = /^Bearer ([A-Za-z0-9_-]{43})$/;

export async function routeOwnComputer(
  req: IncomingMessage,
  res: ServerResponse,
  { path, body, actorId, receiver, assertIdentity, sendJson }: {
    readonly path: string;
    readonly body: unknown;
    readonly actorId: TailnetShareActorId;
    readonly receiver: OwnComputerReceiver;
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
  const key = BEARER.exec(req.headers.authorization ?? "")?.[1];
  const access = key === undefined ? null : receiver.authenticate(key, actorId);
  if (!access) return refuse();
  switch (action) {
    case "self": return accept({ folders: access.folders });
    case "leave": await receiver.cut(access.id, "there"); return accept({});
    default: return sendJson(res, 404, { ok: false, error: "not-found" });
  }
}
