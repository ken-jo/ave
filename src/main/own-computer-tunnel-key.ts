/** The one-time key of a pairing through a tunnel, and the line `key host` the person copies to the other computer. */
import { hkdfSync, randomBytes } from "node:crypto";
import { isIP } from "node:net";

/** Crockford's base32: no I, L, O or U. */
const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
/** Noise asks for 256 bits (section 14): whoever records the exchange can test guesses offline. 52 × 5 = 260. */
const KEY_CHARS = 52;
const LINE_MAX_CHARS = 512;

/** Each byte is 0 to 255, so its low five bits are even. */
export function newOneTimeKey(): string {
  const chars = Array.from(randomBytes(KEY_CHARS), (byte) => ALPHABET.charAt(byte & 31)).join("");
  return chars.replace(/.{4}(?=.)/g, "$&-");
}

/** The pre-shared key of the pairing handshake; null when the text cannot be a key. */
export function pairingPsk(key: string): Buffer | null {
  const chars = key.toUpperCase().replaceAll("-", "").replaceAll("O", "0").replace(/[IL]/g, "1");
  if (chars.length !== KEY_CHARS || [...chars].some((char) => !ALPHABET.includes(char))) return null;
  return Buffer.from(hkdfSync("sha256", chars, Buffer.alloc(0), "ave/own-computer-tunnel/psk/v1", 32));
}

/** An HTTPS origin with a host name and nothing else; null for every other text. */
export function tunnelOrigin(address: string): string | null {
  try {
    const url = new URL(/^https?:/i.test(address) ? address : `https://${address}`);
    const isBare = url.port === "" && url.username === "" && url.password === "" && url.pathname === "/" && url.search === "" && url.hash === "";
    return url.protocol === "https:" && isBare && url.hostname.includes(".") && isIP(url.hostname) === 0 ? url.origin : null;
  } catch {
    return null;
  }
}

/** Never a web address: opened as one, the tunnel service's page could read the key. */
export function connectionLine(origin: string, key: string): string {
  return `${key} ${new URL(origin).host}`;
}

export function readConnectionLine(line: string): { readonly origin: string; readonly psk: Buffer } | null {
  if (line.length > LINE_MAX_CHARS) return null;
  const [key = "", address = "", ...rest] = line.trim().split(/\s+/);
  const origin = tunnelOrigin(address);
  const psk = pairingPsk(key);
  return origin !== null && psk !== null && rest.length === 0 ? { origin, psk } : null;
}
