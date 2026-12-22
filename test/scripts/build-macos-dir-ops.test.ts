// Fixture builds exercise Cargo inputs and packaging receipts without invoking a toolchain.
import type { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { machoImageDigest } from "../../scripts/lib/macho-image-digest.mjs";
import { representPosixExecutables } from "../../src/__tests__/support/posix-executable-fixture.mjs";
import { machoFixture } from "./fixtures/macho-fixture.js";
import { checkReceiptVerifier, runParity } from "./probes/macos-dir-ops-parity.mjs";

// Load the scripts through Node so the Windows fixture can update their live fs bindings.
const require = createRequire(import.meta.url);
const { buildMacosDirOps, MACOS_DIR_OPS_TEST_BUILDS, macosDirOpsOutput } =
  require("../../scripts/build-macos-dir-ops.mjs") as typeof import("../../scripts/build-macos-dir-ops.mjs");
const { assertPackagedMacosDirOps, assertSignedMacosDirOps, macosDirOpsBundlePinDeclaration, recordMacosDirOpsPackageBuild, verifyReleasedMacosDirOps } =
  require("../../scripts/lib/macos-dir-ops-package.mjs") as typeof import("../../scripts/lib/macos-dir-ops-package.mjs");

const roots: string[] = [];
const TARGET = "aarch64-apple-darwin";
const bytes = machoFixture();
const TOOLCHAIN = "1.92.0";

function write(root: string, file: string, value: string | Buffer = "") {
  const path = join(root, file);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, value);
  return path;
}

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "ave-macos-dir-ops-"));
  roots.push(root);
  const rustupHome = join(root, "rustup");
  const installed = join("rustup", "toolchains", `${TOOLCHAIN}-${TARGET}`);
  const cargo = write(root, join(installed, "bin", "cargo"));
  const rustc = write(root, join(installed, "bin", "rustc"));
  write(root, join(installed, "lib", "rustlib", TARGET, "lib", "std.rlib"));
  const sdk = dirname(write(root, "sdk/SDKSettings.json", "{}"));
  const linker = write(root, "clang");
  write(root, "package.json", JSON.stringify({ build: { mac: { minimumSystemVersion: "15.0" } } }));
  write(root, "rust-toolchain.toml", `[toolchain]\nchannel = "${TOOLCHAIN}"\n`);
  for (const file of ["build-macos-dir-ops.mjs", "build-macos-holder-sweep.mjs", "lib/macho-image-digest.mjs"]) write(root, `scripts/${file}`);
  for (const file of ["Cargo.toml", "Cargo.lock", "src/main.rs"]) write(root, `native/macos-dir-ops/${file}`);
  const calls: { command: string; args: string[]; env: NodeJS.ProcessEnv }[] = [];
  const spawn = ((command: string, args: string[], options: { env: NodeJS.ProcessEnv }) => {
    if (command === "/usr/bin/xcrun") return { status: 0, stdout: args.includes("--find") ? linker : sdk };
    calls.push({ command, args, env: options.env });
    write(String(args[args.indexOf("--target-dir") + 1]), `${TARGET}/release/ave-dir-ops`, bytes);
    return { status: 0 };
  }) as typeof spawnSync;
  const options = { root, arch: "arm64", platform: "darwin" as const, spawn, env: { RUSTUP_HOME: rustupHome }, log: () => {} };
  return { root, rustupHome, cargo, rustc, linker, sdk, calls, options };
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

it.runIf(process.platform === "darwin" && process.arch === "arm64")("matches the pinned helper after checking native receipt identities", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "ave-dir-ops-receipts-"));
  roots.push(scratch);
  checkReceiptVerifier(scratch);
  const otherVolume = process.env.AVE_TEST_DIR_OPS_OTHER_VOLUME;
  const summary = await runParity(otherVolume);
  expect(summary.passed).toBe(otherVolume ? 69 : 67);
}, 60_000);

