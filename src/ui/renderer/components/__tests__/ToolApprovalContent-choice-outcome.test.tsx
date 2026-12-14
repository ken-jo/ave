// @vitest-environment jsdom
import "../../../../../test/renderer/setup.js";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { t } from "../../../../i18n/runtime.js";
import { HOME_FOLDER_REFUSED } from "../../../../shared/permissions-events.js";
import { TEST_IDS } from "../../../../shared/test-ids.js";
import { ApprovalSurfaceProvider, type ApprovalSurfaceContextValue } from "../../hooks/use-approval.js";
import type { ApprovalRequest } from "../../types.js";
import { ToolApprovalContent } from "../ToolApprovalContent.js";
import { ApprovalHelp } from "../permissions/ApprovalHelp.js";
import { choiceOutcomeText, describeChoiceOutcome, type ChoiceOutcome } from "../permissions/approval-choice-outcome.js";
import {
  conversationAskDecisionModel, exactDecisionModel, networkDecisionModel, pathGrantDecisionModel, shellDecisionModel,
  type ApprovalCardChoice,
} from "../permissions/approval-decision.js";
import { selectDecision } from "./support/decision-bar.js";

const PROJECT = "/workspace/project";
const FOLDER = "/elsewhere/data";
const TARGET = `${FOLDER}/note.txt`;
const DESTINATION = { host: "downloads.example.com", port: 443, network: "public" } as const;
const SHELL = {
  dialect: "bash", exactRule: "Bash(printf ready)", denyRule: "Bash(printf ready)", denyAllowed: true,
  projectCwd: PROJECT, projectRoot: PROJECT, sessionAllowed: true, persistentAllowed: true,
} as const;
const STAGE = { stageId: "prepare", stageName: "Prepare", runAllowOffered: true } as const;
const REQUEST: ApprovalRequest = {
  id: "choice-outcome", category: "tool", kind: "tool", toolName: "edit_file", toolCategory: "write",
  args: { path: TARGET }, source: "builtin", reason: "Review edit", createdAt: 1, requireExplicit: false,
  reviewerVerdict: { level: "medium", reason: "Review edit" }, sessionId: "conversation", persistentAllowAllowed: true,
  exactRecordAllowed: true, persistentApprovalCwd: PROJECT, trustOrigin: "user-keyboard", runStage: STAGE,
};
const EXACT_MODEL = exactDecisionModel({
  sessionOnly: false, hasSession: true, allowRefusalKey: null, denyRefusalKey: null, settingsEditing: false, stage: STAGE,
});
const EGRESS: NonNullable<ApprovalRequest["egressHost"]> = {
  ...DESTINATION, rule: "Network(downloads.example.com:443)", scopes: ["once", "session", "project", "always"], projectCwd: PROJECT,
};
const NETWORK_REQUEST: ApprovalRequest = {
  ...REQUEST, kind: "egress-host", toolName: "bash", toolCategory: "network", args: DESTINATION, runStage: undefined, egressHost: EGRESS,
  allowedChoices: ["allow-once", "deny-once"],
};
const FOLDER_REQUEST: ApprovalRequest = {
  ...REQUEST, kind: "out-of-allowed-dir", runStage: undefined,
  outOfAllowedDir: { candidatePath: TARGET, suggestedParent: FOLDER, currentAllowed: [PROJECT], adjacencyWarnings: [] },
};
const EVIDENCE = {
  pluginId: "fixture-writer", artifactSha256: "a".repeat(64), signerKeyId: "fixture-signer",
  staticReason: "write-path-not-declared",
} as const;

