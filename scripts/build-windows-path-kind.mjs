import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, copyFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  assertWindowsPathKindInputDigests, assertWindowsPathKindInvocation, assertWindowsPathKindLinkInputs,
  assertWindowsPathKindMachine, windowsArgvEchoFixturePath, windowsPathKindCompiler,
  windowsGitArchPath, windowsJobRootProbeDir, windowsJobRootProbeFixturePath, windowsJobRootProbePath,
  windowsJobRootProbeReceiptPath, windowsMxcKernelObjectsProbePath, windowsNativeTestFixturePath,
  windowsNotificationCleanupFixturePath, windowsNotificationCleanupPath, windowsOwnerClaimFixturePath, windowsOwnerClaimPath,
  windowsOwnerFlowProbeFixturePath, windowsPathKindCrateFiles, windowsPathFactsPath, windowsPathKindHoldFixturePath, windowsPathKindPath,
  windowsPathKindReceipt, windowsPathKindReceiptPath, windowsPathKindSourceDigest, windowsPathKindSystemEnvironment,
  windowsUninstallDialogObserverFixturePath, windowsUninstallDialogProbeFixturePath,
  windowsUninstallDialogToolsDir, windowsUninstallDialogToolsReceiptPath,
} from "./lib/windows-path-kind-build.mjs";
import { windowsPeImageDigest } from "./lib/windows-path-kind-image-digest.mjs";

const ROOT = fileURLToPath(new URL("../", import.meta.url));

function assertNoCargoConfig(directory) {
  for (let parent = directory; ; parent = dirname(parent)) {
    for (const name of ["config", "config.toml"]) {
      if (lstatSync(join(parent, ".cargo", name), { throwIfNoEntry: false })) {
        throw new Error("Unexpected Cargo config above the Windows path helper build directory");
      }
    }
    if (dirname(parent) === parent) return;
  }
}

const UNINSTALL_DIALOG_TOOLS = [
  { key: "uninstallDialogObserver", name: "ave-uninstall-dialog-observer-fixture", file: "ave-uninstall-dialog-observer-fixture.exe", resourcePath: windowsUninstallDialogObserverFixturePath },
  { key: "ownerFlowProbe", name: "ave-owner-flow-probe-fixture", file: "ave-owner-flow-probe-fixture.exe", resourcePath: windowsOwnerFlowProbeFixturePath },
  { key: "uninstallDialogProbe", name: "ave-uninstall-dialog-probe-fixture", file: "ave-uninstall-dialog-probe-fixture.exe", resourcePath: windowsUninstallDialogProbeFixturePath },
];

const TEST_FIXTURE_BINS = [
  {
    key: "nativeTestFixture",
    evidencePathKey: "nativeTestFixture",
    evidenceDigestKey: "nativeTestFixtureSha256",
    name: "ave-native-test-fixture",
    file: "ave-native-test-fixture.exe",
    resourcePath: windowsNativeTestFixturePath,
  },
  {
    key: "argvEchoFixture",
    evidencePathKey: "argvEchoFixture",
    evidenceDigestKey: "argvEchoFixtureSha256",
    name: "ave-argv-echo-fixture",
    file: "ave-argv-echo-fixture.exe",
    resourcePath: windowsArgvEchoFixturePath,
  },
  {
    key: "mxcKernelObjectsProbe",
    evidencePathKey: "mxcKernelObjectsProbe",
    evidenceDigestKey: "mxcKernelObjectsProbeSha256",
    name: "ave-mxc-kernel-objects-probe",
    file: "ave-mxc-kernel-objects-probe.exe",
    resourcePath: windowsMxcKernelObjectsProbePath,
  },
  {
    key: "jobRootProbe",
    evidencePathKey: "jobRootProbe",
    evidenceDigestKey: "jobRootProbeSha256",
    name: "ave-job-root-probe",
    file: "ave-job-root-probe.exe",
    resourcePath: windowsJobRootProbePath,
  },
  {
    key: "jobRootProbeFixture",
    evidencePathKey: "jobRootProbeFixture",
    evidenceDigestKey: "jobRootProbeFixtureSha256",
    name: "ave-job-root-probe-fixture",
    file: "ave-job-root-probe-fixture.exe",
    resourcePath: windowsJobRootProbeFixturePath,
  },
];

