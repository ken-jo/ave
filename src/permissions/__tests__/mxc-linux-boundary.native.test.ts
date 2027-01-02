import { execFile, execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { createSocket, type Socket as UdpSocket } from "node:dgram";
import { once } from "node:events";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { connect, createServer, type Server } from "node:net";
import { networkInterfaces } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { prepareBirthTimeProbe } from "../../lib/file-identity.js";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { authorizeNativeFixtureGrant, authorizeNativeFixtureRelease } from "../../__tests__/support/mxc-shell-supervisor-native.js";
import { selectOfficeFixture } from "../../__tests__/support/office-fixture.js";
import { OfficePipeReadinessError, prepareOfficePipeCleanup, waitForOfficePipe } from "../../__tests__/support/office-pipe-readiness.js";
import { t } from "../../i18n/index.js";
import { configureHostResources } from "../../main/host-resources.js";
import { libreOfficeInstancePipePath } from "../../observation/libreoffice-process.js";
import { spawnLinuxOfflineHolder, spawnMxcBundledHolder } from "../../sandbox/wrap-bundled-command.js";
import { reserveTailnetListenerPort } from "../../shared/tailnet-listener-port.js";
import { containerTarget } from "../../shared/container-platform.js";
import { createContainedShellLifecycle } from "../../tools/contained-shell-lifecycle.js";
import { prepareMxcPosixShellLaunch } from "../../tools/mxc-posix-shell-launch.js";
import { initializeOsSandbox, resetOsSandbox } from "../os-sandbox.js";
import { setProvenLinuxHolderRoute } from "../linux-holder-route.js";
import { openEgressInvocation } from "../egress-invocations.js";
import { startEgressRelayService, stopEgressRelayService } from "../egress-relay/relay.js";
import { launcherPathFor, pinnedLauncherSha256 } from "../mxc-launcher.js";
import { _runLinuxCanaryForTest as runCanary, buildBubblewrapShellRequest, detectHostMxcLinuxHolderSupport, detectHostMxcLinuxShellSupport, isLinuxSocketFilterProven, requireMxcLinuxShellPrograms } from "../mxc-linux.js";
import { setProvenLinuxShellPrograms } from "../mxc-linux-launch-readiness.js";
import { LINUX_RAW_IP_PROBER, primaryIpv4 } from "../mxc-linux-raw-ip.js";
import { startMxcLinuxShell } from "../../sandbox/linux-container-shell.js";
import { openInvocationProxyListener } from "../egress-invocation-listener.js";
import { posixPolicyLookups, rankPosixContainerRows } from "../mxc-posix.js";
import { buildPolicyModel, policyGrantRow } from "../policy-model.js";
import {
  _forgetMxcRuntimeRootForTest, currentMxcRuntimeHost, establishMxcRuntimeRoot, requireMxcContainerStartRoot,
} from "../mxc-runtime-root.js";
import { startForeignSocketHolder } from "../../__tests__/support/foreign-socket-holder.js";
import { __resetActiveSandboxCapabilityForTest, __resetContainerShellSubstrateForTest, __resetSandboxRequestedAtBootForTest,
  setActiveSandboxCapability, setContainerShellSubstrate, setPluginWorkerConfinementRequestedAtBoot, setShellSandboxRequestedAtBoot } from "../sandbox-capability.js";
import { quoteSandboxWrappedWord as quote } from "../sandbox-wrapped-command.js";

const NATIVE = process.env.AVE_RUN_MXC_LINUX_BOUNDARY === "1";

const OFFICE_PIPE_CLIENT = String.raw`import errno, json, os, socket, struct, sys, time
try:
    client = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
except OSError as error:
    print("socket:" + errno.errorcode[error.errno])
    sys.exit(0)
with client:
    if len(sys.argv) == 2:
        print("socket:allowed")
        sys.exit(0)
    group = None
    received = bytearray()
    error = None
    deadline = time.monotonic() + 0.25
    try:
        client.settimeout(0.25)
        client.connect(sys.argv[1])
        pid, _, _ = struct.unpack("3i", client.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))
        group = os.getpgid(pid)
        greeting = b"InternalIPC::SendArguments\x00"
        if group == int(sys.argv[2]):
            while len(received) < len(greeting):
                client.settimeout(max(0.001, deadline - time.monotonic()))
                chunk = client.recv(len(greeting) - len(received))
                if not chunk:
                    break
                received.extend(chunk)
    except OSError as caught:
        error = str(caught)
    print(json.dumps({"group": group, "bytes": received.hex(), "error": error}))
`;

/** `python3 -c` program: enter pid's user and network namespaces and exec argv[2:] with CAP_NET_ADMIN ambient. */
const AMBIENT_NET_ADMIN_EXEC = `import ctypes, os, sys
libc = ctypes.CDLL(None, use_errno=True)
pid = sys.argv[1]
for kind, flag in (("user", 0x10000000), ("net", 0x40000000)):
    fd = os.open(f"/proc/{pid}/ns/{kind}", os.O_RDONLY)
    if libc.setns(fd, flag) != 0: raise OSError(ctypes.get_errno(), f"setns {kind}")
    os.close(fd)
class Header(ctypes.Structure): _fields_ = [("version", ctypes.c_uint32), ("pid", ctypes.c_int)]
class Data(ctypes.Structure): _fields_ = [("effective", ctypes.c_uint32), ("permitted", ctypes.c_uint32), ("inheritable", ctypes.c_uint32)]
header, data = Header(0x20080522, 0), (Data * 2)()
if libc.capget(ctypes.byref(header), data) != 0: raise OSError(ctypes.get_errno(), "capget")
data[0].inheritable |= 1 << 12
if libc.capset(ctypes.byref(header), data) != 0: raise OSError(ctypes.get_errno(), "capset")
if libc.prctl(47, 2, 12, 0, 0) != 0: raise OSError(ctypes.get_errno(), "ambient")
os.execvp(sys.argv[2], sys.argv[2:])
`;

describe.runIf(NATIVE)("native Linux shell container boundary", () => {
  let root: string;
  let work: string;
  let home: string;
  let cache: string;
  let leases: ReturnType<typeof createContainedShellLifecycle>[];
  let servers: Server[];
  let sockets: UdpSocket[];
  const resources = { resourcePath: resolve("resources"), isPackaged: false };

  beforeEach(async () => {
    expect(process.platform).toBe("linux");
    root = mkdtempSync("/tmp/ave-linux-boundary-");
    work = join(root, "work");
    home = join(root, "home");
    mkdirSync(work);
    mkdirSync(home);
    vi.stubEnv("AVE_TEST_SANDBOX_BASE", root);
    cache = currentMxcRuntimeHost().cacheHome;
    establishMxcRuntimeRoot();
    configureHostResources(resources);
    setShellSandboxRequestedAtBoot(true);
    setActiveSandboxCapability({ kind: "os-sandbox", platform: "linux", confidence: "verified", reason: "Test relay",
      confines: { filesystem: true, process: true, network: true } });
    setContainerShellSubstrate("linux", { state: "available" });
    leases = [];
    servers = [];
    sockets = [];
    setProvenLinuxShellPrograms(await requireMxcLinuxShellPrograms(resources));
  });

  afterEach(async () => {
    const failures = (await Promise.all(leases.map(lease => lease.dispose()))).flat();
    await stopEgressRelayService();
    for (const server of servers) server.close();
    for (const socket of sockets) socket.close();
    __resetActiveSandboxCapabilityForTest();
    __resetSandboxRequestedAtBootForTest();
    __resetContainerShellSubstrateForTest();
    setProvenLinuxShellPrograms(undefined);
    _forgetMxcRuntimeRootForTest(cache);
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
    expect(failures).toEqual([]);
  });

  async function prepare(commandLine: string, options: {
    readonly allowRead?: readonly string[]; readonly allowWrite?: readonly string[]; readonly denyRead?: readonly string[];
    readonly cwd?: string;
    readonly env?: Readonly<Record<string, string>>; readonly timeoutMs?: number; readonly backgroundable?: boolean;
  } = {}) {
    const lease = createContainedShellLifecycle();
    leases.push(lease);
    const invocation = openEgressInvocation({ kind: "shell", toolName: "bash", toolUseId: undefined, requiresListener: true,
      context: { approvalSurface: "unavailable", sessionId: undefined, workspaceRoot: work } });
    lease.onRevoke(invocation.release);
    const launch = await prepareMxcPosixShellLaunch({ savedFileDenies: undefined, secretsClosedIn: undefined,
      commandLine, egressToken: invocation.token, cwd: options.cwd ?? work,
      allowRead: options.allowRead ?? [], allowWrite: options.allowWrite ?? [work, home],
      denyRead: options.denyRead ?? [], floorPierces: [], timeoutMs: options.timeoutMs ?? 12_000,
      backgroundable: options.backgroundable,
      env: { HOME: home, TMPDIR: home, PATH: "/usr/local/bin:/usr/bin:/bin", ...options.env },
    }, lease);
    return { launch, lease, token: invocation.token };
  }

  function run(launch: Awaited<ReturnType<typeof prepare>>["launch"]) {
    const { child, completion } = launch.start("test:linux-shell-boundary", authorizeNativeFixtureGrant, authorizeNativeFixtureRelease);
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (value: string) => { stdout += value; });
    child.stderr.setEncoding("utf8").on("data", (value: string) => { stderr += value; });
    return completion.then(exit => ({ ...exit, stdout, stderr }));
  }

  it.each(["[id]", "{a,b}", "what?", "all*"])("starts in a folder that is really named %s", async name => {
    startEgressRelayService({ ask: async () => false });
    const folder = join(work, "app", name), closed = join(folder, "closed");
    mkdirSync(closed, { recursive: true });
    writeFileSync(join(closed, "key.txt"), "closed-word");
    writeFileSync(join(folder, "open.txt"), "open-word");
    const { launch } = await prepare("cat open.txt; echo written > new.txt; cat closed/key.txt", { cwd: folder, allowWrite: [folder, home], denyRead: [closed] });
    const result = await run(launch);
    expect(result.stdout, result.stderr).toContain("open-word");
    expect(readFileSync(join(folder, "new.txt"), "utf8")).toBe("written\n");
    expect(`${result.stdout}${result.stderr}`).not.toContain("closed-word");
  });

  it("blocks a live office pipe from the holder, offline holder and shell while the host connects", async (context) => {
    const office = selectOfficeFixture(process.env.AVE_REQUIRE_SANDBOX_CASES === "1");
    if (office === null) {
      context.skip("The live office pipe case requires a system installation of soffice");
      return;
    }

    const profile = join(root, "office-profile");
    const pipe = libreOfficeInstancePipePath(profile);
    if (pipe === undefined) throw new Error("A POSIX office pipe is required");
    // A writable system temp directory takes precedence over the pipe path override.
    const { observeSocket, removePipe } = prepareOfficePipeCleanup(pipe);
    // The office's own scratch files go under this case's root and leave with it: the office is stopped by SIGKILL and
    // removes none of them. The pipe is not placed by TMPDIR, so it stays where the host looks for it.
    const officeTemp = join(root, "office-temp");
    mkdirSync(officeTemp);
    const child = spawn(office, [
      "--headless", "--invisible", "--norestore", "--nologo", "--nodefault", `-env:UserInstallation=${pathToFileURL(profile).href}`,
    ], { detached: true, env: { ...process.env, TMPDIR: officeTemp }, stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr = (stderr + chunk).slice(-8192); });
    const closed = once(child, "close");
    void closed.catch(() => undefined);
    const stopOffice = async (): Promise<void> => {
      if (child.pid !== undefined) {
        try { process.kill(-child.pid, "SIGKILL"); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
      }
      await closed;
    };
    const args = ["-c", OFFICE_PIPE_CLIENT, pipe];
    const python = "/usr/bin/python3";
    const officeState = () => ({ exitCode: child.exitCode, signal: child.signalCode, stderr });
    const checkHost = async (): Promise<void> => {
      const group = child.pid;
      if (group === undefined) {
        try { await closed; }
        catch (error) { stderr += String(error); }
        throw new OfficePipeReadinessError(pipe, "office did not start", officeState());
      }
      await waitForOfficePipe({
        pipe, group, timeoutMs: 10_000, office: officeState, observeSocket,
        probe: async (remainingMs) => {
          try {
            const { stdout } = await promisify(execFile)(python, [...args, String(group)], {
              encoding: "utf8", timeout: Math.min(1_000, remainingMs),
            });
            return JSON.parse(stdout) as { group: number | null; bytes: string; error?: string };
          } catch (error) {
            return { group: null, bytes: "", error: String(error) };
          }
        },
      });
    };

    try {
      await checkHost();

      await initializeOsSandbox({ allowedDomains: [] }, async () => false);
      setPluginWorkerConfinementRequestedAtBoot(true);
      const { route, support } = await detectHostMxcLinuxHolderSupport(resources);
      if (route === undefined) throw new Error(`Linux holder canary did not publish a route: ${JSON.stringify(support)}`);
      setProvenLinuxHolderRoute(route);
      setShellSandboxRequestedAtBoot(false);
      expect(isLinuxSocketFilterProven()).toBe(true);

      const holder = await spawnMxcBundledHolder({
        command: python, args, label: "test:office-pipe-holder", baseEnv: { PATH: "/usr/bin:/bin" }, holderEnv: {},
        allowRead: [], allowWrite: [work], ownedReadRoots: [],
        egressOwner: { kind: "worker", role: "mcp-server", pluginId: undefined, instanceId: "office-pipe" },
      });
      try {
        expect(holder.confinement).toBe("linux-container");
        const [out, err, exit] = await Promise.all([
          holder.process.stdout.toArray(), holder.process.stderr.toArray(), holder.process.completion,
        ]);
        expect(exit.exitCode, Buffer.concat(err).toString()).toBe(0);
        expect(Buffer.concat(out).toString().trim()).toBe("socket:EPERM");
      } finally {
        await holder.release();
      }

      setPluginWorkerConfinementRequestedAtBoot(false);
      expect(isLinuxSocketFilterProven()).toBe(true);
      const offline = await spawnLinuxOfflineHolder({
        command: python, args, label: "test:office-pipe-offline", baseEnv: { PATH: "/usr/bin:/bin" },
        signal: context.signal,
      });
      try {
        const [out, err, exit] = await Promise.all([
          offline.process.stdout.toArray(), offline.process.stderr.toArray(), offline.process.completion,
        ]);
        expect(exit.exitCode, Buffer.concat(err).toString()).toBe(0);
        expect(Buffer.concat(out).toString().trim()).toBe("socket:EPERM");
      } finally {
        await offline.release();
      }

      setShellSandboxRequestedAtBoot(true);
      const { launch } = await prepare([python, ...args].map(quote).join(" "));
      expect(await run(launch)).toMatchObject({ code: 0, rejected: false, stdout: "socket:EPERM\n" });
      await checkHost();
    } finally {
      try {
        await stopOffice();
      } finally {
        try {
          removePipe();
        } finally {
          setProvenLinuxHolderRoute(undefined);
          await resetOsSandbox();
        }
      }
    }
  }, 60_000);

  async function listen(server: Server, path?: string): Promise<number> {
    servers.push(server);
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      if (path === undefined) server.listen(0, "127.0.0.1", resolve);
      else server.listen(path, resolve);
    });
    const address = server.address();
    return address === null || typeof address === "string" ? 0 : address.port;
  }

  async function listenOn(server: Server, host: string): Promise<number> {
    servers.push(server);
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, host, resolve);
    });
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("Invalid native listener");
    return address.port;
  }

  async function bindUdp(host: string, onMessage: (data: Buffer) => void): Promise<{ readonly port: number }> {
    const socket: UdpSocket = createSocket("udp4");
    sockets.push(socket);
    socket.on("message", onMessage);
    await new Promise<void>((resolve, reject) => {
      socket.once("error", reject);
      socket.bind(0, host, resolve);
    });
    return { port: socket.address().port };
  }

  async function sendTcp(host: string, port: number, line: string): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const socket = connect(port, host, () => socket.end(`${line}\n`, resolve));
      socket.once("error", reject);
    });
  }

  it("proves the detected launcher and its pin natively", async () => {
    const target = containerTarget(process.platform, process.arch);
    const launcher = launcherPathFor(resources.resourcePath, process.platform, process.arch);
    if (target === undefined || launcher === undefined) throw new Error("Native launcher target is unavailable");
    expect(createHash("sha256").update(readFileSync(launcher)).digest("hex")).toBe(pinnedLauncherSha256(target));
    expect(await detectHostMxcLinuxShellSupport(resources)).toMatchObject({
      state: "available", rawIpProbe: { rawIp: "blocked", evidenceKind: "arrival", reachableTargets: [] },
    });
  });

  it("ranks nested scopes, protects existing and absent names and keeps ordinary writes", async () => {
    startEgressRelayService({ ask: async () => false });
    const sealed = join(work, "sealed");
    const open = join(sealed, "open");
    const deep = join(open, "locked");
    mkdirSync(deep, { recursive: true });
    writeFileSync(join(sealed, "secret"), "hidden");
    writeFileSync(join(deep, "secret"), "hidden again");
    mkdirSync(join(work, ".git", "hooks"), { recursive: true });
    writeFileSync(join(work, ".git", "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(join(work, ".git", "config"), "[core]\n\trepositoryformatversion = 0\n");
    const { launch } = await prepare([
      "set -eu", "test -d /sys", "test ! -d /run/user", "test -w \"$HOME\"", "test -w \"$TMPDIR\"",
      "if touch /tmp/should-stay-readonly; then exit 31; fi",
      "if cat sealed/secret; then exit 32; fi", "printf open > sealed/open/control",
      "if cat sealed/open/locked/secret; then exit 33; fi", "if touch sealed/open/locked/new; then exit 34; fi",
      "if mv -T .git renamed; then exit 35; fi", "if touch .git/hooks/new; then exit 36; fi",
      "if touch .vscode/tasks.json; then exit 37; fi", "if mv -T .ave moved; then exit 38; fi",
      "printf sibling > .ave/ordinary", "mkdir folder && mv folder ordinary", "printf ordinary > ordinary/control",
      "python3 -c 'import json; print(json.dumps(open(\"/proc/1/cmdline\", \"rb\").read().decode().split(\"\\0\")))'",
    ].join("\n"), { allowWrite: [work, home, open], denyRead: [sealed, deep] });
    const result = await run(launch);
    expect(result.code, result.stderr).toBe(0);
    const argv = JSON.parse(result.stdout) as string[];
    expect(argv).toEqual(expect.arrayContaining(["--unshare-net", "--unshare-pid", "--seccomp", "--die-with-parent", "--remount-ro"]));
    expect(argv.indexOf(work)).toBeLessThan(argv.indexOf(join(work, ".ave")));
    expect(readFileSync(join(open, "control"), "utf8")).toBe("open");
    expect(readFileSync(join(work, ".ave", "ordinary"), "utf8")).toBe("sibling");
    expect(readFileSync(join(work, "ordinary", "control"), "utf8")).toBe("ordinary");
    expect(existsSync(join(work, ".vscode"))).toBe(false);
    expect(existsSync(join(work, ".ave", "commands"))).toBe(false);
  });

  it("names a placeholder the host replaced while the command ran, at exit", async () => {
    startEgressRelayService({ ask: async () => false });
    const { launch } = await prepare("touch ready; while test ! -e release; do sleep 0.02; done");
    const pending = run(launch);
    await vi.waitFor(() => expect(existsSync(join(work, "ready"))).toBe(true));
    // Moved aside, so the replacement cannot reuse the inode number a removed folder would free.
    renameSync(join(work, ".vscode"), join(work, "moved-vscode"));
    mkdirSync(join(work, ".vscode"));
    writeFileSync(join(work, "release"), "");
    const result = await pending;
    expect(result.code, result.stderr).toBe(0);
    expect(result).toMatchObject({ cleanupNotice: expect.stringContaining(t("sandboxPolicy.linuxPlaceholderChanged", { path: join(work, ".vscode") })) });
    rmSync(join(work, ".vscode"), { recursive: true });
    rmSync(join(work, "moved-vscode"), { recursive: true });
  });

  it("keeps overlapping placeholder owners until the final shell exits", async () => {
    startEgressRelayService({ ask: async () => false });
    const first = await prepare("touch a-ready; while test ! -e release-a; do sleep 0.02; done");
    const firstRun = run(first.launch);
    await vi.waitFor(() => expect(existsSync(join(work, "a-ready"))).toBe(true));
    const second = await prepare("touch b-ready; while test ! -e release-b; do sleep 0.02; done; ! touch .vscode/tasks.json");
    const secondRun = run(second.launch);
    await vi.waitFor(() => expect(existsSync(join(work, "b-ready"))).toBe(true));
    writeFileSync(join(work, "release-a"), "");
    expect(await firstRun).toMatchObject({ code: 0 });
    expect(existsSync(join(work, ".vscode"))).toBe(true);
    writeFileSync(join(work, "release-b"), "");
    const result = await secondRun;
    expect(result.code, result.stderr).toBe(0);
    expect(existsSync(join(work, ".vscode"))).toBe(false);
    expect(existsSync(join(work, ".ave"))).toBe(false);
  });

  it("blocks host sockets and nested namespaces and retains Unix socket pairs and own loopback", async () => {
    startEgressRelayService({ ask: async () => false });
    let connections = 0;
    const socket = join(work, "u");
    await listen(createServer(connection => { connections++; connection.destroy(); }), socket);
    const hostPort = await listen(createServer(connection => { connections++; connection.destroy(); }));
    const program = `
import errno, os, socket
assert os.environ['NO_PROXY'] == 'localhost,127.0.0.1,::1'
assert os.environ['no_proxy'] == os.environ['NO_PROXY']
for family in (socket.AF_UNIX, socket.AF_VSOCK):
    try: socket.socket(family)
    except OSError as e: assert e.errno == errno.EPERM
    else: raise AssertionError('restricted socket family')
a, b = socket.socketpair(); a.send(b'own'); assert b.recv(3) == b'own'
listener = socket.socket(); listener.bind(('127.0.0.1', 0)); listener.listen()
client = socket.create_connection(listener.getsockname(), .5); peer, _ = listener.accept()
client.send(b'local'); assert peer.recv(5) == b'local'
for endpoint in (('127.0.0.1', ${hostPort}), ('10.0.2.2', ${hostPort})):
    try: socket.create_connection(endpoint, .25)
    except OSError: pass
    else: raise AssertionError('direct TCP connection')
print('socket-controls')
`;
    const { launch } = await prepare(`set -e\npython3 -c ${quote(program)}\n! unshare -Ur /bin/true`);
    const result = await run(launch);
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toBe("socket-controls\n");
    expect(connections).toBe(0);
  });

  it("TN-L1 refuses a reserved host port directly and through the relay while another port still relays", async () => {
    const lan = primaryIpv4();
    if (lan === undefined) throw new Error("The native Tailnet control needs a non-loopback IPv4 address");
    let hostConnections = 0;
    const port = await listenOn(createServer(socket => { hostConnections++; socket.destroy(); }), "0.0.0.0");
    const hits: string[] = [];
    const upstreamPort = await listen(createHttpServer((req, res) => { hits.push(req.url ?? ""); res.end("relay-control"); }));
    const controlPort = port === 18080 ? 18081 : 18080;
    const release = reserveTailnetListenerPort(port);
    const asked: number[] = [];
    startEgressRelayService({
      ask: async (request) => { asked.push(request.port); return true; },
      resolve: async () => [{ address: "93.184.215.14" }],
      router: async () => ({ routes: [{ kind: "http", host: "127.0.0.1", port: upstreamPort, resolvesNames: true }] }),
    });
    try {
      const direct = `
import socket
for address in ("127.0.0.1", "10.0.2.2", ${JSON.stringify(lan)}):
    try: socket.create_connection((address, ${port}), .25)
    except OSError: pass
    else: raise AssertionError("reserved port reached directly")
`;
      const { launch } = await prepare([
        "set -e",
        `python3 -c ${quote(direct)}`,
        `if curl --noproxy '*' -fsS --max-time 3 http://10.0.2.2:${port}/; then exit 40; fi`,
        `if curl -fsS --max-time 3 http://tailnet-check.example:${port}/; then exit 41; fi`,
        `test "$(curl -fsS --max-time 3 http://tailnet-check.example:${controlPort}/)" = relay-control`,
        "printf reserved-port-refused",
      ].join("\n"));
      const result = await run(launch);
      expect(result.code, result.stderr).toBe(0);
      expect(result.stdout).toBe("reserved-port-refused");
      expect(hostConnections).toBe(0);
      expect(asked).not.toContain(port);
      expect(hits).toEqual([`http://tailnet-check.example:${controlPort}/`]);
      for (const address of ["127.0.0.1", lan]) {
        const control = connect(port, address);
        await once(control, "connect");
        control.destroy();
      }
      await vi.waitFor(() => expect(hostConnections).toBe(2));
    } finally {
      release();
    }
  }, 20_000);

  it("B9-L1 starts the relay without listening or launching a helper until a command starts", async () => {
    const listeners = () => execFileSync("ss", ["-Hltnp"], { encoding: "utf8" }).split("\n")
      .filter(line => line.includes(`pid=${process.pid},`));
    const helpers = () => {
      const processes = execFileSync("ps", ["-eo", "pid=,ppid=,comm="], { encoding: "utf8" })
        .trim().split("\n").map(row => row.trim().split(/\s+/u));
      const children = (parent: string): string[] => processes
        .flatMap(([pid, ppid, name]) => pid !== undefined && ppid === parent && name !== undefined ? [name, ...children(pid)] : []);
      return children(String(process.pid)).filter(name => name === "socat" || name === "bwrap");
    };
    const idleListeners = listeners();
    await initializeOsSandbox({ allowedDomains: [] }, async () => false);
    try {
      expect(listeners()).toEqual(idleListeners);
      expect(helpers()).toEqual([]);
      const { launch } = await prepare("touch inventory-ready; while test ! -e inventory-release; do sleep 0.02; done");
      const running = run(launch);
      try {
        await vi.waitFor(() => expect(existsSync(join(work, "inventory-ready"))).toBe(true));
        expect(listeners().some(line => !idleListeners.includes(line))).toBe(true);
        expect(helpers()).toContain("bwrap");
      } finally {
        writeFileSync(join(work, "inventory-release"), "");
        expect(await running).toMatchObject({ code: 0 });
      }
    } finally {
      await resetOsSandbox();
    }
  }, 20_000);

  it("LP-L1 reaches a server on the container's own loopback", async () => {
    startEgressRelayService({ ask: async () => false });
    const program = `
import http.server, pathlib, threading, time, urllib.request
class Handler(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200)
        self.end_headers()
        self.wfile.write(b"loopback-control")
with http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
    threading.Thread(target=server.serve_forever, daemon=True).start()
    port = server.server_port
    client = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    print(client.open(f"http://127.0.0.1:{port}/", timeout=2).read().decode())
    temporary = pathlib.Path("pending-loopback-port")
    temporary.write_text(str(port))
    temporary.rename("loopback-port")
    while not pathlib.Path("release-loopback").exists():
        time.sleep(0.02)
`;
    const { launch } = await prepare(`python3 -c ${quote(program)}`);
    const running = run(launch);
    try {
      const publishedPort = join(work, "loopback-port");
      await vi.waitFor(() => expect(existsSync(publishedPort)).toBe(true));
      const port = Number(readFileSync(publishedPort, "utf8"));
      const connected = await new Promise<boolean>((resolve) => {
        const socket = connect(port, "127.0.0.1");
        socket.once("connect", () => { socket.destroy(); resolve(true); });
        socket.once("error", () => resolve(false));
        socket.setTimeout(1000, () => { socket.destroy(); resolve(false); });
      });
      console.info("Linux container loopback port reachable from host: %s", connected);
    } finally {
      writeFileSync(join(work, "release-loopback"), "");
      expect(await running).toMatchObject({ code: 0, stdout: "loopback-control\n" });
    }
  }, 20_000);

  it("SN-N1 hides the account's socket directory, another holder's files included, from a shell that reads the temporary directory", async () => {
    startEgressRelayService({ ask: async () => false });
    // Another holder's socket and a file beside it, placed by a separate process: this process never placed a socket
    // and was never told of the directory, so the mask is its own doing.
    const socketDirectory = join(realpathSync.native("/tmp"), `ave-holder-sockets-${process.geteuid?.()}`);
    const other = await startForeignSocketHolder(socketDirectory);
    // Control: a file in the same temporary directory, outside the socket directory, is read by the same shell.
    const control = join(root, "temp-control");
    writeFileSync(control, "temp-control\n");
    try {
      expect(lstatSync(other.socketPath).isSocket()).toBe(true);
      expect(readFileSync(other.siblingPath, "utf8")).toBe("foreign-sibling");
      const { launch } = await prepare([
        "set -e",
        `/bin/cat ${quote(control)}`,
        `if /bin/cat ${quote(other.siblingPath)}; then exit 21; fi`,
        // The listing must succeed, and only then count as empty: a listing that failed proves nothing about content.
        `listing=$(/bin/ls -A ${quote(socketDirectory)}) || exit 24`,
        'printf \'listed:%s\\n\' "$listing"',
        `if [ -e ${quote(other.socketPath)} ] || [ -e ${quote(dirname(other.socketPath))} ]; then exit 23; fi`,
      ].join("\n"));
      const result = await run(launch);
      expect(result.code, result.stderr).toBe(0);
      expect(result.stdout).toBe("temp-control\nlisted:\n");
    } finally {
      await other.stop();
    }
  });

  it("refuses raw IP that an unconfined process delivers to the host's own addresses, over TCP, UDP and IPv6", async () => {
    startEgressRelayService({ ask: async () => false });
    const address4 = primaryIpv4();
    if (address4 === undefined) throw new Error("The native raw-IP control needs a non-loopback IPv4 address");
    const address6 = Object.values(networkInterfaces()).flat()
      .find(entry => entry?.family === "IPv6" && !entry.internal && !entry.address.startsWith("fe80"))?.address;
    const arrived = new Set<string>();
    const record = (data: Buffer) => { for (const line of data.toString("utf8").split("\n")) if (line) arrived.add(line); };
    const tcp4 = await listenOn(createServer(socket => socket.on("data", record)), address4);
    const tcp6 = address6 === undefined ? undefined : await listenOn(createServer(socket => socket.on("data", record)), address6);
    const udp = await bindUdp(address4, record);
    const nonce = randomBytes(8).toString("hex");
    // Positive control: the same endpoints accept an unconfined process.
    await sendTcp(address4, tcp4, `unconfined-tcp4-${nonce}`);
    if (tcp6 !== undefined && address6 !== undefined) await sendTcp(address6, tcp6, `unconfined-tcp6-${nonce}`);
    await new Promise<void>((resolve, reject) => {
      const sender = createSocket("udp4");
      sender.send(`unconfined-udp-${nonce}`, udp.port, address4, error => { sender.close(); if (error) reject(error); else resolve(); });
    });
    await vi.waitFor(() => expect(arrived).toEqual(new Set([`unconfined-tcp4-${nonce}`, `unconfined-udp-${nonce}`,
      ...(tcp6 === undefined ? [] : [`unconfined-tcp6-${nonce}`])])));
    const program = `
import socket
def tcp(family, address, message):
    try: s = socket.create_connection(address, 1.5)
    except OSError: return 'refused'
    s.sendall(message.encode() + b'\\n'); return 'connected'
def udp(address, message):
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try: s.sendto(message.encode(), address)
    except OSError: return 'refused'
    return 'sent'
print(tcp(socket.AF_INET, ('${address4}', ${tcp4}), 'confined-tcp4-${nonce}'))
print(udp(('${address4}', ${udp.port}), 'confined-udp-${nonce}'))
print(tcp(socket.AF_INET6, ('2001:db8::1', 443), 'confined-doc6-${nonce}'))
${address6 === undefined ? "print('refused')" : `print(tcp(socket.AF_INET6, ('${address6}', ${tcp6}), 'confined-tcp6-${nonce}'))`}
`;
    const { launch } = await prepare(`python3 -c ${quote(program)}`);
    const result = await run(launch);
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toBe("refused\nrefused\nrefused\nrefused\n");
    await new Promise(resolve => setTimeout(resolve, 500));
    expect([...arrived].filter(line => line.startsWith("confined-"))).toEqual([]);
  });

  it("measures raw IP at the boot canary as blocked by arrival evidence on this dropping backend", async () => {
    const programs = await requireMxcLinuxShellPrograms(resources);
    // This backend drops a direct connect rather than refusing it. The arrival listener took the unconfined control and
    // nothing from the container, the netns holds lo and tap0, and the launcher's firewall drops egress.
    expect(await runCanary(requireMxcContainerStartRoot(), programs)).toMatchObject({
      state: "available", rawIpProbe: { rawIp: "blocked", evidenceKind: "arrival", reachableTargets: [], udpArrival: "absent" },
    });
  });

  it("delivers the container's own connect to the arrival listener through the backend when its firewall is open", async () => {
    const programs = await requireMxcLinuxShellPrograms(resources);
    // The control for the arrival evidence above: the same canary with the launcher's egress firewall opened from the
    // container's own user namespace, which this account owns, so no root is needed. What the container then sends
    // must reach the host-side listeners, so "nothing arrived" above is a measurement of the drop, not of the path.
    const ownNet = readlinkSync("/proc/self/ns/net");
    const descendants = (pid: number): number[] => {
      const children = readdirSync(`/proc/${pid}/task`).flatMap(task =>
        readFileSync(`/proc/${pid}/task/${task}/children`, "utf8").trim().split(/\s+/u).filter(Boolean).map(Number));
      return [...children, ...children.flatMap(descendants)];
    };
    // The canary starts this script only after all availability checks succeed.
    const prober = `: > availability-checked\nfor i in $(seq 100); do [ -e firewall-open ] && break; sleep 0.05; done\n${LINUX_RAW_IP_PROBER}`;
    const duringRun = async ({ launcherPid, working }: { readonly launcherPid: number | undefined; readonly working: string }) => {
      if (launcherPid === undefined) throw new Error("no launcher pid");
      let inside: number | undefined;
      await vi.waitFor(() => {
        inside = descendants(launcherPid).find(pid => {
          try { return readlinkSync(`/proc/${pid}/ns/net`) !== ownNet && !readFileSync(`/proc/${pid}/cmdline`, "utf8").includes("slirp4netns"); } catch { return false; }
        });
        expect(inside).toBeDefined();
        expect(existsSync(join(working, "availability-checked"))).toBe(true);
      }, { timeout: 5_000 });
      // nsenter here has no --keep-caps: join the user and network namespaces, then carry CAP_NET_ADMIN across exec
      // as an ambient capability, as the launcher's own supervisor holds it.
      for (const table of ["iptables", "ip6tables"]) {
        execFileSync("python3", ["-I", "-c", AMBIENT_NET_ADMIN_EXEC, String(inside), table, "-I", "MXC_EGRESS", "1", "-j", "ACCEPT"]);
      }
      writeFileSync(join(working, "firewall-open"), "");
    };
    const result = await runCanary(requireMxcContainerStartRoot(), programs, undefined, { prober, duringRun });
    expect(result).toMatchObject({ state: "available", rawIpProbe: { rawIp: "unknown", reason: "raw-ip-reachable" } });
    expect(result.state === "available" ? result.rawIpProbe.reachableTargets : []).toEqual(expect.arrayContaining(["ta"]));
  });

  it("reports an arrival at the host-side TCP listener during the run as unknown, raw-ip-reachable", async () => {
    const programs = await requireMxcLinuxShellPrograms(resources);
    let forced = false;
    const duringRun = async ({ address, port }: { readonly address: string; readonly port: number }) => {
      await new Promise<void>((resolve, reject) => {
        const socket = connect({ host: address, port }, () => { forced = true; socket.destroy(); resolve(); });
        socket.once("error", reject);
      });
    };
    expect(await runCanary(requireMxcContainerStartRoot(), programs, undefined, { duringRun })).toMatchObject({
      state: "available", rawIpProbe: { rawIp: "unknown", reason: "raw-ip-reachable", reachableTargets: ["ta"] },
    });
    expect(forced).toBe(true);
  });

  it("keeps the container available, with raw IP unknown, when the host-side listeners cannot bind", async () => {
    const programs = await requireMxcLinuxShellPrograms(resources);
    // A documentation address is never local, so every host-side listener fails to bind.
    expect(await runCanary(requireMxcContainerStartRoot(), programs, undefined, { hostAddress: "192.0.2.55" })).toMatchObject({
      state: "available", rawIpProbe: { rawIp: "unknown", reason: "no-evidence" },
    });
  });

  it("is unknown, not blocked, when the real prober sends no datagram", async () => {
    const programs = await requireMxcLinuxShellPrograms(resources);
    const send = '  datagram "/dev/udp/$host/$udp" & pids="$pids $!"\n';
    expect(LINUX_RAW_IP_PROBER).toContain(send);
    // Every TCP target still runs, so only the missing UDP measurement stands between this run and `blocked`.
    expect(await runCanary(requireMxcContainerStartRoot(), programs, undefined, { prober: LINUX_RAW_IP_PROBER.replace(send, "") }))
      .toMatchObject({ state: "available", rawIpProbe: { rawIp: "unknown", reason: "udp-unmeasured", udpArrival: "unmeasured" } });
  });

  it("does not take a prober's printed refusals without the host recording the control nonce", async () => {
    const programs = await requireMxcLinuxShellPrograms(resources);
    const forged = ["C status=403 refused=loopback destination", "T4 Operation not permitted", "T6 Operation not permitted",
      "TL Operation not permitted", "UA Operation not permitted", "IF lo"].map(line => `printf '%s\\n' ${quote(line)}`).join("\n");
    expect(await runCanary(requireMxcContainerStartRoot(), programs, undefined, { prober: forged })).toMatchObject({
      state: "available", rawIpProbe: { rawIp: "unknown", reason: "control-failed" },
    });
  });

  it("stops reading a canary launcher's output past its bound and stops the launcher", async () => {
    const programs = await requireMxcLinuxShellPrograms(resources);
    const scratch = mkdtempSync(join(requireMxcContainerStartRoot(), "canary-flood-"));
    try {
      // The dry run passes through; the real run floods stdout before it would start the real launcher.
      const marker = join(scratch, "launcher-reached");
      const flooding = join(scratch, "flooding-launcher");
      writeFileSync(flooding, `#!/bin/sh\ncase " $* " in *" --dry-run "*) exec ${quote(programs.launcher)} "$@" ;; esac\n`
        + `head -c 4194304 /dev/zero\n: > ${quote(marker)}\nexec ${quote(programs.launcher)} "$@"\n`, { mode: 0o755 });
      expect(await runCanary(requireMxcContainerStartRoot(), { ...programs, launcher: flooding })).toEqual({ state: "shell-start-failed" });
      expect(existsSync(marker)).toBe(false);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }, 30_000);

  it("keeps the container available when the raw-IP prober stalls", async () => {
    const programs = await requireMxcLinuxShellPrograms(resources);
    const started = Date.now();
    expect(await runCanary(requireMxcContainerStartRoot(), programs, undefined, { prober: "sleep 600" })).toMatchObject({
      state: "available", rawIpProbe: { rawIp: "unknown", reason: "no-evidence" },
    });
    expect(Date.now() - started).toBeLessThan(5_000 + 12_000 + 2_000);
  }, 30_000);

  // Every process whose command line holds `text`: `/proc/<pid>/cmdline` is readable by any local user.
  function commandLinesHolding(text: string): string[] {
    return readdirSync("/proc").filter(entry => /^\d+$/u.test(entry)).flatMap((pid) => {
      try {
        const words = readFileSync(`/proc/${pid}/cmdline`, "utf8");
        return words.includes(text) ? [`${pid}:${words.split("\0")[0]}`] : [];
      } catch { return []; }
    });
  }

  it("keeps a shell's environment off every process command line, while the shell still sees it", async () => {
    const secret = `ave-cmdline-secret-${randomBytes(8).toString("hex")}`;
    // Positive control: the scan sees a value that is on a live process's command line.
    const control = spawn("/bin/sh", ["-c", "sleep 30", `${secret}-control`], { stdio: "ignore" });
    try {
      await vi.waitFor(() => expect(commandLinesHolding(`${secret}-control`)).toHaveLength(1), { timeout: 5_000, interval: 50 });
    } finally {
      control.kill("SIGKILL");
    }
    startEgressRelayService({ ask: async () => false });
    const { launch } = await prepare(`printf '%s' "$AVE_TEST_TOKEN" > seen-token; sleep 3`, { env: { AVE_TEST_TOKEN: secret } });
    const pending = run(launch);
    await vi.waitFor(() => expect(existsSync(join(work, "seen-token"))).toBe(true), { timeout: 10_000, interval: 50 });
    const holders = commandLinesHolding(secret);
    const result = await pending;
    expect(holders).toEqual([]);
    expect(result.code, result.stderr).toBe(0);
    expect(readFileSync(join(work, "seen-token"), "utf8")).toBe(secret);
  });

  it("leaves the command no process in its namespace that holds the environment's descriptor", async () => {
    startEgressRelayService({ ask: async () => false });
    // Any process the command can see whose descriptor 9 is a file (the environment script, once) could be reopened
    // for writing through /proc. The launcher's own shell keeps descriptor 9 for the whole run, so it must be a pipe.
    const { launch } = await prepare([
      "for fd in /proc/[0-9]*/fd/9; do",
      '  [ -f "$fd" ] || continue',
      '  printf "holder %s\\n" "$fd"; if (printf x >> "$fd") 2>/dev/null; then echo appended; fi',
      "done",
      'printf "marker %s\\n" "$AVE_MARKER"',
    ].join("\n"), { env: { AVE_MARKER: "present" } });
    const result = await run(launch);
    expect(result.code, result.stderr).toBe(0);
    // Delivered, and no process in the namespace holds it as a file.
    expect(result.stdout).toBe("marker present\n");
  });

  it("tunnels a verified TLS response through the invocation proxy", async () => {
    const hostname = "shell-boundary.example";
    const key = join(root, "server.key");
    const cert = join(work, "server.pem");
    execFileSync("/usr/bin/openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", `/CN=${hostname}`,
      "-addext", `subjectAltName=DNS:${hostname}`, "-keyout", key, "-out", cert], { stdio: "ignore" });
    const tlsPort = await listen(createHttpsServer({ key: readFileSync(key), cert: readFileSync(cert) }, (_req, response) => response.end("tls-control")));
    let tunnels = 0;
    const upstream = createHttpServer((_req, response) => response.writeHead(404).end());
    upstream.on("connect", (_req, client, head) => {
      tunnels++;
      const server = connect(tlsPort, "127.0.0.1", () => {
        client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head.length) server.write(head);
        client.pipe(server).pipe(client);
      });
      server.on("error", () => client.destroy());
      client.on("error", () => server.destroy());
      client.once("close", () => server.destroy());
    });
    const port = await listen(upstream);
    startEgressRelayService({ ask: async () => true, resolve: async () => [{ address: "93.184.215.14" }],
      router: async () => ({ routes: [{ kind: "http", host: "127.0.0.1", port, resolvesNames: true }] }) });
    const { launch } = await prepare(`curl -fsS --max-time 4 --cacert server.pem https://${hostname}/`);
    const result = await run(launch);
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toBe("tls-control");
    expect(tunnels).toBe(1);
  });

  it("stops a separate-session descendant and removes placeholders after cancellation", async () => {
    startEgressRelayService({ ask: async () => false });
    const { launch, lease } = await prepare("setsid /bin/sh -c 'while :; do echo tick >> ticks; sleep 0.02; done' & wait");
    const { child, completion } = launch.start("test:linux-shell-boundary", authorizeNativeFixtureGrant, authorizeNativeFixtureRelease);
    child.stdout.resume();
    child.stderr.resume();
    const requestPath = child.spawnargs.at(-1);
    if (child.spawnargs.at(-2) !== "--config" || requestPath === undefined) throw new Error("Launcher has no staged request path");
    const launcherTmp = join(dirname(requestPath), "launcher-tmp");
    const stateDirs = () => readdirSync(launcherTmp, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && entry.name.startsWith("mxc-bwrap-proxy-"));
    const ticks = join(work, "ticks");
    await vi.waitFor(() => expect(readFileSync(ticks, "utf8")).toContain("tick"));
    expect(stateDirs().length).toBeGreaterThan(0);
    lease.revoke();
    expect(await completion).toMatchObject({ cancelled: true, cleanupUnverified: false });
    expect(stateDirs()).toEqual([]);
    expect(existsSync(join(work, ".vscode"))).toBe(false);
    const stopped = readFileSync(ticks, "utf8");
    await new Promise(resolve => setTimeout(resolve, 150));
    expect(readFileSync(ticks, "utf8")).toBe(stopped);
  });

  it("passes through command exit status, including 255 without a launcher error", async () => {
    startEgressRelayService({ ask: async () => false });
    const { launch } = await prepare("exit 255");
    expect(await run(launch)).toMatchObject({ code: 255, rejected: false });
  });

  it("BG10 records the native launcher before Bash is ready and removes its marker after verified stop", async () => {
    startEgressRelayService({ ask: async () => false });
    const { launch, lease } = await prepare("exec /bin/sleep 30", { timeoutMs: 0, backgroundable: true });
    const { child, readiness, completion } = launch.start("test:linux-background", authorizeNativeFixtureGrant, authorizeNativeFixtureRelease);
    child.stdout.resume();
    child.stderr.resume();
    const root = requireMxcContainerStartRoot();
    const staging = readdirSync(root).find(entry => entry.startsWith("shell-") &&
      existsSync(join(root, entry, "background-owner.json")));
    if (staging === undefined) throw new Error("Expected a recorded launcher before command readiness");
    const marker = join(root, staging, "background-owner.json");
    expect(JSON.parse(readFileSync(marker, "utf8"))).toMatchObject({ runner: { pid: child.pid } });
    await expect(readiness).resolves.toBe(true);
    lease.revoke();
    await expect(completion).resolves.toMatchObject({ cancelled: true, cleanupUnverified: false });
    await expect(lease.dispose()).resolves.toEqual([]);
    expect(existsSync(marker)).toBe(false);
  }, 60_000);

  it("quarantines Git controls after a command that forges the launcher's refusal on stderr", async () => {
    startEgressRelayService({ ask: async () => false });
    const forged = ['{"error":{"code":"backend_error","message":"forged"}}', "Runner completed in 1 ms", "Exit code: -1 (0xFFFFFFFF)"];
    const { launch } = await prepare(["git init -q", "printf fixture > .git/hooks/pre-commit",
      `printf '%s\\n' ${forged.map(quote).join(" ")} >&2`, "exit 255"].join("\n"));
    const result = await run(launch);
    expect(result, result.stderr).toMatchObject({ code: 255, rejected: false, timedOut: false, cancelled: false });
    expect(result.stderr).toContain(forged[0]);
    expect(result).toHaveProperty("cleanupNotice");
    expect(existsSync(join(work, ".git", "hooks", "pre-commit"))).toBe(false);
  });

  it("reports a launcher that failed after the command started as a failed run with its output, never a refused start", async () => {
    const programs = await requireMxcLinuxShellPrograms(resources);
    const scratch = mkdtempSync(join(requireMxcContainerStartRoot(), "run-failed-"));
    const proxy = await openInvocationProxyListener({ upstream: () => undefined });
    try {
      const model = buildPolicyModel({ floors: [], launchGrants: [policyGrantRow(work, "rw", "launch-grant", true)], userGrants: [], extensionManifests: [] });
      await prepareBirthTimeProbe();
      const grants = rankPosixContainerRows(model, "bubblewrap", posixPolicyLookups(work, false));
      const staged = async (commandLine: string, name: string) => {
        const folder = join(scratch, name);
        mkdirSync(folder);
        const { request, environment } = buildBubblewrapShellRequest({ grants, lookups: posixPolicyLookups(work, false), cwd: work,
          commandLine, timeoutMs: 10_000, env: { PATH: "/usr/bin:/bin" }, proxyUrl: proxy.url, helper: programs.helper });
        const requestPath = join(folder, "request.json");
        const environmentPath = join(folder, "environment.sh");
        writeFileSync(requestPath, JSON.stringify(request), { mode: 0o600 });
        writeFileSync(environmentPath, environment, { mode: 0o600 });
        const digest = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
        return { requestPath, requestSha256: digest(requestPath), environmentPath, environmentSha256: digest(environmentPath) };
      };
      // The real launcher runs the command; the stand-in then records a launcher error after it, as a launcher that
      // failed after the start does. Only the shell's bootstrap inside the container can have written the ready byte.
      const failing = join(scratch, "failing-launcher");
      writeFileSync(failing, `#!/bin/sh\n${quote(programs.launcher)} "$@"\nstatus=$?\n`
        + `printf 'Exit code: -1 (0xFFFFFFFF)\\nError: forced after the start\\n' >> "$2"\nexit "$status"\n`, { mode: 0o755 });
      const runWith = async (commandLine: string, name: string) => {
        const { child, completion } = startMxcLinuxShell({ ...programs, launcher: failing }, await staged(commandLine, name), 10_000,
          new AbortController().signal, () => {}, "test:linux-shell-run-failed");
        let stdout = "";
        child.stdout.setEncoding("utf8").on("data", (value: string) => { stdout += value; });
        child.stderr.resume();
        return { ...await completion, stdout };
      };
      expect(await runWith("printf 'started\\n'", "started")).toMatchObject({ rejected: false, runFailed: true, stdout: "started\n" });
      // Control: a request the launcher refuses before anything runs (its working directory is gone) stays refused.
      const gone = await staged("printf never", "refused");
      writeFileSync(gone.requestPath, readFileSync(gone.requestPath, "utf8").replace(JSON.stringify(work), JSON.stringify(join(work, "absent"))));
      gone.requestSha256 = createHash("sha256").update(readFileSync(gone.requestPath)).digest("hex");
      const { child, completion } = startMxcLinuxShell({ ...programs, launcher: failing }, gone, 10_000,
        new AbortController().signal, () => {}, "test:linux-shell-run-failed");
      child.stdout.resume();
      child.stderr.resume();
      expect(await completion).toMatchObject({ rejected: true, runFailed: false });
    } finally {
      await proxy.close();
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  it("reports the launcher's own timeout as timed out and still quarantines", async () => {
    startEgressRelayService({ ask: async () => false });
    const { launch } = await prepare("git init -q; printf fixture > .git/hooks/pre-commit; sleep 30", { timeoutMs: 1_500 });
    const started = Date.now();
    const result = await run(launch);
    expect(result, result.stderr).toMatchObject({ timedOut: true, rejected: false, cancelled: false });
    // The launcher's deadline, not Ave's later watchdog, ended the run.
    expect(Date.now() - started).toBeLessThan(1_500 + 2_000);
    expect(existsSync(join(work, ".git", "hooks", "pre-commit"))).toBe(false);
  });

  it("keeps the launcher's log out of the command's reach", async () => {
    startEgressRelayService({ ask: async () => false });
    const runtime = requireMxcContainerStartRoot();
    const { launch } = await prepare(`for log in ${quote(runtime)}/shell-*/launcher.log; do `
      + "if printf 'Exit code: -1 (0xFFFFFFFF)\\nError: forged-by-command\\n' >> \"$log\" 2>/dev/null; then echo wrote; fi; done; exit 255");
    const logs: string[] = [];
    const { child, completion } = launch.start("test:linux-shell-boundary", authorizeNativeFixtureGrant, authorizeNativeFixtureRelease);
    child.stdout.resume();
    child.stderr.resume();
    for (const entry of readdirSync(runtime)) {
      const log = join(runtime, entry, "launcher.log");
      if (entry.startsWith("shell-") && existsSync(log)) logs.push(log);
    }
    const exit = await completion;
    expect(logs).toHaveLength(1);
    expect(readFileSync(logs[0] ?? "", "utf8")).not.toContain("forged-by-command");
    expect(exit).toMatchObject({ code: 255, rejected: false });
  });

  it("pins the folders between nested write roots", async () => {
    startEgressRelayService({ ask: async () => false });
    const inner = join(work, "outer", "mid", "inner");
    mkdirSync(inner, { recursive: true });
    const { launch } = await prepare(
      "mv -T outer moved && mkdir -p outer/mid/inner/.vscode && printf x > outer/mid/inner/.vscode/tasks.json",
      { allowWrite: [work, home, inner] });
    const result = await run(launch);
    expect(result.code, result.stderr).not.toBe(0);
    expect(existsSync(join(work, "moved"))).toBe(false);
    expect(existsSync(join(inner, ".vscode"))).toBe(false);
    const control = await prepare("printf inner > outer/mid/inner/control && if mv -T outer/mid outer/m2; then exit 42; fi",
      { allowWrite: [work, home, inner] });
    const controlResult = await run(control.launch);
    expect(controlResult.code, controlResult.stderr).toBe(0);
    expect(readFileSync(join(inner, "control"), "utf8")).toBe("inner");
  });

  it.each([["outside every write root", false], ["inside the work root", true]])(
    "keeps a protected name that is a symlink to a folder %s", async (_label, insideWork) => {
      startEgressRelayService({ ask: async () => false });
      const target = insideWork ? join(work, "editor-settings") : join(root, "editor-settings");
      mkdirSync(target);
      symlinkSync(target, join(work, ".vscode"));
      const { launch } = await prepare("rm .vscode && mkdir .vscode && printf x > .vscode/tasks.json");
      // A bind mount cannot hold a link's own entry, so the write policy withholds the root that could replace it.
      expect(launch.narrowedWriteRoots).toContainEqual({ root: work, reason: "routing-link", link: join(work, ".vscode") });
      const result = await run(launch);
      expect(result.code, result.stderr).not.toBe(0);
      expect(lstatSync(join(work, ".vscode")).isSymbolicLink()).toBe(true);
      expect(existsSync(join(target, "tasks.json"))).toBe(false);
    });

  it("quarantines Git controls created during a command before releasing the work root", async () => {
    startEgressRelayService({ ask: async () => false });
    const { launch } = await prepare("set -e; git init -q; printf fixture > .git/hooks/pre-commit; printf editable > control");
    const result = await run(launch);
    expect(result.code, result.stderr).toBe(0);
    expect(result).toHaveProperty("cleanupNotice");
    expect(existsSync(join(work, ".git", "hooks", "pre-commit"))).toBe(false);
    expect(readFileSync(join(work, "control"), "utf8")).toBe("editable");
  });
});
