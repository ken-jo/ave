import { startedOnCommandLine } from "../shared/turn-start.js";
import { z } from "zod";
import { t } from "../i18n/index.js";
import { resolveAuthorizedWorkspaceProject } from "../main/project-root-authorization.js";
import type { WorkflowTemplateStore } from "../main/workflow-template-store.js";
import { currentEffectGateContext } from "../permissions/effect-enforcement.js";
import { turnExtensionPolicyContext } from "../shared/turn-extension-policy.js";
import { WORKFLOW_TEMPLATE_PROPOSE_TOOL, type TemplateScope } from "../shared/workflow-template-types.js";
import { isStageId, isWorkspaceGlob, WorkflowTemplateError } from "../work-board/template-graph.js";
import { createDynamicTool, toolErrorResult, toolSessionId, type Tool } from "./base.js";

const MAX_DRAFT_BYTES = 256 * 1024;
const nonBlank = (max: number) => z.string().max(max).regex(/\S/);
const stageId = z.string().refine(isStageId);
const stringList = z.array(nonBlank(2048)).max(256);
const workspaceGlob = z.string().refine(isWorkspaceGlob);
const outputKind = z.enum(["upload", "send-message", "publish-post", "external-write", "other"]);
const generationTool = z.strictObject({
  name: nonBlank(256),
  effect: z.enum(["generate", "fetch"]),
  dataSent: z.boolean(),
});
const envelope = z.strictObject({
  writePaths: z.array(workspaceGlob).max(256),
  readRoots: stringList,
  tools: stringList.max(0),
  network: z.array(z.strictObject({
    host: z.string().max(253).regex(/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/i),
    port: z.number().int().min(1).max(65535).optional(),
  })).max(0),
  commands: stringList,
  mcpReadOnlyTools: stringList,
  mcpGenerationTools: z.array(generationTool).max(0),
  pluginGenerationTools: z.array(generationTool).max(0),
  outputs: z.array(z.union([z.literal("branch"), outputKind])).max(256),
  budget: z.strictObject({ rounds: z.int().positive(), minutes: z.number().positive(), costUsd: z.number().nonnegative() }),
});

const stageInputs = z.array(stageId).max(12).refine(inputs => new Set(inputs).size === inputs.length);

// The model surface requires every envelope field and stage toggle explicitly.
// Stored graphs continue to use their existing canonicalization contract.
const draftStage = z.strictObject({
  id: stageId,
  name: nonBlank(40),
  goal: nonBlank(400),
  kind: z.literal("plan").optional(),
  inputs: stageInputs,
  toolScope: z.enum(["read", "all"]),
  agentName: nonBlank(128).optional(),
  allowSubAgents: z.boolean(),
  gate: z.discriminatedUnion("type", [
    z.strictObject({ type: z.literal("human") }),
    z.strictObject({ type: z.literal("auto"), pass: z.strictObject({ kind: z.enum(["stage_ok", "model_verdict"]) }) }),
  ]),
  envelope: envelope.optional(),
  inputFiles: z.array(z.discriminatedUnion("from", [
    z.strictObject({ from: z.literal("stage"), stageId }),
    z.strictObject({ from: z.literal("project"), paths: z.array(workspaceGlob).max(64) }),
  ])).max(64).optional(),
  outputs: z.array(workspaceGlob).max(32).optional(),
  requestedOutputs: z.array(z.strictObject({
    kind: outputKind,
    toolName: nonBlank(256),
    owner: z.enum(["host", "server", "plugin"]),
    ownerId: nonBlank(256),
  })).max(256).optional(),
});

const projectScope = z.strictObject({ kind: z.literal("project"), projectRoot: nonBlank(2048).optional() });

const draftSchema = z.strictObject({
  name: nonBlank(60),
  description: z.string().max(8192).optional(),
  scope: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("all") }),
    projectScope,
  ]),
  stages: z.array(draftStage).min(1).max(12),
  edges: z.array(z.strictObject({ from: stageId, to: stageId })).max(132),
  setupCommands: z.array(nonBlank(8192)).max(256).optional(),
});

/**
 * The schema as the model sees it; draftSchema stays the only judge of a draft. Out of the copy go the pattern of each string, sizes no
 * first draft reaches and the item shape of lists that must be empty. A draft that breaks one of those is refused with the field's name.
 */
