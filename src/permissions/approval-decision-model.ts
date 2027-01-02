/** The decisions every approval card offers (owner 2026-10-25, unified approval card), as data: one row of Deny ▾ | Allow for this conversation ▾ | Allow once, the same six choices for every approval type, and per type which of them this request offers, why the others are not offered, and the rule a remembering choice saves. `ApprovalDecisionBar` draws it; each card maps the chosen choice onto its own host answer. Nothing here decides authority: every choice is checked again by the host. */
import type { ApprovalRequest } from "./approval-gate.js";
import type { EgressGrantScope } from "../shared/egress-grant-scopes.js";
import { isSessionOnlyApprovalMemoryScope, resolveUserApprovalVerdict, type ApprovalRuleSave, type ShellRuleApproval, type ShellRuleSaveScope } from "../shared/permissions-events.js";
import { buildApprovalScopeOptions, type ApprovalScopeOption } from "./approval-scope-options.js";

/** The choices of the row. The two dropdowns hold the remembering ones; Allow for this conversation is in its dropdown too, so a session rule can be selected and edited like the others. Allow for this run is listed only on a card a template run's stage session raised (owner decision 2026-11-16). */
export type ApprovalCardChoice =
  | "deny-once"
  | "deny-always"
  | "allow-session"
  | "allow-run"
  | "allow-project"
  | "allow-everywhere"
  | "allow-once";

/** A choice a dropdown holds. */
export type RememberingChoice = Exclude<ApprovalCardChoice, "deny-once" | "allow-once">;

const ALLOW_MENU_CHOICES = ["allow-session", "allow-project", "allow-everywhere"] as const satisfies readonly RememberingChoice[];
/** A stage card's lasting allows: the run sits between the conversation and the saved scopes. */
const STAGE_ALLOW_MENU_CHOICES = ["allow-session", "allow-run", "allow-project", "allow-everywhere"] as const satisfies readonly RememberingChoice[];

/** The template-run stage a card was raised for, as the host derived it (`ApprovalRequest.runStage`); absent on every other card. */
type RunStage = NonNullable<ApprovalRequest["runStage"]>;

/** How "Edit rule" edits a selected choice's rule: in the card (a rule the host checks against the card's grammar), in Settings (an exact tool approval), or not at all. */
type RuleEditing = "inline" | "settings" | null;

interface DecisionOption {
  readonly offered: boolean;
  /** i18n key of why the choice is not offered; null when it is. */
  readonly reasonKey: string | null;
  /** The rule this choice saves unless edited (shown on the card); null when it saves no rule text or the host derived none. */
  readonly rule: string | null;
  readonly editing: RuleEditing;
  /** The choice has no rule of its own to save, so it is saved only after the person writes one. */
  readonly needsEdit: boolean;
  /** i18n key of the choice's label. */
  readonly labelKey: string;
  /** i18n key of what an offered choice covers, when the label alone would mislead (a host terminal card's Always deny saves a broad Bash rule). */
  readonly noteKey?: string;
}

export interface ApprovalDecisionModel {
  /** Which approval type the row was built for; also the bar's `data-approval-variant`. */
  readonly variant: "shell" | "git-bash" | "network" | "exact" | "path-grant" | "one-shot";
  readonly options: Readonly<Record<RememberingChoice, DecisionOption>>;
  /** An edited allow that is a wildcard runs only sandboxed commands; the card says so while the rule is edited. */
  readonly warnsOnWildcardAllow: boolean;
  /** The lasting allows this card lists, in order; absent means every one of {@link ALLOW_MENU_CHOICES}. */
  readonly allowChoices?: readonly RememberingChoice[];
}

export const DECISION_LABEL_KEYS: Readonly<Record<ApprovalCardChoice, string>> = {
  "deny-once": "toolApprovalDialog.decisionDeny",
  "deny-always": "toolApprovalDialog.decisionDenyAlways",
  "allow-session": "toolApprovalDialog.decisionAllowSession",
  "allow-run": "toolApprovalDialog.decisionAllowRun",
  "allow-project": "toolApprovalDialog.decisionAllowProject",
  "allow-everywhere": "toolApprovalDialog.decisionAllowEverywhere",
  "allow-once": "toolApprovalDialog.allowOnce",
};


