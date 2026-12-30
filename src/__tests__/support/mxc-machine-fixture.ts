import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { type MockInstance, onTestFinished, vi } from "vitest";
import { MAIN_ENTRY_POINTS } from "../../../scripts/lib/main-entry-points.mjs";
import { windowsPeImageDigest } from "../../../scripts/lib/windows-path-kind-image-digest.mjs";
import { verifyWindowsPathKindReceipt, windowsPathKindReceiptPath, windowsPathFactsPath } from "../../../scripts/lib/windows-path-kind-build.mjs";
import * as runtimePaths from "../../main/runtime-paths.js";
import { _releaseWindowsHelperPinsForTest, verifyWindowsPathKindHelper } from "../../main/windows-paths/path-kind-launcher.js";
import { buildMainBoundaryBundle, childBundleDir, repositoryRoot } from "../../plugins/isolation/__tests__/child-entry-bundle.js";
import { _retireWindowsRuntimePathFactsForTest, getWindowsPathFactsWorkerEntry } from "../../shared/windows-boot-path-facts.js";
import { hasUntrustedInstallWriters } from "../../permissions/mxc-install-acl.js";
import { TOOL_TIMEOUT_POLICY } from "../../shared/tool-timeout-policy.js";
import { admitWindowsReparse, readWindowsDacls } from "../../shared/windows-path-facts.js";
import { windowsPowerShellEnv } from "../../shared/windows-powershell-env.js";
import { win32SystemBinary } from "../../shared/windows-system-path.js";
import { stageMxcSupervisor, verifyMxcFixtureSupervisor } from "./mxc-supervisor-install.js";

const FIXTURE_ENV = "AVE_TEST_MXC_MACHINE_FIXTURE";
const PROVISION_SCRIPT = "provision-mxc-native-fixture.ps1";
const FIXTURE_OWNERS = new Set(["S-1-5-18", "S-1-5-32-544"]);
let callerOwnedPrefix: string | undefined;

interface MxcMachineFixture<Disposal = void> {
  readonly executable: string;
  readonly resources: string;
  dispose(): Disposal;
}

function programFilesDirectory(): string {
  const directory = execFileSync(win32SystemBinary("WindowsPowerShell/v1.0/powershell.exe"), [
    "-NoProfile", "-NonInteractive", "-Command",
    "[Console]::OutputEncoding = [Text.Encoding]::UTF8; [Environment]::GetFolderPath('ProgramFiles')",
  ], {
    encoding: "utf8", env: windowsPowerShellEnv(), windowsHide: true,
    timeout: TOOL_TIMEOUT_POLICY.windowsAclRequestMs,
  }).trim();
  if (!/^[a-z]:[\\/]/iu.test(directory)) throw new Error("Cannot resolve the Windows Program Files folder");
  return realpathSync.native(directory);
}

function verifyProvisionedFixture(programFiles: string, install: string): string {
  if (!/^[a-z]:[\\/]/iu.test(install)) throw new Error("An absolute local install path is required");
  const suffix = relative(programFiles, install);
  if (!suffix || suffix === ".." || suffix.startsWith(`..${sep}`) || isAbsolute(suffix)) {
    throw new Error("The install must be below the Windows Program Files folder");
  }

  // Check each parent before traversing it, then every bundled file and directory.
  const verify = (path: string, inFixture: boolean, directory: boolean): void => {
    const [row] = readWindowsDacls([path]);
    if (!row?.exists || row.directory !== directory || !admitWindowsReparse(row)) {
      throw new Error(`Expected an ordinary ${directory ? "directory" : "file"} at ${path}`);
    }
    if (inFixture && (!row.dacl || !FIXTURE_OWNERS.has(row.dacl.owner))) {
      throw new Error(`Expected Administrators or SYSTEM ownership at ${path}`);
    }
    if (row.elevated || hasUntrustedInstallWriters(row.dacl, directory)) {
      throw new Error(`Cannot prove the install is read-only for the current user at ${path}`);
    }
  };

  verify(programFiles, false, true);
  const components = suffix.split(sep);
  let current = programFiles;
  for (const [index, component] of components.entries()) {
    current = join(current, component);
    verify(current, index === components.length - 1, true);
  }
  const visit = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      verify(path, true, entry.isDirectory());
      if (entry.isDirectory()) visit(path);
    }
  };
  visit(current);
  verify(join(current, "node.exe"), true, false);
  verify(join(current, "resources"), true, true);
  return current;
}

