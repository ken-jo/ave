import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi, type TestContext } from "vitest";
import { detectNativePosixShellSupport, initializeRequiredPosixShell } from "../../__tests__/support/native-sandbox.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { resetOsSandbox } from "../../permissions/os-sandbox.js";
import { getHostShellExecutionPlan } from "../../permissions/sandbox-capability.js";
import { disposePreparedShellInvocation, prepareShellInvocation, preparedShellCommand, preparedShellFacts } from "../prepared-shell-invocation.js";
import { BashTool, spawnWithSandbox } from "../shell-tools.js";
import { prepareSandboxFixture } from "./support/prepared-shell.js";

const POSIX = process.platform === "darwin" || process.platform === "linux";

async function requireNativeShell(test: TestContext): Promise<void> {
  const { platform, support } = await detectNativePosixShellSupport();
  if (support.state === "available") return;
  if (process.env.AVE_REQUIRE_SANDBOX_CASES === "1") {
    throw new Error(`AVE_REQUIRE_SANDBOX_CASES=1 but the ${platform} native shell detector refused the route: ${JSON.stringify(support)}`);
  }
  test.skip("The native confinement route is unavailable");
}

it.runIf(POSIX)(
  "uses a disposable HOME for Git and removes it after native shell exit",
  async (test) => {
    await requireNativeShell(test);
    const root = realpathSync(mkdtempSync(join(tmpdir(), "avh-")));
    const hostHome = join(root, "host");
    const cwd = join(root, "repo");
    try {
      mkdirSync(hostHome);
      mkdirSync(cwd);
      writeFileSync(join(hostHome, ".gitconfig"), "[avefixture]\n\thost = host-only-sentinel\n");
      vi.stubEnv("HOME", hostHome);
      vi.stubEnv("GIT_CONFIG_GLOBAL", undefined);
      expect(execFileSync("git", ["config", "--global", "--get", "avefixture.host"], { encoding: "utf8" }).trim()).toBe("host-only-sentinel");
      execFileSync("git", ["init", "--quiet"], { cwd });
      execFileSync("git", ["config", "--local", "avefixture.repository", "disposable-repo"], { cwd });
      await initializeRequiredPosixShell({ allowedDomains: [], strictAllowlist: true });

      const command = 'printf "HOME=%s\\n" "$HOME"; git config --list';
      const prepared = prepareSandboxFixture(command, cwd);
      const home = preparedShellCommand(prepared).homePath;
      if (home === undefined) throw new Error("The prepared shell has no private HOME");
      expect(home).not.toBe(hostHome);
      expect(existsSync(home)).toBe(true);

      const result = await spawnWithSandbox(command, cwd, [cwd], 15, prepared, undefined, undefined,
        undefined, undefined, undefined, undefined, undefined, getHostShellExecutionPlan());
      expect(result).toMatchObject({ isError: false, metadata: { sandboxed: true, returncode: 0 } });
      expect(result.output.split(/\r?\n/)).toContain(`HOME=${home}`);
      expect(result.output).toContain("avefixture.repository=disposable-repo");
      expect(result.output).not.toContain("host-only-sentinel");
      expect(existsSync(home)).toBe(false);
    } finally {
      vi.unstubAllEnvs();
      try {
        await resetOsSandbox();
      } finally {
        await cleanupTmpDir(root);
      }
    }
  },
);

it.runIf(POSIX)("starts curl with the configuration home that the isolation set", async (test) => {
  await requireNativeShell(test);
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "avh-")));
  try {
    vi.stubEnv("XDG_CONFIG_HOME", join(cwd, "of-the-host"));
    await initializeRequiredPosixShell({ allowedDomains: [], strictAllowlist: true });
    const run = async (command: string) => {
      const plan = getHostShellExecutionPlan();
      const prepared = prepareShellInvocation({ command, executionCwd: cwd, resolvedCwd: cwd, plan });
      const { HOME = "", XDG_CONFIG_HOME } = preparedShellFacts(prepared).environment;
      expect(XDG_CONFIG_HOME).toBe(join(HOME, "config"));
      return await new BashTool().execute({ command }, {
        cwd, extraAllowedDirectories: [cwd], metadata: {}, hostShellExecutionPlan: plan, preparedShellInvocation: prepared,
      }).finally(() => disposePreparedShellInvocation(prepared));
    };
    const started = await run("curl --version");
    expect(started.output).toMatch(/curl \d/u);
    expect(started.isError).toBe(false);
    expect((await run("XDG_CONFIG_HOME=. curl --version")).output).toContain("transfer configuration environment is unsupported");
  } finally {
    vi.unstubAllEnvs();
    try {
      await resetOsSandbox();
    } finally {
      await cleanupTmpDir(cwd);
    }
  }
}, 60_000);
