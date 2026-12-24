/**
 * What two computers say to each other through a tunnel whose service can read and change everything outside the encryption.
 *
 * Pairing is Noise NNpsk0 with the one-time key; the long-term keys travel inside it. A session is Noise IK between those keys.
 * Requests are Noise transport messages with an explicit counter (section 11.4). The answer to a request is sealed with the other
 * direction's key and the request's counter as the nonce: a counter is answered once at most, so no nonce repeats, and an answer
 * fits no other request.
 */
import { randomBytes } from "node:crypto";
import { answerNoise, noiseDecrypt, noiseEncrypt, startNoise, type NoiseKeyPair, type NoiseTransport } from "../lib/noise.js";
import { isRecord } from "../shared/is-record.js";
import { isUuid } from "./tailnet-pairing-binding.js";
import { isRaw32Bytes } from "./own-computer-keys.js";
import type { PeerAnswer, PeerRequest } from "./own-computer-way.js";

const PAIRING = "ave/own-computer-tunnel/pairing/v1";
const SESSION = "ave/own-computer-tunnel/session/v1";
const SESSION_ID_BYTES = 16;
const HEADER_BYTES = SESSION_ID_BYTES + 8;
/** Fits into one Noise message with room to spare. */
export const TUNNEL_CONTENT_MAX_BYTES = 60 * 1024;
export const TUNNEL_MESSAGE_MAX_BYTES = HEADER_BYTES + TUNNEL_CONTENT_MAX_BYTES + 16;
/** How far behind the newest counter a request may arrive. */
const REORDER_WINDOW = 1_024;

const toBytes = (value: unknown) => Buffer.from(JSON.stringify(value), "utf8");
const fromBytes = (bytes: Buffer): unknown => JSON.parse(bytes.toString("utf8"));

/** A long-term public key in base64url, and the name the person sees. */
interface TunnelIntroduction {
  readonly publicKey: string;
  readonly name: string;
}

function introduction(value: unknown): TunnelIntroduction {
  if (!isRecord(value) || !isRaw32Bytes(value.publicKey) || typeof value.name !== "string") throw new Error("tunnel-introduction-invalid");
  // Control and direction characters could make one name look like another.
  const name = value.name.replace(/\p{C}/gu, "").trim().slice(0, 64);
  if (name === "") throw new Error("tunnel-introduction-invalid");
  return { publicKey: value.publicKey, name };
}

/** The computer that got the key. */
export function startTunnelPairing(psk: Buffer, own: TunnelIntroduction) {
  const { message, finish } = startNoise("NNpsk0", { prologue: PAIRING, psk }, toBytes(own));
  return {
    message,
    finish(answer: Uint8Array): TunnelIntroduction & { readonly id: string } {
      const value = fromBytes(finish(answer).payload);
      if (!isRecord(value) || !isUuid(value.id)) throw new Error("tunnel-introduction-invalid");
      return { ...introduction(value), id: value.id };
    },
  };
}

/** The computer that made the key. Throws unless the other side holds the same one. */
export function answerTunnelPairing(psk: Buffer, message: Uint8Array) {
  const { payload, answer } = answerNoise("NNpsk0", { prologue: PAIRING, psk }, message);
  return { peer: introduction(fromBytes(payload)), answer: (own: TunnelIntroduction & { readonly id: string }) => answer(toBytes(own)).message };
}

export interface OutgoingTunnelSession {
  /** Null when the request is too large for one message. */
  seal(request: PeerRequest): { readonly message: Buffer; open(answer: Uint8Array): PeerAnswer } | null;
}

export function startTunnelSession(own: NoiseKeyPair, peerKey: string) {
  const { message, finish } = startNoise("IK", { prologue: SESSION, own, responderKey: Buffer.from(peerKey, "base64url") }, Buffer.alloc(0));
  return {
    message,
    finish(answer: Uint8Array): OutgoingTunnelSession {
      const { payload: sessionId, transport } = finish(answer);
      if (sessionId.length !== SESSION_ID_BYTES) throw new Error("tunnel-session-invalid");
      let next = 0;
      return {
        seal({ method, path, body }) {
          const content = toBytes({ method, path, body });
          if (content.length > TUNNEL_CONTENT_MAX_BYTES) return null;
          const counter = next++;
          const header = Buffer.alloc(HEADER_BYTES);
          sessionId.copy(header);
          header.writeBigUInt64BE(BigInt(counter), SESSION_ID_BYTES);
          return {
            message: Buffer.concat([header, noiseEncrypt(transport.send, counter, content)]),
            open(sealed) {
              const value = fromBytes(noiseDecrypt(transport.receive, counter, sealed));
              if (!isRecord(value) || !Number.isInteger(value.status)) throw new Error("tunnel-answer-invalid");
              return { status: value.status as number, body: value.body };
            },
          };
        },
      };
    },
  };
}

export interface IncomingTunnelSession {
  /** Throws on a message that does not authenticate, and on one that was here before. */
  open(message: Buffer): { readonly request: PeerRequest; answer(answer: PeerAnswer): Buffer };
}

/**
 * `peerKey` is proven only by the first message that opens: a thief of this computer's long-term key can write a start in any
 * name. So a start carries nothing and nothing may follow from it.
 */
export function answerTunnelSession(own: NoiseKeyPair, message: Uint8Array) {
  const { initiatorKey, answer } = answerNoise("IK", { prologue: SESSION, own }, message);
  if (initiatorKey === undefined) throw new Error("tunnel-session-invalid");
  return {
    peerKey: initiatorKey.toString("base64url"),
    accept() {
      const sessionId = randomBytes(SESSION_ID_BYTES);
      const { message: reply, transport } = answer(sessionId);
      return { id: sessionId.toString("hex"), reply, session: incomingSession(transport) };
    },
  };
}

function incomingSession({ send, receive }: NoiseTransport): IncomingTunnelSession {
  const seen = new Set<number>();
  let newest = -1;
  return {
    open(message) {
      const counter = Number(message.readBigUInt64BE(SESSION_ID_BYTES));
      if (!Number.isSafeInteger(counter) || counter <= newest - REORDER_WINDOW || seen.has(counter)) throw new Error("tunnel-message-repeated");
      const content = noiseDecrypt(receive, counter, message.subarray(HEADER_BYTES));
      seen.add(counter);
      if (counter > newest) {
        newest = counter;
        for (const old of seen) if (old <= newest - REORDER_WINDOW) seen.delete(old);
      }
      const value = fromBytes(content);
      if (!isRecord(value) || (value.method !== "GET" && value.method !== "POST") || typeof value.path !== "string") throw new Error("tunnel-request-invalid");
      let answered = false;
      return {
        request: { method: value.method, path: value.path, body: value.body },
        answer(own) {
          if (answered) throw new Error("tunnel-request-answered");
          answered = true;
          const full = toBytes(own);
          const fits = full.length <= TUNNEL_CONTENT_MAX_BYTES;
          return noiseEncrypt(send, counter, fits ? full : toBytes({ status: 413, body: { error: "answer-too-large" } }));
        },
      };
    },
  };
}

/** The session a message belongs to; null when it is too short to be one. */
export function tunnelSessionIdOf(message: Buffer): string | null {
  return message.length > HEADER_BYTES ? message.subarray(0, SESSION_ID_BYTES).toString("hex") : null;
}
