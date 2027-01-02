import { join } from "node:path";

import { hostExecutable } from "../main/host-resources.js";
import { hostScriptRuntimePaths, isWindowsWorkbookScript } from "../main/host-script-runtime.js";
import { parsePowerShellCommand, powerShellStartedCommands } from "../permissions/rules/powershell-exfiltration.js";
import type { PowerShellArgument, PowerShellAstSummary } from "./powershell-ast.js";

const CALLS_AS_NODE = /^\s*\$env:ELECTRON_RUN_AS_NODE\s*=\s*(['"])1\1\s*;\s*(?=&)/u;
const BETWEEN_WORDS = /^(?:[ \t]|`\r?\n)+/u;
const MERGED_ERRORS = /^[ \t]+2>&1$/u;

/**
 * The one call of `$env:ELECTRON_RUN_AS_NODE='1'; & 'runtime' 'script' …`, from Ave's own reading of the text, as PowerShell's parser would
 * give it. Every character of the line belongs to that form; any other line gives no command, and so gets none of the rights of such a call.
 */
export function readHostScriptLine(source: string): PowerShellAstSummary {
  const summary: PowerShellAstSummary = { errors: [], commands: [], redirections: [], unsupported: [] };
  const prefix = CALLS_AS_NODE.exec(source)?.[0];
  if (prefix === undefined) return summary;
  const [call, ...others] = powerShellStartedCommands(parsePowerShellCommand(source)) ?? [];
  const { words, written } = call ?? {};
  if (words === undefined || written === undefined || words.length !== written.length || others.length > 0) return summary;
  const end = source.trimEnd().length;
  let at = prefix.length + 1;
  const read: PowerShellArgument[] = [];
  for (const [index, text] of written.entries()) {
    at += BETWEEN_WORDS.exec(source.slice(at, end))?.[0].length ?? 0;
    if (!source.startsWith(text, at)) return summary;
    const extent = { start: at, end: at + text.length }, value = words[index];
    read.push(typeof value === "string" && !/^[-\u2013-\u2015]/u.test(text) ? { kind: "literal", text, value, ...extent } : { kind: "dynamic", text, ...extent });
    at = extent.end;
  }
  if (at !== end && !MERGED_ERRORS.test(source.slice(at, end))) return summary;
  const name = words[0] ?? null;
  return { ...summary, commands: [{ name, text: source.slice(prefix.length, end), arguments: read }] };
}

/** Whether a text names both the runtime and the workbook script, however it is quoted: only the exact form may start that script. */
export function namesWorkbookEdit(source: string): boolean {
  const folder = hostScriptRuntimePaths()?.bundledScriptsDirectory;
  const script = folder === undefined ? undefined : join(folder, "edit-xlsx.cjs");
  if (script === undefined || !isWindowsWorkbookScript(script)) return false;
  const plain = (text: string) => text.replace(/['"`\u2018-\u201e]/gu, "").replaceAll("/", "\\").toLowerCase();
  const text = plain(source);
  return text.includes(plain(hostExecutable())) && text.includes(plain(script));
}
