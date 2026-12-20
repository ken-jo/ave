import { EventEmitter } from "node:events";
import { mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  spawn: vi.fn(),
  executable: "",
  reply: (_command: string): { output: string; code: number } => ({ output: "", code: 0 }),
}));

vi.mock("node:child_process", async (original) => ({ ...await original<typeof import("node:child_process")>(), spawn: mocks.spawn }));
vi.mock("../../shared/powershell-startup-policy.js", async (original) => ({
  ...await original<typeof import("../../shared/powershell-startup-policy.js")>(),
  isPowerShellStartupPinned: () => true,
}));
vi.mock("../powershell-launch.js", async (original) => ({
  ...await original<typeof import("../powershell-launch.js")>(),
  preparePowerShellLaunch: (command: string, env: Readonly<Record<string, string>>) => ({ args: ["-Command", command], env: { ...env }, cleanup: () => {} }),
}));
vi.mock("../../shared/powershell-executable.js", async (original) => ({
  ...await original<typeof import("../../shared/powershell-executable.js")>(),
  resolveTrustedPowerShellExecutable: () => ({ executable: mocks.executable, kind: "pwsh" }),
}));

const { validatePowerShellCommandStructure } = await import("../shell-tools.js");

const root = mkdtempSync(join(tmpdir(), "ave-powershell-parse-cache-"));
const summary = (name: string, errors: string[] = []) => JSON.stringify({
  errors, commands: [{ name, text: name, arguments: [] }], redirections: [], unsupported: [], members: [],
});

function parserChild(command: string) {
  const child = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough(), pid: 4242,
    kill: vi.fn(), exitCode: null as number | null,
  });
  child.stdin.on("finish", () => {
    const { output, code } = mocks.reply(command);
    child.stdout.end(output);
    child.stderr.end();
    setImmediate(() => { child.exitCode = code; child.emit("exit", code, null); child.emit("close", code, null); });
  });
  return child;
}

describe("host PowerShell parser results", () => {
  beforeEach(() => {
    mocks.spawn.mockReset();
    mocks.spawn.mockImplementation((_file: string, args: string[]) => parserChild(args.at(-1) ?? ""));
    mocks.reply = () => ({ output: summary("Get-ChildItem"), code: 0 });
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it("parses a repeated command once for the same parser image and again after the image changes", async () => {
    mocks.executable = join(root, "pwsh-a.exe");
    writeFileSync(mocks.executable, "parser image one");
    const command = "Get-ChildItem -LiteralPath . -Name";
    await expect(validatePowerShellCommandStructure(command)).resolves.toBeNull();
    await expect(validatePowerShellCommandStructure(command)).resolves.toBeNull();
    expect(mocks.spawn).toHaveBeenCalledOnce();

    await expect(validatePowerShellCommandStructure(`${command} -Force`)).resolves.toBeNull();
    expect(mocks.spawn).toHaveBeenCalledTimes(2);

    // A different file at the same path, with the same size.
    writeFileSync(join(root, "replacement.exe"), "parser image two");
    renameSync(join(root, "replacement.exe"), mocks.executable);
    mocks.reply = () => ({ output: summary("Get-ChildItem", ["from the replaced parser"]), code: 0 });
    await expect(validatePowerShellCommandStructure(command)).resolves.toBe("parse error: from the replaced parser");
    expect(mocks.spawn).toHaveBeenCalledTimes(3);
  });

  it("never keeps a failed parse", async () => {
    mocks.executable = join(root, "pwsh-b.exe");
    writeFileSync(mocks.executable, "parser image");
    mocks.reply = () => ({ output: "", code: 1 });
    const command = "Get-Item -LiteralPath .";
    await expect(validatePowerShellCommandStructure(command)).resolves.not.toBeNull();
    mocks.reply = () => ({ output: summary("Get-Item"), code: 0 });
    await expect(validatePowerShellCommandStructure(command)).resolves.toBeNull();
    expect(mocks.spawn).toHaveBeenCalledTimes(2);
  });
});
