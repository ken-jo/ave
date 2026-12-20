import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join, win32 } from "node:path";
import {
  assertWindowsPathKindMachine, assertWindowsPeSystemImports, verifyWindowsPathKindIdentity,
} from "./windows-path-kind-build.mjs";

const CRATE = "native/windows-job";
const RECIPE = [
  "rust-toolchain.toml", "scripts/build-windows-job.mjs", "scripts/lib/windows-job-build.mjs",
  "scripts/lib/windows-path-kind-build.mjs",
];
// Measured from the audited x64 build; the Rust standard library adds ntdll and the synch API set.
export const WINDOWS_JOB_ALLOWED_DLLS = Object.freeze(new Set([
  "advapi32.dll", "api-ms-win-core-synch-l1-2-0.dll", "kernel32.dll", "ntdll.dll",
]));
const FEATURES = ["fixture-invalid-job", "fixture-policy-reader", "fixture-token-capabilities", "fixture-unqueryable-job"];
export const WINDOWS_JOB_TARGETS = Object.freeze({
  "ave-job": { source: "main.rs" },
  "ave-job-failure": { source: "failure-fixture.rs", feature: "fixture-invalid-job", key: "failure" },
  "ave-job-query-failure": { source: "query-failure-fixture.rs", feature: "fixture-unqueryable-job", key: "queryFailure" },
  "ave-job-policy-reader-test": { source: "policy-reader-fixture.rs", feature: "fixture-policy-reader", key: "policyReader" },
  "ave-job-token-capabilities-fixture": {
    source: "token-capabilities-fixture.rs", feature: "fixture-token-capabilities", key: "tokenCapabilities",
  },
});
// The failure fixture never leaves the producing job; the other two are uploaded with the launcher.
const UPLOADED_FIXTURES = ["ave-job-query-failure", "ave-job-policy-reader-test"];

const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");
const isDigest = value => typeof value === "string" && /^[0-9a-f]{64}$/u.test(value);

export function windowsJobPath(arch = process.arch, name = "ave-job") {
  if (!Object.hasOwn(WINDOWS_JOB_TARGETS, name)) throw new Error("Unexpected Windows job launcher target");
  return join("resources", "windows-job", arch, `${name}.exe`);
}

export function windowsJobReceiptPath(arch = process.arch) {
  return `${windowsJobPath(arch)}.build.json`;
}

export function windowsJobCrateFiles(root) {
  const paths = [`${CRATE}/Cargo.toml`, `${CRATE}/Cargo.lock`];
  const walk = (relative) => {
    for (const entry of readdirSync(join(root, relative), { withFileTypes: true })) {
      const file = `${relative}/${entry.name}`;
      if (entry.isDirectory()) walk(file);
      else if (entry.isFile() && entry.name.endsWith(".rs")) paths.push(file);
    }
  };
  walk(`${CRATE}/src`);
  return paths.sort();
}

/** The build recipe and crate files, relative and slash-separated. */
export function windowsJobSourceFiles(root) {
  return [...RECIPE, ...windowsJobCrateFiles(root)].sort();
}

/** `[file, sha256]` for every source, crate files read from `crateRoot`. */
export function windowsJobSourceEntries(root, crateRoot = root) {
  const crate = new Set(windowsJobCrateFiles(crateRoot));
  return [...RECIPE, ...crate].sort().map(file => [file, sha256(readFileSync(join(crate.has(file) ? crateRoot : root, file)))]);
}

export function windowsJobSourceDigest(root, crateRoot = root) {
  return sha256(JSON.stringify(windowsJobSourceEntries(root, crateRoot)));
}

