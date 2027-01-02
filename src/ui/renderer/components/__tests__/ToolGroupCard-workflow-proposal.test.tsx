// @vitest-environment jsdom
import "../../../../../test/renderer/setup.js";
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { useState } from "react";
import { deferred } from "../../../../__tests__/support/deferred.js";
import { WorkflowProjects } from "../work-board/workflow-projects.js";
import { Composer } from "../Composer.js";
import { TooltipProvider } from "../../../../components/ui/tooltip.js";
import { t } from "../../../../i18n/runtime.js";
import type { ToolEntryItem } from "../../../../lib/chat-stream-state.js";
import { WORKFLOW_TEMPLATE_PROPOSE_TOOL, type TemplateStage, type WorkflowTemplateProposal } from "../../../../shared/workflow-template-types.js";
import { ToolGroupWithView as ToolGroupCard } from "../../../../__tests__/support/transcript-controls.js";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const proposal: WorkflowTemplateProposal = {
  id: "proposal-3637afcd-ac29-47ca-a2d0-9c085394e68a",
  graphHash: "a".repeat(64),
  draft: {
    name: "Daily source report",
    scope: { kind: "all" },
    stages: [{
      id: "collect", name: "Collect sources", goal: "Read the source notes", inputs: [],
      toolScope: "read", allowSubAgents: false, gate: { type: "human" },
    }],
    edges: [],
  },
};
const tool: ToolEntryItem = {
  name: WORKFLOW_TEMPLATE_PROPOSE_TOOL, source: "builtin", status: "done", toolUseId: "proposal-call", displayOrder: 0,
  result: JSON.stringify({ status: "pending-confirmation", proposalId: proposal.id, graphHash: "b".repeat(64) }),
};

function showToolResult(entry: ToolEntryItem, projects: { projectRoot: string; projectName: string }[] = []) {
  render(<WorkflowProjects.Provider value={projects}><TooltipProvider><ToolGroupCard group={{
    kind: "tool_group", groupId: "proposals", groupIds: ["proposals"], status: "done", tools: [entry],
  }} /></TooltipProvider></WorkflowProjects.Provider>);
}

async function reviewStage(stage: TemplateStage) {
  const reviewed = {
    ...proposal,
    draft: { ...proposal.draft, stages: [stage], setupCommands: ["prepare-report"] },
  };
  vi.stubGlobal("aveApi", { getWorkflowTemplateProposal: async () => ({ ok: true, value: reviewed }) });
  showToolResult(tool);
  fireEvent.click(screen.getByRole("button", { name: t("workflowTemplates.review") }));
  return within(await screen.findByRole("dialog", { name: reviewed.draft.name }));
}

const reportEnvelope = {
  commands: ["render <report>\u202e"],
  writePaths: ["reports/**"], readRoots: ["/archive/sources"],
  tools: [], network: [], mcpReadOnlyTools: [], mcpGenerationTools: [], pluginGenerationTools: [],
  outputs: [], budget: { rounds: 4, minutes: 3, costUsd: 0.1 },
};

it("reviews the host graph and only confirms after the user clicks save", async () => {
  const getWorkflowTemplateProposal = vi.fn(async () => ({ ok: true, value: proposal }));
  const confirmWorkflowTemplate = vi.fn(async () => ({ ok: true, value: { unattended: {
    ok: false, code: "outward-effect-tool", tool: { stageId: "collect", collection: "tools", name: "example_tool" },
  } } }));
  vi.stubGlobal("aveApi", { getWorkflowTemplateProposal, confirmWorkflowTemplate });
  showToolResult(tool);

  expect(getWorkflowTemplateProposal).not.toHaveBeenCalled();
  expect(confirmWorkflowTemplate).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: t("workflowTemplates.review") }));
  expect(await screen.findByRole("dialog", { name: proposal.draft.name })).toBeTruthy();
  expect(screen.getByRole("dialog", { name: proposal.draft.name })).not.toHaveTextContent(proposal.graphHash);
  expect(screen.getByText("Read the source notes")).toBeTruthy();
  expect(getWorkflowTemplateProposal).toHaveBeenCalledWith(proposal.id);
  expect(confirmWorkflowTemplate).not.toHaveBeenCalled();

  fireEvent.click(screen.getByRole("button", { name: t("workflowTemplates.confirmSave") }));
  expect(await screen.findByText(t("workflowTemplates.saved"))).toBeTruthy();
  expect(screen.getByText(t("workflowTemplates.unattendedMark", {
    tool: "example_tool", reason: t("reasonCodes.outward-effect-tool"),
  }))).toBeVisible();
  expect(confirmWorkflowTemplate).toHaveBeenCalledExactlyOnceWith(proposal.id, {
    expectedGraphHash: proposal.graphHash, expectedDraftRevision: proposal.id,
  });
});

function ProposalConversation({ send }: { send: (text: string) => void }) {
  const [text, setText] = useState("");
  return (
    <TooltipProvider>
      <ToolGroupCard group={{
        kind: "tool_group", groupId: "proposals", groupIds: ["proposals"], status: "done", tools: [tool],
      }} />
      <Composer
        text={text}
        onTextChange={setText}
        attachments={[]}
        onAttachmentsChange={vi.fn()}
        allocateN={() => 1}
        saveClipboardImage={vi.fn(async () => ({ ok: false }))}
        onSend={() => send(text)}
      />
    </TooltipProvider>
  );
}

