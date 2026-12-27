import { testSurface } from "../../__tests__/support/approval-surface.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { withSourceHostResources } from "../../__tests__/support/source-host-resources.js";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ApprovalGate, IPC_APPROVAL_REQUEST, isHostApprovalRejectedDecision, type ApprovalRequest, type ApprovalRequestInput } from "../../permissions/approval-gate.js";
import { buildHostShellExecutionPermitBinding, createShellApprovalDirectory, mintHostShellExecutionPermit } from "../../permissions/host-shell-execution-permit.js";
import { buildHostShellExecutionPlan, getHostShellExecutionPlanAuditProjection, getHostShellExecutionPlanCacheIdentity, parseHostShellExecutionInput } from "../../permissions/host-shell-execution-plan.js";
import { __resetActiveSandboxCapabilityForTest, __resetSandboxRequestedAtBootForTest, getHostShellExecutionPlan, setActiveSandboxCapability, setShellSandboxRequestedAtBoot } from "../../permissions/sandbox-capability.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { judgedAnswer, toolUseAnswer } from "../../__tests__/support/standing-answer.js";
import { toolUseAction } from "../../permissions/pending-answer-policy.js";
import { BashTool, BashToolInputSchema, PowerShellTool, PowerShellToolInputSchema } from "../shell-tools.js";
import { approvalFailureOutcome } from "../pipeline/approval-outcome.js";
import { maskArgsForDisplay } from "../../shared/approval-args-display.js";

withSourceHostResources();

const HOST_INPUT = { command: "printf approved > host-marker.txt", executionMode: "host" as const, justification: "Verify the explicitly requested host route", timeoutSeconds: 5 };
const temporaryDirectories: string[] = [];
const approvalDirectories: ReturnType<typeof createShellApprovalDirectory>[] = [];
function prepare(toolName: "bash" | "powershell" = "bash", args = HOST_INPUT) {
  const cwd = mkdtempSync(join(tmpdir(), "host-shell-approval-"));
  temporaryDirectories.push(cwd);
  setShellSandboxRequestedAtBoot(true);
  setActiveSandboxCapability({ kind: "os-sandbox", confidence: "verified", platform: process.platform, reason: "fixture capability", confines: { filesystem: true, process: true, network: true } });
  const plan = getHostShellExecutionPlan("host");
  const binding = buildHostShellExecutionPermitBinding({ plan, toolName, toolUseId: "host-once", rawInput: args, executionCwd: cwd, extraAllowedDirectories: [] })!;
  const webContents = { send: vi.fn(), isDestroyed: () => false };
  const gate = new ApprovalGate(testSurface(webContents));
  const directory = createShellApprovalDirectory(binding);
  approvalDirectories.push(directory);
  const request: ApprovalRequestInput = { id: "host-once", category: "tool", toolCategory: "shell", toolName, args, source: "builtin", createdAt: Date.now(), reason: "Explicit host execution", allowedChoices: ["allow-once", "deny-once"], forceExplicit: true, hostShellExecutionPermitBinding: binding, processCwd: { directory } };
  return { cwd, plan, binding, webContents, gate, request };
}
afterEach(async () => {
  __resetActiveSandboxCapabilityForTest();
  __resetSandboxRequestedAtBootForTest();
  for (const directory of approvalDirectories.splice(0)) directory.dispose();
  for (const dir of temporaryDirectories.splice(0)) await cleanupTmpDir(dir);
});


