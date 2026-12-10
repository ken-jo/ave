import {
  STAGE_REPORT_EVIDENCE_MAX,
  STAGE_REPORT_FAILURE_TOOL,
  STAGE_REPORT_WHAT_MAX,
  type StageReportedFailure,
} from "../shared/workflow-template-types.js";
import { createDynamicTool, type Tool, type ToolExecutionResult } from "./base.js";

/** Records the report for the stage that owns this copy. Returns false when the stage is already ending. */
export type StageFailureReporter = (failure: StageReportedFailure) => boolean;

const DESCRIPTION = "Call this when the task or its environment is broken and the stage cannot be done: a missing file or tool, "
  + "a failing service, or contradictory instructions. Say what is broken and how you noticed it. Never include a secret value "
  + "or file contents. Nobody answers during this run: the stage ends at once as a reported failure, and the user reads your "
  + "reason on the work board.";

function refused(reason: string): ToolExecutionResult {
  return { output: reason, isError: true };
}

function parseReport(raw: unknown): StageReportedFailure | string {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return "Input must be an object with `what`.";
  const input = raw as Record<string, unknown>;
  if (Object.keys(input).some(key => key !== "what" && key !== "evidence")) return "Only `what` and `evidence` are accepted.";
  if ([input.what, input.evidence].some(value => typeof value === "string" && value.includes("\0"))) return "Text must not contain NUL characters.";
  const what = typeof input.what === "string" ? input.what.trim() : "";
  if (what.length === 0 || what.length > STAGE_REPORT_WHAT_MAX) return `\`what\` must be 1 to ${STAGE_REPORT_WHAT_MAX} characters.`;
  if (input.evidence === undefined) return { what };
  const evidence = typeof input.evidence === "string" ? input.evidence.trim() : undefined;
  if (evidence === undefined || evidence.length > STAGE_REPORT_EVIDENCE_MAX) return `\`evidence\` must be text of at most ${STAGE_REPORT_EVIDENCE_MAX} characters.`;
  return evidence.length > 0 ? { what, evidence } : { what };
}

/**
 * The host's run-failure report tool. Without a reporter this is the main-registry entry: hidden from every model and refusing
 * every call, so an interactive chat can neither see nor use it. A stage engine builds a visible copy bound to its own stage.
 */
export function createStageReportFailureTool(reporter?: StageFailureReporter): Tool {
  return createDynamicTool({
    name: STAGE_REPORT_FAILURE_TOOL,
    description: DESCRIPTION,
    source: "builtin",
    // It changes host state (its own stage's ending), so it is not a read. The unattended lane admits it by identity.
    category: "write",
    unattendedEffect: "safe",
    modelVisible: reporter !== undefined,
    isReadOnly: () => false,
    jsonSchema: {
      type: "object",
      additionalProperties: false,
      required: ["what"],
      properties: {
        what: { type: "string", minLength: 1, maxLength: STAGE_REPORT_WHAT_MAX, description: "What is broken, in one or two sentences." },
        evidence: { type: "string", maxLength: STAGE_REPORT_EVIDENCE_MAX, description: "How you noticed it, for example the error you saw. No secrets or file contents." },
      },
    },
    async execute(rawInput) {
      if (!reporter) return refused("This tool is only available inside an unattended workflow stage.");
      const report = parseReport(rawInput);
      if (typeof report === "string") return refused(report);
      if (!reporter(report)) return refused("This stage is already ending; the report was not recorded.");
      return { output: "Recorded. This stage now ends as a reported failure; stop working.", isError: false };
    },
  });
}
