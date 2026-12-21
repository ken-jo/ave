import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  assertSystemImports, assertWindowsPathKindInputDigests, assertWindowsPathKindLinkInputs, assertWindowsPathKindMachine,
  windowsPathKindCrateFiles, windowsPathKindCompiler, windowsPathKindSystemEnvironment,
} from "./lib/windows-path-kind-build.mjs";
import { windowsPeImageDigest } from "./lib/windows-path-kind-image-digest.mjs";
import { macosHolderSweepToolchain } from "./build-macos-holder-sweep.mjs";
import { archSpec, parseElfHeader } from "./lib/linux-package-arch.mjs";
import { machoImageDigest } from "./lib/macho-image-digest.mjs";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const SOURCES = ["native/Cargo.toml", "native/Cargo.lock", "native/ave-core/Cargo.toml",
  "native/ave-core/src/main.rs", "native/ave-core/src/windows.rs", "native/ave-core/src/service.rs", "native/ave-core/src/unix.rs"];
const sha256 = data => createHash("sha256").update(data).digest("hex");

function posixCompiler(root, arch) {
  const cpu = { arm64: "aarch64", x64: "x86_64" }[arch];
  const mac = process.platform === "darwin";
  const cross = process.platform === "linux" && process.arch === "arm64" && arch === "x64";
  if (!cpu || (!cross && arch !== process.arch) || (mac ? arch !== "arm64" : process.platform !== "linux")) {
    throw new Error("Unsupported native helper daemon target");
  }
  const target = mac ? "aarch64-apple-darwin" : `${cpu}-unknown-linux-gnu`;
  const toolchain = macosHolderSweepToolchain(root);
  const home = process.env.RUSTUP_HOME ?? join(homedir(), ".rustup");
  const host = cross ? "aarch64-unknown-linux-gnu" : target;
  const bin = join(home, "toolchains", `${toolchain}-${host}`, "bin");
  const env = { PATH: "/usr/bin:/bin" };
  if (cross) env.CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_LINKER = "/usr/bin/x86_64-linux-gnu-gcc";
  if (mac) {
    const version = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).build.mac.minimumSystemVersion;
    if (!/^\d+\.\d+$/u.test(version)) throw new Error("Missing minimum system version");
    env.MACOSX_DEPLOYMENT_TARGET = version;
    env.SDKROOT = execFileSync("/usr/bin/xcrun", ["--show-sdk-path"], { encoding: "utf8" }).trim();
  }
  return { target, toolchain, cargo: join(bin, "cargo"), rustc: join(bin, "rustc"), env,
    profile: "release", profileSettings: {}, rustflags: [`--remap-path-prefix=${home}=/ave/rustup-home`] };
}

export function buildHelperDaemon(root = ROOT, arch = process.arch, outDir = join(root, "resources", "ave-core", arch)) {
  const windows = process.platform === "win32";
  const identity = windows ? windowsPathKindCompiler(root, arch) : posixCompiler(root, arch);
  const staging = mkdtempSync(join(realpathSync(tmpdir()), "ave-core-"));
  try {
    for (let dir = staging; ; dir = dirname(dir)) {
      if (["config", "config.toml"].some(file => existsSync(join(dir, ".cargo", file)))) throw new Error("Unexpected Cargo config");
      if (dirname(dir) === dir) break;
    }
    const sources = {};
    const inputs = windows ? [...SOURCES, ...windowsPathKindCrateFiles(root)] : SOURCES;
    for (const path of inputs) {
      const destination = join(staging, path);
      mkdirSync(dirname(destination), { recursive: true });
      copyFileSync(join(root, path), destination);
      sources[path] = sha256(readFileSync(destination));
    }
    const target = join(staging, "target");
    const cargoHome = join(staging, "cargo-home");
    mkdirSync(cargoHome);
    const profile = Object.entries(identity.profileSettings).flatMap(([key, value]) =>
      ["--config", `profile.${identity.profile}.${key}=${JSON.stringify(value)}`]);
    const stdout = execFileSync(identity.cargo, [
      "build", "--locked", "--offline", "--release", ...profile, "--target", identity.target, "--target-dir", target,
      "--manifest-path", join(staging, "native/Cargo.toml"), "--bin", "ave-core",
    ], {
      cwd: staging, encoding: "utf8", windowsHide: true,
      env: {
        ...(windows ? windowsPathKindSystemEnvironment(identity.inputs.systemRoot) : identity.env),
        TEMP: staging, TMP: staging, TMPDIR: staging,
        CARGO_HOME: cargoHome, RUSTC: identity.rustc, RUSTUP_AUTO_INSTALL: "0",
        CARGO_ENCODED_RUSTFLAGS: [...identity.rustflags, `--remap-path-prefix=${staging}=.`].join("\x1f"),
      },
    });
    const output = join(target, identity.target, identity.profile);
    const name = windows ? "ave-core.exe" : "ave-core";
    const bytes = readFileSync(join(output, name));
    if (windows) {
      assertWindowsPathKindLinkInputs(stdout, identity, staging, join(output, "deps", "ave_core.exe"));
      assertWindowsPathKindInputDigests(identity.inputs);
      assertWindowsPathKindMachine(bytes, arch);
      assertSystemImports(bytes, "ave-core");
    }
    if (process.platform === "linux" && parseElfHeader(bytes)?.machine !== archSpec(arch).machine) {
      throw new Error("Wrong helper daemon architecture");
    }
    const exe = join(outDir, name);
    const imageSha256 = windows ? windowsPeImageDigest(bytes) : process.platform === "darwin" ? machoImageDigest(bytes) : sha256(bytes);
    const receipt = { arch, sources, identity, imageSha256, binarySha256: sha256(bytes) };
    mkdirSync(dirname(exe), { recursive: true });
    const temporary = `${exe}.${process.pid}.tmp`;
    writeFileSync(temporary, bytes, { mode: 0o755, flag: "wx" });
    renameSync(temporary, exe);
    writeFileSync(`${exe}.build.json`, `${JSON.stringify(receipt)}\n`);
    return receipt;
  } finally {
    rmSync(staging, { force: true, recursive: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  buildHelperDaemon(ROOT, process.arch, process.argv[2]);
}
