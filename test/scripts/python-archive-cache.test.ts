import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parse } from "yaml";
import { describe, expect, it } from "vitest";
import { windowsRegressionSuites } from "../../.github/scripts/check-windows-workflow.mjs";
import { PYTHON_VERSION, pythonArchiveCacheKey } from "../../.github/scripts/python-archive-cache.mjs";
import { githubExpression as expr } from "../../src/__tests__/test-helpers.js";

const read = (file: string) => readFileSync(resolve(file), "utf8");

describe("managed interpreter archive cache", () => {
  it("keys downloads by the installed tool version, interpreter version and target", () => {
    const key = pythonArchiveCacheKey("uv 0.13.9 (build)\n", "win32", "x64");
    expect(key).toBe(`python-archive-v1-uv-0.13.9-python-${PYTHON_VERSION}-win32-x64`);
    expect(pythonArchiveCacheKey("uv 0.13.10", "win32", "x64")).not.toBe(key);
    expect(pythonArchiveCacheKey("uv 0.13.9", "darwin", "arm64")).not.toBe(key);
  });
  it.each(["", "something 0.13.9", "uv latest", "uv 0.13.9-invalid"])("refuses an unidentified version %s", (version) => {
    expect(() => pythonArchiveCacheKey(version, "win32", "x64")).toThrow("Cannot identify");
  });
  it("restores archives before the real install and keeps installed environments out of the cache", () => {
    const steps = parse(read(".github/workflows/ci.yml")).jobs["windows-permission-tests"].steps;
    const cache = steps.find((step: { name?: string }) => step.name === "Restore native interpreter archives");
    const tests = steps.find((step: { name?: string }) => step.name === "Run Windows regressions");
    expect(cache.uses).toBe("actions/cache@55cc8345863c7cc4c66a329aec7e433d2d1c52a9");
    expect(cache.with).toEqual({ path: `${expr("runner.temp")}/python-archives`, key: expr("steps.python-archive.outputs.key") });
    expect(steps.indexOf(cache)).toBeLessThan(steps.indexOf(tests));
    expect(tests.env.UV_PYTHON_CACHE_DIR).toBe(cache.with.path);
    expect(windowsRegressionSuites(read(".github/workflows/ci.yml"), resolve("."))).toContain("src/sandbox/__tests__/mxc-runtime-grant.windows.test.ts");
    const native = read("src/sandbox/__tests__/mxc-runtime-grant.windows.test.ts");
    expect(native).toContain('UV_PYTHON_INSTALL_DIR: join(env, "python")');
    expect(native).toContain('UV_CACHE_DIR: join(env, "uv-cache")');
    expect(native).toContain('UV_PYTHON_CACHE_DIR: process.env.UV_PYTHON_CACHE_DIR ?? join(env, "python-archives")');
    expect(native).toContain('["python", "install", PYTHON_VERSION, "--no-bin", "--no-registry"]');
    expect(native).toContain('["venv", join(env, "venv"), "--python", PYTHON_VERSION]');
  });
});

describe("managed interpreter fixture isolation", () => {
  it.each([
    ["src/plugins/isolation/__tests__/python-smoke-harness.ts", "UV_INSTALL_PYTHON"],
    ["test/scripts/python-download-mirror.test.ts", "PYTHON_VERSION"],
  ])("disables executable links and registration in %s", (file, version) => {
    expect(read(file)).toContain(`["python", "install", ${version}, "--no-bin", "--no-registry"]`);
  });
});
