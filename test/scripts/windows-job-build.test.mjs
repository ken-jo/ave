import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import {
  WINDOWS_JOB_ALLOWED_DLLS, WINDOWS_JOB_TARGETS, assertWindowsJobArtifactDigests, assertWindowsJobInvocation,
  verifyWindowsJobReceipt, windowsJobCompilerCommand, windowsJobCrateFiles, windowsJobPath, windowsJobReceipt,
  windowsJobReceiptPath, windowsJobSourceDigest, windowsJobSourceEntries, windowsJobSourceFiles,
} from "../../scripts/lib/windows-job-build.mjs";
import {
  WINDOWS_PATH_KIND_PROFILE_SETTINGS, assertWindowsPeSystemImports, windowsPathKindCompiler,
} from "../../scripts/lib/windows-path-kind-build.mjs";
import { pathKindPe } from "../../src/__tests__/support/windows-path-kind-pe.mts";
import { buildWindowsJob } from "../../scripts/build-windows-job.mjs";

const identity = {
  target: "x86_64-pc-windows-msvc", profile: "release", rustc: "C:\\rust\\bin\\rustc.exe",
  profileSettings: WINDOWS_PATH_KIND_PROFILE_SETTINGS, rustflags: ["-C", "target-feature=+crt-static"],
};
const targetDir = "C:\\build dir\\target";
const metadata = "0123456789abcdef";
const FEATURE = /--cfg "feature=\\"([a-z-]+)\\""/gu;

