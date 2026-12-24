import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { beforeEach, expect, it, vi } from "vitest";
import { gitProbeChild } from "../../__tests__/support/git-probe-child.js";
import { systemProcessProbe } from "../../__tests__/support/test-run-dirs.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { withSourceHostResources } from "../../__tests__/support/source-host-resources.js";
import { holdSandboxGitWrites } from "../host-git.js";
import { runGitProbeAsync, runGitProbeSync, runWorkspaceGitProbe } from "../host-git-probe.js";

vi.mock("../sync-process.js", async () => (await import("../../__tests__/support/node-sync-process.js")).nodeSyncProcess());
vi.mock("node:child_process", async (importOriginal) => ({
  ...await importOriginal<typeof import("node:child_process")>(),
  execFileSync: vi.fn(),
  spawn: vi.fn(),
}));

const { TEST_DEADLINE_MS } = vi.hoisted(() => ({ TEST_DEADLINE_MS: 1_500 }));
vi.mock("../tool-timeout-policy.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../tool-timeout-policy.js")>();
  return { ...original, TOOL_TIMEOUT_POLICY: { ...original.TOOL_TIMEOUT_POLICY, projectGitQueryMs: TEST_DEADLINE_MS } };
});

beforeEach(() => vi.resetAllMocks());
withSourceHostResources();

it("does not start a repository probe while sandbox writes hold its workspace", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "git-probe-workspace-"));
  const release = holdSandboxGitWrites([cwd]);
  try {
    await expect(runWorkspaceGitProbe("git", ["rev-parse", "HEAD"], cwd, {})).resolves.toEqual({ stdout: "" });
    expect(spawn).not.toHaveBeenCalled();
  } finally {
    release();
    await cleanupTmpDir(cwd);
  }
});

it("checks the repository hold when a config probe starts outside the workspace", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "git-probe-workspace-"));
  const release = holdSandboxGitWrites([workspace]);
  const args = ["config", "--file", join(workspace, ".git", "config"), "--list"];
  const options = { cwd: tmpdir(), workspace, env: { GIT_CONFIG_NOSYSTEM: "1" } };
  try {
    await expect(runGitProbeAsync("git", args, options)).resolves.toEqual({ stdout: "" });
    expect(spawn).not.toHaveBeenCalled();

    release();
    vi.mocked(spawn).mockImplementationOnce(() => gitProbeChild(complete => complete("core.bare=false")));
    await expect(runGitProbeAsync("git", args, options)).resolves.toEqual({ stdout: "core.bare=false", exitCode: 0 });
    expect(spawn).toHaveBeenCalledWith("git", args, expect.objectContaining({
      cwd: options.cwd, env: options.env, shell: false,
    }));
  } finally {
    release();
    await cleanupTmpDir(workspace);
  }
});

it("discards stderr independently of the synchronous stdout limit", () => {
  vi.mocked(execFileSync).mockReturnValue("git version 2.56.0");
  expect(runGitProbeSync("git", ["--version"], {})).toEqual({ stdout: "git version 2.56.0", exitCode: 0 });
  expect(execFileSync).toHaveBeenCalledWith("git", ["--version"], expect.objectContaining({
    stdio: ["ignore", "pipe", "ignore"],
    maxBuffer: 4096,
  }));
  vi.mocked(execFileSync).mockImplementation(() => { throw Object.assign(new Error("unknown option"), { status: 129 }); });
  expect(runGitProbeSync("git", ["--version"], {})).toEqual({ stdout: "", exitCode: 129 });
});

it("discards stderr while asynchronously reading stdout and preserving the exit status", async () => {
  vi.mocked(spawn).mockImplementationOnce(() => gitProbeChild((complete) => complete("git version 2.56.0")))
    .mockImplementationOnce(() => gitProbeChild((complete) => complete("", 129)));
  await expect(runGitProbeAsync("git", ["--version"], {})).resolves.toEqual({ stdout: "git version 2.56.0", exitCode: 0 });
  expect(spawn).toHaveBeenCalledWith("git", ["--version"], expect.objectContaining({
    stdio: ["ignore", "pipe", "ignore"],
  }));
  await expect(runGitProbeAsync("git", ["--version"], {})).resolves.toEqual({ stdout: "", exitCode: 129 });
});

