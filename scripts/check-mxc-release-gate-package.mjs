// Checks a release-gate record against a Windows build. A verified release must ship one keyed to the payload digest it
// names. An ordinary build is never reported verified and never fails: without a record it is ungated, and a record it
// carries is reported unverified and left unread. Before packaging, --supplied checks the record folder a native-verify run produced.
// The check writes nothing.
// Usage: node scripts/check-mxc-release-gate-package.mjs --package <resources> --arch <x64|arm64> [--verified --payload-sha256 <hex>]
//        node scripts/check-mxc-release-gate-package.mjs --supplied <folder> --arch <x64|arm64> --payload-sha256 <hex>
import { createHash } from "node:crypto";
import { createReadStream, lstatSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import PINS from "../src/permissions/mxc-launcher-pins.json" with { type: "json" };
import { MXC_RELEASE_GATE_RECORD_MAX_BYTES, parseMxcReleaseGateRecord, readMxcReleaseGateRecordShape } from "./lib/mxc-release-gate-record-format.mjs";
import { measureMxcReleasePayload, measureMxcReleasePayloadIdentity, mxcReleasePayloadSha256 } from "./lib/mxc-release-payload.mjs";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const ARCHES = ["x64", "arm64"];
const SHA256 = /^[a-f0-9]{64}$/u;

function buildPins(arch, appVersion, pins) {
  if (!ARCHES.includes(arch)) throw new Error(`Unsupported release-gate architecture: ${arch}`);
  const version = appVersion ?? JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8")).version;
  const launcherSha256 = pins?.targets?.[`win32-${arch}`]?.launcher?.sha256;
  if (typeof launcherSha256 !== "string") throw new Error(`Missing launcher pin for win32-${arch}`);
  return { appVersion: version, launcherSha256 };
}

function readRecordFile(file) {
  const entry = lstatSync(file, { throwIfNoEntry: false });
  if (entry === undefined || !entry.isFile() || entry.size > MXC_RELEASE_GATE_RECORD_MAX_BYTES) {
    throw new Error(`Release-gate record is not a regular file within the size cap: ${file}`);
  }
  return readFileSync(file, "utf8");
}

function requireObserved(evidence, file) {
  const unobserved = Object.entries(evidence).filter(([, observed]) => observed !== true).map(([field]) => field);
  if (unobserved.length > 0) throw new Error(`Release-gate record does not observe ${unobserved.join(", ")}: ${file}`);
}

function requireDigest(payloadSha256) {
  if (typeof payloadSha256 !== "string" || !SHA256.test(payloadSha256)) throw new Error("Verified release names no payload digest");
}

export async function checkMxcReleaseGatePackage({ resources, arch, verified, payloadSha256, appVersion, pins = PINS }) {
  if (verified) requireDigest(payloadSha256);
  const build = buildPins(arch, appVersion, pins);
  const file = path.join(resources, "mxc-release-gate", `${arch}.json`);
  const present = lstatSync(file, { throwIfNoEntry: false }) !== undefined;
  if (!verified) return { status: present ? "unverified" : "ungated", file };
  if (!present) throw new Error(`Verified release ships no release-gate record: ${file}`);
  const text = readRecordFile(file);
  const payload = await measureMxcReleasePayload(resources, arch);
  const payloadIdentity = await measureMxcReleasePayloadIdentity(resources, arch);
  const parsed = parseMxcReleaseGateRecord(text, { ...build, arch, payload, payloadIdentity });
  if (!parsed.ok) throw new Error(`Release-gate record refused (${parsed.reason}): ${file}`);
  requireObserved(parsed.evidence, file);
  const measured = mxcReleasePayloadSha256(payload);
  if (verified && measured !== payloadSha256) throw new Error(`Release-gate record is keyed to another payload (${payloadSha256}, package ${measured}): ${file}`);
  return { status: "verified", file, payloadSha256: measured };
}

export async function checkSuppliedMxcReleaseGateRecord({ directory, arch, payloadSha256, receiptFile, appVersion, pins = PINS }) {
  requireDigest(payloadSha256);
  const build = buildPins(arch, appVersion, pins);
  const entry = lstatSync(directory, { throwIfNoEntry: false });
  if (entry === undefined || !entry.isDirectory()) throw new Error(`No release-gate record was supplied: ${directory}`);
  const names = readdirSync(directory);
  if (names.length !== 1 || names[0] !== `${arch}.json`) throw new Error(`Supplied release-gate folder must hold exactly ${arch}.json: ${directory}`);
  const file = path.join(directory, names[0]);
  const shape = readMxcReleaseGateRecordShape(readRecordFile(file));
  if (!shape.ok) throw new Error(`Release-gate record refused (${shape.reason}): ${file}`);
  const { record } = shape;
  if (record.arch !== arch) throw new Error(`Release-gate record refused (wrong-arch): ${file}`);
  if (record.appVersion !== build.appVersion || record.launcherSha256 !== build.launcherSha256) throw new Error(`Release-gate record refused (build-mismatch): ${file}`);
  if (mxcReleasePayloadSha256(record.payload) !== payloadSha256) throw new Error(`Release-gate record is keyed to another payload (${payloadSha256}): ${file}`);
  requireObserved(record.evidence, file);
  if (receiptFile !== undefined) {
    if (!record.receiptSha256 || !lstatSync(receiptFile, { throwIfNoEntry: false })?.isFile()) {
      throw new Error("Release-gate record requires its retained receipt");
    }
    const hash = createHash("sha256");
    for await (const bytes of createReadStream(receiptFile)) hash.update(bytes);
    if (hash.digest("hex") !== record.receiptSha256) throw new Error("Release-gate record does not match the retained receipt");
  }
  return { status: "supplied", file };
}

const USAGE = "Usage: check-mxc-release-gate-package.mjs --package <resources> --arch <x64|arm64> [--verified --payload-sha256 <hex>]"
  + " | --supplied <folder> --arch <x64|arm64> --payload-sha256 <hex>";

export function parseArguments(argv) {
  if (argv[2] !== "--arch") throw new Error(USAGE);
  const arch = argv[3];
  if (argv[0] === "--package" && argv.length === 4) return { resources: path.resolve(argv[1]), arch, verified: false };
  if (argv[0] === "--package" && argv.length === 7 && argv[4] === "--verified" && argv[5] === "--payload-sha256") {
    return { resources: path.resolve(argv[1]), arch, verified: true, payloadSha256: argv[6] };
  }
  if (argv[0] === "--supplied" && argv.length === 6 && argv[4] === "--payload-sha256") {
    return { supplied: true, directory: path.resolve(argv[1]), arch, payloadSha256: argv[5] };
  }
  throw new Error(USAGE);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    const options = parseArguments(process.argv.slice(2));
    if (options.supplied) {
      const { file } = await checkSuppliedMxcReleaseGateRecord(options);
      process.stdout.write(`release gate: supplied record ${file} is keyed to payload ${options.payloadSha256}\n`);
    } else {
      const { status, file, payloadSha256 } = await checkMxcReleaseGatePackage(options);
      process.stdout.write(status === "ungated"
        ? `release gate: ungated (no record at ${file}); extension containers stay unavailable in this build\n`
        : status === "unverified"
          ? `release gate: unverified (record at ${file} not checked; only --verified checks it)\n`
          : `release gate: verified record ${file} matches this package (payload ${payloadSha256})\n`);
    }
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}
