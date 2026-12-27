import { revealHiddenCharacters } from "../../../../shared/display-safe-text.js";
import type { TranslateFn } from "../../../../i18n/translate.js";
import { isRecord } from "../../../../shared/is-record.js";
import { approvalFileData } from "../../../../shared/approval-file-data.js";
import { formatBytes } from "../../../../lib/turn-summary-format.js";
import type { ApprovalRequest } from "../../types.js";
import { builtinApprovalAction } from "./builtin-approval-action.js";

const MAX_FILE_NAME_CHARACTERS = 80;

/** The arguments as the card shows them: encoded file content is named by size, type and name. The request itself is untouched. */
function argsPreview(args: Record<string, unknown>, t: TranslateFn): string {
  return JSON.stringify(args, function (this: unknown, _key: string, value: unknown) {
    const data = approvalFileData(value, this);
    if (data === undefined) return value;
    const name = [...(data.name ?? "")];
    // The size is ours and comes first; type and name are only what the arguments state.
    return [
      t("approvalAction.fileData", { size: `${data.approximate ? "~" : ""}${formatBytes(data.bytes)}` }),
      data.type,
      name.length > MAX_FILE_NAME_CHARACTERS ? `${name.slice(0, MAX_FILE_NAME_CHARACTERS - 1).join("")}…` : data.name,
    ].filter(Boolean).join(", ");
  }, 2);
}

export function approvalAction(request: ApprovalRequest, t: TranslateFn): { title: string; primary: string | null } {
  const args = isRecord(request.args) ? request.args : {};
  if (request.browserSite) return { title: t("toolApprovalDialog.siteTitle", { origin: new URL(request.browserSite).origin }), primary: null };
  if (request.kind === "egress-host") return { title: t("egressApprovalCard.dockTitle"), primary: null };
  if (request.kind === "extension-start") return { title: t("extensionStartCard.title"), primary: null };
  if (request.source === "builtin") return builtinApprovalAction(request, t);
  const scope = request.approvalMemory?.kind === "key" ? request.approvalMemory.scope : undefined;
  if (request.source === "mcp" || request.source === "plugin" || request.kind === "agent-action") {
    const server = scope?.kind === "mcp-tool" ? scope.serverId : request.sourcePluginId;
    const tool = scope?.kind === "mcp-tool" ? scope.toolName : request.toolName;
    if (server) return { title: t("toolApprovalDialog.externalActionTitle", { server, tool }), primary: revealHiddenCharacters(argsPreview(args, t), { lineBreaks: false }) };
  }
  return { title: t(request.kind === "agent-action" ? "toolApprovalDialog.agentActionTitle" : "toolApprovalDialog.toolApprovalTitle"), primary: null };
}
