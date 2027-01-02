import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { cleanupTmpDir } from "./tmp-dir-teardown.js";
import { tmpdir } from "node:os";
import { afterAll, afterEach } from "vitest";
import { configureHostResources } from "../../main/host-resources.js";
import { initializeOsSandbox, isOsSandboxActive } from "../../permissions/os-sandbox.js";
import { buildNativeShellSupervisor } from "./mxc-shell-supervisor-native.js";
import { registerSourceHostResources } from "./source-host-resources.js";

// Capture the suite's scratch root before any case redirects TMPDIR.
const SUITE_SCRATCH_ROOT = tmpdir();
const ORIGINAL_SANDBOX_BASE = process.env.AVE_TEST_SANDBOX_BASE;
let linuxSandboxBase: string | undefined;
let macSupervisor: Promise<Awaited<ReturnType<typeof buildNativeShellSupervisor>>> | undefined;

afterEach(restoreSandboxBase);

function restoreSandboxBase(): void {
  if (linuxSandboxBase === undefined || process.env.AVE_TEST_SANDBOX_BASE !== linuxSandboxBase) return;
  if (ORIGINAL_SANDBOX_BASE === undefined) delete process.env.AVE_TEST_SANDBOX_BASE;
  else process.env.AVE_TEST_SANDBOX_BASE = ORIGINAL_SANDBOX_BASE;
}

afterAll(async () => {
  // The builder already removes its files if the bundle fails.
  const supervisor = await macSupervisor?.catch(() => undefined);
  supervisor?.dispose();
  macSupervisor = undefined;
  if (linuxSandboxBase !== undefined) {
    restoreSandboxBase();
    await cleanupTmpDir(linuxSandboxBase);
    linuxSandboxBase = undefined;
  }
});

/** Native enforcement is mandatory in CI; only an explicit local opt-out may skip it. */
export function shouldSkipNativeSandboxTests(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return platform === "win32" || (
    !env.CI && !env.GITHUB_ACTIONS && env.AVE_SKIP_NATIVE_SANDBOX_TESTS === "1"
  );
}

/** A native case cannot report success after an unavailable-runtime early return. */
export async function initializeRequiredSandbox(
  ...args: Parameters<typeof initializeOsSandbox>
): Promise<void> {
  await initializeOsSandbox(...args);
  if (!isOsSandboxActive()) throw new Error("Native sandbox enforcement is required");
}

/** Establish the same measured POSIX shell route the boot gate consumes. */
export async function detectNativePosixShellSupport() {
  const platform = process.platform;
  if (platform !== "darwin" && platform !== "linux") throw new Error("A POSIX container fixture requires macOS or Linux");
  if (platform === "darwin") {
    macSupervisor ??= buildNativeShellSupervisor(SUITE_SCRATCH_ROOT);
    configureHostResources((await macSupervisor).resources);
  } else {
    if (process.env.AVE_TEST_SANDBOX_BASE === ORIGINAL_SANDBOX_BASE) {
      linuxSandboxBase ??= mkdtempSync(join(SUITE_SCRATCH_ROOT, "ave-shell-suite-"));
      process.env.AVE_TEST_SANDBOX_BASE = linuxSandboxBase;
    }
    registerSourceHostResources();
  }
  const { getHostResources } = await import("../../main/host-resources.js");
  const { establishMxcRuntimeRoot } = await import("../../permissions/mxc-runtime-root.js");
  establishMxcRuntimeRoot();
  const support = platform === "linux"
    ? await (await import("../../permissions/mxc-linux.js")).detectHostMxcLinuxShellSupport(getHostResources())
    : await (await import("../../permissions/mxc-macos.js")).detectHostMxcMacShellSupport(getHostResources());
  return { platform, support };
}

export async function initializeRequiredPosixShell(...args: Parameters<typeof initializeOsSandbox>): Promise<void> {
  const { platform, support } = await detectNativePosixShellSupport();
  if (support.state !== "available") throw new Error(`Native shell detector refused the route: ${JSON.stringify(support)}`);
  const [settings, ask, monitor, signal] = args;
  await initializeRequiredSandbox(settings, ask ?? (async () => false), monitor, signal);
  const { posixContainerOnlyCapability, setActiveSandboxCapability, setContainerShellSubstrate, setShellSandboxRequestedAtBoot } =
    await import("../../permissions/sandbox-capability.js");
  setShellSandboxRequestedAtBoot(true);
  setContainerShellSubstrate(platform, support);
  setActiveSandboxCapability(posixContainerOnlyCapability(platform));
}

