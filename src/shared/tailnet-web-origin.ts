// Accept only the boot-configured canonical HTTPS origin; never derive it from request headers.
export function isTailnetWebOrigin(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > 512) return false;
  try {
    const parsed = new URL(value);
    return parsed.protocol === "https:"
      && parsed.port === ""
      && parsed.username === ""
      && parsed.password === ""
      && parsed.pathname === "/"
      && parsed.search === ""
      && parsed.hash === ""
      && parsed.hostname !== "ts.net"
      && parsed.hostname.endsWith(".ts.net")
      && parsed.origin === value;
  } catch {
    return false;
  }
}
