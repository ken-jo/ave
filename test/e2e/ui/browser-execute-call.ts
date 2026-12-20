import { BROWSER_CODE_METHODS, type BrowserToolName } from "../../../src/shared/browser-tools.js";

/**
 * Browser page work reaches the model only as browser_execute scripts. A fixture model that used to call one browser
 * action asks for a one-call script instead; each inner call still gets the action's own approval card.
 */
export function browserCall(tool: BrowserToolName, args: Record<string, unknown>): { name: "browser_execute"; args: { code: string } } {
  const method = Object.entries(BROWSER_CODE_METHODS).find(([, name]) => name === tool)?.[0];
  if (!method) throw new Error(`${tool} is not a browser action`);
  return {
    name: "browser_execute",
    args: { code: `const r = await browser.${method}(${JSON.stringify(args)}); if (!r.ok) throw new Error(r.raw); return { header: r.header, body: r.body };` },
  };
}

/**
 * The inner action's result in the shape a direct call returned (its header JSON, then its body), so fixtures can read
 * tab handles and refs as before. A failed script yields its error text; other content comes back unchanged.
 */
export function browserCallText(content: string): string {
  for (const line of content.split("\n")) {
    if (!line.startsWith("{")) continue;
    let parsed: unknown;
    try { parsed = JSON.parse(line); } catch { continue; }
    if (!parsed || typeof parsed !== "object") continue;
    const record = parsed as { value?: { header?: unknown; body?: unknown }; error?: unknown };
    if (record.value && typeof record.value === "object") {
      return `${JSON.stringify(record.value.header ?? null)}\n${typeof record.value.body === "string" ? record.value.body : ""}`;
    }
    if (typeof record.error === "string") return record.error;
  }
  return content;
}

const BROWSER_ACTIONS: ReadonlySet<string> = new Set(Object.values(BROWSER_CODE_METHODS));

/** A fixture model's tool call: a browser action becomes its one-call browser_execute script, any other tool stays as it is. */
export function modelToolCall(name: string, args: Record<string, unknown>): { name: string; args: Record<string, unknown> } {
  return BROWSER_ACTIONS.has(name) ? browserCall(name as BrowserToolName, args) : { name, args };
}
