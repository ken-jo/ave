import { isIdStandInTitle } from "../../../shared/conversation-title.js";
import { requestsScheduleChatLink } from "../../../shared/routines-types.js";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
  type ReactNode,
} from "react";
import {
  isSessionOnlyApprovalMemoryScope,
  resolveUserApprovalVerdict,
  type ApprovalRuleSave,
  type UserApprovalScope,
  type UserApprovalVerdict,
} from "../../../shared/permissions-events.js";
import { Badge } from "../../../components/ui/badge.js";
import { Button } from "../../../components/ui/button.js";
import { Checkbox } from "../../../components/ui/checkbox.js";
import { Label } from "../../../components/ui/label.js";
import { NativeSelect, NativeSelectOption } from "../../../components/ui/native-select.js";
import { ChevronDown } from "lucide-react";
import { buildApprovalScopeOptions } from "../../../permissions/approval-scope-options.js";
import { SOURCE_BADGE } from "../constants.js";
import { useApprovalSurfaceNotice, type ApprovalDecisionExtras } from "../hooks/use-approval.js";
import { HOME_FOLDER_REFUSED } from "../../../shared/permissions-events.js";
import { EgressHostApprovalCard } from "./permissions/EgressHostApprovalCard.js";
import { BrowserSiteApprovalCard } from "./permissions/BrowserSiteApprovalCard.js";
import { ExtensionStartApprovalCard } from "./permissions/ExtensionStartApprovalCard.js";
import { UserOwnedSurfaceApprovalCard, type HostTerminalCommandFacts } from "./permissions/UserOwnedSurfaceApprovalCard.js";
import type { ReviewerSuggestion } from "../hooks/use-permission-signals.js";
import type { ApprovalChoice, ApprovalRequest } from "../types.js";
import { canonicalStringify as canonicalStringifyForRenderer } from "../../../shared/canonical-json.js";
import { formatApprovalArgs } from "../../../shared/approval-args-display.js";
import { isNonUserTrustOrigin, trustOriginLabel } from "../utils/trust-origin-label.js";
import { getActiveSurface } from "../preview/active-surface.js";
import {
  ReviewRow,
  categoryLabel,
  levelBadgeClass,
  pickSummary,
  reviewBoxClass,
  reviewTitleForCategory,
  riskLevelKoLabel,
  sensitivityLabel,
  type ParsedSummary,
  type ReviewBasisRow,
} from "./permissions/PermissionDecisionCard.js";
import {
  formatEvaluationLimits,
  PermissionEvaluationContextPanel,
} from "./permissions/PermissionEvaluationContextPanel.js";
import { useTranslation } from "../../../i18n/react.js";
import { t } from "../../../i18n/runtime.js";
import {
  parseElicitationSchema,
  type ElicitationEnumValue,
  type ElicitationFieldKind as ElicitationSchemaFieldKind,
} from "../../../shared/mcp-elicitation-schema.js";
import { displayHostPath, displayUrl, hasHiddenCharacters, middleTruncate, revealHiddenCharacters } from "../../../shared/display-safe-text.js";
import { isRecord } from "../../../shared/is-record.js";
import { approvalActionSummary } from "../../../shared/approval-action-summary.js";
import { ApprovalEditDiff, ApprovalWritePreview } from "./permissions/ApprovalEditDiff.js";
import { approvalAction } from "./permissions/approval-action.js";
import { builtinOutsidePathHeadline, builtinReplacementNote } from "./permissions/builtin-approval-action.js";
import { TEST_IDS } from "../../../shared/test-ids.js";
import type { RiskLevel, ToolCategory } from "../../../shared/permission-review-status.js";
import { commandRouteBackendDetail, commandRouteLabel, shellExecutionEnvironmentFacts, shellExecutionEnvironmentNotices } from "../../../shared/shell-execution-environment.js";
import { terminalCommandLookalikes } from "../../../shared/terminal-command-lookalikes.js";
import { ScheduleFilesSwitch } from "./schedule/ScheduleFilesSwitch.js";
import { ApprovalDecisionBar, committedAllowChoice, decisionSlotsDisabled, editedRuleFor, useApprovalDecisionState } from "./permissions/ApprovalDecisionBar.js";
import { ApprovalHelp } from "./permissions/ApprovalHelp.js";
import { choiceOutcomeText, describeChoiceOutcome, evidenceScopeText, outsideSandboxText, shellProjectTargetText } from "./permissions/approval-choice-outcome.js";
import { useApprovalHelp } from "../hooks/use-approval-help.js";
import {
  allowRefusalKey,
  exactDecisionModel,
  oneShotDecisionModel, conversationAskDecisionModel,
  offersFloorSessionWaiver,
  FOLDER_ALLOW_LABEL_KEY,
  pathGrantDecisionModel,
  ruleSaveErrorText,
  shellRuleSaveFor,
  shellDecisionModel,
  offeredRulesOnly,
  noSavedAllow,
  type ApprovalCardChoice,
  type RememberingChoice,
} from "./permissions/approval-decision.js";

type ElicitationFieldKind = ElicitationSchemaFieldKind;
type ElicitationFormValue = string | boolean;

type ElicitationEnumOption = {
  key: string;
  label: string;
  value: unknown;
};

type ElicitationField = {
  name: string;
  label: string;
  description?: string;
  kind: ElicitationFieldKind;
  required: boolean;
  defaultValue?: unknown;
  enumOptions?: ElicitationEnumOption[];
};

type ElicitationSchemaParseResult =
  | { supported: true; fields: ElicitationField[] }
  | { supported: false; fields: [] };

const INTEGER_INPUT_RE = /^[+-]?\d+$/;
/** Shown for an enum member whose natural label would be blank (the empty string). The member is still offered; dropping it, or
 * rejecting the whole schema over it, would leave the user unable to answer a request the resolver considers perfectly valid. */
const EMPTY_ENUM_OPTION_LABEL = '""';

const UNSUPPORTED_ELICITATION_SCHEMA: ElicitationSchemaParseResult = { supported: false, fields: [] };

/** The dedicated card that draws `request` instead of this one, or null when this card draws it. The render routes on this, and
 * only this card carries the approval help, so the help's first automatic opening is never spent on a card without it. */
function dedicatedCardOf(request: ApprovalRequest): "browser-site" | "user-owned-surface" | "extension-start" | "egress-host" | null {
  if (request.browserSite !== undefined) return "browser-site";
  if (request.userOwnedSurface !== undefined && request.userOwnedSurfaceReviewFallback !== true) return "user-owned-surface";
  if (request.kind === "extension-start") return "extension-start";
  if (request.kind === "egress-host") return "egress-host";
  return null;
}

// A worded code whose host reason names a source, signal or analysis keeps that reason as a details row.
const HOST_REASON_DETAIL_CODES: ReadonlySet<string> = new Set(["other-principal", "exfiltration-guardrail", "rule-analysis-ask"]);

function isBoilerplateApprovalReason(value: string): boolean {
  const normalized = value.trim();
  return !normalized || /^user confirmation required(?:\s*\([^)]*\))?[.!]?$/i.test(normalized)
    || /^approval required(?:\s*\([^)]*\))?[.!]?$/i.test(normalized)
    || /^상태 변경 도구\s*\([^)]*\)$/.test(normalized)
    || /\(\s*(?:category|trust)\s*:[^)]+\)\s*$/i.test(normalized);
}

/** One line per thing a shell command does that made the host ask. Up to three names, each escaped and cut; a file in the working directory is shown from there. */
function shellAskReasonText(
  { code, names, more }: NonNullable<ApprovalRequest["shellReasons"]>[number], cwd: string | undefined, translate: typeof t,
): string {
  const whole = (value = "") => revealHiddenCharacters(value, { lineBreaks: true });
  const listed = (name: (value: string) => string = (value) => value) => names === undefined ? undefined
    : [...names.map((value) => middleTruncate(revealHiddenCharacters(name(value), { lineBreaks: true }))), ...(more ? ["…"] : [])].join(", ");
  switch (code) {
    case "secret-read": {
      const file = listed((name) => fromWorkingDirectory(displayHostPath(name), displayHostPath(cwd ?? "").replace(/[\\/]+$/u, "")));
      return file === undefined ? translate("toolApprovalDialog.reasonSecretRead") : translate("toolApprovalDialog.reasonSecretReadFile", { file });
    }
    case "protected-path": return protectedPathReason(listed((name) => protectedEntryName(name, translate)), translate);
    case "uncertain-target": {
      const target = listed();
      return target === undefined ? translate("toolApprovalDialog.reasonUncertainTarget") : translate("toolApprovalDialog.reasonUncertainTargetNamed", { target });
    }
    // Where a new repository goes is shown uncut.
    case "repository-clone": return translate("toolApprovalDialog.reasonRepositoryClone", { source: whole(names?.[0]), folder: whole(names?.[1]) });
    case "repository-create": return translate("toolApprovalDialog.reasonRepositoryCreate", { folder: whole(names?.[0]) });
    case "critical-delete": return translate("toolApprovalDialog.reasonCriticalDelete", { path: whole(displayHostPath(names?.[0] ?? "")) });
    case "drive-removal": return translate("toolApprovalDialog.reasonDriveRemoval");
    case "project-escape": return translate("toolApprovalDialog.reasonProjectEscapeShell");
  }
}

// Only a drive path ignores case.
function fromWorkingDirectory(path: string, root: string): string {
  const folded = (value: string) => /^[a-z]:/iu.test(root) ? value.toLowerCase() : value;
  const inside = root !== "" && /[\\/]/u.test(path.charAt(root.length)) && folded(path.slice(0, root.length)) === folded(root);
  return inside ? path.slice(root.length + 1) : path;
}

function protectedEntryName(entry: string, translate: typeof t): string {
  return entry === "application-home" ? translate("toolApprovalDialog.protectedEntryApplicationHome")
    : entry === "runtime-settings-file" ? translate("toolApprovalDialog.protectedEntryRuntimeSettings") : entry;
}

function protectedPathReason(entry: string | undefined, translate: typeof t): string {
  if (entry === undefined) return translate("toolApprovalDialog.reasonProtectedPathGeneric");
  return translate("toolApprovalDialog.reasonProtectedPath", { entry: revealHiddenCharacters(protectedEntryName(entry, translate), { lineBreaks: true }) });
}

/** A translated sentence with one path in it: the words in the text font, the path in the code font. */
function sentenceWithPath(translate: typeof t, key: string, path: string): ReactNode {
  const [before, after = ""] = translate(key, { path: "\u0000" }).split("\u0000");
  return <>{before}<code className="font-mono">{path}</code>{after}</>;
}

/** An extension's host-mediated effect: its kind, and where it lands (the method, and its target when it names one). */
function pluginEffect(args: unknown): { effect: string; where: string } {
  const fields = typeof args === "object" && args !== null ? args as { effect?: unknown; methodPath?: unknown; target?: unknown } : {};
  const method = typeof fields.methodPath === "string" ? fields.methodPath : "";
  return {
    effect: typeof fields.effect === "string" ? fields.effect : "",
    where: typeof fields.target === "string" && fields.target ? `${method} → ${fields.target}` : method,
  };
}