/** A folder card's lasting allow is "Always allow this folder", not "everywhere": it grants the folder, not the tool. */
export const FOLDER_ALLOW_LABEL_KEY = "toolApprovalDialog.decisionAllowFolder";

function offered(rule: string | null, editing: RuleEditing, labelKey: string, needsEdit = false): DecisionOption {
  return { offered: true, reasonKey: null, rule, editing, needsEdit, labelKey };
}

function refused(reasonKey: string, labelKey: string): DecisionOption {
  return { offered: false, reasonKey, rule: null, editing: null, needsEdit: false, labelKey };
}

const label = (choice: RememberingChoice): string => DECISION_LABEL_KEYS[choice];

/** The run choice of a card that lists none, or whose host offers none: never offered. */
const NO_RUN_ALLOW: DecisionOption = refused("toolApprovalDialog.runAllowUnavailable", label("allow-run"));

/** A stage card lists "Allow for this run"; every other card keeps the three lasting allows. */
function stageAllowChoices(stage: RunStage | undefined): Pick<ApprovalDecisionModel, "allowChoices"> {
  return stage === undefined ? {} : { allowChoices: STAGE_ALLOW_MENU_CHOICES };
}

export function offersFloorSessionWaiver(rule: ShellRuleApproval | undefined): boolean {
  return rule?.floorSessionOnly === true && rule.sessionAllowed;
}

/** A bash or PowerShell card: every remembering choice saves a `Bash(...)` / `PowerShell(...)` rule, editable in the card. Always deny saves the command's literal argv, or a rule the person writes when there is none. */
// The reason a shell card with no exact rule names on its allow saves.
function exactRuleUnavailableKey(rule: ShellRuleApproval): string {
  switch (rule.exactRuleUnavailable) {
    case "runtime-evaluation": return "toolApprovalDialog.shellExactRuleRuntimeEvaluation";
    case "executable-unverified": return "toolApprovalDialog.gitBashExecutableUnverified";
    case "shell-builtin": return "toolApprovalDialog.gitBashShellBuiltin";
    case "one-shot": return "toolApprovalDialog.persistentUnavailableOneShot";
    default: return "toolApprovalDialog.shellExactRuleUnavailable";
  }
}

/** On a paired computer a choice saves the rule it shows; one that needs a rule written first is not offered. */
export function offeredRulesOnly(model: ApprovalDecisionModel): ApprovalDecisionModel {
  const options = Object.fromEntries(Object.entries(model.options).map(([choice, option]) => [choice,
    option.needsEdit ? refused("toolApprovalDialog.persistentUnavailableOneShot", option.labelKey) : { ...option, editing: null },
  ])) as ApprovalDecisionModel["options"];
  return { ...model, options };
}

/** A command that runs without isolation, on a paired computer: an allow is for this once, this conversation or this run, and saves no rule. */
export function noSavedAllow(model: ApprovalDecisionModel): ApprovalDecisionModel {
  const options = Object.fromEntries(Object.entries(model.options).map(([choice, option]) => [choice,
    choice !== "allow-project" && choice !== "allow-everywhere" ? option : refused("toolApprovalDialog.persistentUnavailableOneShot", option.labelKey),
  ])) as ApprovalDecisionModel["options"];
  return { ...model, options };
}