function modelSchema(): object {
  return z.toJSONSchema(draftSchema, {
    override: ({ zodSchema, jsonSchema }) => {
      if (zodSchema === stageInputs) jsonSchema.description = t("be_workflowTemplates.stageInputsDescription");
      // The app sets a stage's kind from the graph; a draft that brings one is still checked.
      if (zodSchema === draftStage) delete jsonSchema.properties?.kind;
      // The conversation's project is filled in: a model behind a subscription knows only its runtime's private folder.
      if (zodSchema === projectScope) delete jsonSchema.properties?.projectRoot;
      delete jsonSchema.pattern;
      if (jsonSchema.maxItems === 0) jsonSchema.items = { type: "string" }; // OpenAI and Gemini refuse a request with an array that has no items
      else if ((jsonSchema.maxItems ?? 0) > 12) delete jsonSchema.maxItems;
      if ((jsonSchema.maxLength ?? 0) > 400) delete jsonSchema.maxLength;
      if (jsonSchema.maximum === Number.MAX_SAFE_INTEGER) delete jsonSchema.maximum;
    },
  });
}

/** A refused draft: the field and, where the model can act on it, what the field takes. */
function refusal(error: string, field: string, refusals?: readonly string[], expected?: string): { isError: true; output: string } {
  const takes = expected ?? (/^stages\.\d+\.inputs(?:\.|$)/.test(field) ? t("be_workflowTemplates.stageInputsDescription") : undefined);
  return { isError: true, output: JSON.stringify({ error, field, expected: takes, refusals }) };
}

export function createWorkflowTemplateProposeTool(store: WorkflowTemplateStore): Tool {
  return createDynamicTool({
    name: WORKFLOW_TEMPLATE_PROPOSE_TOOL,
    onDemand: {
      when: t("be_onDemand.workflow_template_propose"),
      searchWords: "workflow template reusable process procedure steps pipeline repeat 워크플로 워크플로우 템플릿 절차 과정 순서 단계 재사용 반복 draft automation automate stages reviews 자동화 흐름 초안 업무 검토",
    },
    resultReadAsJson: true,
    description: t("be_workflowTemplates.proposeToolDescription"),
    source: "builtin",
    category: "read",
    requiresAttendedStage: true,
    // The same turns whose call is refused below; a sub-agent has a turn of its own.
    offeredInSession: () => {
      const turn = turnExtensionPolicyContext.getStore();
      return turn?.headless !== true && !startedOnCommandLine(turn?.start);
    },
    isReadOnly: () => true,
    jsonSchema: modelSchema(),
    execute: async (raw, ctx) => {
      const sessionId = toolSessionId(ctx);
      if (!sessionId || ctx.headless !== false || startedOnCommandLine(currentEffectGateContext()?.permissionContext?.start)) {
        return toolErrorResult("human-confirmation-unavailable");
      }
      const parsed = draftSchema.safeParse(raw);
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        const path = issue.code === "unrecognized_keys" ? [...issue.path, issue.keys[0]] : issue.path;
        const field = path.join(".") || "draft";
        return refusal("invalid-input", field, undefined, field === "scope.projectRoot" ? t("be_workflowTemplates.projectRootExpected") : undefined);
      }
      if (Buffer.byteLength(JSON.stringify(parsed.data)) > MAX_DRAFT_BYTES) {
        return { isError: true, output: JSON.stringify({ error: "too-many-entries", field: "draft" }) };
      }
      try {
        const { scope: asked, ...rest } = parsed.data;
        let scope: TemplateScope;
        if (asked.kind === "project") {
          const root = asked.projectRoot ?? ctx.cwd;
          // An empty root would resolve to the default workspace.
          const project = root.trim() ? resolveAuthorizedWorkspaceProject(root).project : null;
          if (!project) {
            return refusal("scope-not-authorised", "scope.projectRoot", undefined,
              asked.projectRoot === undefined ? undefined : t("be_workflowTemplates.projectRootExpected"));
          }
          scope = { kind: "project", projectRoot: project.projectRoot };
        } else {
          scope = asked;
        }
        const { id, graphHash } = store.propose(sessionId, { ...rest, scope });
        // The local review needs the resolved root. The model only needs the scope kind it requested.
        return { isError: false, output: JSON.stringify({ status: "pending-confirmation", proposalId: id, graphHash, scope: { kind: scope.kind } }) };
      } catch (error) {
        if (!(error instanceof WorkflowTemplateError)) throw error;
        return refusal(error.code, error.field ?? "draft", error.refusals);
      }
    },
  });
}
