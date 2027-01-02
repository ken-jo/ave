import { type ChildProcess, type SpawnOptions, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync, statfsSync } from "node:fs";
import { resolve } from "node:path";
import { getHostResources } from "./host-resources.js";

// On shared mounts the reopened descriptor may read a replacement's bytes
// despite reporting the original inode. Require procfs and a local inode.
function verifyLinuxMount(fd: number): void {
  const proc = "/proc/self/fd";
  const local = [
    0xef53n, // ext2, ext3, ext4
    0x58465342n, // XFS
    0x9123683en, // Btrfs
    0x01021994n, // tmpfs
  ];
  if (statfsSync(proc, { bigint: true }).type !== 0x9fa0n ||
      !local.includes(statfsSync(`${proc}/${fd}`, { bigint: true }).type)) {
    throw new Error("Session core requires a supported local filesystem");
  }
}

// Only the development image selected by this build may own the channel.
// Each epoch repeats the check, including automatic replacement after loss.
export function launchPosixCore(file: string, digest: string, args: string[], options: SpawnOptions): ChildProcess {
  const { isPackaged, resourcePath } = getHostResources();
  const { platform, arch } = process;
  if (isPackaged || (platform !== "linux" && platform !== "darwin") ||
      !/^[a-f0-9]{64}$/u.test(digest) || args.length !== 1 || args[0] !== "--stdio" ||
      file !== resolve(resourcePath, "..", "build-evidence", "session-core", platform, arch, digest, "ave-core")) {
    throw new Error("Invalid session core launch");
  }
  const channels = options.stdio;
  const expected = ["pipe", "pipe", "inherit", "pipe"];
  if (!Array.isArray(channels) || channels.length !== expected.length ||
      expected.some((value, index) => channels[index] !== value)) {
    throw new Error("Invalid session core channels");
  }

  if (realpathSync.native(file) !== file) throw new Error("Invalid session core path");
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (platform === "linux") verifyLinuxMount(fd);
    const image = fstatSync(fd, { bigint: true });
    if (!image.isFile() || image.nlink !== 1n || image.uid !== BigInt(process.geteuid?.() ?? -1) ||
        (image.mode & 0o7222n) !== 0n || (image.mode & 0o500n) !== 0o500n ||
        image.size === 0n || image.size > 64n * 1024n * 1024n ||
        createHash("sha256").update(readFileSync(fd)).digest("hex") !== digest) {
      throw new Error("Invalid session core image");
    }
    const current = lstatSync(file, { bigint: true });
    if (realpathSync.native(file) !== file || current.dev !== image.dev ||
        current.ino !== image.ino || current.ctimeNs !== image.ctimeNs) {
      throw new Error("Session core changed during verification");
    }
    // fd 3 is the owner's private channel. Execute the checked descriptor at fd 4
    // without reopening the original name, even on hosts lacking descriptor execution.
    return spawn(platform === "linux" ? "/proc/self/fd/4" : "/dev/fd/4", ["--stdio"], {
      shell: false, env: {}, stdio: ["pipe", "pipe", "inherit", "pipe", fd],
    });
  } finally {
    closeSync(fd);
  }
}