const CARDS = [
  { name: "folder", request: FOLDER_REQUEST, model: pathGrantDecisionModel(FOLDER, "unavailable", false, null, FOLDER),
    exactTarget: TARGET },
  { name: "exact", request: { ...REQUEST, source: "plugin", sourcePluginId: EVIDENCE.pluginId, readjudication: EVIDENCE,
    reviewerVerdict: { level: "high", reason: "write path not declared" } }, model: EXACT_MODEL },
  { name: "MCP", request: { ...REQUEST, source: "mcp", toolName: "update",
    approvalMemory: { kind: "key", key: "catalog", scope: { kind: "mcp-tool", serverId: "catalog", toolName: "update" } } }, model: EXACT_MODEL },
  { name: "origin", request: { ...REQUEST, toolName: "web_fetch", toolCategory: "network",
    approvalMemory: { kind: "key", key: "site", scope: { kind: "origin", origin: "https://example.com" } } }, model: EXACT_MODEL },
  { name: "shell", request: { ...REQUEST, toolName: "bash", toolCategory: "shell", args: { command: "printf ready" }, shellRule: SHELL },
    model: shellDecisionModel(SHELL, STAGE) },
  { name: "egress", request: NETWORK_REQUEST, model: networkDecisionModel(EGRESS, REQUEST.sessionId) },
  { name: "direct ask egress", request: { ...NETWORK_REQUEST, explicitAskRule: true, egressHost: { ...EGRESS, scopes: ["once"], rule: null },
    allowedChoices: ["allow-once", "allow-session", "deny-once"] }, model: conversationAskDecisionModel(true) },
] as const satisfies readonly { name: string; request: ApprovalRequest; model: typeof EXACT_MODEL; exactTarget?: string }[];

const CHOICES = ["deny-once", "allow-once", "deny-always", "allow-session", "allow-run", "allow-project", "allow-everywhere"] as const;
const LIFETIMES = {
  "allow-once": "invocation", "deny-once": "invocation", "deny-always": "everywhere", "allow-session": "conversation",
  "allow-run": "run", "allow-project": "project", "allow-everywhere": "everywhere",
} as const;
const DRAFTS = {
  shell: [undefined, "Bash( printf  ready )", "Bash(printf ready *)", "Bash(printf *)"],
  egress: [undefined, "Network(downloads.example.com:8443)", "Network(downloads.example.com)", "Network(*.example.com:443)"],
} as const;

function isRemembering(choice: ApprovalCardChoice): choice is Exclude<ApprovalCardChoice, "allow-once" | "deny-once"> {
  return choice !== "allow-once" && choice !== "deny-once";
}

const CASES = CARDS.flatMap(card => [false, true].flatMap(refused => CHOICES.flatMap(choice =>
  ["none", "narrow", "wide", "wildcard"].flatMap((edit, index) => [false, true].map(optIn => ({
    name: card.name, card, refused, choice, edit, optIn,
    // Use the same draft inputs on cards without an editor to check they are ignored.
    draft: (card.name === "shell" ? DRAFTS.shell : DRAFTS.egress)[index],
    offered: !isRemembering(choice) || card.model.options[choice].offered,
    editable: isRemembering(choice) && card.model.options[choice].editing === "inline",
  }))))));

