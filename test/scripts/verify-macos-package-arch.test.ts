import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, expect, it, vi } from "vitest";
import { daemonPolicyPin } from "../../scripts/lib/daemon-signature.mjs";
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
