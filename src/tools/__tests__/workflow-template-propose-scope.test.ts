import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Ajv2020Module from "ajv/dist/2020.js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setFixtureOwner } from "../../__tests__/support/fixture-owner.js";
import { withSourceHostResources } from "../../__tests__/support/source-host-resources.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { t } from "../../i18n/index.js";
import { defaultWorkspaceProject } from "../../main/project-root-authorization.js";
import { WorkflowTemplateStore } from "../../main/workflow-template-store.js";
import { writePermissionSettings } from "../../permissions/permission-settings-store.js";
import { ensureAveHomePrivate } from "../../shared/ave-home.js";
import { setAveHomeConfigurationOwner } from "../../shared/ave-home-configuration-access.js";
import { projectRootEquals } from "../../shared/project-identity.js";
import { createWorkflowTemplateProposeTool } from "../workflow-template-propose.js";

withSourceHostResources();

let root: string;
let store: WorkflowTemplateStore;
const folder = (name: string) => {
  const path = join(root, name);
  mkdirSync(path, { recursive: true });
  return realpathSync(path);
};

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "ave-proposal-scope-"));
  setFixtureOwner(root);
  const home = join(root, ".ave");
  ensureAveHomePrivate(home);
  vi.stubEnv("AVE_HOME", home);
  setAveHomeConfigurationOwner({ hasSingleInstanceLock: () => true });
  await writePermissionSettings({ additionalDirectories: [folder("this-project"), folder("other-project")] });
  store = new WorkflowTemplateStore(join(root, "templates.json"));
});

afterEach(async () => {
  setAveHomeConfigurationOwner(undefined);
  vi.unstubAllEnvs();
  await cleanupTmpDir(root);
});

const draft = (scope: object) => ({
  name: "Weekly Report", scope, edges: [],
  stages: [{ id: "collect", name: "Collect", goal: "Collect the notes", inputs: [], toolScope: "read", allowSubAgents: false, gate: { type: "human" } }],
});

async function propose(scope: object, cwd: string) {
  const { isError, output } = await createWorkflowTemplateProposeTool(store)
    .execute(draft(scope), { cwd, extraAllowedDirectories: [], metadata: { sessionId: "s" }, headless: false });
  return { isError, result: JSON.parse(output) as { scope?: { kind: string }; proposalId: string } };
}

it("asks the model for the kind of scope only", () => {
  const schema = createWorkflowTemplateProposeTool(store).toJsonSchema() as object;
  expect(new Ajv2020Module.Ajv2020({ strict: false }).compile(schema)(draft({ kind: "project" }))).toBe(true);
  expect(JSON.stringify(schema)).not.toContain("projectRoot");
});

it.each([
  ["the conversation's project", () => folder("this-project"), undefined],
  ["the default workspace in a conversation without a project", () => defaultWorkspaceProject().projectRoot, undefined],
  ["another granted folder that was given", () => folder("this-project"), () => folder("other-project")],
])("keeps %s on the host without returning a root or project name to the model", async (_case, cwd, given) => {
  const { isError, result } = await propose({ kind: "project", projectRoot: given?.() }, cwd());
  expect(isError).toBe(false);
  const proposal = store.getProposal(result.proposalId);
  expect(result).toEqual({ status: "pending-confirmation", proposalId: proposal.id, graphHash: proposal.graphHash, scope: { kind: "project" } });
  const scope = proposal.draft.scope;
  expect(scope.kind === "project" && projectRootEquals(scope.projectRoot, (given ?? cwd)())).toBe(true);
});

it("names the scope of a draft for all projects", async () => {
  expect((await propose({ kind: "all" }, folder("this-project"))).result.scope).toEqual({ kind: "all" });
});

it("refuses a subscription runtime's own folder and says to leave the field out", async () => {
  const runtime = folder(".ave/subscription-runtimes/claude-cli-v1-claude-code-workspace");
  expect(await propose({ kind: "project", projectRoot: runtime }, folder("this-project"))).toEqual({
    isError: true,
    result: { error: "scope-not-authorised", field: "scope.projectRoot", expected: t("be_workflowTemplates.projectRootExpected") },
  });
});

it.each([[""], [null]])("says to leave out a folder given as %j", async (projectRoot) => {
  expect(await propose({ kind: "project", projectRoot }, folder("this-project"))).toEqual({
    isError: true,
    result: { error: "invalid-input", field: "scope.projectRoot", expected: t("be_workflowTemplates.projectRootExpected") },
  });
});

it.each([["a blank", () => " "], ["an ungranted", () => folder("stranger")]])("refuses %s conversation folder instead of taking the default workspace", async (_case, cwd) => {
  expect(await propose({ kind: "project" }, cwd())).toEqual({ isError: true, result: { error: "scope-not-authorised", field: "scope.projectRoot" } });
});
