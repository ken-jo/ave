import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { machine, release } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { checkSuppliedMxcReleaseGateRecord } from "./check-mxc-release-gate-package.mjs";
import { MAIN_BUNDLE_EXTERNALS } from "./lib/main-bundle-externals.mjs";
import { assertOrdinaryMxcReleaseArchive, readPackagedWindowsPathKindPin } from "./lib/mxc-release-archive.mjs";
import { measureMxcReleasePayload, mxcReleasePayloadSha256, sameMxcReleasePayload } from "./lib/mxc-release-payload.mjs";
import { writeMxcReleaseGateRecord } from "./write-mxc-release-gate-record.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const [appDirectory, outputDirectory] = process.argv.slice(2).map((value) => path.resolve(value));
const resources = path.join(appDirectory, "resources");
const executable = path.join(appDirectory, "Ave.exe");
const { GITHUB_SHA: sourceSha, GITHUB_RUN_ID: runId, GITHUB_OUTPUT: outputs } = process.env;
const summary = { schema: 1, arch: "x64", sourceSha, runId, osBuild: release(), hostArchitecture: machine(), processArchitecture: process.arch, status: "failed" };
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const writeJson = (name, value) => writeFile(path.join(outputDirectory, name), `${JSON.stringify(value, null, 2)}\n`);
let driverDirectory, receipt;

await mkdir(outputDirectory, { recursive: true });
try {
  if (!/^[a-f0-9]{40}$/u.test(sourceSha) || !/^[1-9][0-9]*$/u.test(runId)
    || execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim() !== sourceSha) {
    throw new Error("Native evidence requires an exact workflow source SHA and run ID");
  }
  assertOrdinaryMxcReleaseArchive(resources);
  const before = await measureMxcReleasePayload(resources, "x64");
  summary.payloadSha256 = mxcReleasePayloadSha256(before);
  summary.executableSha256 = sha256(await readFile(executable));

  // The fixture entry stays outside the payload. It uses the shared launch implementation
  // and runs the packaged supervisor, launcher and plugin entry from the measured app.
  driverDirectory = await mkdtemp(path.join(root, "node_modules", ".mxc-release-driver-"));
  const driver = path.join(driverDirectory, "driver.mjs");
  await build({
    entryPoints: [path.join(root, "tools", "mxc-probes", "packaged-main.ts")],
    outfile: driver, bundle: true, platform: "node", format: "esm", target: "node22",
    external: MAIN_BUNDLE_EXTERNALS,
    define: { __AVE_WINDOWS_PATH_KIND_SHA256__: JSON.stringify(readPackagedWindowsPathKindPin(resources)) },
    banner: { js: 'import { createRequire as __aveCreateRequire } from "node:module"; const require = __aveCreateRequire(import.meta.url);' },
  });
  const probe = spawnSync(process.execPath, [path.join(root, "tools", "mxc-probes", "packaged.mjs"), "--app", executable, "--driver", driver],
    { cwd: root, encoding: "utf8", windowsHide: true, maxBuffer: 16 << 20 });
  if (probe.error) throw probe.error;
  receipt = JSON.parse(probe.stdout);
  const after = await measureMxcReleasePayload(resources, "x64");
  if (!sameMxcReleasePayload(before, after) || sha256(await readFile(executable)) !== summary.executableSha256) {
    throw new Error("The measured package changed during native verification");
  }
  if (receipt.verdict === "unavailable" && probe.status === 2) {
    summary.status = "unavailable";
    summary.reason = receipt.reason;
  } else {
    if (probe.status !== 0 || receipt.verdict !== "measured" || !sameMxcReleasePayload(receipt.payload, before)
      || receipt.runtime?.sha256 !== summary.executableSha256) {
      throw new Error(receipt.reason ?? "Native probe did not verify the retained payload");
    }
    await writeJson("receipt.json", receipt);
    const receiptFile = path.join(outputDirectory, "receipt.json");
    const { file, payloadSha256 } = await writeMxcReleaseGateRecord({
      arch: "x64", probeOutputFile: receiptFile, packageResources: resources, root,
    });
    if (payloadSha256 !== summary.payloadSha256) throw new Error("The record measured another payload");
    await checkSuppliedMxcReleaseGateRecord({ directory: path.dirname(file), arch: "x64", payloadSha256, receiptFile });
    // The supplied record validator reads the record without modifying the retained tree.
    // The installer validates the record and resource bytes together after adding the record.
    summary.status = "verified";
  }
} catch (error) {
  summary.reason = error.message;
} finally {
  if (driverDirectory) await rm(driverDirectory, { recursive: true, force: true });
  await writeJson("receipt.json", receipt ?? { verdict: "error", reason: summary.reason });
  await writeJson("x64-summary.json", summary);
  await writeFile(outputs, `status=${summary.status}\npayload_sha256=${summary.payloadSha256 ?? ""}\n`, { flag: "a" });
  console.log(JSON.stringify(summary));
  if (summary.status === "failed") process.exitCode = 1;
}
