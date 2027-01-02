import { withSourceHostResources } from "../../__tests__/support/source-host-resources.js";
import { getHostShellExecutionPlan } from "../../permissions/sandbox-capability.js";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("node:child_process", { spy: true });

vi.mock("../../permissions/os-sandbox.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../permissions/os-sandbox.js")>(),
  getDefaultSensitiveReadDenyPaths: () => [],
  getDefaultSensitiveWriteDenyEntries: () => [],
}));

import * as shellResolver from "../../lib/shell-resolver.js";
import * as windowsJobLauncher from "../../main/windows-job-launcher.js";
import * as childProcess from "node:child_process";
import { BashTool, backgroundShellManager, spawnWithSandbox } from "../shell-tools.js";
import { prepareSandboxFixture } from "./support/prepared-shell.js";
import { preparedShellCommand } from "../prepared-shell-invocation.js";
import { existsSync } from "node:fs";

const COMMAND = 'values=(alpha beta); read -r value <<< "${values[1]}"; printf "%s" "$value"';
const context = () => ({ hostShellExecutionPlan: getHostShellExecutionPlan(), cwd: process.cwd(), extraAllowedDirectories: [], metadata: { sessionId: "bash-dialect" } });

afterEach(() => {
  backgroundShellManager.disposeSession("bash-dialect");
  vi.restoreAllMocks();
});

withSourceHostResources();

describe("Bash dialect across execution paths", () => {
  it("executes arrays and here-strings in the foreground", async () => {
    const result = await new BashTool().execute({ command: COMMAND }, context());
    expect(result.isError).toBe(false);
    expect(result.output).toBe("beta");
  });

  it("executes arrays and here-strings in the background", async () => {
    const result = await new BashTool().execute({ command: COMMAND, run_in_background: true }, context());
    expect(result.isError).toBe(false);
    const { shellId } = JSON.parse(result.output) as { shellId: string };
    let output = "";
    await vi.waitFor(() => {
      const state = backgroundShellManager.read("bash-dialect", shellId);
      output += state?.output ?? "";
      expect(state?.status).toBe("exited");
      expect(state?.exitCode).toBe(0);
    });
    expect(output).toBe("beta");
  });

  it("fails before spawning when Bash is unavailable", async () => {
    vi.spyOn(shellResolver, "resolveShell").mockImplementationOnce(() => {
      throw new shellResolver.ShellMismatchError("The bash tool requires Bash.");
    });
    const spawn = vi.mocked(childProcess.spawn);
    spawn.mockClear();
    const result = await new BashTool().execute({ command: COMMAND }, context());
    expect(result.isError).toBe(true);
    expect(result.output).toContain("requires Bash");
    expect(spawn).not.toHaveBeenCalled();
  });

  it.skipIf(process.platform !== "win32").each(["wsl", "unknown"] as const)("rejects %s background execution before creating a handle", async (windowsFlavor) => {
    const spawn = vi.spyOn(windowsJobLauncher, "spawnWindowsJobProcess");
    // Stub the full interpreter service; relabeling a native binary probes the wrong path dialect.
    vi.spyOn(shellResolver, "resolveShell").mockReturnValue({
      cmd: `C:\\synthetic-${windowsFlavor}\\bash.exe`,
      shellArgs: script => ["-c", script],
      windowsFlavor,
    });
    vi.spyOn(shellResolver, "getBashCapabilities").mockReturnValue({
      unicodeEscapes: false, prefixAssignmentRhs: "incoming",
    });
    const result = await new BashTool().execute({ command: "printf unexpected", run_in_background: true }, context());
    expect(result.isError).toBe(true);
    expect(result.metadata?.backgroundUnavailable).toBe(true);
    expect(result.metadata?.backgrounded).toBeUndefined();
    expect(result.output).toContain("this command was not started");
    expect(spawn).not.toHaveBeenCalled();
  });

  it.skipIf(process.platform === "win32")("releases prepared Bash resources if the POSIX container route is unavailable", async () => {
    const prepared = prepareSandboxFixture(COMMAND, context().cwd);
    const home = preparedShellCommand(prepared).homePath;
    if (home === undefined) throw new Error("Expected a prepared sandbox HOME");
    expect(existsSync(home)).toBe(true);
    const result = await spawnWithSandbox(COMMAND, context().cwd, [context().cwd], 15, prepared, undefined, undefined);
    expect(result).toMatchObject({ isError: true, metadata: { isolation: "unavailable" } });
    expect(existsSync(home)).toBe(false);
  });
});