it("sends the entire composer draft with Enter after saving a proposal", async () => {
  vi.stubGlobal("aveApi", {
    getWorkflowTemplateProposal: async () => ({ ok: true, value: proposal }),
    confirmWorkflowTemplate: async () => ({ ok: true, value: { unattended: { ok: true } } }),
  });
  const send = vi.fn();
  const user = userEvent.setup();
  render(<ProposalConversation send={send} />);
  await user.click(screen.getByRole("button", { name: t("workflowTemplates.review") }));
  const dialog = within(await screen.findByRole("dialog", { name: proposal.draft.name }));
  await user.click(dialog.getByRole("button", { name: t("workflowTemplates.confirmSave") }));
  expect(await screen.findByText(t("workflowTemplates.saved"))).toHaveFocus();

  const composer = screen.getByRole("textbox");
  await user.click(composer);
  await user.keyboard("full draft{Enter}");
  expect(send).toHaveBeenCalledExactlyOnceWith("full draft");
  expect(composer).toHaveFocus();
});

it("leaves focus alone if it has left the dialog before the proposal saves", async () => {
  const pending = deferred<{ ok: true; value: { unattended: { ok: true } } }>();
  vi.stubGlobal("aveApi", {
    getWorkflowTemplateProposal: async () => ({ ok: true, value: proposal }),
    confirmWorkflowTemplate: () => pending.promise,
  });
  const user = userEvent.setup();
  showToolResult(tool);
  await user.click(screen.getByRole("button", { name: t("workflowTemplates.review") }));
  const dialog = within(await screen.findByRole("dialog", { name: proposal.draft.name }));
  const confirm = dialog.getByRole("button", { name: t("workflowTemplates.confirmSave") });
  await user.click(confirm);
  confirm.blur();
  expect(document.body).toHaveFocus();
  pending.resolve({ ok: true, value: { unattended: { ok: true } } });

  expect(await screen.findByText(t("workflowTemplates.saved"))).not.toHaveFocus();
  expect(document.body).toHaveFocus();
});

it("keeps a lookalike external result out of the confirmation surface", () => {
  showToolResult({ ...tool, source: "mcp" });
  expect(screen.queryByRole("button", { name: t("workflowTemplates.review") })).toBeNull();
});

it("edits a host proposal as a new draft and confirms only the edited hash", async () => {
  const editedHash = "c".repeat(64);
  const draftWorkflowTemplate = vi.fn(async (_id, input) => ({
    ok: true,
    value: { template: { id: "edited", currentVersion: 0 }, versions: [], draft: { ...input, graphHash: editedHash, revision: "new-draft" } },
  }));
  const confirmWorkflowTemplate = vi.fn(async () => ({ ok: true, value: { unattended: { ok: true } } }));
  vi.stubGlobal("aveApi", {
    getWorkflowTemplateProposal: async () => ({ ok: true, value: proposal }),
    listAgentProfiles: async () => ({ agents: [] }),
    draftWorkflowTemplate,
    confirmWorkflowTemplate,
  });
  showToolResult(tool);
  fireEvent.click(screen.getByRole("button", { name: t("workflowTemplates.review") }));
  const dialog = within(await screen.findByRole("dialog", { name: proposal.draft.name }));
  fireEvent.click(dialog.getByRole("button", { name: t("workflowTemplates.editProposal") }));
  const goal = dialog.getByLabelText(t("workflowTemplates.goal"));
  fireEvent.change(goal, { target: { value: "Read this week's source notes" } });
  fireEvent.click(dialog.getByRole("button", { name: t("workflowTemplates.reviewVersion") }));
  expect(await dialog.findByRole("heading", { name: t("workflowTemplates.reviewVersion") })).toBeVisible();
  expect(dialog.getByText("Read this week's source notes")).toBeInTheDocument();
  expect(screen.getByRole("dialog", { name: proposal.draft.name })).not.toHaveTextContent(editedHash);
  expect(draftWorkflowTemplate).toHaveBeenCalledExactlyOnceWith(null, expect.objectContaining({
    stages: [expect.objectContaining({ goal: "Read this week's source notes" })],
  }));
  expect(confirmWorkflowTemplate).not.toHaveBeenCalled();
  fireEvent.click(dialog.getByRole("button", { name: t("workflowTemplates.confirmVersion", { version: 1 }) }));
  expect(await screen.findByText(t("workflowTemplates.saved"))).toBeVisible();
  expect(confirmWorkflowTemplate).toHaveBeenCalledExactlyOnceWith("edited", {
    expectedGraphHash: editedHash, expectedDraftRevision: "new-draft",
  });
});

