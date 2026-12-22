import { describe, expect, it, vi } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import * as launcher from "../stdio-command.js";


vi.mock("../../main/uv-runtime.js", () => ({
  resolveBundledUvBinaryPath: vi.fn(() => "/resources/uv/darwin-arm64/uv"),
}));

import { resolveStdioSpawnCommand } from "../mcp-client.js";

describe("resolveStdioSpawnCommand", () => {
  it("routes bare uvx through the bundled uv tool runner", () => {
    expect(resolveStdioSpawnCommand("uvx", ["browser-use", "--mcp"])).toEqual({
      command: "/resources/uv/darwin-arm64/uv",
      args: ["tool", "run", "browser-use", "--mcp"],
    });
  });

  it("preserves inline uvx command arguments before configured args", () => {
    expect(resolveStdioSpawnCommand("uvx browser-use", ["--mcp"])).toEqual({
      command: "/resources/uv/darwin-arm64/uv",
      args: ["tool", "run", "browser-use", "--mcp"],
    });
  });

  it("routes inline uvx.exe commands on Windows configs", () => {
    expect(resolveStdioSpawnCommand("uvx.exe browser-use", ["--mcp"])).toEqual({
      command: "/resources/uv/darwin-arm64/uv",
      args: ["tool", "run", "browser-use", "--mcp"],
    });
  });

  it("leaves non-uvx stdio commands unchanged", () => {
    expect(resolveStdioSpawnCommand("npx browser-use", ["--mcp"])).toEqual({
      command: "npx browser-use",
      args: ["--mcp"],
    });
  });
});

it("uses the packaged Windows uv image for a confined uvx time server", async () => {
  const { resolveBundledUvBinaryPath } = await import("../../main/uv-runtime.js");
  resolveStdioSpawnCommand("uvx", ["mcp-server-time"], { platform: "win32", confined: true });
  expect(resolveBundledUvBinaryPath).toHaveBeenLastCalledWith({ platform: "win32", confined: true });
});

it("opens the npx filesystem launcher through its adjacent executable and entry script on Windows", () => {
  const dir = mkdtempSync(join(tmpdir(), "ave-npx-"));
  try {
    const shim = join(dir, "npx.cmd");
    const script = join(dir, "node_modules", "npm", "bin", "npx-cli.js");
    const node = join(dir, "node.exe");
    mkdirSync(join(script, ".."), { recursive: true });
    for (const file of [shim, node, script]) writeFileSync(file, "");
    expect(launcher.resolveWindowsNpx({ command: shim, args: ["-y", "filesystem", "target"] }, {}))
      .toEqual({ command: node, args: [script, "-y", "filesystem", "target"], script });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
