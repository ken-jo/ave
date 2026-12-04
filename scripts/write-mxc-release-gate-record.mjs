// Writes the Windows release-gate record (contract fields 8-13) that the packaged build ships as
// `mxc-release-gate/<arch>.json`. Input: the packaged probe's output for an installed package, and that package's
// resources folder. The record names the containment payload it was measured against; any other package refuses it.
// Prints the record path and the payload digest that keys its workflow artifact.
// Usage: node scripts/write-mxc-release-gate-record.mjs --arch <x64|arm64> --probe-output <file> --package <resources>
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { releaseGateRows } from "../tools/mxc-probes/packaged-release-gate.mjs";
import { fileURLToPath, pathToFileURL } from "node:url";
import PINS from "../src/permissions/mxc-launcher-pins.json" with { type: "json" };
import { measureMxcReleasePayload, measureMxcReleasePayloadIdentity, mxcReleasePayloadSha256, sameMxcReleasePayload } from "./lib/mxc-release-payload.mjs";
import { MXC_RELEASE_GATE_RECORD_SCHEMA, readMxcReleaseGateObserved } from "./lib/mxc-release-gate-record-format.mjs";

import { MXC_RELEASE_GATE_FIELDS, MXC_RELEASE_GATE_PROBE, MXC_RELEASE_GATE_ROWS, PACKAGED_OBSERVATIONS } from "./lib/mxc-release-gate-probe-contract.mjs";

const ROOT = fileURLToPath(new URL("../", import.meta.url));

const ARCHES = ["x64", "arm64"];

function assertProbeOutput(probeOutput, arch, payload) {
  if (probeOutput === null || typeof probeOutput !== "object" || Array.isArray(probeOutput)) throw new Error("Probe output must be an object");
  if (probeOutput.probe !== MXC_RELEASE_GATE_PROBE) throw new Error("Probe output is not from the packaged probe");
  if (probeOutput.verdict !== "measured" || probeOutput.nativeVerified !== true || probeOutput.cleanupVerified !== true) {
    throw new Error("Packaged probe did not measure this package");
  }
  if (probeOutput.runtime?.arch !== arch) throw new Error(`Packaged probe ran on another architecture than ${arch}`);
  const { observations } = probeOutput;
  if (!Array.isArray(observations)) throw new Error("Probe output has no observations");
  for (const field of MXC_RELEASE_GATE_FIELDS) {
    const rows = observations.filter((row) => row?.name === MXC_RELEASE_GATE_ROWS[field]);
    if (rows.length !== 1 || rows[0].passed !== true) throw new Error(`Release gate did not observe ${field}`);
  }
  if (observations.length !== PACKAGED_OBSERVATIONS.length || PACKAGED_OBSERVATIONS.some((name) =>
    observations.filter((row) => row?.name === name && row.passed === true).length !== 1)) {
    throw new Error("Packaged probe did not pass exactly one of every required observation");
  }
  const egress = observations.find((row) => row?.name === MXC_RELEASE_GATE_ROWS.directEgressRefused);
  const row13 = observations.find((row) => row?.name === MXC_RELEASE_GATE_ROWS.reparseSubstitutionRefused);
  const observed = readMxcReleaseGateObserved({ inbound: egress?.observed?.inbound, row13: row13?.observed?.row13 });
  if (observed === undefined) throw new Error("Release gate recorded invalid inbound or Row 13 observations");
  const named = probeOutput.payload;
  if (named === null || typeof named !== "object" || Array.isArray(named) || !sameMxcReleasePayload(named, payload)
    || !probeOutput.payloadAfter || !sameMxcReleasePayload(probeOutput.payloadAfter, payload)) {
    throw new Error("Packaged probe measured another payload than this package");
  }
  const measured = new Map();
  for (const field of MXC_RELEASE_GATE_FIELDS) {
    const name = MXC_RELEASE_GATE_ROWS[field];
    const { receipts } = observations.find((row) => row.name === name);
    let measurement;
    if (receipts?.attestation?.candidate && sameMxcReleasePayload(receipts.attestation.candidate, payload)) {
      try {
        measurement = releaseGateRows(receipts).find((row) => row.name === name);
      } catch {
        // A malformed raw receipt cannot certify a row.
      }
    }
    if (measurement?.passed !== true) throw new Error(`Release gate raw observations did not prove ${field}`);
    measured.set(field, measurement.observed);
  }
  const recomputed = readMxcReleaseGateObserved({
    inbound: measured.get("directEgressRefused")?.inbound,
    row13: measured.get("reparseSubstitutionRefused")?.row13,
  });
  if (recomputed === undefined || !isDeepStrictEqual(observed, recomputed)) {
    throw new Error("Release gate summary differs from the raw observations");
  }
  return recomputed;
}

