import type { TranslateFn } from "../i18n/translate.js";
import { formatApprovalArgs } from "../shared/approval-args-display.js";
import { displayHostPath } from "../shared/display-safe-text.js";
import { isRecord } from "../shared/is-record.js";
import { resolveUserApprovalVerdict, type ApprovalRuleSave } from "../shared/permissions-events.js";
import type { ApprovalCardContent, RequestedOutputCardChoice } from "../shared/requested-output-card.js";
import { approvalAction } from "./approval-action.js";
import { approvalAskReason, approvalSandboxSummary } from "./approval-card-wording.js";
import {
  conversationAskDecisionModel, folderScopesOf, isMcpElicitationRequest, networkAnswer, networkDecisionModel, requestDecisionModel, shellRuleSaveFor,
} from "./approval-decision-model.js";
import type { ApprovalDecision, ApprovalRequest } from "./approval-gate.js";
import { protectedControlEntryFor } from "./sensitive-paths.js";

/** What one button of the card does: what is saved first, if anything, and the answer the gate gets. */
interface PageCardAnswer {
  readonly record?: Record<string, unknown>;
  readonly decision: Omit<ApprovalDecision, "requestId" | "nonce" | "hmac">;
}

/** A conversation's approval card as the paired page shows it. Both halves are made here; the page sends back only which button was pressed. */
export interface PageApprovalCard {
  readonly content: ApprovalCardContent;
  readonly answers: Partial<Record<RequestedOutputCardChoice, PageCardAnswer>>;
}

// Ave's own folder holds the mode, the rules and what is installed; the other two name the servers and skills of a project.
const SETTINGS_ENTRIES = ["application-home", "runtime-settings-file", ".mcp.json", ".agents"];
const namesSettings = (entry: string | undefined): boolean => entry !== undefined && SETTINGS_ENTRIES.includes(entry.split("/")[0]);

/** Whether an allowed card would change Ave's mode, rules or installed extensions by writing their files. */
function changesSettings(request: Pick<ApprovalRequest, "toolCategory" | "reasonDetail" | "shellReasons" | "target" | "evaluationContext">): boolean {
  if (request.toolCategory === "read") return false;
  if (namesSettings(request.reasonDetail?.protectedEntry)) return true;
  if (request.shellReasons?.some(({ code, names, more }) => code === "protected-path" && (more === true || names === undefined || names.some(namesSettings)))) return true;
  // Another reason may stand on the card in place of the protected one, so the targets are looked at themselves.
  return [request.target?.filePath, request.target?.canonicalPath, ...request.evaluationContext?.targetFilePaths ?? []]
    .some((path) => path !== undefined && namesSettings(protectedControlEntryFor(path, undefined, { inspectHostFiles: false })));
}

/** Cards that are answered at the computer: a start without isolation, a change of Ave's own settings, and a form, which the page does not draw. */
export function answeredAtComputer(request: ApprovalRequestFacts): boolean {
  return request.kind === "extension-start" || changesSettings(request)
    || isMcpElicitationRequest(request as ApprovalRequest) && isRecord(request.args) && request.args.requestedSchema !== undefined;
}
type ApprovalRequestFacts = Pick<ApprovalRequest, "kind" | "source" | "toolName" | "args" | "toolCategory" | "reasonDetail" | "shellReasons" | "target" | "evaluationContext">;

const DENY: PageCardAnswer = { decision: { choice: "deny-once" } };

