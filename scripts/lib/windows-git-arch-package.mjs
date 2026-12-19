import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  assertWindowsPathKindMachine,
  verifyWindowsPathKindReceipt,
  windowsGitArchPath,
  windowsPathKindReceiptPath,
} from "./windows-path-kind-build.mjs";

const executable = "ave-git-arch.exe";
const pin = "ave-git-arch.sha256";

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

export function reserveWindowsGitArchPackage(buildResourcesDir, arch) {
  const directory = join(buildResourcesDir, `.ave-git-arch-${arch}`);
  // An existing reservation can belong to another build or a terminated process.
  // Fail closed before its staging can be reused or overwritten.
  mkdirSync(directory);
  process.once("exit", () => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

export function invalidateWindowsGitArchPackage(root, arch) {
  const helper = join(root, windowsGitArchPath(arch));
  rmSync(join(dirname(helper), pin), { force: true });
  rmSync(helper, { force: true });
}

export function stageWindowsGitArchPackage(root, arch, receiptSha256, directory) {
  const helper = join(root, windowsGitArchPath(arch));
  try {
    if (sha256(readFileSync(join(root, windowsPathKindReceiptPath(arch)))) !== receiptSha256) {
      throw new Error("Windows Git architecture helper receipt changed after build");
    }
    const digest = verifyWindowsPathKindReceipt(root, arch, { gitArch: true });
    const bytes = readFileSync(helper);
    if (sha256(bytes) !== digest) throw new Error("Windows Git architecture helper changed during staging");
    writeFileSync(join(directory, executable), bytes, { flag: "wx" });
    writeFileSync(join(directory, pin), digest, { flag: "wx" });
    writeFileSync(join(directory, "binding.json"), JSON.stringify({ arch, digest, builderPid: process.pid }), { flag: "wx" });
  } finally {
    rmSync(helper, { force: true });
  }
}

export function assertWindowsGitArchPackage(arch, buildResourcesDir) {
  const directory = join(buildResourcesDir, `.ave-git-arch-${arch}`);
  const { arch: stagedArch, digest: expected, builderPid } = JSON.parse(readFileSync(join(directory, "binding.json"), "utf8"));
  if (stagedArch !== arch || !/^[0-9a-f]{64}$/u.test(expected ?? "")
      || !Number.isSafeInteger(builderPid) || builderPid <= 0) {
    throw new Error("Windows Git architecture helper packaging invocation is invalid");
  }
  process.kill(builderPid, 0);
  const bytes = readFileSync(join(directory, executable));
  assertWindowsPathKindMachine(bytes, arch);
  if (readFileSync(join(directory, pin), "utf8") !== expected || sha256(bytes) !== expected) {
    throw new Error("Windows Git architecture helper package pin mismatch");
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [, , arch, buildResourcesDir] = process.argv;
  assertWindowsGitArchPackage(arch, buildResourcesDir);
}
