/** What Electron's IPC carries and JSON does not, for calls between an opened computer and its page in a browser view. */

type Tagged = { readonly $: "undefined" } | { readonly $: "bytes"; readonly v: string } | { readonly $: "date"; readonly v: number }
  | { readonly $: "map" | "set" | "object"; readonly v: readonly unknown[] };

function toBase64(bytes: Uint8Array): string {
  let text = "";
  for (let at = 0; at < bytes.length; at += 0x8000) text += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  return btoa(text);
}

function pack(value: unknown): unknown {
  if (value === undefined) return { $: "undefined" } satisfies Tagged;
  if (value === null || typeof value !== "object") return value;
  if (value instanceof ArrayBuffer) return pack(new Uint8Array(value));
  if (ArrayBuffer.isView(value)) return { $: "bytes", v: toBase64(new Uint8Array(value.buffer, value.byteOffset, value.byteLength)) } satisfies Tagged;
  if (value instanceof Date) return { $: "date", v: value.getTime() } satisfies Tagged;
  if (value instanceof Map) return { $: "map", v: [...value].map(pack) } satisfies Tagged;
  if (value instanceof Set) return { $: "set", v: [...value].map(pack) } satisfies Tagged;
  if (Array.isArray(value)) return value.map(pack);
  const entries = Object.entries(value).map(([key, entry]) => [key, pack(entry)] as const);
  return Object.hasOwn(value, "$") ? { $: "object", v: entries } satisfies Tagged : Object.fromEntries(entries);
}

function unpack(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(unpack);
  if (!Object.hasOwn(value, "$")) return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, unpack(entry)]));
  const tagged = value as Tagged;
  switch (tagged.$) {
    case "undefined": return undefined;
    case "bytes": return Uint8Array.from(atob(tagged.v), (char) => char.charCodeAt(0));
    case "date": return new Date(tagged.v);
    case "map": return new Map(tagged.v.map(unpack) as [unknown, unknown][]);
    case "set": return new Set(tagged.v.map(unpack));
    case "object": return Object.fromEntries((tagged.v as [string, unknown][]).map(([key, entry]) => [key, unpack(entry)]));
    default: throw new Error("remote-environment-wire-invalid");
  }
}

export const encodeRemote = (value: unknown): string => JSON.stringify(pack(value));
export const decodeRemote = (text: string): unknown => unpack(JSON.parse(text));

/** One line of the stream to the page. A result answers the call with that id; `at` lets a page that lost the stream go on where it was. */
export type RemoteStreamLine =
  | { readonly at: number; readonly channel: string; readonly args: readonly unknown[] }
  | { readonly at: number; readonly id: string; readonly value: unknown }
  | { readonly at: number; readonly id: string; readonly error: string };

export interface RemoteCall {
  readonly id: string;
  readonly channel: string;
  readonly args: readonly unknown[];
}

/** What the page needs before it can ask for anything. */
export interface RemotePageStart {
  readonly pageToken: string;
  readonly platform: string;
  readonly initialAppearance: unknown;
  /** Shown once the pairing was cut or another view of the computer took over. */
  readonly endedText: string;
  /** Shown while the line is down. */
  readonly brokenText: string;
  /** What the screen says of a call that stays at the opened computer. */
  readonly refusedText: string;
}
/** The answer to a call that is not open to other computers. */
export const ONLY_AT_THIS_COMPUTER = "only-at-this-computer";
export const REMOTE_PAGE_START_META = "ave-remote-environment";
export const REMOTE_PAGE_TOKEN_HEADER = "x-ave-page";
/** Where the page names the call that a press was made for, as `?call=`. The main process in front of the person stops that request and sends its own. */
export const REMOTE_PRESS_PATH = "pressed";
/** Only a main process can send it: a browser lets no page set a header that begins with "Sec-". */
export const REMOTE_PRESS_HEADER = "sec-ave-press";