describe("buildMacosDirOps", () => {
  it("skips refresh off macOS and rejects explicit builds or unsupported architecture before spawning", () => {
    const { options, calls } = fixture();
    expect(buildMacosDirOps({ ...options, platform: "linux", ifStale: true })).toBeNull();
    expect(() => buildMacosDirOps({ ...options, platform: "win32" })).toThrow(/macOS only/);
    expect(() => buildMacosDirOps({ ...options, arch: "x64" })).toThrow(/unsupported macOS helper architecture/);
    expect(calls).toEqual([]);
  });

  it("refuses a missing toolchain without invoking a proxy, compiler or downloader", () => {
    const { options, rustupHome } = fixture();
    rmSync(rustupHome, { recursive: true });
    const spawn = (() => { throw new Error("unexpected subprocess"); }) as typeof spawnSync;
    expect(() => buildMacosDirOps({ ...options, spawn })).toThrow(/Install the pinned Rust 1\.92\.0/);
  });

  it("uses installed binaries, an isolated offline Cargo build, and the package deployment target", () => {
    const { root, options, calls, cargo, rustc, sdk, linker } = fixture();
    expect(buildMacosDirOps(options)).toMatchObject({
      helper: macosDirOpsOutput(root, "arm64"), target: TARGET, toolchain: TOOLCHAIN, feature: null, imageSha256: machoImageDigest(bytes),
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      command: cargo,
      env: { RUSTC: rustc, RUSTUP_AUTO_INSTALL: "0", SDKROOT: sdk, CARGO_TARGET_AARCH64_APPLE_DARWIN_LINKER: linker, MACOSX_DEPLOYMENT_TARGET: "15.0" },
    });
    expect(calls[0]?.args.slice(0, 6)).toEqual(["build", "--locked", "--offline", "--release", "--target", TARGET]);
    expect(calls[0]?.env.CARGO_HOME).toMatch(/ave-dir-ops-cargo-[^/\\]+[/\\]cargo-home$/u);
    expect(calls[0]?.env.CARGO_ENCODED_RUSTFLAGS).toContain("=/ave/native/macos-dir-ops");
  });

  it("builds exactly the requested fault variants and rechecks both source and output receipts", () => {
    const { options, root, calls } = fixture();
    const build = () => buildMacosDirOps({ ...options, testBuilds: true, ifStale: true });
    build();
    expect(calls.map(({ args }) => args.includes("--features") ? args.at(-1) : null))
      .toEqual([null, ...MACOS_DIR_OPS_TEST_BUILDS.map(({ feature }) => feature)]);
    expect(MACOS_DIR_OPS_TEST_BUILDS).toHaveLength(13);
    calls.length = 0;
    const helper = macosDirOpsOutput(root, "arm64");
    const variants = MACOS_DIR_OPS_TEST_BUILDS.map(({ executable }) => macosDirOpsOutput(root, "arm64", executable));
    const restore = representPosixExecutables([helper, ...variants], "statSync");
    try {
      build();
      expect(calls).toEqual([]);
      writeFileSync(helper, "mismatched helper");
      build();
      expect(calls).toHaveLength(1);
      write(root, "native/macos-dir-ops/src/added.rs", "mod added;");
      build();
      expect(calls).toHaveLength(15);
    } finally {
      restore();
    }
  });

  it("rejects mixed build and package bytes and requires executable mode", () => {
    const { root } = fixture();
    const bundleDir = join(root, "main");
    const appOutDir = join(root, "release");
    const resources = join(appOutDir, "Resources");
    const build = {
      helper: macosDirOpsOutput(root, "arm64"), target: TARGET, toolchain: TOOLCHAIN, feature: null,
      sourceSha256: "1".repeat(64), imageSha256: machoImageDigest(bytes), binarySha256: createHash("sha256").update(bytes).digest("hex"),
    } as const;
    const main = write(bundleDir, "main.js", macosDirOpsBundlePinDeclaration("0".repeat(64)));
    const record = () => recordMacosDirOpsPackageBuild({ appOutDir, bundleDir, build });
    expect(record).toThrow("does not pin");
    writeFileSync(main, `const anotherPin = "abc";\n${macosDirOpsBundlePinDeclaration(build.imageSha256)}\n`);
    record();
    const helper = write(resources, "macos-dir-ops/arm64/ave-dir-ops", "wrong");
    expect(() => assertPackagedMacosDirOps(appOutDir, resources)).toThrow("not executable");
    if (process.platform !== "win32") chmodSync(helper, 0o755);
    const restore = representPosixExecutables([helper], "lstatSync");
    try {
      expect(() => assertPackagedMacosDirOps(appOutDir, resources)).toThrow("not the before-pack build");
      writeFileSync(helper, bytes);
      expect(() => assertPackagedMacosDirOps(appOutDir, resources)).not.toThrow();
      expect(() => verifyReleasedMacosDirOps(resources, "0.16.0")).toThrow("differs from the published");
      const signed = machoFixture({ signature: Buffer.alloc(200, 0x42) });
      writeFileSync(helper, signed);
      const app = join(appOutDir, "Ave.app");
      const codesign = (validSeal: boolean) => ((_command: string, args: string[]) => ({
        status: args[0] === "--verify" && args.at(-1) === app && !validSeal ? 1 : 0,
        stdout: "",
        stderr: "",
      })) as typeof spawnSync;
      expect(() => assertSignedMacosDirOps(appOutDir, resources, app, { run: codesign(true) })).not.toThrow();
      expect(() => assertSignedMacosDirOps(appOutDir, resources, app, { run: codesign(false) })).toThrow("application seal");
      expect(() => assertSignedMacosDirOps(appOutDir, resources, app, { verifyAppSeal: false, run: codesign(false) })).not.toThrow();
    } finally {
      restore();
    }
  });
});

