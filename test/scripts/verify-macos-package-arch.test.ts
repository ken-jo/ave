import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, expect, it, vi } from "vitest";
import { verifyReleasedMacosDirOps } from "../../scripts/lib/macos-dir-ops-package.mjs";
import { verifyMacosPackage } from "../../scripts/verify-macos-package-arch.mjs";
import { machoFixture } from "./fixtures/macho-fixture.js";

vi.mock("node:child_process", async importOriginal => ({
  ...await importOriginal<typeof import("node:child_process")>(),
  execFileSync: () => "arm64",
}));
vi.mock("../../scripts/lib/macos-dir-ops-package.mjs", () => ({ verifyReleasedMacosDirOps: vi.fn() }));


afterEach(() => {
  vi.clearAllMocks();
});

function packageFixture() {
  const app = mkdtempSync(join(tmpdir(), "ave-mac-package-"));
  const resources = join(app, "Contents", "Resources");
  const uv = join(resources, "uv", "darwin-arm64");
  mkdirSync(uv, { recursive: true });
  writeFileSync(join(uv, "uv.gz"), gzipSync(machoFixture()));
  return { app, resources };
}

it("checks the published 0.16.0 helper and compressed binary", ({ onTestFinished }) => {
  const { app, resources } = packageFixture();
  onTestFinished(() => rmSync(app, { force: true, recursive: true }));
  const args = [app, "--skip-code-sign", "--package-contract", "0.16.0"];
  expect(verifyMacosPackage(args)).toEqual({ app, binaries: 2 });
  expect(verifyReleasedMacosDirOps).toHaveBeenCalledWith(resources, "0.16.0");
  rmSync(join(resources, "uv", "darwin-arm64", "uv.gz"));
  expect(() => verifyMacosPackage(args)).toThrow(/uv\.gz/u);
});

it("checks current and prior package contracts", ({ onTestFinished }) => {
  const { app } = packageFixture();
  onTestFinished(() => rmSync(app, { force: true, recursive: true }));
  const args = [app, "--skip-code-sign"];
  expect(verifyMacosPackage(args)).toEqual({ app, binaries: 2 });
  expect(verifyMacosPackage([...args, "--package-contract", "0.17.0"])).toEqual({ app, binaries: 2 });
  expect(() => verifyMacosPackage([...args, "--package-contract", "prior"])).toThrow(/must be X.Y.Z/u);
  expect(() => verifyMacosPackage([app, "--package-contract", "0.16.0"])).toThrow(/--skip-code-sign/u);
  expect(() => verifyMacosPackage(["--skip-code-sign", "--package-contract", "0.16.0"])).toThrow(/explicit app path/u);
});
