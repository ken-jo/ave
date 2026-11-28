// Checks the release-gate record a packaged Windows build ships against that package. A record present is always
// checked; a verified release (--verified) must ship one. A build without a record is reported ungated: it never
// enables extension containers. The check writes nothing.
// Usage: node scripts/check-mxc-release-gate-package.mjs --package <resources> --arch <x64|arm64> [--verified]
import { lstatSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import PINS from "../src/permissions/mxc-launcher-pins.json" with { type: "json" };
import { MXC_RELEASE_GATE_RECORD_MAX_BYTES, parseMxcReleaseGateRecord } from "./lib/mxc-release-gate-record-format.mjs";
import { measureMxcReleasePayload, measureMxcReleasePayloadIdentity } from "./lib/mxc-release-payload.mjs";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const ARCHES = ["x64", "arm64"];

export async function checkMxcReleaseGatePackage({ resources, arch, verified, appVersion, pins = PINS }) {
  if (!ARCHES.includes(arch)) throw new Error(`Unsupported release-gate architecture: ${arch}`);
  const file = path.join(resources, "mxc-release-gate", `${arch}.json`);
  const entry = lstatSync(file, { throwIfNoEntry: false });
  if (entry === undefined) {
    if (verified) throw new Error(`Verified release ships no release-gate record: ${file}`);
    return { status: "ungated", file };
  }
  if (!entry.isFile() || entry.size > MXC_RELEASE_GATE_RECORD_MAX_BYTES) throw new Error(`Release-gate record is not a regular file within the size cap: ${file}`);
  const version = appVersion ?? JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8")).version;
  const launcherSha256 = pins?.targets?.[`win32-${arch}`]?.launcher?.sha256;
  if (typeof launcherSha256 !== "string") throw new Error(`Missing launcher pin for win32-${arch}`);
  const payload = await measureMxcReleasePayload(resources, arch);
  const payloadIdentity = await measureMxcReleasePayloadIdentity(resources, arch);
  const parsed = parseMxcReleaseGateRecord(readFileSync(file, "utf8"), { appVersion: version, arch, launcherSha256, payload, payloadIdentity });
  if (!parsed.ok) throw new Error(`Release-gate record refused (${parsed.reason}): ${file}`);
  const unobserved = Object.entries(parsed.evidence).filter(([, observed]) => observed !== true).map(([field]) => field);
  if (unobserved.length > 0) throw new Error(`Release-gate record does not observe ${unobserved.join(", ")}: ${file}`);
  return { status: "verified", file };
}

const USAGE = "Usage: check-mxc-release-gate-package.mjs --package <resources> --arch <x64|arm64> [--verified]";

export function parseArguments(argv) {
  const verified = argv.length === 5 && argv[4] === "--verified";
  if ((argv.length !== 4 && !verified) || argv[0] !== "--package" || argv[2] !== "--arch") throw new Error(USAGE);
  return { resources: path.resolve(argv[1]), arch: argv[3], verified };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    const { status, file } = await checkMxcReleaseGatePackage(parseArguments(process.argv.slice(2)));
    process.stdout.write(status === "ungated"
      ? `release gate: ungated (no record at ${file}); extension containers stay unavailable in this build\n`
      : `release gate: verified record ${file} matches this package\n`);
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}
