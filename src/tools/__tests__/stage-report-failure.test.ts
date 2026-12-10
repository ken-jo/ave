import { expect, it, vi } from "vitest";
import { t } from "../../i18n/index.js";
import { PermissionManager } from "../../permissions/permission-manager.js";
import { STAGE_REPORT_FAILURE_TOOL } from "../../shared/workflow-template-types.js";
import { ToolExecutor } from "../executor.js";
import { ToolRegistry } from "../registry.js";
import { createStageReportFailureTool } from "../stage-report-failure.js";
import { userPermissionContext } from "./tool-context-fixture.js";

it("an interactive chat turn cannot run the hidden main-registry entry, even in allow mode", async () => {
  const registry = new ToolRegistry();
  const stub = createStageReportFailureTool();
  const execute = vi.spyOn(stub, "execute");
  registry.register(stub);
  const manager = new PermissionManager();
  manager.setMode("allow");
  const executor = new ToolExecutor(registry, undefined, manager);
  expect(registry.getModelVisibleTools().map(tool => tool.name)).not.toContain(STAGE_REPORT_FAILURE_TOOL);
  const [result] = await executor.executeAll(
    [{ id: "chat-report", name: STAGE_REPORT_FAILURE_TOOL, input: { what: "input missing" } }],
    { sessionId: "chat-session", permissionContext: userPermissionContext() },
  );
  expect(result).toMatchObject({ is_error: true, content: t("be_executor.toolNotFound", { name: STAGE_REPORT_FAILURE_TOOL }) });
  expect(execute).not.toHaveBeenCalled();
});
