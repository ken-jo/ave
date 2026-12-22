import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { withSourceHostResources } from "../../__tests__/support/source-host-resources.js";
import { powerShellMxcCommandLine } from "../../permissions/mxc-windows.js";
import { WIN32_POWERSHELL_UTF8_CONSOLE } from "../../shared/powershell-startup-policy.js";
import { WriteFileTool } from "../file-tools.js";
import { containedPowerShellAstParser, normalizePowerShellAstSummary, POWER_SHELL_AST_PARSER } from "../powershell-ast.js";
import { POWERSHELL_EGRESS_PROXY_PRELUDE, POWERSHELL_HOST_MODULE_PRELUDE, POWERSHELL_MODULE_PRELUDE, preparePowerShellLaunch } from "../powershell-launch.js";
import { writePowerShellParserText } from "../powershell-parser-response.js";
import { buildSafeChildEnv } from "../safe-env.js";

const powerShell = join(process.env.SystemRoot ?? String.raw`C:\Windows`, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");

function runHostPowerShell(command: string, input?: string, home?: string): Buffer {
  const launch = preparePowerShellLaunch(command, buildSafeChildEnv(), undefined, { hostShell: true });
  try {
    const result = spawnSync(powerShell, launch.args, {
      env: { ...launch.env, ...(home === undefined ? {} : { USERPROFILE: home }) }, windowsHide: true, timeout: 60_000,
      ...(input === undefined ? { stdio: ["ignore", "pipe", "pipe"] } : { input: Buffer.from(input, "utf8") }),
    });
    expect(result.status, result.stderr.toString("utf8")).toBe(0);
    return result.stdout;
  } finally {
    launch.cleanup();
  }
}

function runContainedParser(command: string): Buffer {
  const home = mkdtempSync(join(tmpdir(), "ave-parser-home-"));
  try {
    writePowerShellParserText(home, command);
    return runHostPowerShell(containedPowerShellAstParser(), undefined, home);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

describe.runIf(process.platform === "win32")("Windows PowerShell host UTF-8 contract", () => {
  withSourceHostResources();

  it("parses non-ASCII literals from stdin and returns them intact", () => {
    const command = String.raw`New-Item -ItemType Directory -Path '.\사진 정리'`;
    const stdout = runHostPowerShell(POWER_SHELL_AST_PARSER, command);
    const ast = normalizePowerShellAstSummary(JSON.parse(stdout.toString("utf8")));
    expect(ast.errors).toEqual([]);
    expect(ast.commands[0]?.text).toBe(command);
    expect(ast.commands[0]?.arguments.at(-1)).toMatchObject({ kind: "literal", value: String.raw`.\사진 정리` });
  });

  it("keeps a leading byte-order mark as command text on both parser inputs", () => {
    const command = "\uFEFF#;Remove-Item x";
    for (const stdout of [runHostPowerShell(POWER_SHELL_AST_PARSER, command), runContainedParser(command)]) {
      const ast = normalizePowerShellAstSummary(JSON.parse(stdout.toString("utf8")));
      expect(ast.commands.map(({ name }) => name)).toContain("Remove-Item");
    }
  });

  it("runs a non-ASCII script the file tool wrote with a leading byte-order mark", async () => {
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), "ave-script-file-")));
    try {
      const written = await new WriteFileTool().execute({ path: "report.ps1", content: "\uFEFFWrite-Output '사진 정리'" },
        { cwd, extraAllowedDirectories: [], metadata: { sessionId: "script-file" } });
      expect(written.isError, written.output).toBe(false);
      expect(runHostPowerShell(`& '${join(cwd, "report.ps1")}'`).toString("utf8").trim()).toBe("사진 정리");
    } finally { rmSync(cwd, { recursive: true, force: true }); }
  });

  it.each([1_500, 40_000])("reads a text of %i characters the same way on both parser inputs", (length) => {
    const command = "Write-Output '사진 😀'\r\n".repeat(length).slice(0, length);
    expect(runContainedParser(command).equals(runHostPowerShell(POWER_SHELL_AST_PARSER, command))).toBe(true);
  });

  it.each([
    ["Write-Output '한글 출력'", "한글 출력"],
    ["cmd /c echo 한글", "한글"],
  ])("returns UTF-8 output from %s", (command, expected) => {
    const stdout = runHostPowerShell(command);
    expect(stdout.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]))).toBe(false);
    expect(stdout.toString("utf8").replace(/\r?\n$/u, "")).toBe(expected);
  });
});

describe("Windows PowerShell UTF-8 console prelude", () => {
  const originalPlatform = process.platform;
  const occurrences = (text: string) => text.split(WIN32_POWERSHELL_UTF8_CONSOLE).length - 1;

  function onWindows<T>(run: () => T): T {
    Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
    try { return run(); } finally { Object.defineProperty(process, "platform", { configurable: true, value: originalPlatform }); }
  }

  it("sets only .NET console state before the module prelude", () => {
    expect(WIN32_POWERSHELL_UTF8_CONSOLE).toBe("[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); $OutputEncoding = [Console]::OutputEncoding;\n");
  });

  it("starts a host launch with the prelude once, ahead of module initialization", () => {
    const launch = onWindows(() => preparePowerShellLaunch("Get-Date", {}, undefined, { hostShell: true }));
    expect(launch.args.at(-1)).toBe(`${WIN32_POWERSHELL_UTF8_CONSOLE}${POWERSHELL_HOST_MODULE_PRELUDE}Get-Date`);
  });

  it("starts a contained parser launch with the same prelude once and its input read from its HOME", () => {
    const parser = containedPowerShellAstParser();
    const launch = onWindows(() => preparePowerShellLaunch(parser, {}));
    const line = powerShellMxcCommandLine("C:\\Windows", launch.args.at(-1) ?? "", String.raw`C:\example\alice`);
    const script = Buffer.from(line.split(" ").at(-1) ?? "", "base64").toString("utf16le");
    expect(script.startsWith(WIN32_POWERSHELL_UTF8_CONSOLE)).toBe(true);
    expect(occurrences(script)).toBe(1);
    expect(script.endsWith(POWERSHELL_MODULE_PRELUDE + POWERSHELL_EGRESS_PROXY_PRELUDE + parser)).toBe(true);
    expect(parser).toContain('ReadAllBytes("$env:USERPROFILE\\command.txt")');
    expect(parser).not.toContain("OpenStandardInput");
    expect(parser).not.toContain("[Console]::In");
    expect(parser.replace(/\$cmd = [^\n]*/u, "")).toBe(POWER_SHELL_AST_PARSER.replace(/\$cmd = [^\n]*/u, ""));
  });
});
