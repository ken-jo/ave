// Rule "An address of this computer that the user wrote" (docs/architecture/permission-decision-tree.md, owner decision 2026-12-31): which
// addresses count, and where they are kept. The row of the message carries them, so they last exactly as long as the message.
import { FILE_REFERENCE_CONTEXT_OPEN, pastedAttachmentSpans } from "../shared/file-mention-reference.js";
import { isLoopbackUrlHostname } from "../shared/loopback-url.js";
import { MCP_RESOURCE_FENCE_OPEN } from "../shared/mcp-resource-bounds.js";
import { parseStagedEnvelope } from "../shared/staged-origins.js";
import type { GenericMessage, MessageMeta } from "./llm/types.js";

// A whole address, with a scheme or a port: a longer host or port, credentials, and an address inside another one, a path or a word do not count.
const OWN_ADDRESS_RE = /(?<![\w+.\-/\\=&?%#@]|\w:)(?:https?:\/\/(?:localhost|127(?:\.\d{1,3}){3}|\[::1\])(?::\d{1,5})?|(?:localhost|127(?:\.\d{1,3}){3}|\[::1\]):\d{1,5})(?![\w@%-]|\.\w|:[\w@]|[^\s/?#]*@)/gi;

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

/** What the user row of a message its sender wrote carries: each loopback host and port in it, as `host port`. */
export function typedOwnAddressMeta(sessionId: string, text: string): Pick<MessageMeta, "typedOwnAddresses"> {
  const addresses = new Set<string>();
  for (const [address] of writtenPart(text).matchAll(OWN_ADDRESS_RE)) {
    const url = URL.parse(/^https?:/i.test(address) ? address : `http://${address}`);
    if (url === null || !isLoopbackUrlHostname(url.hostname)) continue;
    const port = Number(url.port || (url.protocol === "https:" ? 443 : 80));
    if (port > 0) addresses.add(`${url.hostname.replace(/^\[|\]$/g, "")} ${port}`);
  }
  return addresses.size === 0 ? {} : { typedOwnAddresses: { sessionId, addresses: [...addresses] } };
}

/** The addresses that messages of this conversation hold. A copy of the messages in another conversation holds none there. */
export function typedOwnAddressesIn(messages: readonly GenericMessage[], sessionId: string): string[] {
  return [...new Set(messages.flatMap(({ role, meta }) =>
    role === "user" && meta?.typedOwnAddresses?.sessionId === sessionId ? meta.typedOwnAddresses.addresses : []))];
}

/** What a summary row carries for the messages it stands for. */
export function carriedOwnAddressMeta(messages: readonly GenericMessage[], sessionId: string): Pick<MessageMeta, "typedOwnAddresses"> {
  const addresses = typedOwnAddressesIn(messages, sessionId);
  return addresses.length === 0 ? {} : { typedOwnAddresses: { sessionId, addresses } };
}
