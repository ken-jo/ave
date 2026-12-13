import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { recordWindowsJobPackageBuild } from "../../../scripts/lib/windows-job-package.mjs";
import { windowsJobLauncherPath } from "../../../scripts/prepare-windows-job.mjs";

/** Stages a synthetic one-source build and records the bytes expected in the packaged helper. */
export function recordWindowsJobPackageFixture(appOutDir, arch) {
  const root = join(appOutDir, "staging");
  const relative = windowsJobLauncherPath(arch);
  const launcher = join(root, relative);
  const bytes = "fixture job helper";
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const source = "fixture launcher source";
  const sources = [
    ["native/windows-job/launcher.cpp", createHash("sha256").update(source).digest("hex")],
    ["scripts/build-windows-job.ps1", createHash("sha256").update("").digest("hex")],
  ];
  const sourceSha256 = createHash("sha256").update(JSON.stringify(sources)).digest("hex");
  for (const [file, contents] of [
    [join(root, sources[0][0]), source],
    [join(root, sources[1][0]), ""],
    [launcher, bytes],
    [join(appOutDir, relative), bytes],
  ]) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, contents);
  }
  writeFileSync(`${launcher}.build.json`, JSON.stringify({ arch, sha256, sources: Object.fromEntries(sources) }));
  recordWindowsJobPackageBuild({ appOutDir, arch, root, sha256, sourceSha256 });
}
