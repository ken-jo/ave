import { BROWSER_CODE_METHODS, type BrowserToolName } from "../../../src/shared/browser-tools.js";
import { FILE_BATCH_ACTIONS, FILE_BATCH_READERS } from "../../../src/shared/file-batch-targets.js";
import { isRecord } from "../../../src/shared/is-record.js";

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

/** Use only the names in this request. A helper or a resumed conversation can still offer individual tools. */
export function modelToolCall(
  name: string, args: Record<string, unknown>, tools: readonly unknown[] = [],
): { name: string; args: Record<string, unknown> } {
  if (BROWSER_ACTIONS.has(name)) return browserCall(name as BrowserToolName, args);
  const direct = { name, args };
  const offered = new Map<string, Record<string, unknown>>();
  for (const entry of tools) {
    if (isRecord(entry) && isRecord(entry.function) && typeof entry.function.name === "string") {
      offered.set(entry.function.name, entry.function);
    }
  }
  if (offered.has(name)) return direct;
  if (name === "bash" || name === "powershell") {
    const shell = offered.get("shell");
    if (!shell || !isRecord(shell.parameters) || !isRecord(shell.parameters.properties)) return direct;
    const choice = shell.parameters.properties.interpreter;
    if (isRecord(choice) && Array.isArray(choice.enum) && choice.enum.includes(name)) {
      return { name: "shell", args: { ...args, interpreter: name } };
    }
    // With a single interpreter the schema forbids a selector. Never change the requested dialect.
    if (choice === undefined && typeof shell.description === "string" && shell.description.startsWith(`Only ${name} is available.`)) {
      return { name: "shell", args };
    }
    return direct;
  }
  const mode = Object.entries(FILE_BATCH_READERS).find(([, tool]) => tool === name)?.[0];
  if (mode && offered.has("read")) return { name: "read", args: { items: [{ mode, ...args }] } };
  if ((name === "edit_file" || name === "multi_edit") && offered.has("edit")) {
    const { path, ...change } = args;
    const edits = name === "edit_file" ? [change] : change.replacements;
    return { name: "edit", args: { items: [{ path, edits }] } };
  }
  const action = Object.entries(FILE_BATCH_ACTIONS).find(([, tool]) => tool === name)?.[0];
  return action && offered.has(action) ? { name: action, args: { items: [args] } } : direct;
}
