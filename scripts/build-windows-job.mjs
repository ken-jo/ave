import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  WINDOWS_JOB_TARGETS, windowsJobCrateFiles, windowsJobPath, windowsJobReceipt, windowsJobReceiptPath, windowsJobSourceDigest,
} from "./lib/windows-job-build.mjs";
import {
  assertWindowsPathKindInputDigests, assertWindowsPathKindLinkInputs, windowsPathKindCompiler, windowsPathKindSystemEnvironment,
} from "./lib/windows-path-kind-build.mjs";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const FIXTURES = {
  failure: "ave-job-failure", queryFailure: "ave-job-query-failure", policyReader: "ave-job-policy-reader-test",
  tokenCapabilities: "ave-job-token-capabilities-fixture",
};

function assertNoCargoConfig(directory) {
  for (let parent = directory; ; parent = dirname(parent)) {
    for (const name of ["config", "config.toml"]) {
      if (lstatSync(join(parent, ".cargo", name), { throwIfNoEntry: false })) {
        throw new Error("Unexpected Cargo config above the Windows job launcher build directory");
      }
    }
    if (dirname(parent) === parent) return;
  }
}

function writeAtomicOutputs(outputs) {
  const staged = outputs.map(([file, bytes]) => ({ file, bytes, temp: `${file}.${process.pid}.tmp` }));
  try {
    for (const { temp, bytes } of staged) writeFileSync(temp, bytes, { flag: "wx" });
    for (const { temp, file } of staged) renameSync(temp, file);
  } finally {
    for (const { temp } of staged) rmSync(temp, { force: true });
  }
}

const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");

/**
 * Builds `ave-job.exe` and the requested fixtures with the pinned offline Rust toolchain and returns their digests.
 * Without `outDir` the outputs and receipt replace the checkout copies; with it only the launcher and receipt go there.
 */