export function buildMxcReleaseGateRecord({ appVersion, arch, probeOutput, payload, identity, pins = PINS }) {
  if (!ARCHES.includes(arch)) throw new Error(`Unsupported release-gate architecture: ${arch}`);
  if (typeof appVersion !== "string" || !/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]+)?$/u.test(appVersion)) throw new Error("Invalid app version");
  const launcherSha256 = pins?.targets?.[`win32-${arch}`]?.launcher?.sha256;
  if (typeof launcherSha256 !== "string" || !/^[a-f0-9]{64}$/u.test(launcherSha256)) throw new Error(`Missing launcher pin for win32-${arch}`);
  if (payload === null || typeof payload !== "object" || Object.keys(payload).length === 0) throw new Error("No measured payload");
  const sizes = identity?.sizes;
  const names = (value) => JSON.stringify(Object.keys(value).sort());
  if (sizes === null || typeof sizes !== "object" || names(sizes) !== names(payload)) {
    throw new Error("Payload identity does not name the measured payload");
  }
  const observed = assertProbeOutput(probeOutput, arch, payload);
  return {
    schema: MXC_RELEASE_GATE_RECORD_SCHEMA, platform: "win32", arch, appVersion, launcherSha256,
    payload: Object.fromEntries(Object.keys(payload).sort().map((key) => [key, payload[key]])),
    payloadIdentity: { asarHeaderSha256: identity.asarHeaderSha256, sizes: Object.fromEntries(Object.keys(sizes).sort().map((key) => [key, sizes[key]])) },
    observationsSha256: createHash("sha256").update(JSON.stringify(probeOutput.observations)).digest("hex"),
    evidence: Object.fromEntries(MXC_RELEASE_GATE_FIELDS.map((field) => [field, true])),
    observed,
  };
}

export function mxcReleaseGateRecordFile(root, arch) {
  return path.join(root, "resources", "mxc-release-gate", `${arch}.json`);
}

export async function writeMxcReleaseGateRecord({ arch, probeOutputFile, packageResources, root = ROOT, pins = PINS }) {
  const { version } = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
  const receipt = readFileSync(probeOutputFile);
  const probeOutput = JSON.parse(receipt.toString("utf8"));
  const payload = await measureMxcReleasePayload(packageResources, arch);
  const identity = await measureMxcReleasePayloadIdentity(packageResources, arch);
  const record = buildMxcReleaseGateRecord({ appVersion: version, arch, probeOutput, payload, identity, pins });
  const receiptSha256 = createHash("sha256").update(receipt).digest("hex");
  const file = mxcReleaseGateRecordFile(root, arch);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify({ ...record, receiptSha256 }, null, 2)}\n`);
  return { file, payloadSha256: mxcReleasePayloadSha256(record.payload) };
}

const USAGE = "Usage: write-mxc-release-gate-record.mjs --arch <x64|arm64> --probe-output <file> --package <resources>";

export function parseArguments(argv) {
  if (argv.length !== 6 || argv[0] !== "--arch" || argv[2] !== "--probe-output" || argv[4] !== "--package") throw new Error(USAGE);
  return { arch: argv[1], probeOutputFile: path.resolve(argv[3]), packageResources: path.resolve(argv[5]) };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    const { file, payloadSha256 } = await writeMxcReleaseGateRecord(parseArguments(process.argv.slice(2)));
    process.stdout.write(`${file}\npayload sha256: ${payloadSha256}\n`);
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}