describe("macOS download file helper wiring", () => {
  const packageJson = JSON.parse(readFileSync(resolve("package.json"), "utf8"));

  it("documents the packaged macOS floor in the provider spawn contract", () => {
    const doc = readFileSync(resolve("docs/architecture/openai-provider-integration.md"), "utf8");
    const documented = /\[minimum macOS version\]\(\.\.\/\.\.\/package\.json(?:#L\d+)?\) is (\d+)\./u.exec(doc)?.[1];
    expect(documented).toBe(packageJson.build.mac.minimumSystemVersion.split(".")[0]);
  });

  it("restricts both installer formats to arm64 while keeping the macOS 15 floor", () => {
    expect(packageJson.build.mac.target).toEqual([
      { target: "dmg", arch: ["arm64"] },
      { target: "zip", arch: ["arm64"] },
    ]);
    expect(packageJson.build.mac.minimumSystemVersion).toBe("15.0");
  });

  it("builds the helper with the app and before tests, and its fault-injecting variants only for tests", () => {
    expect(readFileSync(resolve("scripts/build-main-esbuild.mjs"), "utf8")).toContain("buildMacosDirOps({ root: repoRoot, ifStale: true })");
    expect(packageJson.scripts.build).not.toContain("--test-builds");
    expect(packageJson.scripts["test:prepare"]).toContain("node scripts/build-macos-dir-ops.mjs --if-stale --test-builds");
    const runner = readFileSync(resolve("scripts/hooks/run-local-checks.mjs"), "utf8");
    // The hook never calls test:vitest directly; the manual stage runs `test`, whose test:prepare builds it.
    expect(runner).not.toContain('"run", "test:vitest"');
    expect(runner).toContain('runPackageScripts(dir, ["test", "build"]');
  });

  it("packages only the production helper, at the path the host resolves, and builds it for the packaged architecture", () => {
    // biome-ignore lint/suspicious/noTemplateCurlyInString: electron-builder's own arch macro, as package.json spells it.
    expect(packageJson.build.mac.extraResources).toContainEqual({ from: "resources/macos-dir-ops/${arch}/ave-dir-ops", to: "macos-dir-ops/${arch}/ave-dir-ops" });
    expect(packageJson.build.files.some((pattern: string) => pattern.startsWith("resources"))).toBe(false);
    expect(readFileSync(resolve("src/main/browser/browser-download-files.ts"), "utf8"))
      .toContain('join(resourcePath, "macos-dir-ops", process.arch, "ave-dir-ops")');
    const hook = readFileSync(resolve(packageJson.build.beforePack), "utf8");
    expect(hook).toContain("recordMacosDirOpsPackageBuild");
    expect(readFileSync(resolve(".gitignore"), "utf8").split("\n")).toContain("/resources/macos-dir-ops/");
  });
});