it("captures the ownership diagnostic when stderr is requested", async () => {
  const stderr = new PassThrough();
  vi.mocked(spawn).mockReturnValue(Object.assign(gitProbeChild(complete => {
    stderr.end("fatal: detected dubious ownership in repository at fixture");
    complete("", 128);
  }), { stderr }));
  await expect(runGitProbeAsync("git", ["rev-parse"], { captureStderr: true })).resolves.toEqual({
    stdout: "", stderr: "fatal: detected dubious ownership in repository at fixture", exitCode: 128,
  });
  expect(spawn).toHaveBeenCalledWith("git", ["rev-parse"], expect.objectContaining({ stdio: ["ignore", "pipe", "pipe"] }));
});

it("rejects an asynchronous probe with oversized stdout", async () => {
  vi.mocked(spawn).mockImplementation(() => gitProbeChild((complete) => complete("x".repeat(4097))));
  await expect(runGitProbeAsync("git", ["--version"], {})).resolves.toEqual({ stdout: "" });
});

it("keeps handling errors after the asynchronous probe has settled", async () => {
  const child = gitProbeChild(() => {});
  vi.mocked(spawn).mockReturnValue(child);
  const probe = runGitProbeAsync("git", ["--version"], {});
  child.emit("error", new Error("spawn failed"));
  expect(() => child.emit("error", new Error("late failure"))).not.toThrow();
  await expect(probe).resolves.toEqual({ stdout: "" });
});

const HELD_HELPER = `
const { spawn } = require("node:child_process");
const { writeFileSync } = require("node:fs");
const [mode, pidFile] = process.argv.slice(2);
const helper = spawn(process.execPath, ["-e", "setTimeout(() => {}, 15000)"], { detached: true, stdio: ["ignore", "inherit", "ignore"], windowsHide: true });
writeFileSync(pidFile, String(helper.pid));
if (mode === "overflow") process.stdout.write("x".repeat(5000));
if (mode !== "exit") setInterval(() => {}, 15000);
`;

function readPid(pidFile: string): number {
  try {
    return Number(readFileSync(pidFile, "utf8")) || 0;
  } catch {
    return 0;
  }
}

// Holds spawn until the helper pid exists, so the probe deadline never races the wrapper's cold start.
function waitForPidSync(pidFile: string): void {
  const until = Date.now() + 5_000;
  while (readPid(pidFile) === 0 && Date.now() < until) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
  }
}

// Only the Windows tree kill reaches a helper, and only while its wrapper still runs: an orphan has no ancestry left to walk.
const treeKill = process.platform === "win32";
it.each([
  { mode: "running", reaped: treeKill },
  { mode: "overflow", reaped: treeKill },
  { mode: "exit", reaped: false },
])("settles as unavailable when a helper holds stdout open ($mode)", async ({ mode, reaped }) => {
  const actual = await vi.importActual<typeof import("node:child_process")>("node:child_process");
  const fixture = mkdtempSync(join(tmpdir(), "ave-held-probe-"));
  const pidFile = join(fixture, "helper.pid");
  const wrapper = join(fixture, "wrapper.cjs");
  vi.mocked(spawn).mockImplementation(((command: string, args: string[], options: object) => {
    const child = actual.spawn(command, args, options);
    if (args[0] === wrapper) waitForPidSync(pidFile);
    return child;
  }) as typeof spawn);
  let helperPid = 0;
  try {
    writeFileSync(wrapper, HELD_HELPER);
    const probe = runGitProbeAsync(process.execPath, [wrapper, mode, pidFile], {});
    const startedAt = Date.now();
    await expect(probe).resolves.toEqual({ stdout: "" });
    expect(Date.now() - startedAt).toBeLessThan(mode === "overflow" ? TEST_DEADLINE_MS : TEST_DEADLINE_MS + 1_000);
    helperPid = readPid(pidFile);
    expect(helperPid).toBeGreaterThan(0);
    if (reaped) await vi.waitFor(() => expect(systemProcessProbe.exists(helperPid)).toBe(false), { timeout: 5_000, interval: 50 });
  } finally {
    helperPid = readPid(pidFile);
    if (helperPid > 0 && systemProcessProbe.exists(helperPid)) process.kill(helperPid, "SIGKILL");
    await cleanupTmpDir(fixture);
  }
}, TEST_DEADLINE_MS + 8_000);
