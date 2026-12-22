import { afterEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { configureHostResources } from "../host-resources.js";
import { probeHostRuntimeResources } from "../host-runtime-probe.js";
import { currentUvTarget, resolveBundledUvBinaryPath } from "../uv-runtime.js";
import { resolveStdioSpawnCommand } from "../../mcp/mcp-client.js";

vi.mock("node:child_process", async (importOriginal) => ({
  ...await importOriginal<typeof import("node:child_process")>(),
  execFileSync: vi.fn(),
}));

const fixtures: string[] = [];
afterEach(() => { for (const path of fixtures.splice(0)) rmSync(path, { recursive: true, force: true }); });

function packagedResources() {
  const root = mkdtempSync(join(tmpdir(), "host-uv-resource-"));
  fixtures.push(root);
  const target = currentUvTarget();
  const directory = join(root, "resources/uv", target.dir);
  const bytes = Buffer.from("bundled-uv-integrity-fixture");
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, `${target.bin}.gz`), gzipSync(bytes));
  writeFileSync(join(directory, "uv.meta.json"), JSON.stringify({ binarySha256: createHash("sha256").update(bytes).digest("hex") }));
  configureHostResources({ resourcePath: join(root, "resources"), isPackaged: true });
  return { root, directory, target, bytes, uvRuntimeDir: join(root, "cache") };
}

describe("host-owned packaged tool resources", () => {
  it("materializes the verified archive for both direct UV and MCP uvx resolution", () => {
    const fixture = packagedResources();
    const binary = resolveBundledUvBinaryPath({ uvRuntimeDir: fixture.uvRuntimeDir });
    expect(readFileSync(binary)).toEqual(fixture.bytes);
    expect(binary.startsWith(fixture.uvRuntimeDir)).toBe(true);
    expect(resolveStdioSpawnCommand("uvx", ["--help"], { uvRuntimeDir: fixture.uvRuntimeDir })).toEqual({ command: binary, args: ["tool", "run", "--help"] });
  });

  it("probes the packaged tool version and help and removes its temporary cache", () => {
    const fixture = packagedResources();
    const exec = vi.mocked(execFileSync);
    exec.mockReturnValueOnce("uv 0.13.9\n").mockReturnValueOnce("tool run help\n");

    const result = probeHostRuntimeResources({ resourcePath: join(fixture.root, "resources"), isPackaged: true });

    expect(result.uv.version).toBe("uv 0.13.9");
    expect(result.uv.sha256).toBe(createHash("sha256").update(fixture.bytes).digest("hex"));
    expect(exec).toHaveBeenNthCalledWith(1, result.uv.executable, ["--version"], expect.anything());
    expect(exec).toHaveBeenNthCalledWith(2, result.uv.executable, ["tool", "run", "--help"], expect.anything());
    expect(result.uvx).toEqual({ executable: result.uv.executable, args: ["tool", "run", "--help"], ok: true });
    expect(existsSync(result.uv.executable)).toBe(false);
  });

  it("refuses a missing or altered packaged archive instead of selecting a host install", () => {
    const fixture = packagedResources();
    const archive = join(fixture.directory, `${fixture.target.bin}.gz`);
    rmSync(archive);
    expect(() => resolveBundledUvBinaryPath({ uvRuntimeDir: fixture.uvRuntimeDir })).toThrow("packaged uv archive not found");
    writeFileSync(archive, gzipSync("different-binary"));
    expect(() => resolveStdioSpawnCommand("uvx", [], { uvRuntimeDir: fixture.uvRuntimeDir })).toThrow("packaged uv binary SHA mismatch");
  });
});

it("uses the boot image for host script policy and holder launches", async () => {
  const { configureHostExecutable } = await import("../host-resources.js");
  const { hostScriptRuntimePaths } = await import("../host-script-runtime.js");
  const { mxcHolderExecutable } = await import("../../permissions/mxc-holder-host.js");
  const { root } = packagedResources();
  const image = join(root, "host");
  try {
    configureHostExecutable(image);
    expect(hostScriptRuntimePaths()?.javascriptRuntime).toBe(image);
    expect(mxcHolderExecutable()).toBe(image);
    expect(() => configureHostExecutable("relative")).toThrow("host-executable-path-must-be-absolute");
    expect(mxcHolderExecutable()).toBe(image);
  } finally {
    configureHostExecutable(process.execPath);
  }
});

it("uses the current image until boot pins it, even when boot supplies that same image", async () => {
  vi.resetModules();
  const { configureHostExecutable, hostExecutable } = await import("../host-resources.js");
  const original = process.execPath;
  const image = join(tmpdir(), "local-host");
  try {
    process.execPath = image;
    expect(hostExecutable()).toBe(image);
    configureHostExecutable(image);
    process.execPath = original;
    expect(hostExecutable()).toBe(image);
  } finally {
    process.execPath = original;
    configureHostExecutable(original);
  }
});
