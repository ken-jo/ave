import { writePosixDaemonPackage } from "../../src/__tests__/support/posix-daemon-package.js";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { writeImageRuntimePackage } from "../../src/__tests__/support/image-runtime-package.js";
import { writeCanvasRuntimePackage, writePageRuntimeResources } from "../../src/__tests__/support/page-runtime-package.js";
import { representPosixExecutables } from "../../src/__tests__/support/posix-executable-fixture.mjs";
import { writeMxcMacRuntimePackage, writeMxcRuntimePackage } from "../../src/__tests__/support/mxc-runtime-package.js";
import PINS from "../../src/permissions/mxc-launcher-pins.json" with { type: "json" };

const require = createRequire(import.meta.url);
const MEMORY_RUNTIME_NOTICES = require("../../scripts/lib/memory-runtime-notices.json") as readonly { noticeFile: string }[];
const BUNDLED_RENDERER_NOTICES = require("../../scripts/lib/bundled-renderer-notices.json") as readonly { packageName: string; noticeFile: string }[];
const PATH_KIND_HELPER = "fixture helper";
const PATH_KIND_SHA256 = createHash("sha256").update(PATH_KIND_HELPER).digest("hex");
const OWNER_CLAIM_HELPER = "fixture owner claim helper";
const OWNER_CLAIM_SHA256 = createHash("sha256").update(OWNER_CLAIM_HELPER).digest("hex");
const PATH_KIND_BUNDLE = `const __aveWindowsPathKindPin = "${PATH_KIND_SHA256}";\nconst __aveWindowsOwnerClaimPin = "${OWNER_CLAIM_SHA256}";\n`;
// The macOS holder helper's before-pack record, as the packager process holds it for after-pack (byte check only here).
const HOLDER_SWEEP_HELPER = "fixture holder helper";
const DIR_OPS_HELPER = "fixture download helper";
const DIR_OPS_SHA256 = createHash("sha256").update(DIR_OPS_HELPER).digest("hex");
const HOLDER_SWEEP_SHA256 = createHash("sha256").update(HOLDER_SWEEP_HELPER).digest("hex");
const DIR_OPS_PACKAGE = pathToFileURL(require.resolve("../../scripts/lib/macos-dir-ops-package.mjs")).href;
const HOLDER_SWEEP_PACKAGE = pathToFileURL(require.resolve("../../scripts/lib/macos-holder-sweep-package.mjs")).href;
function recordMacHelpers(appOutDir: string): void {
  const { macosDirOpsBundlePinDeclaration, recordMacosDirOpsPackageBuild } = require("../../scripts/lib/macos-dir-ops-package.mjs") as typeof import("../../scripts/lib/macos-dir-ops-package.mjs");
  const { macosHolderSweepBundlePinDeclaration, recordMacosHolderSweepPackageBuild } = require("../../scripts/lib/macos-holder-sweep-package.mjs") as {
    macosHolderSweepBundlePinDeclaration(imageSha256: string): string;
    recordMacosHolderSweepPackageBuild(input: { appOutDir: string; arch: string; build: { binarySha256: string; imageSha256: string }; bundleDir: string }): void;
  };
  const bundleDir = join(appOutDir, "holder-staging");
  mkdirSync(bundleDir, { recursive: true });
  writeFileSync(join(bundleDir, "main.js"), `${macosHolderSweepBundlePinDeclaration(HOLDER_SWEEP_SHA256)}\n${macosDirOpsBundlePinDeclaration(DIR_OPS_SHA256)}\n`);
  recordMacosDirOpsPackageBuild({ appOutDir, bundleDir, build: {
    helper: "", target: "aarch64-apple-darwin", toolchain: "1.92.0", feature: null,
    sourceSha256: DIR_OPS_SHA256, binarySha256: DIR_OPS_SHA256, imageSha256: DIR_OPS_SHA256,
  } });
  recordMacosHolderSweepPackageBuild({ appOutDir, arch: "arm64", build: { binarySha256: HOLDER_SWEEP_SHA256, imageSha256: HOLDER_SWEEP_SHA256 }, bundleDir });
}
const packageHook = require("../../scripts/electron-after-pack.cjs") as (
  context: Awaited<ReturnType<typeof createPackage>>["context"],
) => Promise<void>;

function linuxLauncher(appOutDir: string) {
  const { launcher } = PINS.targets["linux-x64"];
  return {
    installed: join("node_modules", PINS.package, launcher.member),
    packaged: join(appOutDir, "resources", "mxc", basename(dirname(launcher.member)), basename(launcher.member)),
  };
}

