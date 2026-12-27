/**
 * Two handshakes of the Noise Protocol Framework, revision 34 (https://noiseprotocol.org/noise.html), with X25519, AES-256-GCM and
 * SHA-256 from Node. Names and order follow the specification, so it can be read beside it. Every function throws on a message
 * that does not authenticate, and a handshake that threw is over.
 */
import { createCipheriv, createDecipheriv, createHash, createPrivateKey, createPublicKey, diffieHellman, hkdfSync, randomBytes, type KeyObject } from "node:crypto";

const DH_BYTES = 32;
const TAG_BYTES = 16;
const MESSAGE_MAX_BYTES = 65_535;
/** PKCS #8 wrapping of a raw X25519 private key (RFC 8410). */
const PKCS8_X25519 = Buffer.from("302e020100300506032b656e04220420", "hex");
const NO_DATA = Buffer.alloc(0);

type DhToken = "ee" | "es" | "se" | "ss";
type Token = "psk" | "e" | "s" | DhToken;
interface Pattern {
  readonly messages: readonly [readonly Token[], readonly Token[]];
  readonly hasPsk: boolean;
  /** The pre-message `<- s`. */
  readonly knowsResponder: boolean;
}

/** Section 7.5 (IK) and 9.4 (NNpsk0): two messages each. */
const PATTERNS = {
  NNpsk0: { messages: [["psk", "e"], ["e", "ee"]], hasPsk: true, knowsResponder: false },
  IK: { messages: [["e", "es", "s", "ss"], ["e", "ee", "se"]], hasPsk: false, knowsResponder: true },
} as const satisfies Record<string, Pattern>;

type NoisePattern = keyof typeof PATTERNS;

export interface NoiseKeyPair {
  readonly publicKey: Buffer;
  readonly privateKey: KeyObject;
}

interface NoiseSetup {
  readonly prologue: string;
  /** Exactly 32 secret bytes, for the pattern with a pre-shared key. */
  readonly psk?: Uint8Array;
  readonly own?: NoiseKeyPair;
  readonly _ephemeralForTest?: NoiseKeyPair;
}

/** One key for each direction; the caller counts the nonces. */
export interface NoiseTransport {
  readonly send: Buffer;
  readonly receive: Buffer;
}

function required<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("noise-key-missing");
  return value;
}

/** Any 32 random bytes are an X25519 private key (RFC 7748, section 5). */
export function noiseKeyPair(raw: Uint8Array = randomBytes(DH_BYTES)): NoiseKeyPair {
  if (raw.length !== DH_BYTES) throw new Error("noise-key-invalid");
  const privateKey = createPrivateKey({ key: Buffer.concat([PKCS8_X25519, raw]), format: "der", type: "pkcs8" });
  const { x } = createPublicKey(privateKey).export({ format: "jwk" });
  return { publicKey: Buffer.from(required(x), "base64url"), privateKey };
}

/** DH(): an all-zero result, from a public key of low order, is refused. */
function dh(own: NoiseKeyPair, publicKey: Buffer): Buffer {
  const key = createPublicKey({ key: { kty: "OKP", crv: "X25519", x: publicKey.toString("base64url") }, format: "jwk" });
  const shared = diffieHellman({ privateKey: own.privateKey, publicKey: key });
  if (shared.every((byte) => byte === 0)) throw new Error("noise-key-invalid");
  return shared;
}

/** Section 12.3: four zero bytes, then the counter in big endian. */
function nonce(n: number): Buffer {
  if (!Number.isSafeInteger(n) || n < 0) throw new Error("noise-nonce-invalid");
  const bytes = Buffer.alloc(12);
  bytes.writeBigUInt64BE(BigInt(n), 4);
  return bytes;
}

/** ENCRYPT(). One key must never see the same `n` twice. */
export function noiseEncrypt(key: Buffer, n: number, plaintext: Uint8Array, ad: Uint8Array = NO_DATA): Buffer {
  if (plaintext.length > MESSAGE_MAX_BYTES - TAG_BYTES) throw new Error("noise-message-too-large");
  const cipher = createCipheriv("aes-256-gcm", key, nonce(n), { authTagLength: TAG_BYTES });
  cipher.setAAD(ad);
  return Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
}

export function noiseDecrypt(key: Buffer, n: number, ciphertext: Uint8Array, ad: Uint8Array = NO_DATA): Buffer {
  if (ciphertext.length < TAG_BYTES || ciphertext.length > MESSAGE_MAX_BYTES) throw new Error("noise-message-invalid");
  const decipher = createDecipheriv("aes-256-gcm", key, nonce(n), { authTagLength: TAG_BYTES });
  decipher.setAAD(ad);
  decipher.setAuthTag(ciphertext.subarray(-TAG_BYTES));
  return Buffer.concat([decipher.update(ciphertext.subarray(0, -TAG_BYTES)), decipher.final()]);
}

