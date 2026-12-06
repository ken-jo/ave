import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { en } from "../../i18n/messages/en.js";
import { ko } from "../../i18n/messages/ko.js";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { configureHostResources } from "../../main/host-resources.js";
import { t } from "../../i18n/index.js";
import { ToolExecutor } from "../executor.js";
import { ToolRegistry } from "../registry.js";
import { ApplyPatchTool, MoveFileTool, WriteFileTool } from "../file-tools.js";
import { createDynamicTool } from "../base.js";
import { PermissionManager } from "../../permissions/permission-manager.js";
import { __resetSessionStoreForTest } from "../../permissions/user-approval-store.js";
import { answeringRequestAndWait } from "../../__tests__/support/answering-approval-gate.js";
import { clearTurnDenials, runWithTurnDenials } from "../pipeline/turn-denials.js";

beforeAll(() => configureHostResources({ resourcePath: join(process.cwd(), "resources"), isPackaged: false }));

describe("a write the user denied in this turn", () => {
  let root: string, project: string, sessionId: string, executor: ToolExecutor;
  const requestAndWait = answeringRequestAndWait<{ id: string }>(() => ({ choice: "deny-once" as const }));
  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), "ave-turn-denial-")));
    project = join(root, "project");
    await mkdir(project);
    vi.stubEnv("AVE_HOME", join(root, "state"));
    sessionId = randomUUID();
    __resetSessionStoreForTest();
    requestAndWait.mockClear();
    const registry = new ToolRegistry();
    for (const tool of [new WriteFileTool(), new MoveFileTool(), new ApplyPatchTool()]) registry.register(tool);
    // Two optional path fields: the same path under another field is another call.
    registry.register(createDynamicTool({ name: "link_paths", description: "Link two paths", source: "builtin", category: "write",
      pathFields: ["from", "to"], jsonSchema: { type: "object", properties: { from: { type: "string" }, to: { type: "string" } } },
      execute: async () => ({ output: "linked", isError: false }) }));
    const manager = new PermissionManager(join(root, "permissions.json"));
    // Strict asks for every in-project write.
    manager.setMode("strict");
    executor = new ToolExecutor(registry, undefined, manager, undefined, { requestAndWait } as never, undefined);
  });
  afterEach(async () => { vi.unstubAllEnvs(); __resetSessionStoreForTest(); await rm(root, { recursive: true, force: true }); });
  const call = async (name: string, input: Record<string, unknown>) => (await executor.executeAll([{ id: randomUUID(), name, input }], {
    sessionId, executionCwd: project, permissionContext: { trustOrigin: "user-keyboard", additionalDirectories: [] },
  }))[0];
  const write = (path: string, content = "denied\n") => call("write_file", { path, content });
  const retryRefusal = t("be_executor.approvalDeniedEarlierInTurn", { name: "write_file" });

  it("tells the model to stop and report after a denial, in every catalog", () => {
    // Neither result may invite another route to the same result.
    for (const [catalog, stop, report] of [
      [en, /do not retry it or reach the same result another way/i, /tell the user it was denied/i],
      [ko, /다시 시도하거나 다른 방법으로 같은 결과를 만들지 말고/, /거부되었다고 사용자에게 알린 뒤/],
    ] as const) {
      for (const key of ["be_executor.approvalDeniedByUser", "be_executor.approvalDeniedEarlierInTurn"] as const) {
        expect(catalog[key]).toMatch(stop);
        expect(catalog[key]).toMatch(report);
      }
    }
  });

  it("is refused without a new card when the model repeats it, and asked again in a new turn", async () => {
    const path = join(project, "Target.txt");
    await runWithTurnDenials(async () => {
      const first = await write(path);
      expect(first.is_error).toBe(true);
      expect(first.content).not.toBe(retryRefusal);
      expect(requestAndWait).toHaveBeenCalledTimes(1);
      const retry = await write(path);
      expect(retry.is_error).toBe(true);
      expect(retry.content).toBe(retryRefusal);
      expect(first.content).toBe(t("be_executor.approvalDeniedByUser", { name: "write_file" }));
      expect(requestAndWait).toHaveBeenCalledTimes(1);
      // Other arguments are another call, which gets its own card.
      await write(path, "other content\n");
      expect(requestAndWait).toHaveBeenCalledTimes(2);
    });
    expect(existsSync(path)).toBe(false);

    // A new turn starts without the earlier denial.
    await runWithTurnDenials(async () => {
      const again = await write(path);
      expect(again.content).not.toBe(retryRefusal);
    });
    expect(requestAndWait).toHaveBeenCalledTimes(3);
  });

  it.runIf(process.platform === "win32")("is refused in any Windows spelling of the denied path", async () => {
    const path = join(project, "Target.txt");
    await runWithTurnDenials(async () => {
      await write(path);
      for (const variant of [path.replace(/^[A-Z]:/u, (drive) => drive.toLowerCase()), path.replaceAll("\\", "/"), path.toUpperCase()]) {
        const retry = await write(variant);
        expect(retry.is_error).toBe(true);
        expect(retry.content).toBe(retryRefusal);
      }
    });
    expect(requestAndWait).toHaveBeenCalledTimes(1);
    expect(existsSync(path)).toBe(false);
  });

  it("still asks for a call with the same targets in another order or with other text", async () => {
    const first = join(project, "first.txt");
    const second = join(project, "second.txt");
    await writeFile(first, "one\n");
    await writeFile(second, "two\n");
    await runWithTurnDenials(async () => {
      await call("move_file", { sourcePath: first, destinationPath: second });
      await call("move_file", { sourcePath: second, destinationPath: first });
      expect(requestAndWait).toHaveBeenCalledTimes(2);
      const patch = (text: string) => ({ patch: `*** Begin Patch\n*** Update File: ${first}\n@@\n-one\n+${text}\n*** End Patch` });
      await call("apply_patch", patch("uno"));
      expect((await call("apply_patch", patch("uno"))).content).toBe(t("be_executor.approvalDeniedEarlierInTurn", { name: "apply_patch" }));
      await call("apply_patch", patch("eins"));
      expect(requestAndWait).toHaveBeenCalledTimes(4);
    });
  });

  it("asks again for the same path under another field", async () => {
    const path = join(project, "linked.txt");
    await runWithTurnDenials(async () => {
      await call("link_paths", { from: path });
      expect((await call("link_paths", { from: path })).content).toBe(t("be_executor.approvalDeniedEarlierInTurn", { name: "link_paths" }));
      expect((await call("link_paths", { to: path })).content).not.toBe(t("be_executor.approvalDeniedEarlierInTurn", { name: "link_paths" }));
    });
    expect(requestAndWait).toHaveBeenCalledTimes(2);
  });

  it("asks again once a message enters the running turn", async () => {
    const path = join(project, "target.txt");
    await runWithTurnDenials(async () => {
      await write(path);
      expect((await write(path)).content).toBe(retryRefusal);
      clearTurnDenials();
      expect((await write(path)).content).not.toBe(retryRefusal);
    });
    expect(requestAndWait).toHaveBeenCalledTimes(2);
  });
});
