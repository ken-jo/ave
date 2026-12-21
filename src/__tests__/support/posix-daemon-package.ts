import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export function writePosixDaemonPackage(resources: string, arch: string, bundleDir?: string) {
  const bytes = "packaged daemon";
  const digest = createHash("sha256").update(bytes).digest("hex");
  const path = "chunks/desktop-helper-ABCD.js";
  const manifest = {
    mxcVerificationBuild: false, mxcDevHolder: false, files: [{ path }],
    daemon: { arch, imageSha256: digest, binarySha256: digest },
  };
  mkdirSync(join(resources, "ave-core", arch), { recursive: true });
  writeFileSync(join(resources, "ave-core", arch, "ave-core"), bytes, { mode: 0o755 });
  if (bundleDir) {
    mkdirSync(join(bundleDir, "chunks"), { recursive: true });
    writeFileSync(join(bundleDir, path), JSON.stringify(digest));
    writeFileSync(join(bundleDir, "bundle-manifest.json"), JSON.stringify(manifest));
  }
  return {
    [`dist/src/main/${path}`]: JSON.stringify(digest),
    "dist/src/main/bundle-manifest.json": JSON.stringify(manifest),
  };
}
