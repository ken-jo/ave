// Every HTTP forwarding hop drops these and the names its `Connection` header lists, both directions, then adds its own identity and framing.
const HOP_BY_HOP = new Set(["connection", "proxy-connection", "proxy-authorization", "proxy-authenticate", "keep-alive", "te", "trailer", "upgrade"]);

export function forwardedHeaders(raw: readonly string[], connection: string | undefined): string[] {
  const named = new Set((connection ?? "").split(",").map((name) => name.trim().toLowerCase()).filter((name) => name !== ""));
  const out: string[] = [];
  for (let i = 0; i + 1 < raw.length; i += 2) {
    const name = raw[i] ?? "";
    if (HOP_BY_HOP.has(name.toLowerCase()) || named.has(name.toLowerCase())) continue;
    out.push(name, raw[i + 1] ?? "");
  }
  return out;
}
