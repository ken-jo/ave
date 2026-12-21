import { extractFile } from "@electron/asar";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { macSignature, verifyDaemonSignature } from "./daemon-signature.mjs";
import { machoImageDigest } from "./macho-image-digest.mjs";

// Check the producer's artifact before copying and again against the actual
// archive. Signing can change the raw bytes but must preserve the pinned image.
export function assertPosixDaemon(resources, arch, bundleDir, signedApp) {
  const image = join(resources, "ave-core", arch, "ave-core");
  const info = lstatSync(image);
  if (!info.isFile() || (process.platform !== "win32" && !(info.mode & 0o111))) {
    throw new Error("Packaged helper daemon is not executable");
  }
  const read = path => bundleDir ? readFileSync(join(bundleDir, path))
    : extractFile(join(resources, "app.asar"), `dist/src/main/${path}`);
  const { files, daemon } = JSON.parse(read("bundle-manifest.json"));
  const chunks = files.filter(file => /^chunks\/desktop-helper-[a-z0-9]+\.js$/iu.test(file.path));
  if (daemon?.arch !== arch || !/^[a-f0-9]{64}$/u.test(daemon.imageSha256) || chunks.length !== 1 ||
      !read(chunks[0].path).includes(JSON.stringify(daemon.imageSha256))) {
    throw new Error("Desktop helper chunk does not pin the daemon");
  }
  const bytes = readFileSync(image);
  if (signedApp) {
    if (machoImageDigest(bytes) !== daemon.imageSha256) throw new Error("Signed helper daemon differs from build");
    verifyDaemonSignature(image, macSignature(signedApp).team);
  } else if (createHash("sha256").update(bytes).digest("hex") !== daemon.binarySha256) {
    throw new Error("Packaged helper daemon differs from build");
  }
}
