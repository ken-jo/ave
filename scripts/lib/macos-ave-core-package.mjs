// Internal bundle and lifecycle checks share the same image pin and signing requirements.
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import manifest from "../../package.json" with { type: "json" };
import { macosHolderSweepToolchain } from "../build-macos-holder-sweep.mjs";
import { machoImageDigest } from "./macho-image-digest.mjs";
import { assertSignedMacosHelper } from "./macos-holder-sweep-package.mjs";

const TARGET = "aarch64-apple-darwin";
const DEVELOPER_ID = "=anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] exists and certificate leaf[field.1.2.840.113635.100.6.1.13] exists";
const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");

export function packagedMacosAveCore(appBundle, arch = process.arch) {
  if (arch !== "arm64") throw new Error("Unsupported macOS core architecture");
  if (!isAbsolute(appBundle) || resolve(appBundle) !== appBundle || !appBundle.endsWith(".app")) {
    throw new Error("Expected an absolute application bundle path");
  }
  return join(appBundle, "Contents", "Resources", "ave-core", arch, "ave-core");
}

function checkPath(appBundle, executable, prepare = false) {
  if (realpathSync.native(appBundle) !== appBundle) throw new Error("Unexpected macOS core bundle alias");
  const folder = dirname(executable);
  const resources = dirname(dirname(folder));
  for (const path of [appBundle, dirname(resources), resources, dirname(folder), folder]) {
    if (prepare && (path === dirname(folder) || path === folder) && !lstatSync(path, { throwIfNoEntry: false })) {
      mkdirSync(path, { mode: 0o755 });
    }
    const stat = lstatSync(path);
    if (!stat.isDirectory() || (stat.mode & 0o022) !== 0) throw new Error("Unsafe macOS core bundle directory");
  }
  if (prepare) return;
  const stat = lstatSync(executable, { bigint: true });
  if (!stat.isFile() || stat.nlink !== 1n || (stat.mode & 0o111n) !== 0o111n || (stat.mode & 0o6022n) !== 0n) {
    throw new Error("Unsafe packaged macOS core executable");
  }
  return [stat.dev, stat.ino, stat.size, stat.ctimeNs].join(":");
}

