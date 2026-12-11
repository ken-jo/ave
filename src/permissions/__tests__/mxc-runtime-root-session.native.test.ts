import { lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { buildNativeShellSupervisor } from "../../__tests__/support/mxc-shell-supervisor-native.js";
import { configureHostResources } from "../../main/host-resources.js";
import { BashTool } from "../../tools/shell-tools.js";
import { startEgressRelayService, stopEgressRelayService } from "../egress-relay/relay.js";
import { AVE_APP_ID, currentMxcRuntimeHost, establishMxcRuntimeRoot, _forgetMxcRuntimeRootForTest } from "../mxc-runtime-root.js";
import { __resetActiveSandboxCapabilityForTest, __resetSandboxRequestedAtBootForTest, setActiveSandboxCapability,
  setContainerShellSubstrate, setShellSandboxRequestedAtBoot } from "../sandbox-capability.js";

const NATIVE = process.platform === "darwin" && process.arch === "arm64";

// The macOS permission job requires its cases: a macOS runner where this cannot run fails here instead of skipping.
if (process.platform === "darwin" && !NATIVE && process.env.AVE_REQUIRE_SANDBOX_CASES === "1") {
  throw new Error("AVE_REQUIRE_SANDBOX_CASES=1 but this macOS host is not Apple silicon");
}
let supervisor: Awaited<ReturnType<typeof buildNativeShellSupervisor>>;
if (NATIVE) {
  beforeAll(async () => { supervisor = await buildNativeShellSupervisor(); });
  afterAll(() => supervisor.dispose());
}

describe.runIf(NATIVE)("a session's container shell calls keep the runtime root", () => {
  let root: string;
  let project: string;
  let cache: string;
  let runtime: string;

  beforeEach(() => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), "sb-")));
    project = join(root, "샘플폴더");
    mkdirSync(project);
    for (const name of ["a.txt", "b.md", "매출.csv"]) writeFileSync(join(project, name), "x,1,2\n");
    mkdirSync(join(root, "home"));
    vi.stubEnv("HOME", join(root, "home"));
    vi.stubEnv("AVE_TEST_SANDBOX_BASE", root);
    cache = currentMxcRuntimeHost().cacheHome;
    runtime = establishMxcRuntimeRoot();
    configureHostResources(supervisor.resources);
    setShellSandboxRequestedAtBoot(true);
    setActiveSandboxCapability({
      kind: "os-sandbox", platform: "darwin", confidence: "verified", reason: "Test relay",
      confines: { filesystem: true, network: true, process: true },
    });
    setContainerShellSubstrate("darwin", { state: "available" });
    startEgressRelayService({ ask: async () => false });
  });

  afterEach(async () => {
    await stopEgressRelayService();
    __resetActiveSandboxCapabilityForTest();
    __resetSandboxRequestedAtBootForTest();
    _forgetMxcRuntimeRootForTest(cache);
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  it("keeps running isolated commands after the account cache is emptied mid-session", async () => {
    const run = async (command: string) => new BashTool().execute({ command }, {
      cwd: project, extraAllowedDirectories: [], metadata: { toolUseId: `seq-${command.length}` } });
    const first = await run("pwd && ls");
    expect(first, String(first.output)).toMatchObject({ isError: false, metadata: { sandboxed: true } });
    // A cache cleaner removes the app's cache directory, runtime root included, while Ave runs.
    rmSync(join(cache, AVE_APP_ID), { recursive: true });
    const second = await run(`mkdir -p "${join(project, "문서")}" && ls`);
    expect(second, String(second.output)).toMatchObject({ isError: false, metadata: { sandboxed: true } });
    expect(String(second.output)).toContain("문서");
    expect(lstatSync(runtime).isDirectory()).toBe(true);
  }, 120_000);

  it("keeps another Ave process's runtime root out of reach, as this process's own is", async () => {
    // Another running instance's root beside this one's, with something of its own inside.
    const sibling = join(dirname(runtime), "0000beef");
    mkdirSync(sibling, { mode: 0o700 });
    writeFileSync(join(sibling, "other-instance.txt"), "the other instance's own");
    // Named literally, the paths are refused at admission, before anything runs.
    const named = await new BashTool().execute({ command: `cat "${join(sibling, "other-instance.txt")}"` }, {
      cwd: project, extraAllowedDirectories: [], metadata: { toolUseId: "sibling-root-named" } });
    expect(named.isError).toBe(true);
    expect(String(named.output)).not.toContain("the other instance's own");
    expect(named.metadata).not.toMatchObject({ sandboxed: true });
    // Reached from a script the command runs, which the path policy does not read, the sandbox refuses them.
    writeFileSync(join(project, "probe.sh"), `cat "${join(sibling, "other-instance.txt")}"\nls "${dirname(runtime)}"\n`);
    const result = await new BashTool().execute({ command: "sh probe.sh" }, {
      cwd: project, extraAllowedDirectories: [], metadata: { toolUseId: "sibling-root" } });
    expect(result.metadata, String(result.output)).toMatchObject({ sandboxed: true });
    const output = String(result.output);
    expect(output).not.toContain("the other instance's own");
    // Neither the file nor the directory listing every instance's root is readable.
    expect(output).toMatch(/cat: .*other-instance\.txt: Operation not permitted/u);
    expect(output).toMatch(/ls: .*mxc-runtime: Operation not permitted/u);
  }, 120_000);

  it("refuses to start a command in another Ave process's runtime root", async () => {
    const sibling = join(dirname(runtime), "0000beef");
    mkdirSync(sibling, { mode: 0o700 });
    const result = await new BashTool().execute({ command: "pwd" }, {
      cwd: sibling, extraAllowedDirectories: [sibling], metadata: { toolUseId: "sibling-cwd" } });
    expect(result, String(result.output)).toMatchObject({ isError: true });
    expect(String(result.output)).not.toContain(`${sibling}\n`);
  }, 120_000);
});
