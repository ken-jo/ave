// Writes the Windows release-gate record (contract fields 8-13) that the packaged build ships as
// `mxc-release-gate/<arch>.json`. Input: the packaged probe's output for an installed package, and that package's
// resources folder. The record names the containment payload it was measured against; any other package refuses it.
// Prints the record path and the payload digest that keys its workflow artifact.
// Usage: node scripts/write-mxc-release-gate-record.mjs --arch <x64|arm64> --probe-output <file> --package <resources>
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import PINS from "../src/permissions/mxc-launcher-pins.json" with { type: "json" };
import { measureMxcReleasePayload, measureMxcReleasePayloadIdentity, mxcReleasePayloadSha256, sameMxcReleasePayload } from "./lib/mxc-release-payload.mjs";
import { readMxcReleaseGateObserved } from "./lib/mxc-release-gate-record-format.mjs";

const ROOT = fileURLToPath(new URL("../", import.meta.url));

export const MXC_RELEASE_GATE_FIELDS = Object.freeze([
  "ownProxySucceeded", "otherListenerRefused", "directEgressRefused",
  "forgedLabelsAttributed", "noWorkerPort", "reparseSubstitutionRefused",
]);
/** The packaged probe observation that measures each field. */
export const MXC_RELEASE_GATE_ROWS = Object.freeze({
  ownProxySucceeded: "release-gate-own-proxy",
  otherListenerRefused: "release-gate-other-listener-refused",
  directEgressRefused: "release-gate-direct-egress-refused",
  forgedLabelsAttributed: "release-gate-forged-labels-attributed",
  noWorkerPort: "release-gate-no-worker-port",
  reparseSubstitutionRefused: "release-gate-reparse-substitution-refused",
});
export const MXC_RELEASE_GATE_PROBE = "packaged-extension-process";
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
  const egress = observations.find((row) => row?.name === MXC_RELEASE_GATE_ROWS.directEgressRefused);
  if (readMxcReleaseGateObserved(egress?.observed) === undefined) throw new Error("Release gate recorded no inbound observation");
  const named = probeOutput.payload;
  if (named === null || typeof named !== "object" || Array.isArray(named) || !sameMxcReleasePayload(named, payload)) {
    throw new Error("Packaged probe measured another payload than this package");
  }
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
  assertProbeOutput(probeOutput, arch, payload);
  return {
    schema: 3, platform: "win32", arch, appVersion, launcherSha256,
    payload: Object.fromEntries(Object.keys(payload).sort().map((key) => [key, payload[key]])),
    payloadIdentity: { asarHeaderSha256: identity.asarHeaderSha256, sizes: Object.fromEntries(Object.keys(sizes).sort().map((key) => [key, sizes[key]])) },
    observationsSha256: createHash("sha256").update(JSON.stringify(probeOutput.observations)).digest("hex"),
    evidence: Object.fromEntries(MXC_RELEASE_GATE_FIELDS.map((field) => [field, true])),
    observed: readMxcReleaseGateObserved(probeOutput.observations.find((row) => row.name === MXC_RELEASE_GATE_ROWS.directEgressRefused).observed),
  };
}

export function mxcReleaseGateRecordFile(root, arch) {
  return path.join(root, "resources", "mxc-release-gate", `${arch}.json`);
}

export async function writeMxcReleaseGateRecord({ arch, probeOutputFile, packageResources, root = ROOT, pins = PINS }) {
  const { version } = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
  const probeOutput = JSON.parse(readFileSync(probeOutputFile, "utf8"));
  const payload = await measureMxcReleasePayload(packageResources, arch);
  const identity = await measureMxcReleasePayloadIdentity(packageResources, arch);
  const record = buildMxcReleaseGateRecord({ appVersion: version, arch, probeOutput, payload, identity, pins });
  const file = mxcReleaseGateRecordFile(root, arch);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(record, null, 2)}\n`);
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
