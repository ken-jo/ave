// Rule "An address of this computer that the user wrote" (docs/architecture/permission-decision-tree.md, owner decision 2026-12-31): which
// addresses of a text count. The composer asks it about what was typed there, the host about the message that arrives.
import { FILE_REFERENCE_CONTEXT_OPEN, pastedAttachmentSpans } from "./file-mention-reference.js";
import { isLoopbackUrlHostname } from "./loopback-url.js";
import { MCP_RESOURCE_FENCE_OPEN } from "./mcp-resource-bounds.js";
import { parseStagedEnvelope } from "./staged-origins.js";

/** Whether a paste that is nothing but one address counts as written. The owner decides; until then no paste counts. */
const PASTED_ADDRESS_COUNTS: boolean = false;

/** Stands for text the user did not type. An address that touches it is not whole. */
export const NOT_TYPED = "\uFFFC";

const HOST = String.raw`(?:localhost|127(?:\.\d{1,3}){3}|\[::1\])`;
// Nothing that makes the host or port longer, and no credentials. The bound keeps the scan linear; a longer run does not count.
const END = String.raw`(?![\w@%\-${NOT_TYPED}]|:[\w@${NOT_TYPED}]|[^\s/?#]{0,255}@|[^\s/?#]{256})`;
const NOT_INSIDE = String.raw`(?<![\w+.\-/\\=&?%#@${NOT_TYPED}])`;
// With a port, or with a scheme and no port, where a dot and any letter would continue the host.
const OWN_ADDRESS_RE = new RegExp(
  String.raw`${NOT_INSIDE}(?:https?://|(?<!\w:))${HOST}:\d{1,5}${END}(?!\.\w)|${NOT_INSIDE}https?://${HOST}${END}(?![.。．｡][\p{L}\p{N}_${NOT_TYPED}])`,
  "giu",
);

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

/** Each loopback host and port written in the text, as `host port`. */
export function ownAddressesIn(text: string): string[] {
  const addresses = new Set<string>();
  for (const [address] of writtenPart(text).matchAll(OWN_ADDRESS_RE)) {
    const url = URL.parse(/^https?:/i.test(address) ? address : `http://${address}`);
    if (url === null || !isLoopbackUrlHostname(url.hostname)) continue;
    const port = Number(url.port || (url.protocol === "https:" ? 443 : 80));
    if (port > 0) addresses.add(`${url.hostname.replace(/^\[|\]$/g, "")} ${port}`);
  }
  return [...addresses];
}

/** Whether pasted text counts as typed. */
export function pasteCounts(text: string): boolean {
  const pasted = text.trim();
  return PASTED_ADDRESS_COUNTS && !/\s/.test(pasted) && ownAddressesIn(pasted).length === 1;
}

/** What a composer reports as typed, from outside the host: it only ever narrows what the message itself holds. */
export function parseTypedAddresses(value: unknown): string[] {
  return Array.isArray(value) ? value.slice(0, 64).filter((item): item is string => typeof item === "string" && item.length <= 32) : [];
}
