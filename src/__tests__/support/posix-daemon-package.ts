import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type DaemonSigningPolicy, daemonPolicyPin } from "../../../scripts/lib/daemon-signature.mjs";
import { machoImageDigest } from "../../../scripts/lib/macho-image-digest.mjs";
import { machoFixture } from "../../../test/scripts/fixtures/macho-fixture.js";

export function writePosixDaemonPackage(resources: string, arch: string, bundleDir?: string, macPolicy?: DaemonSigningPolicy) {
  const bytes = macPolicy ? machoFixture() : Buffer.from("packaged daemon");
  const binarySha256 = createHash("sha256").update(bytes).digest("hex");
  const digest = macPolicy ? machoImageDigest(bytes) : binarySha256;
  const chunk = JSON.stringify(macPolicy ? [digest, daemonPolicyPin(macPolicy)] : digest);
  const path = "chunks/desktop-helper-ABCD.js";
  const manifest = {
    mxcVerificationBuild: false, mxcDevHolder: false, files: [{ path }],
    daemon: { arch, imageSha256: digest, binarySha256 },
  };
  mkdirSync(join(resources, "ave-core", arch), { recursive: true });
  writeFileSync(join(resources, "ave-core", arch, "ave-core"), bytes, { mode: 0o755 });
  if (bundleDir) {
    mkdirSync(join(bundleDir, "chunks"), { recursive: true });
    writeFileSync(join(bundleDir, path), chunk);
    writeFileSync(join(bundleDir, "bundle-manifest.json"), JSON.stringify(manifest));
  }
  return {
    [`dist/src/main/${path}`]: chunk,
    "dist/src/main/bundle-manifest.json": JSON.stringify(manifest),
  };
}
