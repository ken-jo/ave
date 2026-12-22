import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { gzipSync } from "node:zlib";
import { sha256Hex } from "../../lib/hex-digest-equal.js";
import { _resetAveHomePrivacyForTest, aveHome, getAveHomePrivacyDiagnostic, WindowsAveHomeDaclRefusedError } from "../../shared/ave-home.js";
import { writeAveHomeAuthorityFile } from "../../shared/ave-home-authority.js";
import { currentUvTarget, resolveBundledUvBinaryPath } from "../uv-runtime.js";
import { initializeAveHomeFixture, protectAveHomeFixture } from "../../__tests__/support/ave-home-privacy.js";

describe("resolveBundledUvBinaryPath", () => {
  it("uses the canonical project resources directory for a split main chunk in development", () => {
    const projectRoot = resolve("uv-runtime-fixture");
    const target = currentUvTarget({ platform: "linux", arch: "x64" });

    expect(resolveBundledUvBinaryPath({
      defaultApp: true,
      requireDevBinary: false,
      projectRoot,
      platform: "linux",
      arch: "x64",
    })).toBe(join(projectRoot, "resources", "uv", target.dir, target.bin));
  });

  it("preserves an explicit module-directory seam for callers that supply one", () => {
    const moduleDir = resolve("uv-runtime-fixture", "dist", "src", "main");
    const target = currentUvTarget({ platform: "linux", arch: "x64" });

    expect(resolveBundledUvBinaryPath({
      defaultApp: true,
      requireDevBinary: false,
      moduleDir,
      platform: "linux",
      arch: "x64",
    })).toBe(join(moduleDir, "..", "..", "..", "resources", "uv", target.dir, target.bin));
  });
});

describe("materializing the packaged uv binary into the runtime boundary", () => {
  beforeAll(() => protectAveHomeFixture(aveHome()));
  beforeEach(async () => {
    await initializeAveHomeFixture(aveHome());
  });
  afterEach(_resetAveHomePrivacyForTest);
  function packagedResources(): { resourcesPath: string; target: ReturnType<typeof currentUvTarget> } {
    const target = currentUvTarget();
    const resourcesPath = mkdtempSync(join(tmpdir(), "ave-uv-boundary-resources-"));
    const bytes = Buffer.from("uv-binary-fixture");
    mkdirSync(join(resourcesPath, "uv", target.dir), { recursive: true });
    writeFileSync(join(resourcesPath, "uv", target.dir, `${target.bin}.gz`), gzipSync(bytes));
    writeFileSync(join(resourcesPath, "uv", target.dir, "uv.meta.json"), JSON.stringify({ binarySha256: sha256Hex(bytes) }));
    return { resourcesPath, target };
  }

  it("refuses to recreate a missing runtime boundary instead of creating it with a recursive mkdir", () => {
    const { resourcesPath } = packagedResources();
    const runtime = join(aveHome(), "runtime");
    rmSync(runtime, { recursive: true, force: true });
    try {
      expect(() => resolveBundledUvBinaryPath({ resourcesPath })).toThrow(/missing, a link, or not protected; restart Ave to recreate it/);
      expect(existsSync(runtime)).toBe(false);
    } finally { rmSync(resourcesPath, { recursive: true, force: true }); }
  });

  it.runIf(process.platform === "win32")("refuses managed Python when packaged metadata omits the download digest", () => {
    const { resourcesPath, target } = packagedResources();
    try {
      const pin = target.managedPython;
      if (!pin) throw new Error("Expected the Windows x64 managed Python pin");
      const { sha256: _digest, ...withoutDigest } = pin;
      writeFileSync(join(resourcesPath, "uv", target.dir, "uv.meta.json"), JSON.stringify({
        binarySha256: pin.uvBinarySha256, managedPython: withoutDigest,
      }));
      expect(() => resolveBundledUvBinaryPath({ resourcesPath, requireManagedPython: true }))
        .toThrow("Managed Python download metadata is unverified");
      expect(existsSync(join(aveHome(), "runtime", "uv", target.dir, pin.uvBinarySha256))).toBe(false);
    } finally { rmSync(resourcesPath, { recursive: true, force: true }); }
  });

  it("materializes uv inside the runtime boundary boot created", () => {
    const { resourcesPath, target } = packagedResources();
    try {
      const binary = resolveBundledUvBinaryPath({ resourcesPath });
      expect(binary.startsWith(join(aveHome(), "runtime", "uv", target.dir))).toBe(true);
      expect(readFileSync(binary, "utf8")).toBe("uv-binary-fixture");
    } finally { rmSync(resourcesPath, { recursive: true, force: true }); }
  });

  it.runIf(process.platform === "win32")("refuses an authority write after replacement of the sealed home", () => {
    const home = aveHome();
    const original = `${home}-original`;
    const destination = join(home, "authority.json");
    writeAveHomeAuthorityFile(destination, "original");
    renameSync(home, original);
    try {
      mkdirSync(home);
      protectAveHomeFixture(home);
      expect(() => writeAveHomeAuthorityFile(destination, "replacement")).toThrow(WindowsAveHomeDaclRefusedError);
      expect(getAveHomePrivacyDiagnostic()).toMatchObject({ category: "read-back-failed", reason: "Home root identity changed" });
      expect(existsSync(destination)).toBe(false);
      expect(readFileSync(join(original, "authority.json"), "utf8")).toBe("original");
    } finally {
      rmSync(home, { recursive: true, force: true });
      renameSync(original, home);
      rmSync(destination, { force: true });
    }
  });
});

it("runs the verified packaged uv image in place for a confined Windows time server", () => {
  const resourcesPath = mkdtempSync(join(tmpdir(), "ave-uv-image-"));
  try {
    const options = { resourcesPath, platform: "win32", arch: "x64", confined: true } as const;
    const target = currentUvTarget(options);
    const binary = join(resourcesPath, "uv", target.dir, target.bin);
    const bytes = Buffer.from("uv-image-fixture");
    mkdirSync(join(resourcesPath, "uv", target.dir), { recursive: true });
    writeFileSync(binary, bytes);
    writeFileSync(join(resourcesPath, "uv", target.dir, "uv.meta.json"), JSON.stringify({ binarySha256: sha256Hex(bytes) }));
    expect(resolveBundledUvBinaryPath(options)).toBe(binary);
    writeFileSync(binary, "changed");
    expect(() => resolveBundledUvBinaryPath(options)).toThrow(/SHA mismatch/);
  } finally { rmSync(resourcesPath, { recursive: true, force: true }); }
});
