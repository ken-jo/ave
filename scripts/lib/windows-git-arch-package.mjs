import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  assertWindowsPathKindMachine,
  verifyWindowsPathKindReceipt,
  windowsGitArchPath,
} from "./windows-path-kind-build.mjs";
import { windowsPowerShellEnv, windowsPowerShellPath } from "./windows-powershell-env.mjs";

const executable = "ave-git-arch.exe";
const pin = "ave-git-arch.sha256";

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

export function reserveWindowsGitArchPackage(buildResourcesDir, arch) {
  const directory = join(buildResourcesDir, `.ave-git-arch-${arch}`);
  const recover = `powershell.exe -NoProfile -File scripts/recover-windows-git-arch-package.ps1 -Architecture ${arch} -BuildResourcesDirectory "${resolve(buildResourcesDir)}"`;
  const refuseExisting = () => Object.assign(new Error(`Windows Git architecture reservation already exists: ${directory}. Recover with: ${recover}`), { code: "EEXIST" });
  if (existsSync(directory)) throw refuseExisting();

  const builderPid = process.pid;
  const startedAt = execFileSync(windowsPowerShellPath(), ["-NoProfile", "-NonInteractive", "-Command",
    `(Get-Process -Id ${builderPid} -ErrorAction Stop).StartTime.ToFileTimeUtc()`], {
    encoding: "utf8", windowsHide: true, env: windowsPowerShellEnv(),
  }).trim();
  if (!/^\d+$/u.test(startedAt)) throw new Error("Could not identify the Windows Git architecture build process");

  // Publish the identity and reservation together. Recovery must never see a
  // reservation whose live builder has yet to write its lock.
  const pending = mkdtempSync(`${directory}-pending-`);
  try {
    writeFileSync(join(pending, "builder.lock"), JSON.stringify({ builderPid, startedAt }), { flag: "wx" });
    try {
      renameSync(pending, directory);
    } catch (error) {
      if (existsSync(directory)) throw refuseExisting();
      throw error;
    }
  } finally {
    rmSync(pending, { recursive: true, force: true });
  }
  process.once("exit", () => {
    // Free the published path before cleanup so an interruption cannot block the next build.
    const stale = `${directory}-stale-${randomUUID()}`;
    try {
      renameSync(directory, stale);
    } catch (error) {
      if (error.code === "ENOENT") return;
      throw error;
    }
    rmSync(stale, { recursive: true, force: true });
  });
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
    if (!/^[0-9a-f]{64}$/u.test(receiptSha256 ?? "")) {
      throw new Error("Windows Git architecture helper receipt digest is invalid");
    }
    const digest = verifyWindowsPathKindReceipt(root, arch, { gitArch: true, expectedReceiptSha256: receiptSha256 }).gitArchSha256;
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
