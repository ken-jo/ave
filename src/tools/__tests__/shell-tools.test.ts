vi.mock("../../shared/windows-path-facts.js", async original => (await import("../../__tests__/support/simulated-win32-drive.js")).simulatedWindowsPathFacts(await original()));
vi.mock("../../shared/windows-configuration-handles.js", async original => (await import("../../__tests__/support/simulated-win32-drive.js")).simulatedConfigurationHandles(await original()));
vi.mock("node:fs", async original => (await import("../../__tests__/support/simulated-win32-drive.js")).simulatedConfigurationFs(await original()));

// Keep isolated-HOME sandbox mocks in their own suite so they cannot leak into native shell tests.

import type { PowerShellArgument, PowerShellValueArgument } from "../powershell-ast.js";
import { EventEmitter } from "node:events";
import childProcess, { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { withSourceHostResources } from "../../__tests__/support/source-host-resources.js";

import { mintOneShotHostShellPermit } from "../../__tests__/support/host-shell-approval.js";
import { getHostShellExecutionPlan } from "../../permissions/sandbox-capability.js";
import { inspectPowerShellPermissionPaths } from "../../permissions/rules/powershell-exfiltration.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { powerShellLiteral as psLiteral } from "../../__tests__/support/powershell-ast.js";
import { POWERSHELL_RECURSIVE_TRAVERSAL_REFUSAL } from "../../shared/powershell-recursive-traversal.js";
import { shellQuote } from "../../lib/shell-resolver.js";
import { __resetManagedChildProcessesForTest } from "../../main/managed-child-processes.js";
import { TOOL_TIMEOUT_POLICY } from "../../shared/tool-timeout-policy.js";
import { win32SystemBinary } from "../../shared/windows-system-path.js";
import { setProcessPlatform } from "../../__tests__/support/process-platform.js";
import * as powerShellExecutable from "../../shared/powershell-executable.js";
import type { ToolExecutionContext } from "../base.js";
import { ToolRegistry } from "../registry.js";
import {
  backgroundShellManager,
  BashTool,
  BashToolInputSchema,
  createBashKillTool,
  createBashOutputTool,
  MAX_OUTPUT_CHARS,
  PowerShellTool,
  PowerShellToolInputSchema,
  resolvePowerShellExecutable,
  validatePowerShellAst,
  validatePowerShellAstStructure,
  validatePowerShellCommand,
  awaitedHostScriptCommand,
  type PowerShellAstSummary,
  findPowerShellAstPathViolation,
  _spawnPowerShellForTest,
} from "../shell-tools.js";
import { ShellOutputTail } from "../shell-output-tail.js";
import { MADE_UP_PID, withoutRealSignals } from "../../__tests__/support/made-up-child.js";

withoutRealSignals();

withSourceHostResources();

describe("bash tool", () => {
  const ctx = (cwd: string = process.cwd()): ToolExecutionContext => ({
    cwd,
    extraAllowedDirectories: [],
    metadata: {},
  });
  const SHELL_TIMEOUT_SECONDS = process.platform === "win32" ? 20 : 5;

  describe("BashTool — happy path", () => {
    it("runs `echo hello` and returns output with returncode 0", async () => {
      const tool = new BashTool();
      const result = await tool.execute(
        { command: "echo hello", timeoutSeconds: SHELL_TIMEOUT_SECONDS },
        ctx(),
      );
      expect(result.isError).toBe(false);
      expect(result.output).toBe("hello");
      expect(result.metadata).toEqual({ returncode: 0 });
    });
  });

  describe("BashTool — non-zero exit", () => {
    it("returns isError=true and returncode=1 for `false`", async () => {
      const tool = new BashTool();
      const result = await tool.execute(
        { command: "false", timeoutSeconds: SHELL_TIMEOUT_SECONDS },
        ctx(),
      );
      expect(result.isError).toBe(true);
      expect(result.metadata?.returncode).toBe(1);
    });
  });

  describe("BashTool — output cap", () => {
    it("drains a large stdout and stderr stream so the child can finish", async () => {
      const tool = new BashTool();
      const result = await tool.execute(
        { command: "yes x | head -c 1048576; yes y | head -c 1048576 >&2; exit 7", timeoutSeconds: SHELL_TIMEOUT_SECONDS },
        ctx(),
      );
      expect(result.metadata?.returncode).toBe(7);
      expect(result.metadata?.timedOut).not.toBe(true);
      expect(result.output.length).toBeLessThan(12_100);
      expect(result.output.endsWith("...[truncated]...")).toBe(true);
    });

    it("marks discarded output even when the retained prefix is whitespace", async () => {
      const result = await new BashTool().execute(
        { command: "printf '%60000s' ''; printf tail", timeoutSeconds: SHELL_TIMEOUT_SECONDS }, ctx(),
      );
      expect(result.metadata?.returncode).toBe(0);
      expect(result.output).toBe("...[truncated]...");
    });

    it("never splits an astral character at the shell preview boundary", async () => {
      const result = await new BashTool().execute(
        { command: "printf '%011999d😀z' 0", timeoutSeconds: SHELL_TIMEOUT_SECONDS }, ctx(),
      );
      expect(result.output).toBe(`${"0".repeat(11_999)}\n...[truncated]...`);
    });

    it("truncates very large output to ~12_000 chars + marker", async () => {
      const tool = new BashTool();
      const result = await tool.execute(
        { command: "yes | head -n 10000", timeoutSeconds: SHELL_TIMEOUT_SECONDS },
        ctx(),
      );
      expect(result.isError).toBe(false);
      expect(result.output.length).toBeGreaterThan(12_000);
      expect(result.output.length).toBeLessThan(12_100);
      expect(result.output.endsWith("...[truncated]...")).toBe(true);
    });
  });

  describe("BashTool — timeout", () => {
    it.skipIf(process.platform === "win32")("does not overflow a large explicit timeout into an immediate kill", async () => {
      const result = await new BashTool().execute(
        { command: "sleep 0.05; printf complete", timeoutSeconds: 3_000_000 }, ctx(),
      );
      expect(result.isError).toBe(false);
      expect(result.output).toBe("complete");
    });

    it.skipIf(process.platform === "win32")("cancels the running shell and its child before the command deadline", async () => {
      const dir = mkdtempSync(join(tmpdir(), "ave-shell-cancel-"));
      const controller = new AbortController();
      const pidFile = join(dir, "child.pid");
      const pending = new BashTool().execute(
        { command: 'sleep 30 & printf "%s" "$!" > child.pid; wait', timeoutSeconds: 60 },
        { ...ctx(dir), abortSignal: controller.signal },
      );
      try {
        // Wait for a nonempty child PID; redirection creates the file first, and PID 0 would probe our own group.
        const pid = await vi.waitFor(() => {
          const text = existsSync(pidFile) ? readFileSync(pidFile, "utf8") : "";
          expect(text).toMatch(/^[1-9][0-9]*$/u);
          return Number(text);
        }, { timeout: 5_000 }); // Allow shell startup slack under runner load.
        controller.abort();
        const result = await pending;
        expect(result.isError).toBe(true);
        expect(result.metadata?.aborted).toBe(true);
        expect(result.output).toContain("cancelled");
        await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), { timeout: 5_000 });
      } finally {
        controller.abort();
        await pending;
        cleanupTmpDir(dir);
      }
    }, 8_000);

    it("does not spawn a command whose caller is already cancelled", async () => {
      const dir = mkdtempSync(join(tmpdir(), "ave-shell-preabort-"));
      try {
        const controller = new AbortController();
        controller.abort();
        await expect(new BashTool().execute(
          { command: "echo unexpected > spawned.txt" },
          { ...ctx(dir), abortSignal: controller.signal },
        )).rejects.toThrow();
        expect(existsSync(join(dir, "spawned.txt"))).toBe(false);
      } finally {
        cleanupTmpDir(dir);
      }
    });
    it(
      "kills a long sleep and reports timedOut metadata",
      { timeout: 8000 },
      async () => {
        const tool = new BashTool();
        const result = await tool.execute(
          { command: "sleep 5", timeoutSeconds: 1 },
          ctx(),
        );
        expect(result.isError).toBe(true);
        expect(result.metadata?.timedOut).toBe(true);
        expect(result.output).toMatch(/timed out/i);
        // Timeouts return retryable tool errors rather than throwing.
        expect(result.output).toMatch(/retry with a larger `timeoutSeconds`/i);
      },
    );

    it(
      "a retry with a larger timeoutSeconds runs the same command to completion",
      { timeout: 15000 },
      async () => {
        const tool = new BashTool();
        const timedOut = await tool.execute({ command: "sleep 3", timeoutSeconds: 1 }, ctx());
        expect(timedOut.metadata?.timedOut).toBe(true);
        // Verify the larger timeout advertised by retry guidance works.
        const retried = await tool.execute({ command: "sleep 3", timeoutSeconds: 10 }, ctx());
        expect(retried.isError).toBe(false);
        expect(retried.metadata?.timedOut).toBeFalsy();
      },
    );
  });

  describe("BashTool — preflight interactive command block", () => {
    it("blocks `npm create some-app` without non-interactive flag", async () => {
      const tool = new BashTool();
      const result = await tool.execute(
        { command: "npm create some-app", timeoutSeconds: SHELL_TIMEOUT_SECONDS },
        ctx(),
      );
      expect(result.isError).toBe(true);
      expect(result.metadata?.interactiveRequired).toBe(true);
      expect(result.output.toLowerCase()).toContain("interactive");
      expect(result.metadata).not.toHaveProperty("returncode");
    });

    it("allows a command that looks interactive but has -y flag", async () => {
      // Use harmless echo to exercise scaffold preflight without invoking a scaffolder.
      const tool = new BashTool();
      const result = await tool.execute(
        { command: "echo some-app -y", timeoutSeconds: SHELL_TIMEOUT_SECONDS },
        ctx(),
      );
      expect(result.metadata?.interactiveRequired).toBeUndefined();
      expect(result.isError).toBe(false);
      expect(result.output).toBe("some-app -y");
    });
  });

  describe("BashTool — ZodTool surface", () => {
    it("isReadOnly returns false", () => {
      const tool = new BashTool();
      expect(tool.isReadOnly({ command: "echo", timeoutSeconds: SHELL_TIMEOUT_SECONDS })).toBe(false);
    });

    it("toJsonSchema returns an object schema with a command property", () => {
      const tool = new BashTool();
      const schema = tool.toJsonSchema() as {
        type?: string;
        properties?: Record<string, unknown>;
        required?: string[];
        definitions?: Record<string, unknown>;
        $ref?: string;
      };

      // zodToJsonSchema may wrap in definitions + $ref depending on options.
      const resolved =
        schema.definitions && schema.$ref
          ? (schema.definitions[schema.$ref.replace("#/definitions/", "")] as {
              type: string;
              properties: Record<string, unknown>;
              required?: string[];
            })
          : (schema as {
              type: string;
              properties: Record<string, unknown>;
              required?: string[];
            });

      expect(resolved.type).toBe("object");
      expect(resolved.properties).toBeDefined();
      expect(resolved.properties.command).toBeDefined();
    });

    it("category is 'shell'", () => {
      expect(new BashTool().category).toBe("shell");
    });

    it("registers directly into the canonical ToolRegistry", () => {
      const registry = new ToolRegistry();
      registry.register(new BashTool());
      const found = registry.findByName("bash");
      expect(found).toBeDefined();
      expect(found?.name).toBe("bash");
      expect(found?.source).toBe("builtin");
      expect(found?.category).toBe("shell");
    });
  });

  describe("BashTool — sandbox violation", () => {
    it("rejects cwd outside the sandbox boundary", async () => {
      const tool = new BashTool();
      const result = await tool.execute(
        { command: "echo hi", cwd: "/etc", timeoutSeconds: SHELL_TIMEOUT_SECONDS },
        ctx(),
      );
      expect(result.isError).toBe(true);
      expect(result.output).toContain("Sandbox:");
    });

    it("rejects sensitive cwd even when it is inside the sandbox boundary", async () => {
      const root = mkdtempSync(join(tmpdir(), "ave-bash-sensitive-cwd-"));
      const sensitive = join(root, ".ave", "secrets");
      mkdirSync(sensitive, { recursive: true });
      try {
        const result = await new BashTool().execute(
          { command: "echo hi", cwd: sensitive, timeoutSeconds: SHELL_TIMEOUT_SECONDS },
          ctx(root),
        );
        expect(result.isError).toBe(true);
        expect(result.output).toContain("Sensitive path:");
      } finally {
        await cleanupTmpDir(root);
      }
    });

    it("allows admitted ordinary secret-file operands at execution", async () => {
      const root = mkdtempSync(join(tmpdir(), "ave-bash-sensitive-operand-"));
      const target = join(root, ".ssh", "id_rsa");
      mkdirSync(join(root, ".ssh"), { recursive: true });
      writeFileSync(target, "secret", "utf8");
      try {
        // Quoted so bash keeps a Windows path's backslashes and names the file.
        const result = await new BashTool().execute(
          { command: `cat ${shellQuote(target)}`, timeoutSeconds: SHELL_TIMEOUT_SECONDS },
          ctx(root),
        );
        expect(result.isError).toBe(false);
        expect(result.output).toContain("secret");
      } finally {
        await cleanupTmpDir(root);
      }
    });

    it("allows an admitted bare secret filename at execution", async () => {
      const root = mkdtempSync(join(tmpdir(), "ave-bash-bare-sensitive-"));
      writeFileSync(join(root, ".env"), "SECRET=1\n", "utf8");
      try {
        const result = await new BashTool().execute(
          { command: "cat .env", timeoutSeconds: SHELL_TIMEOUT_SECONDS },
          ctx(root),
        );
        expect(result.isError).toBe(false);
        expect(result.output).toContain("SECRET=1");
      } finally {
        await cleanupTmpDir(root);
      }
    });

    it.each([".ave", "custom-profile"])("rejects subscription runtime shell access in %s", async (profileName) => {
      const root = mkdtempSync(join(tmpdir(), "ave-subscription-path-"));
      const profile = join(root, profileName);
      const runtime = join(profile, "subscription-runtimes", "codex-v3-home");
      const target = join(runtime, "auth.json");
      const inert = '{"token":"inert-test-value"}\n';
      mkdirSync(runtime, { recursive: true });
      writeFileSync(target, inert, "utf8");
      vi.stubEnv("AVE_HOME", profile);
      try {
        for (const command of [`cat '${target}'`, `printf replaced > '${target}'`]) {
          const result = await new BashTool().execute(
            { command, timeoutSeconds: SHELL_TIMEOUT_SECONDS },
            ctx(root),
          );
          expect(result.isError).toBe(true);
          expect(result.output).toContain("Sensitive path:");
          expect(result.output).not.toContain("inert-test-value");
        }
        expect(readFileSync(target, "utf8")).toBe(inert);
      } finally {
        vi.unstubAllEnvs();
        await cleanupTmpDir(root);
      }
    });

    // HOME may be absent on Windows, so each case sets the HOME it means.
    it("allows an admitted redirection-attached secret-file read", async () => {
      const root = mkdtempSync(join(tmpdir(), "ave-secret-redirect-"));
      mkdirSync(join(root, ".ssh"));
      writeFileSync(join(root, ".ssh", "id_rsa"), "inert-key-fixture");
      vi.stubEnv("HOME", root);
      try {
        const result = await new BashTool().execute(
          { command: 'cat<"$HOME/.ssh/id_rsa"', timeoutSeconds: SHELL_TIMEOUT_SECONDS }, ctx(root),
        );
        expect(result.isError).toBe(false);
        expect(result.output).toContain("inert-key-fixture");
      } finally {
        vi.unstubAllEnvs();
        await cleanupTmpDir(root);
      }
    });

    it("declines a redirect target through an unset HOME before spawning the shell", async () => {
      vi.stubEnv("HOME", undefined);
      try {
        const result = await new BashTool().execute(
          { command: 'cat<"$HOME/.ssh/id_rsa"', timeoutSeconds: SHELL_TIMEOUT_SECONDS },
          ctx(),
        );
        expect(result.isError).toBe(true);
        expect(result.output).toContain("unresolved redirect target");
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it("rejects unsupported ~user operands instead of validating a fake cwd-relative path", async () => {
      const result = await new BashTool().execute(
        { command: "cat ~example/Documents/not-in-sandbox.txt", timeoutSeconds: SHELL_TIMEOUT_SECONDS },
        ctx(),
      );
      expect(result.isError).toBe(true);
      expect(result.output).toContain("Unsupported named-home expansion");
    });

    it("rejects bare ~user operands before shell expansion", async () => {
      const result = await new BashTool().execute(
        { command: "ls ~example", timeoutSeconds: SHELL_TIMEOUT_SECONDS },
        ctx(),
      );
      expect(result.isError).toBe(true);
      expect(result.output).toContain("Unsupported named-home expansion");
    });

    it("rejects redirection targets outside the sandbox before spawning the shell", async () => {
      const root = mkdtempSync(join(tmpdir(), "ave-bash-redirection-"));
      const spawnSpy = vi.spyOn(childProcess, "spawn").mockImplementation(() => {
        throw new Error("Unexpected shell spawn");
      });
      syncBuiltinESMExports();
      try {
        const result = await new BashTool().execute(
          { command: "printf x>/private/tmp/ave-outside-redirection", timeoutSeconds: SHELL_TIMEOUT_SECONDS },
          ctx(root),
        );
        expect(result.isError).toBe(true);
        expect(result.output).toContain(process.platform === "win32" ? "namespace is unresolved" : "Sandbox:");
        expect(spawnSpy).not.toHaveBeenCalled();
      } finally {
        spawnSpy.mockRestore();
        syncBuiltinESMExports();
        await cleanupTmpDir(root);
      }
    });

    it("rejects a MUTATING recursive filesystem traversal before spawning the shell", async () => {
      const root = mkdtempSync(join(tmpdir(), "ave-bash-recursive-traversal-"));
      try {
        const result = await new BashTool().execute(
          { command: "cp -R . ./copy", timeoutSeconds: SHELL_TIMEOUT_SECONDS },
          ctx(root),
        );
        expect(result.isError).toBe(true);
        expect(result.output).toContain("recursive shell filesystem traversal");
      } finally {
        await cleanupTmpDir(root);
      }
    });

    // Path-printing walks retain wide-read access.
    it("spawns a read-only recursive traversal", async () => {
      const root = mkdtempSync(join(tmpdir(), "ave-bash-recursive-read-"));
      try {
        const result = await new BashTool().execute(
          { command: "grep -R SECRET .", timeoutSeconds: SHELL_TIMEOUT_SECONDS },
          ctx(root),
        );
        expect(result.output).not.toContain("recursive shell filesystem traversal");
      } finally {
        await cleanupTmpDir(root);
      }
    });
  });

  describe("BashTool — schema default", () => {
    // Fixed numeric expectations require explicit changes to the model-facing timeout contract.
    it("preserves omitted timeouts so the selected route can apply its deadline", () => {
      const parsed = BashToolInputSchema.parse({ command: "echo hi" });
      expect(parsed.timeoutSeconds).toBeUndefined();
      expect(BashToolInputSchema.parse({ command: "echo hi", timeoutSeconds: 120 }).timeoutSeconds).toBe(120);
    });

    it("input schema accepts a timeoutSeconds well above the default (escalated retry)", () => {
      expect(BashToolInputSchema.parse({ command: "echo hi", timeoutSeconds: 600 }).timeoutSeconds)
        .toBe(600);
      expect(BashToolInputSchema.parse({ command: "echo hi", timeoutSeconds: 86_400 }).timeoutSeconds)
        .toBe(86_400);
    });

    it("input schema rejects every value that would mean 'wait forever' or is not a count of seconds", () => {
      expect(() => BashToolInputSchema.parse({ command: "echo hi", timeoutSeconds: 0 })).toThrow();
      expect(() => BashToolInputSchema.parse({ command: "echo hi", timeoutSeconds: -1 })).toThrow();
      expect(() => BashToolInputSchema.parse({ command: "echo hi", timeoutSeconds: 1.5 })).toThrow();
      expect(() =>
        BashToolInputSchema.parse({ command: "echo hi", timeoutSeconds: Number.POSITIVE_INFINITY }),
      ).toThrow();
      expect(() =>
        BashToolInputSchema.parse({ command: "echo hi", timeoutSeconds: Number.NaN }),
      ).toThrow();
      expect(() =>
        BashToolInputSchema.parse({ command: "echo hi", timeoutSeconds: null }),
      ).toThrow();
    });

    it("SOT stays in lockstep with the hardcoded contract (regression guard)", () => {
      expect(TOOL_TIMEOUT_POLICY.shellDefaultMs / 1000).toBe(120);
      expect("shellMaxMs" in TOOL_TIMEOUT_POLICY).toBe(false);
    });
  });

  // Parent secrets must not reach child environments.

  describe("BashTool — env allowlist: secrets must not reach child", () => {
    it("does not leak AVE_TEST_SECRET to the spawned child", async () => {
      const SECRET_KEY = "AVE_TEST_SECRET";
      const SECRET_VAL = "secret-xyz-12345";
      const prev = process.env[SECRET_KEY];
      process.env[SECRET_KEY] = SECRET_VAL;
      try {
        const tool = new BashTool();
        const result = await tool.execute(
          { command: "env | grep AVE_TEST_SECRET || true", timeoutSeconds: SHELL_TIMEOUT_SECONDS },
          ctx(),
        );
        expect(result.output).not.toContain(SECRET_VAL);
        expect(result.output).not.toContain("AVE_TEST_SECRET=");
      } finally {
        if (prev === undefined) delete process.env[SECRET_KEY];
        else process.env[SECRET_KEY] = prev;
      }
    });

    it("does not leak ANTHROPIC_API_KEY to the spawned child", async () => {
      const prev = process.env.ANTHROPIC_API_KEY;
      process.env.ANTHROPIC_API_KEY = "sk-ant-test-should-not-leak";
      try {
        const tool = new BashTool();
        const result = await tool.execute(
          { command: "env | grep ANTHROPIC_API_KEY || true", timeoutSeconds: SHELL_TIMEOUT_SECONDS },
          ctx(),
        );
        expect(result.output).not.toContain("sk-ant-test-should-not-leak");
      } finally {
        if (prev === undefined) delete process.env.ANTHROPIC_API_KEY;
        else process.env.ANTHROPIC_API_KEY = prev;
      }
    });

    it("still forwards PATH so basic commands resolve", async () => {
      const tool = new BashTool();
      // `echo` is a shell builtin but `which echo` exercises PATH lookup.
      const result = await tool.execute(
        { command: "which echo || true", timeoutSeconds: SHELL_TIMEOUT_SECONDS },
        ctx(),
      );
      expect(result.output).toContain("echo");
    });
  });
});

describe("powershell tool", () => {
  const ctx = (cwd: string = process.cwd()): ToolExecutionContext => ({
    cwd,
    extraAllowedDirectories: [],
    metadata: {},
  });

  describe.skipIf(process.platform !== "win32")("native process resource handling", () => {
    // Process lifetime tests provide an installation proof; the resolver suite
    // independently refuses writable or elevated host installations.
    beforeEach(() => vi.spyOn(powerShellExecutable, "resolveTrustedPowerShellExecutable").mockReturnValue({
      executable: win32SystemBinary("WindowsPowerShell/v1.0/powershell.exe"), kind: "windows-powershell",
    }));
    afterEach(() => vi.restoreAllMocks());
    const executeApproved = async (input: { command: string; timeoutSeconds: number }, context: ToolExecutionContext = ctx()) => {
      const plan = getHostShellExecutionPlan("host");
      const rawInput = { ...input, executionMode: "host" as const, justification: "Verify an approved native process lifecycle" };
      const toolUseId = "native-process-lifecycle";
      const permit = await mintOneShotHostShellPermit({ plan, toolName: "powershell", toolUseId, rawInput, context });
      return new PowerShellTool().execute(rawInput, { ...context, metadata: { ...context.metadata, toolUseId }, hostShellExecutionPlan: plan, hostShellExecutionPermit: permit });
    };
    it("passes the configured proxy route to the plain native shell without provider secrets", async () => {
      vi.stubEnv("HTTPS_PROXY", "http://proxy.example:8443");
      vi.stubEnv("NO_PROXY", "localhost,.internal.example");
      vi.stubEnv("OPENAI_API_KEY", "must-not-inherit");
      try {
        const result = await _spawnPowerShellForTest(
          '[Console]::Write($env:HTTPS_PROXY + "|" + $env:NO_PROXY + "|" + $env:OPENAI_API_KEY)', process.cwd(), 30, getHostShellExecutionPlan(),
        );
        expect(result.metadata?.returncode).toBe(0);
        expect(result.output).toBe("http://proxy.example:8443|localhost,.internal.example|");
      } finally { vi.unstubAllEnvs(); }
    });

    it("creates New-Item's -Name under the working directory and refuses a name that climbs out", async () => {
      const root = mkdtempSync(join(tmpdir(), "ave-new-item-name-"));
      const dir = join(root, "project");
      mkdirSync(dir);
      try {
        const made = await executeApproved({ command: "New-Item -ItemType File -Name 'made.txt' | Out-Null", timeoutSeconds: 30 }, ctx(dir));
        expect(made.isError, made.output).toBe(false);
        expect(existsSync(join(dir, "made.txt"))).toBe(true);
        const escaped = await executeApproved({ command: String.raw`New-Item -ItemType File -Name '..\escaped.txt'`, timeoutSeconds: 30 }, ctx(dir));
        expect(escaped.isError).toBe(true);
        expect(escaped.output).not.toContain("pipeline path is unresolved");
        expect(existsSync(join(root, "escaped.txt"))).toBe(false);
      } finally {
        cleanupTmpDir(root);
      }
    }, 40_000);

    it("preserves public cmdlet output and a nonzero exit", async () => {
      const result = await executeApproved({
        command: "Write-Output first; Write-Error second -ErrorAction Continue; exit 7", timeoutSeconds: 30,
      }, ctx());
      expect(result.metadata?.returncode).toBe(7);
      expect(result.isError).toBe(true);
      expect(result.output).toContain("first");
      expect(result.output).toContain("second");
    }, 40_000);

    it("cancels the public cmdlet invocation and closes its native shell", async () => {
      const dir = mkdtempSync(join(tmpdir(), "ave-public-ps-cancel-"));
      const controller = new AbortController();
      const pending = executeApproved({
        command: "Write-Output $PID | Set-Content shell.pid; Start-Sleep -Seconds 30", timeoutSeconds: 60,
      }, { ...ctx(dir), abortSignal: controller.signal });
      try {
        const pidFile = join(dir, "shell.pid");
        // Set-Content creates the file before writing it; wait for a positive PID, not for the file.
        const pid = await vi.waitFor(() => {
          const value = Number(existsSync(pidFile) ? readFileSync(pidFile, "utf8").replace(/^\uFEFF/, "").trim() : "");
          expect(Number.isInteger(value) && value > 0).toBe(true);
          return value;
        }, { timeout: 10_000 });
        controller.abort();
        const result = await pending;
        expect(result.metadata?.aborted).toBe(true);
        expect(result.isError).toBe(true);
        await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow());
      } finally { controller.abort(); await pending; await cleanupTmpDir(dir); }
    }, 20_000);

    it("drains both large output streams and preserves the exit status", async () => {
      const result = await _spawnPowerShellForTest(
        "[Console]::Out.Write('x' * 1048576); [Console]::Error.Write('y' * 1048576); exit 7", process.cwd(), 30, getHostShellExecutionPlan(),
      );
      expect(result.metadata?.returncode).toBe(7);
      expect(result.output.length).toBeLessThan(12_100);
      expect(result.output.endsWith("...[truncated]...")).toBe(true);
    }, 40_000);

    it("reports an expired deadline and accepts a large explicit budget", async () => {
      const expired = await executeApproved({ command: "Start-Sleep -Seconds 30", timeoutSeconds: 1 });
      expect(expired.metadata?.timedOut).toBe(true);
      const completed = await executeApproved({ command: "Write-Output complete", timeoutSeconds: 3_000_000 });
      expect(completed.isError).toBe(false);
      expect(completed.output).toBe("complete");
    }, 20_000);

    it("cancels a running command and its native child", async ({ onTestFinished }) => {
      const dir = mkdtempSync(join(tmpdir(), "ave-native-cancel-"));
      const controller = new AbortController();
      let reportChildPid!: (pid: number) => void;
      const childPid = new Promise<number>((resolve) => { reportChildPid = resolve; });
      let progress = "";
      const pending = _spawnPowerShellForTest(
        "$child = Start-Process powershell.exe -ArgumentList '-NoProfile','-Command','Start-Sleep 30' -PassThru; [Console]::Out.WriteLine('child-pid:' + $child.Id); $child.WaitForExit()",
        dir, 60, getHostShellExecutionPlan(), controller.signal, undefined, {
          write(text) {
            progress += text;
            const match = /^child-pid:([1-9][0-9]*)\r?$/m.exec(progress);
            if (match) reportChildPid(Number(match[1]));
          },
          end() {},
        },
      );
      const cleanup = async () => {
        controller.abort();
        try { await pending; } finally { await cleanupTmpDir(dir); }
      };
      onTestFinished(cleanup);
      try {
        const pid = await Promise.race([childPid, pending.then(() => { throw new Error("Command ended before reporting its child"); })]);
        // Retain a native handle from outside the command tree through cancellation to prevent PID-reuse races.
        const observer = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", [
          "$ErrorActionPreference = 'Stop'",
          `$target = [Diagnostics.Process]::GetProcessById(${pid})`,
          "$null = $target.Handle",
          "if ($target.HasExited) { throw 'Child exited before cancellation' }",
          "[Console]::Out.WriteLine('observing')",
          "$target.WaitForExit()",
          "[Console]::Out.WriteLine('exited')",
          "$null = [Console]::In.ReadLine()",
          "$target.Dispose()",
        ].join("; ")], { windowsHide: true });
        let diagnostics = "";
        observer.once("error", (error) => { diagnostics += error.message; });
        const closed = new Promise<void>((resolve) => { observer.once("close", () => resolve()); });
        let lines: ReturnType<typeof createInterface> | undefined;
        const closeObserver = async () => { lines?.close(); observer.kill(); await closed; };
        onTestFinished(closeObserver);
        observer.stderr.on("data", (chunk: Buffer) => { diagnostics += chunk.toString(); });
        lines = createInterface({ input: observer.stdout });
        const output = lines[Symbol.asyncIterator]();
        try {
          expect((await output.next()).value, diagnostics).toBe("observing");
          expect(process.kill(pid, 0)).toBe(true);
          controller.abort();
          const result = await pending;
          expect(result.metadata?.aborted).toBe(true);
          expect(result.isError).toBe(true);
          expect((await output.next()).value, diagnostics).toBe("exited");
          expect(() => process.kill(pid, 0)).toThrow();
        } finally { await closeObserver(); }
      } finally {
        await cleanup();
      }
    }, 20_000);
  });

  const psDynamic = (text: string): PowerShellValueArgument => ({ kind: "dynamic", text });
  const psParameter = (name: string, argument?: PowerShellValueArgument): PowerShellArgument => ({
    kind: "parameter", name, text: "-" + name, ...(argument ? { argument } : {}),
  });

  function ast(commands: Array<Partial<PowerShellAstSummary["commands"][number]>>, errors: string[] = []): PowerShellAstSummary {
    return {
      errors, redirections: [], unsupported: [], members: [],
      commands: commands.map((command) => ({
        name: command.name ?? null,
        text: command.text ?? command.name ?? "",
        arguments: command.arguments ?? (command.name ? [psLiteral(command.name)] : []),
      })),
    };
  }

  describe("PowerShellTool — policy surface", () => {
    it("registers as a native shell-category tool", () => {
      const registry = new ToolRegistry();
      registry.register(new PowerShellTool());

      const found = registry.findByName("powershell");
      expect(found).toBeDefined();
      expect(found?.source).toBe("builtin");
      expect(found?.category).toBe("shell");
      expect(found?.isReadOnly({ command: "Get-ChildItem" })).toBe(false);
    });

    it("defaults timeoutSeconds to 120 when omitted — a deadline always exists", () => {
      const parsed = PowerShellToolInputSchema.parse({ command: "Get-ChildItem" });
      expect(parsed.timeoutSeconds).toBe(120);
    });

    it("accepts a timeoutSeconds well above the default (escalated retry)", () => {
      expect(
        PowerShellToolInputSchema.parse({ command: "Get-ChildItem", timeoutSeconds: 600 }).timeoutSeconds,
      ).toBe(600);
    });

    it("rejects every value that would mean 'wait forever' or is not a count of seconds", () => {
      expect(() => PowerShellToolInputSchema.parse({ command: "Get-ChildItem", timeoutSeconds: 0 })).toThrow();
      expect(() => PowerShellToolInputSchema.parse({ command: "Get-ChildItem", timeoutSeconds: -1 })).toThrow();
      expect(() => PowerShellToolInputSchema.parse({ command: "Get-ChildItem", timeoutSeconds: 1.5 })).toThrow();
      expect(() =>
        PowerShellToolInputSchema.parse({ command: "Get-ChildItem", timeoutSeconds: Number.POSITIVE_INFINITY }),
      ).toThrow();
    });

    it("blocks expression execution and encoded command forms from the AST summary", () => {
      expect(validatePowerShellAst(ast([{ name: "Invoke-Expression" }]))).toContain("Invoke-Expression");
      expect(validatePowerShellAst(ast([{ name: "iex" }]))).toContain("Invoke-Expression");
      expect(validatePowerShellAst(ast([{ name: "Get-Content", arguments: [psLiteral("Get-Content"), psParameter("EncodedCommand"), psLiteral("AAAA")] }]))).toContain("encoded commands");
    });

    it("blocks interactive prompts from the AST summary", () => {
      expect(validatePowerShellAst(ast([{ name: "Read-Host" }]))).toContain("interactive prompts");
      expect(validatePowerShellAst(ast([{ name: "Pause" }]))).toContain("interactive prompts");
    });

    it("blocks dynamic path composition from the AST summary", () => {
      expect(
        validatePowerShellAst(ast([{ name: "Join-Path", arguments: [psLiteral("Join-Path"), psDynamic("$HOME"), psLiteral("Desktop/out.txt", '"Desktop/out.txt"')] }])),
      ).toContain("dynamic path composition");
      expect(
        validatePowerShellAst(ast([{ name: "Set-Content", arguments: [psLiteral("Set-Content"), psDynamic("([IO.Path]::Combine($HOME,'.ssh','id_rsa'))"), psLiteral("x")] }])),
      ).toContain("dynamic path argument");
      expect(
        validatePowerShellAst(ast([{ name: "Set-Content", arguments: [psLiteral("Set-Content"), psDynamic("($HOME + '/.ssh/id_rsa')"), psLiteral("x")] }])),
      ).toContain("dynamic path argument");
      expect(validatePowerShellAst(ast([{ name: "Resolve-Path" }]))).toContain("dynamic path resolution");
      expect(
        validatePowerShellAst(ast([{ name: "sc", arguments: [psLiteral("sc"), psDynamic("($HOME + '/.ssh/id_rsa')"), psLiteral("x")] }])),
      ).toContain("dynamic path argument");
      expect(
        validatePowerShellAst(ast([{ name: "ac", arguments: [psLiteral("ac"), psDynamic("('.e' + 'nv')"), psLiteral("x")] }])),
      ).toContain("dynamic path argument");
      expect(
        validatePowerShellAst(ast([{ name: "dir", arguments: [psLiteral("dir"), psDynamic("('.s' + 'sh')")] }])),
      ).toContain("dynamic path argument");
      expect(
        validatePowerShellAst(ast([{ name: "ri", arguments: [psLiteral("ri"), psDynamic("('.e' + 'nv')")] }])),
      ).toContain("dynamic path argument");
    });

    it("blocks recursive forced deletion regardless of flag order", () => {
      expect(validatePowerShellAst(ast([{ name: "Remove-Item", arguments: [psLiteral("Remove-Item"), psLiteral("./x"), psParameter("Recurse"), psParameter("Force")] }]))).toContain(
        "recursive forced deletion",
      );
      expect(validatePowerShellAst(ast([{ name: "Remove-Item", arguments: [psLiteral("Remove-Item"), psLiteral("./x"), psParameter("Force"), psParameter("Recurse")] }]))).toContain(
        "recursive forced deletion",
      );
      expect(validatePowerShellAst(ast([{ name: "rm", arguments: [psLiteral("rm"), psLiteral("./x"), psParameter("r"), psParameter("fo")] }]))).toContain(
        "recursive forced deletion",
      );
      expect(validatePowerShellAst(ast([{ name: "Remove-Item", arguments: [psLiteral("Remove-Item"), psLiteral("./x"), psParameter("Recurse", psLiteral("true", "$true")), psParameter("Force", psLiteral("true", "$true"))] }]))).toContain(
        "recursive forced deletion",
      );
    });

    const confined = (summary: PowerShellAstSummary) => findPowerShellAstPathViolation(summary, process.cwd(), process.cwd(), [], true)?.reason ?? null;

    it("blocks a recursive listing before shell execution where reading keeps to the working folders", () => {
      for (const [name, parameter] of [["Get-ChildItem", "Recurse"], ["dir", "r"]] as const) {
        const summary = ast([{ name, arguments: [psLiteral(name), psParameter(parameter), psLiteral(".")] }]);
        expect(confined(summary)).toContain("recursive shell filesystem traversal");
        expect(validatePowerShellAst(summary)).toBeNull();
      }
    });

    const listing = (...parameters: PowerShellArgument[]) =>
      confined(ast([{ name: "Get-ChildItem", arguments: [psLiteral("Get-ChildItem"), psLiteral("."), ...parameters] }]));

    it.each([
      ["-r", [psParameter("r")]],
      ["-Re", [psParameter("Re")]],
      ["-Rec", [psParameter("Rec")]],
      ["-Recu", [psParameter("Recu")]],
      ["-Recur", [psParameter("Recur")]],
      ["-Recurs", [psParameter("Recurs")]],
      ["-RECURSE", [psParameter("RECURSE")]],
      ["-Recur:$true", [psParameter("Recur", psLiteral("true", "$true"))]],
      ["-s alias", [psParameter("s")]],
      ["-Depth 0", [psParameter("Depth"), psLiteral("0")]],
      ["-Depth:0", [psParameter("Depth", psLiteral("0"))]],
      ["-Depth:$false", [psParameter("Depth", psLiteral("false", "$false"))]],
      ["-Dep 2", [psParameter("Dep"), psLiteral("2")]],
      ["-Dept 1", [psParameter("Dept"), psLiteral("1")]],
      ["-d 1", [psParameter("d"), psLiteral("1")]],
    ] as const)("blocks recursion spelled %s", (_, parameters) => {
      expect(listing(...parameters)).toContain("recursive shell filesystem traversal");
    });

    it.each([
      ["-Recurse:$false", [psParameter("Recurse", psLiteral("false", "$false"))]],
      ["-Rec:$false", [psParameter("Rec", psLiteral("false", "$false"))]],
      ["-s:$false", [psParameter("s", psLiteral("false", "$false"))]],
      ["-Directory", [psParameter("Directory")]],
      ["-File", [psParameter("File")]],
      ["-Force", [psParameter("Force")]],
      ["-Recursive", [psParameter("Recursive")]],
      ["-Depths", [psParameter("Depths")]],
    ] as const)("allows non-recursive %s", (_, parameters) => {
      expect(listing(...parameters)).toBeNull();
    });

    it("scopes the -s Recurse alias to Get-ChildItem", () => {
      expect(validatePowerShellAst(ast([{ name: "Get-Content", arguments: [psLiteral("Get-Content"), psLiteral("./x"), psParameter("s")] }]))).toBeNull();
    });

    const removal = (...parameters: PowerShellArgument[]) =>
      validatePowerShellAstStructure(ast([{ name: "Remove-Item", arguments: [psLiteral("Remove-Item"), psLiteral("./x"), ...parameters] }]));

    it.each([
      ["-Rec -Forc", [psParameter("Rec"), psParameter("Forc")]],
      ["-Recur -For", [psParameter("Recur"), psParameter("For")]],
      ["-Recurs:$true -Fo", [psParameter("Recurs", psLiteral("true", "$true")), psParameter("Fo")]],
    ] as const)("blocks recursive forced deletion spelled %s", (_, parameters) => {
      expect(removal(...parameters)).toBe("recursive forced deletion is not allowed");
    });

    it.each([
      ["-Recu -Force:$false", [psParameter("Recu"), psParameter("Force", psLiteral("false", "$false"))]],
      ["-Recu:$false -Forc", [psParameter("Recu", psLiteral("false", "$false")), psParameter("Forc")]],
      ["-Recurse -f (ambiguous with -Filter)", [psParameter("Recurse"), psParameter("f")]],
      ["-Force alone", [psParameter("Force")]],
      // Remove-Item has no -Depth in PowerShell 5.1 or 7, so binding fails before anything is removed.
      ["-Depth 1 -Force", [psParameter("Depth"), psLiteral("1"), psParameter("Force")]],
    ] as const)("does not report forced recursive deletion for %s", (_, parameters) => {
      expect(removal(...parameters)).toBeNull();
    });

    describe("definite recursion shared with the permission decision", () => {
      const command = (name: string, ...rest: PowerShellArgument[]) => ({ name, arguments: [psLiteral(name), ...rest] });
      const refusal = (summary: PowerShellAstSummary) => {
        const reason = validatePowerShellAst(summary);
        return reason === null ? null : `PowerShell command blocked: ${reason}`;
      };

      it.each([
        ["Get-ChildItem -Recurse dir", [command("Get-ChildItem", psParameter("Recurse"), psLiteral("dir"))]],
        ["gci -r dir", [command("gci", psParameter("r"), psLiteral("dir"))]],
        ["gci -s dir", [command("gci", psParameter("s"), psLiteral("dir"))]],
        ["gci -d 1 src", [command("gci", psParameter("d"), psLiteral("1"), psLiteral("src"))]],
        ...["--cr", "--ap", "--up"].map(option => [`tar ${option} x.tar src`, [command("tar", psLiteral(option), psLiteral("x.tar"), psLiteral("src"))]] as const),
        ...["/si", "-si", "/s/i", "-s"].map(option => [`findstr ${option} term src`, [command("findstr", option.startsWith("-") ? psParameter(option.slice(1)) : psLiteral(option), psLiteral("term"), psLiteral("src"))]] as const),
        ["findstr -sic:probe src", [command("findstr", psParameter("sic", psLiteral("probe")), psLiteral("src"))]],
        ["findstr /sic:probe src", [command("findstr", psLiteral("/sic:probe"), psLiteral("src"))]],
        ...["/se", "/s/e", "/t"].map(option => [`xcopy src out ${option}`, [command("xcopy", psLiteral("src"), psLiteral("out"), psLiteral(option))]] as const),
        ["xcopy src out /s/d:01-01-2020", [command("xcopy", psLiteral("src"), psLiteral("out"), psLiteral("/s/d:01-01-2020"))]],
        ...["/s/m", "/e/d", "/e/x", "/s/-y"].map(option => [`xcopy src out ${option}`, [command("xcopy", psLiteral("src"), psLiteral("out"), psLiteral(option))]] as const),
        ["findstr /s/offline term src", [command("findstr", psLiteral("/s/offline"), psLiteral("term"), psLiteral("src"))]],
        ...["--lz4", "--verb", "--bzip2"].map(option => [`tar ${option} -cf x.tar src`, [command("tar", psLiteral(option), psParameter("cf"), psLiteral("x.tar"), psLiteral("src"))]] as const),
        ["zip -r:$x a.zip src", [command("zip", psParameter("r", psDynamic("$x")), psLiteral("a.zip"), psLiteral("src"))]],
        ["tar --file -t -c src", [command("tar", psLiteral("--file"), psParameter("t"), psParameter("c"), psLiteral("src"))]],
        ["tar -f -t -c src", [command("tar", psParameter("f"), psParameter("t"), psParameter("c"), psLiteral("src"))]],
        ...["-s", "-e", "-mir"].map(option => [`robocopy src out ${option}`, [command("robocopy", psLiteral("src"), psLiteral("out"), psParameter(option.slice(1)))]] as const),
        ["Get-ChildItem -Depth 2 dir", [command("Get-ChildItem", psParameter("Depth"), psLiteral("2"), psLiteral("dir"))]],
        ["Copy-Item -Recurse:$true dir dest", [command("Copy-Item", psParameter("Recurse", psLiteral("true", "$true")), psLiteral("dir"), psLiteral("dest"))]],
        ["Copy-Item -Recurse:$x dir dest", [command("Copy-Item", psParameter("Recurse", psDynamic("$x")), psLiteral("dir"), psLiteral("dest"))]],
        ["gci -r dir | Select-String x", [command("gci", psParameter("r"), psLiteral("dir")), command("Select-String", psLiteral("x"))]],
        ["robocopy dir dest /S", [command("robocopy", psLiteral("dir"), psLiteral("dest"), psLiteral("/S"))]],
        ["tar -cf out.tar dir", [command("tar", psLiteral("-cf"), psLiteral("out.tar"), psLiteral("dir"))]],
        // Archive shapes follow the native parser: `-czf` is a parameter, `cf` and `--create` are literals.
        ["tar cf x.tar d", [command("tar", psLiteral("cf"), psLiteral("x.tar"), psLiteral("d"))]],
        ["tar -czf x.tar d", [command("tar", psParameter("czf"), psLiteral("x.tar"), psLiteral("d"))]],
        ["tar --create -f x.tar d", [command("tar", psLiteral("--create"), psParameter("f"), psLiteral("x.tar"), psLiteral("d"))]],
        ["tar -rf x.tar d", [command("tar", psParameter("rf"), psLiteral("x.tar"), psLiteral("d"))]],
        ["tar -uf x.tar d", [command("tar", psParameter("uf"), psLiteral("x.tar"), psLiteral("d"))]],
        ["7z a x.7z d", [command("7z", psLiteral("a"), psLiteral("x.7z"), psLiteral("d"))]],
        ["7za u x.7z d", [command("7za", psLiteral("u"), psLiteral("x.7z"), psLiteral("d"))]],
        ["zip -r a.zip d", [command("zip", psParameter("r"), psLiteral("a.zip"), psLiteral("d"))]],
        ["Compress-Archive -Path d/ -DestinationPath a.zip", [command("Compress-Archive", psParameter("Path"), psLiteral("d/"), psParameter("DestinationPath"), psLiteral("a.zip"))]],
        ["Compress-Archive *.txt a.zip", [command("Compress-Archive", psLiteral("*.txt"), psLiteral("a.zip"))]],
      ] as const)("refuses %s with the decision's reason", (_, commands) => {
        const summary = ast([...commands]);
        expect(findPowerShellAstPathViolation(summary, process.cwd(), process.cwd(), [], true))
          .toEqual({ kind: "dynamic-path", reason: POWERSHELL_RECURSIVE_TRAVERSAL_REFUSAL });
        // Like `find` and `ls -R`, a listing is refused only where reading keeps to the working folders.
        const lists = /^(?:get-childitem|gci|dir|ls)$/iu.test(commands[0].name);
        const open = findPowerShellAstPathViolation(summary, process.cwd(), process.cwd(), [], false);
        expect(refusal(summary)).toBe(lists ? null : POWERSHELL_RECURSIVE_TRAVERSAL_REFUSAL);
        if (lists) expect(open?.reason).not.toBe(POWERSHELL_RECURSIVE_TRAVERSAL_REFUSAL);
        else expect(open).toEqual({ kind: "dynamic-path", reason: POWERSHELL_RECURSIVE_TRAVERSAL_REFUSAL });
      });

      it("keeps a literal -Recurse:$false non-traversal", () => {
        expect(validatePowerShellAst(ast([command("Copy-Item", psParameter("Recurse", psLiteral("false", "$false")), psLiteral("dir"), psLiteral("dest"))]))).toBeNull();
        expect(validatePowerShellAst(ast([command("robocopy", psLiteral("dir"), psLiteral("dest"))]))).toBeNull();
      });

      it.each([
        ["tar -tf x.tar", [command("tar", psParameter("tf"), psLiteral("x.tar"))]],
        ...["ad", "Directory"].map(option => [`gci -${option} src`, [command("gci", psParameter(option), psLiteral("src"))]] as const),
        ["gc notes.txt -re 10", [command("gc", psLiteral("notes.txt"), psParameter("re"), psLiteral("10"))]],
        ["gc f.csv -De ','", [command("gc", psLiteral("f.csv"), psParameter("De"), psLiteral(","))]],
        ["Copy-Item src -De out", [command("Copy-Item", psLiteral("src"), psParameter("De"), psLiteral("out"))]],
        ["Remove-Item src -d", [command("Remove-Item", psLiteral("src"), psParameter("d"))]],
        ...["--c", "--a", "--u"].map(option => [`tar ${option} x.tar`, [command("tar", psLiteral(option), psLiteral("x.tar"))]] as const),
        ...["t", "e", "b", "d", "h", "i", "rn", "unknown"].map(mode => [`7z ${mode} x.7z`, [command("7z", psLiteral(mode), psLiteral("x.7z"))]] as const),
        ...[["xcopy", "-s"], ["xcopy", "/exclude:s"], ["robocopy", "/se"], ["findstr", "/c:s"], ["xcopy", "/exclude:C:/lists/exclude.txt"],
          ["findstr", "/c:a/s"], ["findstr", "/d:C:/src"], ["xcopy", "/noclone"], ["xcopy", "/sparse"], ["xcopy", "/-sparse"], ["findstr", "/off"]].map(([name, option]) => [`${name} ${option}`, [command(name!, psLiteral(option!))]] as const),
        ["tar -xf x.tar", [command("tar", psParameter("xf"), psLiteral("x.tar"))]],
        ["7z l x.7z", [command("7z", psLiteral("l"), psLiteral("x.7z"))]],
        ["7z x x.7z", [command("7z", psLiteral("x"), psLiteral("x.7z"))]],
        ["Expand-Archive x.zip d", [command("Expand-Archive", psLiteral("x.zip"), psLiteral("d"))]],
        // Undecidable: the decision asks, and the host block does not refuse.
        ["tar $mode x.tar", [command("tar", psDynamic("$mode"), psLiteral("x.tar"))]],
        ["Compress-Archive src a.zip", [command("Compress-Archive", psLiteral("src"), psLiteral("a.zip"))]],
        // PowerShell 5.1 and 7 both parse `--%` as a literal followed by one literal holding the verbatim rest.
        ...[["robocopy", "a b /e"], ["xcopy", "a b /s"], ["findstr", "/s term src"]].map(([name, rest]) => [`${name} --% ${rest}`, [command(name!, psLiteral("--%"), psLiteral(rest!))]] as const),
      ] as const)("does not refuse %s as traversal", (_, commands) => {
        const summary = ast([...commands]);
        expect(validatePowerShellAst(summary)).toBeNull();
        expect(findPowerShellAstPathViolation(summary, process.cwd(), process.cwd(), [], false)?.reason).not.toBe(POWERSHELL_RECURSIVE_TRAVERSAL_REFUSAL);
      });
    });

    describe("awaited host script command", () => {
      const at = (source: string, text: string, from = 0): PowerShellValueArgument => {
        const start = source.indexOf(text, from);
        return { kind: "literal", text, value: text.slice(1, -1), start, end: start + text.length };
      };

      it("sets UTF-8 output, inserts the flag after the runtime extent with single spaces, and awaits the child", () => {
        const source = "$env:ELECTRON_RUN_AS_NODE='1'; & 'C:\\rt\\electron.exe' 'C:\\s\\édit.cjs'\n";
        const runtime = at(source, "'C:\\rt\\electron.exe'");
        expect(awaitedHostScriptCommand(source, { name: runtime.text, text: source.slice(31).trim(),
          arguments: [runtime, at(source, "'C:\\s\\édit.cjs'")] })).toBe(
          "[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false);" +
          "$env:ELECTRON_RUN_AS_NODE='1'; & 'C:\\rt\\electron.exe' --preserve-symlinks-main 'C:\\s\\édit.cjs'" +
          " | Microsoft.PowerShell.Core\\Out-Default; if ($null -eq $LASTEXITCODE) { exit 1 }; exit $LASTEXITCODE",
        );
      });

      it("uses the runtime element's extent, not an earlier textual match", () => {
        const source = "$env:ELECTRON_RUN_AS_NODE='1'; & 'rt' 'rt'";
        const first = at(source, "'rt'");
        expect(awaitedHostScriptCommand(source, { name: "rt", text: "& 'rt' 'rt'",
          arguments: [first, at(source, "'rt'", first.end)] })).toContain("& 'rt' --preserve-symlinks-main 'rt' |");
      });

      it("fails closed without a matching parser extent", () => {
        const source = "$env:ELECTRON_RUN_AS_NODE='1'; & 'rt' 'script'";
        const runtime = at(source, "'rt'");
        expect(awaitedHostScriptCommand(source, { name: "rt", text: "& 'rt' 'script'", arguments: [psLiteral("rt", "'rt'")] })).toBeNull();
        expect(awaitedHostScriptCommand(source, { name: "rt", text: "& 'rt' 'script'",
          arguments: [{ ...runtime, start: runtime.start! + 1, end: runtime.end! + 1 }] })).toBeNull();
      });
    });

    it("blocks process-detach aliases from the AST summary", () => {
      expect(validatePowerShellAst(ast([{ name: "saps" }]))).toContain("process detachment");
      expect(validatePowerShellAst(ast([{ name: "start" }]))).toContain("process detachment");
    });

    it("blocks New-PSDrive through its built-in aliases and module qualification in any case", () => {
      const drive = (name: string) => validatePowerShellAst(ast([{ name, arguments: [psLiteral(name), psLiteral("X"), psLiteral("FileSystem"), psLiteral("C:\\Windows")] }]));
      for (const name of ["New-PSDrive", "ndr", "NDR", "mount", "MOUNT", "Microsoft.PowerShell.Management\\New-PSDrive", "microsoft.powershell.management\\NDR"]) {
        expect(drive(name)).toBe("dynamic filesystem drive mapping is not allowed");
      }
    });

    it("strips a module qualifier before every gate, and an unknown module fails closed", () => {
      expect(validatePowerShellAst(ast([{ name: "Microsoft.PowerShell.Utility\\Invoke-Expression" }]))).toContain("Invoke-Expression");
      expect(validatePowerShellAst(ast([{ name: "Microsoft.PowerShell.Management\\Start-Process" }]))).toContain("process detachment");
      expect(validatePowerShellAst(ast([{ name: "Microsoft.PowerShell.Core\\Invoke-Command" }]))).toContain("remote command invocation");
      expect(validatePowerShellAst(ast([{ name: "Unknown.Module\\New-PSDrive" }]))).toBe("dynamic filesystem drive mapping is not allowed");
      expect(validatePowerShellAst(ast([{ name: "Microsoft.PowerShell.Management\\Remove-Item", arguments: [
        psLiteral("Microsoft.PowerShell.Management\\Remove-Item"), psLiteral("./x"), psParameter("Recurse"), psParameter("Force")] }]))).toContain("recursive");
      expect(validatePowerShellAst(ast([{ name: "Microsoft.PowerShell.Management\\Set-Content", arguments: [
        psLiteral("Microsoft.PowerShell.Management\\Set-Content"), psDynamic("($HOME + '/.ssh/id_rsa')"), psLiteral("x")] }]))).toContain("dynamic path argument");
    });

    it("leaves non-gated cmdlets and path invocations unchanged, qualified or not", () => {
      const content = (name: string) => validatePowerShellAst(ast([{ name, arguments: [psLiteral(name), psLiteral("./x")] }]));
      expect(content("Get-Content")).toBeNull();
      expect(content("Microsoft.PowerShell.Management\\Get-Content")).toBeNull();
      expect(content("Write-Output")).toBeNull();
      expect(content("Microsoft.PowerShell.Utility\\Write-Output")).toBeNull();
      expect(content(".\\tool.exe")).toBeNull();
      expect(content("C:\\tools\\tool.exe")).toBeNull();
    });

    it("classifies a module-qualified cmdlet's path effect like the bare cmdlet", () => {
      const outside = join(process.cwd(), "..", "outside-ps-qualifier");
      const violation = (name: string, ...rest: PowerShellArgument[]) =>
        findPowerShellAstPathViolation(ast([{ name, arguments: [psLiteral(name), ...rest] }]), process.cwd(), process.cwd(), [], false);
      expect(violation("Microsoft.PowerShell.Management\\Get-ChildItem", psLiteral(outside)))
        .toEqual(violation("Get-ChildItem", psLiteral(outside)));
      expect(violation("Microsoft.PowerShell.Management\\Set-Content", psLiteral(outside), psLiteral("x")))
        .toEqual(violation("Set-Content", psLiteral(outside), psLiteral("x")));
      expect(violation("Set-Content", psLiteral(outside), psLiteral("x"))).not.toBeNull();
    });

    it("keeps the unknown-command write effect for a cmdlet name qualified by a non-built-in module", () => {
      const outside = join(process.cwd(), "..", "outside-ps-qualifier");
      const violation = (name: string, ...rest: PowerShellArgument[]) =>
        findPowerShellAstPathViolation(ast([{ name, arguments: [psLiteral(name), ...rest] }]), process.cwd(), process.cwd(), [], false);
      expect(violation("Get-ChildItem", psLiteral(outside))).toBeNull();
      expect(violation("Microsoft.PowerShell.Management\\Get-ChildItem", psLiteral(outside))).toBeNull();
      const unknownWrite = violation("Evil-Command", psLiteral(outside));
      expect(unknownWrite).not.toBeNull();
      expect(violation("Evil.Module\\Get-ChildItem", psLiteral(outside))).toEqual(unknownWrite);
      expect(violation("Evil.Module\\gci", psLiteral(outside))).toEqual(unknownWrite);
      expect(validatePowerShellAst(ast([{ name: "Evil.Module\\New-PSDrive" }]))).toBe("dynamic filesystem drive mapping is not allowed");
    });

    it.each([
      ["icm", "remote command invocation"],
      ["sajb", "background jobs"],
      ["gwmi", "WMI command invocation"],
      ["iwmi", "WMI command invocation"],
      ["sal", "alias mutation"],
      ["nal", "alias mutation"],
      ["rvpa", "dynamic path resolution"],
      ["cvpa", "dynamic path resolution"],
      ["icim", "CIM command invocation"],
      ["ICM", "remote command invocation"],
      ["Microsoft.PowerShell.Utility\\sal", "alias mutation"],
    ])("blocks the built-in alias %s of a gated cmdlet", (name, reason) => {
      expect(validatePowerShellAst(ast([{ name }]))).toContain(reason);
    });

    it.each([
      "powershell", "powershell.exe", "pwsh", "pwsh.exe", "PWSH.EXE",
      "C:\\Program Files\\PowerShell\\7\\pwsh.exe",
      "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
      "/usr/local/bin/pwsh",
      "pwsh-preview", "powershell.exe.", "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe. .", "pwsh. ",
    ])("blocks the nested shell spelling %s", (name) => {
      expect(validatePowerShellAst(ast([{ name }]))).toBe("nested PowerShell shells are not allowed");
    });

    it("gives the same answer as Bash for the programs its check refuses", () => {
      const check = (name: string, args: PowerShellArgument[] = [], piped = false) => validatePowerShellAst({
        errors: [], redirections: [], unsupported: [], members: [], commands: [{ name, text: name, arguments: [psLiteral(name), ...args], ...(piped ? { piped: true as const } : {}) }],
      });
      for (const name of ["sudo", "SUDO.exe", "su", "doas", "C:\\Windows\\System32\\sudo.exe"]) expect(check(name, [psLiteral("ls")]), name).toBe("raising rights is not allowed");
      for (const name of ["sh", "bash", "bash.exe", "zsh"]) {
        expect(check(name, [], true), name).toBe("running text from a pipe is not allowed");
        expect(check(name, [psParameter("c"), psLiteral("cat")], true), name).toBeNull();
        expect(check(name, [psLiteral("run.sh")]), name).toBeNull();
      }
    });

    it("gates the Get- spelling PowerShell retries for a bare unresolved name", () => {
      expect(validatePowerShellAst(ast([{ name: "WmiObject", arguments: [psLiteral("WmiObject"), psLiteral("Win32_Process")] }])))
        .toBe("WMI command invocation is not allowed");
      expect(confined(ast([{ name: "ChildItem", arguments: [psLiteral("ChildItem"), psLiteral("x"), psParameter("Recurse")] }])))
        .toContain("recursive shell filesystem traversal");
      expect(validatePowerShellAst(ast([{ name: "Item", arguments: [psLiteral("Item"), psDynamic("($HOME + '/.ssh')")] }])))
        .toContain("dynamic path argument");
      const outside = join(process.cwd(), "..", "outside-ps-qualifier");
      const violation = (name: string) =>
        findPowerShellAstPathViolation(ast([{ name, arguments: [psLiteral(name), psLiteral(outside)] }]), process.cwd(), process.cwd(), [], false);
      expect(violation("Get-ChildItem")).toBeNull();
      expect(violation("ChildItem")).not.toBeNull();
      expect(violation("ChildItem")).toEqual(violation("Evil-Command"));
    });

    it.each(["Import-Alias", "ipal", "IPAL", "Microsoft.PowerShell.Utility\\Import-Alias"])("blocks alias import through %s", (name) => {
      expect(validatePowerShellAst(ast([{ name, arguments: [psLiteral(name), psLiteral("./aliases.csv")] }]))).toBe("alias mutation is not allowed");
    });

    it.each(["Import-Module", "ipmo", "Remove-Module", "rmo", "Microsoft.PowerShell.Core\\ipmo", "chdir", "cd", "sl"])(
      "refuses command-identity or location change through %s in the same invocation", (name) => {
        const violation = findPowerShellAstPathViolation(ast([{ name, arguments: [psLiteral(name), psLiteral("./x")] }]),
          process.cwd(), process.cwd(), [], false);
        expect(violation?.reason).toContain("location or command-identity changes");
      });

    it("fails closed when the parser reports syntax errors or dynamic dispatch", () => {
      expect(validatePowerShellAst(ast([], ["Unexpected token"]))).toContain("parse error");
      expect(validatePowerShellAst(ast([{ name: null, text: "& ($x)" }]))).toContain("dynamic command");
    });

    it("uses the AST parser result before spawn", async () => {
      const parser = async (): Promise<PowerShellAstSummary> => ast([{ name: "Start-Process" }]);
      await expect(validatePowerShellCommand("Start-Process calc", parser)).resolves.toContain(
        "process detachment",
      );
    });

    it("rejects cwd outside the sandbox before spawn", async () => {
      const result = await new PowerShellTool().execute(
        { command: "Get-ChildItem", cwd: "/etc", timeoutSeconds: 5 },
        ctx(),
      );

      expect(result.isError).toBe(true);
      expect(result.output).toContain("Sandbox:");
    });

    it("rejects sensitive cwd even when it is inside the sandbox boundary", async () => {
      const root = mkdtempSync(join(tmpdir(), "ave-pwsh-sensitive-cwd-"));
      const sensitive = join(root, ".ave", "secrets");
      mkdirSync(sensitive, { recursive: true });
      try {
        const result = await new PowerShellTool().execute(
          { command: "Get-ChildItem", cwd: sensitive, timeoutSeconds: 5 },
          ctx(root),
        );

        expect(result.isError).toBe(true);
        expect(result.output).toContain("Sensitive path:");
      } finally {
        await cleanupTmpDir(root);
      }
    });

    it.each([".ssh/id_rsa", ".env"])("leaves admitted native literal secret operand %s to the pipeline", async (operand) => {
      const root = mkdtempSync(join(tmpdir(), "ave-pwsh-sensitive-"));
      try {
        const summary = ast([{ name: "Get-Content", arguments: [psLiteral("Get-Content"), psLiteral(operand)] }]);
        expect(findPowerShellAstPathViolation(summary, root, root, [], false)).toBeNull();
      } finally { await cleanupTmpDir(root); }
    });

    it("reads a wildcard in a written folder as files of that folder, and as a blocked name it finds there", async () => {
      const root = realpathSync(mkdtempSync(join(tmpdir(), "ave-pwsh-wildcard-")));
      const check = (name: string, operand: string) => findPowerShellAstPathViolation(ast([{ name, arguments: [psLiteral(name), psLiteral(operand)] }]), root, root, [], false);
      try {
        mkdirSync(join(root, "etc"));
        writeFileSync(join(root, "etc", "shadow"), "made-up");
        writeFileSync(join(root, ".env"), "made-up");
        for (const [name, operand] of [["Get-ChildItem", "*.txt"], ["Get-Content", "data/*.csv"], ["Get-Content", "etc/pass*"], ["Remove-Item", "*.txt"], ["Set-Content", "data/*.csv"]] as const) expect([operand, check(name, operand)]).toEqual([operand, null]);
        expect(check("Get-Content", "etc/shado*")?.kind).toBe("sensitive-path");
        for (const [name, operand] of [["Get-Content", "*/a.csv"], ["Remove-Item", "*/a.txt"], ["Get-Content", "~/*.txt"]] as const) {
          expect([operand, check(name, operand)?.reason]).toEqual([operand, expect.stringContaining("home or wildcard path")]);
        }
        const secrets = (command: string) => inspectPowerShellPermissionPaths(command, root).paths.filter((path) => path.secret !== null).length;
        expect(secrets("Get-Content *")).toBe(1);
        expect(secrets("Get-Content *.csv")).toBe(0);
        mkdirSync(join(root, "certs"));
        writeFileSync(join(root, "certs", "server.pem"), "-----BEGIN PRIVATE KEY-----\nmade-up\n-----END PRIVATE KEY-----\n");
        expect([secrets("Get-Content certs/server.pem"), secrets("Get-Content certs/*"), secrets("Get-Content certs/*.txt")]).toEqual([1, 1, 0]);
        // A junction needs no right on Windows, so the link names a folder.
        mkdirSync(join(root, ".ssh"));
        symlinkSync(join(root, ".ssh"), join(root, "lnk-keys"), "junction");
        symlinkSync(join(root, "etc"), join(root, "lnk-etc"), "junction");
        expect([secrets("Get-ChildItem lnk-keys"), secrets("Get-ChildItem lnk-k*"), secrets("Get-ChildItem lnk-e*")]).toEqual([1, 1, 0]);
        symlinkSync(join(root, "nowhere"), join(root, "dead-link"), "junction");
        expect(["Get-ChildItem", "Remove-Item", "Move-Item"].map((name) => check(name, "dead*"))).toEqual([null, null, null]);
        expect(check("Set-Content", "dead*")).not.toBeNull();
        mkdirSync(join(root, ".git"));
        const removed = (command: string) => inspectPowerShellPermissionPaths(command, root);
        expect(removed("Remove-Item *.txt").paths.some((path) => path.protectedControl)).toBe(false);
        expect(removed("Remove-Item *").paths.some((path) => path.protectedControl && path.deleteIntent)).toBe(true);
        expect(removed("Remove-Item *.txt").unknownProtectedWrite).toBeDefined();
      } finally { await cleanupTmpDir(root); }
    });

    it("refuses a native dynamic HOME operand as a home path", () => {
      const summary = ast([{ name: "Get-Content", arguments: [psLiteral("Get-Content"), psDynamic("$HOME/.ssh/id_rsa")] }]);
      expect(findPowerShellAstPathViolation(summary, process.cwd(), process.cwd(), [], false)?.reason).toContain("home or wildcard path");
    });

    it.each(["~example/Documents/file.txt", "~example"])("declines native unresolved home operand %s", (operand) => {
      const summary = ast([{ name: "Get-Content", arguments: [psLiteral("Get-Content"), psLiteral(operand)] }]);
      expect(findPowerShellAstPathViolation(summary, process.cwd(), process.cwd(), [], false)?.reason).toContain("home or wildcard path");
    });

    it("keeps method execution unsupported while native process tests exercise lifetime separately", () => {
      expect(validatePowerShellAst({ ...ast([]), unsupported: ["InvokeMemberExpressionAst"] })).toContain("unsupported PowerShell execution state");
    });
  });
});