export function shellDecisionModel(rule: ShellRuleApproval, stage?: RunStage): ApprovalDecisionModel {
  // The host holds this card's command, dialect, cwd and route for the conversation; there is no rule to show or edit.
  const conversation = rule.conversationAllowed === true ? offered(null, null, label("allow-session")) : undefined;
  if (rule.gitBashPrefixRule !== undefined) {
    const unavailable = (choice: RememberingChoice) => refused("toolApprovalDialog.persistentUnavailableOneShot", label(choice));
    const choice = (pattern: string | null, editing: RuleEditing, labelKey: string) => pattern !== null && rule.persistentAllowed
      ? offered(pattern, editing, labelKey)
      : refused(rule.exactRule === null ? exactRuleUnavailableKey(rule) : "toolApprovalDialog.shellExactRuleUnavailable", labelKey);
    return {
      variant: "git-bash",
      options: {
        "deny-always": unavailable("deny-always"),
        "allow-session": conversation ?? unavailable("allow-session"),
        "allow-run": NO_RUN_ALLOW,
        "allow-project": choice(rule.exactRule, null, "toolApprovalDialog.gitBashAllowExact"),
        "allow-everywhere": choice(rule.gitBashPrefixRule, "inline", "toolApprovalDialog.gitBashAllowPrefix"),
      },
      warnsOnWildcardAllow: false,
      allowChoices: conversation === undefined ? ["allow-project", "allow-everywhere"] : ["allow-session", "allow-project", "allow-everywhere"],
    };
  }
  if (rule.floorSessionOnly === true) {
    // The host saves the session grant it holds for this card; there is no rule to show or edit.
    const once = (choice: RememberingChoice) => refused("toolApprovalDialog.persistentUnavailableOneShot", label(choice));
    return {
      variant: "shell",
      options: {
        "deny-always": once("deny-always"),
        "allow-session": offersFloorSessionWaiver(rule) ? offered(null, null, label("allow-session")) : once("allow-session"),
        // A floor is answered once or for its own session; the run never passes it.
        "allow-run": once("allow-run"),
        "allow-project": once("allow-project"),
        "allow-everywhere": once("allow-everywhere"),
      },
      warnsOnWildcardAllow: false,
      ...stageAllowChoices(stage),
    };
  }
  const exact = rule.exactRule;
  const allow = (choice: RememberingChoice, allowed: boolean): DecisionOption =>
    exact === null
      ? refused(exactRuleUnavailableKey(rule), label(choice))
      : allowed
        ? offered(exact, "inline", label(choice))
        : refused("toolApprovalDialog.persistentUnavailableOneShot", label(choice));
  return {
    variant: "shell",
    options: {
      "deny-always": rule.denyAllowed
        ? offered(rule.denyRule, "inline", label("deny-always"), rule.denyRule === null)
        : refused("toolApprovalDialog.persistentUnavailableOneShot", label("deny-always")),
      "allow-session": conversation ?? allow("allow-session", rule.sessionAllowed),
      // The run rule is the session rule's text, kept for the run's stage sessions instead of this one.
      "allow-run": stage?.runAllowOffered === true ? allow("allow-run", rule.sessionAllowed) : NO_RUN_ALLOW,
      "allow-project": allow("allow-project", rule.persistentAllowed),
      "allow-everywhere": allow("allow-everywhere", rule.persistentAllowed),
    },
    warnsOnWildcardAllow: true,
    ...stageAllowChoices(stage),
  };
}

type EgressPayload = NonNullable<ApprovalRequest["egressHost"]>;

/** A network card: an allow left as it is keeps the grant of that lifetime (revocable with the other grants); Always deny, and any allow whose rule is edited, saves a `Network(...)` host rule. Rule editing is unavailable for address literals. */
export function networkDecisionModel(payload: EgressPayload, sessionId: string | undefined): ApprovalDecisionModel {
  const rule = payload.rule;
  const ruleEditing = (scopeHoldsRule: boolean): RuleEditing => rule !== null && scopeHoldsRule ? "inline" : null;
  const scoped = (choice: RememberingChoice, scope: EgressGrantScope, holdsRule: boolean, labelKey = label(choice)): DecisionOption =>
    payload.scopes.includes(scope)
      ? offered(ruleEditing(holdsRule) === null ? null : rule, ruleEditing(holdsRule), labelKey)
      : refused(payload.network === "public" ? "toolApprovalDialog.networkScopeNotOffered" : "toolApprovalDialog.networkLocalScopeNotOffered", labelKey);
  return {
    variant: "network",
    options: {
      "deny-always": rule === null
        ? refused("toolApprovalDialog.networkRuleUnavailable", label("deny-always"))
        : offered(rule, "inline", label("deny-always")),
      "allow-session": scoped("allow-session", "session", sessionId !== undefined),
      "allow-run": NO_RUN_ALLOW,
      "allow-project": scoped("allow-project", "project", payload.projectCwd !== undefined),
      "allow-everywhere": scoped("allow-everywhere", "always", true),
    },
    // An edited `Network(*.…)` allow decides only sandboxed commands' connections; the host saves it with the same warning as a wildcard shell allow.
    warnsOnWildcardAllow: true,
  };
}

