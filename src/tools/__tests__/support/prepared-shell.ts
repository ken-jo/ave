import { afterEach } from "vitest";
import { buildHostShellExecutionPlan } from "../../../permissions/host-shell-execution-plan.js";
import { bindPreparedShellExecutableReadPaths, disposePreparedShellInvocation, prepareShellInvocation, type PreparedShellInvocation } from "../../prepared-shell-invocation.js";

const prepared: PreparedShellInvocation[] = [];
afterEach(() => { for (const handle of prepared.splice(0)) disposePreparedShellInvocation(handle); });

// Preparation precedes the native helper's wrapping and spawn boundary.
export function prepareSandboxFixture(command: string, cwd: string, options: { toolUseId?: string } = {}): PreparedShellInvocation {
  const plan = buildHostShellExecutionPlan({ platform: process.platform, requestedSandbox: true,
    activeCapability: { kind: "os-sandbox", confidence: "verified", platform: process.platform, reason: "Controlled sandbox fixture",
      confines: { filesystem: true, process: true, network: true } } });
  const handle = prepareShellInvocation({ command, executionCwd: cwd, resolvedCwd: cwd, plan,
    ...(options.toolUseId !== undefined ? { toolUseId: options.toolUseId } : {}) });
  bindPreparedShellExecutableReadPaths(handle);
  prepared.push(handle);
  return handle;
}
