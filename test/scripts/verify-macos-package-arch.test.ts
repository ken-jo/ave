import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, expect, it, vi } from "vitest";
import { daemonPolicyPin } from "../../scripts/lib/daemon-signature.mjs";
import { verifyReleasedMacosDirOps } from "../../scripts/lib/macos-dir-ops-package.mjs";
import { machoImageDigest } from "../../scripts/lib/macho-image-digest.mjs";
import { verifyMacosPackage } from "../../scripts/verify-macos-package-arch.mjs";
import { machoFixture } from "./fixtures/macho-fixture.js";

vi.mock("node:child_process", async importOriginal => ({
  ...await importOriginal<typeof import("node:child_process")>(),
  execFileSync: () => "arm64",
}));
vi.mock("../../scripts/lib/macos-dir-ops-package.mjs", () => ({ verifyReleasedMacosDirOps: vi.fn() }));
const { extractFile } = vi.hoisted(() => ({ extractFile: vi.fn() }));
vi.mock("@electron/asar", () => ({ extractFile }));

const TEAM = "ABCDE12345";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

function withoutDaemon() {
  const app = mkdtempSync(join(tmpdir(), "ave-mac-package-"));
  const resources = join(app, "Contents", "Resources");
  const uv = join(resources, "uv", "darwin-arm64");
  mkdirSync(uv, { recursive: true });
  writeFileSync(join(uv, "uv.gz"), gzipSync(machoFixture()));
  return { app, resources };
}

it("checks the published 0.16.0 helper and compressed binary without requiring a daemon", ({ onTestFinished }) => {
  const { app, resources } = withoutDaemon();
  onTestFinished(() => rmSync(app, { force: true, recursive: true }));
  const args = [app, "--skip-code-sign", "--package-contract", "0.16.0"];
  expect(verifyMacosPackage(args)).toEqual({ app, binaries: 2 });
  expect(verifyReleasedMacosDirOps).toHaveBeenCalledWith(resources, "0.16.0");
  rmSync(join(resources, "uv", "darwin-arm64", "uv.gz"));
  expect(() => verifyMacosPackage(args)).toThrow(/uv\.gz/u);
});

it("requires the daemon in new unsigned packages even when they become prior clients", ({ onTestFinished }) => {
  const { app } = withoutDaemon();
  onTestFinished(() => rmSync(app, { force: true, recursive: true }));
  const args = [app, "--skip-code-sign"];
  expect(() => verifyMacosPackage(args)).toThrow(/ave-core/u);
  expect(() => verifyMacosPackage([...args, "--package-contract", "0.17.0"])).toThrow(/ave-core/u);
  expect(() => verifyMacosPackage([...args, "--package-contract", "prior"])).toThrow(/must be X.Y.Z/u);
  expect(() => verifyMacosPackage([app, "--package-contract", "0.16.0"])).toThrow(/--skip-code-sign/u);
  expect(() => verifyMacosPackage(["--skip-code-sign", "--package-contract", "0.16.0"])).toThrow(/explicit app path/u);
});

it("checks the unsigned build pin even with a signing team in the environment", () => {
  vi.stubEnv("APPLE_TEAM_ID", TEAM);
  const app = mkdtempSync(join(tmpdir(), "ave-mac-package-"));
  try {
    const resources = join(app, "Contents", "Resources");
    const image = machoFixture();
    const imageSha256 = machoImageDigest(image);
    const helper = join(resources, "ave-core", "arm64");
    const uv = join(resources, "uv", "darwin-arm64");
    mkdirSync(helper, { recursive: true });
    mkdirSync(uv, { recursive: true });
    writeFileSync(join(helper, "ave-core"), image, { mode: 0o755 });
    writeFileSync(join(uv, "uv.gz"), gzipSync(image));
    const manifest = { files: [{ path: "chunks/desktop-helper-abc.js" }], daemon: { arch: "arm64", imageSha256 } };
    let pin = daemonPolicyPin({ profile: "disabled" });
    extractFile.mockImplementation((_: string, file: string) =>
      Buffer.from(JSON.stringify(file.endsWith("bundle-manifest.json") ? manifest : [imageSha256, pin])));

    expect(verifyMacosPackage([app, "--skip-code-sign"]).app).toBe(app);
    expect(() => verifyMacosPackage([app])).toThrow("Desktop helper chunk signing policy mismatch");
    pin = daemonPolicyPin({ profile: "release", team: TEAM });
    expect(() => verifyMacosPackage([app, "--skip-code-sign"])).toThrow("Desktop helper chunk signing policy mismatch");
    vi.stubEnv("APPLE_TEAM_ID", undefined);
    expect(() => verifyMacosPackage([app])).toThrow("Invalid helper daemon release signing team");
  } finally {
    rmSync(app, { force: true, recursive: true });
  }
});
