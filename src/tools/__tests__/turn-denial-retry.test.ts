import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { configureHostResources } from "../../main/host-resources.js";
import { t } from "../../i18n/index.js";
import { ToolExecutor } from "../executor.js";
import { ToolRegistry } from "../registry.js";
import { WriteFileTool } from "../file-tools.js";
import { PermissionManager } from "../../permissions/permission-manager.js";
import { __resetSessionStoreForTest } from "../../permissions/user-approval-store.js";
import { answeringRequestAndWait } from "../../__tests__/support/answering-approval-gate.js";
import { runWithTurnDenials } from "../pipeline/turn-denials.js";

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
    registry.register(new WriteFileTool());
    const manager = new PermissionManager(join(root, "permissions.json"));
    // Strict asks for every in-project write.
    manager.setMode("strict");
    executor = new ToolExecutor(registry, undefined, manager, undefined, { requestAndWait } as never, undefined);
  });
  afterEach(async () => { vi.unstubAllEnvs(); __resetSessionStoreForTest(); await rm(root, { recursive: true, force: true }); });
  const write = async (path: string, content = "denied\n") => (await executor.executeAll([{ id: randomUUID(), name: "write_file", input: { path, content } }], {
    sessionId, executionCwd: project, permissionContext: { trustOrigin: "user-keyboard", additionalDirectories: [] },
  }))[0];
  const retryRefusal = t("be_executor.approvalDeniedEarlierInTurn", { name: "write_file" });

  it("is refused without a new card when the model repeats it, in any path spelling, and asked again in a new turn", async () => {
    const path = join(project, "Target.txt");
    const variants = [
      path,
      ...(process.platform === "win32"
        ? [path.replace(/^[A-Z]:/u, (drive) => drive.toLowerCase()), path.replaceAll("\\", "/"), path.toUpperCase()]
        : []),
    ];
    await runWithTurnDenials(async () => {
      const first = await write(path);
      expect(first.is_error).toBe(true);
      expect(first.content).not.toBe(retryRefusal);
      expect(requestAndWait).toHaveBeenCalledTimes(1);
      for (const variant of variants) {
        const retry = await write(variant);
        expect(retry.is_error).toBe(true);
        expect(retry.content).toBe(retryRefusal);
      }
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
});
