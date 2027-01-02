import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash, randomInt, randomUUID } from "node:crypto";
import { createServer as createHttpServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { connect, createServer, type Server } from "node:net";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { Writable } from "node:stream";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { authorizeNativeFixtureGrant, authorizeNativeFixtureRelease, buildNativeShellSupervisor } from "../../__tests__/support/mxc-shell-supervisor-native.js";
import { recoverBackgroundShellTranscripts } from "../../boot/steps/sandbox-init.js";
import { setAppShutdownStarted } from "../../main/app-state.js";
import { SessionRepository } from "../../memory/session-repository.js";
import { configureHostResources } from "../../main/host-resources.js";
import { __resetManagedChildProcessesForTest, forceKillAndDrainManagedChildProcesses, forceKillManagedChildProcesses,
  sealManagedChildProcessAdmission, trackManagedChildProcess } from "../../main/managed-child-processes.js";
import { TOOL_TIMEOUT_POLICY } from "../../shared/tool-timeout-policy.js";
import * as verifiedExecutable from "../../shared/verified-executable.js";
import { createContainedShellLifecycle } from "../../tools/contained-shell-lifecycle.js";
import { prepareMxcPosixShellLaunch } from "../../tools/mxc-posix-shell-launch.js";
import { quoteSandboxWrappedWord as quote } from "../sandbox-wrapped-command.js";
import { t } from "../../i18n/index.js";
import { reserveTailnetListenerPort } from "../../shared/tailnet-listener-port.js";
import { BashTool, backgroundShellManager, createBashKillTool, createBashOutputTool, endShellSession } from "../../tools/shell-tools.js";
import { resolveTrustedPowerShellExecutable } from "../../shared/powershell-executable.js";
import { liveEgressInvocationCount, openEgressInvocation } from "../egress-invocations.js";
import { _setListenerQuarantineForTest, InvocationProxySocketLimitError, MAX_RETAINABLE_PROXY_SOCKETS, openInvocationProxyListener, type InvocationProxyListener } from "../egress-invocation-listener.js";
import { startEgressRelayService, stopEgressRelayService, type EgressRelayServiceOptions } from "../egress-relay/relay.js";
import { configureEnclosingRepository } from "../enclosing-repository-discovery.js";
import { currentMxcRuntimeHost, establishMxcRuntimeRoot, _forgetMxcRuntimeRootForTest } from "../mxc-runtime-root.js";
import { __resetActiveSandboxCapabilityForTest, __resetSandboxRequestedAtBootForTest, getHostShellExecutionPlan, setActiveSandboxCapability,
  setContainerShellSubstrate, setShellSandboxRequestedAtBoot } from "../sandbox-capability.js";
import pins from "../mxc-launcher-pins.json" with { type: "json" };
import { _runSeatbeltCanaryForTest, buildSeatbeltShellRequest, detectHostMxcMacShellSupport } from "../mxc-macos.js";
import { configureSeatbeltLocalPorts } from "../seatbelt-local-ports.js";
import { escapeSeatbeltRegex } from "../macos-sandbox-wrap.js";
import { rawIpProbeShellLines } from "../mxc-macos-raw-ip.js";
import { posixPolicyLookups } from "../mxc-posix.js";
import { _mxcShellStandbyPidForTest, dropMxcShellStandbys, mxcShellSupervisorLocation, stageMxcShellRequest, startMxcShellSupervisor } from "../mxc-shell-supervisor-client.js";
import { buildPolicyModel, policyFloorRow, policyGrantRow, type PolicyModel } from "../policy-model.js";
import { getBuiltinShellReadPolicy, getProtectedReadDenyFloor } from "../os-sandbox.js";
import { createAveHomeBoundarySnapshot } from "../ave-home-boundary-snapshot.js";
import { holdJobShellToFolder } from "../own-computer-job-shell.js";
import { endUnattendedStage, registerUnattendedStage } from "../unattended-lane-registry.js";
import { deriveSandboxWritePaths } from "../sandbox-write-jail.js";
import { emptyStageEnvelope } from "../../work-board/workflow/__tests__/stage-fixtures.js";
import { shellPolicyModel } from "../../tools/mxc-shell-launch.js";

const NATIVE = process.platform === "darwin" && process.arch === "arm64";
// One CLI start of the thirty-grant profile takes about 10 s on an M-series Mac and more than 12 s on the macos-15
// runner, almost all of it libsandbox compiling the profile. The bound leaves room for the slower runner.
const LAUNCHER_START_TIMEOUT_MS = 60_000;
// Thirty nested grants take 25 to 45 seconds per start on the macOS runners, and close to a minute on a slow one.
const NESTED_GRANTS_START_TIMEOUT_MS = 2 * LAUNCHER_START_TIMEOUT_MS;
// The macOS permission job requires its cases: a macOS runner this suite cannot use fails here instead of skipping all of them.
if (process.platform === "darwin" && !NATIVE && process.env.AVE_REQUIRE_SANDBOX_CASES === "1") {
  throw new Error(`AVE_REQUIRE_SANDBOX_CASES=1 but this macOS host is ${process.arch}: the container boundary suite runs only on arm64`);
}
let supervisor: Awaited<ReturnType<typeof buildNativeShellSupervisor>>;

if (NATIVE) {
  beforeAll(async () => { supervisor = await buildNativeShellSupervisor(); });
  afterAll(() => supervisor.dispose());
}

// Five process kinds the backend must reap: the shell, a background child, a separate-session writer that keeps the
// inherited stdout open, a double-fork daemon reparented to launchd, and a nohup loop. Each records its pid and ticks.
const DETACH_KINDS = ["shell", "child", "setsid", "daemon", "nohup"] as const;
const DETACH_WORKLOAD = [
  "echo $$ > shell.pid",
  "/bin/sleep 47 & echo $! > child.pid",
  `/usr/bin/perl -MPOSIX -e 'POSIX::setsid(); open(F,">setsid.pid"); print F $$; close F; $|=1; while(1){ open(T,">>tick-setsid"); print T "t\\n"; close T; print "tick\\n"; select(undef,undef,undef,0.1);}' &`,
  `/usr/bin/perl -MPOSIX -e 'exit if fork; POSIX::setsid(); exit if fork; open(F,">daemon.pid"); print F $$; close F; while(1){ open(T,">>tick-daemon"); print T "t\\n"; close T; select(undef,undef,undef,0.1);}'`,
  "/usr/bin/nohup /bin/sh -c 'echo $$ > nohup.pid; while :; do echo t >> tick-nohup; /bin/sleep 0.1; done' >/dev/null 2>&1 &",
  "/bin/sleep 47",
].join("\n");
const DETACH_TICKS = ["tick-setsid", "tick-daemon", "tick-nohup"];
// A respawner that forks, leaves and starts a new session every 5 ms.
const RESPAWN_WORKLOAD = [
  "echo $$ > shell.pid",
  `/usr/bin/perl -MPOSIX -e 'while(1){ my $p=fork; if($p){ exit; } POSIX::setsid(); open(F,">hop.pid"); print F $$; close F; open(T,">>tick-hop"); print T "t\\n"; close T; select(undef,undef,undef,0.005);}' &`,
  "/bin/sleep 47",
].join("\n");

/** The pids among `pids` that `ps` lists as running. */
function livePids(pids: readonly number[]): number[] {
  const listed = spawnSync("/bin/ps", ["-o", "pid=", "-p", pids.join(",")], { encoding: "utf8" });
  return listed.stdout.split("\n").map(line => Number(line.trim())).filter(pid => pids.includes(pid));
}

// A shell start takes about 1.4 s through BashTool on an M-series Mac and about 5 s on the macos-15 runner, which
// missed a 5 s wait once (2026-11-28). The wait only bounds how long a start may take; what it then checks is unchanged.
const PID_FILE_WAIT_MS = 20_000;

/** Waits for every `<name>.pid` in `dir`, filling `pids` as each appears so a caller can reap a partial start. */
async function recordedPids<Name extends string>(
  dir: string, names: readonly Name[], pids = {} as Record<Name, number>,
): Promise<Record<Name, number>> {
  await vi.waitFor(() => {
    for (const name of names) {
      const file = join(dir, `${name}.pid`);
      const pid = existsSync(file) ? Number(readFileSync(file, "utf8").trim()) : NaN;
      expect(pid, name).toBeGreaterThan(1);
      pids[name] = pid;
    }
  }, { interval: 20, timeout: PID_FILE_WAIT_MS });
  return pids;
}

function tickSizes(dir: string, ticks: readonly string[]): number[] {
  return ticks.map(name => statSync(join(dir, name), { throwIfNoEntry: false })?.size ?? 0);
}

/** Every recorded pid is gone and no tick file grows afterwards. */
async function expectReaped(dir: string, pids: Readonly<Record<string, number>>, ticks: readonly string[]): Promise<void> {
  expect(livePids(Object.values(pids)), JSON.stringify(pids)).toEqual([]);
  const before = tickSizes(dir, ticks);
  await new Promise(resolve => setTimeout(resolve, 400));
  expect(tickSizes(dir, ticks)).toEqual(before);
}

/** Test cleanup only: stop pids this test recorded, after its assertions. Ave itself signals none of them. */
function reapRecorded(pids: Readonly<Record<string, number>>): void {
  for (const pid of livePids(Object.values(pids))) {
    try { process.kill(pid, "SIGKILL"); } catch { /* exited between listing and kill */ }
  }
}

/** The cwd identity a hand-built start frame carries, as staging records it. */
function cwdIdentityOf(path: string) {
  const stats = statSync(path, { bigint: true });
  return { realpath: path, dev: String(stats.dev), ino: String(stats.ino) };
}

async function collectShell(launch: ReturnType<Awaited<ReturnType<typeof prepareMxcPosixShellLaunch>>["start"]>) {
  let stdout = "";
  let stderr = "";
  launch.child.stdout.setEncoding("utf8").on("data", (data: string) => { stdout += data; });
  launch.child.stderr.setEncoding("utf8").on("data", (data: string) => { stderr += data; });
  return { ...await launch.completion, stdout, stderr };
}

describe.runIf(NATIVE)("native macOS shell boundary", () => {
  let root: string;
  let work: string;

  beforeEach(() => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), "sb-")));
    work = join(root, "work");
    mkdirSync(work);
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  async function launch(commandLine: string, timeoutMs: number, model: PolicyModel, cwd = work, location = supervisor.location,
    authorize?: (grant: () => boolean) => Promise<boolean>) {
    const { request } = buildSeatbeltShellRequest({
      model, cwd, commandLine, timeoutMs, lookups: posixPolicyLookups(root, true),
      env: { HOME: root, PATH: "/usr/bin:/bin" }, proxyUrl: "http://127.0.0.1:1",
    });
    const requestDirectory = mkdtempSync(join(root, "request-"));
    const staged = await stageMxcShellRequest(join(requestDirectory, "request.json"), request);
    return collectShell(startMxcShellSupervisor(staged, timeoutMs, undefined, () => {},
      "test:boundary-shell", location, authorize));
  }

  const POWERSHELL = resolveTrustedPowerShellExecutable()?.executable;
  const cwdSwapModel = () => buildPolicyModel({
    floors: [], userGrants: [], extensionManifests: [],
    launchGrants: [
      policyGrantRow(root, "ro", "launch-grant", true), policyGrantRow(work, "rw", "launch-grant", true),
      ...(POWERSHELL === undefined ? [] : [policyGrantRow(dirname(realpathSync.native(POWERSHELL)), "ro", "launch-grant", true)]),
    ],
  });
  const bashMarker = "exec /bin/bash -c 'echo ran > marker'";

  it("enforces unattended home, workspace, credential and egress boundaries in the container", async () => {
    const sessionId = "native-unattended";
    const home = join(root, "home");
    const references = join(home, "references");
    const toolchain = join(home, "toolchain", "bin");
    const gitSystem = join(root, "system-gitconfig");
    for (const folder of [references, toolchain]) mkdirSync(folder, { recursive: true });
    writeFileSync(join(home, "private"), "private fixture");
    writeFileSync(join(references, "input"), "declared");
    writeFileSync(join(toolchain, "control"), "toolchain");
    writeFileSync(gitSystem, '[credential]\n  helper = "!f() { echo username=fixture; echo password=fixture; }; f"\n');
    const gitProbe = `printf 'protocol=https\\nhost=fixture.invalid\\n\\n' | GIT_TERMINAL_PROMPT=0 GIT_CONFIG_NOSYSTEM=0 GIT_CONFIG_SYSTEM=${quote(gitSystem)} /usr/bin/git credential fill`;
    expect(execFileSync("/bin/bash", ["-c", gitProbe], { cwd: work, env: { PATH: "/usr/bin:/bin", HOME: home } }).toString()).toContain("username=fixture");
    vi.stubEnv("HOME", home);
    vi.stubEnv("GIT_CONFIG_SYSTEM", gitSystem);
    const server = createServer(socket => socket.destroy());
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      if (address === null || typeof address === "string") throw new Error("Expected a local test listener");
      registerUnattendedStage(sessionId, {
        runKey: "run", stageId: "stage", workspaceRoot: work,
        envelope: {
          tools: [], readRoots: [references], writePaths: [], commands: [], network: [], mcpReadOnlyTools: [],
          mcpGenerationTools: [], pluginGenerationTools: [], outputs: [], budget: { rounds: 1, minutes: 1, costUsd: 0 },
        },
        isolation: { proven: true, profile: {
          readDenyRoots: [home], readRoots: [work, references, toolchain], writeRoots: [work], toolchainReadRoots: [toolchain],
        } },
      });
      const read = getBuiltinShellReadPolicy([work], home, undefined, createAveHomeBoundarySnapshot(sessionId), "mxc");
      const result = await launch([
        'echo workspace > marker && test "$(cat marker)" = workspace || exit 11',
        `test "$(cat ${quote(join(references, "input"))})" = declared || exit 12`,
        `test "$(cat ${quote(join(toolchain, "control"))})" = toolchain || exit 13`,
        `if cat ${quote(join(home, "private"))}; then exit 14; fi`,
        `if echo widened > ${quote(join(toolchain, "widened"))}; then exit 15; fi`,
        'test -z "$SSH_AUTH_SOCK" || exit 16',
        `if /usr/bin/nc -z -w 1 127.0.0.1 ${address.port}; then exit 17; fi`,
        'if /usr/bin/security list-keychains >/dev/null 2>&1; then exit 18; fi',
        `if ${gitProbe} >/dev/null 2>&1; then exit 19; fi`,
      ].join("\n"), 20_000, shellPolicyModel({
        allowRead: [root, ...read.allowRead], allowWrite: deriveSandboxWritePaths({ allowedDirectories: [root] }, sessionId),
        denyRead: read.denyRead, denyWrite: [], floorPierces: read.floorPierces, protectedFloor: getProtectedReadDenyFloor(),
      }));
      expect(result, JSON.stringify(result)).toMatchObject({ code: 0, rejected: false, cleanupUnverified: false });
    } finally {
      endUnattendedStage(sessionId);
      vi.unstubAllEnvs();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  }, LAUNCHER_START_TIMEOUT_MS);
  const powerShellMarker = () => `exec ${quote(POWERSHELL ?? "")} -NoProfile -NonInteractive -Command 'Set-Content -LiteralPath marker -Value ran'`;

  /** Replace the working directory after the supervisor's last check and before the child's, then run the marker. */
  async function swapBeforeChild(commandLine: string, mode: "same-path" | "link" | "link-to-moved") {
    const cwd = join(work, "cwd");
    const elsewhere = join(work, "elsewhere");
    mkdirSync(cwd);
    mkdirSync(elsewhere);
    // link-to-moved keeps the inode: the link reaches the original directory at its new path, so only the path differs.
    writeFileSync(join(work, "swap-mode"), mode === "same-path" ? "same-path" : `link:${mode === "link" ? elsewhere : `${cwd}-moved`}`);
    const result = await launch(commandLine, 20_000, cwdSwapModel(), cwd, supervisor.swapCwdLocation);
    expect(existsSync(`${cwd}-moved`), "the swap ran").toBe(true);
    for (const directory of [cwd, `${cwd}-moved`, elsewhere]) expect(existsSync(join(directory, "marker"))).toBe(false);
    return result;
  }

  it.each(["same-path", "link", "link-to-moved"] as const)("refuses Bash before its marker runs when the cwd is replaced (%s) after the supervisor's check", async (mode) => {
    const result = await swapBeforeChild(bashMarker, mode);
    expect(result).toMatchObject({ rejected: true, cleanupUnverified: false, failure: { code: "cwd-changed" } });
  });

  it.skipIf(POWERSHELL === undefined).each(["same-path", "link", "link-to-moved"] as const)(
    "refuses PowerShell before its marker runs when the cwd is replaced (%s) after the supervisor's check (skipped where no trusted pwsh is installed)",
    async (mode) => {
      const result = await swapBeforeChild(powerShellMarker(), mode);
      expect(result).toMatchObject({ rejected: true, cleanupUnverified: false, failure: { code: "cwd-changed" } });
    });

  it("keeps the real workload blocked before user code when the host withholds its grant on a stable cwd", async () => {
    const authorize = vi.fn((_grant: () => boolean) => Promise.resolve(false));
    const result = await launch(bashMarker, 20_000, cwdSwapModel(), work, supervisor.location, authorize);
    expect(authorize).toHaveBeenCalledOnce();
    expect(result).toMatchObject({ rejected: true, grantWithheld: true, cleanupUnverified: false });
    expect(existsSync(join(work, "marker"))).toBe(false);
  });

  it("keeps a stable cwd's own exit 197 an ordinary exit", async () => {
    const result = await launch("exec /bin/bash -c 'echo ran > marker; exit 197'", 20_000, cwdSwapModel());
    expect(result).toMatchObject({ code: 197, rejected: false, cleanupUnverified: false });
    expect(result).not.toHaveProperty("failure");
    expect(readFileSync(join(work, "marker"), "utf8")).toBe("ran\n");
    const next = await launch("exit 197", 20_000, cwdSwapModel());
    expect(next).toMatchObject({ code: 197, rejected: false, cleanupUnverified: false });
    expect(next).not.toHaveProperty("failure");
    if (POWERSHELL !== undefined) {
      const pwsh = await launch(`exec ${quote(POWERSHELL)} -NoProfile -NonInteractive -Command 'exit 197'`, 20_000, cwdSwapModel());
      expect(pwsh).toMatchObject({ code: 197, rejected: false, cleanupUnverified: false });
    }
  });

  it("carves around a denied sibling and refuses protected moves and new pattern matches", async () => {
    const vault = join(root, "vault");
    const open = join(vault, "open");
    const secret = join(vault, "secret");
    const protectedParent = join(work, "control");
    const protectedChild = join(protectedParent, "locked");
    mkdirSync(protectedChild, { recursive: true });
    mkdirSync(open, { recursive: true });
    writeFileSync(join(open, "control"), "readable");
    writeFileSync(secret, "private fixture");
    const model = buildPolicyModel({
      userGrants: [], extensionManifests: [],
      floors: [
        policyFloorRow(vault, "denied", "read-boundary", true),
        policyFloorRow(protectedChild, "ro", "protected-name", true),
        policyFloorRow(`${work}/**/*.locked`, "ro", "protected-name", false),
      ],
      launchGrants: [
        policyGrantRow(root, "ro", "launch-grant", true),
        policyGrantRow(work, "rw", "launch-grant", true),
        policyGrantRow(open, "ro", "launch-grant", true),
      ],
    });
    const result = await launch([
      `test "$(cat '${open}/control')" = readable || exit 11`,
      `if cat '${secret}'; then exit 12; fi`,
      `if stat '${secret}'; then exit 16; fi`,
      "mkdir ordinary && echo ok > ordinary/good || exit 13",
      "if (echo denied > ordinary/new.locked); then exit 14; fi",
      "if mv control renamed; then exit 15; fi",
    ].join("\n"), 3_000, model);
    expect(result.code, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).not.toContain("private fixture");
    expect(existsSync(protectedChild)).toBe(true);
    expect(existsSync(join(work, "ordinary", "new.locked"))).toBe(false);
    expect(readFileSync(join(work, "ordinary", "good"), "utf8").trim()).toBe("ok");
  });

  it("keeps both admitted children readable through nested carves and both denied scopes closed", async () => {
    const outer = join(work, "outer");
    const project = join(outer, "project");
    const inner = join(project, "inner");
    const child = join(inner, "child");
    mkdirSync(child, { recursive: true });
    for (const dir of [outer, project, inner, child]) writeFileSync(join(dir, "file"), "fixture");

    const model = buildPolicyModel({
      floors: [outer, inner].map(dir => policyFloorRow(dir, "denied", "read-boundary", true)),
      launchGrants: [work, project, child].map(dir => policyGrantRow(dir, "ro", "launch-grant", true)),
      userGrants: [], extensionManifests: [],
    });
    const result = await launch([
      `cat '${project}/file' || exit 11`,
      `cat '${child}/file' || exit 12`,
      `if cat '${outer}/file'; then exit 13; fi`,
      `if cat '${inner}/file'; then exit 14; fi`,
    ].join("\n"), 3_000, model);
    expect(result.code, result.stdout + result.stderr).toBe(0);
  });

  it("reaps the shell, a background child and a setsid descendant on the backend timeout under an override", async () => {
    const model = buildPolicyModel({
      floors: [], userGrants: [], extensionManifests: [],
      launchGrants: [policyGrantRow(work, "rw", "launch-grant", true)],
    });
    const result = await launch([
      "echo $$ > shell.pid",
      "sleep 8 & echo $! > child.pid",
      `/usr/bin/perl -MPOSIX -e 'POSIX::setsid() >= 0 or die $!; open(my $pid, ">", "detached.pid") or die $!; print $pid $$; close($pid); sleep 8' &`,
      "wait",
    ].join("\n"), 1_200, model);
    expect(result).toMatchObject({ timedOut: true, cleanupUnverified: false });
    for (const name of ["shell", "child", "detached"]) {
      const pid = Number(readFileSync(join(work, `${name}.pid`), "utf8").trim());
      expect(pid).toBeGreaterThan(1);
      expect(() => process.kill(pid, 0), name).toThrow(expect.objectContaining({ code: "ESRCH" }));
    }
  });

  it("proves the boot canary through the installed sandbox library, measures raw IP in it and cleans its staging", async () => {
    const result = await _runSeatbeltCanaryForTest(supervisor.location, root);
    // The control passed with the nonce on both sides and T4 was refused by Seatbelt itself. With no IPv6 route the
    // profile's default deny stands in for T6; the evidence kind records which this host gave.
    expect(result).toMatchObject({ verdict: "available", rawIpProbe: { rawIp: "blocked", reachableTargets: [], udpArrival: "absent" } });
    expect(["measured", "structural"]).toContain((result as { rawIpProbe: { evidenceKind: string } }).rawIpProbe.evidenceKind);
    expect(readdirSync(root)).toEqual(["work"]);
  }, 30_000);

  it("names the host-side targets that saw an open network when the profile lets them through", async () => {
    // Aimed at loopback, the closed TCP port and the UDP listener are the only addresses the edit opens. Every other
    // availability check still holds, the documentation addresses stay denied, and the run is the same on any network.
    const result = await _runSeatbeltCanaryForTest(supervisor.location, root, undefined, {
      hostAddress: "127.0.0.1",
      editProfile: (profile, ports) => {
        if (ports === undefined) throw new Error("Expected the host-side targets to bind on loopback");
        return `${profile}\n(allow network-outbound (remote ip "localhost:${ports.tl}") (remote ip "localhost:${ports.udp}"))`;
      },
    });
    // The closed port answers with ECONNREFUSED, so a packet reached a peer, and the UDP nonce arrives.
    expect(result).toEqual({
      verdict: "available",
      rawIpProbe: { rawIp: "unknown", reason: "raw-ip-reachable", reachableTargets: ["tl", "udp"], udpArrival: "arrived" },
    });
  }, 30_000);

  it.each([
    ["returns", "/usr/bin/true", false],
    ["stalls past the watchdog", "/bin/sleep 30", true],
  ])("leaves no raw-IP watchdog process behind when the prober %s", (_name, prober, cutOff) => {
    // Run on the host, outside any container, so no container teardown can reap what the lines leave behind.
    const watchdogSeconds = cutOff ? `0.${String(randomInt(300_000, 400_000))}` : `13.${String(randomInt(100_000, 1_000_000))}`;
    const marker = join(root, "probe.out");
    const lines = rawIpProbeShellLines({ prober, output: marker, watchdogSeconds });
    const started = Date.now();
    const status = spawnSync("/bin/sh", ["-c", [...lines, 'echo "done $?"'].join("\n")], { encoding: "utf8", timeout: 10_000 });
    expect(status.stdout.trim()).toMatch(/^done \d+$/u);
    expect(Date.now() - started).toBeLessThan(5_000);
    spawnSync("/bin/sleep", ["0.2"]);
    const processes = execFileSync("/bin/ps", ["-axww", "-o", "pid=,command="], { encoding: "utf8" });
    expect(processes.split("\n").filter(line => line.includes(watchdogSeconds))).toEqual([]);
  });

  it("leaves no raw-IP watchdog running once the canary has returned", async () => {
    // A delay no other run uses marks this run's watchdog in the host's process table.
    const watchdogSeconds = `13.${String(randomInt(100_000, 1_000_000))}`;
    const result = await _runSeatbeltCanaryForTest(supervisor.location, root, undefined, { watchdogSeconds });
    expect(result.verdict).toBe("available");
    const processes = execFileSync("/bin/ps", ["-axww", "-o", "pid=,command="], { encoding: "utf8" });
    expect(processes.split("\n").filter(line => line.includes(watchdogSeconds))).toEqual([]);
  }, 30_000);

  it("keeps the shell container available and the raw-IP verdict unknown when the host-side targets cannot bind", async () => {
    // 192.0.2.1 is no address of this host, so both the closed TCP port and the UDP listener fail to bind there
    // (EADDRNOTAVAIL). That is missing evidence about raw IP, never a reason the shell container is unavailable.
    const result = await _runSeatbeltCanaryForTest(supervisor.location, root, undefined, { hostAddress: "192.0.2.1" });
    expect(result).toEqual({
      verdict: "available", rawIpProbe: { rawIp: "unknown", reason: "no-evidence", reachableTargets: [], udpArrival: "unmeasured" },
    });
    expect(readdirSync(root)).toEqual(["work"]);
  }, 30_000);

  it.each([
    ["prints nothing", "exit 0;"],
    ["dies before any line", "die 'prober unavailable';"],
    ["stalls past its budget", "select(undef, undef, undef, 30);"],
  ])("keeps the shell container available with an unknown raw-IP verdict when the prober %s", async (_name, prober) => {
    const result = await _runSeatbeltCanaryForTest(supervisor.location, root, undefined, { prober });
    expect(result).toEqual({ verdict: "available", rawIpProbe: { rawIp: "unknown", reason: "no-evidence", reachableTargets: [], udpArrival: "unmeasured" } });
    expect(readdirSync(root)).toEqual(["work"]);
  }, 30_000);

  it("cleans the canary staging when boot is cancelled", async () => {
    const controller = new AbortController();
    const reason = new Error("Canary cancelled");
    const outcome = _runSeatbeltCanaryForTest(supervisor.location, root, controller.signal);
    const observed = expect(outcome).rejects.toBe(reason);
    await vi.waitFor(() => {
      const directory = readdirSync(root).find(name => name.startsWith("p-"));
      expect(directory && existsSync(join(root, directory, "canary.json"))).toBe(true);
    }, { interval: 1, timeout: 2_000 });
    controller.abort(reason);
    await observed;
    expect(readdirSync(root)).toEqual(["work"]);
  });
});

