export const COPY_FILE_BYTES = 8 * 1024 * 1024;
export const BLOCK_UNITS = 32 * 1024;
export type TranscriptTransfer = { sessionId: string } & (
  | { action: "copy"; text: string }
  | { action: "show"; receipt: string }
);
export type TransferResult = { ok: true; receipt?: string } | { ok: false; error: "transfer-failed" };
export type Transfer = (request: TranscriptTransfer) => Promise<TransferResult>;

// Callers must supply the complete display projection, after masking. Plain text
// can wrap at a scalar boundary. Never parse an arbitrary slice as Markdown.
export function blockEnd(text: string, start: number) {
  const limit = Math.min(text.length, start + BLOCK_UNITS);
  if (limit === text.length) return limit;
  const lf = text.lastIndexOf("\n", limit - 1);
  if (lf >= start + BLOCK_UNITS / 2) return lf + 1;
  const code = text.charCodeAt(limit - 1);
  return (code >= 0xd800 && code <= 0xdbff) || code === 13 ? limit - 1 : limit;
}