export function windowsJobCompilerCommand(identity, targetDir, metadata, name = "ave-job") {
  if (!Object.hasOwn(WINDOWS_JOB_TARGETS, name)) throw new Error("Unexpected Windows job launcher target");
  const spec = WINDOWS_JOB_TARGETS[name];
  const { target, profile, rustc, rustflags, profileSettings } = identity;
  const deps = win32.join(targetDir, target, profile, "deps");
  const args = [
    rustc, "--crate-name", name.replaceAll("-", "_"),
    "--edition=2024", `src\\${spec.source}`,
    "--error-format=json", "--json=diagnostic-rendered-ansi,artifacts,future-incompat",
    "--crate-type", "bin", "--emit=dep-info,link",
    "-C", `opt-level=${profileSettings["opt-level"]}`, "-C", "embed-bitcode=no",
    "-C", `codegen-units=${profileSettings["codegen-units"]}`,
    ...(spec.feature ? ["--cfg", `feature="${spec.feature}"`] : []),
    "--check-cfg", "cfg(docsrs,test)",
    "--check-cfg", `cfg(feature, values(${FEATURES.map(feature => `"${feature}"`).join(", ")}))`,
    "-C", `metadata=${metadata}`, "--out-dir", deps, "--target", target,
    "-C", `strip=${profileSettings.strip}`,
    "-L", `dependency=${deps}`, "-L", `dependency=${win32.join(targetDir, profile, "deps")}`,
    ...rustflags,
  ];
  // Match the pinned build driver's Windows display of argument boundaries.
  return args.map(arg => /[\s"]/u.test(arg) ? `"${arg.replaceAll('"', '\\"')}"` : arg).join(" ");
}

/** The product launcher has no feature; each fixture has exactly its own. */
export function assertWindowsJobInvocation({ identity, invocation, targetDir }, name = "ave-job") {
  const metadata = typeof invocation === "string" && / -C metadata=([a-f0-9]{16}) /u.exec(invocation)?.[1];
  if (!metadata || typeof targetDir !== "string" || !win32.isAbsolute(targetDir) || win32.parse(targetDir).root.length < 2
    || invocation !== windowsJobCompilerCommand(identity, targetDir, metadata, name)) {
    throw new Error("Unexpected Windows job launcher compiler invocation");
  }
}

// Audits one built binary and returns its receipt entry.
function windowsJobBinaryReceipt(root, arch, build, binary, name = "ave-job") {
  assertWindowsPathKindMachine(binary, arch);
  assertWindowsPeSystemImports(binary, WINDOWS_JOB_ALLOWED_DLLS);
  assertWindowsJobInvocation(build, name);
  return { invocation: build.invocation, sourceSha256: windowsJobSourceDigest(root), binarySha256: sha256(binary) };
}

/** The receipt for `ave-job.exe`; `fixtures` maps fixture target names to their audited builds and bytes. */
export function windowsJobReceipt(root, arch, build, binary, fixtures = {}) {
  const entry = windowsJobBinaryReceipt(root, arch, build, binary);
  const { identity, targetDir } = build;
  const receipt = {
    arch, sha256: entry.binarySha256, sources: Object.fromEntries(windowsJobSourceEntries(root)),
    sourceSha256: entry.sourceSha256, identity, invocation: entry.invocation, targetDir,
  };
  const fixtureEntries = Object.entries(fixtures);
  if (fixtureEntries.length) {
    receipt.fixtures = {};
    for (const [name, { invocation, bytes }] of fixtureEntries) {
      receipt.fixtures[WINDOWS_JOB_TARGETS[name].key] = windowsJobBinaryReceipt(root, arch, { identity, invocation, targetDir }, bytes, name);
    }
  }
  return receipt;
}

/**
 * Checks a receipt against the checkout sources and the files beside it without running or reading the Rust toolchain.
 * `fixtures` verifies all three fixtures; `uploadedFixtures` only the two CI uploads. Returns the verified digests.
 */
export function verifyWindowsJobReceipt(root, arch, {
  launcher = join(root, windowsJobPath(arch)), fixtures = false, uploadedFixtures = false, expectedReceiptSha256,
} = {}) {
  let receiptBytes;
  try {
    receiptBytes = readFileSync(`${launcher}.build.json`);
  } catch (error) {
    throw new Error("Cannot read the Windows job helper native-source fingerprint", { cause: error });
  }
  if (expectedReceiptSha256 !== undefined && sha256(receiptBytes) !== expectedReceiptSha256) {
    throw new Error("Windows job launcher receipt changed after build");
  }
  const receipt = JSON.parse(receiptBytes.toString("utf8"));
  const { identity, invocation, targetDir } = receipt ?? {};
  if (receipt?.arch !== arch) throw new Error("The Windows job launcher receipt is for another architecture");
  verifyWindowsPathKindIdentity(root, arch, identity);
  const sources = windowsJobSourceEntries(root);
  const recorded = receipt.sources ?? {};
  if (Object.keys(recorded).length !== sources.length || sources.some(([file, digest]) => recorded[file] !== digest)) {
    throw new Error("The Windows job helper native-source fingerprint does not match this checkout");
  }
  const binary = readFileSync(launcher);
  const current = windowsJobBinaryReceipt(root, arch, { identity, invocation, targetDir }, binary);
  if (receipt.sourceSha256 !== current.sourceSha256) {
    throw new Error("The Windows job helper native-source fingerprint does not match this checkout");
  }
  if (receipt.sha256 !== current.binarySha256) throw new Error("The staged Windows job helper does not match its build receipt");
  const verified = { sha256: current.binarySha256, sourceSha256: current.sourceSha256 };
  const names = fixtures ? Object.keys(WINDOWS_JOB_TARGETS).slice(1) : uploadedFixtures ? UPLOADED_FIXTURES : [];
  for (const name of names) {
    const { key } = WINDOWS_JOB_TARGETS[name];
    const entry = receipt.fixtures?.[key];
    const built = windowsJobBinaryReceipt(root, arch, { identity, invocation: entry?.invocation, targetDir },
      readFileSync(join(win32.dirname(launcher), `${name}.exe`)), name);
    if (entry.sourceSha256 !== built.sourceSha256 || entry.binarySha256 !== built.binarySha256) {
      throw new Error(`The Windows job launcher fixture ${name} build inputs or binary changed`);
    }
    verified[key] = built.binarySha256;
  }
  return verified;
}

/** Binds the launcher, its receipt and the uploaded fixtures to the producing build's digests. */
export function assertWindowsJobArtifactDigests(root, arch, { jobSha256, receiptSha256 }) {
  const launcher = windowsJobPath(arch);
  if (!isDigest(jobSha256)) throw new Error(`Missing the producing build's digest for ${launcher}`);
  if (sha256(readFileSync(join(root, launcher))) !== jobSha256) throw new Error(`${launcher} is not the output of the producing build`);
  const receiptFile = windowsJobReceiptPath(arch);
  const receiptBytes = readFileSync(join(root, receiptFile));
  if (!isDigest(receiptSha256)) throw new Error(`Missing the producing build's digest for ${receiptFile}`);
  if (sha256(receiptBytes) !== receiptSha256) throw new Error(`${receiptFile} is not the output of the producing build`);
  const { fixtures } = JSON.parse(receiptBytes.toString("utf8"));
  for (const name of UPLOADED_FIXTURES) {
    const expected = fixtures?.[WINDOWS_JOB_TARGETS[name].key]?.binarySha256;
    if (!isDigest(expected) || sha256(readFileSync(join(root, windowsJobPath(arch, name)))) !== expected) {
      throw new Error(`${windowsJobPath(arch, name)} is not the output of the producing build`);
    }
  }
}
