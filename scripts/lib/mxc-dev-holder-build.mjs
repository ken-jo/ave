import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";

// Present in every dev-holder module the main bundle can load. A release payload must contain none of it.
export const MXC_DEV_HOLDER_MARKER = "ave-mxc-dev-holder:v1";
export const MXC_DEV_HOLDER_PINS_FILE = "mxc-dev-holder-pins.json";
const SUPERVISOR_ENTRY = "mxc-extension-supervisor.js";

/** Only the development launcher's main watcher opts in. Every other build, the installer build included, is off. */
export function mxcDevHolderBuild(environment = process.env) {
  const value = environment.AVE_MXC_DEV_HOLDER_BUILD;
  if (value !== undefined && value !== "0" && value !== "1") throw new Error("Invalid development holder build flag");
  return value === "1";
}

const sha256 = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");
const electronDigests = new Map();

/** Top-level Electron runtime files; logs Electron writes beside itself are not runtime. Cached by size and mtime so a watch
 * rebuild does not rehash the runtime. */
function electronPins(directory) {
  const pins = {};
  for (const name of readdirSync(directory).sort()) {
    const file = path.join(directory, name);
    const stats = statSync(file);
    if (!stats.isFile() || /\.log$/iu.test(name)) continue;
    const key = `${file}\0${stats.size}\0${stats.mtimeMs}`;
    if (!electronDigests.has(key)) electronDigests.set(key, sha256(file));
    pins[name] = electronDigests.get(key);
  }
  return pins;
}

/** The supervisor entry and every chunk it imports, statically or dynamically, from the build metafile. */
export function supervisorClosure(metafile, outdir, absWorkingDir) {
  const outputs = new Map(Object.entries(metafile.outputs).map(([file, output]) => [
    path.relative(outdir, path.resolve(absWorkingDir, file)).split(path.sep).join("/"), output,
  ]));
  if (!outputs.has(SUPERVISOR_ENTRY)) throw new Error("Development holder build has no supervisor entry");
  const closure = new Set();
  const visit = (relative) => {
    if (closure.has(relative)) return;
    const output = outputs.get(relative);
    if (output === undefined) throw new Error(`Development holder supervisor import is not a build output: ${relative}`);
    closure.add(relative);
    for (const { path: imported, external } of output.imports) {
      if (external) continue;
      visit(path.relative(outdir, path.resolve(absWorkingDir, imported)).split(path.sep).join("/"));
    }
  };
  visit(SUPERVISOR_ENTRY);
  return [...closure].sort();
}

/** Pin what the development holder stages. Without an Electron runtime or the job helper no pins are written, and the
 * holder then reports itself unavailable. */
export function writeMxcDevHolderPins({ repoRoot, outdir, metafile, arch, jobSha256, launcherPins }) {
  const target = path.join(outdir, MXC_DEV_HOLDER_PINS_FILE);
  rmSync(target, { force: true });
  const electronDirectory = path.join(repoRoot, "node_modules", "electron", "dist");
  if (!["x64", "arm64"].includes(arch) || jobSha256 === null || !existsSync(path.join(electronDirectory, "electron.exe"))) return false;
  const nodeModules = path.join(repoRoot, "node_modules");
  const sdk = Object.fromEntries(Object.keys({ ...launcherPins.sdk.files, ...launcherPins.sdk.architectures[arch] }).sort()
    .map((relative) => [relative, sha256(path.join(nodeModules, relative))]));
  const supervisor = Object.fromEntries(supervisorClosure(metafile, outdir, repoRoot)
    .map((relative) => [relative, sha256(path.join(outdir, relative))]));
  const pins = { version: 1, marker: MXC_DEV_HOLDER_MARKER, arch, job: jobSha256, electron: electronPins(electronDirectory), sdk, supervisor };
  writeFileSync(target, `${JSON.stringify(pins, null, 2)}\n`, "utf8");
  return true;
}

function* scripts(directory) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) yield* scripts(file);
    else if (/\.(?:c|m)?js$/u.test(entry.name)) yield file;
  }
}

// A release package carries no development holder: the build record says so, no pins file exists, and no entry or chunk
// contains the marker the development holder modules carry.
export function assertNoMxcDevHolderPayload(directory) {
  const manifest = JSON.parse(readFileSync(path.join(directory, "bundle-manifest.json"), "utf8"));
  if (manifest.mxcDevHolder !== false) throw new Error("Development holder build record is not off");
  if (existsSync(path.join(directory, MXC_DEV_HOLDER_PINS_FILE))) throw new Error("Development holder pins are in the package payload");
  for (const file of scripts(directory)) {
    if (readFileSync(file, "utf8").includes(MXC_DEV_HOLDER_MARKER)) {
      throw new Error(`Development holder code is in the package payload: ${path.relative(directory, file).split(path.sep).join("/")}`);
    }
  }
}