/** SymmetricState with its CipherState, sections 5.1 and 5.2. */
function symmetricState(protocolName: string) {
  // Zero-padded to HASHLEN, as both names are shorter; a longer one would have to be hashed.
  let h = Buffer.concat([Buffer.from(protocolName, "ascii")], 32);
  let ck = h;
  let k: Buffer | null = null;
  let n = 0;
  /** Section 4.3 is RFC 5869 with `ck` as the salt and an empty info. */
  const hkdf = (input: Uint8Array, outputs: 2 | 3) => {
    const bytes = Buffer.from(hkdfSync("sha256", input, ck, NO_DATA, 32 * outputs));
    return [bytes.subarray(0, 32), bytes.subarray(32, 64), bytes.subarray(64)] as const;
  };
  const mixHash = (data: Uint8Array) => { h = createHash("sha256").update(h).update(data).digest(); };
  return {
    mixHash,
    mixKey(input: Uint8Array) {
      [ck, k] = hkdf(input, 2);
      n = 0;
    },
    mixKeyAndHash(input: Uint8Array) {
      const [nextCk, hashed, key] = hkdf(input, 3);
      ck = nextCk;
      mixHash(hashed);
      k = key;
      n = 0;
    },
    encryptAndHash(plaintext: Uint8Array): Buffer {
      const ciphertext = k === null ? Buffer.from(plaintext) : noiseEncrypt(k, n++, plaintext, h);
      mixHash(ciphertext);
      return ciphertext;
    },
    decryptAndHash(ciphertext: Uint8Array): Buffer {
      const plaintext = k === null ? Buffer.from(ciphertext) : noiseDecrypt(k, n++, ciphertext, h);
      mixHash(ciphertext);
      return plaintext;
    },
    /** The first key is for initiator to responder. */
    split: () => hkdf(NO_DATA, 2),
  };
}

/** HandshakeState, section 5.3, for one side. */
function handshake(pattern: NoisePattern, isInitiator: boolean, setup: NoiseSetup, responderKey?: Buffer) {
  const { messages, hasPsk, knowsResponder }: Pattern = PATTERNS[pattern];
  const symmetric = symmetricState(`Noise_${pattern}_25519_AESGCM_SHA256`);
  const { psk, own } = setup;
  if (hasPsk && psk?.length !== 32) throw new Error("noise-psk-invalid");
  const ephemeral = setup._ephemeralForTest ?? noiseKeyPair();
  let remoteEphemeral: Buffer | undefined;
  let remoteStatic = isInitiator ? responderKey : undefined;

  symmetric.mixHash(Buffer.from(setup.prologue, "utf8"));
  if (knowsResponder) symmetric.mixHash(required(isInitiator ? responderKey : own?.publicKey));

  const mixDh = (token: DhToken) => {
    // The first letter is the initiator's key, the second the responder's.
    const isOwnEphemeral = token[isInitiator ? 0 : 1] === "e";
    const isRemoteEphemeral = token[isInitiator ? 1 : 0] === "e";
    symmetric.mixKey(dh(required(isOwnEphemeral ? ephemeral : own), required(isRemoteEphemeral ? remoteEphemeral : remoteStatic)));
  };
  const mixEphemeral = (publicKey: Buffer) => {
    symmetric.mixHash(publicKey);
    // Section 9.2: with a pre-shared key, "e" also goes into the key.
    if (hasPsk) symmetric.mixKey(publicKey);
  };

  return {
    write(index: 0 | 1, payload: Uint8Array): Buffer {
      const parts: Buffer[] = [];
      for (const token of messages[index]) {
        if (token === "psk") symmetric.mixKeyAndHash(required(psk));
        else if (token === "e") {
          parts.push(ephemeral.publicKey);
          mixEphemeral(ephemeral.publicKey);
        } else if (token === "s") parts.push(symmetric.encryptAndHash(required(own).publicKey));
        else mixDh(token);
      }
      const message = Buffer.concat([...parts, symmetric.encryptAndHash(payload)]);
      if (message.length > MESSAGE_MAX_BYTES) throw new Error("noise-message-too-large");
      return message;
    },
    read(index: 0 | 1, message: Uint8Array): Buffer {
      if (message.length > MESSAGE_MAX_BYTES) throw new Error("noise-message-invalid");
      let rest = Buffer.from(message);
      const take = (length: number) => {
        if (rest.length < length) throw new Error("noise-message-invalid");
        const part = rest.subarray(0, length);
        rest = rest.subarray(length);
        return part;
      };
      for (const token of messages[index]) {
        if (token === "psk") symmetric.mixKeyAndHash(required(psk));
        else if (token === "e") {
          remoteEphemeral = take(DH_BYTES);
          mixEphemeral(remoteEphemeral);
          // "s" follows a DH in both patterns, so it always carries a tag.
        } else if (token === "s") remoteStatic = symmetric.decryptAndHash(take(DH_BYTES + TAG_BYTES));
        else mixDh(token);
      }
      return symmetric.decryptAndHash(rest);
    },
    remoteStatic: () => remoteStatic,
    transport(): NoiseTransport {
      const [fromInitiator, fromResponder] = symmetric.split();
      return isInitiator ? { send: fromInitiator, receive: fromResponder } : { send: fromResponder, receive: fromInitiator };
    },
  };
}

/** The initiator: send `message`, then `finish` with the answer to it. */
export function startNoise(pattern: NoisePattern, setup: NoiseSetup & { readonly responderKey?: Buffer }, payload: Uint8Array): {
  readonly message: Buffer;
  finish(answer: Uint8Array): { readonly payload: Buffer; readonly transport: NoiseTransport };
} {
  const state = handshake(pattern, true, setup, setup.responderKey);
  return {
    message: state.write(0, payload),
    finish(answer) {
      const received = state.read(1, answer);
      return { payload: received, transport: state.transport() };
    },
  };
}

/** The responder. Message 1 may be a repeated one: only a message sealed with the new transport key proves the other side is there. */
export function answerNoise(pattern: NoisePattern, setup: NoiseSetup, message: Uint8Array): {
  readonly payload: Buffer;
  readonly initiatorKey: Buffer | undefined;
  answer(payload: Uint8Array): { readonly message: Buffer; readonly transport: NoiseTransport };
} {
  const state = handshake(pattern, false, setup);
  const payload = state.read(0, message);
  return {
    payload,
    initiatorKey: state.remoteStatic(),
    answer(own) {
      const reply = state.write(1, own);
      return { message: reply, transport: state.transport() };
    },
  };
}
