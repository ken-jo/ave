import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { windowsJobLauncherPath, windowsJobSources } from "../prepare-windows-job.mjs";
import { windowsPowerShellEnv } from "./windows-powershell-env.mjs";

export const WINDOWS_JOB_BUNDLE_PIN = "__aveWindowsJobPin";
export const WINDOWS_CONTAINED_JOB_LAUNCHER = "AVE_WINDOWS_CONTAINED_JOB_LAUNCHER";

const builds = new Map();

export function windowsJobBundlePinDeclaration(sha256) {
  return `const ${WINDOWS_JOB_BUNDLE_PIN} = ${JSON.stringify(sha256)};`;
}

export function windowsJobBuildReceiptPath(arch = process.arch) {
  return `${windowsJobLauncherPath(arch)}.build.json`;
}

const sha256Hex = bytes => createHash("sha256").update(bytes).digest("hex");

function readVerifiedLauncher(root, arch, launcher) {
  let receipt;
  try {
    receipt = JSON.parse(readFileSync(`${launcher}.build.json`, "utf8"));
  } catch (error) {
    throw new Error("Cannot read the Windows job helper native-source fingerprint", { cause: error });
  }
  const sources = windowsJobSources(root).map(file => [
    file.split(sep).join("/"), sha256Hex(readFileSync(join(root, file))),
  ]);
  if (receipt?.arch !== arch || Object.keys(receipt.sources ?? {}).length !== sources.length
      || sources.some(([file, digest]) => receipt.sources?.[file] !== digest)) {
    throw new Error("The Windows job helper native-source fingerprint does not match this checkout");
  }
  const sha256 = sha256Hex(readFileSync(launcher));
  if (receipt.sha256 !== sha256) throw new Error("The staged Windows job helper does not match its build receipt");
  return { sha256, sourceSha256: sha256Hex(JSON.stringify(sources)) };
}

export function pinWindowsJob(root, arch = process.arch, { containedLauncher = process.env[WINDOWS_CONTAINED_JOB_LAUNCHER] } = {}) {
  const launcher = resolve(root, windowsJobLauncherPath(arch));
  if (containedLauncher !== undefined) {
    if (resolve(containedLauncher).toLowerCase() !== launcher.toLowerCase()) {
      throw new Error("The contained Windows job launcher does not match the build's staged launcher");
    }
    return readVerifiedLauncher(root, arch, launcher);
  }
  // Always link into a private directory, even if another process holds the staged launcher open.
  mkdirSync(dirname(launcher), { recursive: true });
  const output = mkdtempSync(join(dirname(launcher), "build-"));
  const built = join(output, basename(launcher));
  try {
    execFileSync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File",
      join(root, "scripts", "build-windows-job.ps1"), "-Arch", arch, "-OutputDirectory", output],
    { cwd: root, stdio: "inherit", env: windowsPowerShellEnv() });
    const pin = readVerifiedLauncher(root, arch, built);
    renameSync(built, launcher);
    renameSync(`${built}.build.json`, join(root, windowsJobBuildReceiptPath(arch)));
    return pin;
  } finally {
    rmSync(output, { recursive: true, force: true });
  }
}

export function assertWindowsJobPackageBuild(root, arch, { sha256, sourceSha256 }) {
  const staged = readVerifiedLauncher(root, arch, join(root, windowsJobLauncherPath(arch)));
  if (staged.sourceSha256 !== sourceSha256) {
    throw new Error(`The Windows job helper native-source fingerprint does not match the ${arch} main bundle build`);
  }
  if (staged.sha256 !== sha256) {
    throw new Error(`The staged Windows job helper does not match the ${arch} main bundle pin`);
  }
}

export function recordWindowsJobPackageBuild({ appOutDir, arch, root, sha256, sourceSha256 }) {
  assertWindowsJobPackageBuild(root, arch, { sha256, sourceSha256 });
  builds.set(appOutDir, { arch, sha256 });
}

export function assertPackagedWindowsJob(appOutDir, arch) {
  const build = builds.get(appOutDir);
  if (build?.arch !== arch || sha256Hex(readFileSync(join(appOutDir, windowsJobLauncherPath(arch)))) !== build.sha256) {
    throw new Error(`The packaged Windows job helper does not match the ${arch} main bundle pin`);
  }
}
