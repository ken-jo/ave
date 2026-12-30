import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs, { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve, win32 } from "node:path";
import { once } from "node:events";
import { describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  assertWindowsGitArchPackage, invalidateWindowsGitArchPackage, reserveWindowsGitArchPackage,
  retainNotificationRecoveryCopy, stageWindowsGitArchPackage, windowsNotificationRecoveryPath,
} from "../../scripts/lib/windows-git-arch-package.mjs";
import { windowsJobLauncherPath, windowsJobSources } from "../../scripts/prepare-windows-job.mjs";
import {
  assertSystemImports, assertWindowsPathKindLinkInputs, windowsArgvEchoFixturePath, windowsGitArchPath, windowsJobRootProbeDir,
  windowsJobRootProbeFixturePath, windowsJobRootProbePath, windowsJobRootProbeReceiptPath, windowsMxcKernelObjectsProbePath,
  windowsNativeTestFixturePath, windowsNotificationCleanupPath, windowsOwnerFlowProbeFixturePath,
  windowsPathKindPath, windowsPathKindReceipt, windowsPathKindReceiptPath,
  windowsUninstallDialogObserverFixturePath, windowsUninstallDialogProbeFixturePath,
  windowsUninstallDialogToolsDir, windowsUninstallDialogToolsReceiptPath,
  verifyWindowsPathKindReceipt,
} from "../../scripts/lib/windows-path-kind-build.mjs";
import { resolveJobRootProbe } from "../../scripts/lib/windows-job-root-probe.mjs";
import { withVerifiedWindowsFixture } from "../../scripts/lib/windows-native-test-fixture.mjs";
import { resolveUninstallDialogTool, stageFilteredUninstallDialogProbe } from "../../scripts/lib/windows-uninstall-dialog-tools.mjs";
import { pathKindPe } from "../../src/__tests__/support/windows-path-kind-pe.mts";
import { prepareNotificationRecoveryPair, resolveNotificationRecoveryArch } from "../../scripts/lib/windows-notification-recovery.mjs";

it("confines library link options to the path reader and its generated module definition", () => {
  const build = "D:\\staging";
  const output = win32.join(build, "ave_path_facts.dll");
  const identity = { linker: "link", inputs: { sdkImports: "", staticCrt: [], libraries: [], rustLibraries: [] } };
  const check = (definition, target = output) => assertWindowsPathKindLinkInputs([
    "link", "-flavor", "link", "/DLL", `/IMPLIB:${target}.lib`, `/DEF:${definition}`,
  ].map(arg => JSON.stringify(arg)).join(" "), identity, build, target);
  const generated = win32.join(build, "rustcABC123", "lib.def");
  assert.doesNotThrow(() => check(generated));
  assert.throws(() => check(generated, win32.join(build, "ave-path-kind.exe")), /linker inputs/u);
  for (const unexpected of ["rustcABC123\\lib.def", "D:\\staging2\\rustcABC123\\lib.def", "D:\\staging\\rustcA\\..\\rustcB\\lib.def"]) {
    assert.throws(() => check(unexpected), /linker inputs/u);
  }
});

function pathKindBuildFixture(t) {
  const root = mkdtempSync(join(tmpdir(), "ave-windows-job-"));
  const buildTemp = mkdtempSync(join(tmpdir(), "ave cargo temp-"));
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(buildTemp, { recursive: true, force: true });
  });
  const crate = "native/windows-path-kind";
  for (const file of [
    join(crate, "src"), join(crate, "Cargo.toml"), join(crate, "Cargo.lock"), "rust-toolchain.toml",
    "scripts/build-windows-path-kind.mjs", "scripts/lib/windows-path-kind-build.mjs", ...windowsJobSources(process.cwd()),
  ]) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    cpSync(resolve(file), join(root, file), { recursive: true });
  }
  // Keep the real SystemRoot for runtime startup, then spoof it for the build.
  const runScript = (script, code, overrides = {}, args = []) => spawnSync(process.execPath, [
    "--input-type=module", "--eval", `Object.assign(process.env, ${JSON.stringify(overrides)});\n${code}`,
    pathToFileURL(resolve(script)).href, root, ...args,
  ], {
    encoding: "utf8", windowsHide: true,
    env: {
      ...process.env, TMP: buildTemp, TEMP: buildTemp, TMPDIR: buildTemp, AVE_TEST_TMP_ROOT: buildTemp,
    },
  });
  const runBuild = (overrides) => runScript("scripts/build-windows-path-kind.mjs",
    'const {buildWindowsPathKind} = await import(process.argv[1]); buildWindowsPathKind({root: process.argv[2]});',
    overrides);
  const receiptPath = join(root, windowsPathKindReceiptPath(process.arch));
  return { root, crate, runBuild, runScript, receiptPath, buildTemp };
}

