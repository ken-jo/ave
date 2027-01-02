// Rule "Addresses the person wrote" (docs/architecture/permission-decision-tree.md, owner decisions 2026-12-31 and 2027-01-02): which
// addresses of this computer and of the home network in a text count. The composer asks it about what was typed there, the host about the message that arrives.
import { FILE_REFERENCE_CONTEXT_OPEN, pastedAttachmentSpans } from "./file-mention-reference.js";
import { isLoopbackUrlHostname } from "./loopback-url.js";
import { MCP_RESOURCE_FENCE_OPEN } from "./mcp-resource-bounds.js";
import { parseStagedEnvelope } from "./staged-origins.js";

/** Stands for text the user did not type. An address that touches it is not whole. */
export const NOT_TYPED = "\uFFFC";

const HOST = String.raw`(?:localhost|(?:127|10)(?:\.\d{1,3}){3}|192\.168(?:\.\d{1,3}){2}|172\.(?:1[6-9]|2\d|3[01])(?:\.\d{1,3}){2}|\[::1\]|\[f[cd][\da-f]{2}:[\da-f:]{1,34}\])`;
/** RFC 1918 and IPv6 unique-local, as the URL parser writes them. What is reserved inside them is refused where an address is opened. */
const HOME_ADDRESS_RE = /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)[\d.]+$|^\[?f[cd][\da-f]{2}:[\da-f:]+\]?$/iu;
// Nothing that makes the host or port longer, and no credentials. The bound keeps the scan linear; a longer run does not count.
const END = String.raw`(?![\w@%\-${NOT_TYPED}]|:[\w@${NOT_TYPED}]|[^\s/?#]{0,255}@|[^\s/?#]{256})`;
const NOT_INSIDE = String.raw`(?<![\w+.\-/\\=&?%#@${NOT_TYPED}])`;
// With a port, or with a scheme and no port, where a dot and any letter would continue the host.
const OWN_ADDRESS_RE = new RegExp(
  String.raw`${NOT_INSIDE}(?:https?://|(?<!\w:))${HOST}:\d{1,5}${END}(?!\.\w)|${NOT_INSIDE}https?://${HOST}${END}(?![.。．｡][\p{L}\p{N}_${NOT_TYPED}])`,
  "giu",
);

const ONE_ADDRESS_RE = new RegExp(String.raw`^(?:https?://)?${HOST}(?::\d{1,5})?(?:[/?#]\S*)?$`, "iu");

/** Whether a parsed URL's host is this computer or an address of the home network. A name other than localhost never is. */
export function isOwnNetworkHostname(hostname: string): boolean {
  return isLoopbackUrlHostname(hostname) || HOME_ADDRESS_RE.test(hostname);
}

/** The part of a sent message that its sender wrote: without attached or pasted text, server resources and quoted lines. */
function writtenPart(text: string): string {
  if (parseStagedEnvelope(text) !== null) return "";
  let written = "";
  let from = 0;
  for (const { start, end } of pastedAttachmentSpans(text)) {
    written += `${text.slice(from, start)}\n`;
    from = end;
  }
  written += text.slice(from);
  for (const fence of [FILE_REFERENCE_CONTEXT_OPEN, MCP_RESOURCE_FENCE_OPEN]) {
    const at = written.indexOf(fence);
    if (at >= 0) written = written.slice(0, at);
  }
  return written.replace(/^[ \t]*>.*$/gm, "");
}

/** Each host and port of this computer or the home network written in the text, as `host port`. */
export function ownAddressesIn(text: string): string[] {
  const addresses = new Set<string>();
  for (const [address] of writtenPart(text).matchAll(OWN_ADDRESS_RE)) {
    const url = URL.parse(/^https?:/i.test(address) ? address : `http://${address}`);
    if (url === null || !isOwnNetworkHostname(url.hostname)) continue;
    const port = Number(url.port || (url.protocol === "https:" ? 443 : 80));
    if (port > 0) addresses.add(`${url.hostname.replace(/^\[|\]$/g, "")} ${port}`);
  }
  return [...addresses];
}

/** Whether the text is one such address, with its path, and nothing else (owner decision 2026-12-31 on pasted addresses). */
export function isOneOwnAddress(text: string): boolean {
  return ONE_ADDRESS_RE.test(text) && ownAddressesIn(text).length === 1;
}

/** The longest `host port` of a written address: a whole IPv6 address and its port fit. */
export const MAX_TYPED_ADDRESS_LENGTH = 48;

/** What a composer reports as typed, from outside the host: it only ever narrows what the message itself holds. */
export function parseTypedAddresses(value: unknown): string[] {
  return Array.isArray(value) ? value.slice(0, 64).filter((item): item is string => typeof item === "string" && item.length <= MAX_TYPED_ADDRESS_LENGTH) : [];
}
