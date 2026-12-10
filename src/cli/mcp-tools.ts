/**
 * cli/mcp-tools.ts — the `ave mcp` tool list, derived from the app command table.
 *
 * One tool per row a caller can run (read, write, send, approval); app-only rows get none. Names, input schemas,
 * descriptions and annotations all come from the row, so the tools cannot drift from the CLI or the docs. Annotations
 * are hints for the client only: the host decides every call.
 */
import { z } from "zod";
import { APP_COMMANDS, appCommandToolName, type AppCommandArg, type AppCommandSpec } from "../contract/app-commands.js";

interface AppCommandToolAnnotations {
  readOnlyHint: boolean;
  destructiveHint: boolean;
}

interface AppCommandTool {
  readonly spec: AppCommandSpec;
  readonly name: string;
  readonly description: string;
  readonly inputSchema: z.ZodObject;
  readonly annotations: AppCommandToolAnnotations;
}

const ROWS: readonly AppCommandSpec[] = APP_COMMANDS;

/** Display-only claims that feed `caller`; never an authority input. */
const CALLER_CLAIMS = {
  claimedAgent: z.string().optional().describe("Who is asking, as your own claim, shown on approval cards (for example claude-code)."),
  claimedTitle: z.string().optional().describe("What the request is for, as your own claim, shown on approval cards."),
};

function argSchema(arg: AppCommandArg): z.ZodType {
  const base = arg.type === "string" ? z.string()
    : arg.type === "strings" ? z.array(z.string())
    : arg.type === "number" ? z.number()
    : arg.type === "boolean" ? z.boolean()
    : z.json();
  const described = base.describe(arg.summary);
  return arg.required ? described : described.optional();
}

function toolDescription(spec: AppCommandSpec): string {
  const parts = [spec.summary];
  if (spec.doc) parts.push(spec.doc);
  if (spec.class === "approval") parts.push("Asks the user in Ave first (an approval card) and waits for the answer.");
  if (spec.class === "send") parts.push("Starts an agent turn in Ave; its tool calls ask for permission as usual.");
  parts.push(`Returns: ${spec.output}`);
  return parts.join("\n\n");
}

/** The tools `ave mcp` serves: every runnable row, or only the reads with `readOnly`. */
export function appCommandTools(options: { readOnly?: boolean } = {}): AppCommandTool[] {
  return ROWS
    .filter((spec) => spec.class !== "app-only" && (!options.readOnly || spec.class === "read"))
    .map((spec) => ({
      spec,
      name: appCommandToolName(spec.id),
      description: toolDescription(spec),
      inputSchema: z.object({ ...Object.fromEntries(spec.args.map((arg) => [arg.name, argSchema(arg)])), ...CALLER_CLAIMS }),
      annotations: { readOnlyHint: spec.class === "read", destructiveHint: spec.class === "approval" },
    }));
}
