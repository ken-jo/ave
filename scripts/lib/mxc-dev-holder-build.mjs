import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { builtinModules } from "node:module";
import path from "node:path";

// Present in every dev-holder module the main bundle can load. A release payload must contain none of it.
export const MXC_DEV_HOLDER_MARKER = "ave-mxc-dev-holder:v1";
export const MXC_DEV_HOLDER_PINS_FILE = "mxc-dev-holder-pins.json";
const SUPERVISOR_ENTRY = "mxc-extension-supervisor.js";
// Ave's own container children; a development build runs each from the staged copy.
const CHILD_ENTRIES = ["plugin-child-main.js", "memory-map-child.js", "browser-code-sandbox-child.js"];

/** Only the development launcher's main watcher opts in. Every other build, the installer build included, is off. */
export function mxcDevHolderBuild(environment = process.env) {
  const value = environment.AVE_MXC_DEV_HOLDER_BUILD;
  if (value !== undefined && value !== "0" && value !== "1") throw new Error("Invalid development holder build flag");
  return value === "1";
}

const sha256 = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");
const electronDigests = new Map();
/** Cached by size and mtime so a watch rebuild does not rehash unchanged runtime files. */
function cachedSha256(file, stats = statSync(file)) {
  const key = `${file}\0${stats.size}\0${stats.mtimeMs}`;
  if (!electronDigests.has(key)) electronDigests.set(key, sha256(file));
  return electronDigests.get(key);
}

/** Top-level Electron runtime files; logs Electron writes beside itself are not runtime. Cached by size and mtime so a watch
 * rebuild does not rehash the runtime. */
function electronPins(directory) {
  const pins = {};
  for (const name of readdirSync(directory).sort()) {
    const file = path.join(directory, name);
    const stats = statSync(file);
    if (!stats.isFile() || /\.log$/iu.test(name)) continue;
    pins[name] = cachedSha256(file, stats);
  }
  return pins;
}

/** An entry (the supervisor by default) and every chunk it imports, statically or dynamically, from the build metafile. */
export function supervisorClosure(metafile, outdir, absWorkingDir, entry = SUPERVISOR_ENTRY) {
  const outputs = new Map(Object.entries(metafile.outputs).map(([file, output]) => [
    path.relative(outdir, path.resolve(absWorkingDir, file)).split(path.sep).join("/"), output,
  ]));
  if (!outputs.has(entry)) throw new Error(`Development holder build has no ${entry} entry`);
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
  visit(entry);
  return [...closure].sort();
}