function expectedOutcome(row: (typeof CASES)[number]): Partial<ChoiceOutcome> | null {
  const { name, choice, refused, editable, draft, optIn, card } = row;
  if (!row.offered) return null;
  const deny = choice === "deny-once" || choice === "deny-always";
  const evidence = name === "exact" && optIn && !deny && isRemembering(choice) && choice !== "allow-run";
  const durable = choice === "allow-project" || choice === "allow-everywhere" || choice === "deny-always";
  const egress = name === "egress" || name === "direct ask egress";
  const once = egress && (deny || name === "direct ask egress") ? "one-connection" : "invocation";
  const invalidDestination = name === "egress" && editable && row.edit === "narrow";
  const fallback = refused && durable && !invalidDestination;
  const lifetime = invalidDestination ? "pending" : fallback ? evidence ? "pending" : once
    : !isRemembering(choice) ? once
    : choice === "allow-everywhere" && name === "folder" ? "project" : LIFETIMES[choice];
  const persisted = durable && !refused && !invalidDestination;
  const reason = invalidDestination ? "hostValidation" : persisted ? undefined : fallback ? "homeFolderRefused" : isRemembering(choice) ? "in-memory" : "one-time";
  const exact = { kind: "exact", tool: card.request.toolName, ...(name === "folder" ? { target: TARGET } : {}) };
  const subject = egress
    ? name === "egress" && isRemembering(choice) && !fallback && !invalidDestination && (choice === "deny-always" || draft !== undefined)
      ? { kind: "rule", target: "network", pattern: draft ?? EGRESS.rule,
        destination: row.edit === "wildcard" ? { host: "example.com", port: 443, subdomains: true }
          : { host: DESTINATION.host, ...(row.edit === "wide" ? {} : { port: 443 }), subdomains: false } }
      : { kind: "destination", ...DESTINATION, ...(name === "direct ask egress" && choice === "allow-session" ? { directAsk: true } : {}) }
    : name === "shell" ? isRemembering(choice) && !fallback ? { kind: "rule", target: "command", pattern: draft ?? SHELL.exactRule }
        : { kind: "command" }
    : name === "folder" && !deny && isRemembering(choice) && !fallback ? { kind: "folder", path: FOLDER }
    : !fallback && isRemembering(choice) && (name === "origin" || (name === "MCP" && !deny)) ? { kind: "memory" }
    : exact;
  const rule = editable && draft !== undefined ? { pattern: draft, edited: true,
    ...(row.edit === "wildcard" || (name === "shell" && row.edit === "wide")
      ? deny ? {} : { warningKey: egress ? "toolApprovalDialog.wildcardHostAllowSandboxedOnly" : "toolApprovalDialog.wildcardAllowBroaderScope" }
      : {}) } : undefined;
  return { action: deny ? "deny" : "allow", lifetime, persisted, ...(reason ? { reason } : {}),
    subject: subject as ChoiceOutcome["subject"], ...(evidence ? { readjudicate: true } : {}), ...(rule ? { rule } : {}) };
}

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it.each(CASES)("$name · $choice · home refused=$refused · draft=$edit · evidence=$optIn", row => {
  const request: ApprovalRequest = { ...row.card.request, ...(row.refused ? { homeFolderRefused: true } : {}) };
  const expected = expectedOutcome(row);
  const outcome = describeChoiceOutcome({ ...row.card, request }, row.choice, {
    editedRule: row.draft, readjudicate: row.optIn,
  });
  if (expected === null) expect(outcome).toBeNull();
  else {
    expect(outcome).toMatchObject(expected);
    expect(outcome?.reason).toBe(expected.reason);
    expect(outcome?.readjudicate).toBe(expected.readjudicate);
  }
});

const VISIBLE_CASES = CASES.filter(row => row.offered && (row.edit === "none" || row.editable) && (!row.optIn || row.name === "exact"));