function writeAtomicOutputs(outputs) {
  const staged = outputs.map(([file, bytes]) => ({ file, bytes, temp: `${file}.${process.pid}.tmp` }));
  try {
    for (const { temp, bytes } of staged) writeFileSync(temp, bytes, { flag: "wx" });
    for (const { temp, file } of staged) renameSync(temp, file);
  } finally {
    for (const { temp } of staged) rmSync(temp, { force: true });
  }
}

/**
 * Builds the helper and returns its digests. With `outDir` the helper and pin fixture go to that private directory.
 * Otherwise the helper and receipt replace the checkout copies. Fixture builds also publish the hold fixture there.
 * `gitArch` builds the installer helpers: the Git architecture query and the notification cleanup helper.
 * `uninstallDialogTools` builds only the three disposable uninstall-dialog test tools and standalone receipt
 * under `build-evidence/uninstall-dialog-tools/<arch>/`.
 * `jobRootProbe` builds only the CI job-root probe and its standalone receipt under `build-evidence/job-root-probe/<arch>/`,
 * before the job is isolated.
 */
export function buildWindowsPathKind({
  root = ROOT, arch = process.arch, fixture = false, outDir, gitArch = fixture && !outDir, uninstallDialogTools = false,
  jobRootProbe = false,
} = {}) {
  if (process.platform !== "win32") throw new Error("The Windows path helper requires a Windows build");
  const identity = windowsPathKindCompiler(root, arch);
  const source = windowsPathKindSourceDigest(root);
  const buildDir = mkdtempSync(join(realpathSync(tmpdir()), "ave-path-kind-cargo-"));
  const targetDir = join(buildDir, "target");
  const cargoHome = join(buildDir, "cargo-home");
  const filename = name => name === "ave_path_facts" ? "ave_path_facts.dll" : `${name}.exe`;
  const output = (name) => join(targetDir, identity.target, identity.profile, filename(name));
  try {
    mkdirSync(cargoHome);
    // Cargo runs rustc in the crate directory. Stage only the declared sources there.
    for (const file of windowsPathKindCrateFiles(root)) {
      const destination = join(buildDir, file);
      mkdirSync(dirname(destination), { recursive: true });
      copyFileSync(join(root, file), destination);
    }
    if (windowsPathKindSourceDigest(root, buildDir) !== source) throw new Error("Windows path helper sources changed during staging");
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
    const cargo = (name, features = []) => {
      // An absolute manifest selects the crate without making its directory the config search root.
      assertNoCargoConfig(buildDir);
      const result = spawnSync(identity.cargo, [
        "build", "-v", "--color", "never", "--locked", "--offline",
        "--release", ...profile, "--target", identity.target, "--target-dir", targetDir,
        "--manifest-path", join(buildDir, "native/windows-path-kind/Cargo.toml"), ...(name === "ave_path_facts" ? ["--lib"] : ["--bin", name]), ...features,
      ], { cwd: buildDir, env, encoding: "utf8", windowsHide: true });
      if (result.stderr) process.stderr.write(result.stderr);
      if (result.error) throw result.error;
      if (result.status !== 0) throw new Error(`Windows path helper Cargo build failed (exit ${result.status})`);
      const commands = result.stderr.split(/\r?\n/u).filter(line => /^\s*Running\b/u.test(line));
      const match = /^\s*Running `(.+)`$/u.exec(commands[0] ?? "");
      if (commands.length !== 1 || !match) throw new Error("Expected one Windows path helper compiler invocation");
      const build = { identity, targetDir, invocation: match[1] };
      assertWindowsPathKindInvocation(build, name);
      assertWindowsPathKindLinkInputs(result.stdout, identity, buildDir,
        join(targetDir, identity.target, identity.profile, "deps", filename(name.replaceAll("-", "_"))));
      return build;
    };
    if (jobRootProbe) {
      if (outDir || uninstallDialogTools) throw new Error("jobRootProbe cannot be combined with outDir or uninstallDialogTools");
      const name = "ave-job-root-probe";
      const probeBuild = cargo(name, ["--features", "fixture"]);
      const probeBinary = readFileSync(output(name));
      const audited = windowsPathKindReceipt(root, arch, probeBuild, probeBinary, name);
      if (audited.sourceSha256 !== source) throw new Error("Windows path helper sources changed during build");
      assertWindowsPathKindInputDigests(identity.inputs);
      const probeReceipt = {
        identity,
        targetDir,
        jobRootProbe: { invocation: audited.invocation, sourceSha256: audited.sourceSha256, binarySha256: audited.binarySha256 },
      };
      const receiptText = `${JSON.stringify(probeReceipt)}\n`;
      const probeDir = join(root, windowsJobRootProbeDir(arch));
      const receiptPath = join(root, windowsJobRootProbeReceiptPath(arch));
      const probe = join(probeDir, "ave-job-root-probe.exe");
      mkdirSync(probeDir, { recursive: true });
      writeAtomicOutputs([[probe, probeBinary], [receiptPath, receiptText]]);
      return {
        probe,
        receiptPath,
        receiptSha256: createHash("sha256").update(receiptText).digest("hex"),
        binarySha256: audited.binarySha256,
      };
    }
    if (uninstallDialogTools) {
      if (outDir) throw new Error("uninstallDialogTools cannot be combined with outDir");
      const toolsDir = join(root, windowsUninstallDialogToolsDir(arch));
      const receiptPath = join(root, windowsUninstallDialogToolsReceiptPath(arch));
      const toolsReceipt = { identity, targetDir };
      const outputs = [];
      for (const { key, name, file } of UNINSTALL_DIALOG_TOOLS) {
        const toolBuild = cargo(name, ["--features", "fixture"]);
        const toolBinary = readFileSync(output(name));
        const audited = windowsPathKindReceipt(root, arch, toolBuild, toolBinary, name);
        if (audited.sourceSha256 !== source) throw new Error("Windows path helper sources changed during build");
        toolsReceipt[key] = {
          invocation: audited.invocation,
          sourceSha256: audited.sourceSha256,
          binarySha256: audited.binarySha256,
        };
        outputs.push([join(toolsDir, file), toolBinary]);
      }
      assertWindowsPathKindInputDigests(identity.inputs);
      const receiptText = `${JSON.stringify(toolsReceipt)}\n`;
      const receiptSha256 = createHash("sha256").update(receiptText).digest("hex");
      mkdirSync(toolsDir, { recursive: true });
      outputs.push([receiptPath, receiptText]);
      writeAtomicOutputs(outputs);
      return {
        directory: toolsDir,
        receiptPath,
        receiptSha256,
        uninstallDialogObserverSha256: toolsReceipt.uninstallDialogObserver.binarySha256,
        ownerFlowProbeSha256: toolsReceipt.ownerFlowProbe.binarySha256,
        uninstallDialogProbeSha256: toolsReceipt.uninstallDialogProbe.binarySha256,
      };
    }
    const build = cargo("ave-path-kind");
    const binary = readFileSync(output("ave-path-kind"));
    const receipt = windowsPathKindReceipt(root, arch, build, binary);
    const factsBuild = cargo("ave_path_facts");
    const factsBinary = readFileSync(output("ave_path_facts"));
    const facts = windowsPathKindReceipt(root, arch, factsBuild, factsBinary, "ave_path_facts");
    receipt.pathFacts = {
      invocation: facts.invocation, sourceSha256: facts.sourceSha256, binarySha256: facts.binarySha256,
    };
    const claimBuild = cargo("ave-owner-claim");
    const claimBinary = readFileSync(output("ave-owner-claim"));
    const claimReceipt = windowsPathKindReceipt(root, arch, claimBuild, claimBinary, "ave-owner-claim");
    receipt.ownerClaim = {
      invocation: claimReceipt.invocation, sourceSha256: claimReceipt.sourceSha256, binarySha256: claimReceipt.binarySha256,
    };
    let gitArchBinary;
    let notificationCleanupBinary;
    if (gitArch) {
      const queryBuild = cargo("ave-git-arch");
      gitArchBinary = readFileSync(output("ave-git-arch"));
      const { invocation, sourceSha256, binarySha256 } = windowsPathKindReceipt(root, arch, queryBuild, gitArchBinary, "ave-git-arch");
      receipt.gitArch = { invocation, sourceSha256, binarySha256 };
      const cleanupBuild = cargo("ave-notification-cleanup");
      notificationCleanupBinary = readFileSync(output("ave-notification-cleanup"));
      const cleanup = windowsPathKindReceipt(root, arch, cleanupBuild, notificationCleanupBinary, "ave-notification-cleanup");
      receipt.notificationCleanup = {
        invocation: cleanup.invocation, sourceSha256: cleanup.sourceSha256, binarySha256: cleanup.binarySha256,
      };
    }
    let fixtureBytes;
    let holdFixtureBytes;
    let claimFixtureBytes;
    let cleanupFixtureBytes;
    const dialogToolOutputs = [];
    const testFixtureOutputs = [];
    if (fixture) {
      cargo("ave-path-pin-test", ["--features", "fixture"]);
      fixtureBytes = readFileSync(output("ave-path-pin-test"));
      assertWindowsPathKindMachine(fixtureBytes, arch);
      for (const spec of TEST_FIXTURE_BINS) {
        const fixtureBuild = cargo(spec.name, ["--features", "fixture"]);
        const fixtureBinary = readFileSync(output(spec.name));
        const audited = windowsPathKindReceipt(root, arch, fixtureBuild, fixtureBinary, spec.name);
        if (audited.sourceSha256 !== source) throw new Error("Windows path helper sources changed during build");
        receipt[spec.key] = {
          invocation: audited.invocation,
          sourceSha256: audited.sourceSha256,
          binarySha256: audited.binarySha256,
        };
        testFixtureOutputs.push({ ...spec, bytes: fixtureBinary, binarySha256: audited.binarySha256 });
      }
      if (!outDir) {
        cargo("ave-path-kind-hold-fixture", ["--features", "fixture"]);
        holdFixtureBytes = readFileSync(output("ave-path-kind-hold-fixture"));
        assertWindowsPathKindMachine(holdFixtureBytes, arch);
        cargo("ave-owner-claim-fixture", ["--features", "fixture"]);
        claimFixtureBytes = readFileSync(output("ave-owner-claim-fixture"));
        assertWindowsPathKindMachine(claimFixtureBytes, arch);
        receipt.ownerClaimFixtureSha256 = createHash("sha256").update(claimFixtureBytes).digest("hex");
        for (const { key, name, resourcePath } of UNINSTALL_DIALOG_TOOLS) {
          const toolBuild = cargo(name, ["--features", "fixture"]);
          const toolBinary = readFileSync(output(name));
          const audited = windowsPathKindReceipt(root, arch, toolBuild, toolBinary, name);
          if (audited.sourceSha256 !== source) throw new Error("Windows path helper sources changed during build");
          receipt[key] = {
            invocation: audited.invocation,
            sourceSha256: audited.sourceSha256,
            binarySha256: audited.binarySha256,
          };
          dialogToolOutputs.push([join(root, resourcePath(arch)), toolBinary]);
        }
      }
      if (gitArch) {
        cargo("ave-notification-cleanup-fixture", ["--features", "fixture"]);
        cleanupFixtureBytes = readFileSync(output("ave-notification-cleanup-fixture"));
        assertWindowsPathKindMachine(cleanupFixtureBytes, arch);
        receipt.notificationCleanupFixtureSha256 = createHash("sha256").update(cleanupFixtureBytes).digest("hex");
      }
    }
    if (receipt.sourceSha256 !== source) throw new Error("Windows path helper sources changed during build");
    assertWindowsPathKindInputDigests(identity.inputs);
    receipt.imageSha256 = windowsPeImageDigest(binary);
    const receiptText = `${JSON.stringify(receipt)}\n`;
    const evidence = {
      binarySha256: receipt.binarySha256,
      imageSha256: receipt.imageSha256,
      pathFactsImageSha256: windowsPeImageDigest(factsBinary),
      pathFactsBinarySha256: facts.binarySha256,
      ownerClaimImageSha256: windowsPeImageDigest(claimBinary),
      ownerClaimBinarySha256: claimReceipt.binarySha256,
      receiptSha256: createHash("sha256").update(receiptText).digest("hex"),
    };
    if (outDir) {
      const helper = join(outDir, "ave-path-kind.exe");
      writeFileSync(helper, binary, { flag: "wx" });
      writeFileSync(join(outDir, "ave_path_facts.dll"), factsBinary, { flag: "wx" });
      writeFileSync(join(outDir, "ave-owner-claim.exe"), claimBinary, { flag: "wx" });
      if (gitArchBinary) {
        writeFileSync(join(outDir, "ave-git-arch.exe"), gitArchBinary, { flag: "wx" });
        evidence.gitArchBinarySha256 = receipt.gitArch.binarySha256;
        writeFileSync(join(outDir, "ave-notification-cleanup.exe"), notificationCleanupBinary, { flag: "wx" });
        evidence.notificationCleanupBinarySha256 = receipt.notificationCleanup.binarySha256;
      }
      if (cleanupFixtureBytes) {
        writeFileSync(join(outDir, "ave-notification-cleanup-fixture.exe"), cleanupFixtureBytes, { flag: "wx" });
        evidence.notificationCleanupFixtureSha256 = receipt.notificationCleanupFixtureSha256;
      }
      if (!fixtureBytes) return { ...evidence, helper };
      const pinFixture = join(outDir, "ave-path-pin-test.exe");
      const fixtureSha256 = createHash("sha256").update(fixtureBytes).digest("hex");
      writeFileSync(pinFixture, fixtureBytes, { flag: "wx" });
      const testFixtureEvidence = {};
      for (const { evidencePathKey, evidenceDigestKey, file, bytes, binarySha256 } of testFixtureOutputs) {
        const destination = join(outDir, file);
        writeFileSync(destination, bytes, { flag: "wx" });
        testFixtureEvidence[evidencePathKey] = destination;
        testFixtureEvidence[evidenceDigestKey] = binarySha256;
      }
      return { ...evidence, helper, fixture: pinFixture, fixtureSha256, ...testFixtureEvidence };
    }
    const exe = join(root, windowsPathKindPath(arch));
    const manifest = join(root, windowsPathKindReceiptPath(arch));
    const holdFixture = join(root, windowsPathKindHoldFixturePath(arch));
    mkdirSync(dirname(exe), { recursive: true });
    const outputs = [[exe, binary], [join(root, windowsPathFactsPath(arch)), factsBinary], [join(root, windowsOwnerClaimPath(arch)), claimBinary], [manifest, receiptText]];
    if (gitArchBinary) {
      outputs.push([join(root, windowsGitArchPath(arch)), gitArchBinary]);
      outputs.push([join(root, windowsNotificationCleanupPath(arch)), notificationCleanupBinary]);
    }
    if (cleanupFixtureBytes) outputs.push([join(root, windowsNotificationCleanupFixturePath(arch)), cleanupFixtureBytes]);
    if (holdFixtureBytes) outputs.push([holdFixture, holdFixtureBytes]);
    if (claimFixtureBytes) outputs.push([join(root, windowsOwnerClaimFixturePath(arch)), claimFixtureBytes]);
    for (const entry of dialogToolOutputs) outputs.push(entry);
    for (const { resourcePath, bytes } of testFixtureOutputs) outputs.push([join(root, resourcePath(arch)), bytes]);
    writeAtomicOutputs(outputs);
    if (!holdFixtureBytes) return { ...evidence, helper: exe };
    const holdFixtureSha256 = createHash("sha256").update(holdFixtureBytes).digest("hex");
    return { ...evidence, helper: exe, holdFixtureSha256 };
  } finally {
    rmSync(buildDir, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({
    options: {
      arch: { type: "string" },
      fixture: { type: "boolean" },
      "git-arch": { type: "boolean" },
      "uninstall-dialog-tools": { type: "boolean" },
      "job-root-probe": { type: "boolean" },
    },
  });
  if (values["job-root-probe"]) {
    const { receiptSha256, binarySha256 } = buildWindowsPathKind({ arch: values.arch, jobRootProbe: true });
    if (process.env.GITHUB_OUTPUT) {
      appendFileSync(process.env.GITHUB_OUTPUT, `receipt_sha256=${receiptSha256}\nbinary_sha256=${binarySha256}\n`);
    }
  } else if (values["uninstall-dialog-tools"]) {
    const { receiptSha256 } = buildWindowsPathKind({ arch: values.arch, uninstallDialogTools: true });
    if (process.env.GITHUB_OUTPUT) {
      appendFileSync(process.env.GITHUB_OUTPUT, `receipt_sha256=${receiptSha256}\n`);
    }
  } else {
    const { binarySha256, receiptSha256, holdFixtureSha256 } = buildWindowsPathKind({ ...values, gitArch: values["git-arch"] });
    // CI passes these through job outputs to the jobs that restore the uploaded helper.
    if (process.env.GITHUB_OUTPUT) {
      const fixtureOutput = holdFixtureSha256 ? `hold_fixture_sha256=${holdFixtureSha256}\n` : "";
      appendFileSync(process.env.GITHUB_OUTPUT, `binary_sha256=${binarySha256}\nreceipt_sha256=${receiptSha256}\n${fixtureOutput}`);
    }
  }
}
