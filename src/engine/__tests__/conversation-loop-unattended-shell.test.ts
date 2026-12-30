import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { withSourceHostResources } from "../../__tests__/support/source-host-resources.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { PermissionManager } from "../../permissions/permission-manager.js";
import {
  __resetActiveSandboxCapabilityForTest,
  __resetContainerShellSubstrateForTest,
  __resetSandboxRequestedAtBootForTest,
  setActiveSandboxCapability,
  setContainerShellSubstrate,
  setShellSandboxRequestedAtBoot,
} from "../../permissions/sandbox-capability.js";
import { issueUnattendedTurnAuthority } from "../../shared/authorization-required.js";
import { turnExtensionPolicyContext } from "../../shared/turn-extension-policy.js";
import { BashTool } from "../../tools/shell-tools.js";
import { ToolRegistry } from "../../tools/registry.js";
import { ConversationLoop } from "../conversation-loop.js";
import { makeBasicConversationLoopDeps, said, ScriptedTurnProvider, toolCallRound } from "./support/conversation-loop-fixtures.js";

withSourceHostResources();
let root: string | undefined;
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  __resetActiveSandboxCapabilityForTest();
  __resetContainerShellSubstrateForTest();
  __resetSandboxRequestedAtBootForTest();
  if (root) await cleanupTmpDir(root);
});

it.skipIf(process.platform === "win32")("keeps the unattended shell decision when a helper repeats the command", async () => {
  const project = realpathSync(mkdtempSync(join(tmpdir(), "ave-shell-attendance-")));
  root = project;
  vi.stubEnv("AVE_HOME", join(root, "state"));
  setShellSandboxRequestedAtBoot(true);
  setActiveSandboxCapability({ kind: "os-sandbox", confidence: "verified", platform: process.platform,
    reason: "Fixture confinement", confines: { filesystem: true, process: true, network: true } });
  if (process.platform === "darwin" || process.platform === "linux") setContainerShellSubstrate(process.platform, { state: "available" });

  const permissionManager = new PermissionManager(join(root, "permissions.json"));
  permissionManager.setMode("allow");
  const check = vi.spyOn(permissionManager, "checkDetailed");
  const toolRegistry = new ToolRegistry();
  const tool = new BashTool();
  const execute = vi.spyOn(tool, "execute").mockResolvedValue({ output: "ok", isError: false });
  toolRegistry.register(tool);
  const run = async (kind: "main" | "subagent") => {
    check.mockClear();
    const loop = new ConversationLoop(makeBasicConversationLoopDeps({
      toolRegistry, permissionManager, approvalSurface: "unavailable", disableSessionPersistence: true,
      approvalGate: { requestAndWait: vi.fn(), hasToolApprovalRecipient: () => false },
    }));
    loop.sessionKind = kind;
    vi.spyOn(loop, "getSessionExecutionCwd").mockReturnValue(project);
    loop.provider = new ScriptedTurnProvider([
      toolCallRound("bash", { command: "compute - <<'END'\nprint(7)\nEND" }), said("done"),
    ]);
    await loop.runTurn("compute", {}, undefined, kind === "main"
      ? { inputOrigin: "user-keyboard", unattendedAuthority: issueUnattendedTurnAuthority() }
      : { inputOrigin: "llm-tool-arg", spawnDepth: 1 });
    return check.mock.results.at(-1)?.value?.reasonCode;
  };
  const child = (ownerUnattended: boolean) => turnExtensionPolicyContext.run(
    { allowExternalHooks: true, ownerUnattended, approvalSurface: "unavailable" },
    () => run("subagent"),
  );
  const parentResult = await run("main");
  const childResult = await child(true);
  const normal = await child(false);
  expect(parentResult).toBe("no-approver");
  expect(childResult).toBe("no-approver");
  expect(normal).toBe("allow-mode");
  expect(execute).toHaveBeenCalledOnce();
});