/** A card whose remembered allow is an exact tool approval (this tool with this input): for the conversation, for this project folder, or everywhere (a user-global approval, owner 2026-10-25); Always deny as an exact deny, edited in Settings. */
export function exactDecisionModel(input: {
  readonly sessionOnly: boolean;
  readonly hasSession: boolean;
  /** Why an allow cannot be remembered for this request, or null when it can. */
  readonly allowRefusalKey: string | null;
  /** Why the exact-approval store records nothing for this request (a one-shot ask), or null when it records a deny. */
  readonly denyRefusalKey: string | null;
  /** Settings can hold this request's exact-deny draft. */
  readonly settingsEditing: boolean;
  /** The template-run stage the card was raised for. */
  readonly stage?: RunStage;
  /** What the conversation allow is called when it covers more than this tool, as a web_fetch site allow does. */
  readonly sessionLabelKey?: string;
}): ApprovalDecisionModel {
  const choiceLabel = (choice: RememberingChoice): string =>
    choice === "allow-session" && input.sessionLabelKey !== undefined ? input.sessionLabelKey : label(choice);
  const allow = (choice: RememberingChoice): DecisionOption =>
    input.allowRefusalKey !== null
      ? refused(input.allowRefusalKey, choiceLabel(choice))
      : offered(null, null, choiceLabel(choice));
  return {
    variant: "exact",
    options: {
      "deny-always": input.denyRefusalKey !== null
        ? refused(input.denyRefusalKey, label("deny-always"))
        : offered(null, input.settingsEditing ? "settings" : null, label("deny-always")),
      "allow-session": input.hasSession || input.allowRefusalKey !== null ? allow("allow-session") : refused("toolApprovalDialog.sessionAllowNeedsConversation", choiceLabel("allow-session")),
      "allow-run": input.sessionOnly ? refused("toolApprovalDialog.sessionOnlyRemember", label("allow-run"))
        : input.stage?.runAllowOffered === true && input.hasSession ? allow("allow-run") : NO_RUN_ALLOW,
      "allow-project": input.sessionOnly ? refused("toolApprovalDialog.sessionOnlyRemember", label("allow-project")) : allow("allow-project"),
      "allow-everywhere": input.sessionOnly ? refused("toolApprovalDialog.sessionOnlyRemember", label("allow-everywhere")) : allow("allow-everywhere"),
    },
    warnsOnWildcardAllow: false,
    ...stageAllowChoices(input.stage),
  };
}

/** Folder grants cover the host-resolved parent for the session or persistently. Always deny records an exact deny where that store is available. */
export function pathGrantDecisionModel(parent: string | null, parentReasonKey: string, settingsEditing: boolean, denyRefusalKey: string | null, sessionParent: string | null = null): ApprovalDecisionModel {
  const notFolder = (choice: RememberingChoice) => refused("toolApprovalDialog.pathGrantOnlyFolder", label(choice));
  return {
    variant: "path-grant",
    options: {
      "deny-always": denyRefusalKey !== null
        ? refused(denyRefusalKey, label("deny-always"))
        : offered(null, settingsEditing ? "settings" : null, label("deny-always")),
      "allow-session": sessionParent === null ? refused(parentReasonKey, label("allow-session")) : offered(sessionParent, null, label("allow-session")),
      "allow-run": NO_RUN_ALLOW,
      "allow-project": notFolder("allow-project"),
      "allow-everywhere": parent === null ? refused(parentReasonKey, FOLDER_ALLOW_LABEL_KEY) : offered(parent, null, FOLDER_ALLOW_LABEL_KEY),
    },
    warnsOnWildcardAllow: false,
    allowChoices: ["allow-everywhere", "allow-session", "allow-project"],
  };
}

/** A request the host answers once only (an elicitation or a host-narrowed choice set): every remembering choice is shown and refused with the reason. */
export function oneShotDecisionModel(reasonKey: string): ApprovalDecisionModel {
  return {
    variant: "one-shot",
    options: {
      "deny-always": refused(reasonKey, label("deny-always")),
      "allow-session": refused(reasonKey, label("allow-session")),
      "allow-run": refused(reasonKey, label("allow-run")),
      "allow-project": refused(reasonKey, label("allow-project")),
      "allow-everywhere": refused(reasonKey, label("allow-everywhere")),
    },
    warnsOnWildcardAllow: false,
  };
}

export function conversationAskDecisionModel(conversation: boolean): ApprovalDecisionModel {
  const model = oneShotDecisionModel("toolApprovalDialog.persistentUnavailableOneShot");
  if (!conversation) return model;
  return { ...model, allowChoices: ["allow-session"],
    options: { ...model.options, "allow-session": offered(null, null, label("allow-session")) } };
}

