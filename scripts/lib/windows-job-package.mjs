import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { windowsPowerShellEnv } from "./windows-powershell-env.mjs";

export const WINDOWS_JOB_BUNDLE_PIN = "__aveWindowsJobPin";

const builds = new Map();

export function windowsJobBundlePinDeclaration(sha256) {
  return `const ${WINDOWS_JOB_BUNDLE_PIN} = ${JSON.stringify(sha256)};`;
}

function windowsJobDigest(resources, arch) {
  const file = join(resources, "windows-job", arch, "ave-job.exe");
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

export function pinWindowsJob(root, arch = process.arch) {
  const resources = join(root, "resources");
  // A contained build can be running under this staged launcher.
  try {
    return windowsJobDigest(resources, arch);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  execFileSync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File",
    join(root, "scripts", "build-windows-job.ps1"), "-Arch", arch],
  { cwd: root, stdio: "inherit", env: windowsPowerShellEnv() });
  return windowsJobDigest(resources, arch);
}

export function recordWindowsJobPackageBuild({ appOutDir, arch, resources, sha256 }) {
  if (windowsJobDigest(resources, arch) !== sha256) {
    throw new Error(`The staged Windows job helper does not match the ${arch} main bundle pin`);
  }
  builds.set(appOutDir, { arch, sha256 });
}

export function assertPackagedWindowsJob(appOutDir, arch) {
  const build = builds.get(appOutDir);
  if (build?.arch !== arch || windowsJobDigest(join(appOutDir, "resources"), arch) !== build.sha256) {
    throw new Error(`The packaged Windows job helper does not match the ${arch} main bundle pin`);
  }
}
