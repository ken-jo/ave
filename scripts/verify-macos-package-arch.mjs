import { execFileSync } from "node:child_process";
import { closeSync, mkdtempSync, openSync, readFileSync, readdirSync, readSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { gunzipSync } from "node:zlib";

import { daemonSigningPolicy } from "./lib/daemon-signature.mjs";
import { assertPosixDaemon } from "./lib/posix-daemon-package.mjs";
import { verifyReleasedMacosDirOps } from "./lib/macos-dir-ops-package.mjs";
import { requireStableReleaseVersion } from "./release-profile.mjs";

const MACH_O_MAGICS = new Set([
  0xfeedface, 0xcefaedfe, 0xfeedfacf, 0xcffaedfe,
  0xcafebabe, 0xbebafeca, 0xcafebabf, 0xbfbafeca,
]);

function isMachO(file, header) {
  const fd = openSync(file, "r");
  try {
    return readSync(fd, header, 0, header.length, 0) === header.length && MACH_O_MAGICS.has(header.readUInt32BE());
  } finally {
    closeSync(fd);
  }
}

function requireArm64(file, label = file) {
  const architectures = execFileSync("lipo", ["-archs", file], { encoding: "utf8" }).trim();
  if (architectures !== "arm64") throw new Error(`Expected arm64 Mach-O, found ${architectures}: ${label}`);
}

function verifyMacosPackageArch(app, executable, policy, packageContract) {
  const contents = path.join(app, "Contents");
  const main = path.join(contents, "MacOS", executable);
  // Validate the main executable even when the rest of the app contains no Mach-O files.
  requireArm64(main);
  const resources = path.join(contents, "Resources");
  verifyReleasedMacosDirOps(resources, packageContract);
  if (packageContract !== "0.16.0") {
    assertPosixDaemon(resources, "arm64", undefined, app, policy);
  }
  const header = Buffer.alloc(4);
  let binaries = 1;
  for (const entry of readdirSync(contents, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const file = path.join(entry.parentPath, entry.name);
    if (file === main || !isMachO(file, header)) continue;
    requireArm64(file);
    binaries++;
  }
  // The runtime expands this helper on first use, so audit the shipped compressed bytes too.
  const archive = path.join(resources, "uv", "darwin-arm64", "uv.gz");
  const scratch = mkdtempSync(path.join(tmpdir(), "ave-macos-arch-"));
  try {
    const uv = path.join(scratch, "uv");
    writeFileSync(uv, gunzipSync(readFileSync(archive)));
    requireArm64(uv, archive);
  } finally {
    rmSync(scratch, { force: true, recursive: true });
  }
  return binaries + 1;
}

export function verifyMacosPackage(args) {
  const { values, positionals } = parseArgs({
    args, allowPositionals: true,
    options: { "skip-code-sign": { type: "boolean" }, "package-contract": { type: "string" } },
  });
  if (positionals.length > 1) throw new Error("Expected at most one app path");
  const packageContract = values["package-contract"];
  if (packageContract !== undefined) {
    requireStableReleaseVersion(packageContract, "Package contract");
    if (!positionals.length || !values["skip-code-sign"]) {
      throw new Error("A prior package contract requires an explicit app path and --skip-code-sign");
    }
    console.log(`Verifying prior macOS package contract ${packageContract}`);
  }
  const { build: { productName } } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  const policy = daemonSigningPolicy(values["skip-code-sign"] ? "disabled" : "release", process.env.APPLE_TEAM_ID);
  const app = positionals[0] ?? path.join("release", "mac-arm64", `${productName}.app`);
  return { app, binaries: verifyMacosPackageArch(app, productName, policy, packageContract) };
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const { app, binaries } = verifyMacosPackage(process.argv.slice(2));
  console.log(`Verified ${binaries} arm64 Mach-O files in ${app}`);
}
