// Writes the Windows release-gate record (contract fields 8-13) that the packaged build ships as
// `mxc-release-gate/<arch>.json`. Input: the native release gate's observations for this exact version.
// Usage: node scripts/write-mxc-release-gate-record.mjs --arch <x64|arm64> --observations <file>
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import PINS from "../src/permissions/mxc-launcher-pins.json" with { type: "json" };

const ROOT = fileURLToPath(new URL("../", import.meta.url));

export const MXC_RELEASE_GATE_FIELDS = Object.freeze([
  "ownProxySucceeded", "otherListenerRefused", "directEgressRefused",
  "forgedLabelsAttributed", "noWorkerPort", "reparseSubstitutionRefused",
]);
const ARCHES = ["x64", "arm64"];

export function buildMxcReleaseGateRecord({ appVersion, arch, observations, pins = PINS }) {
  if (!ARCHES.includes(arch)) throw new Error(`Unsupported release-gate architecture: ${arch}`);
  if (typeof appVersion !== "string" || !/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]+)?$/u.test(appVersion)) throw new Error("Invalid app version");
  const launcherSha256 = pins?.targets?.[`win32-${arch}`]?.launcher?.sha256;
  if (typeof launcherSha256 !== "string" || !/^[a-f0-9]{64}$/u.test(launcherSha256)) throw new Error(`Missing launcher pin for win32-${arch}`);
  if (observations === null || typeof observations !== "object" || Array.isArray(observations)) throw new Error("Observations must be an object");
  const unknown = Object.keys(observations).find((key) => !MXC_RELEASE_GATE_FIELDS.includes(key));
  if (unknown !== undefined) throw new Error(`Unknown release-gate observation: ${unknown}`);
  const missing = MXC_RELEASE_GATE_FIELDS.find((field) => observations[field] !== true);
  if (missing !== undefined) throw new Error(`Release gate did not observe ${missing}`);
  return {
    schema: 1, platform: "win32", arch, appVersion, launcherSha256,
    evidence: Object.fromEntries(MXC_RELEASE_GATE_FIELDS.map((field) => [field, true])),
  };
}

export function mxcReleaseGateRecordFile(root, arch) {
  return path.join(root, "resources", "mxc-release-gate", `${arch}.json`);
}

export function writeMxcReleaseGateRecord({ arch, observationsFile, root = ROOT, pins = PINS }) {
  const { version } = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
  const observations = JSON.parse(readFileSync(observationsFile, "utf8"));
  const record = buildMxcReleaseGateRecord({ appVersion: version, arch, observations, pins });
  const file = mxcReleaseGateRecordFile(root, arch);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(record, null, 2)}\n`);
  return file;
}

export function parseArguments(argv) {
  if (argv.length !== 4 || argv[0] !== "--arch" || argv[2] !== "--observations") {
    throw new Error("Usage: write-mxc-release-gate-record.mjs --arch <x64|arm64> --observations <file>");
  }
  return { arch: argv[1], observationsFile: path.resolve(argv[3]) };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    process.stdout.write(`${writeMxcReleaseGateRecord(parseArguments(process.argv.slice(2)))}\n`);
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}
