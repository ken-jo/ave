// Development only. Keep the verified image outside dist and the packaging inputs.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync,
} from "node:fs";
import { join, relative } from "node:path";
import { macosHolderSweepToolchain } from "../build-macos-holder-sweep.mjs";

const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");

function imageDirectory(root) {
  let directory = root;
  for (const part of ["build-evidence", "session-core", process.platform, process.arch]) {
    directory = join(directory, part);
    try {
      mkdirSync(directory, { mode: 0o700 });
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
    if (!lstatSync(directory).isDirectory() || realpathSync.native(directory) !== directory) {
      throw new Error("Invalid session core build directory");
    }
  }
  return directory;
}

export function buildPosixSessionCore(root) {
  if (process.platform !== "linux" && process.platform !== "darwin") throw new Error("Unsupported session core platform");
  const directory = imageDirectory(root);
  const scratch = mkdtempSync(join(directory, ".build-"));
  try {
    const env = { ...process.env, RUSTUP_AUTO_INSTALL: "0" };
    if (process.platform === "darwin") {
      env.RUSTUP_TOOLCHAIN = macosHolderSweepToolchain(root);
      env.MACOSX_DEPLOYMENT_TARGET = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).build.mac.minimumSystemVersion;
    }
    execFileSync("cargo", [
      "build", "--locked", "--offline", "--release", "--manifest-path", "native/ave-core/Cargo.toml",
      "--bin", "ave-core", "--target-dir", scratch,
    ], { cwd: root, env, stdio: "inherit" });

    // Cargo can hard-link the output to its dependency directory. Publish an independent
    // read-only copy under the digest so rebuilding never replaces a running epoch's image.
    const bytes = readFileSync(join(scratch, "release", "ave-core"));
    const sha256 = hash(bytes);
    const staged = join(scratch, "image");
    mkdirSync(staged, { mode: 0o700 });
    const image = join(staged, "ave-core");
    writeFileSync(image, bytes, { flag: "wx", mode: 0o500 });
    chmodSync(image, 0o500);
    const destination = join(directory, sha256);
    try {
      renameSync(staged, destination);
    } catch (error) {
      if (error.code !== "EEXIST" && error.code !== "ENOTEMPTY") throw error;
    }
    const binary = join(destination, "ave-core");
    const stat = lstatSync(binary);
    if (realpathSync.native(binary) !== binary || !stat.isFile() || stat.nlink !== 1 ||
        stat.uid !== process.geteuid() || (stat.mode & 0o7222) !== 0 || (stat.mode & 0o500) !== 0o500 ||
        stat.size !== bytes.length || hash(readFileSync(binary)) !== sha256) {
      throw new Error("Invalid session core image");
    }
    return { relativePath: relative(root, binary), sha256 };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
