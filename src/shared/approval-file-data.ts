import { isRecord } from "./is-record.js";

/** File content carried inside one argument value, as far as the arguments themselves state it. */
export interface ApprovalFileData {
  bytes: number;
  /** Display masking cut something out of the encoded text, so the size is close but not exact. */
  approximate: boolean;
  type?: string;
  name?: string;
}

/** Shorter encoded values stay readable text: they may be an id, a key or a hash. */
const MIN_BARE_BASE64_CHARACTERS = 1024;
const MAX_DATA_URL_HEADER_CHARACTERS = 256;
const MIME_TYPE = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,126}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,126}$/i;
const TYPE_FIELDS = new Set(["mimetype", "mediatype", "contenttype", "type"]);
const FILE_NAME_FIELDS = new Set(["filename", "originalname"]);

function decodedSize(encoded: string): { bytes: number; approximate: boolean } | undefined {
  // Megabytes of random base64 now and then contain a credential-shaped run that display masking replaces.
  const text = encoded.replace(/\[REDACTED:[A-Z_]+\]/g, "");
  const approximate = text.length !== encoded.length;
  if (approximate && (encoded.length - text.length) * 100 > encoded.length) return undefined;
  const padding = text.endsWith("==") ? 2 : text.endsWith("=") ? 1 : 0;
  const digits = text.length - padding;
  if (digits === 0 || (!approximate && text.length % 4 !== 0)) return undefined;
  if (/[^A-Za-z0-9+/]/.test(text.slice(0, digits))) return undefined;
  return { bytes: Math.floor((digits * 3) / 4), approximate };
}

function dataUrl(value: string): ApprovalFileData | undefined {
  if (!/^data:/i.test(value)) return undefined;
  const comma = value.slice(0, MAX_DATA_URL_HEADER_CHARACTERS).indexOf(",");
  if (comma < 0) return undefined;
  const [type = "", ...parameters] = value.slice("data:".length, comma).split(";");
  if (parameters.at(-1)?.trim().toLowerCase() !== "base64") return undefined;
  const size = decodedSize(value.slice(comma + 1));
  return size && { ...size, ...(MIME_TYPE.test(type) ? { type } : {}) };
}

function bareBase64(value: string): ApprovalFileData | undefined {
  if (value.length < MIN_BARE_BASE64_CHARACTERS) return undefined;
  // Hex, digits and plain words use the same alphabet; encoded file content mixes all three classes.
  if (!/[a-z]/.test(value) || !/[A-Z]/.test(value) || !/[0-9]/.test(value) || !/[^0-9a-f]/i.test(value)) return undefined;
  return decodedSize(value);
}

function encodedData(value: unknown): ApprovalFileData | undefined {
  return typeof value === "string" ? dataUrl(value) ?? bareBase64(value) : undefined;
}

/**
 * Recognise a `data:` URL or a long pure base64 value; anything doubtful is `undefined` and stays as it is.
 * `holder` is the object the value sits in: its own fields may state the name and type.
 */
export function approvalFileData(value: unknown, holder: unknown): ApprovalFileData | undefined {
  const data = encodedData(value);
  if (data === undefined || !isRecord(holder)) return data;
  const fields = Object.entries(holder);
  // With two files in one object a neighbouring name could belong to either.
  if (fields.filter(([, field]) => encodedData(field) !== undefined).length > 1) return data;
  let name: string | undefined;
  let type = data.type;
  for (const [key, field] of fields) {
    if (typeof field !== "string" || field.length > 1024) continue;
    const plainKey = key.replace(/[_-]/g, "").toLowerCase();
    if (type === undefined && TYPE_FIELDS.has(plainKey)) {
      const stated = field.split(";", 1)[0]?.trim() ?? "";
      if (MIME_TYPE.test(stated)) type = stated;
    }
    // A plain `name` may be a person or a label; only one with an extension names a file.
    if (field.trim() && (FILE_NAME_FIELDS.has(plainKey) || plainKey === "name" && name === undefined && /\.[^\s./\\]{1,10}$/.test(field))) name = field;
  }
  return { ...data, ...(type === undefined ? {} : { type }), ...(name === undefined ? {} : { name }) };
}