describe("Windows path helper build", { skip: process.platform !== "win32" }, () => {
  it("stages the helper from the receipt snapshot that matched the build hash", (t) => {
    const { root, runScript, receiptPath } = pathKindBuildFixture(t);
    const build = runScript("scripts/build-windows-path-kind.mjs",
      'const {buildWindowsPathKind} = await import(process.argv[1]); buildWindowsPathKind({root: process.argv[2], gitArch: true});');
    assert.equal(build.status, 0, build.stderr);
    const receipt = readFileSync(receiptPath);
    const digest = createHash("sha256").update(receipt).digest("hex");
    const staged = join(root, "staged");
    mkdirSync(staged);
    const read = fs.readFileSync;
    let receiptReads = 0;
    const mockRead = t.mock.method(fs, "readFileSync", (path, options) => {
      const bytes = read(path, options);
      if (path === receiptPath && ++receiptReads === 1) writeFileSync(receiptPath, "{}");
      return bytes;
    });
    syncBuiltinESMExports();
    try {
      stageWindowsGitArchPackage(root, process.arch, digest, staged);
    } finally {
      mockRead.mock.restore();
      syncBuiltinESMExports();
    }
    assert.equal(receiptReads, 1);
    assert.equal(readFileSync(receiptPath, "utf8"), "{}");
    const recorded = JSON.parse(receipt);
    assert.equal(readFileSync(join(staged, "ave-git-arch.sha256"), "utf8"), recorded.gitArch.binarySha256);
    assert.equal(readFileSync(join(staged, "ave-notification-cleanup.sha256"), "utf8"), recorded.notificationCleanup.binarySha256);
    assert.deepEqual(JSON.parse(readFileSync(join(staged, "binding.json"), "utf8")).digests, {
      gitArch: recorded.gitArch.binarySha256, notificationCleanup: recorded.notificationCleanup.binarySha256,
    });
    // Staging removes the checkout helpers; hosted failure recovery uses the retained copy.
    assert.equal(existsSync(join(root, windowsNotificationCleanupPath(process.arch))), false);
    writeFileSync(receiptPath, receipt);
    assert.throws(() => prepareNotificationRecoveryPair({ root, env: {} }), /explicit build arch or receipt target/u);
    const pair = prepareNotificationRecoveryPair({ root, arch: process.arch, env: {} });
    t.after(() => rmSync(pair.directory, { recursive: true, force: true }));
    assert.equal(pair.sha256, recorded.notificationCleanup.binarySha256);
  });

  it("pins discovery and records every build tool before using it", { timeout: 60_000 }, (t) => {
    const { root, runBuild, receiptPath } = pathKindBuildFixture(t);
    const clean = runBuild();
    assert.equal(clean.status, 0, clean.stderr);
    const receipt = JSON.parse(readFileSync(receiptPath, "utf8"));
    const { tools } = receipt.identity.inputs;
    const discovery = tools.find(({ path }) => win32.basename(path) === "vswhere.exe");
    assert.ok(discovery);
    assert.equal(discovery.sha256, createHash("sha256").update(readFileSync(discovery.path)).digest("hex"));

    const hostile = runBuild({ SystemRoot: "Q:\\example", "ProgramFiles(x86)": root, PATH: root });
    assert.equal(hostile.status, 0, hostile.stderr);
    assert.deepEqual(JSON.parse(readFileSync(receiptPath, "utf8")).identity, receipt.identity);
  });

  it("rejects incomplete, duplicated or redirected build input inventories", { timeout: 60_000 }, (t) => {
    const { root, runBuild, receiptPath } = pathKindBuildFixture(t);
    const built = runBuild();
    assert.equal(built.status, 0, built.stderr);
    verifyWindowsPathKindReceipt(root, process.arch);
    const receipt = JSON.parse(readFileSync(receiptPath, "utf8"));
    const { inputs } = receipt.identity;
    for (const list of ["tools", "rustLibraries", "libraries"]) {
      for (let index = 0; index < inputs[list].length; index += 1) {
        const files = inputs[list].filter((_, i) => i !== index);
        writeFileSync(receiptPath, JSON.stringify({
          ...receipt, identity: { ...receipt.identity, inputs: { ...inputs, [list]: files } },
        }));
        assert.throws(() => verifyWindowsPathKindReceipt(root, process.arch), /toolchain identity/u, inputs[list][index].path);
      }
    }
    for (const unexpected of [inputs.tools[0], { ...inputs.tools[0], path: "Q:\\example\\vswhere.exe" }]) {
      writeFileSync(receiptPath, JSON.stringify({
        ...receipt, identity: { ...receipt.identity, inputs: { ...inputs, tools: [...inputs.tools, unexpected] } },
      }));
      assert.throws(() => verifyWindowsPathKindReceipt(root, process.arch), /toolchain identity/u);
    }
  });

  it("seals a real offline Cargo build and verifies its executed compiler command", { timeout: 60_000 }, (t) => {
    const { root, crate, runBuild, receiptPath } = pathKindBuildFixture(t);
    const clean = runBuild();
    assert.equal(clean.status, 0, clean.stderr);
    const cleanReceipt = JSON.parse(readFileSync(receiptPath, "utf8"));

    assert.match(cleanReceipt.pathFacts.invocation, /--crate-type cdylib/u);
    const library = join(root, "resources", "windows-path-kind", process.arch, "ave_path_facts.dll");
    assert.equal(createHash("sha256").update(readFileSync(library)).digest("hex"), cleanReceipt.pathFacts.binarySha256);
    const cargoHome = join(root, "user cargo home");
    mkdirSync(cargoHome);
    writeFileSync(join(cargoHome, "config.toml"), "[profile.release]\nopt-level = 1\n");
    const changedProfile = runBuild({ CARGO_HOME: cargoHome, CARGO_PROFILE_RELEASE_CODEGEN_UNITS: "1" });
    assert.equal(changedProfile.status, 0, changedProfile.stderr);
    assert.ok(changedProfile.stderr.includes("-C opt-level=3"));
    assert.ok(changedProfile.stderr.includes("-C codegen-units=16"));

    const substitute = join(root, "alternate.exe");
    const hostileConfig = '[build]\nrustc = "alternate.exe"\nrustc-wrapper = "alternate.exe"\n[profile.release]\nopt-level = 0\n';
    for (const folder of [join(root, ".cargo"), join(root, crate, ".cargo")]) {
      mkdirSync(folder);
      writeFileSync(join(folder, "config.toml"), hostileConfig);
    }
    const targetLinker = process.arch === "arm64" ? "AARCH64_PC_WINDOWS_MSVC" : "X86_64_PC_WINDOWS_MSVC";
    const hostile = runBuild({
      CARGO_HOME: cargoHome, CARGO_PROFILE_RELEASE_CODEGEN_UNITS: "1",
      RUSTC: substitute, RUSTC_WRAPPER: substitute, RUSTC_WORKSPACE_WRAPPER: substitute,
      CARGO_BUILD_RUSTC: substitute, CARGO_BUILD_RUSTC_WRAPPER: substitute, CARGO_BUILD_RUSTC_WORKSPACE_WRAPPER: substitute,
      RUSTUP_TOOLCHAIN: "alternate", RUSTUP_HOME: join(root, "alternate rustup"), CARGO: substitute,
      USERPROFILE: join(root, "alternate profile"), PATH: root,
      [`CARGO_TARGET_${targetLinker}_LINKER`]: substitute,
      RUSTFLAGS: "--unexpected", CARGO_ENCODED_RUSTFLAGS: "--unexpected", LINK: "/unexpected", LIB: root,
    });
    assert.equal(hostile.status, 0, hostile.stderr);
    verifyWindowsPathKindReceipt(root, process.arch);
    const receipt = JSON.parse(readFileSync(receiptPath, "utf8"));
    assert.equal(hostile.stderr.match(/^\s*Running `(.+)`\r?$/mu)?.[1], receipt.invocation);
    assert.deepEqual(receipt.identity, cleanReceipt.identity);
    assert.equal(receipt.invocation.replaceAll(receipt.targetDir, "<target>"),
      cleanReceipt.invocation.replaceAll(cleanReceipt.targetDir, "<target>"),
    );
    assert.ok(!receipt.invocation.includes(substitute));

    const manifest = join(root, crate, "Cargo.toml");
    const originalManifest = readFileSync(manifest, "utf8");
    writeFileSync(manifest, `${originalManifest}\n[profile.release.package.ave-path-kind]\nopt-level = 2\n`);
    const unexpectedFlags = runBuild();
    assert.equal(unexpectedFlags.status, 1);
    assert.ok(unexpectedFlags.stderr.includes("-C opt-level=2"));
    assert.ok(unexpectedFlags.stderr.includes("Unexpected Windows path helper compiler invocation"));
    assert.deepEqual(JSON.parse(readFileSync(receiptPath, "utf8")), receipt);
    writeFileSync(manifest, originalManifest);

    writeFileSync(receiptPath, JSON.stringify({ ...receipt, invocation: `${receipt.invocation} -C link-arg=/unexpected` }));
    assert.throws(() => verifyWindowsPathKindReceipt(root, process.arch), /Unexpected Windows path helper compiler invocation/u);

    const parent = join(root, "build parent");
    mkdirSync(join(parent, ".cargo"), { recursive: true });
    writeFileSync(join(parent, ".cargo", "config"), hostileConfig);
    const blocked = runBuild({ TMP: parent, TEMP: parent, TMPDIR: parent, AVE_TEST_TMP_ROOT: parent });
    assert.equal(blocked.status, 1);
    assert.ok(blocked.stderr.includes("Unexpected Cargo config above the Windows path helper build directory"));
  });

  it("isolates the link from crate-local libraries", { timeout: 60_000 }, (t) => {
    const { root, crate, runBuild, receiptPath } = pathKindBuildFixture(t);
    const clean = runBuild();
    assert.equal(clean.status, 0, clean.stderr);
    const executable = join(root, windowsPathKindPath(process.arch));
    const binary = readFileSync(executable);
    const cleanReceipt = JSON.parse(readFileSync(receiptPath, "utf8"));

    writeFileSync(join(root, crate, "libucrt.lib"), "unexpected archive");
    writeFileSync(join(root, "kernel32.lib"), "unexpected archive");
    const shadowed = runBuild();
    assert.equal(shadowed.status, 0, shadowed.stderr);
    assert.deepEqual(readFileSync(executable), binary);
    const receipt = JSON.parse(readFileSync(receiptPath, "utf8"));
    assert.deepEqual(receipt.identity.inputs, cleanReceipt.identity.inputs);
    assert.ok(receipt.identity.inputs.libraries.some(({ path, sha256 }) =>
      /libucrt\.lib$/iu.test(path) && /^[a-f0-9]{64}$/u.test(sha256)));
    verifyWindowsPathKindReceipt(root, process.arch);
  });

  it("replaces an independently supplied executable even with an authentic recorded command", { timeout: 60_000 }, (t) => {
    const { root, runBuild, runScript, receiptPath, buildTemp } = pathKindBuildFixture(t);
    const launcher = join(root, windowsJobLauncherPath(process.arch));
    mkdirSync(dirname(launcher), { recursive: true });
    writeFileSync(launcher, "launcher fixture");
    writeFileSync(join(root, windowsJobLauncherPath(process.arch, true)), "policy reader fixture");
    const built = runBuild();
    assert.equal(built.status, 0, built.stderr);
    const executable = join(root, windowsPathKindPath(process.arch));
    const original = readFileSync(executable);
    const supplied = pathKindPe();
    if (process.arch === "arm64") supplied.writeUInt16LE(0xaa64, 68);
    const receipt = JSON.parse(readFileSync(receiptPath, "utf8"));
    writeFileSync(executable, supplied);
    writeFileSync(receiptPath, JSON.stringify({ ...receipt, binarySha256: createHash("sha256").update(supplied).digest("hex") }));
    verifyWindowsPathKindReceipt(root, process.arch);

    const prepared = runScript("scripts/prepare-windows-job.mjs",
      'const {prepareWindowsJob} = await import(process.argv[1]); prepareWindowsJob({root: process.argv[2]});');
    assert.equal(prepared.status, 0, prepared.stderr);
    assert.equal(readFileSync(executable).equals(original), true);
    assert.deepEqual(readdirSync(buildTemp), []);
    verifyWindowsPathKindReceipt(root, process.arch);
  });

  it("gives each test build a private helper and fixture that a second build cannot replace", { timeout: 120_000 }, (t) => {
    const { root, runScript, buildTemp } = pathKindBuildFixture(t);
    const outputs = [mkdtempSync(join(buildTemp, "first-")), mkdtempSync(join(buildTemp, "second-"))];
    const build = (outDir) => {
      const result = runScript("scripts/build-windows-path-kind.mjs",
        "const {buildWindowsPathKind} = await import(process.argv[1]);"
        + "console.log(JSON.stringify(buildWindowsPathKind({root: process.argv[2], fixture: true, outDir: process.argv[3], gitArch: true})));",
        {}, [outDir]);
      assert.equal(result.status, 0, result.stderr);
      return JSON.parse(result.stdout.trim());
    };
    const first = build(outputs[0]);
    const selected = readFileSync(first.fixture);
    const second = build(outputs[1]);
    assert.deepEqual([first.helper, first.fixture], [join(outputs[0], "ave-path-kind.exe"), join(outputs[0], "ave-path-pin-test.exe")]);
    assert.deepEqual(
      [first.nativeTestFixture, first.argvEchoFixture, first.mxcKernelObjectsProbe],
      [
        join(outputs[0], "ave-native-test-fixture.exe"),
        join(outputs[0], "ave-argv-echo-fixture.exe"),
        join(outputs[0], "ave-mxc-kernel-objects-probe.exe"),
      ],
    );
    assert.notEqual(second.fixture, first.fixture);
    assert.equal(existsSync(join(outputs[0], "ave-uninstall-dialog-observer-fixture.exe")), false);
    for (const [index, result] of [first, second].entries()) {
      const gitArch = readFileSync(join(outputs[index], "ave-git-arch.exe"));
      assert.equal(createHash("sha256").update(gitArch).digest("hex"), result.gitArchBinarySha256);
      for (const [name, digest] of [
        ["ave_path_facts.dll", result.pathFactsBinarySha256],
        ["ave-notification-cleanup.exe", result.notificationCleanupBinarySha256],
        ["ave-notification-cleanup-fixture.exe", result.notificationCleanupFixtureSha256],
        ["ave-native-test-fixture.exe", result.nativeTestFixtureSha256],
        ["ave-argv-echo-fixture.exe", result.argvEchoFixtureSha256],
        ["ave-mxc-kernel-objects-probe.exe", result.mxcKernelObjectsProbeSha256],
      ]) {
        assert.equal(createHash("sha256").update(readFileSync(join(outputs[index], name))).digest("hex"), digest);
      }
    }
    assert.equal(readFileSync(first.fixture).equals(selected), true);
    assert.equal(createHash("sha256").update(readFileSync(first.helper)).digest("hex"), first.binarySha256);
    assert.deepEqual(readdirSync(buildTemp).sort(), outputs.map((output) => output.slice(buildTemp.length + 1)).sort());
    assert.equal(existsSync(join(root, windowsPathKindPath(process.arch))), false);
    const nativeTest = readFileSync(resolve("scripts/test-windows-path-kind.mjs"), "utf8");
    assert.ok(nativeTest.includes("buildWindowsPathKind({ root, fixture: true, outDir: output, gitArch: true })"));
    assert.ok(!nativeTest.includes("ave-path-pin-test.exe"));
  });

  it("refuses a helper substituted after the runner's build returns", { timeout: 120_000 }, (t) => {
    const { runScript } = pathKindBuildFixture(t);
    const code = [
      "import { registerHooks } from 'node:module';",
      "registerHooks({ load(url, context, nextLoad) {",
      "  if (!url.endsWith('/scripts/build-windows-path-kind.mjs')) return nextLoad(url, context);",
      "  return { format: 'module', shortCircuit: true, source: " +
        "\"import { writeFileSync } from 'node:fs'; import { buildWindowsPathKind as build } from \"" +
        " + JSON.stringify(url + '?original') + ';' + " +
        "\"export function buildWindowsPathKind(options) { const result = build({ ...options, root: process.argv[2] }); " +
        "writeFileSync(result.helper, 'substituted helper'); return result; }\" };",
      "}});",
      "await import(process.argv[1]);",
    ].join("\n");
    const result = runScript("scripts/test-windows-path-kind.mjs", code);
    assert.equal(result.status, 1);
    assert.ok(result.stderr.includes("Windows test executable does not match the producing build"));
  });

  it("refuses a pin fixture substituted after the builder publishes it", { timeout: 120_000 }, (t) => {
    const { runScript, buildTemp } = pathKindBuildFixture(t);
    const outDir = mkdtempSync(join(buildTemp, "pin-test-"));
    const code = [
      "import assert from 'node:assert/strict';",
      "import { createHash } from 'node:crypto';",
      "import { readFileSync, writeFileSync } from 'node:fs';",
      "const { buildWindowsPathKind } = await import(process.argv[1]);",
      "const { fixture, fixtureSha256 } = buildWindowsPathKind({ root: process.argv[2], fixture: true, outDir: process.argv[3] });",
      "assert.equal(fixtureSha256, createHash('sha256').update(readFileSync(fixture)).digest('hex'));",
      "const { withVerifiedWindowsExecutable } = await import(process.argv[4]);",
      "assert.equal(withVerifiedWindowsExecutable(fixture, fixtureSha256, path => path.endsWith('ave-path-pin-test.exe')), true);",
      "writeFileSync(fixture, 'substituted fixture');",
      "assert.throws(() => withVerifiedWindowsExecutable(fixture, fixtureSha256, () => assert.fail('launch reached')), " +
        "/Windows test executable does not match the producing build/);",
    ].join("\n");
    const result = runScript("scripts/build-windows-path-kind.mjs", code, {}, [
      outDir, pathToFileURL(resolve("scripts/lib/windows-locked-executable.mjs")).href,
    ]);
    assert.equal(result.status, 0, result.stderr);
  });

  it("binds the main bundle to fresh output instead of staged executable bytes", { timeout: 60_000 }, (t) => {
    const { root, runScript } = pathKindBuildFixture(t);
    const executable = join(root, windowsPathKindPath(process.arch));
    mkdirSync(dirname(executable), { recursive: true });
    const supplied = pathKindPe();
    writeFileSync(executable, supplied);
    const result = runScript("scripts/build-windows-path-kind.mjs",
      'const {buildWindowsPathKind} = await import(process.argv[1]); console.log(buildWindowsPathKind({root: process.argv[2]}).binarySha256);');
    assert.equal(result.status, 0, result.stderr);
    const built = readFileSync(executable);
    assert.equal(built.equals(supplied), false);
    assert.equal(result.stdout.trim(), createHash("sha256").update(built).digest("hex"));

    const dev = readFileSync(resolve("scripts/run-electron-dev.mjs"), "utf8");
    const bundle = readFileSync(resolve("scripts/build-main-esbuild.mjs"), "utf8");
    // The development watcher may pass its own build environment; the bundle it runs is still built fresh.
    assert.ok(dev.includes('spawnWatcher("main", process.execPath, [resolve(repoRoot, "scripts/build-main-esbuild.mjs"), "--watch"]'));
    assert.ok(bundle.includes('process.platform === "win32" ? buildWindowsPathKind({ root: repoRoot })'));
    assert.ok(bundle.includes('__AVE_WINDOWS_PATH_KIND_SHA256__: pathKindSha256 === null ? "null" : WINDOWS_PATH_KIND_BUNDLE_PIN'));
    assert.ok(bundle.includes('{ platform: "win32", sha256: pathKindSha256, declaration: windowsPathKindBundlePinDeclaration }'));
    assert.ok(bundle.includes('{ platform: "win32", sha256: pathFactsSha256, declaration: windowsPathFactsBundlePinDeclaration }'));
    assert.ok(bundle.includes('__AVE_WINDOWS_PATH_FACTS_SHA256__: pathFactsSha256 === null ? "null" : WINDOWS_PATH_FACTS_BUNDLE_PIN'));
    assert.ok(bundle.includes('{ platform: "win32", sha256: ownerClaimSha256, declaration: windowsOwnerClaimBundlePinDeclaration }'));
  });

  it("builds standalone uninstall-dialog tools into build-evidence and keeps packaging builds product-only", (t) => {
    const { root, runScript } = pathKindBuildFixture(t);
    const built = runScript("scripts/build-windows-path-kind.mjs",
      "const { buildWindowsPathKind } = await import(process.argv[1]);"
      + "console.log(JSON.stringify(buildWindowsPathKind({ root: process.argv[2], uninstallDialogTools: true })));");
    assert.equal(built.status, 0, built.stderr);
    const tools = JSON.parse(built.stdout.trim());
    const toolsDir = join(root, windowsUninstallDialogToolsDir(process.arch));
    const toolsReceiptPath = join(root, windowsUninstallDialogToolsReceiptPath(process.arch));
    assert.equal(tools.directory, toolsDir);
    assert.equal(tools.receiptPath, toolsReceiptPath);
    assert.equal(createHash("sha256").update(readFileSync(toolsReceiptPath)).digest("hex"), tools.receiptSha256);

    const observer = resolveUninstallDialogTool("uninstallDialogObserver", {
      root, arch: process.arch, expectedReceiptSha256: tools.receiptSha256,
    });
    assert.equal(observer.path, join(toolsDir, "ave-uninstall-dialog-observer-fixture.exe"));
    assert.equal(observer.binarySha256, tools.uninstallDialogObserverSha256);
    assert.throws(
      () => stageFilteredUninstallDialogProbe("uninstallDialogObserver", root, { root, arch: process.arch, expectedReceiptSha256: tools.receiptSha256 }),
      /must run directly without staging/u,
    );

    const stageDir = mkdtempSync(join(tmpdir(), "ave-probe-stage-"));
    t.after(() => rmSync(stageDir, { recursive: true, force: true }));
    const stagedOwner = stageFilteredUninstallDialogProbe("ownerFlowProbe", stageDir, {
      root, arch: process.arch, expectedReceiptSha256: tools.receiptSha256,
    });
    assert.equal(stagedOwner.path, join(stageDir, "ave-owner-flow-probe-fixture.exe"));
    assert.equal(stagedOwner.binarySha256, tools.ownerFlowProbeSha256);

    // Packaging build (fixture: false, gitArch: true) must leave build-evidence untouched
    // and never emit any of the three uninstall-dialog fixtures under resources/.
    const packBuild = runScript("scripts/build-windows-path-kind.mjs",
      "const { buildWindowsPathKind } = await import(process.argv[1]); buildWindowsPathKind({ root: process.argv[2], gitArch: true });");
    assert.equal(packBuild.status, 0, packBuild.stderr);
    assert.equal(existsSync(join(root, windowsUninstallDialogObserverFixturePath(process.arch))), false);
    assert.equal(existsSync(join(root, windowsOwnerFlowProbeFixturePath(process.arch))), false);
    assert.equal(existsSync(join(root, windowsUninstallDialogProbeFixturePath(process.arch))), false);
    assert.equal(existsSync(join(root, windowsNativeTestFixturePath(process.arch))), false);
    assert.equal(existsSync(join(root, windowsArgvEchoFixturePath(process.arch))), false);
    assert.equal(existsSync(join(root, windowsMxcKernelObjectsProbePath(process.arch))), false);
    assert.equal(createHash("sha256").update(readFileSync(toolsReceiptPath)).digest("hex"), tools.receiptSha256);

    // Product binaries must continue to reject user32.dll imports, while dialog tools allow them.
    const packReceipt = JSON.parse(readFileSync(join(root, windowsPathKindReceiptPath(process.arch)), "utf8"));
    assert.equal(packReceipt.nativeTestFixture, undefined);
    assert.equal(packReceipt.argvEchoFixture, undefined);
    assert.equal(packReceipt.mxcKernelObjectsProbe, undefined);
    const toolsReceipt = JSON.parse(readFileSync(toolsReceiptPath, "utf8"));
    const user32Pe = pathKindPe("user32.dll", false);
    if (process.arch === "arm64") user32Pe.writeUInt16LE(0xaa64, 68);
    for (const [name, invocation] of [
      ["ave-path-kind", packReceipt.invocation],
      ["ave-owner-claim", packReceipt.ownerClaim.invocation],
      ["ave-git-arch", packReceipt.gitArch.invocation],
      ["ave-notification-cleanup", packReceipt.notificationCleanup.invocation],
    ]) {
      assert.throws(
        () => windowsPathKindReceipt(root, process.arch, { identity: packReceipt.identity, invocation, targetDir: packReceipt.targetDir }, user32Pe, name),
        /unapproved DLL: user32\.dll/u,
        name,
      );
    }
    for (const [name, key] of [
      ["ave-uninstall-dialog-observer-fixture", "uninstallDialogObserver"],
      ["ave-owner-flow-probe-fixture", "ownerFlowProbe"],
      ["ave-uninstall-dialog-probe-fixture", "uninstallDialogProbe"],
    ]) {
      assert.doesNotThrow(
        () => windowsPathKindReceipt(root, process.arch, {
          identity: toolsReceipt.identity, invocation: toolsReceipt[key].invocation, targetDir: toolsReceipt.targetDir,
        }, user32Pe, name),
        name,
      );
    }

    // Fixture checkout build emits full audited receipts for the 3 test-fixture/probe bins and rejects user32/oleaut32 on them.
    const fixtureBuild = runScript("scripts/build-windows-path-kind.mjs",
      "const { buildWindowsPathKind } = await import(process.argv[1]); buildWindowsPathKind({ root: process.argv[2], fixture: true });");
    assert.equal(fixtureBuild.status, 0, fixtureBuild.stderr);
    const verifiedFixtures = verifyWindowsPathKindReceipt(root, process.arch, { fixture: true });
    const fixtureReceipt = JSON.parse(readFileSync(join(root, windowsPathKindReceiptPath(process.arch)), "utf8"));
    const oleaut32Pe = pathKindPe("oleaut32.dll", false);
    if (process.arch === "arm64") oleaut32Pe.writeUInt16LE(0xaa64, 68);
    for (const [name, key, digestKey, pathFn] of [
      ["ave-native-test-fixture", "nativeTestFixture", "nativeTestFixtureSha256", windowsNativeTestFixturePath],
      ["ave-argv-echo-fixture", "argvEchoFixture", "argvEchoFixtureSha256", windowsArgvEchoFixturePath],
      ["ave-mxc-kernel-objects-probe", "mxcKernelObjectsProbe", "mxcKernelObjectsProbeSha256", windowsMxcKernelObjectsProbePath],
      ["ave-job-root-probe", "jobRootProbe", "jobRootProbeSha256", windowsJobRootProbePath],
      ["ave-job-root-probe-fixture", "jobRootProbeFixture", "jobRootProbeFixtureSha256", windowsJobRootProbeFixturePath],
    ]) {
      assert.equal(verifiedFixtures[digestKey], fixtureReceipt[key].binarySha256);
      for (const [pe, dll] of [[user32Pe, "user32\\.dll"], [oleaut32Pe, "oleaut32\\.dll"]]) {
        assert.throws(
          () => windowsPathKindReceipt(root, process.arch, {
            identity: fixtureReceipt.identity, invocation: fixtureReceipt[key].invocation, targetDir: fixtureReceipt.targetDir,
          }, pe, name),
          new RegExp(`unapproved DLL: ${dll}`, "u"),
          `${name} must reject ${dll}`,
        );
      }
      const binPath = join(root, pathFn(process.arch));
      const originalBytes = readFileSync(binPath);
      writeFileSync(binPath, Buffer.concat([originalBytes, Buffer.from("tampered")]));
      try {
        assert.throws(() => verifyWindowsPathKindReceipt(root, process.arch, { fixture: true }), /build inputs or binary changed/u, name);
      } finally {
        writeFileSync(binPath, originalBytes);
      }
    }

    // Without a standalone build, a local run uses the fixture build's probe only while it matches the receipt.
    const local = resolveJobRootProbe({ root, arch: process.arch, env: {} });
    assert.equal(local.path, join(root, windowsJobRootProbePath(process.arch)));
    assert.equal(local.binarySha256, fixtureReceipt.jobRootProbe.binarySha256);
    const probePath = join(root, windowsJobRootProbePath(process.arch));
    const probeBytes = readFileSync(probePath);
    writeFileSync(probePath, Buffer.concat([probeBytes, Buffer.from("tampered")]));
    try {
      assert.throws(() => resolveJobRootProbe({ root, arch: process.arch, env: {} }), /build inputs or binary changed/u);
    } finally {
      writeFileSync(probePath, probeBytes);
    }
  });

  it("builds the standalone job-root probe and runs it only against its pins", { timeout: 120_000 }, (t) => {
    const { root, runScript } = pathKindBuildFixture(t);
    const arch = process.arch;
    const rejected = runScript("scripts/build-windows-path-kind.mjs",
      "const { buildWindowsPathKind } = await import(process.argv[1]);"
      + "buildWindowsPathKind({ root: process.argv[2], jobRootProbe: true, outDir: process.argv[2] });");
    assert.notEqual(rejected.status, 0);
    assert.match(rejected.stderr, /jobRootProbe cannot be combined with outDir or uninstallDialogTools/u);
    const built = runScript("scripts/build-windows-path-kind.mjs",
      "const { buildWindowsPathKind } = await import(process.argv[1]);"
      + "console.log(JSON.stringify(buildWindowsPathKind({ root: process.argv[2], jobRootProbe: true })));");
    assert.equal(built.status, 0, built.stderr);
    const probe = JSON.parse(built.stdout.trim().split(/\r?\n/u).at(-1));
    const probePath = join(root, windowsJobRootProbeDir(arch), "ave-job-root-probe.exe");
    const receiptPath = join(root, windowsJobRootProbeReceiptPath(arch));
    assert.equal(probe.probe, probePath);
    assert.equal(probe.receiptPath, receiptPath);
    assert.equal(createHash("sha256").update(readFileSync(receiptPath)).digest("hex"), probe.receiptSha256);
    assert.equal(createHash("sha256").update(readFileSync(probePath)).digest("hex"), probe.binarySha256);
    const receipt = JSON.parse(readFileSync(receiptPath, "utf8"));
    assert.deepEqual(Object.keys(receipt).sort(), ["identity", "jobRootProbe", "targetDir"]);
    assert.equal(existsSync(join(root, windowsJobRootProbePath(arch))), false);
    assert.equal(existsSync(join(root, windowsPathKindPath(arch))), false);

    const pins = { AVE_CI_JOB_ROOT_PROBE_RECEIPT_SHA256: probe.receiptSha256, AVE_CI_JOB_ROOT_PROBE_SHA256: probe.binarySha256 };
    const onActions = (env) => resolveJobRootProbe({ root, arch, env: { GITHUB_ACTIONS: "true", ...env } });
    assert.deepEqual(onActions(pins), { path: probePath, binarySha256: probe.binarySha256, receiptSha256: probe.receiptSha256 });
    assert.throws(() => onActions({}), /receipt digest is missing or invalid/u);
    assert.throws(() => onActions({ ...pins, AVE_CI_JOB_ROOT_PROBE_RECEIPT_SHA256: "" }), /receipt digest is missing or invalid/u);
    assert.throws(() => onActions({ AVE_CI_JOB_ROOT_PROBE_RECEIPT_SHA256: probe.receiptSha256 }), /binary digest is missing or invalid/u);
    assert.throws(() => onActions({ ...pins, AVE_CI_JOB_ROOT_PROBE_SHA256: "" }), /binary digest is missing or invalid/u);
    assert.throws(() => onActions({ ...pins, AVE_CI_JOB_ROOT_PROBE_RECEIPT_SHA256: "0".repeat(64) }), /receipt does not match the producing build/u);
    assert.throws(() => onActions({ ...pins, AVE_CI_JOB_ROOT_PROBE_SHA256: "0".repeat(64) }), /not the output of the producing build/u);

    assert.equal(resolveJobRootProbe({ root, arch, env: {} }).path, probePath);
    const probeBytes = readFileSync(probePath);
    writeFileSync(probePath, Buffer.concat([probeBytes, Buffer.from("tampered")]));
    try {
      assert.throws(() => resolveJobRootProbe({ root, arch, env: {} }), /build inputs or binary changed/u);
      assert.throws(() => onActions(pins), /build inputs or binary changed/u);
    } finally {
      writeFileSync(probePath, probeBytes);
    }

    for (const name of ["ave-job-root-probe", "ave-job-root-probe-fixture"]) {
      for (const dll of ["KERNEL32.dll", "ntdll.dll", "ADVAPI32.dll", "api-ms-win-core-synch-l1-2-0.dll"]) {
        const pe = pathKindPe(dll, false);
        if (arch === "arm64") pe.writeUInt16LE(0xaa64, 68);
        assert.doesNotThrow(() => assertSystemImports(pe, name), `${name} ${dll}`);
      }
      for (const dll of ["ws2_32.dll", "ole32.dll", "shell32.dll", "user32.dll", "rstrtmgr.dll", "bcrypt.dll"]) {
        const pe = pathKindPe(dll, dll === "user32.dll");
        if (arch === "arm64") pe.writeUInt16LE(0xaa64, 68);
        assert.throws(() => assertSystemImports(pe, name), new RegExp(`unapproved DLL: ${dll.replace(".", "\\.")}`, "u"), `${name} ${dll}`);
      }
    }
  });
});