/** What the middle button does with nothing selected: the first allow its dropdown offers. */
export function defaultAllowChoice(model: ApprovalDecisionModel): RememberingChoice | null {
  return allowMenuChoices(model).find((choice) => model.options[choice].offered) ?? null;
}

/** The lasting allows `model`'s card lists. */
export function allowMenuChoices(model: ApprovalDecisionModel): readonly RememberingChoice[] {
  return model.allowChoices ?? ALLOW_MENU_CHOICES;
}

/** Why the middle button cannot allow anything, or null when it can: a folder card's reason is its folder's; every other card's is its first listed allow's. */
export function allowRefusalKey(model: ApprovalDecisionModel): string | null {
  if (defaultAllowChoice(model) !== null) return null;
  return model.options[model.variant === "path-grant" ? "allow-everywhere" : allowMenuChoices(model)[0] ?? "allow-session"].reasonKey;
}

/** The card rule a remembering choice stores: Always deny is user-global; allows are saved for the conversation, the run, the project or everywhere. */
export function ruleSaveFor(choice: RememberingChoice, editedRule: string | undefined): ApprovalRuleSave {
  const scope: ShellRuleSaveScope = choice === "allow-session" ? "session" : choice === "allow-run" ? "run" : choice === "allow-project" ? "project" : "always";
  const action = choice === "deny-always" ? "deny" : "allow";
  return editedRule === undefined ? { action, scope } : { action, scope, pattern: editedRule };
}

/** The shell submission and its preview use the same rule scope and draft. */
export function shellRuleSaveFor(
  model: ApprovalDecisionModel,
  shellRule: ApprovalRequest["shellRule"],
  choice: RememberingChoice,
  editedRule: string | undefined,
): ApprovalRuleSave {
  if (choice === "allow-session" && shellRule?.conversationAllowed === true) return ruleSaveFor("allow-session", undefined);
  if (model.variant === "git-bash") {
    return ruleSaveFor("allow-project", choice === "allow-everywhere" ? editedRule ?? model.options[choice].rule ?? undefined : undefined);
  }
  return ruleSaveFor(choice, editedRule);
}

/** How a network card answers a choice: the host rule to save first (Always deny, or an edited allow), then the gate answer. An allow left as it is answers with the grant of the same lifetime. */
export function networkAnswer(
  _payload: EgressPayload,
  choice: ApprovalCardChoice,
  editedRule: string | undefined,
): { readonly rule?: ApprovalRuleSave; readonly choice: "allow-once" | "deny-once"; readonly egressScope?: EgressGrantScope } {
  switch (choice) {
    case "deny-once":
      return { choice: "deny-once" };
    case "deny-always":
      return { rule: ruleSaveFor(choice, editedRule), choice: "deny-once" };
    case "allow-once":
      return { choice: "allow-once", egressScope: "once" };
    case "allow-run":
      // A network card keeps its own grant lifetimes and never offers the run.
      throw new Error("A network card offers no run allow");
    default: {
      if (editedRule !== undefined) return { rule: ruleSaveFor(choice, editedRule), choice: "allow-once", egressScope: "once" };
      const scope: EgressGrantScope = choice === "allow-session"
        ? "session"
        : choice === "allow-project" ? "project" : "always";
      return { choice: "allow-once", egressScope: scope };
    }
  }
}

export function isMcpElicitationRequest(request: ApprovalRequest | null): boolean {
  return Boolean(
    request &&
      request.source === "mcp" &&
      request.kind === "agent-action" &&
      request.toolName.startsWith("mcp:") &&
      request.toolName.endsWith(":elicitation"),
  );
}

export function isSessionOnlyRemember(request: Pick<ApprovalRequest, "approvalMemory"> | null | undefined): boolean {
  const memory = request?.approvalMemory;
  return memory?.kind === "key" && isSessionOnlyApprovalMemoryScope(memory.scope);
}

