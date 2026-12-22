import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { powerShellMxcCommandLine } from "../../permissions/mxc-windows.js";
import { WINDOWS_COMMAND_LINE_LIMIT } from "../../shared/windows-command-line.js";
import { containedCommandLengthRefusal } from "../contained-command-length.js";
import { containedPowerShellAstParser } from "../powershell-ast.js";
import { preparePowerShellLaunch } from "../powershell-launch.js";

const SYSTEM_ROOT = String.raw`C:\Windows`;
const FOLDERS = [String.raw`C:\p`, String.raw`C:\Users\alice\projects\my-app`, `C:\\${"d".repeat(240)}`];

/** What a launch puts on the process command line, counted with its terminating NUL. */
function launchedLength(command: string, cwd: string): number {
  const platform = process.platform;
  Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
  try {
    return powerShellMxcCommandLine(SYSTEM_ROOT, preparePowerShellLaunch(command, {}).args.at(-1) ?? "", cwd).length + 1;
  } finally {
    Object.defineProperty(process, "platform", { configurable: true, value: platform });
  }
}

function limitNamed(refusal: string | undefined): number {
  return Number(/at most (\d+)\./u.exec(refusal ?? "")?.[1]);
}

describe("contained PowerShell command length", () => {
  beforeEach(() => { vi.stubEnv("SystemRoot", SYSTEM_ROOT); });
  afterEach(() => { vi.unstubAllEnvs(); });

  it.each(FOLDERS)("admits the longest command that fits its launch and refuses the next in %s", (cwd) => {
    const limit = limitNamed(containedCommandLengthRefusal("x".repeat(40_000), cwd));
    expect(limit).toBeGreaterThan(9_000);
    expect(launchedLength("x".repeat(limit), cwd)).toBeLessThanOrEqual(WINDOWS_COMMAND_LINE_LIMIT);
    expect(launchedLength("x".repeat(limit + 1), cwd)).toBeGreaterThan(WINDOWS_COMMAND_LINE_LIMIT);
    expect(containedCommandLengthRefusal("x".repeat(limit), cwd)).toBeUndefined();
    const refusal = containedCommandLengthRefusal("가".repeat(limit + 1), cwd);
    expect(refusal).toContain(`The command is ${limit + 1} characters long`);
    expect(limitNamed(refusal)).toBe(limit);
    expect(refusal).toContain("write the script to a .ps1 file in the project");
  });

  it("counts what Ave adds to the command and names the limit in the command's own characters", () => {
    const cwd = String.raw`C:\Users\alice\projects\my-app`;
    const limit = limitNamed(containedCommandLengthRefusal("x".repeat(40_000), cwd));
    const added = "#".repeat(100);
    const longest = "x".repeat(limit - added.length);
    expect(containedCommandLengthRefusal(longest, cwd, longest + added)).toBeUndefined();
    const refusal = containedCommandLengthRefusal(`${longest}x`, cwd, `${longest}x${added}`);
    expect(refusal).toContain(`The command is ${longest.length + 1} characters long`);
    expect(limitNamed(refusal)).toBe(longest.length);
  });

  it.each(FOLDERS)("leaves room for the contained parser in %s", (cwd) => {
    expect(launchedLength(containedPowerShellAstParser(), cwd)).toBeLessThanOrEqual(WINDOWS_COMMAND_LINE_LIMIT);
  });
});