function sourceCheckout(t) {
  const root = mkdtempSync(join(tmpdir(), "ave-windows-job-build-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const file of windowsJobSourceFiles(process.cwd())) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    cpSync(resolve(file), join(root, file));
  }
  return root;
}

describe("Windows job launcher build audit", () => {
  it("compiles the product launcher without features and each fixture with only its own", () => {
    const features = name => [...windowsJobCompilerCommand(identity, targetDir, metadata, name).matchAll(FEATURE)].map(match => match[1]);
    assert.deepEqual(features("ave-job"), []);
    assert.deepEqual(features("ave-job-failure"), ["fixture-invalid-job"]);
    assert.deepEqual(features("ave-job-query-failure"), ["fixture-unqueryable-job"]);
    assert.deepEqual(features("ave-job-policy-reader-test"), ["fixture-policy-reader"]);
    assert.deepEqual(features("ave-job-token-capabilities-fixture"), ["fixture-token-capabilities"]);
    const product = windowsJobCompilerCommand(identity, targetDir, metadata);
    assert.ok(product.includes(" src\\main.rs "));
    assert.ok(product.includes(' --out-dir "C:\\build dir\\target\\x86_64-pc-windows-msvc\\release\\deps" '));
    assert.throws(() => windowsJobCompilerCommand(identity, targetDir, metadata, "ave-path-kind"), /Unexpected Windows job launcher target/u);
  });

  it("refuses a recorded command with a fixture feature, a foreign feature or a relative target", () => {
    const product = windowsJobCompilerCommand(identity, targetDir, metadata);
    assertWindowsJobInvocation({ identity, invocation: product, targetDir });
    const withFeature = windowsJobCompilerCommand(identity, targetDir, metadata, "ave-job-policy-reader-test")
      .replace("--crate-name ave_job_policy_reader_test", "--crate-name ave_job").replace("policy-reader-fixture.rs", "main.rs");
    assert.throws(() => assertWindowsJobInvocation({ identity, invocation: withFeature, targetDir }), /compiler invocation/u);
    const foreign = windowsJobCompilerCommand(identity, targetDir, metadata, "ave-job-failure")
      .replace("feature=\\\"fixture-invalid-job\\\"", "feature=\\\"fixture-policy-reader\\\"");
    assert.throws(() => assertWindowsJobInvocation({ identity, invocation: foreign, targetDir }, "ave-job-failure"), /compiler invocation/u);
    assert.throws(() => assertWindowsJobInvocation({ identity, invocation: `${product} -C link-arg=/unexpected`, targetDir }), /compiler invocation/u);
    assert.throws(() => assertWindowsJobInvocation({ identity, invocation: product, targetDir: "target" }), /compiler invocation/u);
    assert.throws(() => assertWindowsJobInvocation({ identity, invocation: product.replace(metadata, "x"), targetDir }), /compiler invocation/u);
  });

  it("admits only the measured system DLLs through either import table", () => {
    for (const dll of WINDOWS_JOB_ALLOWED_DLLS) {
      assertWindowsPeSystemImports(pathKindPe(dll.toUpperCase()), WINDOWS_JOB_ALLOWED_DLLS);
      assertWindowsPeSystemImports(pathKindPe(dll, true), WINDOWS_JOB_ALLOWED_DLLS);
    }
    for (const dll of [
      "ucrtbase.dll", "vcruntime140.dll", "api-ms-win-crt-runtime-l1-1-0.dll", "user32.dll", "shell32.dll",
      "ws2_32.dll", "ole32.dll", "oleaut32.dll", "crypt32.dll",
    ]) {
      for (const delayed of [false, true]) {
        assert.throws(() => assertWindowsPeSystemImports(pathKindPe(dll, delayed), WINDOWS_JOB_ALLOWED_DLLS),
          new RegExp(`unapproved DLL: ${dll.replaceAll(".", "\\.")}`, "u"));
      }
    }
  });

  it("fingerprints the build recipe and crate sources but not prose", (t) => {
    const root = sourceCheckout(t);
    const files = windowsJobSourceEntries(root).map(([file]) => file);
    assert.deepEqual(files, [...files].sort());
    for (const file of [
      "rust-toolchain.toml", "scripts/build-windows-job.mjs", "scripts/lib/windows-job-build.mjs",
      "scripts/lib/windows-path-kind-build.mjs", "native/windows-job/Cargo.toml", "native/windows-job/Cargo.lock",
      "native/windows-job/src/main.rs", "native/windows-job/src/launcher.rs",
    ]) assert.ok(files.includes(file), file);
    const before = windowsJobSourceDigest(root);
    writeFileSync(join(root, "native/windows-job/README.md"), "prose");
    assert.equal(windowsJobSourceDigest(root), before);
    writeFileSync(join(root, "native/windows-job/src/extra.rs"), "");
    assert.notEqual(windowsJobSourceDigest(root), before);
    assert.ok(windowsJobSourceEntries(root).some(([file]) => file === "native/windows-job/src/extra.rs"));
  });

  it("resolves only the launcher and its fixtures", () => {
    assert.equal(windowsJobPath("arm64"), join("resources", "windows-job", "arm64", "ave-job.exe"));
    assert.equal(windowsJobPath("x64", "ave-job-query-failure"), join("resources", "windows-job", "x64", "ave-job-query-failure.exe"));
    assert.throws(() => windowsJobPath("x64", "ave-path-kind"), /Unexpected Windows job launcher target/u);
  });
});

describe("Windows job launcher build staging", { skip: process.platform !== "win32" }, () => {
  it("refuses a staging TEMP path the linker would rewrite, before probing the toolchain", (t) => {
    const staging = mkdtempSync(join(tmpdir(), "ave job %TEST% staging "));
    const saved = { TEMP: process.env.TEMP, TMP: process.env.TMP };
    t.after(() => {
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name]; else process.env[name] = value;
      }
      rmSync(staging, { recursive: true, force: true });
    });
    process.env.TEMP = staging;
    process.env.TMP = staging;
    assert.throws(() => buildWindowsJob({ root: join(staging, "missing checkout") }),
      { message: `Rust/rust-lld cannot stage under a TEMP path containing '%': ${staging}` });
  });
});

