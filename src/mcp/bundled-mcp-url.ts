/** Parse the authored URL without letting the URL parser discard control characters. */
export function parseBundledMcpUrl(value: unknown, label: string): URL {
  if (typeof value !== "string" || value.trim().length === 0 || /[\u0000-\u001f\u007f]/u.test(value)) {
    throw new Error(`${label} must be a non-empty string without control characters`);
  }
  let parsed: URL;
  try { parsed = new URL(value); } catch { throw new Error(`${label} must be an absolute URL`); }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error(`${label} must use http or https`);
  }
  return parsed;
}
