import { execFileSync } from "node:child_process";
import { cp, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { checkMxcReleaseGatePackage, checkSuppliedMxcReleaseGateRecord } from "./check-mxc-release-gate-package.mjs";
import { hashReleaseFile } from "./check-mxc-windows-promotion.mjs";
import { assertOrdinaryMxcReleaseArchive } from "./lib/mxc-release-archive.mjs";
import { measureMxcReleasePayload, mxcReleasePayloadSha256 } from "./lib/mxc-release-payload.mjs";

const [phase, release, evidence, scratch] = process.argv.slice(2).map((argument, index) => index === 0 ? argument : path.resolve(argument));
const { GATE_RUN, GATE_PAYLOAD, GITHUB_SHA, GITHUB_RUN_ID } = process.env;
const summary = JSON.parse(await readFile(path.join(evidence, "x64-summary.json"), "utf8"));
if (summary?.schema !== 1 || summary.status !== "verified" || summary.arch !== "x64" || summary.runId !== GATE_RUN
  || summary.sourceSha !== GITHUB_SHA || summary.payloadSha256 !== GATE_PAYLOAD || !/^[a-f0-9]{64}$/u.test(summary.executableSha256)) {
  throw new Error("Producer summary does not match the verified x64 release inputs");
}

await checkSuppliedMxcReleaseGateRecord({
  directory: path.join("resources", "mxc-release-gate"), arch: "x64", payloadSha256: GATE_PAYLOAD,
  receiptFile: path.join(evidence, "receipt.json"),
});

const unpacked = path.join(release, "win-unpacked");
async function checkPayload(directory, withRecord) {
  const resources = path.join(directory, "resources");
  assertOrdinaryMxcReleaseArchive(resources);
  if (await hashReleaseFile(path.join(directory, "Ave.exe")) !== summary.executableSha256) {
    throw new Error("Ave.exe differs from the measured x64 release executable");
  }
  if (withRecord) {
    await checkMxcReleaseGatePackage({ resources, arch: "x64", verified: true, payloadSha256: GATE_PAYLOAD });
    const name = path.join("mxc-release-gate", "x64.json");
    if (await hashReleaseFile(path.join(resources, name)) !== await hashReleaseFile(path.join("resources", name))) {
      throw new Error("Embedded release record differs from the supplied record");
    }
  } else {
    const gate = await checkMxcReleaseGatePackage({ resources, arch: "x64", verified: false });
    if (gate.status !== "ungated" || mxcReleasePayloadSha256(await measureMxcReleasePayload(resources, "x64")) !== GATE_PAYLOAD) {
      throw new Error("Retained app differs from the ordinary measured x64 payload");
    }
  }
}

if (phase === "prepare") {
  await checkPayload(unpacked, false);
  const record = path.join("mxc-release-gate", "x64.json");
  await cp(path.join("resources", record), path.join(unpacked, "resources", record), { force: false, errorOnExist: true });
  await checkPayload(unpacked, true);
} else if (phase === "complete") {
  await checkPayload(unpacked, true);
  const names = (await readdir(release, { withFileTypes: true })).filter((entry) => entry.isFile()
    && /\.(?:zip|exe|blockmap|yml)$/u.test(entry.name)).map((entry) => entry.name).sort();
  const windowsSetup = names.filter((name) => name.endsWith("-windows-x64-setup.exe"));
  const zips = names.filter((name) => name.endsWith(".zip"));
  if (windowsSetup.length !== 1 || zips.length !== 1 || !names.includes("latest.yml")) throw new Error("Missing x64 installer, zip or update feed");
  const installerScratch = path.join(scratch, "installer");
  const nsisPayload = path.join(installerScratch, "$PLUGINSDIR", "app-64.7z");
  const extracted = path.join(scratch, "app");
  const zipExtracted = path.join(scratch, "zip");
  const extractor = path.join(process.env.ProgramFiles, "7-Zip", "7z.exe");
  const extract = (archive, to, ...files) => execFileSync(extractor, ["x", "-y", `-o${to}`, archive, ...files], { stdio: "inherit" });
  extract(path.join(release, windowsSetup[0]), installerScratch, "$PLUGINSDIR/app-64.7z");
  extract(nsisPayload, extracted);
  extract(path.join(release, zips[0]), zipExtracted);
  await checkPayload(extracted, true);
  await checkPayload(zipExtracted, true);

  const candidate = path.join(release, "mxc-candidate");
  const assets = {};
  await mkdir(path.join(candidate, "assets"), { recursive: true });
  for (const name of names) {
    const file = path.join(candidate, "assets", name);
    await cp(path.join(release, name), file, { force: false, errorOnExist: true });
    assets[name] = await hashReleaseFile(file);
  }
  await writeFile(path.join(candidate, "candidate.json"), `${JSON.stringify({
    schema: 1, arch: "x64", sourceSha: GITHUB_SHA, runId: GITHUB_RUN_ID, producerRunId: GATE_RUN,
    payloadSha256: GATE_PAYLOAD, executableSha256: summary.executableSha256, assets,
  }, null, 2)}\n`);
} else throw new Error("Expected prepare or complete for the retained x64 candidate");