/** The same answers as the window's card for this request, without the ones that reach past the conversation. */
function answersOf(request: ApprovalRequest): PageApprovalCard["answers"] {
  if (answeredAtComputer(request)) return {};
  // A site card has no "once": a site opens for the conversation or not at all.
  if (request.browserSite !== undefined) return { "deny-once": DENY, "allow-session": { decision: { choice: "allow-once", browserSiteChoice: "this-site" } } };
  if (request.userOwnedSurface !== undefined && request.userOwnedSurfaceReviewFallback !== true) {
    return {
      "deny-once": DENY,
      "allow-once": { decision: { choice: "allow-once", userOwnedSurfaceChoice: "ask" } },
      "allow-session": { decision: { choice: "allow-once", userOwnedSurfaceChoice: "allow" } },
    };
  }
  const { egressHost } = request;
  if (egressHost !== undefined) {
    if (request.explicitAskRule) {
      const conversation = request.allowedChoices?.includes("allow-session") === true;
      return {
        "deny-once": DENY,
        "allow-once": { decision: { choice: "allow-once", egressScope: "once" } },
        ...(conversationAskDecisionModel(conversation).options["allow-session"].offered
          ? { "allow-session": { decision: { choice: "allow-session", egressScope: "once" } } } : {}),
      };
    }
    const answer = (choice: RequestedOutputCardChoice): PageCardAnswer => {
      const { choice: gate, egressScope } = networkAnswer(egressHost, choice, undefined);
      return { decision: { choice: gate, ...(egressScope === undefined ? {} : { egressScope }) } };
    };
    return {
      "deny-once": answer("deny-once"),
      "allow-once": answer("allow-once"),
      ...(networkDecisionModel(egressHost, request.sessionId).options["allow-session"].offered ? { "allow-session": answer("allow-session") } : {}),
    };
  }
  const session = conversationAnswer(request);
  return {
    "deny-once": DENY,
    ...(request.allowedChoices === undefined || request.allowedChoices.includes("allow-once") ? { "allow-once": { decision: { choice: "allow-once" } } } : {}),
    ...(session === undefined ? {} : { "allow-session": session }),
  };
}

function conversationAnswer(request: ApprovalRequest): PageCardAnswer | undefined {
  const model = requestDecisionModel(request, false);
  if (!model.options["allow-session"].offered) return undefined;
  const folder = folderScopesOf(request);
  if (request.allowedChoices?.includes("allow-session") && folder === null) return { decision: { choice: "allow-session" } };
  const record = (rule?: ApprovalRuleSave) => ({
    args: "{}", decision: "allow", scope: "session", verdictAtApproval: resolveUserApprovalVerdict(request), nlJustification: null,
    ...(rule === undefined ? {} : { rule }),
  });
  switch (model.variant) {
    // The rule is saved for the conversation, and this command itself is answered once.
    case "shell":
    case "git-bash": return { record: record(shellRuleSaveFor(model, request.shellRule, "allow-session", undefined)), decision: { choice: "allow-once" } };
    case "path-grant": return folder?.session?.path === undefined ? undefined : { decision: { choice: "allow-session", rememberPattern: folder.session.path } };
    case "exact": return { record: record(), decision: { choice: "allow-session" } };
    default: return undefined;
  }
}

const CHOICES = ["allow-session", "deny-once", "allow-once"] as const satisfies readonly RequestedOutputCardChoice[];

/** `request` is the masked card the window gets; nothing of its signature goes into the content. */
export function pageApprovalCard(request: ApprovalRequest, translate: TranslateFn): PageApprovalCard {
  const answers = answersOf(request);
  const action = approvalAction(request, translate);
  const argsText = formatApprovalArgs(request.args);
  const folder = request.executionCwd ?? request.outOfAllowedDir?.suggestedParent ?? undefined;
  const isolation = approvalSandboxSummary(request, translate);
  return {
    answers,
    content: Object.freeze({
      kind: "approval",
      title: action.title,
      text: request.egressHost !== undefined ? `${request.egressHost.host}:${request.egressHost.port}` : action.primary ?? request.browserSite ?? argsText,
      reason: approvalAskReason(request, translate) ?? request.reason,
      argsText,
      ...(request.requestingAgentTitle === undefined ? {} : { helper: translate("toolApprovalDialog.requestingAgent", { title: request.requestingAgentTitle }) }),
      ...(folder === undefined ? {} : { folder: displayHostPath(folder) }),
      ...(isolation === null ? {} : { isolation: isolation.value }),
      choices: CHOICES.filter((choice) => answers[choice] !== undefined),
    }),
  };
}
