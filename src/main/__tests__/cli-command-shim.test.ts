import { describe, expect, it } from "vitest";
import { isOwnedCliShim, macCliShim, windowsCliShim } from "../cli-command-shim.js";

const WIN_EXE = "C:\\Program Files\\Ave\\Ave.exe";
const WIN_CLI = "C:\\Program Files\\Ave\\resources\\app.asar\\dist\\src\\main\\ave-cli.js";
const MAC_EXE = "/Applications/Ave.app/Contents/MacOS/Ave";
const MAC_CLI = "/Applications/Ave.app/Contents/Resources/app.asar/dist/src/main/ave-cli.js";

describe("ave command shims", () => {
  it("runs the command entry as Node from a Windows batch file and returns its exit code", () => {
    expect(windowsCliShim(WIN_EXE, WIN_CLI)).toBe([
      "@echo off",
      "rem ave-cli-shim v1",
      "setlocal",
      'set "ELECTRON_RUN_AS_NODE=1"',
      `"${WIN_EXE}" "${WIN_CLI}" %*`,
      "endlocal & exit /b %ERRORLEVEL%",
      "",
    ].join("\r\n"));
  });

  it("runs the command entry as Node from a macOS shell script", () => {
    expect(macCliShim(MAC_EXE, "/Applications/It's Ave.app/ave-cli.js")).toBe([
      "#!/bin/sh",
      "# ave-cli-shim v1",
      "ELECTRON_RUN_AS_NODE=1",
      "export ELECTRON_RUN_AS_NODE",
      `exec '${MAC_EXE}' '/Applications/It'\\''s Ave.app/ave-cli.js' "$@"`,
      "",
    ].join("\n"));
  });

  it.each(['"', "%", "\r", "\n"])("refuses a path containing %j", (char) => {
    expect(() => windowsCliShim(`C:\\A${char}ve\\Ave.exe`, WIN_CLI)).toThrow(/command shim/);
    expect(() => windowsCliShim(WIN_EXE, `C:\\A${char}ve\\ave-cli.js`)).toThrow(/command shim/);
    expect(() => macCliShim(`/A${char}ve/Ave`, MAC_CLI)).toThrow(/command shim/);
    expect(() => macCliShim(MAC_EXE, `/A${char}ve/ave-cli.js`)).toThrow(/command shim/);
  });

  it("recognises only a file that carries the marker line", () => {
    expect(isOwnedCliShim(windowsCliShim(WIN_EXE, WIN_CLI))).toBe(true);
    expect(isOwnedCliShim(macCliShim(MAC_EXE, MAC_CLI))).toBe(true);
    expect(isOwnedCliShim("@echo off\r\nnode other.js %*\r\n")).toBe(false);
    expect(isOwnedCliShim("@echo off\r\nrem something ave-cli-shim v1\r\n")).toBe(false);
    expect(isOwnedCliShim("")).toBe(false);
  });
});