async function acquireMachineInstall(prefix: string, executable: string, scratch: string): Promise<MxcMachineFixture> {
  const programFiles = programFilesDirectory();
  const provisioned = process.env[FIXTURE_ENV];
  if (provisioned !== undefined) {
    try {
      const install = verifyProvisionedFixture(programFiles, provisioned);
      const resources = realpathSync.native(join(install, "resources"));
      await verifyMxcFixtureSupervisor(resources, scratch);
      return {
        executable: realpathSync.native(join(install, "node.exe")),
        resources,
        dispose() {},
      };
    } catch (error) {
      throw new Error(`Invalid ${FIXTURE_ENV}: ${(error as Error).message}. Provision the fixture with ${PROVISION_SCRIPT}.`, { cause: error });
    }
  }

  let install: string;
  try {
    install = mkdtempSync(join(programFiles, prefix));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "EPERM" && code !== "EACCES") throw error;
    throw new Error(`${code} creating a machine fixture under Program Files. Ask the owner to run ${PROVISION_SCRIPT} and set ${FIXTURE_ENV} to the provisioned path.`, { cause: error });
  }
  const dispose = (): void => rmSync(install, { recursive: true, force: true });
  try {
    const resources = await stageMxcSupervisor(install, executable);
    return { executable: realpathSync.native(join(install, "node.exe")), resources, dispose };
  } catch (error) {
    dispose();
    throw error;
  }
}

// Source tests run the host outside the installation. Use the producing checkout's
// pin for both helper locations and build its worker where host dependencies resolve.
export async function openMxcMachineFixture(
  prefix: string,
  executable: string,
  { retirementOwner = "test" }: { retirementOwner?: "test" | "caller" } = {},
): Promise<MxcMachineFixture<Promise<void>>> {
  if (callerOwnedPrefix !== undefined) {
    throw new Error(`Caller-owned MXC fixture "${callerOwnedPrefix}" is still open. Await dispose() before opening another fixture.`);
  }
  const root = repositoryRoot();
  verifyWindowsPathKindReceipt(root, process.arch);
  const { imageSha256 } = JSON.parse(readFileSync(join(root, windowsPathKindReceiptPath(process.arch)), "utf8"));
  if (typeof imageSha256 !== "string" || !/^[a-f0-9]{64}$/u.test(imageSha256)) {
    throw new Error("Missing path helper image pin. Run bun run build:windows-path-kind first.");
  }

  const name = "windows-boot-path-facts-worker";
  const source = MAIN_ENTRY_POINTS[name];
  if (!source) throw new Error("Missing path facts worker entry point");
  const cache = childBundleDir("mxc-path-facts");
  mkdirSync(cache, { recursive: true });
  const pin = "__AVE_WINDOWS_PATH_KIND_SHA256__";
  const libraryPin = "__AVE_WINDOWS_PATH_FACTS_SHA256__";
  const libraryDigest = windowsPeImageDigest(readFileSync(join(root, windowsPathFactsPath(process.arch))));
  const previousLibrary = Object.getOwnPropertyDescriptor(globalThis, libraryPin);
  const previous = Object.getOwnPropertyDescriptor(globalThis, pin);
  let mainDir: string | undefined;
  let lookup: MockInstance<typeof runtimePaths.getRuntimePaths> | undefined;
  let install: MxcMachineFixture | undefined;
  const retire = async () => {
    try {
      await _retireWindowsRuntimePathFactsForTest(AbortSignal.timeout(TOOL_TIMEOUT_POLICY.windowsAclRequestMs));
    } finally {
      if (retirementOwner === "caller") callerOwnedPrefix = undefined;
      lookup?.mockRestore();
      if (previousLibrary) Object.defineProperty(globalThis, libraryPin, previousLibrary);
      else Reflect.deleteProperty(globalThis, libraryPin);
      if (previous) Object.defineProperty(globalThis, pin, previous);
      else Reflect.deleteProperty(globalThis, pin);
      _releaseWindowsHelperPinsForTest();
      try { if (mainDir) rmSync(mainDir, { recursive: true, force: true }); } finally { install?.dispose(); }
    }
  };
  try {
    if (retirementOwner === "caller") callerOwnedPrefix = prefix;
    mainDir = mkdtempSync(join(cache, "main-"));
    const paths = runtimePaths.getRuntimePaths();
    lookup = vi.spyOn(runtimePaths, "getRuntimePaths");
    lookup.mockReturnValue({ ...paths, mainDir });
    Object.defineProperty(globalThis, pin, { value: imageSha256, configurable: true });
    Object.defineProperty(globalThis, libraryPin, { value: libraryDigest, configurable: true });
    verifyWindowsPathKindHelper(join(root, "resources"));
    await buildMainBoundaryBundle({ entryPoints: { [name]: source }, outdir: mainDir, splitting: false });
    const entry = join(mainDir, `${name}.js`);
    renameSync(join(mainDir, `${name}.mjs`), entry);
    writeFileSync(join(mainDir, "package.json"), '{"type":"module"}');
    if (getWindowsPathFactsWorkerEntry() !== entry || !statSync(entry).isFile()) throw new Error("Missing path facts worker");
    install = await acquireMachineInstall(prefix, executable, mainDir);
    verifyWindowsPathKindHelper(install.resources);
    let closing: Promise<void> | undefined;
    // Tests may start retirement without awaiting it. The hook reports failures even on early exit.
    if (retirementOwner === "test") onTestFinished(() => closing ?? retire());
    return { ...install, dispose() {
      closing ??= retire();
      if (retirementOwner === "test") void closing.catch(() => {});
      return closing;
    } };
  } catch (error) {
    await retire();
    throw error;
  }
}
