import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { recordMxcSupervisorRuntime } from "../../../scripts/lib/mxc-sdk-packaging.mjs";
import { windowsPathKindHelperIn } from "../../main/windows-paths/path-kind-launcher.js";
import PINS from "../../permissions/mxc-launcher-pins.json" with { type: "json" };
import { buildMainBoundaryBundle } from "../../plugins/isolation/__tests__/child-entry-bundle.js";
import { TOOL_TIMEOUT_POLICY } from "../../shared/tool-timeout-policy.js";
import { windowsSystemRoot } from "../../shared/windows-system-path.js";

export function mxcFixtureBootstrapSha256(resources: string): string {
  const helper = join(resources, "windows-job", process.arch, "ave-job.exe");
  if (!existsSync(helper)) throw new Error(`Missing ave-job.exe in the provisioned fixture at ${helper}. Provision a payload containing the built helper.`);
  return createHash("sha256").update(readFileSync(helper)).digest("hex");
}

// The machine fixture stages app.asar as a physical directory, even under an archive-aware test runner.
export function withoutAsar<T>(run: () => T): T {
  const host = process as { noAsar?: boolean };
  const previous = host.noAsar;
  host.noAsar = true;
  try { return run(); } finally { host.noAsar = previous; }
}

function supervisorDirectory(resources: string): string {
  return join(resources, "app.asar", "dist", "src", "main");
}

async function buildFixtureSupervisor(outdir: string): Promise<string> {
  await buildMainBoundaryBundle({
    entryPoints: { "mxc-extension-supervisor": "src/permissions/mxc-extension-supervisor.ts" },
    outdir,
    splitting: false,
  });
  return join(outdir, "mxc-extension-supervisor.mjs");
}

/** A protected installation can still run a different revision of the supervisor protocol. */
export async function verifyMxcFixtureSupervisor(resources: string, scratch: string): Promise<void> {
  const expected = readFileSync(await buildFixtureSupervisor(scratch));
  const installed = withoutAsar(() => readFileSync(join(supervisorDirectory(resources), "mxc-extension-supervisor.js")));
  if (!installed.equals(expected)) {
    const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
    throw new Error(
      `The provisioned supervisor bundle differs from this checkout (expected sha256 ${digest(expected)}, found ${digest(installed)}). `
      + "Stage a payload from this checkout with stage-mxc-native-fixture-payload.ps1, then run provision-mxc-native-fixture.ps1 -Payload <staged payload> elevated.",
    );
  }
}

/** Stage the packaged supervisor layout beneath a fixture-owned machine installation. */
export async function stageMxcSupervisor(install: string, executable: string): Promise<string> {
  const arch = process.arch;
  if (arch !== "x64" && arch !== "arm64") throw new Error("Unsupported supervisor fixture architecture");
  const checkout = process.cwd();
  const bootstrap = join("windows-job", arch, "ave-job.exe");
  const builtBootstrap = join(checkout, "resources", bootstrap);
  if (!existsSync(builtBootstrap)) throw new Error(`Missing built ave-job.exe at ${builtBootstrap}. Run bun run build:windows-job first.`);
  const resources = join(install, "resources");
  const app = join(resources, "app.asar");
  const entryDir = supervisorDirectory(resources);
  const modules = join(resources, "app.asar.unpacked", "node_modules");
  const command = join(install, "node.exe");
  const icacls = (path: string, ...args: string[]): void => {
    execFileSync(join(windowsSystemRoot(), "System32", "icacls.exe"), [path, ...args],
      { windowsHide: true, timeout: TOOL_TIMEOUT_POLICY.windowsAclRequestMs });
  };
  // Model the machine installation's ownership and exclude creator-specific inherited writes.
  icacls(install, "/inheritance:r", "/grant:r", "*S-1-5-32-544:(OI)(CI)F", "*S-1-5-18:(OI)(CI)F", "*S-1-5-32-545:(OI)(CI)RX");
  icacls(install, "/setowner", "*S-1-5-32-544");
  const copy = (source: string, target: string): void => {
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(source, target);
  };
  copy(builtBootstrap, join(resources, bootstrap));
  const launcher = join("mxc", arch, "wxc-exec.exe");
  copy(join(checkout, "resources", launcher), join(resources, launcher));
  icacls(resources, "/setowner", "*S-1-5-32-544");
  icacls(join(resources, "windows-job"), "/setowner", "*S-1-5-32-544", "/T");
  copy(executable, command);
  icacls(command, "/setowner", "*S-1-5-32-544");
  copy(windowsPathKindHelperIn(join(checkout, "resources")), windowsPathKindHelperIn(resources));
  for (const relative of Object.keys({ ...PINS.sdk.files, ...PINS.sdk.architectures[arch] })) {
    copy(join(checkout, "node_modules", relative), join(modules, relative));
  }
  renameSync(await buildFixtureSupervisor(entryDir), join(entryDir, "mxc-extension-supervisor.js"));
  writeFileSync(join(app, "package.json"), '{"type":"module"}');
  recordMxcSupervisorRuntime(resources, arch, command);
  return resources;
}