it("shows stage capabilities as visible text in the confirmation dialog", async () => {
  const dialog = await reviewStage({
    ...proposal.draft.stages[0],
    toolScope: "all",
    allowSubAgents: true,
    envelope: reportEnvelope,
    requestedOutputs: [{ kind: "send-message", toolName: "deliver_report", owner: "server", ownerId: "reports" }],
  });

  for (const [key, value] of [
    ["commands", "render <report>⟨U+202E⟩"],
    ["setupCommands", "prepare-report"],
    ["writePaths", "reports/**"],
    ["readRoots", "/archive/sources"],
    ["requestedOutputs", "send-message · deliver_report (server/reports)"],
    ["subAgents", t("workflowTemplates.subAgentsAllowed")],
    ["declaredTools", t("workflowTemplates.none")],
    ["networkHosts", t("workflowTemplates.none")],
  ]) {
    const field = dialog.getByText(t(`workflowTemplates.${key}`)).parentElement;
    if (!field) throw new Error(`Missing capability field ${key}`);
    expect(within(field).getByText(value)).toBeVisible();
  }
  const { rounds, minutes, costUsd } = reportEnvelope.budget;
  expect(dialog.getByText(t("workflowTemplates.budgetRoundsAndMinutes", { rounds, minutes }))).toBeVisible();
  expect(dialog.getByText(t("workflowTemplates.budgetCostNotEnforced", { costUsd }))).toBeVisible();
});

it("shows the data-sending flag per tool and names the sending service", async () => {
  const dialog = await reviewStage({
    ...proposal.draft.stages[0],
    toolScope: "all",
    envelope: {
      ...reportEnvelope,
      tools: ["read_file"],
      mcpReadOnlyTools: ["sources.read"],
      mcpGenerationTools: [{ name: "media.render", effect: "generate", dataSent: true }],
      pluginGenerationTools: [{ name: "assets.crop", effect: "generate", dataSent: false }],
      network: [{ host: "reports.example", port: 8443 }],
    },
  });

  expect(dialog.getByText(`media.render · ${t("workflowTemplates.sendsToService", { service: "media" })}`)).toBeVisible();
  expect(dialog.getByText(`assets.crop · ${t("workflowTemplates.keepsInputsLocal")}`)).toBeVisible();
  expect(dialog.getByText(`read_file · ${t("workflowTemplates.noDataSentFlag")}`)).toBeVisible();
  expect(dialog.getByText(`sources.read · ${t("workflowTemplates.noDataSentFlag")}`)).toBeVisible();
  expect(dialog.getByText("reports.example:8443")).toBeVisible();
});

it("edits a missing proposal project explicitly and reviews the new project by name only", async () => {
  const gone = "/private/obsolete";
  const project = { projectName: "Product", projectRoot: "/private/client/product" };
  const original = { ...proposal, draft: { ...proposal.draft, scope: { kind: "project", projectRoot: gone } } };
  const draftWorkflowTemplate = vi.fn(async (_id, input) => ({
    ok: true,
    value: { template: { id: "edited", currentVersion: 0 }, versions: [], draft: { ...input, graphHash: "d".repeat(64), revision: "fresh" } },
  }));
  const confirmWorkflowTemplate = vi.fn(async () => ({ ok: true, value: { unattended: { ok: true } } }));
  vi.stubGlobal("aveApi", {
    getWorkflowTemplateProposal: async () => ({ ok: true, value: original }),
    listAgentProfiles: async () => ({ agents: [] }),
    draftWorkflowTemplate, confirmWorkflowTemplate,
  });
  showToolResult(tool, [project]);
  fireEvent.click(screen.getByRole("button", { name: t("workflowTemplates.review") }));
  const element = await screen.findByRole("dialog", { name: proposal.draft.name });
  const dialog = within(element);
  expect(element.textContent).not.toContain(gone);
  expect(dialog.getByRole("button", { name: t("workflowTemplates.confirmSave") })).toBeDisabled();
  fireEvent.click(dialog.getByRole("button", { name: t("workflowTemplates.editProposal") }));
  const scope = dialog.getByLabelText(t("workflowTemplates.scope"));
  const review = dialog.getByRole("button", { name: t("workflowTemplates.reviewVersion") });
  expect(review).toBeDisabled();
  expect(scope).not.toHaveValue("");
  expect(draftWorkflowTemplate).not.toHaveBeenCalled();
  fireEvent.change(scope, { target: { value: project.projectRoot } });
  fireEvent.click(review);
  expect(await dialog.findByText(t("workflowTemplates.projectScope", { project: project.projectName }), { selector: "p" })).toBeVisible();
  expect(dialog.getAllByText(t("workflowTemplates.confirmationDescription"))).toHaveLength(1);
  expect(element.textContent).not.toContain("/private/");
  expect(draftWorkflowTemplate).toHaveBeenCalledExactlyOnceWith(null, expect.objectContaining({
    scope: { kind: "project", projectRoot: project.projectRoot },
  }));
  expect(confirmWorkflowTemplate).not.toHaveBeenCalled();
  fireEvent.click(dialog.getByRole("button", { name: t("workflowTemplates.confirmVersion", { version: 1 }) }));
  expect(confirmWorkflowTemplate).toHaveBeenCalledExactlyOnceWith("edited", {
    expectedGraphHash: "d".repeat(64), expectedDraftRevision: "fresh",
  });
});