describe("Windows job-root probe wire", { skip: process.platform !== "win32" }, () => {
  // The legacy query left an unconvertible creation time off the match and failed the scan with this reason.
  it("omits an unconvertible creation time from the process match and fails the scan", async (t) => {
    const root = mkdtempSync(join(tmpdir(), "ave-job-root-created-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const child = spawn(process.execPath, ["-e", "console.log('ready'); process.stdin.resume();", "--", join(root, "example.log")],
      { cwd: tmpdir(), windowsHide: true, stdio: "pipe" });
    const exited = once(child, "exit");
    try {
      const [ready] = await Promise.race([once(child.stdout, "data"), exited.then(() => { throw new Error("Process fixture exited early"); })]);
      assert.equal(ready.toString().trim(), "ready");
      const query = (...faults) => withVerifiedWindowsFixture("jobRootProbeFixture", executable => spawnSync(executable,
        ["--mode", "preflight", "--root", root, ...faults.flatMap(fault => ["--fault", fault])],
        { encoding: "utf8", windowsHide: true, env: { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR } }));
      const records = (result) => {
        assert.equal(result.status, 0, result.stderr);
        const lines = result.stdout.split("\r\n");
        assert.equal(lines.pop(), "");
        return lines;
      };
      const match = (lines) => lines.filter(line => line.startsWith(`{"kind":"process","pid":${child.pid},`));
      const status = (lines) => JSON.parse(lines.at(-1));

      // Working control: the live creation time is a round-trip UTC timestamp.
      const live = records(query());
      assert.equal(match(live).length, 1, live.join("\n"));
      assert.match(JSON.parse(match(live)[0]).created, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{7}Z$/u);
      assert.equal(status(live).failed, false, live.at(-1));

      const faulted = records(query(`invalid-created=${child.pid}`));
      assert.deepEqual(match(faulted), [JSON.stringify({
        kind: "process", pid: child.pid, reason: "argument", unresolvedParentPid: process.pid, image: process.execPath,
      })]);
      assert.equal(status(faulted).kind, "processes");
      assert.equal(status(faulted).failed, true);
      assert.equal(status(faulted).reason, "process match metadata unavailable");
    } finally {
      child.stdin.end();
      await exited;
    }
  });
});

describe("Windows installer Git helper staging", () => {
  it("clears stale inputs before a build and removes an unverified helper", (t) => {
    const root = mkdtempSync(join(tmpdir(), "ave-git-arch-staging-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const exe = join(root, windowsGitArchPath("x64"));
    const pin = join(dirname(exe), "ave-git-arch.sha256");
    mkdirSync(dirname(exe), { recursive: true });
    writeFileSync(exe, "stale image");
    writeFileSync(pin, "stale pin");
    invalidateWindowsGitArchPackage(root, "x64");
    assert.equal(existsSync(exe), false);
    assert.equal(existsSync(pin), false);

    writeFileSync(exe, "unverified image");
    writeFileSync(join(root, windowsPathKindReceiptPath("x64")), "{}");
    assert.throws(() => stageWindowsGitArchPackage(root, "x64", "0".repeat(64)), /receipt changed/u);
    assert.equal(existsSync(exe), false);
  });

  it("retains the notification recovery copy exclusively and rejects copy or kept-copy hash mismatches", (t) => {
    const root = mkdtempSync(join(tmpdir(), "ave-notification-recovery-retain-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const staged = join(root, "staged");
    mkdirSync(staged);
    const bytes = Buffer.from("producing notification cleanup image");
    const digest = createHash("sha256").update(bytes).digest("hex");
    writeFileSync(join(staged, "ave-notification-cleanup.exe"), bytes);

    const receiptPath = join(root, windowsPathKindReceiptPath("x64"));
    mkdirSync(dirname(receiptPath), { recursive: true });
    const receipt = Buffer.from(JSON.stringify({
      identity: { target: "x86_64-pc-windows-msvc" },
      notificationCleanup: { binarySha256: digest },
    }));
    writeFileSync(receiptPath, receipt);
    const receiptSha256 = createHash("sha256").update(receipt).digest("hex");

    const recovery = join(root, windowsNotificationRecoveryPath("x64"));
    const keptExe = join(recovery, "ave-notification-cleanup.exe");
    const bindingPath = join(recovery, "binding.json");

    // 1. Exclusive create refuses an existing file without overwriting or deleting it.
    mkdirSync(recovery, { recursive: true });
    writeFileSync(keptExe, "pre-existing file");
    assert.throws(
      () => retainNotificationRecoveryCopy(root, "x64", receiptSha256, digest, staged),
      { code: "EEXIST" },
    );
    assert.equal(readFileSync(keptExe, "utf8"), "pre-existing file");
    assert.equal(existsSync(bindingPath), false);

    // Pre-existing binding.json is also refused exclusively and cleans up the newly created copy.
    rmSync(keptExe);
    writeFileSync(bindingPath, "pre-existing binding");
    assert.throws(
      () => retainNotificationRecoveryCopy(root, "x64", receiptSha256, digest, staged),
      { code: "EEXIST" },
    );
    assert.equal(existsSync(keptExe), false);
    assert.equal(readFileSync(bindingPath, "utf8"), "pre-existing binding");
    invalidateWindowsGitArchPackage(root, "x64");
    assert.equal(existsSync(recovery), false);

    // 2. Copy re-hash mismatch fails closed and removes the bad copy.
    const wrongDigest = "0".repeat(64);
    assert.throws(
      () => retainNotificationRecoveryCopy(root, "x64", receiptSha256, wrongDigest, staged),
      /does not match the producing build/u,
    );
    assert.equal(existsSync(keptExe), false);
    assert.equal(existsSync(bindingPath), false);

    // Valid retention creates the bound copy and passes re-hash.
    retainNotificationRecoveryCopy(root, "x64", receiptSha256, digest, staged);
    assert.equal(readFileSync(keptExe).equals(bytes), true);
    assert.deepEqual(JSON.parse(readFileSync(bindingPath, "utf8")), { arch: "x64", receiptSha256, sha256: digest });

    // Post-copy re-hash mismatch in prepareNotificationRecoveryPair rejects and removes the bad pair dir.
    const originalCopy = fs.copyFileSync;
    let copiedTarget;
    const mockCopy = t.mock.method(fs, "copyFileSync", (source, destination, mode) => {
      originalCopy(source, destination, mode);
      if (source === keptExe) {
        copiedTarget = destination;
        writeFileSync(destination, "corrupted copy");
      }
    });
    syncBuiltinESMExports();
    try {
      assert.throws(
        () => prepareNotificationRecoveryPair({ root, arch: "x64", env: {} }),
        /not the producing build's output/u,
      );
    } finally {
      mockCopy.mock.restore();
      syncBuiltinESMExports();
    }
    assert.ok(copiedTarget);
    assert.equal(existsSync(copiedTarget), false);
    assert.equal(existsSync(dirname(copiedTarget)), false);

    // 3. Reusing an existing kept copy re-hashes it before trusting or copying it.
    writeFileSync(keptExe, "tampered kept copy");
    let copyCalled = false;
    const spyCopy = t.mock.method(fs, "copyFileSync", (...args) => {
      copyCalled = true;
      return originalCopy(...args);
    });
    syncBuiltinESMExports();
    try {
      assert.throws(
        () => prepareNotificationRecoveryPair({ root, arch: "x64", env: {} }),
        /not the producing build's output/u,
      );
    } finally {
      spyCopy.mock.restore();
      syncBuiltinESMExports();
    }
    assert.equal(copyCalled, false);
  });

  it("resolves recovery architecture from the explicit build arch or receipt and fails closed when missing", (t) => {
    const root = mkdtempSync(join(tmpdir(), "ave-notification-recovery-arch-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const nonHostArch = process.arch === "arm64" ? "x64" : "arm64";
    const nonHostTarget = nonHostArch === "arm64" ? "aarch64-pc-windows-msvc" : "x86_64-pc-windows-msvc";
    const staged = join(root, "staged");
    mkdirSync(staged);
    const bytes = Buffer.from(`cleanup binary for ${nonHostArch}`);
    const digest = createHash("sha256").update(bytes).digest("hex");
    writeFileSync(join(staged, "ave-notification-cleanup.exe"), bytes);

    const receiptPath = join(root, windowsPathKindReceiptPath(nonHostArch));
    mkdirSync(dirname(receiptPath), { recursive: true });
    const receipt = Buffer.from(JSON.stringify({
      identity: { target: nonHostTarget },
      notificationCleanup: { binarySha256: digest },
    }));
    writeFileSync(receiptPath, receipt);
    const receiptSha256 = createHash("sha256").update(receipt).digest("hex");
    retainNotificationRecoveryCopy(root, nonHostArch, receiptSha256, digest, staged);

    // Omitting arch fails closed instead of defaulting to process.arch.
    assert.throws(
      () => prepareNotificationRecoveryPair({ root, env: {} }),
      /explicit build arch or receipt target/u,
    );
    // Unsupported arch fails closed.
    assert.throws(
      () => prepareNotificationRecoveryPair({ root, arch: "ia32", env: {} }),
      /arch is unsupported/u,
    );
    // Explicit non-host arch resolves the matching arch directory and receipt.
    const explicitPair = prepareNotificationRecoveryPair({ root, arch: nonHostArch, env: {} });
    t.after(() => rmSync(explicitPair.directory, { recursive: true, force: true }));
    assert.equal(explicitPair.sha256, digest);

    // Rehearsal mode resolves arch from the receipt when arch is omitted.
    const recoveryDir = join(root, windowsNotificationRecoveryPath(nonHostArch));
    const rehearsalEnv = {
      AVE_RELEASE_REHEARSAL: "1",
      AVE_REHEARSAL_WINDOWS_HELPER_RECEIPT: receiptPath,
      AVE_REHEARSAL_WINDOWS_NOTIFICATION_RECOVERY: recoveryDir,
    };
    const receiptPair = prepareNotificationRecoveryPair({ env: rehearsalEnv });
    t.after(() => rmSync(receiptPair.directory, { recursive: true, force: true }));
    assert.equal(receiptPair.sha256, digest);

    // Mismatch between explicit arch and receipt target fails closed.
    assert.throws(
      () => prepareNotificationRecoveryPair({ env: rehearsalEnv, arch: process.arch }),
      /arch does not match the producing receipt/u,
    );

    // Missing arch in both call and receipt fails closed.
    const archlessReceipt = join(root, "archless.build.json");
    const archlessBytes = Buffer.from(JSON.stringify({ notificationCleanup: { binarySha256: digest } }));
    writeFileSync(archlessReceipt, archlessBytes);
    const archlessRecovery = join(root, "archless-recovery");
    mkdirSync(archlessRecovery);
    writeFileSync(join(archlessRecovery, "ave-notification-cleanup.exe"), bytes);
    writeFileSync(join(archlessRecovery, "binding.json"), JSON.stringify({
      receiptSha256: createHash("sha256").update(archlessBytes).digest("hex"),
      sha256: digest,
    }));
    assert.throws(
      () => prepareNotificationRecoveryPair({
        env: {
          AVE_RELEASE_REHEARSAL: "1",
          AVE_REHEARSAL_WINDOWS_HELPER_RECEIPT: archlessReceipt,
          AVE_REHEARSAL_WINDOWS_NOTIFICATION_RECOVERY: archlessRecovery,
        },
      }),
      /explicit build arch or receipt target/u,
    );

    // Mismatch between resolved arch and retained binding arch fails closed.
    writeFileSync(join(archlessRecovery, "binding.json"), JSON.stringify({
      arch: process.arch,
      receiptSha256: createHash("sha256").update(archlessBytes).digest("hex"),
      sha256: digest,
    }));
    assert.throws(
      () => prepareNotificationRecoveryPair({
        arch: nonHostArch,
        env: {
          AVE_RELEASE_REHEARSAL: "1",
          AVE_REHEARSAL_WINDOWS_HELPER_RECEIPT: archlessReceipt,
          AVE_REHEARSAL_WINDOWS_NOTIFICATION_RECOVERY: archlessRecovery,
        },
      }),
      /arch does not match the retained binding/u,
    );

    // Installed-tree fallback: uses installed tree when present, falls back to explicit
    // build arch / installer path / receipt target when absent, and fails closed when none exist.
    const installDir = join(root, "installed-app");
    mkdirSync(join(installDir, "resources", "windows-path-kind", nonHostArch), { recursive: true });
    assert.equal(resolveNotificationRecoveryArch({ installDir }), nonHostArch);
    rmSync(installDir, { recursive: true, force: true });

    // Once the installed tree is gone, explicit build arch, installer path, or receipt target resolve it.
    const archFromBuild = resolveNotificationRecoveryArch({ installDir, buildArch: nonHostArch });
    assert.equal(archFromBuild, nonHostArch);
    const pairFromBuild = prepareNotificationRecoveryPair({ root, arch: archFromBuild, env: {} });
    t.after(() => rmSync(pairFromBuild.directory, { recursive: true, force: true }));
    assert.equal(pairFromBuild.sha256, digest);

    const archFromInstaller = resolveNotificationRecoveryArch({
      installDir,
      installerPath: `C:\\release\\Ave-1.2.3-windows-${nonHostArch}-setup.exe`,
    });
    assert.equal(archFromInstaller, nonHostArch);
    const pairFromInstaller = prepareNotificationRecoveryPair({ root, arch: archFromInstaller, env: {} });
    t.after(() => rmSync(pairFromInstaller.directory, { recursive: true, force: true }));
    assert.equal(pairFromInstaller.sha256, digest);

    const archFromReceipt = resolveNotificationRecoveryArch({ installDir, receiptPath });
    assert.equal(archFromReceipt, nonHostArch);
    const pairFromReceipt = prepareNotificationRecoveryPair({ root, arch: archFromReceipt, env: {} });
    t.after(() => rmSync(pairFromReceipt.directory, { recursive: true, force: true }));
    assert.equal(pairFromReceipt.sha256, digest);

    // Conflicting sources fail closed.
    assert.throws(
      () => resolveNotificationRecoveryArch({
        installDir,
        buildArch: process.arch,
        installerPath: `C:\\release\\Ave-1.2.3-windows-${nonHostArch}-setup.exe`,
      }),
      /architecture sources disagree/u,
    );

    // When the installed tree is absent and no fallback source provides an arch, recovery fails closed.
    const missingArch = resolveNotificationRecoveryArch({ installDir, installerPath: "C:\\release\\custom-setup.exe" });
    assert.equal(missingArch, undefined);
    assert.throws(
      () => prepareNotificationRecoveryPair({ root, arch: missingArch, env: {} }),
      /explicit build arch or receipt target/u,
    );
  });

  it("frees the reservation for the next build when exit cleanup is interrupted", { skip: process.platform !== "win32" }, (t) => {
    const resources = mkdtempSync(join(tmpdir(), "ave-git-arch-exit-"));
    t.after(() => rmSync(resources, { recursive: true, force: true }));
    const module = new URL("../../scripts/lib/windows-git-arch-package.mjs", import.meta.url);
    const runBuilder = (setup = "") => spawnSync(process.execPath, ["--input-type=module", "--eval",
      `${setup}
       const { reserveWindowsGitArchPackage } = await import(${JSON.stringify(module.href)});
       reserveWindowsGitArchPackage(process.argv[1], "x64");`, resources], { encoding: "utf8", windowsHide: true });

    const interrupted = runBuilder(`
      import fs from "node:fs";
      import { syncBuiltinESMExports } from "node:module";
      import { join } from "node:path";
      const remove = fs.rmSync;
      fs.rmSync = (path, options) => {
        const lock = join(path, "builder.lock");
        if (options?.recursive && fs.existsSync(lock)) {
          remove(lock);
          throw new Error("Simulated interruption during reservation deletion");
        }
        return remove(path, options);
      };
      syncBuiltinESMExports();`);
    assert.equal(interrupted.status, 1, interrupted.stderr);
    assert.match(interrupted.stderr, /Simulated interruption during reservation deletion/u);
    assert.equal(existsSync(join(resources, ".ave-git-arch-x64")), false);
    const leftovers = readdirSync(resources);
    assert.equal(leftovers.length, 1);
    assert.match(leftovers[0], /^\.ave-git-arch-x64-stale-/u);

    const next = runBuilder();
    assert.equal(next.status, 0, next.stderr);
    assert.deepEqual(readdirSync(resources), leftovers);
  });

  it("recovers a terminated build and refuses a live PID with the recorded start time", { skip: process.platform !== "win32" }, (t) => {
    const resources = mkdtempSync(join(tmpdir(), "ave-git-arch-recovery-"));
    t.after(() => rmSync(resources, { recursive: true, force: true }));
    const recover = (arch) => spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-File",
      "scripts/recover-windows-git-arch-package.ps1", "-Architecture", arch, "-BuildResourcesDirectory", resources],
    { encoding: "utf8", windowsHide: true });
    const live = reserveWindowsGitArchPackage(resources, "x64");
    assert.throws(() => reserveWindowsGitArchPackage(resources, "x64"), {
      code: "EEXIST", message: /recover-windows-git-arch-package\.ps1/u,
    });
    const refused = recover("x64");
    assert.equal(refused.status, 1, refused.stderr);
    assert.match(refused.stderr, /build is active/u);
    assert.ok(existsSync(live));

    const module = new URL("../../scripts/lib/windows-git-arch-package.mjs", import.meta.url);
    const interrupted = spawnSync(process.execPath, ["--input-type=module", "--eval",
      `import { reserveWindowsGitArchPackage } from ${JSON.stringify(module.href)};
       reserveWindowsGitArchPackage(process.argv[1], "arm64");
       process.kill(process.pid, "SIGKILL");`, resources], { encoding: "utf8" });
    const stale = join(resources, ".ave-git-arch-arm64");
    assert.ok(existsSync(join(stale, "builder.lock")), interrupted.stderr);
    assert.equal(existsSync(join(stale, "binding.json")), false);
    const removed = recover("arm64");
    assert.equal(removed.status, 0, removed.stderr);
    assert.equal(existsSync(stale), false);

    mkdirSync(stale);
    const { startedAt } = JSON.parse(readFileSync(join(live, "builder.lock"), "utf8"));
    writeFileSync(join(stale, "builder.lock"), JSON.stringify({ builderPid: process.pid, startedAt: String(BigInt(startedAt) - 1n) }));
    const reusedPid = recover("arm64");
    assert.equal(reusedPid.status, 0, reusedPid.stderr);
    assert.equal(existsSync(stale), false);
    assert.equal(reserveWindowsGitArchPackage(resources, "arm64"), stale);
  });

  it("checks the staged helpers through both installer compiler launches", async (t) => {
    const resources = mkdtempSync(join(tmpdir(), "ave-git-arch-embed-"));
    t.after(() => rmSync(resources, { recursive: true, force: true }));
    const directory = join(resources, ".ave-git-arch-x64");
    mkdirSync(directory);
    const image = pathKindPe();
    const helpers = {
      gitArch: { exe: join(directory, "ave-git-arch.exe"), pin: join(directory, "ave-git-arch.sha256") },
      notificationCleanup: {
        exe: join(directory, "ave-notification-cleanup.exe"), pin: join(directory, "ave-notification-cleanup.sha256"),
      },
    };
    const { exe, pin } = helpers.notificationCleanup;
    const binding = join(directory, "binding.json");
    const digest = createHash("sha256").update(image).digest("hex");
    const receiptSha256 = "1".repeat(64);
    const bind = (arch, digests = { gitArch: digest, notificationCleanup: digest }) =>
      writeFileSync(binding, JSON.stringify({ arch, receiptSha256, digests, builderPid: process.pid }));
    for (const helper of Object.values(helpers)) {
      writeFileSync(helper.exe, image);
      writeFileSync(helper.pin, digest);
    }
    bind("x64");
    assert.doesNotThrow(() => assertWindowsGitArchPackage("x64", resources));
    bind("x64", { gitArch: digest });
    assert.throws(() => assertWindowsGitArchPackage("x64", resources), /invocation is invalid/u);
    bind("x64");

    const require = createRequire(import.meta.url);
    const builderRequire = createRequire(require.resolve("electron-builder"));
    builderRequire("app-builder-lib");
    const nsisModule = builderRequire.resolve("app-builder-lib/out/targets/nsis/NsisTarget.js");
    const nsisRequire = createRequire(nsisModule);
    const { NsisTarget } = nsisRequire(nsisModule);
    t.mock.method(nsisRequire("../../toolsets/windows"), "getMakeNsisPath", async () => ({ path: "compiler-test-double" }));
    const spawnCompiler = t.mock.method(nsisRequire("builder-util"), "spawnAndWriteWithOutput",
      async (path, args, script, { cwd, env }) => {
        assert.equal(path, "compiler-test-double");
        const defines = Object.fromEntries(args.filter(arg => arg.startsWith("-D")).map(arg => arg.slice(2).split(/=(.*)/su, 2)));
        const machine = defines.APP_64 ? "x64" : "arm64";
        const command = script.match(/^!system 'node (.*)' = 0$/mu)?.[1];
        assert.ok(command);
        const nodeArgs = [...command.matchAll(/"([^"]+)"/gu)].map(([, value]) =>
          value.replace(/\$\{(\w+)\}/gu, (_, name) => ({ ...defines, AVE_GIT_ARCH_MACHINE: machine })[name]));
        nodeArgs[0] = resolve(nodeArgs[0].replaceAll("\\", "/"));
        const child = spawnSync(process.execPath, nodeArgs, { cwd, env, encoding: "utf8" });
        assert.equal(child.status, 0, child.stderr);
        return { stdout: "", stderr: "" };
      });
    const project = fileURLToPath(new URL("../../", import.meta.url));
    const script = readFileSync(join(project, "build", "installer.nsh"), "utf8");
    assert.ok(script.indexOf("!system 'node") < script.indexOf("!ifndef BUILD_UNINSTALLER"),
      "the helper set check runs in the uninstaller pass too");
    const compileWith = (extra) => NsisTarget.prototype.executeMakensis.call(
      { options: {}, packager: { config: {}, debugLogger: { isEnabled: false } } },
      { PROJECT_DIR: project, BUILD_RESOURCES_DIR: resources, APP_64: join(resources, "payload.7z"), ...extra },
      { OutFile: `"${join(resources, "stub.exe")}"` }, script, { skipSizeVerification: true },
    );
    const compile = async () => {
      await compileWith({ BUILD_UNINSTALLER: null });
      await compileWith({});
    };

    await compile();
    assert.equal(spawnCompiler.mock.callCount(), 2);
    bind("arm64");
    await assert.rejects(compile, /invocation is invalid/u);
    bind("x64");
    const armImage = Buffer.from(image);
    armImage.writeUInt16LE(0xaa64, 68);
    writeFileSync(exe, armImage);
    await assert.rejects(compile, /x64 PE32/u);
    writeFileSync(exe, image);
    writeFileSync(pin, "0".repeat(64));
    await assert.rejects(compile, /pin mismatch/u);
  });
});