// A by-name load the bundler cannot see: `createRequire(import.meta.url)("name")`, also as minified.
const RUNTIME_REQUIRE = /\(import\.meta\.url\)+\s*\(\s*["']([^"']+)["']\s*\)/gu;
// The same through a bound name: `const r = createRequire(import.meta.url); r("name")`.
const BOUND_REQUIRE = /([A-Za-z_$][\w$]*)\s*=\s*[\w$.]+\(import\.meta\.url\)(?!\s*\()/gu;
const literalCalls = (text, name) => text.matchAll(new RegExp(`(?<![\\w$.])${name.replaceAll("$", "\\$")}\\(\\s*["']([^"']+)["']\\s*\\)`, "gu"));
// Resolved by the runtime itself, never from a folder; `original-fs` is Electron's.
const BUILTINS = new Set([...builtinModules, "original-fs"]);
const packageName = (specifier) => specifier.split("/").slice(0, specifier.startsWith("@") ? 2 : 1).join("/");

/** Every bare name the supervisor closure loads: the bundle's external imports and its by-name runtime requires. */
export function supervisorBareNames(metafile, outdir, absWorkingDir, closure) {
  const wanted = new Set(closure);
  const names = new Map();
  for (const [file, output] of Object.entries(metafile.outputs)) {
    const relative = path.relative(outdir, path.resolve(absWorkingDir, file)).split(path.sep).join("/");
    if (!wanted.has(relative)) continue;
    for (const { path: imported, external } of output.imports) if (external) names.set(imported, relative);
    const text = readFileSync(path.resolve(absWorkingDir, file), "utf8");
    for (const [, specifier] of text.matchAll(RUNTIME_REQUIRE)) names.set(specifier, relative);
    for (const [, bound] of text.matchAll(BOUND_REQUIRE)) for (const [, specifier] of literalCalls(text, bound)) names.set(specifier, relative);
  }
  return names;
}

/** The staged supervisor resolves a bare name through the staged `node_modules` beside its app folder and, past it, through
 * every folder up to the drive root. Refuse a bare name the staged packages do not answer. */
export function assertSupervisorBareNamesStaged(names, stagedPackages) {
  const staged = new Set(stagedPackages);
  for (const [specifier, file] of names) {
    if (specifier.startsWith("node:") || BUILTINS.has(specifier) || specifier.startsWith(".") || staged.has(packageName(specifier))) continue;
    throw new Error(`Development holder supervisor code names an unstaged package: ${specifier} in ${file}`);
  }
}

// Native binaries a package ships for every platform; like the installer, only this host's are staged.
const PLATFORM_BINARY = /^onnxruntime-node\/bin\/napi-v\d+\/([^/]+)\/([^/]+)\//u;
const forThisHost = (relative, arch) => {
  const binary = PLATFORM_BINARY.exec(relative);
  return binary === null || (binary[1] === "win32" && binary[2] === arch);
};

/** Every file of each named package and of its runtime dependencies, keyed by its path under `node_modules`, in the
 * checkout's own nesting so the staged copy resolves exactly as the checkout does. A dependency's own `node_modules` is
 * walked as that dependency, never wholesale. */
function packageTreePins(repoRoot, names, arch) {
  const nodeModules = path.join(repoRoot, "node_modules");
  const folders = new Set();
  const resolveFrom = (name, from) => {
    for (let directory = from; ; directory = path.dirname(directory)) {
      const candidate = path.join(directory, "node_modules", ...name.split("/"));
      if (existsSync(path.join(candidate, "package.json"))) return candidate;
      if (directory === repoRoot || directory === path.dirname(directory)) return undefined;
    }
  };
  const visit = (name, from, optional) => {
    const folder = resolveFrom(name, from);
    if (folder === undefined) {
      if (optional) return;
      throw new Error(`Development holder package is not installed: ${name}`);
    }
    if (folders.has(folder)) return;
    folders.add(folder);
    const manifest = JSON.parse(readFileSync(path.join(folder, "package.json"), "utf8"));
    for (const dependency of Object.keys(manifest.dependencies ?? {})) visit(dependency, folder, false);
    for (const dependency of Object.keys(manifest.optionalDependencies ?? {})) visit(dependency, folder, true);
  };
  for (const name of names) visit(name, repoRoot, false);
  const pins = {};
  const walk = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) { if (entry.name !== "node_modules") walk(file); }
      else if (entry.isFile()) {
        const relative = path.relative(nodeModules, file).split(path.sep).join("/");
        if (forThisHost(relative, arch)) pins[relative] = cachedSha256(file);
      }
    }
  };
  for (const folder of [...folders].sort()) walk(folder);
  return Object.fromEntries(Object.entries(pins).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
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
  // The supervisor and the children share one staged app folder, its pinned package.json and the staged packages.
  const closure = [...new Set([SUPERVISOR_ENTRY, ...CHILD_ENTRIES].flatMap((entry) => supervisorClosure(metafile, outdir, repoRoot, entry)))].sort();
  const names = supervisorBareNames(metafile, outdir, repoRoot, closure);
  const sdkPackages = new Set(Object.keys(sdk).map(packageName));
  const packages = [...new Set([...names.keys()].filter((name) => !name.startsWith("node:") && !BUILTINS.has(name) && !name.startsWith("."))
    .map(packageName).filter((name) => !sdkPackages.has(name)))].sort();
  const modules = packageTreePins(repoRoot, packages, arch);
  const shared = Object.keys(modules).find((relative) => Object.hasOwn(sdk, relative));
  if (shared !== undefined) throw new Error(`Development holder package file is also pinned as an SDK file: ${shared}`);
  assertSupervisorBareNamesStaged(names, [...sdkPackages, ...packages]);
  const app = Object.fromEntries(closure.map((relative) => [relative, sha256(path.join(outdir, relative))]));
  const pins = { version: 2, marker: MXC_DEV_HOLDER_MARKER, arch, job: jobSha256, electron: electronPins(electronDirectory), sdk, modules, app };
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