export function buildWindowsJob({
  root = ROOT, arch = process.arch, outDir, fixtures = false,
  failureFixture = fixtures, queryFailureFixture = fixtures, policyReaderFixture = fixtures,
  tokenCapabilitiesFixture = fixtures,
} = {}) {
  if (process.platform !== "win32") throw new Error("The Windows job launcher requires a Windows build");
  const wanted = {
    failure: failureFixture, queryFailure: queryFailureFixture, policyReader: policyReaderFixture,
    tokenCapabilities: tokenCapabilitiesFixture,
  };
  if (outDir && Object.values(wanted).some(Boolean)) throw new Error("Windows job launcher fixtures are published only to the checkout");
  // rust-lld treats each '%' in its output path as a temp-name placeholder.
  const staging = realpathSync(tmpdir());
  if (staging.includes("%")) throw new Error(`Rust/rust-lld cannot stage under a TEMP path containing '%': ${staging}`);
  const identity = windowsPathKindCompiler(root, arch);
  const source = windowsJobSourceDigest(root);
  const buildDir = mkdtempSync(join(staging, "ave-job-cargo-"));
  const targetDir = join(buildDir, "target");
  const cargoHome = join(buildDir, "cargo-home");
  const output = name => join(targetDir, identity.target, identity.profile, `${name}.exe`);
  try {
    mkdirSync(cargoHome);
    // Cargo runs rustc in the crate directory. Stage only the declared sources there.
    for (const file of windowsJobCrateFiles(root)) {
      const destination = join(buildDir, file);
      mkdirSync(dirname(destination), { recursive: true });
      copyFileSync(join(root, file), destination);
    }
    if (windowsJobSourceDigest(root, buildDir) !== source) throw new Error("Windows job launcher sources changed during staging");
    const env = {
      ...windowsPathKindSystemEnvironment(identity.inputs.systemRoot),
      TEMP: buildDir,
      TMP: buildDir,
      TMPDIR: buildDir,
      CARGO_HOME: cargoHome,
      RUSTC: identity.rustc,
      RUSTUP_AUTO_INSTALL: "0",
      CARGO_ENCODED_RUSTFLAGS: identity.rustflags.join("\x1f"),
    };
    const profile = Object.entries(identity.profileSettings).flatMap(([key, value]) =>
      ["--config", `profile.${identity.profile}.${key}=${JSON.stringify(value)}`]);
    const cargo = (name) => {
      const { feature } = WINDOWS_JOB_TARGETS[name];
      // An absolute manifest selects the crate without making its directory the config search root.
      assertNoCargoConfig(buildDir);
      const result = spawnSync(identity.cargo, [
        "build", "-v", "--color", "never", "--locked", "--offline",
        "--release", ...profile, "--target", identity.target, "--target-dir", targetDir,
        "--manifest-path", join(buildDir, "native/windows-job/Cargo.toml"), "--bin", name,
        ...(feature ? ["--features", feature] : []),
      ], { cwd: buildDir, env, encoding: "utf8", shell: false, windowsHide: true });
      if (result.stderr) process.stderr.write(result.stderr);
      if (result.error) throw result.error;
      if (result.status !== 0) throw new Error(`Windows job launcher Cargo build failed (exit ${result.status})`);
      const commands = result.stderr.split(/\r?\n/u).filter(line => /^\s*Running\b/u.test(line));
      const match = /^\s*Running `(.+)`$/u.exec(commands[0] ?? "");
      if (commands.length !== 1 || !match) throw new Error("Expected one Windows job launcher compiler invocation");
      assertWindowsPathKindLinkInputs(result.stdout, identity, buildDir,
        join(targetDir, identity.target, identity.profile, "deps", `${name.replaceAll("-", "_")}.exe`));
      return { invocation: match[1], bytes: readFileSync(output(name)) };
    };
    const built = {};
    for (const [key, name] of Object.entries(FIXTURES)) if (wanted[key]) built[name] = cargo(name);
    const launcher = cargo("ave-job");
    const receipt = windowsJobReceipt(root, arch, { identity, targetDir, invocation: launcher.invocation }, launcher.bytes, built);
    if (receipt.sourceSha256 !== source || windowsJobSourceDigest(root) !== source) {
      throw new Error("Windows job launcher sources changed during build");
    }
    assertWindowsPathKindInputDigests(identity.inputs);
    const receiptText = `${JSON.stringify(receipt)}\n`;
    const evidence = { sha256: receipt.sha256, sourceSha256: receipt.sourceSha256, receiptSha256: sha256(receiptText) };
    if (outDir) {
      const exe = join(outDir, "ave-job.exe");
      writeFileSync(exe, launcher.bytes, { flag: "wx" });
      writeFileSync(`${exe}.build.json`, receiptText, { flag: "wx" });
      return { ...evidence, launcher: exe };
    }
    const exe = join(root, windowsJobPath(arch));
    mkdirSync(dirname(exe), { recursive: true });
    const outputs = [[exe, launcher.bytes], [join(root, windowsJobReceiptPath(arch)), receiptText]];
    for (const [name, { bytes }] of Object.entries(built)) outputs.push([join(root, windowsJobPath(arch, name)), bytes]);
    writeAtomicOutputs(outputs);
    return { ...evidence, launcher: exe };
  } finally {
    rmSync(buildDir, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({
    options: {
      arch: { type: "string" },
      fixtures: { type: "boolean" },
      "failure-fixture": { type: "boolean" },
      "query-failure-fixture": { type: "boolean" },
      "policy-reader-fixture": { type: "boolean" },
      "token-capabilities-fixture": { type: "boolean" },
      "out-dir": { type: "string" },
    },
  });
  const fixtures = values.fixtures ?? false;
  const { sha256, receiptSha256 } = buildWindowsJob({
    arch: values.arch,
    outDir: values["out-dir"],
    failureFixture: values["failure-fixture"] ?? fixtures,
    queryFailureFixture: values["query-failure-fixture"] ?? fixtures,
    policyReaderFixture: values["policy-reader-fixture"] ?? fixtures,
    tokenCapabilitiesFixture: values["token-capabilities-fixture"] ?? fixtures,
  });
  console.log(`[windows-job] built ave-job.exe ${sha256} (receipt ${receiptSha256})`);
}