describe("powershell installation resolution", () => {
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

  it.each([
    { executable: "/opt/microsoft/powershell/7/pwsh", kind: "pwsh" },
    { executable: String.raw`C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe`, kind: "windows-powershell" },
  ] as const)("uses only the verified absolute image: $kind", (installation) => {
    const proof = vi.spyOn(powerShellExecutable, "resolveTrustedPowerShellExecutable").mockReturnValue(installation);
    vi.stubEnv("PATH", "/agent-controlled/bin");
    expect(resolvePowerShellExecutable()).toBe(installation.executable);
    expect(proof).toHaveBeenCalledOnce();
  });

  it("refuses a missing installation proof rather than using PATH", () => {
    vi.spyOn(powerShellExecutable, "resolveTrustedPowerShellExecutable").mockReturnValue(null);
    vi.stubEnv("PATH", "/agent-controlled/bin");
    expect(() => resolvePowerShellExecutable()).toThrow("Trusted PowerShell installation is unavailable");
  });
});

describe("background shells", () => {
  /** A made-up child has no tree, so Windows would start taskkill for nobody; the direct kill is what is asked about here. */
  function withoutTaskkill(onTestFinished: (restore: () => void) => void): void {
    const host = process.platform;
    setProcessPlatform("linux");
    onTestFinished(() => { setProcessPlatform(host); });
  }

  function fakeChild(): {
    child: import("node:child_process").ChildProcess;
    stdout: EventEmitter;
    stderr: EventEmitter;
    kill: ReturnType<typeof vi.fn>;
    emitClose: (code: number | null) => void;
    emitError: (message: string) => void;
  } {
    const stdout = new EventEmitter();
    const stderr = new EventEmitter();
    const emitter = new EventEmitter() as unknown as import("node:child_process").ChildProcess;
    const kill = vi.fn(() => true);
    Object.assign(emitter, { pid: MADE_UP_PID, stdout, stderr, kill, exitCode: null });
    return {
      child: emitter,
      stdout,
      stderr,
      kill,
      emitClose: (code) => emitter.emit("close", code),
      emitError: (message) => emitter.emit("error", new Error(message)),
    };
  }

  const ctx = (sessionId: string) => ({ metadata: { sessionId } }) as never;

  beforeEach(() => {
    backgroundShellManager._resetForTest();
    __resetManagedChildProcessesForTest();
  });

  describe("backgroundShellManager", () => {
    it("registers a shell and reads its incremental output", () => {
      const f = fakeChild();
      const id = backgroundShellManager.register({
        sessionId: "s1",
        command: "npm run dev",
        child: f.child,
        startedAt: "t0",
      });
      expect(id).toMatch(/[0-9a-f-]{36}/);
      expect(backgroundShellManager._size()).toBe(1);

      f.stdout.emit("data", Buffer.from("hello "));
      f.stderr.emit("data", Buffer.from("warn"));
      const first = backgroundShellManager.read("s1", id);
      expect(first?.output).toBe("hello warn");
      expect(first?.status).toBe("running");

      f.stdout.emit("data", Buffer.from("!"));
      const second = backgroundShellManager.read("s1", id);
      expect(second?.output).toBe("!");
    });

    it("transitions to exited with the exit code on close", () => {
      const f = fakeChild();
      const id = backgroundShellManager.register({ sessionId: "s1", command: "x", child: f.child, startedAt: "t" });
      f.emitClose(0);
      const r = backgroundShellManager.read("s1", id);
      expect(r?.status).toBe("exited");
      expect(r?.exitCode).toBe(0);
    });

    it("transitions to failed on spawn error and captures the message", () => {
      const f = fakeChild();
      const id = backgroundShellManager.register({ sessionId: "s1", command: "x", child: f.child, startedAt: "t" });
      f.emitError("ENOENT");
      const r = backgroundShellManager.read("s1", id);
      expect(r?.status).toBe("failed");
      expect(r?.output).toContain("ENOENT");
    });

    it("kill terminates the process tree and marks the shell killed", async ({ onTestFinished }) => {
      withoutTaskkill(onTestFinished);
      const f = fakeChild();
      const id = backgroundShellManager.register({ sessionId: "s1", command: "x", child: f.child, startedAt: "t" });
      const r = backgroundShellManager.kill("s1", id);
      await vi.waitFor(() => { expect(f.kill).toHaveBeenCalledWith("SIGKILL"); });
      expect(r?.status).toBe("killed");
    });

    it("scopes read/kill to the owning session", () => {
      const f = fakeChild();
      const id = backgroundShellManager.register({ sessionId: "s1", command: "x", child: f.child, startedAt: "t" });
      expect(backgroundShellManager.read("s2", id)).toBeUndefined();
      expect(backgroundShellManager.kill("s2", id)).toBeUndefined();
      expect(f.kill).not.toHaveBeenCalled();
      expect(backgroundShellManager.read("s1", id)).toBeDefined();
    });

    it("caps retained output and reports subsequent output after the tail fills", () => {
      const f = fakeChild();
      const id = backgroundShellManager.register({ sessionId: "s1", command: "x", child: f.child, startedAt: "t" });
      f.stdout.emit("data", Buffer.from("a".repeat(MAX_OUTPUT_CHARS + 500)));
      const r = backgroundShellManager.read("s1", id);
      expect(r?.truncated).toBe(true);
      expect(r?.skipped).toBe(500);
      expect(r?.output.length).toBe(MAX_OUTPUT_CHARS);
      f.stdout.emit("data", Buffer.from("more"));
      expect(backgroundShellManager.read("s1", id)).toMatchObject({ output: "more", truncated: true });
    });

    it("copies the foreground tail at registration without sharing future writes or losing its cursor", () => {
      const foreground = new ShellOutputTail("a".repeat(MAX_OUTPUT_CHARS));
      foreground.append("😀");
      foreground.append("끝");
      const id = backgroundShellManager.register({
        sessionId: "s1", command: "x", child: fakeChild().child, startedAt: "t", initialOutput: foreground,
      });
      foreground.append("foreground");
      backgroundShellManager.appendOutput("s1", id, "back");
      expect(backgroundShellManager.read("s1", id)).toMatchObject({
        output: `${"a".repeat(MAX_OUTPUT_CHARS - 7)}😀끝back`, skipped: 7, truncated: true,
      });
      expect(foreground.start).toBe(13);
      expect(foreground.read()).toBe(`${"a".repeat(MAX_OUTPUT_CHARS - 13)}😀끝foreground`);
      backgroundShellManager.appendOutput("s1", id, "!");
      expect(backgroundShellManager.read("s1", id)?.output).toBe("!");
    });

    it("keeps the handoff cursor through partial Unicode eviction, task previews and repeated reads", () => {
      const f = fakeChild();
      const id = backgroundShellManager.register({
        sessionId: "s1", command: "x", child: f.child, startedAt: "t",
        initialOutput: `😀${"a".repeat(MAX_OUTPUT_CHARS - 2)}`, initialOutputStart: 77, initialOutputTruncated: true,
      });
      backgroundShellManager.appendOutput("s1", id, "b");
      expect(backgroundShellManager.list("s1", "other")[0]).toMatchObject({ output: "", hasOutput: true, outputTruncated: true });
      expect(backgroundShellManager.list("s1", id)[0]?.output.endsWith("b")).toBe(true);
      expect(backgroundShellManager.read("s1", id)).toMatchObject({
        output: `${"a".repeat(MAX_OUTPUT_CHARS - 2)}b`, skipped: 79, truncated: true,
      });
      for (let i = 0; i < 24; i++) {
        const stdout = "가".repeat(4095) + i;
        const stderr = "🦉\r\n";
        backgroundShellManager.appendOutput("s1", id, stdout);
        backgroundShellManager.appendOutput("s1", id, stderr);
        expect(backgroundShellManager.read("s1", id)?.output).toBe(stdout + stderr);
        expect(backgroundShellManager.read("s1", id)?.output).toBe("");
      }
      backgroundShellManager.appendOutput("s1", id, "z".repeat(MAX_OUTPUT_CHARS + 1));
      expect(backgroundShellManager.read("s1", id)).toMatchObject({ output: "z".repeat(MAX_OUTPUT_CHARS), skipped: 1 });
    });

    it("cuts a surrogate split between writes and wakes a reader at the absolute end of the retained tail", async () => {
      const f = fakeChild();
      const id = backgroundShellManager.register({
        sessionId: "s1", command: "x", child: f.child, startedAt: "t",
        initialOutput: `${"a".repeat(4095)}\uD83D`,
      });
      backgroundShellManager.appendOutput("s1", id, `\uDE00${"b".repeat(MAX_OUTPUT_CHARS - 1)}`);
      expect(backgroundShellManager.read("s1", id)).toMatchObject({
        output: "b".repeat(MAX_OUTPUT_CHARS - 1), skipped: 4097, truncated: true,
      });
      const pending = backgroundShellManager.waitForOutput("s1", id, 1000);
      backgroundShellManager.appendOutput("s1", id, "끝");
      await pending;
      expect(backgroundShellManager.read("s1", id)?.output).toBe("끝");
    });

    it("disposeSession kills running shells of that session only", async ({ onTestFinished }) => {
      withoutTaskkill(onTestFinished);
      const a = fakeChild();
      const b = fakeChild();
      backgroundShellManager.register({ sessionId: "s1", command: "a", child: a.child, startedAt: "t" });
      backgroundShellManager.register({ sessionId: "s2", command: "b", child: b.child, startedAt: "t" });
      const disposed = backgroundShellManager.disposeSession("s1");
      expect(disposed).toBe(1);
      await vi.waitFor(() => { expect(a.kill).toHaveBeenCalledWith("SIGKILL"); });
      expect(b.kill).not.toHaveBeenCalled();
      expect(backgroundShellManager._size()).toBe(1);
    });

    it("evicts a session's fully-read finished shell when a new one is registered", () => {
      const a = fakeChild();
      const idA = backgroundShellManager.register({ sessionId: "s1", command: "a", child: a.child, startedAt: "t" });
      a.stdout.emit("data", Buffer.from("done"));
      a.emitClose(0);
      expect(backgroundShellManager.read("s1", idA)?.output).toBe("done");
      const b = fakeChild();
      backgroundShellManager.register({ sessionId: "s1", command: "b", child: b.child, startedAt: "t" });
      expect(backgroundShellManager.read("s1", idA)).toBeUndefined();
      expect(backgroundShellManager._size()).toBe(1);
    });

    it("preserves a finished shell whose output was never read", () => {
      const a = fakeChild();
      const idA = backgroundShellManager.register({ sessionId: "s1", command: "a", child: a.child, startedAt: "t" });
      a.stdout.emit("data", Buffer.from("unread"));
      a.emitClose(0);
      const b = fakeChild();
      backgroundShellManager.register({ sessionId: "s1", command: "b", child: b.child, startedAt: "t" });
      expect(backgroundShellManager.read("s1", idA)?.output).toBe("unread");
    });
  });

  describe("bash_output / bash_kill tools", () => {
    it("bash_output returns the shell's output for the owning session", async () => {
      const f = fakeChild();
      const id = backgroundShellManager.register({ sessionId: "s1", command: "tail -f log", child: f.child, startedAt: "t" });
      f.stdout.emit("data", Buffer.from("line1\n"));
      const tool = createBashOutputTool();
      const res = await tool.execute({ shellId: id }, ctx("s1"));
      expect(res.isError).toBe(false);
      const parsed = JSON.parse(res.output);
      expect(parsed).toMatchObject({ shellId: id, status: "running" });
      expect(parsed.output).toBe("line1\n");
    });

    it("bash_output rejects a shell from another session (not found)", async () => {
      const f = fakeChild();
      const id = backgroundShellManager.register({ sessionId: "s1", command: "x", child: f.child, startedAt: "t" });
      const tool = createBashOutputTool();
      const res = await tool.execute({ shellId: id }, ctx("other"));
      expect(res.isError).toBe(true);
      expect(res.output).toContain("no background shell");
    });

    it("bash_output requires a shellId", async () => {
      const tool = createBashOutputTool();
      const res = await tool.execute({}, ctx("s1"));
      expect(res.isError).toBe(true);
    });

    it("bash_kill terminates the owning session's shell", async ({ onTestFinished }) => {
      withoutTaskkill(onTestFinished);
      const f = fakeChild();
      const id = backgroundShellManager.register({ sessionId: "s1", command: "x", child: f.child, startedAt: "t" });
      const tool = createBashKillTool();
      const res = await tool.execute({ shellId: id }, ctx("s1"));
      expect(res.isError).toBe(false);
      await vi.waitFor(() => { expect(f.kill).toHaveBeenCalledWith("SIGKILL"); });
      expect(JSON.parse(res.output).status).toBe("killed");
    });

    it("bash_kill will not kill another session's shell", async () => {
      const f = fakeChild();
      const id = backgroundShellManager.register({ sessionId: "s1", command: "x", child: f.child, startedAt: "t" });
      const tool = createBashKillTool();
      const res = await tool.execute({ shellId: id }, ctx("attacker"));
      expect(res.isError).toBe(true);
      expect(f.kill).not.toHaveBeenCalled();
    });
  });
});
