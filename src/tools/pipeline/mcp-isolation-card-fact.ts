import type { ApprovalRequestInput } from "../../permissions/approval-gate.js";
import { isMcpServerWrapped } from "../../permissions/sandbox-capability.js";
import type { Tool } from "../base.js";

/** Says on the card that the server itself runs isolated. The graded `sandboxCapability` describes the app's extension isolation, so it cannot say this. */
export function mcpIsolationCardFact(tool: Pick<Tool, "source" | "mcpServerId">): Pick<ApprovalRequestInput, "mcpServerIsolated"> {
  return tool.source === "mcp" && tool.mcpServerId !== undefined && isMcpServerWrapped(tool.mcpServerId)
    ? { mcpServerIsolated: true } : {};
}
