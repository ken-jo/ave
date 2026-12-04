import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { mxcReleaseGateWritableByOthers } from "../../permissions/mxc-install-acl.js";
import { TOOL_TIMEOUT_POLICY } from "../../shared/tool-timeout-policy.js";
import { admitWindowsReparse, readWindowsDacls } from "../../shared/windows-path-facts.js";
import { windowsPowerShellEnv } from "../../shared/windows-powershell-env.js";
import { win32SystemBinary } from "../../shared/windows-system-path.js";
import { stageMxcSupervisor } from "./mxc-supervisor-install.js";

const FIXTURE_ENV = "AVE_TEST_MXC_MACHINE_FIXTURE";
const PROVISION_SCRIPT = "provision-mxc-native-fixture.ps1";
const FIXTURE_OWNERS = new Set(["S-1-5-18", "S-1-5-32-544"]);

interface MxcMachineFixture {
  readonly executable: string;
  readonly resources: string;
  dispose(): void;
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
    if (row.elevated || mxcReleaseGateWritableByOthers(row.dacl, directory)) {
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

export async function openMxcMachineFixture(prefix: string, executable: string): Promise<MxcMachineFixture> {
  const programFiles = programFilesDirectory();
  const provisioned = process.env[FIXTURE_ENV];
  if (provisioned !== undefined) {
    try {
      const install = verifyProvisionedFixture(programFiles, provisioned);
      return {
        executable: realpathSync.native(join(install, "node.exe")),
        resources: realpathSync.native(join(install, "resources")),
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