/** The host's reason for asking, worded from its code. A protected entry is a list name (`.git`) or one of two host namespaces. */
function approvalAskReason(
  request: Pick<ApprovalRequest, "reason" | "reasonCode" | "reasonDetail" | "target" | "targetAbsent" | "shellReasons" | "executionCwd" | "sourcePluginId" | "approvalScope" | "args">,
  translate: typeof t,
): string | null {
  const shellReason = request.shellReasons?.[0];
  if (shellReason && (request.reasonCode === "secret-read" || request.reasonCode === "protected-path" || request.reasonCode === "project-escape")) {
    return shellAskReasonText(shellReason, request.executionCwd, translate);
  }
  switch (request.reasonCode) {
    // The floor covers a link that leads out and an operand that walks out with parent segments; only the first has a second location.
    case "project-escape": return translate(request.target?.canonicalPath ? "toolApprovalDialog.reasonProjectEscape" : "toolApprovalDialog.reasonProjectEscapeOperand");
    case "secret-read": return translate("toolApprovalDialog.reasonSecretRead");
    // A write where no file is yet creates one; "change" would contradict the card title.
    case "file-write": return translate(request.targetAbsent === true ? "toolApprovalDialog.reasonFileCreate" : "toolApprovalDialog.reasonFileWrite");
    case "shell-analysis-limit": return translate("toolApprovalDialog.reasonShellAnalysisLimit");
    case "other-principal": return translate("toolApprovalDialog.reasonOtherPrincipal");
    case "shell-approval": return translate("toolApprovalDialog.reasonShellApproval");
    case "network-approval": return translate("toolApprovalDialog.reasonNetworkApproval");
    case "external-tool": return translate("toolApprovalDialog.reasonExternalTool");
    case "exfiltration-guardrail": return translate("toolApprovalDialog.reasonExfiltration");
    case "manual-rerun": return translate("toolApprovalDialog.reasonManualRerun");
    case "automation-paused": return translate("toolApprovalDialog.reasonAutomationPaused");
    case "review-required": return translate("toolApprovalDialog.reasonReviewRequired");
    case "reviewer-human-required": return translate("toolApprovalDialog.reasonReviewerHumanRequired");
    case "rule-analysis-ask": return translate("toolApprovalDialog.reasonRuleAnalysisAsk");
    case "destination-rule-ask": return translate("toolApprovalDialog.reasonDestinationRuleAsk");
    case "sandbox-unavailable": return translate("toolApprovalDialog.reasonSandboxUnavailable");
    // The host reason of a rule ask is the matched rule, not a sentence.
    case "rule-ask": return translate("toolApprovalDialog.reasonRuleAsk", { rule: revealHiddenCharacters(request.reason, { lineBreaks: true }) });
    case "critical-delete": {
      const root = request.reasonDetail?.deletedRoot;
      return root === undefined ? request.reason
        : translate("toolApprovalDialog.reasonCriticalDelete", { path: revealHiddenCharacters(displayHostPath(root), { lineBreaks: true }) });
    }
    case "protected-path": return protectedPathReason(request.reasonDetail?.protectedEntry, translate);
    // An extension's one-off operation and its host-mediated effect: the host text is an English audit literal.
    // A sentence needs both of its names; without one the reason the request carries stands.
    case "plugin-operation": {
      const operation = request.approvalScope?.replace(/^operation:/u, "") ?? "";
      return request.sourcePluginId && operation ? translate("toolApprovalDialog.reasonPluginOperation", {
        extension: revealHiddenCharacters(request.sourcePluginId, { lineBreaks: true }),
        operation: revealHiddenCharacters(operation, { lineBreaks: true }),
      }) : null;
    }
    case "plugin-effect": {
      const { effect, where } = pluginEffect(request.args);
      return request.sourcePluginId && effect && where ? translate("toolApprovalDialog.reasonPluginEffect", {
        extension: revealHiddenCharacters(request.sourcePluginId, { lineBreaks: true }),
        effect: revealHiddenCharacters(effect, { lineBreaks: true }),
        where: revealHiddenCharacters(where, { lineBreaks: true }),
      }) : null;
    }
    // No code, or one that belongs to another card (a user-owned surface's decision): the host's reason text stands.
    default: return null;
  }
}

function enumOptionLabel(value: ElicitationEnumValue): string {
  const label = value === null ? "null" : String(value);
  return label.length > 0 ? label : EMPTY_ENUM_OPTION_LABEL;
}

function buildEnumOptions(values: readonly ElicitationEnumValue[]): ElicitationEnumOption[] {
  return values.map((value, index) => ({
    key: String(index),
    label: enumOptionLabel(value),
    value,
  }));
}

/**
 * Adapt the shared parse result into display fields. Support is decided by
 * {@link parseElicitationSchema} alone; this must not add rejections of its own,
 * or the approval surface can once again refuse a schema the resolver accepts.
 */
function parseElicitationFields(args: unknown): ElicitationSchemaParseResult {
  if (!isRecord(args)) return UNSUPPORTED_ELICITATION_SCHEMA;
  const parsed = parseElicitationSchema(args.requestedSchema);
  if (!parsed) return UNSUPPORTED_ELICITATION_SCHEMA;
  return {
    supported: true,
    fields: parsed.fields.map((field) => ({
      name: field.name,
      label: field.title ?? field.name,
      ...(field.description ? { description: field.description } : {}),
      kind: field.kind,
      required: field.required,
      defaultValue: field.defaultValue,
      ...(field.enumValues ? { enumOptions: buildEnumOptions(field.enumValues) } : {}),
    })),
  };
}

function initialElicitationValues(fields: readonly ElicitationField[]): Record<string, ElicitationFormValue> {
  const values: Record<string, ElicitationFormValue> = {};
  for (const field of fields) {
    if (field.enumOptions) {
      const defaultIndex = field.enumOptions.findIndex((option) => option.value === field.defaultValue);
      values[field.name] = defaultIndex >= 0 ? String(defaultIndex) : "";
    } else if (field.kind === "boolean") {
      values[field.name] = typeof field.defaultValue === "boolean" ? field.defaultValue : false;
    } else if (typeof field.defaultValue === "string" || typeof field.defaultValue === "number") {
      values[field.name] = String(field.defaultValue);
    } else {
      values[field.name] = "";
    }
  }
  return values;
}

function isNumericFieldInvalid(field: ElicitationField, value: ElicitationFormValue | undefined): boolean {
  if (field.kind !== "number" && field.kind !== "integer") return false;
  if (typeof value !== "string" || value.trim().length === 0) return false;
  const trimmed = value.trim();
  if (field.kind === "integer" && !INTEGER_INPUT_RE.test(trimmed)) return true;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed)) return true;
  return field.kind === "integer" && !Number.isInteger(parsed);
}

function isRequiredElicitationValueMissing(
  field: ElicitationField,
  value: ElicitationFormValue | undefined,
): boolean {
  if (!field.required) return false;
  if (field.kind === "boolean") return typeof value !== "boolean";
  return typeof value !== "string" || value.trim().length === 0;
}

function isElicitationFormInvalid(
  fields: readonly ElicitationField[],
  values: Record<string, ElicitationFormValue>,
): boolean {
  return fields.some((field) =>
    isRequiredElicitationValueMissing(field, values[field.name]) ||
    isNumericFieldInvalid(field, values[field.name]),
  );
}

function buildElicitationContent(
  fields: readonly ElicitationField[],
  values: Record<string, ElicitationFormValue>,
): Record<string, unknown> {
  const content: Record<string, unknown> = {};
  for (const field of fields) {
    const raw = values[field.name];
    if (field.enumOptions) {
      const option = typeof raw === "string"
        ? field.enumOptions.find((candidate) => candidate.key === raw)
        : undefined;
      if (option) content[field.name] = option.value;
      continue;
    }
    if (field.kind === "boolean") {
      if (typeof raw === "boolean") content[field.name] = raw;
      continue;
    }
    if (typeof raw !== "string" || raw.trim().length === 0) {
      if (field.required) content[field.name] = "";
      continue;
    }
    const trimmed = raw.trim();
    if (field.kind === "integer") {
      content[field.name] = Number(trimmed);
    } else if (field.kind === "number") {
      content[field.name] = Number(trimmed);
    } else {
      content[field.name] = raw;
    }
  }
  return content;
}

function isMcpElicitationRequest(request: ApprovalRequest | null): boolean {
  return Boolean(
    request &&
      request.source === "mcp" &&
      request.kind === "agent-action" &&
      request.toolName.startsWith("mcp:") &&
      request.toolName.endsWith(":elicitation"),
  );
}

function hasRequestedElicitationSchema(request: ApprovalRequest | null): boolean {
  const args = request?.args;
  return isRecord(args) && args.requestedSchema !== undefined;
}

/** Offers to hand the reviewing over to the LLM reviewer, at the moment the user is answering yet another ask by hand. The suggestion is about the run of approvals the user just made, not about this one request, so it is deliberately
 * quieter than every other band here: it must never read as part of what is being asked. Enabling is one gesture and the failure of that gesture stays inside the band, because the decision the card exists for has to remain answerable either way. */
function ReviewerSuggestionBand({ suggestion }: { suggestion: ReviewerSuggestion }) {
  const { t: tBand } = useTranslation();
  return (
    <div
      className="flex min-w-0 items-start gap-2 rounded-md border border-warning-fill bg-warning-wash px-3 py-2"
      data-testid="reviewer-suggestion-band"
      data-reviewer-suggestion-reason={suggestion.reason}
    >
      <div className="min-w-0 flex-1">
        <p className="text-micro font-semibold ave-mark-warning">
          {tBand("chatView.permissionReviewSuggestionTitle")}
        </p>
        <p className="mt-0.5 break-words text-dense text-muted-foreground">
          {suggestion.reason === "allow-always"
            ? tBand("chatView.permissionReviewSuggestionAllowAlways")
            : tBand("chatView.permissionReviewSuggestionRepeat", {
                count: suggestion.allowCount,
                minutes: Math.max(1, Math.round(suggestion.windowMs / 60000)),
              })}
        </p>
        {suggestion.error ? (
          <p
            className="mt-0.5 break-words text-tiny ave-mark-destructive"
            data-testid="reviewer-suggestion-error"
          >
            {suggestion.error}
          </p>
        ) : null}
      </div>
      <div className="flex shrink-0 items-center gap-1">
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={suggestion.busy}
          data-testid="reviewer-suggestion-enable"
          onClick={suggestion.onEnable}
        >
          {suggestion.busy
            ? tBand("chatView.permissionReviewSuggestionBusy")
            : tBand("chatView.permissionReviewSuggestionAction")}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          data-testid="reviewer-suggestion-dismiss"
          onClick={suggestion.onDismiss}
        >
          {tBand("chatView.permissionReviewSuggestionDismiss")}
        </Button>
      </div>
    </div>
  );
}

/** The exact command a `terminal_run` card runs (as the card's input row shows it), where it runs and the directory its shell is in, sealed by the host before the card was
 * shown. A host terminal is named the way its tab is labelled when it is the window's active terminal (the usual target), else by its id. */
function terminalTargetText(
  t: (key: string, params?: Record<string, string>) => string,
  request: Pick<ApprovalRequest, "approvalMemory" | "args">,
): string | null {
  const memory = request.approvalMemory;
  if (memory?.kind !== "key" || memory.scope.kind !== "terminal-command") return null;
  const command = parseArgs(request.args)?.command;
  if (typeof command !== "string") return null;
  const active = getActiveSurface();
  const terminal = active?.kind === "terminal" && active.tabId === memory.scope.tabId ? active.label : memory.scope.tabId;
  return t("toolApprovalDialog.hostTerminalTarget", { command, terminal, shell: memory.scope.shell, cwd: memory.scope.physicalCwd });
}

/** The lookalike note for a command: each confusable character with its code point, at most twelve. */
function terminalLookalikeNote(t: (key: string, params?: Record<string, string>) => string, command: string): string | null {
  const lookalikes = terminalCommandLookalikes(command);
  if (lookalikes.length === 0) return null;
  const list = lookalikes
    .slice(0, 12)
    .map((ch) => `${ch} U+${ch.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}`)
    .join(", ");
  return t("toolApprovalDialog.terminalLookalike", { list: lookalikes.length > 12 ? `${list}, …` : list });
}

/** What the host-terminal card shows above its choices: the exact command (permission-policy-design.md, "The card shows the exact command"), where the host sealed it to run, and
 * the lookalike naming. The command comes from the request's arguments, so it is shown even when no target was sealed. */
function hostTerminalCommandFacts(
  t: (key: string, params?: Record<string, string>) => string,
  request: Pick<ApprovalRequest, "approvalMemory" | "args">,
): HostTerminalCommandFacts | null {
  const command = parseArgs(request.args)?.command;
  if (typeof command !== "string") return null;
  const memory = request.approvalMemory;
  const scope = memory?.kind === "key" && memory.scope.kind === "terminal-command" ? memory.scope : null;
  const active = getActiveSurface();
  return {
    text: command,
    where: scope ? t("toolApprovalDialog.hostTerminalWhere", {
      terminal: active?.kind === "terminal" && active.tabId === scope.tabId ? active.label : scope.tabId, shell: scope.shell, cwd: scope.physicalCwd,
    }) : null,
    lookalikeNote: terminalLookalikeNote(t, command),
  };
}

/** Facts about a `terminal_run` command a reader could miss in its text: each character that could pass for another, by code point (a look-alike reads as the letter it imitates; words in one
 * script, such as Korean filenames, are not listed; see terminalCommandLookalikes), and a terminal directory outside the allowed folders. */
function terminalCommandNotes(
  t: (key: string, params?: Record<string, string>) => string,
  request: Pick<ApprovalRequest, "approvalMemory" | "args" | "evaluationContext" | "shellRule" | "hostTerminalAfterExternalContent">,
): string[] {
  const notes: string[] = [];
  if (request.hostTerminalAfterExternalContent === true) notes.push(t("toolApprovalDialog.hostTerminalAfterExternalContent"));
  const memory = request.approvalMemory;
  if (memory?.kind !== "key" || memory.scope.kind !== "terminal-command") return notes;
  // The user's own shell: no sandbox, and the approved command's output goes back to the model.
  notes.push(t("toolApprovalDialog.hostTerminalWarning"));
  const command = parseArgs(request.args)?.command;
  if (typeof command === "string") {
    const lookalikeNote = terminalLookalikeNote(t, command);
    if (lookalikeNote !== null) notes.push(lookalikeNote);
  }
  const context = request.evaluationContext;
  if (context) {
    // Both sides are in the allowed-directory check's form (realpath, case-folded where the file system folds case): the
    // host resolved the terminal's directory when it sealed the target, and the list is kept that way (allowed-directories.ts).
    const target = memory.scope.cwdForMatch;
    const inside = context.allowedDirectories.some((dir) => {
      const root = dir.endsWith("/") ? dir.slice(0, -1) : dir;
      return target === root || target.startsWith(`${root}/`);
    });
    if (!inside) {
      notes.push(t("toolApprovalDialog.hostTerminalOutsideAllowed", { cwd: memory.scope.physicalCwd }));
    }
  }
  return notes;
}

