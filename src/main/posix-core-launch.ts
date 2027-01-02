import { type ChildProcess, type SpawnOptions, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { type BigIntStats, closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync, statfsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { isSignalablePid, killChild } from "../shared/process-signal.js";
import { execProcessSync } from "../shared/sync-process.js";
import { TOOL_TIMEOUT_POLICY } from "../shared/tool-timeout-policy.js";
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

function verifyIdentity(file: string, image: BigIntStats): void {
  const current = lstatSync(file, { bigint: true });
  if (current.dev !== image.dev || current.ino !== image.ino || current.ctimeNs !== image.ctimeNs) {
    throw new Error("Session core changed during verification");
  }
}

// The development checkout is the trust root. Its build tree must stay on the
// same volume and admit no additional writers through modes or extended ACLs.
function verifyDarwinBuild(root: string, file: string, image: BigIntStats): () => void {
  const entries = new Map([[file, image]]);
  for (let dir = dirname(file); ; dir = dirname(dir)) {
    const entry = lstatSync(dir, { bigint: true });
    if (!entry.isDirectory() || entry.dev !== image.dev || entry.uid !== image.uid || (entry.mode & 0o022n)) {
      throw new Error("Invalid session core directory");
    }
    entries.set(dir, entry);
    if (dir === root) break;
    if (dirname(dir) === dir) throw new Error("Invalid session core root");
  }
  const rows = execProcessSync("/bin/ls", ["-lde", ...entries.keys()], {
    env: { PATH: "/usr/bin:/bin", LANG: "C", LC_ALL: "C" }, timeout: TOOL_TIMEOUT_POLICY.windowsAclRequestMs,
  }).toString("utf8").split("\n");
  if (rows.pop() !== "" || rows.length !== entries.size || !rows.every(row => /^[d-][rwxstST-]{9}@? /u.test(row))) {
    throw new Error("Unexpected session core access");
  }
  return () => {
    if (realpathSync.native(file) !== file) throw new Error("Invalid session core path");
    for (const [path, entry] of entries) verifyIdentity(path, entry);
  };
}

// Only the development image selected by this build may own the channel.
// Each epoch repeats the check, including automatic replacement after loss.
export function launchPosixCore(file: string, digest: string, args: string[], options: SpawnOptions): ChildProcess {
  const { isPackaged, resourcePath } = getHostResources();
  const { platform, arch } = process;
  const root = resolve(resourcePath, "..");
  if (isPackaged || (platform !== "linux" && platform !== "darwin") ||
      !/^[a-f0-9]{64}$/u.test(digest) || args.length !== 1 || args[0] !== "--stdio" ||
      file !== resolve(root, "build-evidence", "session-core", platform, arch, digest, "ave-core")) {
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
    // fd 3 is the private channel. fd 4 carries the image verified by this epoch.
    const launch: SpawnOptions = { shell: false, env: {}, stdio: ["pipe", "pipe", "inherit", "pipe", fd] };
    if (platform === "linux") {
      if (realpathSync.native(file) !== file) throw new Error("Invalid session core path");
      verifyIdentity(file, image);
      return spawn("/proc/self/fd/4", ["--stdio"], launch);
    }

    // Darwin cannot execute a descriptor. Check the name on both sides of
    // spawn and require the child to compare its own image with fd 4.
    const verify = verifyDarwinBuild(root, file, image);
    verify();
    const child = spawn(file, ["--verified-stdio"], launch);
    try {
      if (!isSignalablePid(child.pid)) throw new Error("Session core start failed");
      verify();
      return child;
    } catch (error) {
      // CoreProcess has not received the channel or sent the key yet.
      child.on("error", () => {});
      try {
        killChild(child, "SIGKILL");
      } finally {
        for (const pipe of child.stdio) pipe?.destroy();
      }
      throw error;
    }
  } finally {
    closeSync(fd);
  }
}
