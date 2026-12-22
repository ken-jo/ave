import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  assertWindowsPathKindMachine,
  verifyWindowsPathKindReceipt,
  windowsGitArchPath,
  windowsNotificationCleanupPath,
} from "./windows-path-kind-build.mjs";
import { windowsPowerShellEnv, windowsPowerShellPath } from "./windows-powershell-env.mjs";

// The installer helper set staged from one producing build. Each executable
// has a sibling pin that the NSIS compiler reads.
const HELPERS = [
  { name: "gitArch", executable: "ave-git-arch.exe", pin: "ave-git-arch.sha256", path: windowsGitArchPath },
  {
    name: "notificationCleanup", executable: "ave-notification-cleanup.exe", pin: "ave-notification-cleanup.sha256",
    path: windowsNotificationCleanupPath,
  },
];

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
  for (const { path, pin } of HELPERS) {
    const helper = join(root, path(arch));
    rmSync(join(dirname(helper), pin), { force: true });
    rmSync(helper, { force: true });
  }
  rmSync(join(root, windowsNotificationRecoveryPath(arch)), { recursive: true, force: true });
}

export function stageWindowsGitArchPackage(root, arch, receiptSha256, directory) {
  try {
    if (!/^[0-9a-f]{64}$/u.test(receiptSha256 ?? "")) {
      throw new Error("Windows installer helper receipt digest is invalid");
    }
    const verified = verifyWindowsPathKindReceipt(root, arch, { gitArch: true, expectedReceiptSha256: receiptSha256 });
    const digests = {};
    for (const { name, executable, pin, path } of HELPERS) {
      const bytes = readFileSync(join(root, path(arch)));
      const digest = verified[`${name}Sha256`];
      if (sha256(bytes) !== digest) throw new Error(`Windows installer helper ${executable} changed during staging`);
      writeFileSync(join(directory, executable), bytes, { flag: "wx" });
      writeFileSync(join(directory, pin), digest, { flag: "wx" });
      digests[name] = digest;
    }
    writeFileSync(join(directory, "binding.json"),
      JSON.stringify({ arch, receiptSha256, digests, builderPid: process.pid }), { flag: "wx" });
    retainNotificationRecoveryCopy(root, arch, receiptSha256, digests.notificationCleanup, directory);
  } finally {
    for (const { path } of HELPERS) rmSync(join(root, path(arch)), { force: true });
  }
}

// Private hosted smoke-recovery evidence, outside the package inputs and the release output.
export function windowsNotificationRecoveryPath(arch) {
  return join("build-evidence", "notification-recovery", arch);
}

export function retainNotificationRecoveryCopy(root, arch, receiptSha256, digest, directory) {
  if (!/^[0-9a-f]{64}$/u.test(digest ?? "")) {
    throw new Error("Windows notification cleanup recovery digest is invalid");
  }
  const recovery = join(root, windowsNotificationRecoveryPath(arch));
  mkdirSync(recovery, { recursive: true });
  const copy = join(recovery, "ave-notification-cleanup.exe");
  const binding = join(recovery, "binding.json");
  let createdCopy = false;
  let createdBinding = false;
  try {
    writeFileSync(copy, readFileSync(join(directory, "ave-notification-cleanup.exe")), { flag: "wx" });
    createdCopy = true;
    if (sha256(readFileSync(copy)) !== digest) {
      throw new Error("Windows notification cleanup recovery copy does not match the producing build");
    }
    writeFileSync(binding, JSON.stringify({ arch, receiptSha256, sha256: digest }), { flag: "wx" });
    createdBinding = true;
  } catch (error) {
    if (createdBinding) rmSync(binding, { force: true });
    if (createdCopy) rmSync(copy, { force: true });
    throw error;
  }
}

// Verifies the complete helper set from one producing build in both NSIS passes and after packing.
export function assertWindowsGitArchPackage(arch, buildResourcesDir) {
  const directory = join(buildResourcesDir, `.ave-git-arch-${arch}`);
  const { arch: stagedArch, receiptSha256, digests, builderPid } = JSON.parse(readFileSync(join(directory, "binding.json"), "utf8"));
  const digest = /^[0-9a-f]{64}$/u;
  if (stagedArch !== arch || !digest.test(receiptSha256 ?? "") || typeof digests !== "object" || digests === null
      || Object.keys(digests).sort().join() !== HELPERS.map(({ name }) => name).sort().join()
      || !HELPERS.every(({ name }) => digest.test(digests[name] ?? ""))
      || !Number.isSafeInteger(builderPid) || builderPid <= 0) {
    throw new Error("Windows installer helper packaging invocation is invalid");
  }
  process.kill(builderPid, 0);
  for (const { name, executable, pin } of HELPERS) {
    const bytes = readFileSync(join(directory, executable));
    assertWindowsPathKindMachine(bytes, arch);
    if (readFileSync(join(directory, pin), "utf8") !== digests[name] || sha256(bytes) !== digests[name]) {
      throw new Error(`Windows installer helper package pin mismatch: ${executable}`);
    }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [, , arch, buildResourcesDir] = process.argv;
  assertWindowsGitArchPackage(arch, buildResourcesDir);
}
