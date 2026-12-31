// Collect the dependency notices from the same locked, target-specific cache the offline build requires.
import { execFileSync } from "node:child_process";
import { lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { macosHolderSweepToolchain } from "../build-macos-holder-sweep.mjs";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const TARGET = "aarch64-apple-darwin";
const MIT_OPTIONS = new Set(["MIT", "MIT OR Apache-2.0", "Unlicense OR MIT"]);

function noticeText(pkg, cache) {
  const folder = dirname(pkg.manifest_path);
  const files = ["LICENSE-MIT"];
  if (pkg.license === "(MIT OR Apache-2.0) AND Unicode-3.0") files.push("LICENSE-UNICODE");
  else if (!MIT_OPTIONS.has(pkg.license)) throw new Error("Unreviewed macOS core dependency license");
  if (!pkg.source?.startsWith("registry+") || !realpathSync(folder).startsWith(cache + sep)) {
    throw new Error("Unexpected macOS core dependency source");
  }
  const texts = files.map(name => {
    const file = join(folder, name);
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.size === 0 || stat.size > 1024 * 1024) throw new Error("Invalid macOS core notice");
    const text = readFileSync(file, "utf8").trimEnd();
    if (!text) throw new Error("Invalid macOS core notice");
    return text;
  });
  return [`${pkg.name} ${pkg.version}`, ...texts].join("\n\n");
}

export function installMacosAveCoreNotices(resourcesDir) {
  const toolchain = macosHolderSweepToolchain(ROOT);
  const rustup = resolve(process.env.RUSTUP_HOME ?? join(homedir(), ".rustup"));
  const bin = join(rustup, "toolchains", `${toolchain}-${TARGET}`, "bin");
  const cargoHome = resolve(process.env.CARGO_HOME ?? join(homedir(), ".cargo"));
  const manifest = join(ROOT, "native", "ave-core", "Cargo.toml");
  const metadata = JSON.parse(execFileSync(join(bin, "cargo"), [
    "metadata", "--format-version", "1", "--locked", "--offline", "--filter-platform", TARGET, "--manifest-path", manifest,
  ], {
    cwd: ROOT, encoding: "utf8", shell: false,
    env: { PATH: "/usr/bin:/bin", HOME: homedir(), CARGO_HOME: cargoHome, RUSTC: join(bin, "rustc") },
  }));
  const cache = realpathSync(join(cargoHome, "registry", "src"));
  const packages = metadata.packages.filter(pkg => pkg.id !== metadata.resolve.root);
  if (packages.length === 0 || !metadata.packages.some(pkg => pkg.id === metadata.resolve.root && pkg.name === "ave-core")) {
    throw new Error("Missing macOS core dependency graph");
  }
  const notices = packages.map(pkg => noticeText(pkg, cache));
  const licenses = join(resourcesDir, "licenses");
  if (!lstatSync(licenses).isDirectory()) throw new Error("Missing macOS license directory");
  const target = join(licenses, "ave-core");
  mkdirSync(target);
  const intro = `For the Rust ${toolchain} standard library notices, see ../macos-holder-sweep/.`;
  writeFileSync(join(target, "NOTICE.txt"), `${[intro, ...notices].join("\n\n")}\n`, { flag: "wx" });
}
