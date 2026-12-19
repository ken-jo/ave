import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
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

function environmentKeys(arch) {
  const prefix = `AVE_GIT_ARCH_${arch.toUpperCase()}`;
  return [`${prefix}_DIR`, `${prefix}_SHA256`];
}

export function invalidateWindowsGitArchPackage(root, arch) {
  for (const key of environmentKeys(arch)) delete process.env[key];
  const helper = join(root, windowsGitArchPath(arch));
  rmSync(join(dirname(helper), pin), { force: true });
  rmSync(helper, { force: true });
}

export function stageWindowsGitArchPackage(root, arch, receiptSha256) {
  const helper = join(root, windowsGitArchPath(arch));
  try {
    if (sha256(readFileSync(join(root, windowsPathKindReceiptPath(arch)))) !== receiptSha256) {
      throw new Error("Windows Git architecture helper receipt changed after build");
    }
    const digest = verifyWindowsPathKindReceipt(root, arch, { gitArch: true });
    const bytes = readFileSync(helper);
    if (sha256(bytes) !== digest) throw new Error("Windows Git architecture helper changed during staging");
    const directory = mkdtempSync(join(tmpdir(), "ave-git-arch-package-"));
    process.once("exit", () => rmSync(directory, { recursive: true, force: true }));
    writeFileSync(join(directory, executable), bytes, { flag: "wx" });
    writeFileSync(join(directory, pin), digest, { flag: "wx" });
    const [directoryKey, digestKey] = environmentKeys(arch);
    process.env[directoryKey] = directory;
    process.env[digestKey] = digest;
  } finally {
    rmSync(helper, { force: true });
  }
}

export function assertWindowsGitArchPackage(arch, directory, expected) {
  const [directoryKey, digestKey] = environmentKeys(arch);
  directory ??= process.env[directoryKey];
  expected ??= process.env[digestKey];
  if (!directory || !/^[0-9a-f]{64}$/u.test(expected ?? "")) {
    throw new Error("Windows Git architecture helper packaging invocation is missing");
  }
  const bytes = readFileSync(join(directory, executable));
  assertWindowsPathKindMachine(bytes, arch);
  if (readFileSync(join(directory, pin), "utf8") !== expected || sha256(bytes) !== expected) {
    throw new Error("Windows Git architecture helper package pin mismatch");
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [, , arch, directory, expected] = process.argv;
  assertWindowsGitArchPackage(arch, directory, expected);
}