/** Start a native container with the test-only supervisor authorization boundary. */
export async function runNativePosixShell(input: {
  readonly cwd: string;
  readonly command: string;
  readonly toolUseId?: string;
  readonly readRoots?: readonly string[];
  readonly writeRoots?: readonly string[];
  readonly newRepositories?: readonly string[];
  readonly environment?: Readonly<Record<string, string>>;
  readonly beforeStart?: (proxyPort: number) => void;
  readonly afterStart?: () => void;
}) {
  const { createContainedShellLifecycle } = await import("../../tools/contained-shell-lifecycle.js");
  const { openEgressInvocation } = await import("../../permissions/egress-invocations.js");
  const { createSandboxProcessHome } = await import("../../permissions/sandbox-process-home.js");
  const { getBuiltinShellReadPolicy, annotateWithSandboxViolations } = await import("../../permissions/os-sandbox.js");
  const { getPolicyHome } = await import("../../shared/policy-home.js");
  const { TOOL_TIMEOUT_POLICY } = await import("../../shared/tool-timeout-policy.js");
  const { prepareMxcPosixShellLaunch } = await import("../../tools/mxc-posix-shell-launch.js");
  const { authorizeNativeFixtureGrant, authorizeNativeFixtureRelease } = await import("./mxc-shell-supervisor-native.js");
  const lifecycle = createContainedShellLifecycle();
  const invocation = openEgressInvocation({
    kind: "shell", toolName: "bash", toolUseId: input.toolUseId, requiresListener: true,
    context: { sessionId: undefined, workspaceRoot: input.cwd, approvalSurface: "unavailable" },
  });
  lifecycle.onRevoke(invocation.release);
  const execution = async () => {
    const home = createSandboxProcessHome();
    lifecycle.defer(home.cleanup);
    const allowWrite = [...(input.writeRoots ?? [input.cwd]), home.path];
    const reads = getBuiltinShellReadPolicy([input.cwd, ...allowWrite, ...(input.readRoots ?? [])], getPolicyHome(), home.path, undefined, "mxc");
    const launch = await prepareMxcPosixShellLaunch({ savedFileDenies: undefined, secretsClosedIn: undefined,
      cwd: input.cwd, commandLine: input.command, egressToken: invocation.token,
      allowWrite, allowRead: reads.allowRead, denyRead: reads.denyRead, floorPierces: reads.floorPierces,
      ...(input.newRepositories === undefined ? {} : { newRepositories: input.newRepositories }),
      timeoutMs: TOOL_TIMEOUT_POLICY.shellDefaultMs,
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", ...home.env, ...input.environment },
    }, lifecycle);
    input.beforeStart?.(launch.proxyPort);
    const { child, completion } = launch.start("test:posix-boundary", authorizeNativeFixtureGrant, authorizeNativeFixtureRelease);
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (part: string) => { stdout += part; });
    child.stderr.setEncoding("utf8").on("data", (part: string) => { stderr += part; });
    try {
      input.afterStart?.();
    } catch (error) {
      lifecycle.revoke();
      await completion;
      throw error;
    }
    const result = await completion;
    if (result.cleanupUnverified) throw new Error("Could not verify native container release");
    const notice = "cleanupNotice" in result ? result.cleanupNotice : undefined;
    const notices = [...reads.policyNotices, ...(notice === undefined ? [] : [notice])];
    const output = await annotateWithSandboxViolations(invocation.token, `${stdout}\n${stderr}`, input.command, notices);
    return { status: result.code, stdout, stderr, output };
  };
  const [outcome] = await Promise.allSettled([execution()]);
  const failures = await lifecycle.dispose();
  if (failures.length > 0) {
    throw new AggregateError(outcome.status === "rejected" ? [outcome.reason, ...failures] : failures, "Native fixture cleanup failed");
  }
  if (outcome.status === "rejected") throw outcome.reason;
  return outcome.value;
}
