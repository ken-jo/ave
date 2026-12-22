import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync,
  realpathSync, renameSync, rmSync, utimesSync, writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { verifyWindowsPathKindReceipt, windowsPathKindCompiler } from "../../scripts/lib/windows-path-kind-build.mjs";
import { verifyWindowsJobReceipt } from "../../scripts/lib/windows-job-build.mjs";
import { windowsJobBuildReceiptPath } from "../../scripts/lib/windows-job-package.mjs";
import {
  restoreWindowsPreparation, sealWindowsPreparation, verifyInstalledWindowsPreparation,
  verifySealedWindowsPreparation, windowsPreparationInputs, windowsPreparationKey,
} from "../../scripts/lib/windows-preparation-cache.mts";

function nativeFiles(arch) {
  // The path helper and its hold fixture come from the current preparation build.
  return [
    ...[
      "ave-job", "ave-job-failure", "ave-job-query-failure", "ave-job-policy-reader-test", "ave-job-token-capabilities-fixture",
    ].map(name => `resources/windows-job/${arch}/${name}.exe`),
    windowsJobBuildReceiptPath(arch).replaceAll("\\", "/"),
  ];
}

function compilerIdentity(root, env) {
  if (!env.ImageOS || !env.ImageVersion) throw new Error("Missing Windows runner image identity");
  const run = (command, args) => execFileSync(command, args, { cwd: root, encoding: "utf8" }).trim();
  return {
    image: env.ImageOS, imageVersion: env.ImageVersion, arch: process.arch,
    rust: windowsPathKindCompiler(root, process.arch),
    node: process.version, bun: run("bun.exe", ["--version"]), git: run("git", ["--version"]),
  };
}

function writeOutput(destination, write) {
  mkdirSync(dirname(destination), { recursive: true });
  const temporary = `${destination}.${process.pid}.tmp`;
  try {
    write(temporary);
    renameSync(temporary, destination);
  }
  finally { rmSync(temporary, { force: true }); }
}

function copyOutput(source, destination) {
  writeOutput(destination, temporary => copyFileSync(source, temporary));
}

async function main(operation, root, env) {
  const { RUNNER_TEMP: temp, GITHUB_OUTPUT: outputs, GITHUB_ENV: environment, AVE_WINDOWS_PREP_KEY: key } = env;
  if (process.platform !== "win32" || !temp || !isAbsolute(temp) || !outputs || !environment) {
    throw new Error("Windows preparation cache requires hosted runner paths");
  }
  const store = join(realpathSync(temp), "windows-preparation-cache");
  if (operation === "key") {
    if (!env.ImageOS || !env.ImageVersion) {
      console.log("Runner image identity unavailable, building preparation outputs");
      return;
    }
    const manifest = await windowsPreparationInputs(root, compilerIdentity(root, env));
    writeFileSync(join(temp, "windows-preparation-inputs.json"), JSON.stringify(manifest, null, 2) + "\n");
    appendFileSync(outputs, `key=${windowsPreparationKey(manifest)}\n`);
    return;
  }
  if (key && !/^ave-windows-native-helpers-v6-[a-f0-9]{64}$/u.test(key)) throw new Error("Invalid Windows preparation key");
  const native = nativeFiles(process.arch);
  const destinations = Object.fromEntries(native.map(file => [`native/${file}`, join(root, file)]));
  const required = Object.keys(destinations);
  if (operation === "verify-installed") {
    if (env.AVE_WINDOWS_PREP_VERIFIED === "true") {
      if (!key || !isAbsolute(env.AVE_WINDOWS_PREP_STORE ?? "")) throw new Error("Missing restored helper cache identity");
      await verifyInstalledWindowsPreparation(env.AVE_WINDOWS_PREP_STORE, key, destinations, env.AVE_WINDOWS_PREP_RESTORED_DIGEST);
    }
    const { sha256 } = verifyWindowsJobReceipt(root, process.arch, { fixtures: true });
    verifyWindowsPathKindReceipt(root, process.arch);
    // The shards bind the uploaded launcher and its fixtures to these digests.
    const receiptSha256 = createHash("sha256").update(readFileSync(join(root, windowsJobBuildReceiptPath(process.arch)))).digest("hex");
    appendFileSync(outputs, `job_sha256=${sha256}\njob_receipt_sha256=${receiptSha256}\n`);
    return;
  }
  if (operation === "restore") {
    const exactHit = env.AVE_WINDOWS_PREP_EXACT_HIT === "true";
    const directory = key && exactHit ? mkdtempSync(join(realpathSync(temp), "windows-preparation-use-")) : undefined;
    let installedDigest = "";
    const verified = await restoreWindowsPreparation(store, key, required, exactHit, {
      stage: directory && {
        directory,
        install(readVerified, manifestDigest) {
          // Check every buffer before replacing any helper. Installation
          // writes the same bytes without reopening a staged path.
          const outputs = Object.entries(destinations).map(([file, destination]) => [destination, readVerified(file)]);
          for (const [destination, bytes] of outputs) writeOutput(destination, temporary => writeFileSync(temporary, bytes));
          const now = new Date();
          for (const file of native.slice(0, 3)) utimesSync(join(root, file), now, now);
          installedDigest = manifestDigest;
        },
      },
    });
    const canSave = key && env.AVE_WINDOWS_PREP_EXACT_HIT !== "true"
      && env.GITHUB_REF === "refs/heads/main" && ["push", "schedule", "workflow_dispatch"].includes(env.GITHUB_EVENT_NAME);
    appendFileSync(environment, `AVE_WINDOWS_PREP_STORE=${verified ? directory : canSave ? store : ""}\nAVE_WINDOWS_PREP_VERIFIED=${verified}\n`);
    appendFileSync(environment, `AVE_WINDOWS_PREP_RESTORED_DIGEST=${installedDigest}\n`);
    console.log(verified ? "Using verified Windows preparation outputs" : "Building Windows preparation outputs");
    return;
  }
  if (!key || env.AVE_WINDOWS_PREP_STORE !== store || env.AVE_WINDOWS_PREP_VERIFIED !== "false") throw new Error("Expected newly built Windows preparation outputs");
  if (operation === "verify-publication") {
    await verifySealedWindowsPreparation(store, key, required, env.AVE_WINDOWS_PREP_SEAL_DIGEST);
    return;
  }
  if (operation !== "seal") throw new Error("Unknown Windows preparation command");
  verifyWindowsJobReceipt(root, process.arch, { fixtures: true });
  verifyWindowsPathKindReceipt(root, process.arch);
  for (const file of native) copyOutput(join(root, file), join(store, "native", file));
  const digest = await sealWindowsPreparation(store, key, required);
  appendFileSync(outputs, `digest=${digest}\n`);
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  await main(process.argv[2], process.cwd(), process.env);
}
