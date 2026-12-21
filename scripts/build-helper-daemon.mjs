import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  assertSystemImports, assertWindowsPathKindInputDigests, assertWindowsPathKindLinkInputs, assertWindowsPathKindMachine,
  windowsPathKindCrateFiles, windowsPathKindCompiler, windowsPathKindSystemEnvironment,
} from "./lib/windows-path-kind-build.mjs";
import { windowsPeImageDigest } from "./lib/windows-path-kind-image-digest.mjs";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const SOURCES = ["native/Cargo.toml", "native/Cargo.lock", "native/ave-core/Cargo.toml",
  "native/ave-core/src/main.rs", "native/ave-core/src/windows.rs", "native/ave-core/src/service.rs"];
const sha256 = data => createHash("sha256").update(data).digest("hex");

export function buildHelperDaemon(root = ROOT, arch = process.arch, outDir = join(root, "resources", "ave-core", arch)) {
  if (process.platform !== "win32") throw new Error("The helper daemon requires a Windows build");
  const identity = windowsPathKindCompiler(root, arch);
  const staging = mkdtempSync(join(realpathSync(tmpdir()), "ave-core-"));
  try {
    for (let dir = staging; ; dir = dirname(dir)) {
      if (["config", "config.toml"].some(file => existsSync(join(dir, ".cargo", file)))) throw new Error("Unexpected Cargo config");
      if (dirname(dir) === dir) break;
    }
    const sources = {};
    for (const path of [...SOURCES, ...windowsPathKindCrateFiles(root)]) {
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
        ...windowsPathKindSystemEnvironment(identity.inputs.systemRoot), TEMP: staging, TMP: staging, TMPDIR: staging,
        CARGO_HOME: cargoHome, RUSTC: identity.rustc, RUSTUP_AUTO_INSTALL: "0",
        CARGO_ENCODED_RUSTFLAGS: [...identity.rustflags, `--remap-path-prefix=${staging}=.`].join("\x1f"),
      },
    });
    const output = join(target, identity.target, identity.profile);
    assertWindowsPathKindLinkInputs(stdout, identity, staging, join(output, "deps", "ave_core.exe"));
    assertWindowsPathKindInputDigests(identity.inputs);
    const bytes = readFileSync(join(output, "ave-core.exe"));
    assertWindowsPathKindMachine(bytes, arch);
    assertSystemImports(bytes, "ave-core");
    const exe = join(outDir, "ave-core.exe");
    const receipt = { arch, sources, identity, imageSha256: windowsPeImageDigest(bytes), binarySha256: sha256(bytes) };
    mkdirSync(dirname(exe), { recursive: true });
    writeFileSync(exe, bytes);
    writeFileSync(`${exe}.build.json`, `${JSON.stringify(receipt)}\n`);
    return receipt;
  } finally {
    rmSync(staging, { force: true, recursive: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  buildHelperDaemon(ROOT, process.arch, process.argv[2]);
}