/** The folder scopes of an out-of-folder card by choice; null on every other card. */
export function folderScopesOf(request: ApprovalRequest | null): Record<"deny" | "always" | "session" | "once", ApprovalScopeOption | null> | null {
  if (request?.kind !== "out-of-allowed-dir") return null;
  const options = buildApprovalScopeOptions({
    candidatePath: request.outOfAllowedDir?.candidatePath ?? "",
    suggestedParent: request.outOfAllowedDir?.suggestedParent ?? null,
    ...(request.allowedChoices ? { allowedChoices: request.allowedChoices } : {}),
  });
  const scope = (choice: ApprovalScopeOption["choice"]) => options.find((option) => option.choice === choice) ?? null;
  return { deny: scope("deny-once"), always: scope("allow-always"), session: scope("allow-session"), once: scope("allow-once") };
}

/** Whether the host takes this request's allow for this once only. */
export function isOneShotRequest(request: ApprovalRequest | null): boolean {
  const narrowed = request?.allowedChoices !== undefined
    && !request.allowedChoices.includes("allow-always")
    && (request.kind !== "out-of-allowed-dir" || !request.allowedChoices.includes("allow-session"));
  return isMcpElicitationRequest(request) || request?.category === "agent-action" && request.kind === "agent-action" || narrowed;
}

/** The row of a card without a card of its own (a command, a tool, a folder). Every surface that shows such a card takes its choices from here. */
export function requestDecisionModel(request: ApprovalRequest | null, settingsEditing: boolean): ApprovalDecisionModel {
  const offered = fullRequestDecisionModel(request, settingsEditing);
  const ruled = request?.offeredRulesOnly ? offeredRulesOnly(offered) : offered;
  return request?.noSavedAllow ? noSavedAllow(ruled) : ruled;
}

function fullRequestDecisionModel(request: ApprovalRequest | null, settingsEditing: boolean): ApprovalDecisionModel {
  const verdict = resolveUserApprovalVerdict(request ?? {});
  const folder = folderScopesOf(request);
  const conversation = request?.allowedChoices?.includes("allow-session") === true;
  // One decision row for every approval type (owner 2026-10-25, unified approval card); only this model is type-specific. A request the host
  // answers once only is one-shot whatever else it is, so that is decided before the folder card.
  if (request?.explicitAskRule === true || conversation && folder === null) return conversationAskDecisionModel(conversation);
  // The template-run stage this card was raised for (host-derived); its card lists "Allow for this run".
  const runStage = request?.runStage;
  if (request?.shellRule) return shellDecisionModel(request.shellRule, runStage);
  if (isOneShotRequest(request)) {
    return oneShotDecisionModel(verdict === "high" ? "toolApprovalDialog.persistentUnavailableHighRisk" : "toolApprovalDialog.persistentUnavailableOneShot");
  }
  // The host records no exact decision, an Always deny included, for a one-shot ask (`one-shot-not-recordable`); such a card offers none.
  const denyRefusalKey = request?.exactRecordAllowed === false ? "toolApprovalDialog.persistentUnavailableOneShot" : null;
  if (folder) {
    return pathGrantDecisionModel(
      folder.always?.path ?? null,
      request?.outOfAllowedDir?.suggestedParent ? "toolApprovalDialog.persistentUnavailableOneShot" : "toolApprovalDialog.persistentUnavailableNoParent",
      settingsEditing,
      denyRefusalKey,
      folder.session?.path ?? null,
    );
  }
  // An exact tool approval is remembered only where the host allows it; the host checks again from its own snapshot.
  const allowRefusalKey = request?.persistentAllowAllowed === false
    ? "toolApprovalDialog.persistentUnavailableOneShot"
    : verdict === "high" && request?.persistentAllowAllowed !== true
      ? "toolApprovalDialog.persistentUnavailableHighRisk"
      : null;
  // A web_fetch conversation allow by origin is also the agent browser's grant for that site (owner decision 2026-12-11).
  const coversSite = request?.toolName === "web_fetch" && request.source === "builtin"
    && request.approvalMemory?.kind === "key" && request.approvalMemory.scope.kind === "origin";
  // A browser scope is remembered until restart only; the remember button says so and records `scope: "session"` (the record handler enforces it).
  return exactDecisionModel({ sessionOnly: isSessionOnlyRemember(request), hasSession: Boolean(request?.sessionId), allowRefusalKey, denyRefusalKey, settingsEditing,
    ...(runStage === undefined ? {} : { stage: runStage }), ...(coversSite ? { sessionLabelKey: "toolApprovalDialog.siteAllow" } : {}) });
}