// macOS packages whose fixture re-pinned an absent darwin addon, keyed by output directory, with that pin file.
const substitutedMacPins = new Map<string, string>();

async function afterPack(context: Awaited<ReturnType<typeof createPackage>>["context"], copy?: { mapping: "file" | "directory"; substitute: boolean }): Promise<void> {
  const macPins = substitutedMacPins.get(context.appOutDir);
  const mac = context.electronPlatformName === "darwin";
  if (mac && macPins === undefined && process.platform !== "win32") {
    recordMacHelpers(context.appOutDir);
    return packageHook(context);
  }
  if (context.electronPlatformName === "linux") {
    if (process.platform !== "win32") return packageHook(context);
    // Simulated POSIX packages on Windows need their POSIX file mode represented in the fixture: the launcher and the
    // shell filter are the package's two executables.
    const executables = [linuxLauncher(context.appOutDir).packaged,
      join(context.appOutDir, "resources", "linux-shell-seccomp", "x64", "apply-seccomp")];
    const restore = representPosixExecutables(executables, "lstatSync");
    try { return await packageHook(context); }
    finally { restore(); }
  }
  // Run the real hook and verifiers against the fixture's pins and executable modes.
  const script = `
    import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
    import { createHash } from 'node:crypto';
    import { dirname, join } from 'node:path';
    import { registerHooks, createRequire } from 'node:module';
    const context = JSON.parse(process.argv[1]);
    const pins = readFileSync(process.argv[2], 'utf8');
    registerHooks({ load(url, options, nextLoad) {
      if (url.endsWith('/src/permissions/mxc-launcher-pins.json')) return {
        format: 'json', shortCircuit: true, source: pins,
      };
      return nextLoad(url, options);
    }});
    try {
      const require = createRequire(process.argv[3]);
      // The before-pack record of the fixture's helper, as the packager process holds it for after-pack.
      const arch = { 1: 'x64', 3: 'arm64' }[context.arch];
      if (context.electronPlatformName === 'win32') {
        const { recordWindowsJobPackageFixture } = await import(process.argv[10]);
        recordWindowsJobPackageFixture(context.appOutDir, arch);
      }
      const helper = process.argv[5];
      const helperSha256 = createHash('sha256').update(helper).digest('hex');
      if (context.electronPlatformName === 'win32') {
        const claim = process.argv[14];
        const ownerClaimImageSha256 = createHash('sha256').update(claim).digest('hex');
        const build = { binarySha256: helperSha256, imageSha256: helperSha256, ownerClaimImageSha256, ownerClaimBinarySha256: ownerClaimImageSha256 };
        const bundleDir = join(context.appOutDir, 'staging', 'dist', 'main');
        const bundle = process.argv[7];
        mkdirSync(bundleDir, { recursive: true });
        writeFileSync(join(bundleDir, 'main.js'), bundle);
        const bundleSha256 = { 'main.js': createHash('sha256').update(bundle).digest('hex') };
        const receiptPath = join(context.appOutDir, 'bundle-receipt.json');
        writeFileSync(receiptPath, JSON.stringify({ arch, imageSha256: build.imageSha256, ownerClaimImageSha256, bundleSha256 }));
        (await import(process.argv[4])).recordWindowsPathKindPackageBuild({
          appOutDir: context.appOutDir, arch, bundleDir, build, receiptPath,
        });
        const claimPath = join(context.appOutDir, 'resources', 'windows-path-kind', arch, 'ave-owner-claim.exe');
        mkdirSync(dirname(claimPath), { recursive: true });
        writeFileSync(claimPath, claim);
      }
      if (context.electronPlatformName === 'darwin') {
        const { representPosixExecutables } = await import(process.argv[13]);
        const resources = join(context.appOutDir, context.packager.appInfo.productFilename + '.app', 'Contents', 'Resources');
        representPosixExecutables([join(resources, 'macos-dir-ops', arch, 'ave-dir-ops')], 'lstatSync');
        const holder = await import(process.argv[8]);
        const holderSha256 = createHash('sha256').update(process.argv[9]).digest('hex');
        const holderBundle = join(context.appOutDir, 'holder-staging');
        mkdirSync(holderBundle, { recursive: true });
        const dirOps = await import(process.argv[11]);
        const dirOpsSha256 = createHash('sha256').update(process.argv[12]).digest('hex');
        writeFileSync(join(holderBundle, 'main.js'), holder.macosHolderSweepBundlePinDeclaration(holderSha256) + '\\n' + dirOps.macosDirOpsBundlePinDeclaration(dirOpsSha256) + '\\n');
        holder.recordMacosHolderSweepPackageBuild({ appOutDir: context.appOutDir, arch: 'arm64', build: { binarySha256: holderSha256, imageSha256: holderSha256 }, bundleDir: holderBundle });
        dirOps.recordMacosDirOpsPackageBuild({ appOutDir: context.appOutDir, bundleDir: holderBundle, build: {
          helper: '', target: 'aarch64-apple-darwin', toolchain: '1.92.0', feature: null,
          sourceSha256: dirOpsSha256, binarySha256: dirOpsSha256, imageSha256: dirOpsSha256,
        } });
      }
      const copy = JSON.parse(process.argv[6]);
      if (copy) {
        require('app-builder-lib');
        const { FileMatcher, copyFiles } = require('app-builder-lib/out/fileMatcher');
        const { WinPackager } = require('app-builder-lib/out/winPackager');
        const options = require('../package.json').build.win;
        const expand = value => value.replaceAll('$' + '{arch}', arch);
        const mapping = options.extraResources.find(({ from }) => from.endsWith('/ave-path-kind.exe'));
        const source = join(context.appOutDir, 'staging', expand(mapping.from));
        const target = join(context.appOutDir, 'resources', expand(mapping.to));
        mkdirSync(dirname(source), { recursive: true });
        writeFileSync(source, copy.substitute ? 'substituted helper' : helper);
        const packager = Object.assign(Object.create(WinPackager.prototype), {
          platformSpecificBuildOptions: options,
          signIf(file) { writeFileSync(file + '.signed', 'signer invoked'); writeFileSync(file, 'signed'); },
        });
        const matcher = copy.mapping === 'file'
          ? new FileMatcher(source, target, value => value)
          : new FileMatcher(dirname(source), dirname(target), value => value, ['ave-path-kind.exe']);
        await copyFiles([matcher], packager.createTransformerForExtraFiles(context));
      } else {
        const target = join(context.appOutDir, 'resources', 'windows-path-kind', arch, 'ave-path-kind.exe');
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, helper);
      }
      await require(process.argv[3])(context);
      console.log(JSON.stringify({ passed: true }));
    } catch (error) {
      console.log(JSON.stringify({ name: error.name, message: error.message }));
      process.exitCode = 1;
    }
  `;
  const resources = mac ? join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`, "Contents", "Resources") : join(context.appOutDir, "resources");
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", script, JSON.stringify(context),
    macPins ?? join(resources, "fixture-sdk-pins.json"), require.resolve("../../scripts/electron-after-pack.cjs"),
    pathToFileURL(require.resolve("../../scripts/lib/windows-path-kind-package.mjs")).href, PATH_KIND_HELPER, JSON.stringify(copy ?? null), PATH_KIND_BUNDLE, HOLDER_SWEEP_PACKAGE, HOLDER_SWEEP_HELPER,
    new URL("../../src/__tests__/support/windows-job-package-fixture.mjs", import.meta.url).href, DIR_OPS_PACKAGE, DIR_OPS_HELPER,
    new URL("../../src/__tests__/support/posix-executable-fixture.mjs", import.meta.url).href, OWNER_CLAIM_HELPER], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" }, encoding: "utf8",
  });
  if (result.error) throw result.error;
  if (!result.stdout.trim()) throw new Error(`afterPack fixture exited with ${result.status}: ${result.stderr}`);
  const observation = JSON.parse(result.stdout);
  if (result.status !== 0) throw Object.assign(new Error(observation.message), { name: observation.name });
}
const { assertGraphicsRuntimeFiles } = require("../../scripts/lib/graphics-runtime-files.cjs") as {
  assertGraphicsRuntimeFiles(directory: string, platform: string): void;
};

const roots: string[] = [];
const RUNTIME_FILES = {
  linux: ["libvk_swiftshader.so", "libvulkan.so.1", "vk_swiftshader_icd.json"],
  darwin: ["libvk_swiftshader.dylib", "vk_swiftshader_icd.json"],
  win32: ["vk_swiftshader.dll", "vulkan-1.dll", "vk_swiftshader_icd.json", "dxcompiler.dll"],
};

function putFile(path: string, content: string | Buffer = "runtime asset") {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

async function createPackage(platform: keyof typeof RUNTIME_FILES) {
  const root = mkdtempSync(join(tmpdir(), "graphics-package-"));
  roots.push(root);
  const contents = platform === "darwin" ? join(root, "Client.app", "Contents") : root;
  const resources = join(contents, platform === "darwin" ? "Resources" : "resources");
  const libraryDirectory = platform === "darwin"
    ? join(contents, "Frameworks", "Electron Framework.framework", "Versions", "A", "Libraries")
    : root;
  const modules = join(resources, "app.asar.unpacked", "node_modules");
  const arch = platform === "darwin" ? "arm64" : "x64";
  const target = `${platform}-${arch}`;
  const embeddingRuntime = join(modules, "onnxruntime-node", "bin", "napi-v6", platform, arch);
  const runtimeLibraries = platform === "win32" ? ["onnxruntime.dll", "DirectML.dll", "dxcompiler.dll"]
    : [platform === "darwin" ? "libonnxruntime.1.dylib" : "libonnxruntime.so.1"];
  for (const file of ["onnxruntime_binding.node", ...runtimeLibraries]) putFile(join(embeddingRuntime, file));
  for (const { noticeFile } of MEMORY_RUNTIME_NOTICES) {
    const relative = join("licenses", "memory", noticeFile);
    putFile(join(resources, relative), readFileSync(join("resources", relative)));
  }
  const uv = Buffer.from("executable");
  if (platform === "win32") putFile(join(resources, "uv", target, "uv.exe"), uv);
  else putFile(join(resources, "uv", target, "uv.gz"), gzipSync(uv));
  putFile(join(resources, "uv", target, "uv.meta.json"), JSON.stringify({
    binarySha256: createHash("sha256").update(uv).digest("hex"),
  }));
  putFile(join(resources, "licenses", "uv", "LICENSE-MIT"));
  if (platform === "darwin") {
    putFile(join(resources, "macos-holder-sweep", "arm64", "ave-holder-sweep"), HOLDER_SWEEP_HELPER);
    const helper = join(resources, "macos-dir-ops", "arm64", "ave-dir-ops");
    putFile(helper, DIR_OPS_HELPER);
    chmodSync(helper, 0o755);
  }
  for (const file of platform === "win32"
    ? ["pty.node", "conpty.node", "conpty_console_list.node", "winpty.dll", "winpty-agent.exe"]
    : platform === "darwin" ? ["pty.node", "spawn-helper"] : ["pty.node"]) {
    putFile(join(modules, "node-pty", "prebuilds", target, file));
  }
  putFile(join(modules, "better-sqlite3", "prebuilds", `${target}.node`));
  writeImageRuntimePackage(modules, platform, arch);
  writeCanvasRuntimePackage(modules, platform, arch);
  writePageRuntimeResources(resources, platform === "win32" ? { "dist/src/main/main.js": PATH_KIND_BUNDLE } : writePosixDaemonPackage(resources, arch));
  const ripgrep = join(modules, "@vscode", `ripgrep-${target}`);
  putFile(join(ripgrep, "package.json"), JSON.stringify({ name: `@vscode/ripgrep-${target}` }));
  putFile(join(ripgrep, "bin", platform === "win32" ? "rg.exe" : "rg"));
  chmodSync(join(ripgrep, "bin", platform === "win32" ? "rg.exe" : "rg"), 0o755);
  for (const notice of ["README.txt", "COPYING", "LICENSE-MIT", "UNLICENSE", "PCRE2-LICENCE.txt", "VSCODE-RIPGREP-LICENSE"]) {
    putFile(join(resources, "licenses", "ripgrep", notice));
  }
  for (const file of RUNTIME_FILES[platform]) putFile(join(libraryDirectory, file), file);
  if (platform === "win32") writeMxcRuntimePackage(resources, join(root, "Client.exe"));
  else if (platform === "darwin") {
    const { pinFile, substituted } = writeMxcMacRuntimePackage(resources);
    if (substituted) substitutedMacPins.set(root, pinFile);
  } else {
    const { installed, packaged } = linuxLauncher(root);
    mkdirSync(dirname(packaged), { recursive: true });
    copyFileSync(installed, packaged);
    chmodSync(packaged, 0o755);
  }
  return {
    libraryDirectory,
    resources,
    modules,
    context: {
      appOutDir: root,
      targets: [],
      electronPlatformName: platform,
      arch: arch === "arm64" ? 3 : 1,
      packager: { appInfo: { productFilename: "Client" } },
    },
  };
}

afterEach(() => {
  substitutedMacPins.clear();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("packaged graphics runtime", () => {
  it("requires upstream archive verification when the locked runtime major changes", () => {
    const lock = readFileSync(new URL("../../bun.lock", import.meta.url), "utf8");
    const version = lock.match(/^\s*"electron": \["electron@([^"]+)"/m)?.[1];
    const major = Number(version?.split(".")[0]);
    expect(major,
      "Re-verify graphics runtime files against the locked electron upstream release zips for every platform, then update the version guard and fixtures.",
    ).toBe(45);
  });

  it.each(["linux", "darwin", "win32"] as const)("retains rendering assets through %s packaging", async (platform) => {
    const { context, libraryDirectory } = await createPackage(platform);
    await afterPack(context);
    for (const file of RUNTIME_FILES[platform]) {
      expect(readFileSync(join(libraryDirectory, file), "utf8")).toBe(file);
    }
    expect(() => assertGraphicsRuntimeFiles(libraryDirectory, platform)).not.toThrow();
  });

  it.each(
    (["linux", "darwin", "win32"] as const).flatMap((platform) =>
      RUNTIME_FILES[platform].map((file) => ({ platform, file }))),
  )("rejects missing $platform/$file at package creation", async ({ platform, file }) => {
    const { context, libraryDirectory } = await createPackage(platform);
    const missing = join(libraryDirectory, file);
    rmSync(missing);
    await expect(afterPack(context)).rejects.toThrow(missing);
    expect(() => assertGraphicsRuntimeFiles(libraryDirectory, platform)).toThrow(missing);
  });

  it.each(["file", "directory"] as const)("checks exact helper bytes after the %s copy with signing enabled", async (mapping) => {
    const { context, resources } = await createPackage("win32");
    const signature = join(resources, "windows-path-kind", "x64", "ave-path-kind.exe.signed");
    await expect(afterPack(context, { mapping, substitute: false })).resolves.toBeUndefined();
    expect(existsSync(signature)).toBe(false);
  });

  it.each(["file", "directory"] as const)("refuses substituted helper bytes without sending the %s copy to the signer", async (mapping) => {
    const { context, resources } = await createPackage("win32");
    const signature = join(resources, "windows-path-kind", "x64", "ave-path-kind.exe.signed");
    await expect(afterPack(context, { mapping, substitute: true })).rejects.toThrow(
      "The packaged Windows path helper is not the before-pack build",
    );
    expect(existsSync(signature)).toBe(false);
  });

  it.each(["linux", "darwin"] as const)("refuses a changed %s daemon before signing", async platform => {
    const { context, resources } = await createPackage(platform);
    const arch = platform === "darwin" ? "arm64" : "x64";
    putFile(join(resources, "ave-core", arch, "ave-core"), "changed");
    await expect(afterPack(context)).rejects.toThrow("Packaged helper daemon differs from build");
  });

  it("rejects a missing native SDK payload with a typed packaging error", async () => {
    const { context, modules } = await createPackage("win32");
    const missing = join(modules, "@koromix");
    rmSync(missing, { recursive: true });
    await expect(afterPack(context)).rejects.toMatchObject({
      name: "MxcIntegrityError", message: `Native SDK packaging payload missing: ${missing}`,
    });
  });

  it("rejects a missing PDF page renderer, its pdf.js data or notices at package creation", async () => {
    const { context, resources, modules } = await createPackage("linux");
    const binding = join(modules, "@napi-rs", "canvas-linux-x64-gnu", "skia.linux-x64-gnu.node");
    rmSync(binding);
    await expect(afterPack(context)).rejects.toThrow("packaged page renderer file missing or empty");
    putFile(binding, "native addon fixture");
    rmSync(join(resources, "licenses", "canvas", "THIRD-PARTY-NOTICES.txt"));
    await expect(afterPack(context)).rejects.toThrow("page renderer license notice missing");
    writePageRuntimeResources(resources, writePosixDaemonPackage(resources, "x64"));
    await expect(afterPack(context)).resolves.toBeUndefined();
  });

  it.each(BUNDLED_RENDERER_NOTICES)("refuses a packaged app missing the bundled $packageName notice", async ({ noticeFile }) => {
    const { context, resources } = await createPackage("darwin");
    rmSync(join(resources, "licenses", "renderer", noticeFile));
    await expect(afterPack(context)).rejects.toThrow("Bundled renderer notice missing");
  });

  it("rejects empty files and directories in place of runtime libraries", async () => {
    const { libraryDirectory } = await createPackage("linux");
    const library = join(libraryDirectory, "libvk_swiftshader.so");
    writeFileSync(library, "");
    expect(() => assertGraphicsRuntimeFiles(libraryDirectory, "linux")).toThrow(library);
    rmSync(library);
    mkdirSync(library);
    expect(() => assertGraphicsRuntimeFiles(libraryDirectory, "linux")).toThrow(library);
  });

  it.each(["unknown", "constructor", "__proto__"])("rejects unsupported target %s", (platform) => {
    expect(() => assertGraphicsRuntimeFiles(tmpdir(), platform)).toThrow("unsupported graphics runtime platform");
  });
});
