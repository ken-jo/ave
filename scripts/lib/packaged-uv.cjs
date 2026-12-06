const { createHash } = require("node:crypto");
const { existsSync, readFileSync, readdirSync } = require("node:fs");
const { join } = require("node:path");
const { gunzipSync } = require("node:zlib");

function packagedUvError(message, samples = []) {
  return Object.assign(new Error(message), { samples });
}

// Checks resources/uv holds exactly one target with only the compressed binary, its metadata
// digest matches the inflated binary, and the uv notice ships. Returns the target name.
// `expected`, when given, is the exact platform-arch target the package must hold.
function assertPackagedUv(resourcesDir, expected) {
  const uvDir = join(resourcesDir, "uv");
  if (!existsSync(uvDir)) throw packagedUvError(`packaged uv resource missing: ${uvDir}`);
  const targets = readdirSync(uvDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name);
  if (targets.length !== 1) {
    throw packagedUvError(`packaged uv resource must contain exactly one target; found ${targets.join(", ")}`, targets);
  }
  const [target] = targets;
  if (expected && target !== expected) {
    throw packagedUvError(`packaged uv target ${target} does not match ${expected}`);
  }

  const targetDir = join(uvDir, target);
  const bin = target.startsWith("win32-") ? "uv.exe" : "uv";
  const files = new Set(readdirSync(targetDir));
  if (files.has(bin)) throw packagedUvError(`raw uv binary leaked into package: ${join(targetDir, bin)}`, [...files]);
  if (!files.has(`${bin}.gz`)) {
    throw packagedUvError(`compressed uv archive missing: ${join(targetDir, `${bin}.gz`)}`, [...files]);
  }
  const metaPath = join(targetDir, "uv.meta.json");
  if (!files.has("uv.meta.json")) throw packagedUvError(`packaged uv metadata missing: ${metaPath}`, [...files]);
  const meta = JSON.parse(readFileSync(metaPath, "utf8"));
  if (typeof meta.binarySha256 !== "string" || !/^[0-9a-f]{64}$/.test(meta.binarySha256)) {
    throw packagedUvError(`packaged uv metadata has invalid binarySha256: ${metaPath}`);
  }
  const compressedBin = join(targetDir, `${bin}.gz`);
  const actual = createHash("sha256").update(gunzipSync(readFileSync(compressedBin))).digest("hex");
  if (actual !== meta.binarySha256) {
    throw packagedUvError(`packaged uv binary SHA mismatch: expected ${meta.binarySha256}, got ${actual}: ${compressedBin}`);
  }

  const license = join(resourcesDir, "licenses", "uv", "LICENSE-MIT");
  if (!existsSync(license)) throw packagedUvError(`uv license notice missing: ${license}`);
  return target;
}

module.exports = { assertPackagedUv };