// Change this receipt only after verifying the native boundary against the new library.
const VERIFIED_LIBRARY = "0aa11edcf0cfc02f03f95516818fd78e7c461c41799e32b89fd177267f88e338";
it("requires new macOS boundary evidence when the sandbox library pin changes", () => {
  expect(pins.targets["darwin-arm64"].library.sha256).toBe(VERIFIED_LIBRARY);
});

describe.runIf(NATIVE)("native product shell launch", () => {
  let root: string;
  let project: string;
  let home: string;
  let runtime: string;
  let cache: string;
  let leases: ReturnType<typeof createContainedShellLifecycle>[];
  let listeners: Server[];

  beforeEach(() => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), "sb-")));
    project = join(root, "work");
    home = join(root, "home");
    mkdirSync(project);
    mkdirSync(home);
    vi.stubEnv("HOME", home);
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
    leases = [];
    listeners = [];
  });

  afterEach(async () => {
    await Promise.all(leases.map(lease => lease.dispose()));
    await stopEgressRelayService();
    for (const listener of listeners) listener.close();
    __resetActiveSandboxCapabilityForTest();
    __resetSandboxRequestedAtBootForTest();
    _forgetMxcRuntimeRootForTest(cache);
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  async function prepare(commandLine: string, options: {
    allowRead?: string[];
    allowWrite?: string[];
    denyRead?: string[];
    env?: Record<string, string>;
    cwd?: string;
    project?: string;
    onEnclosingRepositoryRefused?: (reason: string) => void;
    signal?: AbortSignal;
    timeoutMs?: number;
  } = {}) {
    const lease = createContainedShellLifecycle();
    leases.push(lease);
    const egress = openEgressInvocation({
      kind: "shell", toolName: "bash", toolUseId: undefined, requiresListener: true,
      context: { approvalSurface: "unavailable", sessionId: undefined, workspaceRoot: project },
    }, options.signal ? { abortSignal: options.signal } : {});
    lease.onRevoke(egress.release);
    const prepared = await prepareMxcPosixShellLaunch({ savedFileDenies: undefined, secretsClosedIn: undefined,
      egressToken: egress.token, commandLine, timeoutMs: options.timeoutMs ?? 10_000,
      cwd: options.cwd ?? project, project: options.project, allowRead: options.allowRead ?? [], allowWrite: options.allowWrite ?? [project],
      denyRead: options.denyRead ?? [], floorPierces: [],
      _onEnclosingRepositoryRefusedForTest: options.onEnclosingRepositoryRefused,
      env: { HOME: home, PATH: process.env.PATH ?? "/usr/bin:/bin", ...options.env },
    }, lease);
    return { ...prepared, lease };
  }

  function run(launch: Awaited<ReturnType<typeof prepare>>) {
    return collectShell(launch.start("test:native-posix-shell", authorizeNativeFixtureGrant, authorizeNativeFixtureRelease));
  }

  it.each(["present controls", "vacant controls", "external linked metadata"] as const)(
    "prepares enclosing discovery with %s", async mode => {
      startEgressRelayService({ ask: async () => false });
      const repo = join(root, "enclosing");
      const linked = mode === "external linked metadata";
      const main = linked ? join(root, "main") : repo;
      mkdirSync(main);
      const developerDirectory = process.env.DEVELOPER_DIR;
      const developerEnv: Record<string, string> = developerDirectory ? { DEVELOPER_DIR: developerDirectory } : {};
      // Resolve the fixture executable on the host so the contained runs exercise Git directly.
      const gitExecutable = realpathSync.native(execFileSync("/usr/bin/xcrun", ["--find", "git"], {
        encoding: "utf8", timeout: TOOL_TIMEOUT_POLICY.gitWorkspaceProbeMs,
        env: { PATH: "/usr/bin:/bin", HOME: home, TMPDIR: root, ...developerEnv },
      }).trim());
      const git = (cwd: string, ...args: string[]) => execFileSync(gitExecutable, [
        "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgSign=false", ...args,
      ], { cwd, env: { HOME: home, PATH: "/usr/bin:/bin", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" }, stdio: "pipe" });
      git(main, "init", "-q");
      git(main, "commit", "-q", "--allow-empty", "-m", "seed");
      if (linked) git(main, "worktree", "add", "-qb", "linked", repo);
      project = join(repo, "project");
      mkdirSync(project);
      const marker = join(repo, ".git");
      const common = join(main, ".git");
      const gitdir = linked ? join(common, "worktrees", "enclosing") : common;
      const hooks = join(project, ".githooks");
      const sibling = join(repo, "sibling");
      writeFileSync(sibling, "original");
      git(main, "config", "core.hooksPath", hooks);
      const fileNames = ["config", "config.lock", "config.worktree", "config.worktree.lock", "commondir", "gitdir",
        "description", "shallow", "shallow.lock", "MERGE_RR", "SQUASH_MSG", "BISECT_LOG", "gc.pid", "objects/maintenance.lock",
        "info/exclude", "info/attributes", "objects/info/alternates", "objects/info/http-alternates",
        "hooks/pre-commit", "modules/control", "worktrees/other/gitdir", "sequencer/control"];
      const paths = linked ? [marker, join(gitdir, "gitdir"), join(gitdir, "commondir"), join(common, "config")] :
        [...fileNames.map(name => join(common, name)), join(hooks, "pre-commit"), sibling];
      if (mode === "present controls") {
        for (const path of paths) {
          // These routing files must be absent in an eligible ordinary repository.
          if (existsSync(path) || ["commondir", "gitdir", "alternates", "http-alternates"].includes(path.split("/").at(-1) ?? "")) continue;
          mkdirSync(dirname(path), { recursive: true });
          writeFileSync(path, "# fixture\n");
        }
      }
      const before = paths.map(path => existsSync(path) ? readFileSync(path) : undefined);
      const markerIdentity = statSync(marker, { bigint: true }).ino;
      const commands = [
        ...(linked ? [] : [
          `test "$(/bin/cat ${quote(sibling)})" = original || exit 11`,
          `printf staged > ${quote(join(gitdir, "index.lock"))} || exit 12`,
          `/bin/mv -f ${quote(join(gitdir, "index.lock"))} ${quote(join(gitdir, "index"))} || exit 13`,
        ]),
        "printf source > stage || exit 14",
        "reject() { if \"$@\" 2>/dev/null; then exit 15; fi; }",
        ...paths.flatMap(path => [
          ...(!existsSync(dirname(path)) ? [`reject /bin/mkdir -p ${quote(dirname(path))}`] : []),
          `reject /bin/sh -c 'printf changed > "$1"' probe ${quote(path)}`,
          `reject /bin/mv -f stage ${quote(path)}`,
          ...(existsSync(path) ? [`reject /bin/mv ${quote(path)} removed`, `reject /bin/rm ${quote(path)}`] : []),
        ]),
        `reject /bin/mv ${quote(marker)} moved-marker`,
        ...(linked ? [] : [`reject /bin/rmdir ${quote(marker)}`]),
      ];
      // Exercise the real repository probes with the fixture Git independently of host installation proof.
      const verifiedGit = vi.spyOn(verifiedExecutable, "resolveVerifiedExecutableAsync").mockResolvedValue({ executable: gitExecutable });
      const proxyPorts: number[] = [];
      const prepareRepositoryShell = async (command: string, onEnclosingRepositoryRefused?: (reason: string) => void) => {
        const prepared = await prepare(command, { project, onEnclosingRepositoryRefused, env: linked ? {
          // Ignore any warm lookup cache and expose a lookup if this launch ever uses the shim again.
          LC_ALL: "C", xcrun_nocache: "1", xcrun_verbose: "1", ...developerEnv,
        } : undefined });
        proxyPorts.push(prepared.proxyPort);
        return prepared;
      };
      configureEnclosingRepository(() => true);
      try {
        let refusal: string | undefined;
        const prepared = await prepareRepositoryShell(commands.join("\n"), reason => { refusal = reason; });
        expect(prepared.holdsHostGit, refusal ?? "No enclosing repository refusal was reported").toBe(!linked);
        const result = await run(prepared);
        expect(result.code, result.stderr).toBe(0);
        expect(statSync(marker, { bigint: true }).ino).toBe(markerIdentity);
        expect(paths.map(path => existsSync(path) ? readFileSync(path) : undefined)).toEqual(before);
        if (!linked) expect(readFileSync(join(gitdir, "index"), "utf8")).toBe("staged");
        if (linked) {
          const writeRef = `exec ${quote(gitExecutable)} update-ref refs/heads/contained HEAD`;
          const enabled = await run(await prepareRepositoryShell(writeRef));
          configureEnclosingRepository(() => false);
          const disabled = await run(await prepareRepositoryShell(writeRef));
          for (const result of [enabled, disabled]) {
            expect(result.code, result.stderr).toBe(128);
            expect(result.stderr).toMatch(/^fatal: update_ref failed for ref 'refs\/heads\/contained': cannot lock ref /mu);
            expect(result.stderr).not.toContain("xcrun_db");
          }
          expect(existsSync(join(common, "refs", "heads", "contained"))).toBe(false);
        }
      } finally {
        configureEnclosingRepository(() => false);
        verifiedGit.mockRestore();
        // A launched shell quarantines both binds. Drain this case before the budget test.
        _setListenerQuarantineForTest(0);
        try {
          expect((await Promise.all(leases.map(lease => lease.dispose()))).flat()).toEqual([]);
          for (const port of proxyPorts) {
            await vi.waitFor(async () => {
              await bindPort(port, "127.0.0.1");
              await bindPort(port, "::1");
            });
          }
        } finally {
          _setListenerQuarantineForTest(undefined);
        }
      }
    },
  );

  function bindPort(port: number, host: string): Promise<void> {
    const server = createServer();
    return new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, host, () => server.close(error => error === undefined ? resolve() : reject(error)));
    });
  }

  async function expectRefusingProxy(port: number, host: string): Promise<void> {
    const reply = await new Promise<string>((resolve, reject) => {
      let connected = false;
      let data = "";
      const socket = connect(port, host, () => {
        connected = true;
        socket.write("GET http://example.com/ HTTP/1.1\r\nHost: example.com\r\n\r\n");
      });
      socket.setTimeout(2_000, () => socket.destroy(new Error("Held proxy did not close the connection")));
      socket.on("data", chunk => { data += chunk.toString(); });
      socket.on("error", (error: NodeJS.ErrnoException) => {
        if (!connected || error.code !== "ECONNRESET") reject(error);
      });
      socket.on("close", () => resolve(data));
    });
    expect(reply).toBe("");
    await expect(bindPort(port, host)).rejects.toMatchObject({ code: "EADDRINUSE" });
  }

  it("returns both proxy binds and their budget after supervisor start fails before handoff", async () => {
    startEgressRelayService({ ask: async () => false });
    const options = { upstream: () => undefined, retainPort: () => undefined };
    const reservations: InvocationProxyListener[] = [];
    try {
      const prepared = await prepare("/usr/bin/true");
      await expect(bindPort(prepared.proxyPort, "127.0.0.1")).rejects.toMatchObject({ code: "EADDRINUSE" });
      await expect(bindPort(prepared.proxyPort, "::1")).rejects.toMatchObject({ code: "EADDRINUSE" });
      for (let i = 1; i < MAX_RETAINABLE_PROXY_SOCKETS / 2; i++) {
        reservations.push(await openInvocationProxyListener(options));
      }
      await expect(openInvocationProxyListener(options)).rejects.toBeInstanceOf(InvocationProxySocketLimitError);

      sealManagedChildProcessAdmission("test pre-handoff refusal");
      expect(() => prepared.start("test:pre-handoff", authorizeNativeFixtureGrant, authorizeNativeFixtureRelease))
        .toThrow(/refusing to spawn/);
      expect(await prepared.lease.dispose()).toEqual([]);
      await expect(bindPort(prepared.proxyPort, "127.0.0.1")).resolves.toBeUndefined();
      await expect(bindPort(prepared.proxyPort, "::1")).resolves.toBeUndefined();
      reservations.push(await openInvocationProxyListener(options));
    } finally {
      __resetManagedChildProcessesForTest();
      await Promise.all(reservations.map(listener => listener.close()));
    }
  });

  it("holds both refusing sockets for 30 minutes after verified native exit", async () => {
    startEgressRelayService({ ask: async () => false });
    const prepared = await prepare("/usr/bin/true");
    expect(await run(prepared)).toMatchObject({ code: 0, cleanupUnverified: false });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      expect(await prepared.lease.dispose()).toEqual([]);
      await vi.advanceTimersByTimeAsync(30 * 60 * 1000 - 1);
      await expectRefusingProxy(prepared.proxyPort, "127.0.0.1");
      await expectRefusingProxy(prepared.proxyPort, "::1");
      await vi.advanceTimersByTimeAsync(1);
    } finally {
      vi.useRealTimers();
    }
    await expect(bindPort(prepared.proxyPort, "127.0.0.1")).resolves.toBeUndefined();
    await expect(bindPort(prepared.proxyPort, "::1")).resolves.toBeUndefined();
  });

  it("admits inbound connections with local ports enabled and keeps direct connections isolated", async () => {
    startEgressRelayService({ ask: async () => false });
    const fixturePort = await listen(createServer(socket => socket.destroy()));
    const other = await prepare("/usr/bin/true");
    const portFile = join(project, "listener.port");
    const command = `/usr/bin/perl -e ${quote(`
use Socket;
use Errno qw(EPERM EACCES);
sub expect_blocked {
  my ($port) = @_;
  socket(my $client, AF_INET, SOCK_STREAM, 0) or die "socket: $!";
  connect($client, sockaddr_in($port, INADDR_LOOPBACK)) and die "unexpected connection to $port";
  die "connect to $port: $!" unless $! == EPERM || $! == EACCES;
}
expect_blocked($_) for @ARGV;
socket(my $server, AF_INET, SOCK_STREAM, 0) or die "socket: $!";
bind($server, sockaddr_in(0, INADDR_ANY)) or exit(($! == EPERM || $! == EACCES) ? 1 : 9);
listen($server, 1) or die "listen: $!";
my ($port) = sockaddr_in(getsockname($server));
expect_blocked($port);
open(my $ready, ">", "listener.port") or die "open port file: $!";
print $ready "$port\\n";
close($ready) or die "close port file: $!";
accept(my $peer, $server) or die "accept: $!";
print scalar <$peer>;
`)} -- ${fixturePort} ${other.proxyPort}`;
    let enabled = false;
    configureSeatbeltLocalPorts(() => enabled);
    try {
      const off = await prepare(command);
      enabled = true;
      const on = await prepare(command);
      const offResult = await run(off);
      expect(offResult, offResult.stderr).toMatchObject({ code: 1, rejected: false });
      const completion = run(on);
      const port = await Promise.race([
        vi.waitFor(() => {
          expect(existsSync(portFile)).toBe(true);
          const ready = readFileSync(portFile, "utf8");
          expect(ready).toMatch(/^\d+\n$/u);
          return Number(ready);
        }, { timeout: PID_FILE_WAIT_MS }),
        completion.then(exit => { throw new Error(`Listener exited before accepting a connection: ${exit.code} ${exit.stderr}`); }),
      ]);
      await new Promise<void>((resolve, reject) => {
        const client = connect(port, "127.0.0.1", () => client.end("host connection\n"));
        client.once("error", reject);
        client.once("close", resolve);
      });
      const onResult = await completion;
      expect(onResult, onResult.stderr).toMatchObject({ code: 0, rejected: false, stdout: "host connection\n" });
    } finally {
      configureSeatbeltLocalPorts(() => false);
    }
  }, LAUNCHER_START_TIMEOUT_MS);

  it("suppresses system Git config outside the standard install paths only for scheduled shells", async () => {
    startEgressRelayService({ ask: async () => false });
    const systemConfig = join(root, "custom-prefix", "etc", "gitconfig");
    mkdirSync(dirname(systemConfig), { recursive: true });
    writeFileSync(systemConfig, '[credential]\n  helper = "!f() { echo username=fixture; echo password=fixture; }; f"\n');
    const env = { GIT_CONFIG_SYSTEM: systemConfig, GIT_CONFIG_NOSYSTEM: "0", GIT_TERMINAL_PROMPT: "0", PATH: "/usr/bin:/bin" };
    const command = [
      "if /usr/bin/git config --system --get credential.helper >/dev/null 2>&1; then echo system-config-loaded; fi",
      "printf 'protocol=https\\nhost=fixture.invalid\\n\\n' | /usr/bin/git credential fill 2>/dev/null || true",
    ].join("\n");
    const options = { allowRead: [dirname(systemConfig)], env, timeoutMs: LAUNCHER_START_TIMEOUT_MS };
    const attended = await run(await prepare(command, options));
    expect(attended).toMatchObject({ code: 0, rejected: false });
    expect(attended.stdout).toContain("system-config-loaded");
    expect(attended.stdout).toContain("username=fixture");

    const sessionId = "scheduled-git";
    registerUnattendedStage(sessionId, {
      runKey: "run", stageId: "stage", workspaceRoot: project, envelope: emptyStageEnvelope(),
      isolation: { proven: true, profile: { readDenyRoots: [home], readRoots: [project], writeRoots: [project] } },
    });
    try {
      const boundary = createAveHomeBoundarySnapshot(sessionId);
      const unattended = await run(await boundary.run(() => prepare(command, options)));
      expect(unattended).toMatchObject({ code: 0, rejected: false, stdout: "" });
    } finally {
      endUnattendedStage(sessionId);
    }
  }, LAUNCHER_START_TIMEOUT_MS);

  it.each(["beside", "inside"])("holds the shell of a job from another computer to its folder %s the home folder, whatever program reads", async (place) => {
    startEgressRelayService({ ask: async () => false });
    // Not in a temporary folder: those are closed anyway, which would hide that something else is open.
    const outside = realpathSync.native(mkdtempSync("/var/tmp/ave-job-"));
    onTestFinished(() => { rmSync(outside, { recursive: true, force: true }); });
    home = join(outside, "home");
    project = place === "inside" ? join(home, "repo", "reports") : join(outside, "work");
    const other = join(outside, "other");
    const node = join(home, ".nvm", "versions", "node", "v22");
    for (const folder of [home, project, other, join(node, "bin"), join(node, "lib", "node_modules", "npm", "bin")]) mkdirSync(folder, { recursive: true });
    vi.stubEnv("HOME", home);
    vi.stubEnv("PATH", `${join(node, "bin")}:/usr/bin:/bin`);
    for (const folder of [other, home, dirname(project), node, join(node, "lib")]) writeFileSync(join(folder, "secret.txt"), "OUTSIDE");
    writeFileSync(join(project, "own.txt"), "INSIDE");
    symlinkSync(join(other, "secret.txt"), join(project, "link.txt"));
    writeFileSync(join(node, "lib", "node_modules", "npm", "bin", "npm-cli.js"), "#!/bin/sh\necho started\n", { mode: 0o755 });
    symlinkSync("../lib/node_modules/npm/bin/npm-cli.js", join(node, "bin", "npm"));
    const command = [
      `cat ${[other, home, node, join(node, "lib")].map((folder) => quote(join(folder, "secret.txt"))).join(" ")} ../secret.txt link.txt 2>/dev/null`,
      `/usr/bin/perl -e 'open(F, "<", $ARGV[0]) and print <F>' ${quote(join(home, "secret.txt"))}`,
      // A second name for a file elsewhere would bring it into the folder.
      `ln ${quote(join(home, "secret.txt"))} linked.txt 2>/dev/null; cat linked.txt 2>/dev/null; rm -f linked.txt`,
      `ls ${quote(other)} ${quote(home)} ${quote(node)} .. 2>/dev/null`,
      "npm; cat own.txt; /usr/bin/perl -e 'print 6*7'; echo written > new.txt; cat new.txt",
    ].join("\n");
    const launch = async (sessionId: string) => run(await createAveHomeBoundarySnapshot(sessionId).run(() => {
      const { allowRead, denyRead } = getBuiltinShellReadPolicy([project], home, undefined, undefined, "mxc");
      return prepare(command, { allowRead: [...allowRead], denyRead: [...denyRead], allowWrite: deriveSandboxWritePaths({ allowedDirectories: [project] }, sessionId), timeoutMs: LAUNCHER_START_TIMEOUT_MS });
    }));
    expect((await launch("own-conversation")).stdout).toContain("OUTSIDE");
    const release = holdJobShellToFolder("job", project);
    try {
      const held = await launch("job");
      expect(held).toMatchObject({ code: 0, rejected: false });
      // A listing outside gives at most the heading `ls` itself writes, and no name.
      expect(held.stdout.split("\n").filter((line) => line && !line.endsWith(":"))).toEqual(["started", "INSIDE42written"]);
    } finally {
      release();
    }
  }, 2 * LAUNCHER_START_TIMEOUT_MS);

  function latestLease() {
    const lease = leases.at(-1);
    if (lease === undefined) throw new Error("Expected a prepared invocation");
    return lease;
  }

  /** The live standby's pid; throws until one exists, for `vi.waitFor`. */
  function standbyPid(): number {
    const pid = _mxcShellStandbyPidForTest(supervisor.location);
    if (pid === undefined) throw new Error("No live standby");
    return pid;
  }

  async function compareLauncher(command: string, sealed: string, allowed: string[], timeoutMs = LAUNCHER_START_TIMEOUT_MS) {
    const sdkRoot = resolve("node_modules", pins.sdk.packages["@microsoft/mxc-sdk"]);
    const pin = pins.targets["darwin-arm64"].launcher;
    const cli = join(sdkRoot, pin.member);
    expect(createHash("sha256").update(readFileSync(cli)).digest("hex")).toBe(pin.sha256);

    const previous = new Set(readdirSync(runtime));
    const admitted = await prepare(command, { denyRead: [sealed], allowRead: allowed, timeoutMs });
    const staged = readdirSync(runtime).filter(name => name.startsWith("shell-") && !previous.has(name));
    expect(staged).toHaveLength(1);
    const requestPath = join(runtime, ...staged, "request.json");
    const cliStarted = performance.now();
    const baseline = spawnSync(cli, ["--config", requestPath], {
      encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: timeoutMs,
    });
    console.info("Launcher CLI start with %d explicit read grants: %s ms", allowed.length, (performance.now() - cliStarted).toFixed(0));
    expect(baseline.error).toBeUndefined();
    expect(baseline).toMatchObject({ status: 0, stdout: "new access", stderr: "" });

    const supervised = await run(admitted);
    expect(supervised).toMatchObject({ code: baseline.status, stdout: baseline.stdout, stderr: baseline.stderr });
  }

  async function listen(server: Server, socket?: string): Promise<number> {
    listeners.push(server);
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      if (socket === undefined) server.listen(0, "127.0.0.1", resolve);
      else server.listen(socket, resolve);
    });
    const address = server.address();
    return typeof address === "object" && address !== null ? address.port : 0;
  }

  it("keeps a deny when the read base's carve hits its entry limit, and says which folder was limited", async () => {
    startEgressRelayService({ ask: async () => false });
    const crowded = join(home, "crowded");
    // A deny with a grant inside it puts `crowded` on the carve's chain; `keys` is only reached through that carve.
    const vault = join(crowded, "vault");
    const open = join(vault, "open");
    const deny = join(crowded, "keys");
    mkdirSync(open, { recursive: true });
    mkdirSync(deny, { recursive: true });
    writeFileSync(join(open, "readable"), "granted");
    writeFileSync(join(deny, "secret"), "not admitted");
    // More entries than the carve may enumerate, in a folder this test owns.
    for (let index = 0; index < 2_100; index += 1) writeFileSync(join(crowded, `f${index}`), "");
    const launch = await prepare([
      `if cat ${quote(join(deny, "secret"))}; then exit 39; fi`,
      `if cat ${quote(join(crowded, "f0"))}; then exit 40; fi`,
      `test "$(cat ${quote(join(open, "readable"))})" = granted`,
      "printf '%s' limited-control",
    ].join("\n"), { allowRead: [open], denyRead: [vault, deny] });
    expect(launch.carvedReadLimitedAt).toContain(crowded);
    const runDir = readdirSync(runtime).find(name => name.startsWith("shell-"));
    if (runDir === undefined) throw new Error("Expected a private shell request directory");
    const request = JSON.parse(readFileSync(join(runtime, runDir, "request.json"), "utf8"));
    expect(request.seatbelt.profileOverride).toContain(`(subpath ${JSON.stringify(deny)})`);
    const result = await run(launch);
    expect(result, result.stderr).toMatchObject({ code: 0, rejected: false, stdout: "limited-control" });
  });

  it("holds the parent, socket, late name and stat boundaries beside admitted operations", async () => {
    startEgressRelayService({ ask: async () => false });
    const socket = join(project, "host.sock");
    let connected = false;
    await listen(createServer(connection => { connected = true; connection.destroy(); }), socket);
    const protectedParent = join(project, ".ave", "commands");
    const laterHooks = join(project, "later", ".git", "hooks");
    const linkTarget = join(project, "target");
    const vault = join(home, "vault");
    const grant = join(vault, "open");
    const library = join(home, "Library");
    const libraryDeny = join(library, "keys");
    mkdirSync(protectedParent, { recursive: true });
    mkdirSync(linkTarget);
    symlinkSync(linkTarget, join(project, ".agents"));
    mkdirSync(grant, { recursive: true });
    mkdirSync(libraryDeny, { recursive: true });
    writeFileSync(join(protectedParent, "keep"), "original");
    writeFileSync(join(linkTarget, "keep"), "original");
    writeFileSync(join(vault, "sealed"), "not admitted");
    writeFileSync(join(grant, "readable"), "granted");
    writeFileSync(join(library, "readable"), "library");
    writeFileSync(join(libraryDeny, "secret"), "not admitted");
    const launch = await prepare([
      "set -eu",
      "mkdir later normal && echo control > normal/file",
      "mv normal renamed && test \"$(cat renamed/file)\" = control",
      "if mv .ave moved; then exit 31; fi",
      `if /usr/bin/nc -z -U ${quote(socket)}; then exit 32; fi`,
      `if /usr/bin/nc -l -U ${quote(join(project, "new.sock"))} </dev/null; then exit 33; fi`,
      "while [ ! -f late-ready ]; do /bin/sleep 0.02; done",
      "test -d later/.git/hooks || exit 42",
      "if (echo deny > later/.git/hooks/new); then exit 34; fi",
      `if stat ${quote(join(vault, "sealed"))}; then exit 35; fi`,
      `if cat ${quote(join(vault, "sealed"))}; then exit 36; fi`,
      `if (echo deny > ${quote(join(vault, "write"))}); then exit 37; fi`,
      "if (echo deny > .agents/keep); then exit 38; fi",
      `if cat ${quote(join(libraryDeny, "secret"))}; then exit 39; fi`,
      `if stat ${quote(join(libraryDeny, "secret"))}; then exit 40; fi`,
      "if cat /etc/hosts; then exit 43; fi",
      `test "$(cat ${quote(join(grant, "readable"))})" = granted`,
      `test "$(cat ${quote(join(library, "readable"))})" = library`,
      "printf '%s' boundary-control",
    // `library` is granted outright, so the deny beneath it is reached whatever the read base's carve does; the case
    // below drives the carve limit on purpose.
    ].join("\n"), { allowRead: [grant, library], denyRead: [vault, libraryDeny, "/private/etc/hosts"] });
    const runDir = readdirSync(runtime).find(name => name.startsWith("shell-"));
    if (runDir === undefined) throw new Error("Expected a private shell request directory");
    const config = join(runtime, runDir, "request.json");
    expect(statSync(config).mode & 0o777).toBe(0o600);
    const request = JSON.parse(readFileSync(config, "utf8"));
    expect(request.filesystem.deniedPaths).toContain("/private/etc/hosts");
    expect(request.filesystem.deniedPaths).toContain(libraryDeny);
    const completion = run(launch);
    await Promise.race([
      vi.waitFor(() => expect(existsSync(join(project, "later"))).toBe(true), { timeout: PID_FILE_WAIT_MS }),
      completion.then(exit => { throw new Error(`Shell left before the fixture was released: ${exit.code} ${exit.stderr}`); }),
    ]);
    mkdirSync(laterHooks, { recursive: true });
    writeFileSync(join(project, "late-ready"), "ready");
    const result = await completion;
    expect(result, result.stderr).toMatchObject({ code: 0, rejected: false, stdout: "boundary-control" });
    expect(connected).toBe(false);
    expect(existsSync(join(project, "new.sock"))).toBe(false);
    expect(existsSync(join(project, "later", ".git", "hooks", "new"))).toBe(false);
    expect(existsSync(join(vault, "write"))).toBe(false);
    expect(readFileSync(join(protectedParent, "keep"), "utf8")).toBe("original");
    expect(readFileSync(join(linkTarget, "keep"), "utf8")).toBe("original");
    expect(await leases[0]?.dispose()).toEqual([]);
    expect(existsSync(config)).toBe(false);
  }, 30_000);

  it("refuses an absent or invalid sandbox library through the boot check", async () => {
    const resources = { resourcePath: join(root, "resources"), isPackaged: false };
    await expect(detectHostMxcMacShellSupport(resources)).resolves.toEqual({ state: "unavailable", reason: "binary-missing" });
    const nodeModules = join(root, "node_modules");
    for (const relative of [...Object.keys(pins.sdk.files), ...Object.keys(pins.sdk.darwinFiles)]) {
      const destination = join(nodeModules, relative);
      mkdirSync(dirname(destination), { recursive: true });
      copyFileSync(join(supervisor.location.nodeModules, relative), destination);
    }
    const library = join(nodeModules, pins.sdk.packages["@microsoft/mxc-sdk"], pins.targets["darwin-arm64"].library.member);
    mkdirSync(dirname(library), { recursive: true });
    writeFileSync(library, "changed");
    const entry = mxcShellSupervisorLocation(resources).entry;
    mkdirSync(dirname(entry), { recursive: true });
    symlinkSync(supervisor.location.entry, entry);
    await expect(detectHostMxcMacShellSupport(resources)).resolves.toEqual({ state: "unavailable", reason: "launcher-mismatch" });
  });

  it("reads a new command grant without restarting the relay and matches the launcher", async () => {
    startEgressRelayService({ ask: async () => false });
    const sealed = join(home, "seal");
    const offered = join(sealed, "file");
    mkdirSync(sealed);
    writeFileSync(offered, "new access");
    const check = `cat ${quote(offered)}`;
    const denied = await run(await prepare(check, { denyRead: [sealed] }));
    expect(denied.code).not.toBe(0);
    await compareLauncher(check, sealed, [offered]);
  });

  it("matches the launcher with thirty deeply nested explicit read grants on the configured call stack", async () => {
    startEgressRelayService({ ask: async () => false });
    const sealed = join(home, "seal");
    const allowed = Array.from({ length: 30 }, (_, index) => {
      const branch = join(sealed, `d${index}`);
      const nested = join(branch, "inner", "deeper");
      mkdirSync(nested, { recursive: true });
      for (let sibling = 0; sibling < 8; sibling += 1) {
        writeFileSync(join(nested, `sibling${sibling}`), "private fixture");
        mkdirSync(join(branch, `side${sibling}`));
      }
      const offered = join(nested, "file");
      writeFileSync(offered, "new access");
      return offered;
    });
    await compareLauncher(`cat ${quote(allowed.at(-1) ?? "")}`, sealed, allowed, NESTED_GRANTS_START_TIMEOUT_MS);
  }, 3 * NESTED_GRANTS_START_TIMEOUT_MS);

  it("tunnels verified TLS from curl, git, node and python through its own live proxy only", async () => {
    const hostname = "shell-boundary.example";
    const keyPath = join(root, "server.key");
    const serverCert = join(root, "server.pem");
    const certificate = join(project, "ca.pem");
    const caKey = join(root, "ca.key");
    const csr = join(root, "server.csr");
    const extensions = join(root, "certificate.cnf");
    writeFileSync(extensions, [
      "[req]", "distinguished_name = name", "[name]", "[ca]",
      "basicConstraints = critical,CA:true", "keyUsage = critical,keyCertSign,cRLSign",
      "subjectKeyIdentifier = hash", "[server]", "basicConstraints = critical,CA:false",
      "keyUsage = critical,digitalSignature,keyEncipherment", "extendedKeyUsage = serverAuth",
      "subjectKeyIdentifier = hash", "authorityKeyIdentifier = keyid,issuer", `subjectAltName = DNS:${hostname}`,
    ].join("\n"));
    const openssl = (...args: string[]) => execFileSync("/usr/bin/openssl", args, { stdio: "ignore" });
    openssl("req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=Boundary test CA",
      "-config", extensions, "-extensions", "ca", "-keyout", caKey, "-out", certificate);
    openssl("req", "-new", "-newkey", "rsa:2048", "-nodes", "-subj", `/CN=${hostname}`, "-keyout", keyPath, "-out", csr);
    openssl("x509", "-req", "-in", csr, "-CA", certificate, "-CAkey", caKey, "-set_serial", "1", "-days", "1",
      "-extfile", extensions, "-extensions", "server", "-out", serverCert);
    const ref = "a".repeat(40);
    const tlsServer = createHttpsServer({ key: readFileSync(keyPath), cert: readFileSync(serverCert) }, (req, res) => {
      res.setHeader("Content-Type", "text/plain");
      res.end(req.url?.includes("/info/refs") ? `${ref}\trefs/heads/main\n` : "tls-control");
    });
    const tlsPort = await listen(tlsServer);
    let tunnels = 0;
    const proxy = createHttpServer((_req, res) => { res.writeHead(404).end(); });
    proxy.on("connect", (req, client, head) => {
      if (req.url !== `${hostname}:443` && req.url !== "93.184.215.14:443") { client.destroy(); return; }
      tunnels++;
      const upstream = connect(tlsPort, "127.0.0.1", () => {
        client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head.length) upstream.write(head);
        client.pipe(upstream).pipe(client);
      });
      upstream.on("error", () => client.destroy());
      client.on("error", () => upstream.destroy());
      client.once("close", () => upstream.destroy());
    });
    const upstreamPort = await listen(proxy);
    const relay: EgressRelayServiceOptions = {
      ask: async () => true,
      resolve: async () => [{ address: "93.184.215.14" }],
      router: async ({ scheme }) => ({ routes: [{ kind: "http", host: "127.0.0.1", port: upstreamPort, resolvesNames: scheme === "https" }] }),
    };
    startEgressRelayService(relay);
    const other = await prepare("sleep 10");
    const otherRun = other.start("test:second-proxy", authorizeNativeFixtureGrant, authorizeNativeFixtureRelease);
    otherRun.child.stdout.resume();
    otherRun.child.stderr.resume();
    const nodeScript = join(project, "tls-client.cjs");
    writeFileSync(nodeScript, `
const { request } = require("node:http");
const { connect } = require("node:tls");
const { readFileSync } = require("node:fs");
const endpoint = new URL(process.env.HTTPS_PROXY || process.env.https_proxy);
const host = process.argv[2];
const req = request({ hostname: endpoint.hostname, port: endpoint.port, method: "CONNECT", path: host + ":443" });
req.on("connect", (response, socket, head) => {
  if (response.statusCode !== 200) throw new Error("CONNECT refused");
  if (head.length) socket.unshift(head);
  const tls = connect({ socket, servername: host, ca: readFileSync(process.env.SSL_CERT_FILE) }, () => {
    tls.write("GET / HTTP/1.1\\r\\nHost: " + host + "\\r\\nConnection: close\\r\\n\\r\\n");
  });
  let body = "";
  tls.setEncoding("utf8").on("data", data => { body += data; });
  tls.on("end", () => { if (!body.includes("tls-control")) process.exitCode = 1; });
});
req.end();
`);
    const url = `https://${hostname}`;
    const python = "import ssl,sys,urllib.request; r=urllib.request.urlopen(sys.argv[1],context=ssl.create_default_context()); assert r.read() == b'tls-control'";
    const result = await run(await prepare([
      "set -eu",
      `test "$(curl -fsS --max-time 3 --cacert ${quote(certificate)} ${url}/)" = tls-control`,
      `git -c http.sslCAInfo=${quote(certificate)} ls-remote ${url}/repo | grep ${ref}`,
      `node ${quote(nodeScript)} ${hostname}`,
      `python3 -c ${quote(python)} ${url}`,
      `if curl --noproxy '*' -fsS --max-time 1 http://${hostname}/; then exit 31; fi`,
      `if /usr/bin/nc -z -w 1 127.0.0.1 ${other.proxyPort}; then exit 32; fi`,
      `if /usr/bin/nc -z -w 1 127.0.0.1 ${tlsPort}; then exit 33; fi`,
      `if /usr/bin/nc -z -w 1 127.0.0.1 ${upstreamPort}; then exit 34; fi`,
      "printf '%s' proxy-control",
    ].join("\n"), { env: { SSL_CERT_FILE: certificate } }));
    expect(result.code, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toContain("proxy-control");
    expect(tunnels).toBe(4);
    await leases[0]?.dispose();
    expect((await otherRun.completion).cancelled).toBe(true);
  }, 20_000);

  it("refuses a reserved Tailnet listener port directly, by loopback name and by any name, while another port still relays", async () => {
    const hits: string[] = [];
    let tailnetConnections = 0;
    const tailnet = await listen(createServer(socket => { tailnetConnections++; socket.destroy(); }));
    const release = reserveTailnetListenerPort(tailnet);
    try {
      const upstream = createHttpServer((req, res) => { hits.push(req.url ?? ""); res.end("relay-control"); });
      const upstreamPort = await listen(upstream);
      const asked: number[] = [];
      startEgressRelayService({
        ask: async (request) => { asked.push(request.port); return true; },
        resolve: async () => [{ address: "93.184.215.14" }],
        router: async () => ({ routes: [{ kind: "http", host: "127.0.0.1", port: upstreamPort, resolvesNames: true }] }),
      });
      const result = await run(await prepare([
        "set -u",
        `if /usr/bin/nc -z -w 1 127.0.0.1 ${tailnet}; then exit 41; fi`,
        `if curl -fsS --max-time 3 http://127.0.0.1:${tailnet}/; then exit 42; fi`,
        `if curl -fsS --max-time 3 http://tailnet-check.example:${tailnet}/; then exit 43; fi`,
        `test "$(curl -fsS --max-time 3 http://tailnet-check.example:${upstreamPort + 1}/)" = relay-control || exit 44`,
        "printf '%s' tailnet-control",
      ].join("\n")));
      expect(result.code, result.stdout + result.stderr).toBe(0);
      expect(result.stdout).toContain("tailnet-control");
      // The control went through the relay; the reserved port reached nothing and was never asked about.
      expect(hits).toEqual([`http://tailnet-check.example:${upstreamPort + 1}/`]);
      expect(tailnetConnections).toBe(0);
      expect(asked).not.toContain(tailnet);
      await new Promise<void>((resolve, reject) => {
        const socket = connect(tailnet, "127.0.0.1", () => { socket.destroy(); resolve(); });
        socket.once("error", reject);
      });
      await vi.waitFor(() => expect(tailnetConnections).toBe(1));
    } finally {
      release();
    }
  }, 20_000);

  it("holds protected and ordinary controls when workspace and deny names carry quotes, parentheses, backslashes and regex metacharacters", async () => {
    startEgressRelayService({ ask: async () => false });
    // Admitted workspace names are literal, including glob metacharacters. The launcher still refuses a double quote in a path.
    const odd = `it's (a) \\ dir .+^$|`;
    const workspace = join(project, odd);
    const denied = join(home, `${odd} vault`);
    const deniedPrefixSibling = join(home, `${odd} vault-open`);
    mkdirSync(join(workspace, ".git", "hooks"), { recursive: true });
    mkdirSync(denied, { recursive: true });
    mkdirSync(deniedPrefixSibling, { recursive: true });
    writeFileSync(join(denied, "secret"), "private fixture");
    writeFileSync(join(deniedPrefixSibling, "open"), "open-control");
    const result = await run(await prepare([
      `cd ${quote(workspace)} || exit 50`,
      "printf ordinary > ordinary.txt || exit 51",
      "if (printf x > .git/hooks/pre-commit); then exit 52; fi",
      `if /bin/cat ${quote(join(denied, "secret"))}; then exit 53; fi`,
      `test "$(/bin/cat ${quote(join(deniedPrefixSibling, "open"))})" = open-control || exit 54`,
      "printf '%s' escape-control",
    ].join("\n"), { cwd: workspace, allowWrite: [workspace], denyRead: [denied], allowRead: [home] }));
    expect(result.code, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toContain("escape-control");
    expect(readFileSync(join(workspace, "ordinary.txt"), "utf8")).toBe("ordinary");
    expect(existsSync(join(workspace, ".git", "hooks", "pre-commit"))).toBe(false);

    const globbed = join(project, "glob [x]{1}*?");
    const globSibling = join(project, "glob x{1}a");
    const siblingMarker = join(globSibling, "ordinary.txt");
    mkdirSync(join(globbed, ".ave"), { recursive: true });
    mkdirSync(globSibling);
    const globResult = await run(await prepare([
      "printf ordinary > ordinary.txt || exit 55",
      "if /bin/mkdir .agents; then exit 56; fi",
      "if /bin/mkdir .ave/commands; then exit 57; fi",
      "if /bin/mkdir .ave/hooks; then exit 58; fi",
      `if (printf x > ${quote(siblingMarker)}); then exit 59; fi`,
    ].join("\n"), { cwd: globbed, allowWrite: [globbed] }));
    expect(globResult.code, globResult.stdout + globResult.stderr).toBe(0);
    expect(readFileSync(join(globbed, "ordinary.txt"), "utf8")).toBe("ordinary");
    for (const name of [".agents", ".ave/commands", ".ave/hooks"]) {
      expect(existsSync(join(globbed, name)), name).toBe(false);
    }
    expect(existsSync(siblingMarker)).toBe(false);

    const quoted = join(project, 'say "hi"');
    mkdirSync(quoted);
    expect(await run(await prepare(`printf never > ${quote(join(quoted, "ran"))}`, { cwd: quoted, allowWrite: [quoted] })))
      .toMatchObject({ rejected: true, failure: { code: "start-refused", sdkCode: "malformed_request" } });
    expect(existsSync(join(quoted, "ran"))).toBe(false);
  });

  it("N14: holders and a container shell run side by side; neither one's stop touches the other's processes", async () => {
    const { spawnMxcBundledHolder } = await import("../../sandbox/wrap-bundled-command.js");
    const { verifyHolderSweepHelper } = await import("../holder-label-sweep.js");
    const { __setProvenSeatbeltHolderRouteForTest } = await import("../seatbelt-holder-boot.js");
    const { closeHeldHolderLeases, measureSeatbeltHolderLaunchers } = await import("../seatbelt-holder-launch.js");
    const { __resetMacExtensionPlanForTest, setMacExtensionPlan, setMacHolderCapability } = await import("../sandbox-capability.js");
    startEgressRelayService({ ask: async () => false });
    __setProvenSeatbeltHolderRouteForTest({ helper: verifyHolderSweepHelper(resolve("resources")), launchers: measureSeatbeltHolderLaunchers() });
    setMacHolderCapability({ state: "ready" });
    setMacExtensionPlan({ platform: "darwin", requestedBackend: "mxc", selectedBackend: "mxc", readiness: "ready", reason: "ready", egressIdentity: "shared" });
    const holders: Awaited<ReturnType<typeof spawnMxcBundledHolder>>[] = [];
    const firstLine = (stream: NodeJS.ReadableStream) => new Promise<string>((done, fail) => {
      let text = "";
      const timer = setTimeout(() => fail(new Error(`no line: ${text}`)), 15_000);
      stream.on("data", (chunk: Buffer | string) => { text += chunk.toString(); if (text.includes("\n")) { clearTimeout(timer); done(text.split("\n")[0] ?? ""); } });
    });
    try {
      for (const name of ["a", "b"]) {
        const write = join(root, `holder-${name}`);
        mkdirSync(write);
        holders.push(await spawnMxcBundledHolder({
          label: `test:n14-${name}`, command: "/bin/sh", args: ["-c", "/bin/sleep 57 & echo $!; wait"], baseEnv: { PATH: "/usr/bin:/bin" }, holderEnv: {},
          allowRead: [], allowWrite: [write], ownedReadRoots: [],
          egressOwner: { kind: "worker", role: "mcp-server", pluginId: undefined, instanceId: `n14-${name}` } as never,
        }));
      }
      const holderChildren = await Promise.all(holders.map(started => firstLine(started.process.stdout).then(Number)));
      // A shell command that leaves a background process: its own cleanup ends it, and touches no holder.
      const quick = await run(await prepare("/bin/sleep 57 & echo bg:$!"));
      expect(quick.code, quick.stderr).toBe(0);
      const shellBackground = Number(/bg:(\d+)/u.exec(quick.stdout)?.[1]);
      await vi.waitFor(() => expect(() => process.kill(shellBackground, 0)).toThrow(), { timeout: 10_000, interval: 50 });
      for (const pid of [...holders.map(started => started.process.id), ...holderChildren]) expect(() => process.kill(pid, 0)).not.toThrow();
      // A running shell command survives a holder's stop and its label sweep.
      const long = (await prepare("echo sh:$$; exec /bin/sleep 57")).start("test:n14-shell", authorizeNativeFixtureGrant, authorizeNativeFixtureRelease);
      const shellPid = Number((await firstLine(long.child.stdout)).replace("sh:", ""));
      const [first, second] = holders;
      const [firstChild, secondChild] = holderChildren;
      if (!first || !second || firstChild === undefined || secondChild === undefined) throw new Error("two holders expected");
      await first.release();
      await vi.waitFor(() => expect(() => process.kill(firstChild, 0)).toThrow(), { timeout: 5_000, interval: 50 });
      expect(() => process.kill(shellPid, 0)).not.toThrow();
      expect(() => process.kill(secondChild, 0)).not.toThrow();
      long.child.kill("SIGKILL");
      await long.completion.catch(() => {});
    } finally {
      await Promise.allSettled(holders.map(started => started.release()));
      await closeHeldHolderLeases();
      __setProvenSeatbeltHolderRouteForTest(undefined);
      __resetMacExtensionPlanForTest();
    }
  }, 60_000);

  it("cancels a real BashTool call on the container route: its invocation is revoked and nothing survives", async () => {
    startEgressRelayService({ ask: async () => false });
    const invocationsBefore = liveEgressInvocationCount();
    const controller = new AbortController();
    // The same five kinds by bare program name: the tool's own path gate refuses absolute paths outside the workspace.
    const workload = DETACH_WORKLOAD.replaceAll("/usr/bin/perl", "perl").replaceAll("/usr/bin/nohup", "nohup")
      .replaceAll("/bin/sleep", "sleep").replaceAll("/bin/sh", "sh");
    const pending = new BashTool().execute({ command: workload, timeoutSeconds: 60 }, {
      cwd: project, extraAllowedDirectories: [], metadata: { toolUseId: "native-bash-cancel" }, abortSignal: controller.signal,
    });
    const pids = {} as Record<(typeof DETACH_KINDS)[number], number>;
    try {
      // A call that ends before its shell wrote every pid file says why, instead of the wait running out.
      await Promise.race([recordedPids(project, DETACH_KINDS, pids), pending.then((early) => {
        throw new Error(`BashTool returned before its shell started: ${JSON.stringify(early).slice(0, 800)}`);
      })]);
      await vi.waitFor(() => expect(tickSizes(project, DETACH_TICKS).every(size => size > 0)).toBe(true));
      expect(liveEgressInvocationCount()).toBe(invocationsBefore + 1);
      controller.abort();
      const result = await pending;
      expect(result).toMatchObject({ isError: true, metadata: { sandboxed: true, aborted: true } });
      expect(result.output).toContain(t("sandboxPolicy.containerShellCancelled"));
      await expectReaped(project, pids, DETACH_TICKS);
      expect(liveEgressInvocationCount()).toBe(invocationsBefore);
    } finally {
      // On any failure above the call is still running: cancel it before reaping what it recorded.
      controller.abort();
      await pending;
      reapRecorded(pids);
    }
  }, 60_000);

  it("BG1 BG2 BG3 keeps a native background Bash command alive after turn cancellation and stops it through its owner", async () => {
    startEgressRelayService({ ask: async () => false });
    const invocationsBefore = liveEgressInvocationCount();
    const controller = new AbortController();
    const sessionId = "native-background";
    const context = { cwd: project, extraAllowedDirectories: [], metadata: { sessionId, toolUseId: "native-background-bash" } };
    try {
      const result = await new BashTool().execute(
        { command: "printf 'ready\\n'; sleep 30", run_in_background: true },
        { ...context, abortSignal: controller.signal, hostShellExecutionPlan: getHostShellExecutionPlan() },
      );
      expect(result, result.output).toMatchObject({ isError: false, metadata: { sandboxed: true, backgrounded: true } });
      const shellId: unknown = result.metadata?.shellId;
      if (typeof shellId !== "string") throw new Error("Expected a background shell handle");
      controller.abort();
      let output = "";
      await vi.waitFor(async () => {
        const result = await createBashOutputTool().execute({ shellId }, context);
        const read = JSON.parse(result.output);
        output += read.output;
        expect(read.status).toBe("running");
        expect(output).toContain("ready");
      });
      expect(liveEgressInvocationCount()).toBe(invocationsBefore + 1);
      const stopped = await createBashKillTool().execute({ shellId }, context);
      expect(stopped.isError, stopped.output).toBe(false);
      expect(JSON.parse(stopped.output)).toMatchObject({ shellId, status: "killed" });
      expect(backgroundShellManager.read(sessionId, shellId)?.status).toBe("killed");
      expect(liveEgressInvocationCount()).toBe(invocationsBefore);
    } finally {
      controller.abort();
      await endShellSession(sessionId);
    }
  }, 60_000);

  it("persists the native background Bash disposition before removing its quit marker", async () => {
    startEgressRelayService({ ask: async () => false });
    const sessionId = randomUUID();
    const toolUseId = "background-quit";
    const repository = new SessionRepository({ aveDir: join(home, ".ave") });
    const context = { cwd: project, extraAllowedDirectories: [], metadata: { sessionId, toolUseId } };
    try {
      const result = await new BashTool().execute(
        { command: "touch ready-to-quit; sleep 30", run_in_background: true },
        { ...context, hostShellExecutionPlan: getHostShellExecutionPlan() },
      );
      const shellId = result.metadata?.shellId;
      if (typeof shellId !== "string") throw new Error(result.output);
      await vi.waitFor(() => expect(existsSync(join(project, "ready-to-quit"))).toBe(true), { timeout: 10_000 });
      const staging = readdirSync(runtime).find(name => name.startsWith("shell-"));
      if (staging === undefined) throw new Error("Missing shell staging directory");
      const marker = join(runtime, staging, "background-owner.json");
      const running = { role: "tool_result", toolName: "bash", toolUseId, content: result.output };
      await repository.saveSession(sessionId, [running]);
      await repository.saveCheckpointSnapshot(sessionId, 1, [running]);

      setAppShutdownStarted(true);
      await backgroundShellManager.stopAllContainedBackground(new AbortController().signal);
      expect(backgroundShellManager.read(sessionId, shellId)?.status).toBe("killed");
      expect(JSON.parse(readFileSync(marker, "utf8"))).toMatchObject({ handle: { sessionId, shellId }, exitVerified: true });

      const recover = repository.recoverBackgroundShell.bind(repository);
      const write = vi.spyOn(repository, "recoverBackgroundShell").mockImplementation(async (...args) => {
        expect(existsSync(marker)).toBe(true);
        await recover(...args);
      });
      await recoverBackgroundShellTranscripts([repository], undefined, { onlyVerifiedExits: true });
      expect(write).toHaveBeenCalledWith({ sessionId, shellId }, "exit-confirmed");
      expect(existsSync(marker)).toBe(false);
      const reopened = new SessionRepository({ aveDir: join(home, ".ave") });
      for (const rows of [reopened.loadSession(sessionId), reopened.loadCheckpointSnapshot(sessionId, 1)]) {
        expect(rows).toMatchObject([{
          ...running, content: JSON.stringify({
            backgrounded: true, shellId, status: "interrupted", reason: "host-exit",
            recovery: "exit-confirmed", disposition: "interrupted (app exited)",
          }),
        }]);
      }
    } finally {
      setAppShutdownStarted(false);
      await endShellSession(sessionId);
    }
  }, LAUNCHER_START_TIMEOUT_MS);

  /** A staged request outside the product launch, for supervisor-level cases; the profile admits `project` only. */
  async function stageDirect(
    commandLine: string, timeoutMs: number,
    edit?: (request: ReturnType<typeof buildSeatbeltShellRequest>["request"]) => void,
    model = buildPolicyModel({
      floors: [], userGrants: [], extensionManifests: [], launchGrants: [policyGrantRow(project, "rw", "launch-grant", true)],
    }),
    foldsCase = true,
  ) {
    const { request } = buildSeatbeltShellRequest({
      model, cwd: project, commandLine, timeoutMs, lookups: posixPolicyLookups(root, foldsCase),
      env: { HOME: home, PATH: "/usr/bin:/bin" }, proxyUrl: "http://127.0.0.1:1",
    });
    edit?.(request);
    const staging = mkdtempSync(join(root, "direct-"));
    return { staging, staged: await stageMxcShellRequest(join(staging, "request.json"), request) };
  }

  it("cancels every process kind at once, including a separate-session writer on inherited stdout", async () => {
    startEgressRelayService({ ask: async () => false });
    const launch = await prepare(DETACH_WORKLOAD, { timeoutMs: 60_000 });
    const lease = latestLease();
    const pending = run(launch);
    const pids = await recordedPids(project, DETACH_KINDS);
    try {
      await vi.waitFor(() => expect(tickSizes(project, DETACH_TICKS).every(size => size > 0)).toBe(true));
      expect(livePids(Object.values(pids)).sort()).toEqual(Object.values(pids).sort());
      const stoppedAt = performance.now();
      lease.revoke();
      const result = await pending;
      expect(performance.now() - stoppedAt).toBeLessThan(2_000);
      expect(result).toMatchObject({ cancelled: true, timedOut: false, cleanupUnverified: false });
      expect(result.stdout).toContain("tick");
      await expectReaped(project, pids, DETACH_TICKS);
      expect(await lease.dispose()).toEqual([]);
    } finally {
      reapRecorded(pids);
    }
  });

  it("reaps every process kind on the request timeout", async () => {
    startEgressRelayService({ ask: async () => false });
    const pending = run(await prepare(DETACH_WORKLOAD, { timeoutMs: 2_500 }));
    const pids = await recordedPids(project, DETACH_KINDS);
    try {
      expect(livePids(Object.values(pids)).sort()).toEqual(Object.values(pids).sort());
      expect(await pending).toMatchObject({ timedOut: true, cancelled: false, cleanupUnverified: false });
      await expectReaped(project, pids, DETACH_TICKS);
    } finally {
      reapRecorded(pids);
    }
  });

  it("leaves nothing writing after cancelling a session-hopping respawner", async () => {
    startEgressRelayService({ ask: async () => false });
    const launch = await prepare(RESPAWN_WORKLOAD, { timeoutMs: 60_000 });
    const lease = latestLease();
    const pending = run(launch);
    const pids = await recordedPids(project, ["shell", "hop"]);
    try {
      await new Promise(resolve => setTimeout(resolve, 500));
      lease.revoke();
      expect(await pending).toMatchObject({ cancelled: true, cleanupUnverified: false });
      // The respawner rewrites its pid file every 5 ms; a stop between the truncate and the write leaves it empty.
      // That last hop is then covered by its tick file alone.
      const last = Number(readFileSync(join(project, "hop.pid"), "utf8").trim());
      await expectReaped(project, { ...pids, ...(last > 1 ? { last } : {}) }, ["tick-hop"]);
    } finally {
      reapRecorded(pids);
    }
  });

  it("cancels a command whose stop arrives before the shell is ready", async () => {
    startEgressRelayService({ ask: async () => false });
    const launch = await prepare(DETACH_WORKLOAD, { timeoutMs: 60_000 });
    const lease = latestLease();
    const pending = run(launch);
    lease.revoke();
    const result = await pending;
    expect(result).toMatchObject({ cancelled: true, cleanupUnverified: false });
    const started = DETACH_KINDS.filter(name => existsSync(join(project, `${name}.pid`)));
    const pids = Object.fromEntries(started.map(name => [name, Number(readFileSync(join(project, `${name}.pid`), "utf8").trim())]));
    try {
      await expectReaped(project, pids, DETACH_TICKS);
      expect(await lease.dispose()).toEqual([]);
    } finally {
      reapRecorded(pids);
    }
  });

  it("reports cleanup unverified when the supervisor ignores the watchdog's stop, without waiting on its output", async () => {
    const { staging, staged } = await stageDirect("/usr/bin/true", 100);
    const revoke = vi.fn();
    const launch = startMxcShellSupervisor(staged, 100, undefined, revoke, "test:ignore-stop", supervisor.ignoreStopLocation);
    const pending = collectShell(launch);
    const holder = await recordedPids(staging, ["holder"]);
    try {
      const result = await pending;
      const settledAt = Date.now();
      const stopAt = Number(readFileSync(join(staging, "stop-received"), "utf8"));
      expect(result).toMatchObject({ code: null, cancelled: false, timedOut: false, rejected: false, cleanupUnverified: true });
      expect(stopAt - Number(statSync(staged.requestPath).mtimeMs)).toBeGreaterThanOrEqual(TOOL_TIMEOUT_POLICY.mxcMacShellStopMs);
      // The stop deadline, then the one-second output allowance (the holder keeps both pipes open), then scheduling.
      expect(settledAt - stopAt).toBeLessThan(TOOL_TIMEOUT_POLICY.mxcMacShellStopMs + TOOL_TIMEOUT_POLICY.mxcMacShellOutputDrainMs + 500);
      expect(revoke).toHaveBeenCalled();
      expect(launch.child.signalCode).toBe("SIGKILL");
      expect(launch.child.stdout.destroyed && launch.child.stderr.destroyed).toBe(true);
      // The output holder is still alive: settlement did not wait for its pipe.
      expect(livePids([holder.holder])).toEqual([holder.holder]);
    } finally {
      reapRecorded(holder);
    }
  }, 40_000);

  it.each([false, true])("retains the refusing port after supervisor loss with local ports enabled = %s", async (localPorts) => {
    startEgressRelayService({ ask: async () => false });
    configureSeatbeltLocalPorts(() => localPorts);
    const prepared = await prepare(DETACH_WORKLOAD, { timeoutMs: 60_000 });
    const started = prepared.start("test:supervisor-killed", authorizeNativeFixtureGrant, authorizeNativeFixtureRelease);
    const pending = collectShell(started);
    const pids = await recordedPids(project, DETACH_KINDS);
    const signals = vi.spyOn(process, "kill");
    try {
      started.child.kill("SIGKILL");
      const result = await pending;
      expect(result).toMatchObject({ code: null, cancelled: false, timedOut: false, cleanupUnverified: true });
      expect(signals).not.toHaveBeenCalled();
      // The disclosed fault limit: the workload outlives a killed supervisor, still confined.
      expect(livePids([pids.daemon, pids.nohup])).toHaveLength(2);
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        expect(await prepared.lease.dispose()).toEqual([]);
        await vi.advanceTimersByTimeAsync(30 * 60 * 1000);
      } finally {
        vi.useRealTimers();
      }
      await expectRefusingProxy(prepared.proxyPort, "127.0.0.1");
      await expectRefusingProxy(prepared.proxyPort, "::1");
      const later = await prepare("/usr/bin/true");
      expect(later.proxyPort).not.toBe(prepared.proxyPort);
    } finally {
      signals.mockRestore();
      reapRecorded(pids);
      configureSeatbeltLocalPorts(() => false);
    }
  });

  it("reaps everything and exits cleanly when its owner pipe closes", async () => {
    startEgressRelayService({ ask: async () => false });
    const started = (await prepare(DETACH_WORKLOAD, { timeoutMs: 60_000 })).start("test:owner-lost", authorizeNativeFixtureGrant, authorizeNativeFixtureRelease);
    const pending = collectShell(started);
    const pids = await recordedPids(project, DETACH_KINDS);
    try {
      (started.child.stdio[3] as Writable).destroy();
      await pending;
      expect(started.child.exitCode).toBe(0);
      await expectReaped(project, pids, DETACH_TICKS);
    } finally {
      reapRecorded(pids);
    }
  });

  it("reaps everything and exits when the supervisor receives SIGTERM", async () => {
    startEgressRelayService({ ask: async () => false });
    const started = (await prepare(DETACH_WORKLOAD, { timeoutMs: 60_000 })).start("test:supervisor-term", authorizeNativeFixtureGrant, authorizeNativeFixtureRelease);
    const pending = collectShell(started);
    const pids = await recordedPids(project, DETACH_KINDS);
    try {
      started.child.kill("SIGTERM");
      expect(await pending).toMatchObject({ cancelled: true, cleanupUnverified: false });
      expect(started.child.exitCode).toBe(0);
      await expectReaped(project, pids, DETACH_TICKS);
    } finally {
      reapRecorded(pids);
    }
  });

  it("refuses a kernel-rejected profile and an unreadable request before anything runs", async () => {
    const marker = join(project, "marker");
    const rejected = await stageDirect(`/usr/bin/touch ${quote(marker)}`, 5_000, request => {
      request.seatbelt.profileOverride = "(version 1)(bogus-operation)";
    });
    const kernel = await collectShell(startMxcShellSupervisor(rejected.staged, 5_000, undefined, () => {}, "test:kernel-reject", supervisor.location));
    expect(kernel).toMatchObject({ rejected: true, cleanupUnverified: false, failure: { code: "start-refused", sdkCode: "backend_error" } });
    const malformed = join(mkdtempSync(join(root, "direct-")), "request.json");
    writeFileSync(malformed, "{", { mode: 0o600 });
    const requestSha256 = createHash("sha256").update("{").digest("hex");
    const unreadable = await collectShell(startMxcShellSupervisor({ type: "shell-start", requestPath: malformed, requestSha256, cwdIdentity: cwdIdentityOf(project) },
      5_000, undefined, () => {}, "test:malformed", supervisor.location));
    expect(unreadable).toMatchObject({ rejected: true, failure: { code: "start-refused", sdkCode: "malformed_request" } });
    expect(existsSync(marker)).toBe(false);
  });

  it("reports literal and signal exits, passes large output byte-exact and ends the workload's stdin", async () => {
    startEgressRelayService({ ask: async () => false });
    expect(await run(await prepare("exit 255"))).toMatchObject({ code: 255, cancelled: false, cleanupUnverified: false });
    expect(await run(await prepare("kill -KILL $$"))).toMatchObject({ code: -1, cancelled: false, cleanupUnverified: false });
    const large = await run(await prepare("/usr/bin/head -c 1048576 /dev/zero | /usr/bin/tr '\\0' a"));
    expect(large.code).toBe(0);
    expect(large.stdout).toBe("a".repeat(1_048_576));
    const startedAt = performance.now();
    expect(await run(await prepare("/bin/cat"))).toMatchObject({ code: 0, stdout: "" });
    expect(performance.now() - startedAt).toBeLessThan(5_000);
  });

  it("decides every spelling alike whether a folder's names have one filter each or share one", async () => {
    // Names a regular expression could read differently: its own characters, a longer and a shorter name, case.
    const names = ["keys", "a.b", "a+b (c)", "x[1]{2}", "$h^m|n", "b\\s"];
    const near = ["keysx", "xkeys", "KEYS", "\u212aeys", "keys ", "aXb", "A.B", "aab (c)", "x1", "h", "keys\nx"];
    const shared = join(root, "shared");
    const bases = [join(project, "denied"), join(project, "fixed"), join(project, "pinned"), shared];
    for (const base of bases) {
      for (const name of [...names, "keysx", "aXb", "x1", "h"]) mkdirSync(join(base, name, "closed"), { recursive: true });
      for (const name of [...names, "keysx", "aXb", "x1", "h"]) writeFileSync(join(base, name, "in"), "x");
    }
    const model = buildPolicyModel({
      userGrants: [], extensionManifests: [],
      floors: names.flatMap(name => [policyFloorRow(join(project, "denied", name), "denied", "read-boundary", true),
        policyFloorRow(join(project, "fixed", name), "ro", "protected-name", true),
        // The folder of a closed entry stays in place, but takes new files.
        policyFloorRow(join(project, "pinned", name, "closed"), "denied", "read-boundary", true)]),
      launchGrants: [policyGrantRow(project, "rw", "launch-grant", true),
        ...names.map(name => policyGrantRow(join(shared, name), "ro", "launch-grant", true))],
    });
    // Each probe undoes what it managed to do, so both runs meet the same files.
    const script = join(project, "probe.pl");
    writeFileSync(script, String.raw`use strict; use Socket; my @names = map { pack("H*", $_) } split(/,/, shift @ARGV);
for my $base (@ARGV) { for my $name (@names) { my $p = "$base/$name"; my @r;
  push @r, open(my $f, "<", "$p/in") ? "ok" : $! + 0;
  push @r, open(my $d, "<", "/System/Volumes/Data$p/in") ? "ok" : $! + 0;
  my $made = mkdir($p); push @r, $made ? "ok" : $! + 0; rmdir($p) if $made;
  push @r, open(my $n, ">", "$p/new") ? "ok" : $! + 0; unlink("$p/new");
  my $moved = rename($p, "$base/moved"); push @r, $moved ? "ok" : $! + 0; rename("$base/moved", $p) if $moved;
  push @r, defined((lstat($p))[0]) ? "ok" : $! + 0;
  socket(my $s, PF_UNIX, SOCK_STREAM, 0); my $free = !-e $p; chdir($base);
  push @r, bind($s, sockaddr_un($name)) ? "ok" : $! + 0; unlink($p) if $free;
  print unpack("H*", $name), " ", join(",", @r), "\n"; } }`);
    const command = `/usr/bin/perl ${quote(script)} ${[...names, ...near].map(name => Buffer.from(name).toString("hex")).join(",")} ${
      bases.map(quote).join(" ")}`;
    const outcomes: string[] = [];
    for (const foldsCase of [true, false]) {
      const { staged } = await stageDirect(command, 20_000, undefined, model, foldsCase);
      const profile: string = JSON.parse(readFileSync(staged.requestPath, "utf8")).seatbelt.profileOverride;
      expect(profile.includes(`${escapeSeatbeltRegex(join(project, "denied"))}/(keys|`)).toBe(foldsCase);
      expect(profile.includes(`${escapeSeatbeltRegex(join(project, "pinned"))}/(keys|`)).toBe(foldsCase);
      expect(profile.includes(`${escapeSeatbeltRegex(shared)}/(keys|`)).toBe(foldsCase);
      const ran = await collectShell(startMxcShellSupervisor(staged, 20_000, undefined, () => {}, "test:grouped-names", supervisor.location));
      expect(ran, ran.stderr).toMatchObject({ code: 0, cleanupUnverified: false });
      outcomes.push(ran.stdout);
    }
    const lines = outcomes[0]?.trim().split("\n") ?? [];
    expect(lines).toHaveLength(bases.length * (names.length + near.length));
    // The control: a named folder is closed, a neighbour is open.
    expect(lines[0]).toMatch(/ 1,/u);
    expect(lines[names.length]).toMatch(/ ok,/u);
    // A pinned folder takes a new file and cannot be moved.
    expect(lines[2 * (names.length + near.length)]).toMatch(/ ok,ok,17,ok,1,ok,/u);
    expect(outcomes[0]).toBe(outcomes[1]);
  });

  it("reaches no listening Unix socket, in an open, fixed or closed folder or outside, local ports allowed or not", async () => {
    const outside = mkdtempSync(join(root, "sock-"));
    const folders = [project, join(project, "fixed-s"), join(project, "closed-s"), outside];
    const servers: Server[] = [];
    try {
      for (const folder of folders) {
        mkdirSync(folder, { recursive: true });
        const server = createServer(socket => socket.end());
        servers.push(server);
        await new Promise<void>((resolve, reject) => server.once("error", reject).listen(join(folder, "s"), resolve));
      }
      const model = buildPolicyModel({
        userGrants: [], extensionManifests: [],
        floors: [policyFloorRow(folders[1] as string, "ro", "protected-name", true), policyFloorRow(folders[2] as string, "denied", "read-boundary", true)],
        launchGrants: [policyGrantRow(project, "rw", "launch-grant", true)],
      });
      const command = `/usr/bin/perl -e ${quote(`use Socket; for (@ARGV) { socket(my $s, PF_UNIX, SOCK_STREAM, 0);
        print connect($s, sockaddr_un($_)) ? "ok" : $! + 0, " " }`)} ${folders.map(folder => quote(join(folder, "s"))).join(" ")}`;
      for (const [added, expected] of [["", "1 1 1 1"], ['(allow network-bind network-inbound (local ip "*:*"))\n', "1 1 1 1"],
        // The control: the sockets answer once a rule opens them.
        ["(allow network-outbound (remote unix-socket))\n", "ok ok ok ok"]] as const) {
        const { staged } = await stageDirect(command, 20_000, request => { request.seatbelt.profileOverride += added; }, model);
        const ran = await collectShell(startMxcShellSupervisor(staged, 20_000, undefined, () => {}, "test:unix-sockets", supervisor.location));
        expect(ran, ran.stderr).toMatchObject({ code: 0, cleanupUnverified: false });
        expect(ran.stdout.trim()).toBe(expected);
      }
    } finally { await Promise.all(servers.map(server => new Promise(resolve => server.close(resolve)))); }
  });

  it("runs a row-cap request above one frame and refuses a staged file altered after its digest", async () => {
    // About 400 generated rows: an admitted folder with a denied child, 199 times, beside the project grant.
    const folders = Array.from({ length: 199 }, (_, index) => join(root, "rows", `r${index}-${"x".repeat(80)}`));
    for (const folder of folders) mkdirSync(join(folder, "secret"), { recursive: true });
    const capped = await stageDirect("printf cap-ok", 10_000, undefined, buildPolicyModel({
      userGrants: [], extensionManifests: [],
      floors: folders.map(folder => policyFloorRow(join(folder, "secret"), "denied", "read-boundary", true)),
      launchGrants: [policyGrantRow(project, "rw", "launch-grant", true),
        ...folders.map(folder => policyGrantRow(folder, "ro", "launch-grant", true))],
    }));
    expect(statSync(capped.staged.requestPath).size).toBeGreaterThan(65_536);
    expect(await collectShell(startMxcShellSupervisor(capped.staged, 10_000, undefined, () => {}, "test:row-cap", supervisor.location)))
      .toMatchObject({ code: 0, stdout: "cap-ok", cleanupUnverified: false });

    const marker = join(project, "altered");
    const altered = await stageDirect(`/usr/bin/touch ${quote(marker)}`, 5_000);
    writeFileSync(altered.staged.requestPath, `${readFileSync(altered.staged.requestPath, "utf8")} `);
    expect(await collectShell(startMxcShellSupervisor(altered.staged, 5_000, undefined, () => {}, "test:altered", supervisor.location)))
      .toMatchObject({ rejected: true, failure: { code: "start-refused" } });
    expect(existsSync(marker)).toBe(false);
  });

  it.each([
    ["immediate", () => { forceKillManagedChildProcesses("test quit"); }],
    ["draining", () => forceKillAndDrainManagedChildProcesses("test quit", TOOL_TIMEOUT_POLICY.mxcMacShellStopMs)],
  ] as const)("stops a live command cooperatively in the %s quit sweep and still force-kills other children", async (_name, sweep) => {
    startEgressRelayService({ ask: async () => false });
    const started = (await prepare(DETACH_WORKLOAD, { timeoutMs: 60_000 })).start("test:quit-sweep", authorizeNativeFixtureGrant, authorizeNativeFixtureRelease);
    const pending = collectShell(started);
    const pids = await recordedPids(project, DETACH_KINDS);
    const other = spawn("/bin/sleep", ["30"], { stdio: "ignore" });
    trackManagedChildProcess(other, { label: "test:other-child" });
    const otherExit = new Promise(resolve => other.once("exit", (_code, signal) => resolve(signal)));
    try {
      await sweep();
      await pending;
      expect(started.child.signalCode).toBeNull();
      expect(started.child.exitCode).toBe(0);
      expect(await otherExit).toBe("SIGKILL");
      await expectReaped(project, pids, DETACH_TICKS);
    } finally {
      reapRecorded(pids);
      other.kill("SIGKILL");
      __resetManagedChildProcessesForTest();
    }
  });

  it("hands the next command an idle verified standby and drops it on a sandbox status change or quit", async () => {
    startEgressRelayService({ ask: async () => false });
    expect((await run(await prepare("/usr/bin/true"))).code).toBe(0);
    const standby = await vi.waitFor(standbyPid);
    const warm = (await prepare("printf warm")).start("test:warm-standby", authorizeNativeFixtureGrant, authorizeNativeFixtureRelease);
    expect(warm.child.pid).toBe(standby);
    expect(await collectShell(warm)).toMatchObject({ code: 0, stdout: "warm" });

    const replacement = await vi.waitFor(() => {
      const pid = standbyPid();
      expect(pid).not.toBe(standby);
      return pid;
    });
    setActiveSandboxCapability({
      kind: "os-sandbox", platform: "darwin", confidence: "verified", reason: "Status change",
      confines: { filesystem: true, network: true, process: true },
    });
    expect(_mxcShellStandbyPidForTest(supervisor.location)).toBeUndefined();
    await vi.waitFor(() => expect(livePids([replacement])).toEqual([]), { timeout: 5_000 });

    expect((await run(await prepare("/usr/bin/true"))).code).toBe(0);
    const idle = await vi.waitFor(standbyPid);
    try {
      await forceKillAndDrainManagedChildProcesses("test quit", 5_000);
      await vi.waitFor(() => expect(livePids([idle])).toEqual([]), { timeout: 5_000 });
      await new Promise(resolve => setImmediate(resolve));
      expect(_mxcShellStandbyPidForTest(supervisor.location)).toBeUndefined();
    } finally {
      __resetManagedChildProcessesForTest();
    }
  });

  it("refuses with integrity, and runs nothing, when a warm standby's verified library was removed or replaced", async () => {
    // A private copy of the installation: the real node modules by link, the SDK package as an APFS clone.
    const modules = join(root, "copy", "node_modules");
    mkdirSync(modules, { recursive: true });
    // The pinned packages must be real directories; the verifier refuses a linked package.
    const pinned = new Set(["@microsoft", "@koromix", "koffi", "node-pty"]);
    for (const name of readdirSync(resolve("node_modules"))) {
      if (pinned.has(name)) execFileSync("/bin/cp", ["-cR", resolve("node_modules", name), join(modules, name)]);
      else symlinkSync(resolve("node_modules", name), join(modules, name));
    }
    const location = { ...supervisor.location, nodeModules: modules };
    const library = join(modules, pins.sdk.packages["@microsoft/mxc-sdk"], pins.targets["darwin-arm64"].library.member);
    const pristine = readFileSync(library);
    const marker = join(project, "ran");
    const start = async (commandLine: string) => {
      const { staged } = await stageDirect(commandLine, 5_000);
      return collectShell(startMxcShellSupervisor(staged, 5_000, undefined, () => {}, "test:library-swap", location));
    };
    const warmStandby = async () => {
      const warmed = await start("/usr/bin/true");
      expect(warmed.code, JSON.stringify(warmed)).toBe(0);
      return vi.waitFor(() => {
        const pid = _mxcShellStandbyPidForTest(location);
        if (pid === undefined) throw new Error("No live standby");
        return pid;
      }, { timeout: 10_000 });
    };
    try {
      await warmStandby();
      rmSync(library);
      expect(await start(`printf ran > ${quote(marker)}`)).toMatchObject({ rejected: true, failure: { code: "integrity" } });
      expect(existsSync(marker)).toBe(false);

      writeFileSync(library, pristine);
      await warmStandby();
      writeFileSync(library, Buffer.concat([pristine, Buffer.from("replaced")]));
      expect(await start(`printf ran > ${quote(marker)}`)).toMatchObject({ rejected: true, failure: { code: "integrity" } });
      expect(existsSync(marker)).toBe(false);

      // Control: the same installation with its pinned bytes back runs the command.
      writeFileSync(library, pristine);
      await warmStandby();
      expect(await start(`printf ran > ${quote(marker)}`)).toMatchObject({ code: 0 });
      expect(readFileSync(marker, "utf8")).toBe("ran");
    } finally {
      dropMxcShellStandbys();
    }
  }, 60_000);

  it("records one-start latency across twenty-one product shell commands", async () => {
    startEgressRelayService({ ask: async () => false });
    const elapsed: number[] = [];
    for (let index = 0; index < 21; index++) {
      const start = performance.now();
      const exit = await run(await prepare("/usr/bin/true"));
      expect(exit.code, exit.stderr).toBe(0);
      elapsed.push(performance.now() - start);
    }
    elapsed.sort((left, right) => left - right);
    console.info("Native shell launch, 21 commands, median %s ms", elapsed.at(10)?.toFixed(1));
    // About 0.45 s a start on an M-series Mac; the macos-15 runner needs more than 1.2 s (25 s did not cover 21).
  }, 120_000);
});