it.each(VISIBLE_CASES)("renders $name · $choice · home refused=$refused · draft=$edit · evidence=$optIn", async row => {
  const request: ApprovalRequest = { ...row.card.request, ...(row.refused ? { homeFolderRefused: true } : {}) };
  const outcomeFor = (choice: ApprovalCardChoice) => describeChoiceOutcome({ ...row.card, request }, choice, {
    editedRule: choice === row.choice ? row.draft : undefined, readjudicate: row.optIn,
  });
  const outcome = outcomeFor(row.choice);
  if (outcome === null) throw new Error("Expected an offered choice");
  const record = vi.fn().mockResolvedValue(outcome.reason === "homeFolderRefused"
    ? { ok: false, error: HOME_FOLDER_REFUSED } : outcome.reason === "hostValidation"
      ? { ok: false, error: "rule-does-not-match" } : { ok: true });
  const notice = vi.fn();
  const onDecide = vi.fn();
  vi.stubGlobal("ave", { userApproval: { record } });
  render(<ApprovalSurfaceProvider value={{ notice } as unknown as ApprovalSurfaceContextValue}>
    <ToolApprovalContent open request={request} conversationLabel="test conversation" onDecide={onDecide} />
  </ApprovalSurfaceProvider>);
  if (row.optIn) fireEvent.click(screen.getByTestId("approval-readjudication-opt-in"));
  if (isRemembering(row.choice)) selectDecision(row.choice);
  if (row.draft !== undefined) {
    fireEvent.click(screen.getByTestId("approval-edit-rule"));
    fireEvent.change(screen.getByTestId("approval-rule-input"), { target: { value: row.draft } });
  }
  const toggle = screen.queryByTestId("approval-help-toggle");
  if (toggle) fireEvent.click(toggle);
  else render(<ApprovalHelp model={row.card.model} personOnly={false} askRule={row.name === "direct ask egress"}
    open onOpenChange={vi.fn()} outcomeFor={outcomeFor} />);
  const help = screen.getByTestId("approval-help");
  const helpRow = isRemembering(row.choice) ? within(help).getAllByTestId("approval-help-scope")
    .find(item => item.dataset.choice === row.choice) : help;
  expect(helpRow).toHaveTextContent(choiceOutcomeText(t, outcome));

  if (isRemembering(row.choice) && outcome.action === "deny" && outcome.reason === "homeFolderRefused") {
    expect(screen.getByTestId("approval-refused-deny-scope")).toHaveTextContent(choiceOutcomeText(t, outcome, "hint"));
  }
  if (isRemembering(row.choice) && outcome.action === "allow") {
    if (["exact", "MCP", "origin"].includes(row.name) || (["folder", "shell"].includes(row.name) && outcome.reason === "homeFolderRefused")) {
      expect(screen.getByTestId("allow-always-exact-scope")).toHaveTextContent(choiceOutcomeText(t, outcome, "hint"));
    }
    if (row.name === "direct ask egress" || (row.name === "egress" && outcome.reason === "homeFolderRefused")) {
      expect(screen.getByTestId("egress-approval-scope-hint")).toHaveTextContent(choiceOutcomeText(t, outcome, "hint"));
    }
  }
  if (row.name === "folder") {
    const projectGrant = outcomeFor("allow-everywhere");
    if (projectGrant === null) throw new Error("Expected the folder choice");
    expect(screen.getByTestId("approval-folder-project-hint")).toHaveTextContent(choiceOutcomeText(t, projectGrant));
    if (outcome.subject.kind === "folder") {
      expect(screen.getByTestId("approval-path-grant-parent")).toHaveTextContent(outcome.subject.path);
      fireEvent.focus(screen.getByTestId(TEST_IDS.allowSessionButton));
      expect(screen.getByTestId("approval-decision-target")).toHaveTextContent(outcome.subject.path);
    }
  }
  if (row.optIn && isRemembering(row.choice) && outcome.action === "allow") {
    const note = outcome.lifetime === "run" ? t("approvalHelp.scopeEvidenceRun") : choiceOutcomeText(t, outcome, "hint");
    expect(screen.getByTestId("approval-readjudication")).toHaveTextContent(note);
  }
  if (outcome.reason === "homeFolderRefused" && outcome.action === "allow" && ["exact", "MCP", "origin", "shell"].includes(row.name)) {
    expect(screen.getByTestId(TEST_IDS.approvalReviewDetails)).toHaveTextContent(choiceOutcomeText(t, outcome, "hint"));
  }
  if (row.draft !== undefined) {
    expect(screen.getByTestId("approval-rule-input")).toHaveValue(row.draft);
    if (outcome.rule?.warningKey === undefined || outcome.reason !== "homeFolderRefused") {
      expect(screen.getByTestId("approval-rule-scope")).toHaveTextContent(choiceOutcomeText(t, outcome, "hint"));
    }
    if (outcome.rule?.warningKey !== undefined) {
      expect(screen.getByTestId("approval-rule-wildcard-warning")).toHaveTextContent(outcome.reason === "homeFolderRefused"
        ? choiceOutcomeText(t, outcome, "hint") : t(outcome.rule.warningKey));
    } else expect(screen.queryByTestId("approval-rule-wildcard-warning")).toBeNull();
  } else if (outcome.rule !== undefined && outcome.reason !== "homeFolderRefused") {
    expect(screen.getByTestId("approval-rule-pattern")).toHaveTextContent(outcome.rule.pattern);
  }

  const button = outcome.action === "deny" ? TEST_IDS.denyButton : row.choice === "allow-once" ? TEST_IDS.approveButton : TEST_IDS.allowSessionButton;
  fireEvent.click(screen.getByTestId(button));
  if (outcome.lifetime === "pending") {
    const error = outcome.reason === "hostValidation" ? "egress-approval-save-error" : "exact-decision-save-error";
    await waitFor(() => expect(screen.getByTestId(error)).toBeInTheDocument());
    expect(onDecide).not.toHaveBeenCalled();
    if (outcome.readjudicate) expect(screen.getByTestId("approval-readjudication")).toHaveTextContent(choiceOutcomeText(t, outcome));
  } else {
    await waitFor(() => expect(onDecide).toHaveBeenCalledTimes(1));
    if (outcome.reason === "homeFolderRefused") expect(notice).toHaveBeenCalledExactlyOnceWith(choiceOutcomeText(t, outcome, "notice"));
    else expect(notice).not.toHaveBeenCalled();
  }
});
