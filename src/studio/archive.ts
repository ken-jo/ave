import AdmZip from "adm-zip";
import { CONTENT_RULES } from "../marketplace/content/rules.js";

const MAX_ENTRY_COUNT = 4 * (CONTENT_RULES["agent-plugin"].maxFiles + 1);
const MAX_ENTRY_PATH_BYTES = 1024;
const MAX_ENTRY_DEPTH = 32;

export function checkStudioEntryPathLimits(name: string | Uint8Array): string {
  const byteLength = typeof name === "string" ? Buffer.byteLength(name) : name.byteLength;
  if (byteLength > MAX_ENTRY_PATH_BYTES) throw new Error("Archive exceeds entry path length limit");
  const decoded = typeof name === "string" ? name : Buffer.from(name.buffer, name.byteOffset, name.byteLength).toString("utf8");
  const path = decoded.endsWith("/") ? decoded.slice(0, -1) : decoded;
  if (path.split("/").length > MAX_ENTRY_DEPTH) throw new Error("Archive exceeds entry depth limit");
  return decoded;
}

export function readStudioArchiveEntries(bytes: Buffer) {
  const zip = new AdmZip(bytes, {
    decoder: {
      encode: (name: string) => Buffer.from(name, "utf8"),
      // Decoding happens before the reader builds inferred directories.
      decode: checkStudioEntryPathLimits,
    },
  });
  if (zip.getEntryCount() > MAX_ENTRY_COUNT) throw new Error("Archive exceeds entry count limit");
  return zip.getEntries();
}
