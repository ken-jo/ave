import { exactDataRecord, isPlainRecord } from "../../shared/is-record.js";
import { BashToolInputSchema, PowerShellToolInputSchema } from "../../tools/shell-tools.js";
import type { ToolSchema } from "../llm/types.js";

const SHELL_INPUTS = {
  bash: BashToolInputSchema.strict(),
  powershell: PowerShellToolInputSchema.strict(),
};

type Interpreter = keyof typeof SHELL_INPUTS;

function interpreters(available: ReadonlyMap<string, ToolSchema>): Interpreter[] {
  const names: Interpreter[] = [];
  for (const name of ["bash", "powershell"] as const) {
    const schema = available.get(name);
    if (!schema) continue;
    if (schema.name !== name) return [];
    names.push(name);
  }
  return names;
}

// Rewrite only help text. Keep restrictions, outcome paging, and platform-specific routing advice.
function shellHelp(text: string): string {
  return text
    .replace(/Prefer (?:the dedicated tools when one fits: )?grep_files\b[^.]*\./g,
      "Prefer read (file, document, entries, glob, grep or result), write, edit, move, delete, copy or open when appropriate.")
    .replace(/\bread_file using result\.toolUseId\b|\bread_tool_result_chunk\b/g, "read with mode=result and toolUseId")
    .replace(/\bcopy_path\b/g, "copy")
    .replace(/\b(?:read_file|list_files|read_document|glob_files|grep_files)\b/g, "read")
    .replace(/\b(?:edit_file|apply_patch)\b/g, "edit")
    .replace(/\b(write|move|delete)_file\b/g, "$1")
    .replace(/\bopen_document\b/g, "open");
}

/** Only the canonical builtins offered for this request may contribute a dialect. */
export function shellToolSchema(available: ReadonlyMap<string, ToolSchema>): ToolSchema | undefined {
  const names = interpreters(available);
  const first = names[0];
  const base = first && available.get(first);
  if (!base) return undefined;
  const other = names.length === 2 ? available.get("powershell") : undefined;
  const properties = { ...base.inputSchema.properties };
  for (const [key, field] of Object.entries(properties)) {
    if (!isPlainRecord(field) || typeof field.description !== "string") continue;
    const prefix = other && (key === "run_in_background" || key === "cwd") ? "Bash: " : "";
    const suffix = other && key === "cwd" ? " PowerShell: working directory for this call." : "";
    properties[key] = { ...field, description: prefix + shellHelp(field.description) + suffix };
  }
  if (other) {
    properties.interpreter = { type: "string", enum: names, description: "Choose the requested interpreter. Never substitute another." };
  }
  return {
    name: "shell",
    get description() {
      const help = shellHelp(base.description);
      if (!other) return `Only ${first} is available. ${help}`;
      return `Choose interpreter explicitly. Bash: ${help} PowerShell: ${shellHelp(other.description)}`;
    },
    inputSchema: {
      ...base.inputSchema,
      properties,
      ...(other ? { required: [...(base.inputSchema.required ?? []), "interpreter"] } : {}),
    },
  };
}

/** Resolve before authorization. The command, omitted defaults and every other original argument stay intact. */
export function resolveShellTool(
  input: Record<string, unknown>,
  available: ReadonlyMap<string, ToolSchema>,
): { name: string; input: Record<string, unknown> } {
  const names = interpreters(available);
  if (!names.length) throw new Error("No shell is available.");
  const raw = isPlainRecord(input) && !Object.hasOwn(input, "__proto__") && exactDataRecord(input, Object.keys(input));
  if (!raw || Object.values(raw).includes(undefined)) throw new Error("Invalid shell arguments.");
  const { interpreter, ...args } = raw;
  if (names.length === 1 && Object.hasOwn(raw, "interpreter")) throw new Error("Omit interpreter for the only available shell.");
  const name = names.length === 1 ? names[0] : names.find(candidate => candidate === interpreter);
  if (!name) throw new Error("Choose an available interpreter.");
  if (name === "powershell" && args.run_in_background === true) throw new Error("PowerShell requires foreground execution.");
  const fields = available.get(name)?.inputSchema.properties;
  if (!fields || Object.keys(args).some(key => !Object.hasOwn(fields, key)) || !SHELL_INPUTS[name].safeParse(args).success) {
    throw new Error("Invalid shell arguments.");
  }
  return { name, input: args };
}
