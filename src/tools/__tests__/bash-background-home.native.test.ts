import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { expect, it, vi } from "vitest";
import { detectNativePosixShellSupport, initializeRequiredPosixShell } from "../../__tests__/support/native-sandbox.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { resetOsSandbox } from "../../permissions/os-sandbox.js";
import { getHostShellExecutionPlan } from "../../permissions/sandbox-capability.js";
import { disposePreparedShellInvocation, preparedShellCommand, prepareShellInvocation, type PreparedShellInvocation } from "../prepared-shell-invocation.js";
import { BashTool, backgroundShellManager } from "../shell-tools.js";

it.runIf(process.platform === "linux" && process.env.AVE_RUN_MXC_LINUX_BOUNDARY === "1")(
  "runs background Bash with a private HOME in the Linux container",
  async () => {
    const { support } = await detectNativePosixShellSupport();
    if (support.state !== "available") throw new Error(`Native Linux shell route unavailable: ${JSON.stringify(support)}`);
    const root = realpathSync(mkdtempSync(join(tmpdir(), "ave-background-home-")));
    const cwd = join(root, "workspace");
    const hostHome = join(root, "host-home");
    const sessionId = randomUUID();
    let prepared: PreparedShellInvocation | undefined;
    try {
      mkdirSync(cwd);
      mkdirSync(hostHome);
      vi.stubEnv("HOME", hostHome);
      await initializeRequiredPosixShell({ allowedDomains: [], strictAllowlist: true });

      const command = 'test -d "$HOME" && printf "HOME=%s\\n" "$HOME"';
      const plan = getHostShellExecutionPlan();
      prepared = prepareShellInvocation({ command, executionCwd: cwd, resolvedCwd: cwd, plan });
      const home = preparedShellCommand(prepared).homePath;
      expect(isAbsolute(home ?? "")).toBe(true);
      expect(home).not.toBe(hostHome);
      const result = await new BashTool().execute({
        command,
        run_in_background: true,
      }, {
        cwd, extraAllowedDirectories: [cwd], metadata: { sessionId },
        hostShellExecutionPlan: plan, preparedShellInvocation: prepared,
      });
      expect(result.isError, result.output).toBe(false);
      expect(result.metadata).toMatchObject({ backgrounded: true, sandboxed: true });
      const reply = JSON.parse(result.output) as { shellId: string };
      expect(reply).toMatchObject({ backgrounded: true, shellId: expect.any(String) });

      let output = "";
      await vi.waitFor(() => {
        const state = backgroundShellManager.read(sessionId, reply.shellId);
        output += state?.output ?? "";
        expect(state?.status).toBe("exited");
        expect(state).toMatchObject({ exitCode: 0, metadata: { sandboxed: true } });
      }, { timeout: 30_000, interval: 200 });
      expect(output.split(/\r?\n/u)).toContain(`HOME=${home}`);
    } finally {
      try {
        backgroundShellManager.disposeSession(sessionId);
      } finally {
        if (prepared !== undefined) disposePreparedShellInvocation(prepared);
        vi.unstubAllEnvs();
        try { await resetOsSandbox(); } finally { await cleanupTmpDir(root); }
      }
    }
  },
  120_000,
);
