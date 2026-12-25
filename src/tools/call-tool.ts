import { createDynamicTool, type Tool } from "./base.js";
import { CALL_TOOL_NAME } from "./registry.js";
import { t } from "../i18n/index.js";

/**
 * Passes a call on to a tool that is offered but not in the tool list. The conversation loop turns it into a call of the
 * named tool before anything else reads it, so this definition never executes; direct execution must fail closed.
 */
export function createCallTool(): Tool {
  return createDynamicTool({
    name: CALL_TOOL_NAME,
    description: t("be_tools.callToolDescription"),
    source: "builtin",
    category: "read",
    // An unattended stage is shown its whole fixed list; it has nothing to pass on.
    requiresAttendedStage: true,
    isReadOnly: () => true,
    jsonSchema: {
      type: "object",
      required: ["name", "arguments"],
      properties: {
        name: { type: "string", description: t("be_tools.callToolNameDescription") },
        arguments: { type: "object", description: t("be_tools.callToolArgumentsDescription") },
      },
    },
    execute: async () => ({ output: t("be_tools.callToolLoopError"), isError: true }),
  });
}