describe("Windows job launcher receipt", { skip: process.platform !== "win32" }, () => {
  // A synthetic PE stands in for the build output; verification itself never runs or reads the toolchain.
  function sealedCheckout(t) {
    const root = sourceCheckout(t);
    const arch = process.arch;
    const machine = arch === "arm64" ? 0xaa64 : 0x8664;
    const pe = (dll) => {
      const bytes = pathKindPe(dll);
      bytes.writeUInt16LE(machine, 68);
      return bytes;
    };
    const build = { identity: windowsPathKindCompiler(root, arch), targetDir: "C:\\ave-job-cargo\\target" };
    const invocation = name => windowsJobCompilerCommand(build.identity, build.targetDir, metadata, name);
    const fixtures = Object.fromEntries(Object.keys(WINDOWS_JOB_TARGETS).slice(1).map((name, index) =>
      [name, { invocation: invocation(name), bytes: Buffer.concat([pe("ntdll.dll"), Buffer.from([index])]) }]));
    const launcher = pe("KERNEL32.dll");
    const receipt = windowsJobReceipt(root, arch, { ...build, invocation: invocation("ave-job") }, launcher, fixtures);
    mkdirSync(dirname(join(root, windowsJobPath(arch))), { recursive: true });
    writeFileSync(join(root, windowsJobPath(arch)), launcher);
    for (const [name, { bytes }] of Object.entries(fixtures)) writeFileSync(join(root, windowsJobPath(arch, name)), bytes);
    const receiptText = `${JSON.stringify(receipt)}\n`;
    writeFileSync(join(root, windowsJobReceiptPath(arch)), receiptText);
    const digest = bytes => createHash("sha256").update(bytes).digest("hex");
    return { root, arch, receipt, pe, digests: { jobSha256: digest(launcher), receiptSha256: digest(receiptText) } };
  }

  it("verifies sources, invocation, machine, imports and every fixture without the toolchain", (t) => {
    const { root, arch, receipt, digests } = sealedCheckout(t);
    assert.deepEqual(Object.keys(receipt.sources), windowsJobSourceFiles(root));
    assert.ok(windowsJobCrateFiles(root).every(file => Object.hasOwn(receipt.sources, file)));
    const verified = verifyWindowsJobReceipt(root, arch, { fixtures: true, expectedReceiptSha256: digests.receiptSha256 });
    assert.equal(verified.sha256, digests.jobSha256);
    assert.equal(verified.sourceSha256, windowsJobSourceDigest(root));
    assert.deepEqual(Object.keys(verified).sort(), ["failure", "policyReader", "queryFailure", "sha256", "sourceSha256", "tokenCapabilities"]);
    assert.deepEqual(Object.keys(verifyWindowsJobReceipt(root, arch, { uploadedFixtures: true })).sort(),
      ["policyReader", "queryFailure", "sha256", "sourceSha256"]);
    assertWindowsJobArtifactDigests(root, arch, digests);
    assert.throws(() => verifyWindowsJobReceipt(root, arch, { expectedReceiptSha256: "0".repeat(64) }), /changed after build/u);
  });

  it("refuses a changed source, binary, fixture, architecture or recorded command", (t) => {
    const { root, arch, receipt, pe, digests } = sealedCheckout(t);
    const receiptFile = join(root, windowsJobReceiptPath(arch));
    const original = readFileSync(receiptFile);
    const rewrite = (change) => writeFileSync(receiptFile, JSON.stringify({ ...receipt, ...change }));

    rewrite({ invocation: windowsJobCompilerCommand(receipt.identity, receipt.targetDir, metadata, "ave-job-policy-reader-test") });
    assert.throws(() => verifyWindowsJobReceipt(root, arch), /compiler invocation/u);
    rewrite({ arch: arch === "x64" ? "arm64" : "x64" });
    assert.throws(() => verifyWindowsJobReceipt(root, arch), /another architecture/u);
    rewrite({ identity: { ...receipt.identity, toolchain: "1.0.0" } });
    assert.throws(() => verifyWindowsJobReceipt(root, arch), /toolchain identity changed/u);
    writeFileSync(receiptFile, original);

    const source = join(root, "native/windows-job/src/main.rs");
    const text = readFileSync(source);
    writeFileSync(source, `${text}\n`);
    assert.throws(() => verifyWindowsJobReceipt(root, arch), /native-source fingerprint/u);
    writeFileSync(source, text);

    const launcher = join(root, windowsJobPath(arch));
    const bytes = readFileSync(launcher);
    writeFileSync(launcher, Buffer.concat([bytes, Buffer.from([1])]));
    assert.throws(() => verifyWindowsJobReceipt(root, arch), /does not match its build receipt/u);
    assert.throws(() => assertWindowsJobArtifactDigests(root, arch, digests), /not the output of the producing build/u);
    writeFileSync(launcher, pe("ucrtbase.dll"));
    assert.throws(() => verifyWindowsJobReceipt(root, arch), /unapproved DLL: ucrtbase\.dll/u);
    writeFileSync(launcher, bytes);

    const fixture = join(root, windowsJobPath(arch, "ave-job-query-failure"));
    writeFileSync(fixture, pe("ntdll.dll"));
    verifyWindowsJobReceipt(root, arch);
    assert.throws(() => verifyWindowsJobReceipt(root, arch, { uploadedFixtures: true }), /ave-job-query-failure build inputs or binary changed/u);
    assert.throws(() => assertWindowsJobArtifactDigests(root, arch, digests), /ave-job-query-failure\.exe is not the output/u);
    assert.throws(() => assertWindowsJobArtifactDigests(root, arch, { ...digests, jobSha256: undefined }), /Missing the producing build's digest/u);
  });
});