describe("explicit host shell authorization", () => {
  it.each(["bash", "powershell"] as const)("shows a literal Git SSH repository on the %s card only", async (toolName) => {
    for (const command of [
      "git clone git@example.invalid:me/repo.git",
      "git remote add origin 'user@example.invalid:team/repo'",
      "git fetch --prune git@example.invalid:project.git",
    ]) {
      const args = { ...HOST_INPUT, command };
      const { gate, request, webContents } = prepare(toolName, args);
      const pending = gate.requestAndWait(request);
      const displayed = webContents.send.mock.calls.find(([channel]) => channel === IPC_APPROVAL_REQUEST)?.[1] as ApprovalRequest | undefined;
      if (!displayed) throw new Error("Expected an exact shell approval card");
      expect(displayed.args).toEqual(args);
      expect(maskArgsForDisplay(args, new Set())).toMatchObject({ command: expect.stringContaining("***@example.invalid") });
      gate.resolveFromDesktopRenderer(request.id, { requestId: request.id, choice: "deny-once", nonce: displayed.nonce, hmac: displayed.hmac }, testSurface(webContents));
      expect((await pending).choice).toBe("deny-once");
    }
  });

  it.each([
    "git clone git@example.invalid:me/repo.git live-abcdefgh",
    "git clone live-abcdefgh@example.invalid:me/repo.git",
    "git clone 01012345678@example.invalid:me/repo.git",
    "git clone git@example.invalid: /repo",
    "git clone origin git@example.invalid:me/repo.git",
    "echo git@example.invalid:me/repo.git",
    "git clone git@example.invalid:me/repo.git && echo me@example.invalid",
  ])("keeps exact consent closed when the card would hide part of %s", async (command) => {
    const { gate, request, webContents } = prepare("bash", { ...HOST_INPUT, command });
    const decision = await gate.requestAndWait(request);
    expect(isHostApprovalRejectedDecision(decision)).toBe(true);
    expect(webContents.send.mock.calls.some(([channel]) => channel === IPC_APPROVAL_REQUEST)).toBe(false);
  });

  it.each(["host", "default"] as const)("does not ask for %s host consent when the exact action would be masked", async (executionMode) => {
    for (const field of ["command", "justification", "cwd"] as const) {
      const { cwd, gate, request, webContents } = prepare();
      const plan = buildHostShellExecutionPlan({ platform: process.platform, executionMode, requestedSandbox: true,
        activeCapability: { reason: "Fixture sandbox unavailable", kind: "none", confidence: "verified", platform: process.platform } });
      const input = { ...HOST_INPUT, executionMode,
        [field]: field === "command" ? "printf unchanged > live-abcdefgh" : field === "cwd" ? join(cwd, "live-abcdefgh") : "Use live-abcdefgh" };
      const binding = buildHostShellExecutionPermitBinding({ plan, toolName: "bash", toolUseId: request.id, rawInput: input, executionCwd: cwd, extraAllowedDirectories: [] })!;
      const directory = createShellApprovalDirectory(binding);
      approvalDirectories.push(directory);
      const decision = await gate.requestAndWait({ ...request, args: input, hostShellExecutionPermitBinding: binding, processCwd: { directory } });
      expect(decision.choice).toBe("deny-once");
      expect(isHostApprovalRejectedDecision(decision)).toBe(true);
      expect(webContents.send.mock.calls.some(([channel]) => channel === IPC_APPROVAL_REQUEST)).toBe(false);
      expect(gate.pendingCount).toBe(0);
      // A host rejection is no standing answer, so nothing reaches the permit.
      const answer = judgedAnswer(toolUseAction(binding.toolUseId), decision);
      expect(answer).toBeUndefined();
      expect(mintHostShellExecutionPermit({ plan, binding, answer })).toBeUndefined();
      const outcome = approvalFailureOutcome(decision, "bash");
      expect(outcome?.content).toContain("sensitive-data masking");
      expect(outcome?.content).not.toContain("live-abcdefgh");
      expect(outcome?.permission.reason).toBe("approval rejected by host");
      expect(existsSync(join(cwd, "live-abcdefgh"))).toBe(false);
    }
  });

  it.each([true, false])("requires fresh host approval when sandbox requested is %s", (requestedSandbox) => {
    const common = { platform: process.platform, requestedSandbox, activeCapability: { kind: "none" as const, confidence: "verified" as const, platform: process.platform, reason: "fixture" } };
    const explicit = buildHostShellExecutionPlan({ ...common, executionMode: "host" });
    const ordinary = buildHostShellExecutionPlan(common);
    expect(explicit).toMatchObject({ executionRequest: "host", mode: "plain", requestedSandbox, fallbackReason: "none", requiresExplicitUserApproval: true, capability: { kind: "none", confines: { filesystem: false, process: false, network: false } } });
    expect(getHostShellExecutionPlanCacheIdentity(getHostShellExecutionPlanAuditProjection(explicit))).not.toBe(getHostShellExecutionPlanCacheIdentity(getHostShellExecutionPlanAuditProjection(ordinary)));
  });

  it.each([BashToolInputSchema, PowerShellToolInputSchema])("rejects malformed host input consistently in schema and permit parsing", (schema) => {
    for (const input of [ { ...HOST_INPUT, justification: undefined }, { ...HOST_INPUT, justification: "  " }, { ...HOST_INPUT, executionMode: "unconfined" }, { ...HOST_INPUT, run_in_background: true } ]) {
      expect(schema.safeParse(input).success).toBe(false);
      expect(parseHostShellExecutionInput(input)).toBeUndefined();
    }
    expect(schema.safeParse(HOST_INPUT).success).toBe(true);
    expect(parseHostShellExecutionInput({ command: "echo default" })?.executionMode).toBe("default");
  });

  it("accepts a desktop response once and performs a native host spawn", async () => {
    const { cwd, plan, binding, gate, request, webContents } = prepare();
    const onPending = vi.fn();
    gate.observePending({ onPending, onSettled: vi.fn() });
    const pending = gate.requestAndWait({ ...request, executionCwd: "untrusted-display-path" });
    const displayed = webContents.send.mock.calls[0][1] as ApprovalRequest;
    expect(onPending).not.toHaveBeenCalled();
    expect(displayed.args).toEqual(HOST_INPUT);
    expect(displayed.executionCwd).toBe(cwd);
    const decision = { requestId: request.id, choice: "allow-once" as const, nonce: displayed.nonce, hmac: displayed.hmac };
    expect(gate.resolve(request.id, decision)).toBeNull();
    expect(gate.resolve(request.id, decision, "platform-bridge")).toBeNull();
    expect(gate.pendingCount).toBe(1);
    expect(gate.resolveFromDesktopRenderer(request.id, decision, testSurface(webContents))?.choice).toBe("allow-once");
    const permit = mintHostShellExecutionPermit({ plan, binding, answer: toolUseAnswer(binding.toolUseId, await pending) });
    expect(permit).toBeDefined();
    const ctx = { cwd, extraAllowedDirectories: [], metadata: { toolUseId: "host-once" }, hostShellExecutionPlan: plan, hostShellExecutionPermit: permit };
    const result = await new BashTool().execute(HOST_INPUT, ctx);
    expect(result.isError).toBe(false);
    expect(readFileSync(join(cwd, "host-marker.txt"), "utf8")).toBe("approved");
    expect(result.metadata).toMatchObject({ sandboxed: false, isolation: "none", sandboxExecutionPlan: { executionRequest: "host" } });
    expect((await new BashTool().execute(HOST_INPUT, ctx)).isError).toBe(true);
  });

  it.each(["command", "justification", "executionMode", "cwd"] as const)("rejects a changed %s after approval", async (field) => {
    const { cwd, plan, binding, gate, request, webContents } = prepare();
    const pending = gate.requestAndWait(request);
    const displayed = webContents.send.mock.calls[0][1] as ApprovalRequest;
    gate.resolveFromDesktopRenderer(request.id, { requestId: request.id, choice: "allow-once", nonce: displayed.nonce, hmac: displayed.hmac }, testSurface(webContents));
    const permit = mintHostShellExecutionPermit({ plan, binding, answer: toolUseAnswer(binding.toolUseId, await pending) });
    const changed = { ...HOST_INPUT, [field]: field === "executionMode" ? "default" : field === "command" ? "printf changed" : field === "cwd" ? "." : "Changed justification" };
    const result = await new BashTool().execute(changed, { cwd, extraAllowedDirectories: [], metadata: { toolUseId: "host-once" }, hostShellExecutionPlan: plan, hostShellExecutionPermit: permit });
    expect(result.isError).toBe(true);
  });

  it("rejects headless and unauthenticated remote-origin requests before showing approval", async () => {
    const { request, webContents } = prepare();
    const headless = new ApprovalGate(null);
    expect((await headless.requestAndWait(request)).choice).toBe("deny-once");
    const gate = new ApprovalGate(testSurface(webContents));
    expect((await gate.requestAndWait({ ...request, remoteControllerOrigin: "tailnet-controller" })).choice).toBe("deny-once");
    expect(webContents.send).not.toHaveBeenCalled();
  });

  it.each([BashTool, PowerShellTool])("refuses direct host execution without a permit", async (ShellTool) => {
    const { cwd, plan } = prepare();
    const result = await new ShellTool().execute({ ...HOST_INPUT, command: "echo denied" }, { cwd, extraAllowedDirectories: [], metadata: {}, hostShellExecutionPlan: plan });
    expect(result.isError).toBe(true);
    expect(result.output).toContain("one-shot host approval permit");
  });
});
