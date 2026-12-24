/**
 * The key of a pair of computers, and the six digits both screens show, from Node's own X25519, SHA-256 and HKDF.
 *
 * The order is the numeric comparison of Bluetooth pairing: the receiving side commits to its random value before it sees the
 * asking side's, so nobody in between can search for keys that give the same digits on both screens; a blind try matches once in
 * a million. The digits also cover which computer the asking side reached, so one that merely passes everything on shows up too.
 */
import { createHash, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, randomBytes, type KeyObject } from "node:crypto";
import { timingSafeEqualHexDigest } from "../lib/hex-digest-equal.js";

const RAW_32_BYTES = /^[A-Za-z0-9_-]{43}$/;

export function isRaw32Bytes(value: unknown): value is string {
  return typeof value === "string" && RAW_32_BYTES.test(value);
}

/** What both sides must agree on; each fills in its own computer from its own Tailscale. */
export interface PairingFacts {
  readonly askingKey: string;
  readonly receivingKey: string;
  readonly askingNodeId: string;
  readonly receivingNodeId: string;
}

export interface PairingKeyPair {
  readonly publicKey: string;
  readonly privateKey: KeyObject;
}

export function newPairingKeyPair(): PairingKeyPair {
  const { publicKey, privateKey } = generateKeyPairSync("x25519");
  const { x } = publicKey.export({ format: "jwk" });
  if (x === undefined) throw new Error("own-computer-key-unavailable");
  return { publicKey: x, privateKey };
}

export function newPairingNonce(): string {
  return randomBytes(32).toString("base64url");
}

export function pairingCommitment(facts: Pick<PairingFacts, "askingKey" | "receivingKey">, receivingNonce: string): string {
  return digest("commitment", [facts.askingKey, facts.receivingKey, receivingNonce]).toString("hex");
}

export function commitmentHolds(commitment: unknown, facts: PairingFacts, receivingNonce: string): boolean {
  return timingSafeEqualHexDigest(commitment, pairingCommitment(facts, receivingNonce));
}

/** Throws on a public key that yields no shared secret. */
export function agreePairing(
  own: PairingKeyPair,
  otherKey: string,
  facts: PairingFacts,
  nonces: { readonly asking: string; readonly receiving: string },
): { readonly digits: string; readonly key: string } {
  const parts = [facts.askingKey, facts.receivingKey, facts.askingNodeId, facts.receivingNodeId, nonces.asking, nonces.receiving];
  const publicKey = createPublicKey({ key: { kty: "OKP", crv: "X25519", x: otherKey }, format: "jwk" });
  const shared = diffieHellman({ privateKey: own.privateKey, publicKey });
  const key = Buffer.from(hkdfSync("sha256", shared, digest("salt", parts), "ave/own-computer/key/v1", 32)).toString("base64url");
  return { digits: String(digest("digits", parts).readUIntBE(0, 6) % 1_000_000).padStart(6, "0"), key };
}

function digest(use: string, parts: readonly string[]): Buffer {
  return createHash("sha256").update(JSON.stringify([`ave/own-computer/${use}/v1`, ...parts])).digest();
}