/** Whether this card's remember button records for this app session only (browser scopes) rather than persistently. Host-derived from the request's `approvalMemory`, the same predicate the record
 * handler enforces. The page a browser call acts on, and whose tab it is. Shown on every browser card, including the one-shot cards of the user's own tabs, which have no remember line to carry it. */
function browserTargetText(
  t: (key: string, params?: Record<string, string>) => string,
  request: Pick<ApprovalRequest, "approvalMemory">,
): string | null {
  const memory = request.approvalMemory;
  if (memory?.kind !== "key" || memory.scope.kind !== "browser-origin") return null;
  return t(
    memory.scope.tabOpener === "agent" ? "toolApprovalDialog.browserTargetAgentTab" : "toolApprovalDialog.browserTargetUserTab",
    { origin: memory.scope.origin },
  );
}

function isSessionOnlyRemember(request: Pick<ApprovalRequest, "approvalMemory"> | null | undefined): boolean {
  const memory = request?.approvalMemory;
  return memory?.kind === "key" && isSessionOnlyApprovalMemoryScope(memory.scope);
}

export function ToolApprovalContent({
  open,
  request,
  conversationLabel,
  conversationTitle,
  conversationStarted,
  actionTitleVisible = true,
  narrowLaneScroll = false,
  cardScrollRef,
  scrollWhenShort = false,
  keepEvidenceViewport = false,
  pendingCount = 1,
  onDecide: answer,
  onOpenPermanentDeny,
  interactionLocked = false,
  proposedChoice = null,
  reviewerSuggestion = null,
  helpBlockerOwner,
}: {
  open: boolean;
  request: ApprovalRequest | null;
  /** What the card calls the conversation that raised it; the surface's own name for itself (a tile's title,
   * "Side chat", "no conversation"). */
  conversationLabel: string;
  /** The title of the conversation or work item that asked, from a surface that has one. The review details name it by this,
   * in quotation marks; without it they repeat the label. An id is no name a person knows a conversation by. */
  conversationTitle?: string;
  /** For a conversation without a title that no surface holds: the app's sentence of when it started, shown in the review details. */
  conversationStarted?: string;
  /** Show the action heading when the content has no titled frame. */
  actionTitleVisible?: boolean;
  /** Let a very narrow floating approval scroll as one card when its footer cannot fit. */
  narrowLaneScroll?: boolean;
  /** Outer scrollport available when the floating card scrolls as one unit. */
  cardScrollRef?: RefObject<HTMLElement | null>;
  /** The body shrinks first with the footer pinned; once it is gone the footer overflows into the scrolling container (the dock
   * or lane card) instead of being clipped, so the decision buttons stay reachable at any height. */
  scrollWhenShort?: boolean;
  /** The body stops shrinking at a 5rem evidence viewport; past that the card overflows into its scrolling container, so the
   * command and review evidence stay readable beside a tall decision footer. A wheel past the evidence's end carries on to
   * that container, which holds the overscroll itself. */
  keepEvidenceViewport?: boolean;
  pendingCount?: number;
  onDecide: (
    choice: ApprovalChoice,
    pattern?: string,
    extras?: ApprovalDecisionExtras,
  ) => void;
  onOpenPermanentDeny?: (request: ApprovalRequest, verdict: UserApprovalVerdict) => void;
  /** Settings owns the current exact-deny decision until it is saved or cancelled. */
  interactionLocked?: boolean;
  /** Approval-sentence preselection: focuses the named decision button. */
  proposedChoice?: ApprovalChoice | null;
  /** The window's held reviewer suggestion; `null` draws no band. */
  reviewerSuggestion?: ReviewerSuggestion | null;
  /** Identifies this card’s visible blocker registration. */
  helpBlockerOwner?: symbol | undefined;
}) {
  const { t: tHook } = useTranslation();
  const approvalNotice = useApprovalSurfaceNotice();
  const [expanded, setExpanded] = useState(false);
  const [recordingDecision, setRecordingDecision] = useState(false);
  const [recordError, setRecordError] = useState<string | null>(null);
  const [readjudicationRequestId, setReadjudicationRequestId] = useState<string | null>(null);
  // On for a new schedule; what the person turned off belongs to this card only.
  const [filesOffRequestId, setFilesOffRequestId] = useState<string | null>(null);
  const scheduleFilesOn = request?.scheduleFiles !== undefined ? filesOffRequestId !== request.id : undefined;
  const onDecide = useCallback<typeof answer>((...args) => {
    const [choice, pattern, extras] = args;
    if (scheduleFilesOn === undefined || choice.startsWith("deny")) answer(...args);
    else answer(choice, pattern, { ...extras, scheduleFilesOn });
  }, [answer, scheduleFilesOn]);
  const activeRequestIdRef = useRef<string | null>(request?.id ?? null);
  const recordingRequestIdRef = useRef<string | null>(null);
  const decisionButtonRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const [decisionIndex, setDecisionIndex] = useState(0);
  const help = useApprovalHelp(
    open && request && dedicatedCardOf(request) === null ? request.id : null,
    interactionLocked || recordingDecision ? undefined : helpBlockerOwner,
    cardScrollRef,
  );
  activeRequestIdRef.current = request?.id ?? null;
  const userProvidedPurpose =
    request?.approvalPurpose?.source === "conversation" &&
    request.approvalPurpose.confidence === "sufficient"
      ? request.approvalPurpose.text.trim()
      : "";
  const elicitationParse = useMemo(
    () => parseElicitationFields(request?.args),
    [request?.args],
  );
  // Path-grant (out-of-allowed-dir) view-model; the ONE place the shared scope authority is projected for rendering. The card below stays a
  // single layout for every kind; only this data (labels, availability, the pattern the allow-always button must carry) is kind-specific.
  const isOutOfDir = request?.kind === "out-of-allowed-dir";
  const outOfDir = isOutOfDir ? request?.outOfAllowedDir : undefined;
  const outOfDirCandidatePath = outOfDir?.candidatePath ?? "";
  const outOfDirSuggestedParent = outOfDir?.suggestedParent ?? null;
  const outOfDirScopes = useMemo(() => {
    if (!isOutOfDir) return null;
    const options = buildApprovalScopeOptions({
      candidatePath: outOfDirCandidatePath,
      suggestedParent: outOfDirSuggestedParent,
      ...(request?.allowedChoices ? { allowedChoices: request.allowedChoices } : {}),
    });
    return {
      deny: options.find((scope) => scope.choice === "deny-once") ?? null,
      always: options.find((scope) => scope.choice === "allow-always") ?? null,
      session: options.find((scope) => scope.choice === "allow-session") ?? null,
      once: options.find((scope) => scope.choice === "allow-once") ?? null,
    };
  }, [
    isOutOfDir,
    outOfDirCandidatePath,
    outOfDirSuggestedParent,
    request?.allowedChoices,
  ]);
  const elicitationFields = elicitationParse.fields;
  const isMcpElicitation = isMcpElicitationRequest(request);
  const hasElicitationSchema = isMcpElicitation && hasRequestedElicitationSchema(request);
  const isElicitationForm = isMcpElicitation && elicitationFields.length > 0;
  const isUnsupportedElicitationForm = hasElicitationSchema && !elicitationParse.supported;
  const [elicitationValues, setElicitationValues] = useState<Record<string, ElicitationFormValue>>({});

  // Reset the async decision lock only when the queue head itself changes. Other request-local
  // form updates must never reopen controls while the exact decision record is still in flight.
  useEffect(() => {
    recordingRequestIdRef.current = null;
    setRecordingDecision(false);
    setRecordError(null);
    setReadjudicationRequestId(null);
  }, [request?.id]);

  useEffect(() => () => {
    activeRequestIdRef.current = null;
    recordingRequestIdRef.current = null;
  }, []);

  // Reset request-local choice state when the queue head changes. Approval cards never collect typed prose; an
  // explicit user reason must already be part of the originating conversation and is projected read-only below.
  useEffect(() => {
    setElicitationValues(initialElicitationValues(elicitationFields));
  }, [request?.id, elicitationFields]);

  const finalVerdict = resolveUserApprovalVerdict(request ?? {});
  const isAgentAction =
    request?.category === "agent-action" && request.kind === "agent-action";

  const elicitationInvalid = isElicitationFormInvalid(elicitationFields, elicitationValues);
  const elicitationContent = useMemo(
    () => buildElicitationContent(elicitationFields, elicitationValues),
    [elicitationFields, elicitationValues],
  );

  // HIGH approval is itself the explicit act. The explanatory text is a read-only audit
  // summary from host-owned context; it is never a renderer-authored prerequisite for the decision.
  const showsHighRiskReason = finalVerdict === "high" && request?.userOwnedSurfaceReviewFallback !== true;
  const highRiskReasonSource = userProvidedPurpose.length > 0
    ? tHook("toolApprovalDialog.reasonFromRequest")
    : tHook("toolApprovalDialog.reasonFromPermissionAudit");
  const approveDisabled =
    isUnsupportedElicitationForm ||
    elicitationInvalid;

  // Host-constrained approvals remain per-invocation. The "Always allow" control
  // stays visible for layout/decision consistency but is disabled with an explicit explanation.
  const isHostConstrainedToOneShot =
    request?.allowedChoices !== undefined &&
    !request.allowedChoices.includes("allow-always") &&
    (!isOutOfDir || !request.allowedChoices.includes("allow-session"));
  const approvalIsOneShot =
    isMcpElicitation ||
    isAgentAction ||
    isHostConstrainedToOneShot;
  // For a path grant, availability comes from the shared scope authority (buildApprovalScopeOptions): allow-always exists only when the host resolved a safe parent AND the host
  // did not narrow the choices. A browser scope is remembered until restart only; the remember button says so and records `scope: "session"` (the record handler enforces it).
  const rememberIsSessionOnly = !outOfDirScopes && isSessionOnlyRemember(request);
  const shellRule = request?.shellRule;
  // An exact tool approval is remembered only where the host allows it; the host checks again from its own snapshot.
  const exactAllowRefusal = request?.persistentAllowAllowed === false
    ? "toolApprovalDialog.persistentUnavailableOneShot"
    : finalVerdict === "high" && request?.persistentAllowAllowed !== true
      ? "toolApprovalDialog.persistentUnavailableHighRisk"
      : null;
  // The host records no exact decision, an Always deny included, for a one-shot ask (`one-shot-not-recordable`); such a card offers none.
  const exactDenyRefusal = request?.exactRecordAllowed === false ? "toolApprovalDialog.persistentUnavailableOneShot" : null;
  const settingsEditing = onOpenPermanentDeny !== undefined;
  const hasSession = Boolean(request?.sessionId);
  // The template-run stage this card was raised for (host-derived); its card lists "Allow for this run".
  const runStage = request?.runStage;
  // One decision row for every approval type (owner 2026-10-25, unified approval card); only this model is type-specific. A request the host
  // answers once only is one-shot whatever else it is, so that is decided before the folder card.
  const explicitAskRule = request?.explicitAskRule === true;
  const conversationAskOffered = request?.allowedChoices?.includes("allow-session") === true;
  // A web_fetch conversation allow by origin is also the agent browser's grant for that site (owner decision 2026-12-11).
  const coversSite = request?.toolName === "web_fetch" && request.source === "builtin"
    && request.approvalMemory?.kind === "key" && request.approvalMemory.scope.kind === "origin";
  const fullDecisionModel = useMemo(() => {
    if (explicitAskRule || conversationAskOffered && !isOutOfDir) return conversationAskDecisionModel(conversationAskOffered);
    if (shellRule) return shellDecisionModel(shellRule, runStage);
    if (approvalIsOneShot) {
      return oneShotDecisionModel(finalVerdict === "high" ? "toolApprovalDialog.persistentUnavailableHighRisk" : "toolApprovalDialog.persistentUnavailableOneShot");
    }
    if (outOfDirScopes) {
      return pathGrantDecisionModel(
        outOfDirScopes.always?.path ?? null,
        outOfDirSuggestedParent ? "toolApprovalDialog.persistentUnavailableOneShot" : "toolApprovalDialog.persistentUnavailableNoParent",
        settingsEditing,
        exactDenyRefusal,
        outOfDirScopes.session?.path ?? null,
      );
    }
    return exactDecisionModel({ sessionOnly: rememberIsSessionOnly, hasSession, allowRefusalKey: exactAllowRefusal, denyRefusalKey: exactDenyRefusal, settingsEditing,
      ...(runStage === undefined ? {} : { stage: runStage }), ...(coversSite ? { sessionLabelKey: "toolApprovalDialog.siteAllow" } : {}) });
  }, [explicitAskRule, conversationAskOffered, isOutOfDir, shellRule, outOfDirScopes, outOfDirSuggestedParent, settingsEditing, approvalIsOneShot, finalVerdict, rememberIsSessionOnly, hasSession, exactAllowRefusal, exactDenyRefusal, runStage, coversSite]);
  const decisionModel = useMemo(() => {
    const offered = request?.offeredRulesOnly ? offeredRulesOnly(fullDecisionModel) : fullDecisionModel;
    return request?.noSavedAllow ? noSavedAllow(offered) : offered;
  }, [request?.offeredRulesOnly, request?.noSavedAllow, fullDecisionModel]);
  const decision = useApprovalDecisionState(request?.id ?? null);
  const readjudicationOffered = request?.readjudication !== undefined && request.source === "plugin"
    && finalVerdict === "high" && decisionModel.variant === "exact" && !approvalIsOneShot
    && request.persistentAllowAllowed === true;
  const readjudicateSelected = readjudicationOffered && readjudicationRequestId === request?.id;
  const slotsDisabled = decisionSlotsDisabled(decisionModel, decision, {
    locked: recordingDecision || interactionLocked,
    denyUnavailable: outOfDirScopes !== null && outOfDirScopes.deny === null,
    allowUnavailable: approveDisabled,
    allowOnceUnavailable: outOfDirScopes !== null && outOfDirScopes.once === null,
  });
  const [denyDecisionDisabled, alwaysAllowDecisionDisabled, allowOnceDecisionDisabled] = slotsDisabled;
  const allowRefusal = allowRefusalKey(decisionModel);
  const persistentUnavailableReason = allowRefusal === null ? null : tHook(allowRefusal);
  const homeFolderRefused = request?.homeFolderRefused === true;

  // Exactly one enabled decision must remain in the tab order. Default to the fail-closed Reject
  // action so a pending Enter/Space from the covered composer can never become an accidental approval.
  useEffect(() => {
    const disabled = [
      denyDecisionDisabled,
      alwaysAllowDecisionDisabled,
      allowOnceDecisionDisabled,
    ];
    const preferredIndex = disabled.findIndex((value) => !value);
    setDecisionIndex(preferredIndex >= 0 ? preferredIndex : 0);
  }, [
    allowOnceDecisionDisabled,
    alwaysAllowDecisionDisabled,
    denyDecisionDisabled,
    request?.id,
  ]);

  // A `/allow` sentence FILLS THE FORM: it moves focus onto the decision it named (an "always" allow also selects the lasting choice in the
  // allow dropdown); the target line above rewrites with it; and nothing is decided until that button is pressed. A proposal naming a decision
  // this request does not offer is ignored rather than approximated.
  const proposedDecisionIndex = proposedChoice === "deny-once"
    ? 0
    : proposedChoice === "allow-always" || proposedChoice === "allow-session"
      ? 1
      : proposedChoice === "allow-once"
        ? 2
        : null;
  const selectDecision = decision.select;
  useEffect(() => {
    if (proposedChoice !== "allow-always" && proposedChoice !== "allow-session") return;
    const lasting = proposedChoice === "allow-session" ? "allow-session"
      : decisionModel.variant === "path-grant" ? "allow-everywhere" : "allow-project";
    if (decisionModel.options[lasting].offered) selectDecision(lasting);
  }, [proposedChoice, decisionModel, selectDecision, request?.id]);
  useEffect(() => {
    if (proposedDecisionIndex === null) return;
    const disabled = [
      denyDecisionDisabled,
      alwaysAllowDecisionDisabled,
      allowOnceDecisionDisabled,
    ];
    if (disabled[proposedDecisionIndex]) return;
    setDecisionIndex(proposedDecisionIndex);
    const frame = requestAnimationFrame(() => {
      decisionButtonRefs.current[proposedDecisionIndex]?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [
    proposedDecisionIndex,
    denyDecisionDisabled,
    alwaysAllowDecisionDisabled,
    allowOnceDecisionDisabled,
  ]);

  const moveDecisionFocus = useCallback((direction: 1 | -1) => {
    const buttons = decisionButtonRefs.current;
    const disabled = [
      denyDecisionDisabled,
      alwaysAllowDecisionDisabled,
      allowOnceDecisionDisabled,
    ];
    const focusedIndex = buttons.findIndex((button) => button === document.activeElement);
    let nextIndex = focusedIndex >= 0 ? focusedIndex : decisionIndex;

    for (let step = 0; step < buttons.length; step += 1) {
      nextIndex = (nextIndex + direction + buttons.length) % buttons.length;
      const button = buttons[nextIndex];
      if (button && !disabled[nextIndex]) {
        setDecisionIndex(nextIndex);
        button.focus();
        return;
      }
    }
  }, [
    allowOnceDecisionDisabled,
    alwaysAllowDecisionDisabled,
    decisionIndex,
    denyDecisionDisabled,
  ]);

  // Save a remembered decision before resolving the live request: a shell card saves a rule (`rule`), every other remembering card an exact
  // tool approval. The request is answered only when the save succeeded, and only while it is still the card's request. When the host
  // refused the save because boot refused the home folder, the card answers once (`respondOnce`) and the notice says why.
  const recordThenRespond = useCallback(async (
    record: { readonly choice: RememberingChoice; readonly editedRule?: string; readonly decision: "allow" | "deny"; readonly scope: UserApprovalScope; readonly rule?: ApprovalRuleSave; readonly readjudicate?: true } | null,
    respond: () => void,
    respondOnce: () => void = respond,
  ) => {
    if (interactionLocked || recordingRequestIdRef.current !== null) return;
    const requestIdAtStart = request?.id ?? null;
    let answer = respond;
    setRecordError(null);
    if (request && record) {
      const failureKey = record.rule ? "toolApprovalDialog.ruleDecisionSaveFailed" : "toolApprovalDialog.exactDecisionSaveFailed";
      // canonicalStringify: sort object keys so {a,b} and {b,a} produce the same string; matching how dispatchReviewer builds the lookup key.
      const canonicalArgs = canonicalStringifyForRenderer(request.args ?? {});
      recordingRequestIdRef.current = request.id;
      setRecordingDecision(true);
      try {
        const result = await window.ave?.userApproval?.record({
          requestId: request.id,
          toolName: request.toolName,
          args: canonicalArgs,
          source: request.source ?? "builtin",
          decision: record.decision,
          scope: record.scope,
          ...(record.rule === undefined ? {} : { rule: record.rule }),
          ...(record.readjudicate === true ? { readjudicate: true } : {}),
          verdictAtApproval: finalVerdict as UserApprovalVerdict,
          nlJustification: null,
          trustOrigin: request.trustOrigin,
          approvalCacheKey: request.approvalCacheKey,
        });
        if (!record.readjudicate && !result?.ok && result?.error === HOME_FOLDER_REFUSED) {
          const outcome = describeChoiceOutcome({ model: decisionModel, request }, record.choice, {
            editedRule: record.editedRule, homeFolderRefused: true,
          });
          if (outcome !== null) approvalNotice?.(choiceOutcomeText(tHook, outcome, "notice"));
          answer = respondOnce;
        } else if (!result?.ok) {
          if (result?.error === "project-scope-changed" && approvalNotice) {
            approvalNotice(ruleSaveErrorText(result, tHook(failureKey)));
          } else if (activeRequestIdRef.current === request.id) {
            setRecordError(record.readjudicate && result?.error === "readjudication-unavailable"
              ? tHook("formatIpcError.readjudicationUnavailable")
              // The run ended, or the session left it, while the card was open: the run allow is gone and the card says so.
              : result?.error === "run-scope-unavailable" ? tHook("formatIpcError.runScopeUnavailable")
              : record.rule ? ruleSaveErrorText(result, tHook(failureKey)) : tHook(failureKey));
          }
          return;
        }
      } catch {
        if (activeRequestIdRef.current === request.id) setRecordError(tHook(failureKey));
        return;
      } finally {
        if (recordingRequestIdRef.current === request.id) {
          recordingRequestIdRef.current = null;
          if (activeRequestIdRef.current === request.id) {
            setRecordingDecision(false);
          }
        }
      }
    }
    // The parent decision callback addresses the current FIFO head. An async record completion from a request that was cancelled/replaced must never resolve the next request.
    if (activeRequestIdRef.current !== requestIdAtStart) return;
    answer();
  }, [request, finalVerdict, interactionLocked, tHook, approvalNotice, decisionModel]);
  const approvalExtras = useMemo<ApprovalDecisionExtras | undefined>(
    () => hasElicitationSchema && elicitationParse.supported
      ? { elicitationContent }
      : undefined,
    [hasElicitationSchema, elicitationParse.supported, elicitationContent],
  );

  // What each choice of the row means for this card's approval type. A shell card saves a `Bash(...)`/`PowerShell(...)` rule and answers once;
  // an exact tool approval is saved for the conversation or the project; a folder card allows its parent folder for the selected lifetime. Always deny never reaches
  // the gate's tool-wide deny-always: it is saved as a rule or an exact deny, and the request is denied once.
  const handleCardChoice = useCallback((choice: ApprovalCardChoice, editedRule?: string) => {
    if (recordingRequestIdRef.current !== null) return;
    if (choice === "deny-once") {
      onDecide("deny-once");
      return;
    }
    if (choice === "allow-once") {
      void recordThenRespond(null, () => {
        if (approvalExtras === undefined) onDecide("allow-once", undefined);
        else onDecide("allow-once", undefined, approvalExtras);
      });
      return;
    }
    if (!decisionModel.options[choice].offered) return;
    if (choice === "allow-session" && conversationAskOffered && !isOutOfDir) {
      void recordThenRespond(null, () => onDecide("allow-session", undefined));
      return;
    }
    switch (decisionModel.variant) {
      case "git-bash":
      case "shell": {
        const rule = shellRuleSaveFor(decisionModel, request?.shellRule, choice, editedRule);
        void recordThenRespond(
          { choice, editedRule, decision: rule.action, scope: rule.scope === "session" || rule.scope === "run" ? rule.scope : "persistent", rule },
          () => (rule.action === "deny" ? onDecide("deny-once") : onDecide("allow-once", undefined)),
        );
        return;
      }
      case "exact":
      case "path-grant": {
        if (choice === "deny-always") {
          void recordThenRespond({ choice, decision: "deny", scope: "persistent" }, () => onDecide("deny-once"));
          return;
        }
        if (decisionModel.variant === "path-grant") {
          // The folder grant itself is the host's to save, from the parent path the scope authority resolved.
          if (choice === "allow-session" && outOfDirScopes?.session?.path !== undefined) {
            const parent = outOfDirScopes.session.path;
            void recordThenRespond(null, () => onDecide("allow-session", parent));
            return;
          }
          const parent = outOfDirScopes?.always?.path;
          if (choice === "allow-everywhere" && parent !== undefined) {
            // A refused home folder cannot keep a folder grant: answer once, for the exact target, and say why.
            if (homeFolderRefused) {
              if (request) {
                const outcome = describeChoiceOutcome({ model: decisionModel, request }, choice);
                if (outcome !== null) approvalNotice?.(choiceOutcomeText(tHook, outcome, "notice"));
              }
              void recordThenRespond(null, () => onDecide("allow-once", undefined));
            } else void recordThenRespond(null, () => onDecide("allow-always", parent));
          }
          return;
        }
        // "Allow for this run": the host keeps the grant for the run's stage sessions; this request itself is answered once.
        if (choice === "allow-run") {
          void recordThenRespond({ choice, decision: "allow", scope: "run" }, () => onDecide("allow-once", undefined));
          return;
        }
        // The gate answer matches the record: a conversation approval answers allow-session (so a host-held descriptor grant lasts the
        // conversation too), a project or user-global one allow-always.
        const scope: UserApprovalScope = choice === "allow-session" ? "session" : choice === "allow-project" ? "persistent" : "global";
        void recordThenRespond({ choice, decision: "allow", scope, ...(readjudicateSelected ? { readjudicate: true } : {}) }, () => onDecide(scope === "session" ? "allow-session" : "allow-always", undefined),
          () => onDecide("allow-once", undefined));
        return;
      }
      case "one-shot":
      case "network":
        return;
    }
  }, [onDecide, recordThenRespond, approvalExtras, decisionModel, outOfDirScopes, conversationAskOffered, isOutOfDir, request, homeFolderRefused, approvalNotice, tHook, readjudicateSelected]);

  const approveDisabledDescriptionId = isUnsupportedElicitationForm || elicitationInvalid
    ? "mcp-elicitation-input-unavailable"
    : undefined;
  // Path grants keep the A/D shortcuts inert (see handlePanelKeyDown), so their buttons must not advertise them.
  const decisionShortcutsActive = !isOutOfDir;
  const approveButtonTitle = approveDisabled
    ? tHook("toolApprovalDialog.completeRequiredChoices")
    : decisionShortcutsActive
      ? tHook("toolApprovalDialog.shortcutA")
      : undefined;

  const handlePanelKeyDown = useCallback((e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.nativeEvent.isComposing) return;
    if (isTextEntryShortcutTarget(e.target)) return;
    // An open decision dropdown is portalled, but its keys still bubble here: Escape closes the menu and letters move within it; none of them decides.
    if (isMenuTarget(e.target)) return;
    const decisionNavigationTarget = e.target === e.currentTarget || (
      e.target instanceof Element &&
      e.target.closest('[data-testid="approval-decision-actions"]') !== null
    );
    if (interactionLocked || recordingRequestIdRef.current !== null) {
      if (
        e.key === "Escape" ||
        e.key.toLowerCase() === "a" ||
        e.key.toLowerCase() === "d" ||
        (decisionNavigationTarget && (e.key === "ArrowLeft" || e.key === "ArrowRight"))
      ) {
        e.preventDefault();
        e.stopPropagation();
      }
      return;
    }
    if (decisionNavigationTarget && (e.key === "ArrowLeft" || e.key === "ArrowRight")) {
      e.preventDefault();
      e.stopPropagation();
      moveDecisionFocus(e.key === "ArrowRight" ? 1 : -1);
      return;
    }
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      if (!request?.requireExplicit) onDecide("deny-once");
      return;
    }
    // Path-grant requests keep their decision semantics on the buttons only: the user may have navigated to the allow-always (parent grant) scope, and the generic A shortcut
    // would silently commit a plain allow-once, discarding that selection. Before the frame unification these shortcuts never existed for this kind; keep it that way (review MAJOR).
    const isOutOfDirRequest = request?.kind === "out-of-allowed-dir";
    if (e.key.toLowerCase() === "a" && !e.metaKey && !e.ctrlKey) {
      e.preventDefault();
      e.stopPropagation();
      if (!approveDisabled && !isOutOfDirRequest) {
        handleCardChoice("allow-once");
      }
    } else if (e.key.toLowerCase() === "d" && !e.metaKey && !e.ctrlKey) {
      e.preventDefault();
      e.stopPropagation();
      if (!isOutOfDirRequest) onDecide("deny-once");
    }
  }, [
    request?.requireExplicit,
    request?.kind,
    onDecide,
    approveDisabled,
    handleCardChoice,
    interactionLocked,
    moveDecisionFocus,
  ]);

  if (!open || !request) return null;
  const stageLabel = request.runStage
    ? tHook("toolApprovalDialog.runStage", { stage: request.runStage.stageName })
    : undefined;
  const stageAgentLabel = stageLabel && request.requestingAgentTitle
    ? `${stageLabel} · ${tHook("toolApprovalDialog.requestingAgent", { title: request.requestingAgentTitle })}`
    : undefined;
  const surfaceLabel = stageAgentLabel ?? conversationLabel;
  // A label that only spells the conversation's id stands for a missing name: the time it started is shown instead, or nothing.
  const lineConversation = request?.sessionId && isIdStandInTitle(request.sessionId, conversationLabel) ? conversationStarted : conversationLabel;
  const dedicatedCard = dedicatedCardOf(request);
  if (dedicatedCard === "browser-site") return <BrowserSiteApprovalCard key={request.id} request={request} conversationLabel={stageLabel ?? conversationLabel} interactionLocked={interactionLocked} onDecide={onDecide} />;
  if (dedicatedCard === "user-owned-surface" && request.userOwnedSurface !== undefined) {
    return <UserOwnedSurfaceApprovalCard key={request.id} request={request} conversationLabel={surfaceLabel} interactionLocked={interactionLocked} onDecide={onDecide} pendingCount={pendingCount}
      targetDescription={request.userOwnedSurface === "browser" ? browserTargetText(tHook, request) : terminalTargetText(tHook, request)}
      notes={request.userOwnedSurface === "host-terminal" ? terminalCommandNotes(tHook, request) : []}
      command={request.userOwnedSurface === "host-terminal" ? hostTerminalCommandFacts(tHook, request) : null} />;
  }
  if (dedicatedCard === "extension-start") {
    return <ExtensionStartApprovalCard key={request.id} request={request} conversationLabel={surfaceLabel} interactionLocked={interactionLocked} onDecide={onDecide} />;
  }
  if (dedicatedCard === "egress-host") {
    return (
      <EgressHostApprovalCard
        request={request}
        conversationLabel={surfaceLabel}
        interactionLocked={interactionLocked}
        onDecide={onDecide}
      />
    );
  }

  // NOTE: argsStr uses JSON.stringify for human-readable display (pretty-printed, insertion-order keys). The IPC approval record uses canonicalStringify
  // which sorts object keys; key ordering may differ between what is shown here and the canonical form used for cache-key lookups in dispatchReviewer.
  const outputCard = request.requestedOutputCard;
  const argsStr = outputCard?.argsText ?? formatApprovalArgs(request.args);
  const explicitHostExecution = request.executionPlan !== undefined
    && "executionRequest" in request.executionPlan
    && request.executionPlan.executionRequest === "host";
  const showsHostExecution = request.commandRoute ? request.commandRoute.kind === "host" : request.executionPlan?.sandboxed !== true;
  const requiresHostConsent = showsHostExecution && request.executionPlan?.mode === "plain"
    && request.executionPlan.requiresExplicitUserApproval;
  const isShellAnalysisLimit = request.shellAnalysisLimited === true;
  const showFullArgsByDefault = requiresHostConsent || isShellAnalysisLimit || outputCard !== undefined;
  const canToggleArgs = !showFullArgsByDefault && argsStr.length > 500;
  const argsTruncated = canToggleArgs && !expanded;
  // JSON escapes C0 controls only; bidi overrides and other invisibles would still reorder the shown input.
  const argsDisplay = outputCard?.argsText ?? revealHiddenCharacters(argsTruncated ? argsStr.slice(0, 500) + "\n…" : argsStr, { lineBreaks: false });
  const shownCandidatePath = revealHiddenCharacters(displayHostPath(outOfDirCandidatePath), { lineBreaks: true });
  const requestArgs = isRecord(request.args) ? request.args : {};
  // The summary line shows a web address decoded and maybe shortened; the details keep all of it.
  const fullUrl = typeof requestArgs.url === "string" && requestArgs.url.trim() ? displayUrl(requestArgs.url.trim()) : null;
  const shownRealTarget = request.target?.canonicalPath ? revealHiddenCharacters(displayHostPath(request.target.canonicalPath), { lineBreaks: true }) : null;
  const pathHasHiddenCharacters = [
    request.target?.filePath, request.target?.canonicalPath, outOfDirCandidatePath, outOfDirSuggestedParent, outOfDirScopes?.session?.path, outOfDirScopes?.always?.path, requestArgs.path, requestArgs.filePath,
  ].some(path => typeof path === "string" && hasHiddenCharacters(path));
  const action = approvalAction(request, tHook);
  const source = request.source ?? "unknown";
  const sourceBadge = request.source ? SOURCE_BADGE[request.source] ?? request.source : tHook("toolApprovalDialog.unknown");
  const originLabel = trustOriginLabel(request.trustOrigin);
  const category = request.toolCategory ?? "meta";
  // finalVerdict already computed above (before the null-check guard); use it here.
  const isSurfaceReviewFallback = request.userOwnedSurfaceReviewFallback === true;
  const badgeClassName = isSurfaceReviewFallback ? "text-muted-foreground" : levelBadgeClass(finalVerdict as RiskLevel);
  const reviewClassName = isSurfaceReviewFallback ? "bg-muted/(--opacity-light)" : reviewBoxClass(finalVerdict as RiskLevel);
  // Path-grant cards supply their own evidence rows inside the shared frame.
  const rows = isOutOfDir
    ? []
    : approvalReviewRows(request, category, argsStr, originLabel, source, sourceBadge);
  const sandboxSummary = approvalSandboxSummary(request);
  const replacementNote = builtinReplacementNote(request, tHook);
  const categoryImpact = approvalActionSummary(request, tHook);
  const specificReviewerReason = request.reviewerVerdict?.reason.trim() ?? "";
  // A coded reason is worded below in the user's language; its host text is an English literal kept for audit rows and tool results.
  const askReason = approvalAskReason(request, tHook) ?? (isShellAnalysisLimit
    ? revealHiddenCharacters(request.reason, { lineBreaks: true }) : null);
  // An extension's card code that came without the names its sentence needs is not worded: the main line then shows the reason the
  // request carries, as for a request with no code, and not only the general category.
  const unwordedCardCode = (request.reasonCode === "plugin-operation" || request.reasonCode === "plugin-effect") && askReason === null;
  const specificHostReason = (request.reasonCode && !unwordedCardCode) || isShellAnalysisLimit ? "" : request.reason.trim();
  const otherShellReasons = (request.shellReasons ?? []).map((reason) => shellAskReasonText(reason, request.executionCwd, tHook))
    .filter((line) => line !== askReason);
  const shownSecretPattern = request.reasonDetail?.secretPattern
    ? revealHiddenCharacters(request.reasonDetail.secretPattern, { lineBreaks: true }) : null;
  // The path-grant reason is host-derived and localized here; the raw request.reason for this kind is an internal English marker.
  // The category is the host classifier's fact: "read" is a proven read, "shell" is a command it could not prove read-only (not a proven write).
  const reviewedImpact = isOutOfDir
    ? category === "read"
      ? tHook("dockedApprovalCard.headline", { toolName: request.toolName })
      : category === "shell"
        ? tHook("dockedApprovalCard.headlineShell", { toolName: request.toolName })
        : builtinOutsidePathHeadline(request, tHook) ?? tHook("dockedApprovalCard.headlineWrite", { toolName: request.toolName })
    : !isBoilerplateApprovalReason(specificReviewerReason)
      ? specificReviewerReason
      : !isBoilerplateApprovalReason(specificHostReason)
        ? specificHostReason
        : categoryImpact;
  // Reviewer and model text can quote a path; an invisible character in it must not reorder the sentence.
  const highRiskReason = revealHiddenCharacters((userProvidedPurpose || reviewedImpact || categoryImpact).slice(0, 220), { lineBreaks: false });
  const outcomeCard = { model: decisionModel, request, ...(isOutOfDir ? { exactTarget: outOfDirCandidatePath } : {}) };
  const outcomeFor = (choice: ApprovalCardChoice, readjudicate = readjudicateSelected) =>
    describeChoiceOutcome(outcomeCard, choice, { editedRule: editedRuleFor(decisionModel, decision, choice) ?? undefined, readjudicate });
  const committedAllow = committedAllowChoice(decisionModel, decision.selected);
  const allowOutcome = committedAllow === null ? null : outcomeFor(committedAllow);
  const selectedOutcome = decision.selected === null ? null : outcomeFor(decision.selected);
  const deniedOutcome = selectedOutcome?.action === "deny" && selectedOutcome.reason === "homeFolderRefused" ? selectedOutcome : null;
  const projectOutcome = outcomeFor("allow-project");
  const shellProjectCaption = shellRule ? shellProjectTargetText(tHook, projectOutcome) : null;
  const everywhereOutcome = outcomeFor("allow-everywhere");
  const sessionOutcome = outcomeFor("allow-session");
  const folderProject = everywhereOutcome?.subject.kind === "folder" ? everywhereOutcome : null;
  const folderSession = sessionOutcome?.subject.kind === "folder" ? sessionOutcome : null;
  const folderOutcome = folderProject ?? folderSession;
  const reviewOutcome = deniedOutcome ?? allowOutcome;
  const exactDetails = decisionModel.variant === "exact" && deniedOutcome === null ? allowOutcome : null;
  const liveScopeText = allowOutcome && (allowOutcome.reason === "homeFolderRefused" ||
    (decisionModel.variant === "exact" && (request.persistentApprovalCwd !== undefined || (allowOutcome.subject.kind === "memory" && allowOutcome.subject.site))))
    ? choiceOutcomeText(tHook, allowOutcome, "hint") : null;
  const rememberedTools = exactDetails?.subject.kind === "memory" ? exactDetails.subject.tools
    : exactDetails?.subject.kind === "exact" ? exactDetails.subject.tool : null;
  const rememberScopeFolder = exactDetails?.project;
  const evidenceOutcome = committedAllow === null ? null : outcomeFor(committedAllow, true);
  const impactSummary = revealHiddenCharacters((showsHighRiskReason
    ? highRiskReason
    : (request.approvalPurpose?.text.trim() || reviewedImpact || categoryImpact)
  ).slice(0, 220), { lineBreaks: false });

  return (
    <div
      className={`flex min-h-0 ${scrollWhenShort ? "" : "overflow-hidden "}min-w-0 ${help.scrollDock ? "flex-none" : "flex-1"} flex-col outline-none ${narrowLaneScroll ? "@max-[14rem]:flex-none" : ""}`}
      data-testid="tool-approval-panel"
      data-pending-count={pendingCount}
      data-approval-request-id={request.id}
      data-approval-tool-name={request.toolName}
      data-approval-args={
        canonicalStringifyForRenderer(request.args)
      }
      tabIndex={-1}
      onKeyDown={handlePanelKeyDown}
    >
      <div className="flex min-h-0 min-w-0 flex-1 flex-col" data-testid="tool-approval-card">
        <section ref={help.scrollRef} className={`min-w-0 px-3 py-2 sm:px-4 sm:py-3 ${help.scrollDock
          ? "flex-none"
          : `${keepEvidenceViewport ? "min-h-20 overscroll-auto" : "min-h-0 overscroll-contain"} flex-1 overflow-y-auto overflow-x-hidden ${narrowLaneScroll ? "@max-[14rem]:overscroll-auto" : ""}`}`}>
          <div className="space-y-2">
            {actionTitleVisible ? <h3 className="break-words text-body-sm font-semibold" data-testid="approval-action-title">{action.title}</h3> : null}
            {action.primary ? <pre ref={help.commandRef} className="whitespace-pre-wrap break-all text-micro" data-testid="approval-action-primary">{action.primary}</pre> : null}
            {/* Identity is supplied by the host request for every card. */}
                <div className="min-w-0 space-y-1">
                  {request.requestingComputer ? (
                    <p className="break-words text-body-sm font-medium" data-testid="approval-from-computer">
                      {tHook("toolApprovalDialog.requestingComputer", { name: revealHiddenCharacters(request.requestingComputer, { lineBreaks: true }) })}
                    </p>
                  ) : null}
                  <div className="flex min-w-0 items-center gap-2">
                    <Badge variant="outline" className={`${badgeClassName} shrink-0`}>
                      {isSurfaceReviewFallback ? <span data-testid="approval-logical-review-fallback">{tHook("toolApprovalDialog.surfaceReviewNeedsConfirmation")}</span>
                        : riskLevelKoLabel(finalVerdict as RiskLevel)}
                    </Badge>
                  </div>
                  <div className="flex min-w-0 flex-wrap items-baseline gap-x-1.5 gap-y-0.5 text-tiny text-muted-foreground">
                    <span>{request.sourcePluginId ?? sourceBadge}</span>
                    <span aria-hidden="true">·</span>
                    <span>{categoryLabel(category)}</span>
                    <span aria-hidden="true">·</span>
                    <span>{originLabel}</span>
                    {/* The conversation by a name the person knows, or not at all: "Session 352b9426" is an id, not a name. */}
                    {lineConversation !== undefined ? (
                      <>
                        <span aria-hidden="true">·</span>
                        <span className="min-w-0 truncate" data-testid="approval-conversation">
                          {lineConversation}
                        </span>
                      </>
                    ) : null}
                    {request.runStage ? (
                      <>
                        <span aria-hidden="true">·</span>
                        <span className="min-w-0 truncate" data-testid="approval-run-stage" data-stage-id={request.runStage.stageId}>
                          {stageAgentLabel ?? stageLabel}
                        </span>
                      </>
                    ) : null}
                  </div>
                  {request.kind === "agent-action" && request.approvalScope ? (
                    <p className="break-words text-tiny text-muted-foreground">
                      {tHook("toolApprovalDialog.approvalScopePrefix")}: {request.approvalScope}
                    </p>
                  ) : null}
                </div>

            {/* Standing reviewer suggestions remain separate from this action’s approval. */}
            {reviewerSuggestion ? (
              <ReviewerSuggestionBand suggestion={reviewerSuggestion} />
            ) : null}

            <div
                  className={`min-w-0 rounded-md border-l-2 px-3 py-2 ${
                    showsHighRiskReason
                      ? "border-destructive-fill bg-destructive-wash"
                      : "border-warning-fill bg-warning-wash"
                  }`}
                  data-testid="approval-impact-summary"
                >
                  {showsHighRiskReason ? (
                    <span className="text-tiny font-semibold ave-mark-destructive">
                      {highRiskReasonSource}
                    </span>
                  ) : null}
                  <p
                    className="break-words text-micro leading-relaxed"
                    data-testid={showsHighRiskReason ? "high-risk-audit-reason" : undefined}
                  >
                    {impactSummary}
                  </p>
                  {/* A transfer asked to replace what is at its destination says so beside what it does: the flag alone sits in the full input. */}
                  {replacementNote ? (
                    <p className="mt-0.5 break-words text-micro leading-relaxed" data-testid="approval-replaces-file">{replacementNote}</p>
                  ) : null}
                  {/* Path grants keep what will be granted on screen: the
                      line tracks the selected decision, so moving to
                      allow-always shows the parent folder before the press. */}
                  {isOutOfDir ? (
                    <p
                      className="mt-0.5 break-all text-dense"
                      data-testid="approval-decision-target"
                    >
                      {/* Each line states a consequence of a choice the person has not made yet, never a verdict. The sentence is in the
                          text font; only the path in it is in the code font. */}
                      {decisionIndex === 0
                        ? tHook("dockedApprovalCard.ifDenied")
                        : decisionIndex === 1 && allowOutcome?.subject.kind === "folder"
                          ? sentenceWithPath(tHook, "dockedApprovalCard.ifFolderAllowed", revealHiddenCharacters(displayHostPath(allowOutcome.subject.path), { lineBreaks: true }))
                          : sentenceWithPath(tHook, "dockedApprovalCard.ifAllowedOnce", shownCandidatePath)}
                    </p>
                  ) : null}
                  {/* The host's own reason for asking stays on the card whatever the purpose or reviewer text says. */}
                  {askReason ? (
                    <p className="mt-1 break-words text-micro leading-relaxed" data-testid="approval-ask-reason" data-reason-code={request.reasonCode}>
                      {askReason}
                    </p>
                  ) : null}
                  {otherShellReasons.map((line) => (
                    <p key={line} className="mt-1 break-words text-micro leading-relaxed" data-testid="approval-other-reason">{line}</p>
                  ))}
                  {isShellAnalysisLimit && request.reasonCode !== "shell-analysis-limit" ? (
                    <p className="mt-1 break-words text-micro leading-relaxed">
                      {tHook("toolApprovalDialog.reasonShellAnalysisLimit")}
                    </p>
                  ) : null}
                  {shownSecretPattern ? (
                    <p className="mt-0.5 break-all text-tiny" data-testid="approval-secret-pattern">
                      {tHook("toolApprovalDialog.secretPattern")}{" "}
                      <code className="font-mono">{shownSecretPattern}</code>
                    </p>
                  ) : null}
                  {shownRealTarget ? (
                    <p className="mt-0.5 break-all text-tiny" data-testid="approval-real-target">
                      {tHook("toolApprovalDialog.realTarget")}{" "}
                      <code className="font-mono">{shownRealTarget}</code>
                    </p>
                  ) : null}
                  {pathHasHiddenCharacters ? (
                    <p
                      className="mt-1 break-words text-tiny font-semibold ave-mark-destructive"
                      data-testid="approval-hidden-characters-warning"
                      role="alert"
                    >
                      {tHook("toolApprovalDialog.hiddenCharactersWarning")}
                    </p>
                  ) : null}
                  {sandboxSummary ? (
                    <p
                      className="mt-0.5 break-words text-tiny text-muted-foreground"
                      title={request.commandRoute && commandRouteBackendDetail(request.commandRoute, tHook)}
                      data-testid={sandboxSummary.testId}
                    >
                      {sandboxSummary.value}
                    </p>
                  ) : null}
                  {request.executionPlan && request.commandRoute?.kind !== "disposable"
                    && shellExecutionEnvironmentNotices(request.executionPlan, { sessionOffered: offersFloorSessionWaiver(request.shellRule) }).length > 0 ? (
                    <div className="mt-1 space-y-0.5 text-micro text-muted-foreground" data-testid="tool-approval-shell-environment">
                      {shellExecutionEnvironmentNotices(request.executionPlan, { sessionOffered: offersFloorSessionWaiver(request.shellRule) }).map((line) => <p key={line}>{line}</p>)}
                    </div>
                  ) : null}
                  {requiresHostConsent ? (
                    <div className="mt-2 space-y-1" data-testid="tool-approval-host-execution">
                      <p className="text-body-sm font-semibold ave-mark-destructive">{tHook("shellExecution.hostWarning")}</p>
                      <p className="break-all font-mono text-micro" data-testid="tool-approval-execution-cwd">
                        {tHook("shellExecution.cwd", { path: displayHostPath(request.executionCwd ?? "") })}
                      </p>
                      {explicitHostExecution ? <>
                        <p className="text-micro">{tHook("shellExecution.justification")}</p>
                        <p className="whitespace-pre-wrap break-words text-micro">
                          {isRecord(request.args) && typeof request.args.justification === "string" ? request.args.justification : ""}
                        </p>
                      </> : null}
                    </div>
                  ) : null}
                </div>

            {/* What the card asks and what each choice it offers does; never a decision. */}
            <ApprovalHelp
              model={decisionModel}
              personOnly={request.humanOnlyFloor === true}
              manualRerun={request.manualRerunApproval === true}
              outcomeFor={outcomeFor}
              askRule={explicitAskRule || request.reasonCode === "destination-rule-ask"}
              open={help.open}
              reasonRef={help.reasonRef}
              onOpenChange={help.setOpen}
            />

            {/* An edit is approved by reading it, so the change sits on the card, not inside the collapsed input. */}
            <ApprovalEditDiff request={request} />
            <ApprovalWritePreview request={request} />

            <details
              className="group min-w-0 overflow-hidden rounded-lg bg-muted/(--opacity-light) shadow-(--depth-hairline)"
              data-testid={TEST_IDS.approvalReviewDetails}
              open={showFullArgsByDefault || undefined}
            >
              <summary className="flex min-w-0 cursor-pointer list-none items-center gap-2 px-3 py-2.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring [&::-webkit-details-marker]:hidden">
                <span className="min-w-0 flex-1">
                  <span className="block text-micro font-semibold">
                    {tHook("toolApprovalDialog.reviewDetails")}
                  </span>
                  <span className="block text-tiny font-normal text-muted-foreground">
                    {tHook("toolApprovalDialog.reviewDetailsHint")}
                  </span>
                </span>
                <ChevronDown
                  aria-hidden="true"
                  className="h-4 w-4 shrink-0 transition-transform group-open:rotate-180"
                />
              </summary>
              <div className="space-y-3 border-t p-3">
                <p className="break-all text-tiny text-muted-foreground">
                  {tHook("toolApprovalDialog.rowTool")}:{" "}
                  <code className="font-mono" data-testid="approval-tool-identity">{sourceToolToken(request)}</code>
                </p>
                {!request.sessionId || stageAgentLabel !== undefined || conversationTitle !== undefined || conversationStarted !== undefined || lineConversation !== undefined ? (
                  <p className="break-all text-tiny text-muted-foreground">
                    {/* The conversation by the name the person knows it by, as on the other cards; its id is not a name, so a
                        conversation that has neither a title nor a start time has no row. */}
                    {tHook("approvalAttribution.rowConversation")}:{" "}
                    <span className="text-foreground" data-testid="approval-conversation-id">
                      {/* A title is a name: quoted, its hidden characters spelled out, as the other names on the card are. A run stage's
                          line and a surface's own words for itself ("Side chat", "not open in any tile") are the app's text, not a name. */}
                      {!request.sessionId ? tHook("approvalAttribution.unattributed")
                        : stageAgentLabel !== undefined ? revealHiddenCharacters(stageAgentLabel, { lineBreaks: true })
                          : conversationTitle !== undefined
                            ? tHook("approvalAttribution.conversationNamed", { title: revealHiddenCharacters(conversationTitle, { lineBreaks: true }) })
                            : revealHiddenCharacters(conversationStarted ?? lineConversation ?? "", { lineBreaks: true })}
                    </span>
                  </p>
                ) : null}
                {reviewOutcome?.reason === "homeFolderRefused" && (decisionModel.variant !== "path-grant" || reviewOutcome.action === "deny") ? (
                  <p className="break-words text-tiny text-muted-foreground">{choiceOutcomeText(tHook, reviewOutcome, "hint")}</p>
                ) : null}
                {rememberScopeFolder !== undefined ? (
                  <p className="break-all text-tiny text-muted-foreground" data-testid="approval-remember-folder">
                    {tHook("toolApprovalDialog.rowRememberFolder")}:{" "}
                    <code className="font-mono">{revealHiddenCharacters(displayHostPath(rememberScopeFolder), { lineBreaks: true })}</code>
                  </p>
                ) : null}
                {rememberedTools !== null && exactDetails?.lifetime !== "pending" && exactDetails?.reason !== "homeFolderRefused" ? (
                  <p className="break-all text-tiny text-muted-foreground" data-testid="approval-remember-tools">
                    {tHook("toolApprovalDialog.rowRememberTools")}:{" "}
                    <code className="font-mono">{revealHiddenCharacters(rememberedTools, { lineBreaks: true })}</code>
                  </p>
                ) : null}
                {request.reasonCode !== undefined && HOST_REASON_DETAIL_CODES.has(request.reasonCode) && request.reason.trim() ? (
                  <p className="break-all text-tiny text-muted-foreground" data-testid="approval-host-reason">
                    {tHook("toolApprovalDialog.rowHostReason")}:{" "}
                    <code className="font-mono">{revealHiddenCharacters(request.reason.trim(), { lineBreaks: true })}</code>
                  </p>
                ) : null}
                {shellRule && projectOutcome?.project !== undefined ? (
                  <p className="break-all text-tiny text-muted-foreground" data-testid="approval-shell-project-root">
                    {tHook("toolApprovalDialog.rowProjectFolder")}:{" "}
                    <code className="font-mono">{revealHiddenCharacters(displayHostPath(projectOutcome.project), { lineBreaks: true })}</code>
                  </p>
                ) : null}
                {fullUrl ? (
                  <p className="break-all text-tiny text-muted-foreground" data-testid="approval-full-url">
                    {tHook("toolApprovalDialog.rowFullUrl")}:{" "}
                    <code className="font-mono">{fullUrl}</code>
                  </p>
                ) : null}
                {request.executionPlan && request.commandRoute?.kind !== "disposable" ? (
                  <div className="space-y-0.5 text-tiny text-muted-foreground" data-testid="tool-approval-shell-facts">
                    {shellExecutionEnvironmentFacts(request.executionPlan).map((line) => <p key={line}>{line}</p>)}
                  </div>
                ) : null}
                {isOutOfDir ? (
                  <div
                    className={`min-w-0 overflow-hidden rounded-md ${reviewClassName}`}
                    data-testid="approval-path-grant-evidence"
                  >
                    <h4 className="border-b px-3 py-2 text-micro font-semibold">
                      {reviewTitleForCategory(category)}
                    </h4>
                    <ReviewRow label={tHook("toolApprovalDialog.allowOnce")}>
                      <code className="break-all font-mono" data-testid="approval-path-grant-candidate">{shownCandidatePath}</code>
                    </ReviewRow>
                    {/* A folder grant the host does not offer for this request gets no row and no hint. */}
                    {folderOutcome?.subject.kind === "folder" ? (
                      <ReviewRow label={tHook(folderProject ? FOLDER_ALLOW_LABEL_KEY : decisionModel.options["allow-session"].labelKey)}>
                        <code className="break-all font-mono" data-testid="approval-path-grant-parent">
                          {revealHiddenCharacters(displayHostPath(folderOutcome.subject.path), { lineBreaks: true })}
                        </code>
                      </ReviewRow>
                    ) : null}
                    {everywhereOutcome ? (
                      <p className="border-t px-3 py-2 text-micro text-muted-foreground" data-testid="approval-folder-project-hint">
                        {folderProject ? choiceOutcomeText(tHook, everywhereOutcome) : <>
                          {tHook(decisionModel.options["allow-everywhere"].labelKey)}{" · "}{choiceOutcomeText(tHook, everywhereOutcome, "hint")}
                        </>}
                      </p>
                    ) : null}
                    {decisionIndex === 1 && allowOutcome?.subject.kind === "folder" && (outOfDir?.adjacencyWarnings.length ?? 0) > 0 ? (
                      <p
                        className="border-t px-3 py-2 text-dense ave-mark-warning"
                        data-testid="approval-adjacency-warning"
                      >
                        {`⚠ ${outOfDir?.adjacencyWarnings.join(" · ")}`}
                      </p>
                    ) : null}
                  </div>
                ) : (
                  <div className={`min-w-0 overflow-hidden rounded-md ${reviewClassName}`}>
                    <h4 className="border-b px-3 py-2 text-micro font-semibold">
                      {reviewTitleForCategory(category)}
                    </h4>
                    {rows.map((row) => (
                      <ReviewRow
                        key={row.label}
                        label={row.label}
                        testId={row.monospace ? undefined : row.testId}
                      >
                        {row.monospace ? (
                          <pre
                            className="max-h-40 max-w-full overflow-auto whitespace-pre-wrap break-all font-mono text-dense leading-relaxed"
                            data-testid={row.testId}
                          >
                            {row.value}
                          </pre>
                        ) : row.value}
                      </ReviewRow>
                    ))}
                  </div>
                )}

                <PermissionEvaluationContextPanel context={request.evaluationContext} />

                <div className="min-w-0 overflow-hidden rounded-md border bg-background">
                    <p className="border-b px-3 py-2 text-micro font-semibold">
                      {tHook("toolApprovalDialog.showFullInput")}
                    </p>
                    <pre tabIndex={outputCard ? 0 : undefined} className="max-h-56 max-w-full overflow-auto px-3 py-2 whitespace-pre-wrap break-all font-mono text-dense leading-relaxed">
                      {argsDisplay}
                    </pre>
                    {canToggleArgs && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="mx-1 mb-1 text-primary underline hover:bg-transparent"
                        onClick={() => setExpanded((v) => !v)}
                      >
                        {expanded ? tHook("toolApprovalDialog.collapse") : tHook("toolApprovalDialog.showAll")}
                      </Button>
                    )}
                  </div>
              </div>
            </details>

            {isElicitationForm && (
              <div
                className="mt-3 rounded-md border bg-background p-3"
                data-testid="mcp-elicitation-form"
              >
                <p className="mb-2 text-micro font-semibold">Requested fields</p>
                <div className="grid gap-3">
                  {elicitationFields.map((field) => {
                    const inputId = `mcp-elicitation-${field.name}`;
                    const labelId = `${inputId}-label`;
                    const value = elicitationValues[field.name];
                    const invalid =
                      isRequiredElicitationValueMissing(field, value) ||
                      isNumericFieldInvalid(field, value);
                    return (
                      <div key={field.name} className="grid gap-1.5">
                        <Label
                          id={labelId}
                          htmlFor={field.enumOptions || field.kind === "boolean" ? inputId : undefined}
                          className="text-micro"
                        >
                          {field.label}
                          {field.required && <span className="ml-1 text-destructive-fill">*</span>}
                        </Label>
                        {field.enumOptions ? (
                          <NativeSelect
                            id={inputId}
                            size="sm"
                            className="w-full"
                            value={typeof value === "string" ? value : ""}
                            aria-invalid={invalid || undefined}
                            data-testid={`mcp-elicitation-field-${field.name}`}
                            onChange={(event) => {
                              const nextValue = event.target.value;
                              setElicitationValues((current) => ({
                                ...current,
                                [field.name]: nextValue,
                              }));
                            }}
                          >
                            <NativeSelectOption value="">Select...</NativeSelectOption>
                            {field.enumOptions.map((option) => (
                              <NativeSelectOption key={option.key} value={option.key}>
                                {option.label}
                              </NativeSelectOption>
                            ))}
                          </NativeSelect>
                        ) : field.kind === "boolean" ? (
                          <div className="flex items-center gap-2">
                            <Checkbox
                              id={inputId}
                              checked={value === true}
                              data-testid={`mcp-elicitation-field-${field.name}`}
                              onCheckedChange={(checked) => {
                                setElicitationValues((current) => ({
                                  ...current,
                                  [field.name]: checked === true,
                                }));
                              }}
                            />
                            <Label htmlFor={inputId} className="text-micro font-normal">
                              True
                            </Label>
                          </div>
                        ) : (
                          <div
                            id={inputId}
                            className="min-w-0 rounded-md border bg-muted/(--opacity-light) px-3 py-2 text-micro"
                            role="group"
                            aria-labelledby={labelId}
                            aria-invalid={invalid || undefined}
                            data-testid={`mcp-elicitation-field-${field.name}`}
                            data-readonly="true"
                          >
                            {typeof value === "string" && value.trim().length > 0 ? (
                              <code className="break-all font-mono">{value}</code>
                            ) : (
                              <span className="text-muted-foreground">
                                {tHook("toolApprovalDialog.noTypedValueProvided")}
                              </span>
                            )}
                          </div>
                        )}
                        {field.description && (
                          <p className="text-dense text-muted-foreground">
                            {field.description}
                          </p>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {isUnsupportedElicitationForm && (
              <div
                className="mt-3 rounded-md border border-destructive-fill bg-destructive-wash p-3 text-micro text-foreground [&>svg]:text-destructive-fill"
                data-testid="mcp-elicitation-unsupported"
              >
                Requested form schema is not supported.
              </div>
            )}

            {isUnsupportedElicitationForm || elicitationInvalid && (
              <p
                id="mcp-elicitation-input-unavailable"
                className="mt-2 text-tiny text-muted-foreground"
                data-testid="mcp-elicitation-input-unavailable"
              >
                {tHook("toolApprovalDialog.typedInputOutsideApproval")}
              </p>
            )}

          </div>

        </section>
          <footer ref={help.footerRef} className={`min-w-0 shrink-0 space-y-1.5 border-t bg-card px-3 py-2 sm:px-4 ${help.scrollDock ? "sticky bottom-0 z-10" : ""}`}>
            {shellRule && (shellRule.gitBashPrefixRule === undefined || shellRule.persistentAllowed) ? (
              <div className="space-y-1" data-testid="approval-shell-rule-context">
                {/* Only unconfined runs display the outside-sandbox warning. */}
                {showsHostExecution ? (
                  <p className="text-dense text-muted-foreground" data-testid="approval-shell-outside-sandbox">{outsideSandboxText(tHook, projectOutcome, everywhereOutcome)}</p>
                ) : null}
                {shellProjectCaption !== null ? <p className="break-all text-tiny text-muted-foreground" data-testid="approval-shell-rule-scope-target">
                    {shellProjectCaption}
                  </p> : null}
                {/* An -EncodedCommand payload is shown as the script it runs; the host checked that text, and no rule covers it. */}
                {shellRule.decodedCommands?.map((decoded, index) => (
                  <div key={index} className="min-w-0 space-y-0.5" data-testid="approval-shell-decoded-command">
                    <p className="text-tiny font-medium ave-mark-warning">{tHook("toolApprovalDialog.shellDecodedCommand")}</p>
                    <code className="block whitespace-pre-wrap break-all rounded bg-muted px-1.5 py-1 font-mono text-dense">{decoded}</code>
                  </div>
                ))}
              </div>
            ) : null}
            {request.scheduleFiles ? (
              <ScheduleFilesSwitch project={request.scheduleFiles.project} checked={scheduleFilesOn === true} disabled={recordingDecision || interactionLocked}
                onChange={(on) => setFilesOffRequestId(on ? null : request.id)} />
            ) : null}
            {readjudicationOffered ? (
              <div className="min-w-0 space-y-1 rounded-md border p-2" data-testid="approval-readjudication">
                <div className="flex items-center gap-2">
                  <Checkbox
                    id={`approval-readjudication-${request.id}`}
                    aria-describedby={`approval-readjudication-note-${request.id}`}
                    data-testid="approval-readjudication-opt-in"
                    checked={readjudicateSelected}
                    disabled={recordingDecision || interactionLocked}
                    onCheckedChange={(checked) => setReadjudicationRequestId(checked === true ? request.id : null)}
                  />
                  <Label htmlFor={`approval-readjudication-${request.id}`} className="text-micro">
                    {tHook("toolApprovalDialog.readjudicationLabel")}
                  </Label>
                </div>
                <p id={`approval-readjudication-note-${request.id}`} className="text-tiny text-muted-foreground">
                  {evidenceScopeText(tHook, evidenceOutcome, readjudicateSelected)}
                </p>
                <code className="block break-all text-tiny text-muted-foreground" data-testid="approval-readjudication-evidence">
                  {request.readjudication?.pluginId} · {request.readjudication?.signerKeyId}
                </code>
              </div>
            ) : null}
            <ApprovalDecisionBar
              model={decisionModel}
              state={decision}
              disabled={slotsDisabled}
              onCommit={handleCardChoice}
              onEditInSettings={onOpenPermanentDeny
                ? () => {
                    if (recordingRequestIdRef.current === null) onOpenPermanentDeny(request, finalVerdict as UserApprovalVerdict);
                  }
                : undefined}
              editInSettingsDisabled={recordingDecision}
              outcome={selectedOutcome}
              stackWhenNarrow={narrowLaneScroll}
              slotProps={(slot) => {
                const slotDisabled = slotsDisabled[slot];
                const common = {
                  ref: (element: HTMLButtonElement | null) => {
                    decisionButtonRefs.current[slot] = element;
                  },
                  tabIndex: decisionIndex === slot && !slotDisabled ? 0 : -1,
                  onFocus: () => setDecisionIndex(slot),
                  "data-proposed": proposedDecisionIndex === slot && !slotDisabled ? "true" : undefined,
                };
                if (slot === 0) {
                  return {
                    ...common,
                    title: decisionShortcutsActive ? tHook("toolApprovalDialog.shortcutD") : undefined,
                    "aria-describedby": interactionLocked ? "approval-decision-locked" : undefined,
                  };
                }
                if (slot === 1) {
                  return {
                    ...common,
                    title: persistentUnavailableReason
                      ?? (approveDisabled ? tHook("toolApprovalDialog.completeRequiredChoices") : undefined),
                    "aria-describedby": interactionLocked
                      ? "approval-decision-locked"
                      : persistentUnavailableReason
                        ? "allow-always-unavailable-reason"
                        : approveDisabled
                          ? approveDisabledDescriptionId
                          : undefined,
                  };
                }
                return {
                  ...common,
                  title: approveButtonTitle,
                  "aria-describedby": interactionLocked
                    ? "approval-decision-locked"
                    : approveDisabled
                      ? approveDisabledDescriptionId
                      : undefined,
                };
              }}
            />
            {persistentUnavailableReason ? (
              <p
                id="allow-always-unavailable-reason"
                className="text-tiny text-muted-foreground"
                data-testid="allow-always-unavailable-reason"
              >
                {persistentUnavailableReason}
              </p>
            ) : null}
            {browserTargetText(tHook, request) ? (
              <p className="text-tiny text-muted-foreground" data-testid="approval-browser-target">
                {browserTargetText(tHook, request)}
              </p>
            ) : null}
            {terminalTargetText(tHook, request) ? (
              <p className="text-tiny text-muted-foreground break-all" data-testid="approval-terminal-target">
                {terminalTargetText(tHook, request)}
              </p>
            ) : null}
            {terminalCommandNotes(tHook, request).map((note) => (
              <p key={note} className="text-tiny ave-mark-warning break-all" data-testid="approval-terminal-note">
                {note}
              </p>
            ))}
            {liveScopeText !== null ? (
              <p className="text-tiny text-muted-foreground" data-testid="allow-always-exact-scope">
                {liveScopeText}
              </p>
            ) : null}
            {deniedOutcome !== null ? (
              <p className="text-tiny text-muted-foreground" data-testid="approval-refused-deny-scope">{choiceOutcomeText(tHook, deniedOutcome, "hint")}</p>
            ) : null}
            {interactionLocked ? (
              <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-1">
                <p
                  id="approval-decision-locked"
                  className="text-tiny text-muted-foreground"
                  data-testid="approval-decision-locked"
                >
                  {tHook("toolApprovalDialog.decisionPendingInSettings")}
                </p>
                {/* Settings holds this request's exact-deny draft; the way back to it stays open while every decision is locked. */}
                {onOpenPermanentDeny && decision.selected !== "deny-always" ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="link"
                    className="min-w-0 max-w-full shrink text-right whitespace-normal break-words"
                    data-testid={TEST_IDS.openPermanentDenySettings}
                    onClick={() => onOpenPermanentDeny(request, finalVerdict as UserApprovalVerdict)}
                  >
                    {tHook("toolApprovalDialog.openPermissionSettings")}
                  </Button>
                ) : null}
              </div>
            ) : null}
            {recordError ? (
              <p className="text-dense ave-mark-destructive" role="alert" data-testid="exact-decision-save-error">
                {recordError}
              </p>
            ) : null}
          </footer>
      </div>
    </div>
  );
}

function isMenuTarget(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest('[role="menu"]') !== null;
}

function isTextEntryShortcutTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  return target.closest(
    'input, textarea, select, [role="textbox"], [contenteditable="true"]',
  ) !== null;
}

function parseArgs(args: unknown): ParsedSummary | null {
  if (!args || typeof args !== "object" || Array.isArray(args)) return null;
  return args as ParsedSummary;
}

/** Built-in reads the host performs itself; no OS isolation row applies to them. grep_files runs the pinned ripgrep with host-built arguments. */
const IN_PROCESS_READ_TOOLS: ReadonlySet<string> = new Set([
  "read_file", "view_image", "read_document", "list_files", "glob_files", "grep_files",
]);

function approvalSandboxSummary(request: ApprovalRequest): ReviewBasisRow | null {
  const plan = request.executionPlan;
  const cap = plan?.capability ?? request.sandboxCapability;
  if (!cap && !request.commandRoute && !request.mcpServerIsolated) return null;
  if (!plan && !request.commandRoute && request.source === "builtin" && IN_PROCESS_READ_TOOLS.has(request.toolName)) return null;

  let value: string;
  if (request.commandRoute) {
    value = commandRouteLabel(request.commandRoute, t, { approvalDetail: true });
  } else if (request.mcpServerIsolated) {
    value = t("toolApprovalDialog.sandboxServerIsolated");
  } else if (cap?.kind === "partial") {
    value = t("toolApprovalDialog.sandboxPartial");
  } else if (cap?.kind === "fs-only") {
    value = t("toolApprovalDialog.sandboxFsOnly");
  } else if (cap?.kind === "none") {
    // "Runs with your account" holds for a local host process; an MCP server may run on another machine.
    value = t(request.source === "mcp" ? "toolApprovalDialog.sandboxNoneNeutral" : "toolApprovalDialog.sandboxNone");
  } else if (cap?.confidence === "assumed") {
    value = t("toolApprovalDialog.sandboxUnverified");
  } else if (cap?.kind === "disposable-container") {
    value = t("commandRoute.disposableGuest");
  } else if (
    cap?.confines &&
    !(cap.confines.filesystem && cap.confines.process && cap.confines.network)
  ) {
    // Said in words from the same three marks: what the isolation blocks and what it leaves open.
    const parts = [
      [cap.confines.network, t("toolApprovalDialog.sandboxPartNetwork")],
      [cap.confines.filesystem, t("toolApprovalDialog.sandboxPartFiles")],
      [cap.confines.process, t("toolApprovalDialog.sandboxPartProcess")],
    ] as const;
    // A part is blocked only when the host says exactly that. Anything else that is not "open" is named as partly blocked, so the
    // sentence can never claim more isolation than there is.
    const blocked = parts.filter(([on]) => (on as unknown) !== false)
      .map(([on, name]) => (on as unknown) === true ? name : t("toolApprovalDialog.sandboxPartPartly", { name }));
    const open = parts.filter(([on]) => (on as unknown) === false).map(([, name]) => name);
    const listed = (names: readonly string[]) => names.join(", ") || t("toolApprovalDialog.sandboxPartNone");
    value = t("toolApprovalDialog.sandboxNetworkOnly", { blocked: listed(blocked), open: listed(open) });
  } else {
    value = t("toolApprovalDialog.sandboxActive");
  }
  if (!request.commandRoute && plan?.requiresExplicitUserApproval === true) {
    value += ` · ${t("toolApprovalDialog.allowOnce")}`;
  }
  return {
    label: t("toolApprovalDialog.rowSandbox"),
    value,
    testId: plan ? "tool-approval-execution-plan" : "tool-approval-sandbox",
  };
}

/** A host-resolved file path is one line; other summaries may be multi-line but never carry invisible characters. */
function targetRowText(filePath: string | undefined, summary: string): string {
  return filePath === undefined
    ? revealHiddenCharacters(summary, { lineBreaks: false })
    : revealHiddenCharacters(displayHostPath(filePath), { lineBreaks: true });
}

function approvalReviewRows(
  request: ApprovalRequest,
  category: ToolCategory,
  inputSummary: string,
  originLabel: string,
  _source: string,
  _sourceBadge: string,
): ReviewBasisRow[] {
  const parsed = parseArgs(request.args);
  const reviewer = request.userOwnedSurfaceReviewFallback === true ? request.reviewerVerdict?.reason ?? request.reason : request.reviewerVerdict
    ? `${riskLevelKoLabel(request.reviewerVerdict.level)} · ${request.reviewerVerdict.reason}`
    : approvalAskReason(request, t) ?? request.reason;
  // Source, trust origin, category, conversation and sandbox now live in the compact always-visible summary. Details contain only additional evidence.
  const rows: ReviewBasisRow[] = [];
  if (isNonUserTrustOrigin(request.trustOrigin)) {
    rows.push({
      label: t("toolApprovalDialog.rowCaution"),
      value: t("toolApprovalDialog.cautionNonUserOrigin", { originLabel }),
    });
  }

  // Elaboration rows render ONLY when they carry actual per-invocation data; pickSummary's hardcoded "…not specified" fallback is dropped so the dock shows real args, not boilerplate. The primary data row (target / command /
  // endpoint) + the reviewer verdict always render. Always-hardcoded/redundant rows (write impact = source·category·note; read scope = source·category·…; read volume) are removed; origin + category already live in the tiles + 판단.
  const NO_DATA = "__AVE_NO_APPROVAL_DATA__";
  const optRow = (
    label: string,
    keys: string[],
    opts: Partial<ReviewBasisRow> = {},
  ): ReviewBasisRow | null => {
    const v = pickSummary(parsed, keys, NO_DATA);
    return v === NO_DATA ? null : { label, value: v, ...opts };
  };
  const kept = (...rs: (ReviewBasisRow | null)[]): ReviewBasisRow[] =>
    rs.filter((r): r is ReviewBasisRow => r !== null);

  if (request.requestedOutputCard) {
    const { ownerId, target, canonicalTarget, serviceEndpoint } = request.requestedOutputCard;
    rows.push(
      { label: t("tailnetWorkReviews.outputOwner"), value: ownerId, monospace: true },
      ...(serviceEndpoint === undefined ? [] : [{ label: t("tailnetWorkReviews.outputServiceEndpoint"), value: serviceEndpoint, monospace: true }]),
      { label: t("tailnetWorkReviews.outputTarget"), value: target ?? t("tailnetWorkReviews.outputTargetUnknown"), monospace: true },
      ...(canonicalTarget === undefined ? [] : [{ label: t("tailnetWorkReviews.outputCanonicalTarget"), value: canonicalTarget, monospace: true }]),
    );
  } else if (category === "read") {
    rows.push(
      { label: t("toolApprovalDialog.rowTarget"), value: targetRowText(request.target?.filePath, pickSummary(parsed, ["path", "paths", "target", "targets", "file", "directory", "resource", "query", "url", "uri"], inputSummary)), monospace: true, testId: "tool-approval-input" },
      { label: t("toolApprovalDialog.rowSensitivity"), value: sensitivityLabel(parsed) },
    );
  } else if (category === "write") {
    rows.push(
      { label: t("toolApprovalDialog.rowTarget"), value: targetRowText(request.target?.filePath, pickSummary(parsed, ["path", "paths", "target", "targets", "file", "configKey", "taskId", "routineId", "id"], inputSummary)), monospace: true, testId: "tool-approval-input" },
      ...kept(
        optRow(t("toolApprovalDialog.rowChange"), ["operation", "action", "mode", "patch", "content", "body", "text"], { monospace: true }),
        request.toolName === "routine_schedule" && requestsScheduleChatLink(parsed?.execution, parsed?.connectToThisChat)
          ? { label: t("toolApprovalDialog.rowConnection"), value: t("toolApprovalDialog.connectToThisChat"), testId: "tool-approval-connect-row" }
          : null,
        optRow(t("toolApprovalDialog.rowRecovery"), ["diff", "backup", "rollback", "undo"]),
      ),
    );
  } else if (category === "network") {
    rows.push(
      { label: t("toolApprovalDialog.rowEndpoint"), value: pickSummary(parsed, ["endpoint", "url", "uri", "host", "baseUrl"], t("toolApprovalDialog.endpointNotSpecified")), monospace: true, testId: "tool-approval-input" },
      ...kept(
        optRow(t("toolApprovalDialog.rowMethod"), ["method", "httpMethod"]),
        optRow(t("toolApprovalDialog.rowPayload"), ["payload", "body", "message", "text", "input", "params", "args"], { monospace: true }),
        optRow(t("toolApprovalDialog.rowAuthScope"), ["auth", "scope", "scopes", "tenant", "account"]),
      ),
    );
  } else if (category === "shell") {
    rows.push(
      { label: t("toolApprovalDialog.rowCommand"), value: pickSummary(parsed, ["command", "cmd", "args", "script", "argv"], inputSummary), monospace: true, testId: "tool-approval-input" },
      ...kept(request.toolName === "bash" && parsed?.run_in_background === true
        ? { label: t("toolApprovalDialog.rowLifetime"), value: t("toolApprovalDialog.backgroundRequested") } : null),
      ...kept(
        optRow(t("toolApprovalDialog.rowCwdEnv"), ["cwd", "workingDirectory", "env", "environment"], { monospace: true }),
      ),
      { label: t("toolApprovalDialog.rowLimits"), value: formatEvaluationLimits(request.evaluationContext) },
    );
  } else {
    rows.push({
      label: t("toolApprovalDialog.rowInput"),
      value: inputSummary,
      monospace: true,
      testId: "tool-approval-input",
    });
  }

  rows.push(
    { label: t("toolApprovalDialog.rowVerdict"), value: reviewer },
  );
  // Every row is model, reviewer or tool-input text: none may carry a character the reader cannot see.
  return rows.map(row => ({ ...row, value: revealHiddenCharacters(row.value, { lineBreaks: false }) }));
}

/** Compact `source:tool` identity for the Tool/Source tile; `builtin:bash`, `mcp:<tool>`, or `<pluginId>:<tool>` for a plugin (agent-action) call. One short token
 * instead of the old three-line source/plugin/scope stack, so the approval content fits without scrolling. The origin + risk are still shown in the review box's 출처/판단 rows. */
function sourceToolToken(request: ApprovalRequest): string {
  const tool = request.toolName;
  if (request.kind === "agent-action" && request.sourcePluginId) {
    return `${request.sourcePluginId}:${tool}`;
  }
  return `${request.source ?? "unknown"}:${tool}`;
}
