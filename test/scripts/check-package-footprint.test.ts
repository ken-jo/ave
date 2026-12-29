import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { asarCliPath, writeFixtureFile } from "./gate-script-runner.js";

const require = createRequire(import.meta.url);
const { resolveBuildAssets } = require("../../scripts/lib/build-assets.mjs") as {
  resolveBuildAssets(root: string, category: string): Array<{ out: string }>;
};
const { assertPackagedUv } = require("../../scripts/lib/packaged-uv.cjs") as {
  assertPackagedUv(resourcesDir: string, expected?: string): string;
};
const node = process.env.AVE_TEST_NODE_EXEC_PATH ?? process.execPath;
const roots: string[] = [];
const repo = process.cwd();

function fixture(outputDirectory: string, mac: boolean, omitMcpBridge = false) {
  const root = mkdtempSync(join(tmpdir(), "footprint-cli-"));
  roots.push(root);
  const appOutDir = join(root, outputDirectory);
  const resources = join(appOutDir, mac ? "Resources" : "resources");
  const input = join(root, "asar-input");
  const appAsar = join(resources, "app.asar");
  for (const entry of [
    "dist/src/main/app-entry.js", "dist/src/main/ave-cli.js",
    "dist/src/main/main.js", "dist/src/renderer.js", "dist/src/preload.cjs",
    "dist/src/renderer/chunks/mermaid.12345678.js",
    "dist/src/renderer/chunks/memory-map-graph.12345678.js",
    ...(omitMcpBridge ? [] : ["dist/src/renderer/chunks/mcp-app-bridge.12345678.js"]),
    "dist/src/renderer/chunks/highlight.12345678.js",
    "dist/src/renderer/chunks/hljs-typescript.12345678.js",
    "dist/src/renderer/chunks/i18n-ko.12345678.js",
    "package.json",
    ...resolveBuildAssets(repo, "runtime-script").map((asset) => relative(repo, asset.out)),
  ]) writeFixtureFile(input, entry, "");
  writeFixtureFile(input, "dist/src/main/bundle-manifest.json", JSON.stringify({
    schemaVersion: 1, entry: "main.js", files: ["app-entry.js", "ave-cli.js", "main.js"].map((path) => ({ path, bytes: 0 })),
  }));
  mkdirSync(resources, { recursive: true });
  const pack = spawnSync(node, [asarCliPath(), "pack", input, appAsar], {
    encoding: "utf8", timeout: 15_000, env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
  });
  expect(pack.error).toBeUndefined();
  expect(pack.status, pack.stderr).toBe(0);
  return { resources, appAsar };
}

function audit(appAsar: string) {
  return spawnSync(node,
    [resolve(repo, "scripts/check-package-footprint.mjs"), appAsar], {
      cwd: repo, encoding: "utf8", timeout: 15_000,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
    });
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("package footprint CLI native target validation", () => {
  it("rejects an archive missing the lazy MCP app bridge", () => {
    const { appAsar } = fixture("win-unpacked", false, true);
    const result = audit(appAsar);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("required lazy renderer chunks missing");
    expect(result.stderr).toContain("mcp-app-bridge");
  });

  it("refuses macOS output without an arm64 target directory", () => {
    const { appAsar } = fixture("mac/Client.app/Contents", true);
    const result = audit(appAsar);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("macOS package output must identify the arm64 target");
  });

  it.each([
    ["linux-unpacked", "linux-x64", false],
    ["linux-arm64-unpacked", "linux-arm64", false],
    ["win-unpacked", "win32-x64", false],
    ["mac-arm64/Client.app/Contents", "darwin-arm64", true],
  ] as const)("checks %s SQLite independently of the test host", (output, target, mac) => {
    const { appAsar, resources } = fixture(output, mac);
    const expectedBinding = join(resources, "app.asar.unpacked", "node_modules",
      "better-sqlite3", "prebuilds", `${target}.node`);
    const missing = audit(appAsar);
    expect(missing.error).toBeUndefined();
    expect(missing.status).toBe(1);
    expect(missing.stderr).toContain(`better-sqlite3 native binding missing: ${expectedBinding}`);
    expect(missing.stderr).not.toContain("ReferenceError");

    // A wrong-platform file must not satisfy the target check.
    writeFixtureFile(dirname(expectedBinding), "unsupported-x64.node", "fixture binding");
    expect(audit(appAsar).stderr).toContain(`native binding missing: ${expectedBinding}`);
    writeFixtureFile(dirname(expectedBinding), `${target}.node`, "fixture binding");
    const found = audit(appAsar);
    expect(found.status).toBe(1);
    // Reaching the next resource check proves the requested binding was accepted.
    expect(found.stderr).toContain("packaged uv resource missing:");
    expect(found.stderr).not.toContain("native binding missing");
  });
});

describe("packaged uv inspector", () => {
  function uvResources(target: string, binary = "uv-binary") {
    const resources = mkdtempSync(join(tmpdir(), "packaged-uv-"));
    roots.push(resources);
    const dir = join(resources, "uv", target);
    const raw = target.startsWith("win32-");
    const bin = raw ? "uv.exe" : "uv.gz";
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, bin), raw ? binary : gzipSync(binary));
    writeFixtureFile(dir, "uv.meta.json", JSON.stringify({ binarySha256: createHash("sha256").update("uv-binary").digest("hex") }));
    writeFixtureFile(join(resources, "licenses", "uv"), "LICENSE-MIT", "MIT");
    return { resources, dir, bin };
  }

  it("accepts one consistent target and binds the expected target exactly", () => {
    const { resources } = uvResources("linux-arm64");
    expect(assertPackagedUv(resources)).toBe("linux-arm64");
    expect(assertPackagedUv(resources, "linux-arm64")).toBe("linux-arm64");
    expect(assertPackagedUv(uvResources("win32-x64").resources, "win32-x64")).toBe("win32-x64");
    expect(() => assertPackagedUv(resources, "win32-x64")).toThrow("packaged uv target linux-arm64 does not match win32-x64");
  });

  it("rejects a target built for the wrong arch", () => {
    const { resources } = uvResources("linux-arm64");
    expect(() => assertPackagedUv(resources, "linux-x64")).toThrow("packaged uv target linux-arm64 does not match linux-x64");
    expect(() => assertPackagedUv(resources, "linux")).toThrow("packaged uv target linux-arm64 does not match linux");
  });

  it("rejects a damaged binary, a duplicate binary and a missing notice", () => {
    expect(() => assertPackagedUv(uvResources("win32-x64", "tampered").resources)).toThrow("packaged uv binary SHA mismatch");
    const raw = uvResources("win32-x64");
    writeFixtureFile(raw.dir, `${raw.bin}.gz`, "duplicate");
    expect(() => assertPackagedUv(raw.resources)).toThrow("packaged uv binary layout is invalid");
    const unlicensed = uvResources("darwin-arm64");
    rmSync(join(unlicensed.resources, "licenses"), { recursive: true });
    expect(() => assertPackagedUv(unlicensed.resources)).toThrow("uv license notice missing");
  });
});
