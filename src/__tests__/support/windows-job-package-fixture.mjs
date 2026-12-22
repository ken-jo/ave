import { createHash } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { windowsJobCompilerCommand, windowsJobPath, windowsJobReceipt, windowsJobReceiptPath } from "../../../scripts/lib/windows-job-build.mjs";
import { recordWindowsJobPackageBuild } from "../../../scripts/lib/windows-job-package.mjs";
import { pathKindPe } from "./windows-path-kind-pe.mts";
import { windowsRustTestIdentity } from "./windows-rust-test-identity.mjs";

const FIXTURES = ["ave-job-failure", "ave-job-query-failure", "ave-job-policy-reader-test"];
const SOURCES = [
  "rust-toolchain.toml", "scripts/build-windows-job.mjs", "scripts/lib/windows-job-build.mjs", "scripts/lib/windows-path-kind-build.mjs",
  "native/windows-job/Cargo.toml", "native/windows-job/Cargo.lock", "native/windows-job/src/main.rs",
];

/** A launcher image for `arch` whose only import is `dll`. */
export function windowsJobPe(arch = "x64", dll = "KERNEL32.dll") {
  const bytes = pathKindPe(dll);
  bytes.writeUInt16LE(arch === "arm64" ? 0xaa64 : 0x8664, 68);
  return bytes;
}

/**
 * Writes synthetic crate sources (keeping any already present), the launcher, every fixture and an audited receipt under `root`.
 * Needs no Rust toolchain.
 */
export function stageWindowsJobCheckout(root, arch = "x64") {
  for (const file of SOURCES) {
    if (existsSync(join(root, file))) continue;
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), file === "rust-toolchain.toml" ? 'channel = "1.92.0"\n' : `// ${file}\n`);
  }
  const identity = windowsRustTestIdentity(root, arch);
  const targetDir = "C:\\example\\target";
  const invocation = name => windowsJobCompilerCommand(identity, targetDir, "0123456789abcdef", name);
  const fixtures = Object.fromEntries(FIXTURES.map((name, index) =>
    [name, { invocation: invocation(name), bytes: Buffer.concat([windowsJobPe(arch, "ntdll.dll"), Buffer.from([index])]) }]));
  const launcher = windowsJobPe(arch);
  const receipt = windowsJobReceipt(root, arch, { identity, targetDir, invocation: invocation("ave-job") }, launcher, fixtures);
  const receiptText = `${JSON.stringify(receipt)}\n`;
  mkdirSync(dirname(join(root, windowsJobPath(arch))), { recursive: true });
  writeFileSync(join(root, windowsJobPath(arch)), launcher);
  for (const [name, { bytes }] of Object.entries(fixtures)) writeFileSync(join(root, windowsJobPath(arch, name)), bytes);
  writeFileSync(join(root, windowsJobReceiptPath(arch)), receiptText);
  return {
    launcher: join(root, windowsJobPath(arch)), receipt, sha256: receipt.sha256, sourceSha256: receipt.sourceSha256,
    receiptSha256: createHash("sha256").update(receiptText).digest("hex"),
  };
}

/** Stages a synthetic audited build and records the bytes expected in the packaged helper. */
export function recordWindowsJobPackageFixture(appOutDir, arch) {
  const root = join(appOutDir, "staging");
  const { sha256, sourceSha256 } = stageWindowsJobCheckout(root, arch);
  const packaged = join(appOutDir, windowsJobPath(arch));
  mkdirSync(dirname(packaged), { recursive: true });
  writeFileSync(packaged, windowsJobPe(arch));
  recordWindowsJobPackageBuild({ appOutDir, arch, root, sha256, sourceSha256 });
}