/** Build from the locked crate into a fresh target directory. Only populate a fresh destination. */
export function packageMacosAveCore({ appBundle, arch = process.arch }) {
  const executable = packagedMacosAveCore(appBundle, arch);
  if (process.platform !== "darwin" || process.arch !== arch) throw new Error("Expected a native arm64 macOS host");
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const toolchain = macosHolderSweepToolchain(root);
  const rustup = resolve(process.env.RUSTUP_HOME ?? join(homedir(), ".rustup"));
  const bin = join(rustup, "toolchains", `${toolchain}-${TARGET}`, "bin");
  const cargoHome = resolve(process.env.CARGO_HOME ?? join(homedir(), ".cargo"));
  const minVersion = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).build.mac.minimumSystemVersion;
  if (!/^\d+\.\d+$/u.test(minVersion)) throw new Error("Missing minimum macOS version");
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), "ave-core-package-"));
  try {
    const result = spawnSync(join(bin, "cargo"), [
      "build", "--locked", "--offline", "--release", "--target", TARGET, "--target-dir", scratch,
      "--manifest-path", join(root, "native", "ave-core", "Cargo.toml"), "--bin", "ave-core",
    ], {
      cwd: scratch, stdio: ["ignore", "inherit", "inherit"], shell: false,
      env: {
        PATH: "/usr/bin:/bin", HOME: homedir(), TMPDIR: scratch, CARGO_HOME: cargoHome, RUSTC: join(bin, "rustc"),
        MACOSX_DEPLOYMENT_TARGET: minVersion,
        CARGO_ENCODED_RUSTFLAGS: [
          `--remap-path-prefix=${root}=/ave/`, `--remap-path-prefix=${cargoHome}=/ave/cargo-home`,
          `--remap-path-prefix=${rustup}=/ave/rustup-home`, `--remap-path-prefix=${scratch}=/ave/target`,
        ].join("\x1f"),
      },
    });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error("Locked macOS core build failed");
    const bytes = readFileSync(join(scratch, TARGET, "release", "ave-core"));
    const imageSha256 = machoImageDigest(bytes);
    const binarySha256 = sha256(bytes);
    checkPath(appBundle, executable, true);
    writeFileSync(executable, bytes, { flag: "wx", mode: 0o755 });
    checkPath(appBundle, executable);
    if (sha256(readFileSync(executable)) !== binarySha256) throw new Error("Packaged macOS core differs from build");
    return { executable, imageSha256, binarySha256 };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function codesign(_command, args) {
  return spawnSync("/usr/bin/codesign", args, { encoding: "utf8", shell: false, timeout: 10_000, env: {} });
}

function checkedCodesign(args) {
  const result = codesign("codesign", args);
  if (result.error || result.status !== 0) throw new Error("macOS core signing verification failed");
  return `${result.stdout}${result.stderr}`;
}

function checkCoreEntitlements(executable) {
  const result = codesign("codesign", ["-d", "--entitlements", "-", "--xml", executable]);
  if (result.error || result.status !== 0 || typeof result.stdout !== "string") {
    throw new Error("Cannot inspect macOS core entitlements");
  }
  if (result.stdout === "") return;
  const parsed = spawnSync("/usr/bin/plutil", ["-convert", "json", "-o", "-", "--", "-"], {
    input: result.stdout, encoding: "utf8", shell: false, timeout: 10_000, env: {},
  });
  if (parsed.error || parsed.status !== 0 || parsed.stdout.trim() !== "{}") {
    throw new Error("Unexpected macOS core entitlements");
  }
}

/** Every CoreProcess epoch verifies the bundle, including replacement starts after a crash. */
export function createMacosAveCoreLauncher({ appBundle, arch = process.arch, imageSha256, allowAdHoc = false }) {
  const executable = packagedMacosAveCore(appBundle, arch);
  if (!/^[a-f0-9]{64}$/u.test(imageSha256)) throw new Error("Expected a pinned macOS core image");
  function verify() {
    if (process.platform !== "darwin" || process.arch !== arch) throw new Error("Expected a native arm64 macOS host");
    const before = checkPath(appBundle, executable);
    const signed = assertSignedMacosHelper(executable, appBundle, imageSha256, "core", codesign);
    const describe = file => checkedCodesign(["-d", "--verbose=2", file]);
    const app = describe(appBundle);
    let evidence;
    if (signed) {
      const { appId } = manifest.build;
      if (typeof appId !== "string" || !/^[A-Za-z0-9.-]+$/u.test(appId) || !app.split("\n").includes(`Identifier=${appId}`)) {
        throw new Error("Unexpected macOS application identifier");
      }
      const team = /^TeamIdentifier=([A-Z0-9]{10})$/mu.exec(app)?.[1];
      if (!team) throw new Error("Missing macOS signing team");
      const flags = /^CodeDirectory .*flags=0x[0-9a-f]+\(([^)]*)\)/mu.exec(app)?.[1] ?? "";
      if (!flags.split(",").includes("runtime")) throw new Error("The macOS app requires the hardened runtime");
      for (const file of [appBundle, executable]) {
        const identity = file === appBundle ? ` and identifier "${appId}"` : "";
        checkedCodesign(["--verify", "--strict", "-R", `${DEVELOPER_ID} and certificate leaf[subject.OU] = "${team}"${identity}`, file]);
      }
      evidence = { signing: "developer-id", team };
    } else {
      if (allowAdHoc !== true || ![app, describe(executable)].every(text => /^Signature=adhoc$/mu.test(text))) {
        throw new Error("Ad hoc signing requires an explicit trial and matching signatures");
      }
      checkedCodesign(["--verify", "--strict", appBundle]);
      evidence = { signing: "ad-hoc" };
    }
    checkCoreEntitlements(executable);
    if (checkPath(appBundle, executable) !== before) throw new Error("macOS core changed during verification");
    return evidence;
  }
  function launch(file, args, options) {
    if (file !== executable || args.length !== 1 || args[0] !== "--stdio") throw new Error("Invalid macOS core launch");
    // The fourth descriptor carries the owner key. Never inherit a caller's descriptor or extra channels.
    const stdio = ["pipe", "pipe", "inherit", "pipe"];
    const supplied = options.stdio;
    if (!Array.isArray(supplied) || supplied.length !== stdio.length || stdio.some((value, i) => supplied[i] !== value)) {
      throw new Error("Invalid macOS core channels");
    }
    verify();
    return spawn(executable, ["--stdio"], { shell: false, env: {}, stdio });
  }
  return { executable, launch, verify };
}
