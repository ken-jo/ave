// A local server approved in Settings, confined on Windows from a user folder: the real manager, supervisor, container and relay.
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { afterEach, beforeAll, describe, expect, it, type TestContext, vi } from "vitest";
import { initializeAveHomeFixture, protectAveHomeFixture } from "../../__tests__/support/ave-home-privacy.js";
import { makeMcpTrustManager } from "../../__tests__/support/mcp-trust.js";
import { requireMxcCapability } from "../../__tests__/support/mxc-capability.js";
import { openMxcMachineFixture } from "../../__tests__/support/mxc-machine-fixture.js";
import { traceMxcNativeSupervisor } from "../../__tests__/support/mxc-native-supervisor-trace.js";
import { mxcFixtureBootstrapSha256 } from "../../__tests__/support/mxc-supervisor-install.js";
import { planWindowsSandbox } from "../../boot/steps/windows-sandbox-plan.js";
import { configureHostResources } from "../../main/host-resources.js";
import { startEgressRelayService, stopEgressRelayService } from "../../permissions/egress-relay/relay.js";
import { createEgressAskRuntimeCallback } from "../../permissions/egress-runtime.js";
import { assertMxcHolderRuntime } from "../../permissions/mxc-extension-process.js";
import { establishMxcRuntimeRoot } from "../../permissions/mxc-runtime-root.js";
import { assertHostWxcExecPin, getHostWxcExecIdentity } from "../../permissions/mxc-windows.js";
import { PermissionManager } from "../../permissions/permission-manager.js";
import * as sandboxCapability from "../../permissions/sandbox-capability.js";
import { publishWindowsExtensionBootLauncher } from "../../permissions/windows-extension-start-integrity.js";
import { _resetAveHomePrivacyForTest, aveHome } from "../../shared/ave-home.js";
import { setAveHomeConfigurationOwner } from "../../shared/ave-home-configuration-access.js";
import { errorMessage } from "../../shared/error-message.js";
import { windowsSystemRoot } from "../../shared/windows-system-path.js";
import { spawnMxcBundledHolder } from "../../sandbox/wrap-bundled-command.js";
import { initializeOsSandbox, resetOsSandbox } from "../../permissions/os-sandbox.js";
import { bindExtensionFileDenies, savedFileDenies } from "../../permissions/rules/scoped-rule-matcher.js";
import { isWindowsPathAtOrUnder } from "../../shared/windows-paths/containment.js";
import { mcpSelectionPath } from "../windows-mcp-selection.js";

vi.unmock("../../shared/windows-boot-path-facts.js");

const APPROVED_SITE = "approved.example";
const OTHER_SITE = "other.example";
const ADDRESSES: Record<string, string> = { [APPROVED_SITE]: "93.184.216.34", [OTHER_SITE]: "93.184.216.35" };
const REFUSED = { ok: false, code: expect.stringMatching(/^(?:EPERM|EACCES)$/u) };

// One tool runs one operation and answers with what the operating system said. The journal in HOME survives a lost pipe.
const SERVER = String.raw`
const fs = require("node:fs"), http = require("node:http"), os = require("node:os"), path = require("node:path");
const instance = require("node:crypto").randomUUID();
const note = (text) => {
  try { fs.appendFileSync(path.join(process.env.HOME || "", process.argv[2]), text + "\n"); }
  catch (error) { process.stderr.write("journal " + error.code + ": " + text + "\n"); }
};
process.on("uncaughtException", (error) => { note("uncaught " + error.stack); process.exit(70); });
note("start pid=" + process.pid + " image=" + process.execPath);
const attempt = (work) => {
  try { return { ok: true, ...work() }; }
  catch (error) { return { ok: false, code: error.code || String(error) }; }
};
const connect = (host) => new Promise((resolve) => {
  const proxy = new URL(process.env.HTTPS_PROXY);
  const headers = { host: host + ":443" };
  if (proxy.username) headers["proxy-authorization"] = "Basic "
    + Buffer.from(decodeURIComponent(proxy.username) + ":" + decodeURIComponent(proxy.password)).toString("base64");
  const request = http.request({ host: proxy.hostname, port: proxy.port, method: "CONNECT", path: host + ":443", headers, agent: false });
  request.setTimeout(20000, () => request.destroy(new Error("proxy timeout")));
  request.on("error", (error) => resolve({ ok: false, code: error.code || String(error) }));
  request.on("connect", (response, socket) => {
    const status = response.statusCode;
    socket.on("error", (error) => resolve({ ok: false, status, code: error.code || String(error) }));
    if (status !== 200) { socket.destroy(); return resolve({ ok: false, status, reason: response.headers["x-proxy-error"] }); }
    socket.once("data", (chunk) => { socket.destroy(); resolve({ ok: true, status, echo: chunk.toString() }); });
    socket.once("close", () => resolve({ ok: false, status, code: "closed without data" }));
    socket.write("ping");
  });
  request.end();
});
const operations = {
  facts: () => ({ ok: true, instance, image: process.execPath, home: process.env.HOME, profile: os.homedir() }),
  read: ({ file }) => attempt(() => ({ text: fs.readFileSync(file, "utf8") })),
  write: ({ file, text }) => attempt(() => { fs.writeFileSync(file, text); }),
  connect: ({ host }) => connect(host),
};
const text = { type: "string" };
const tool = { name: "run", description: "Run one operation",
  inputSchema: { type: "object", properties: { op: text, file: text, text, host: text }, required: ["op"] } };
require("node:readline").createInterface({ input: process.stdin }).on("line", async (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  let reply = { error: { code: -32601, message: "Method not found" } };
  if (method === "initialize") reply = { result: { protocolVersion: params.protocolVersion, capabilities: { tools: {} },
    serverInfo: { name: "settings-fixture", version: "1" } } };
  if (method === "tools/list") reply = { result: { tools: [tool] } };
  if (method === "tools/call") {
    const answer = await operations[params.arguments.op](params.arguments);
    note(JSON.stringify(params.arguments) + " -> " + JSON.stringify(answer));
    reply = { result: { content: [{ type: "text", text: JSON.stringify(answer) }] } };
  }
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, ...reply }) + "\n");
});
`;

// Shared by every case because all of them use the one configuration file of this Ave home.
const stored = new Map<string, string>();
const secrets = {
  getSecret: async (key: string) => stored.get(key) ?? null,
  setSecret: async (key: string, value: string) => { stored.set(key, value); },
  deleteSecret: async (key: string) => { stored.delete(key); },
};

async function startFakeUpstream() {
  const seen: string[] = [];
  const sockets = new Set<Socket>();
  const server = http.createServer((_request, response) => { response.writeHead(400).end(); });
  server.on("connection", socket => { sockets.add(socket); });
  server.on("connect", (request, socket) => {
    seen.push(request.url ?? "");
    socket.on("error", () => socket.destroy());
    socket.on("data", (chunk: Buffer) => { socket.write(`echo:${chunk.toString()}`); });
    socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
  });
  await new Promise<void>(resolve => { server.listen(0, "127.0.0.1", resolve); });
  return {
    seen,
    port: (server.address() as AddressInfo).port,
    close: () => new Promise<void>(resolve => {
      for (const socket of sockets) socket.destroy();
      server.close(() => resolve());
    }),
  };
}

function profileKeys(): string[] {
  try { return readdirSync(join(aveHome(), "mcp-profiles")); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

interface ApprovedServer {
  readonly manager: ReturnType<typeof makeMcpTrustManager>;
  readonly id: string;
  readonly command: string;
  readonly entry: string;
  readonly install: string;
  readonly approved: string;
  readonly sibling: string;
  /** The private HOME that the approval created. */
  readonly home: string;
  readonly upstream: Awaited<ReturnType<typeof startFakeUpstream>>;
  ask(op: "facts" | "read" | "write" | "connect", input?: { file?: string; text?: string; host?: string }): Promise<Record<string, unknown>>;
}

/** Copy a server into a user folder, approve it as Settings does and run the case against the confined process. */
async function withApprovedServer(context: TestContext, id: string, run: (server: ApprovedServer) => Promise<void>,
  /** Before the start, with the folder the server may write. */
  prepare?: (approved: string) => Promise<void>): Promise<void> {
  const trace = traceMxcNativeSupervisor(id);
  if (trace) context.onTestFinished(trace.finish);
  const sourceResources = { resourcePath: join(process.cwd(), "resources"), isPackaged: false };
  configureHostResources(sourceResources);
  const mxc = await requireMxcCapability(context.skip);
  await initializeAveHomeFixture(aveHome());
  setAveHomeConfigurationOwner({ hasSingleInstanceLock: () => true });
  const executable = process.execPath;
  const fixture = await openMxcMachineFixture("Ave-Mcp-Settings-", process.env.AVE_TEST_NODE_EXEC_PATH ?? executable);
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "mcp-settings-")));
  const upstream = await startFakeUpstream();
  const manager = makeMcpTrustManager(join(aveHome(), "governance", "mcp-policy.json"), mcpSelectionPath(aveHome()), secrets);
  const journal = `${id}.log`;
  const knownProfiles = new Set(profileKeys());
  const newProfiles = () => profileKeys().filter(key => !knownProfiles.has(key)).map(key => join(aveHome(), "mcp-profiles", key, "home"));
  try {
    const [folder, approved, sibling] = ["server", "approved", "sibling"].map(name => {
      const path = join(root, name);
      mkdirSync(path);
      return path;
    }) as [string, string, string];
    const command = join(folder, "node.exe");
    copyFileSync(fixture.executable, command);
    const entry = join(folder, "entry.cjs");
    writeFileSync(entry, SERVER);
    writeFileSync(join(sibling, "known.txt"), "sibling data");

    establishMxcRuntimeRoot();
    process.execPath = fixture.executable;
    configureHostResources({ resourcePath: fixture.resources, isPackaged: true });
    const launcher = getHostWxcExecIdentity();
    assertHostWxcExecPin(launcher);
    publishWindowsExtensionBootLauncher(launcher);
    vi.stubGlobal("__AVE_WINDOWS_JOB_SHA256__", mxcFixtureBootstrapSha256(fixture.resources));
    await assertMxcHolderRuntime();
    const { substrate } = planWindowsSandbox({
      shellRequested: false, workerRequested: true, mxc, extensionMxc: { state: "available" }, windowsBuild: null,
    });
    expect(substrate.extensionPlan).toMatchObject({ selectedBackend: "mxc", readiness: "ready" });
    sandboxCapability.setWindowsSandboxSubstrate(substrate);
    startEgressRelayService({
      ask: createEgressAskRuntimeCallback({
        approvalGate: { requestAndWait: async () => { throw new Error("A server connection must not open an approval card"); } },
        shellAskEnabled: () => false,
        permissionManager: new PermissionManager(join(root, "permissions.json")),
      }),
      resolve: async host => [{ address: ADDRESSES[host] ?? "93.184.216.36", family: 4 }],
      router: async () => ({ routes: [{ kind: "http", host: "127.0.0.1", port: upstream.port }] }),
    });

    await prepare?.(approved);
    await manager.addConfig({ id, transport: "stdio", command, args: [entry, journal] });
    const review = (await manager.getManagementState()).servers[id];
    if (!review) throw new Error("The saved server has no Settings review");
    const started = await manager.startServer(id, review.fingerprint, {
      mode: "on", accessRevision: review.accessRevision, access: { sites: [APPROVED_SITE], deniedSites: [], folders: [approved] },
    }, () => true).catch((error: unknown) => {
      throw new Error(`The approved server did not start or answered no handshake: ${errorMessage(error)}`, { cause: error });
    });
    expect(started).toEqual({ connected: true });
    const profiles = newProfiles();
    expect(profiles).toHaveLength(1);

    await run({
      manager, id, command, entry, install: dirname(fixture.resources), approved, sibling, upstream,
      home: realpathSync.native(profiles[0] ?? ""),
      async ask(op, input) {
        const { text } = await manager.callTool(id, "run", { op, ...input }).catch((error: unknown) => {
          throw new Error(`The server gave no answer to ${op}: ${errorMessage(error)}`, { cause: error });
        });
        let answer: unknown;
        try { answer = JSON.parse(text); } catch { /* Reported below with the text. */ }
        if (typeof answer !== "object" || answer === null || !("ok" in answer)) {
          throw new Error(`The server printed no usable answer to ${op}: ${JSON.stringify(text)}`);
        }
        return answer as Record<string, unknown>;
      },
    });
  } catch (error) {
    const evidence = await describeServer(manager, id, newProfiles().map(home => join(home, journal)), upstream.seen);
    if (error instanceof Error) error.message += `\n${evidence}`;
    throw error;
  } finally {
    try {
      await manager.disconnectAll();
    } finally {
      bindExtensionFileDenies(async () => []);
      await resetOsSandbox();
      process.execPath = executable;
      configureHostResources(sourceResources);
      sandboxCapability.__resetWindowsSandboxSubstrateForTest();
      vi.unstubAllGlobals();
      await stopEgressRelayService();
      await upstream.close();
      rmSync(root, { recursive: true, force: true });
      fixture.dispose();
    }
  }
}

async function describeServer(manager: ApprovedServer["manager"], id: string, journals: string[], upstream: string[]): Promise<string> {
  const lines = journals.map(path => {
    try { return readFileSync(path, "utf8"); } catch (error) { return `no journal (${errorMessage(error)})`; }
  });
  const management = await manager.getManagementState().then(({ servers }) => servers[id], errorMessage);
  return `Server journal:\n${lines.join("\n") || "no profile was created"}\nHost view: ${JSON.stringify({
    management, wrapped: sandboxCapability.isMcpServerWrapped(id), states: manager.listServers(), upstream,
  }, null, 2)}`;
}

afterEach(() => {
  publishWindowsExtensionBootLauncher(undefined);
  setAveHomeConfigurationOwner(undefined);
  _resetAveHomePrivacyForTest();
});

describe.runIf(process.platform === "win32")("a local MCP server approved in Settings", () => {
  // Once: a repeat would take SYSTEM off the profiles that earlier cases created, and Windows then refuses the container.
  beforeAll(() => protectAveHomeFixture(aveHome()));

  it("starts confined from an ordinary user folder with its own HOME", { timeout: 240_000 }, async context => {
    await withApprovedServer(context, "settings-start", async ({ manager, id, command, entry, install, sibling, home, ask }) => {
      expect(isWindowsPathAtOrUnder(command, install)).toBe(false);
      expect(sandboxCapability.isMcpServerWrapped(id)).toBe(true);
      expect((await manager.getManagementState()).servers[id]).toMatchObject({ route: "contained", trusted: true });

      const facts = await ask("facts");
      expect(realpathSync.native(String(facts.image))).toBe(command);
      expect(realpathSync.native(String(facts.home))).toBe(home);
      expect(realpathSync.native(String(facts.profile))).toBe(home);
      expect(home).not.toBe(realpathSync.native(homedir()));
      expect(await ask("write", { file: join(home, "own.txt"), text: "own" })).toEqual({ ok: true });
      expect(readFileSync(join(home, "own.txt"), "utf8")).toBe("own");

      // The same read succeeds beside the server and is refused for a file the host can read.
      expect(await ask("read", { file: entry })).toEqual({ ok: true, text: SERVER });
      const known = join(sibling, "known.txt");
      expect(readFileSync(known, "utf8")).toBe("sibling data");
      expect(await ask("read", { file: known })).toEqual(REFUSED);
    });
  });

  it("writes into the approved folder and not into its sibling", { timeout: 240_000 }, async context => {
    await withApprovedServer(context, "settings-folder", async ({ approved, sibling, ask }) => {
      expect(await ask("write", { file: join(approved, "new.txt"), text: "from the server" })).toEqual({ ok: true });
      expect(readFileSync(join(approved, "new.txt"), "utf8")).toBe("from the server");

      expect(await ask("write", { file: join(sibling, "new.txt"), text: "from the server" })).toEqual(REFUSED);
      expect(await ask("write", { file: join(sibling, "known.txt"), text: "from the server" })).toEqual(REFUSED);
      expect(readdirSync(sibling)).toEqual(["known.txt"]);
      expect(readFileSync(join(sibling, "known.txt"), "utf8")).toBe("sibling data");
    });
  });

  it("reaches an approved site through the relay and not another one", { timeout: 240_000 }, async context => {
    await withApprovedServer(context, "settings-site", async ({ manager, id, upstream, ask }) => {
      expect(await ask("connect", { host: APPROVED_SITE })).toEqual({ ok: true, status: 200, echo: "echo:ping" });
      expect(await ask("connect", { host: OTHER_SITE })).toMatchObject({ ok: false, status: 403 });
      // The relay still answers after the refusal.
      expect(await ask("connect", { host: APPROVED_SITE })).toEqual({ ok: true, status: 200, echo: "echo:ping" });

      const target = `${ADDRESSES[APPROVED_SITE]}:443`;
      expect(upstream.seen).toEqual([target, target]);
      expect((await manager.getManagementState()).servers[id]?.blockedSites).toEqual([OTHER_SITE]);
    });
  });

  /** Made-up files in the folder the server may write, closed by these saved rules. */
  const withRules = (...rules: string[]) => async (approved: string): Promise<void> => {
    mkdirSync(join(approved, "deep"));
    for (const name of ["key.txt", "fixed.txt", "open.txt"]) writeFileSync(join(approved, "deep", name), name);
    bindExtensionFileDenies(async () => [savedFileDenies(approved, rules.map(pattern => ({ pattern, action: "deny" as const })))].filter(denies => denies !== undefined));
  };

  let listsBefore: readonly string[] = [];
  const accessLists = (approved: string): readonly string[] => [approved, join(approved, "deep"), join(approved, "deep", "key.txt")].map(path => {
    const { status, stdout } = spawnSync(join(windowsSystemRoot(), "System32", "icacls.exe"), [path], { encoding: "utf8", windowsHide: true });
    expect(status).toBe(0);
    return stdout;
  });

  it("starts with only the files closed that the person closed", { timeout: 240_000 }, async context => {
    await withApprovedServer(context, "settings-closed", async ({ id, approved, ask }) => {
      expect(sandboxCapability.isMcpServerWrapped(id)).toBe(true);
      const file = (name: string): string => join(approved, "deep", name);
      expect(await ask("read", { file: file("open.txt") })).toEqual({ ok: true, text: "open.txt" });
      expect(await ask("write", { file: file("open.txt"), text: "changed" })).toEqual({ ok: true });
      expect(await ask("read", { file: file("key.txt") })).toEqual(REFUSED);
      expect(await ask("write", { file: file("key.txt"), text: "changed" })).toEqual(REFUSED);
      expect(await ask("read", { file: file("fixed.txt") })).toEqual({ ok: true, text: "fixed.txt" });
      expect(await ask("write", { file: file("fixed.txt"), text: "changed" })).toEqual(REFUSED);
      expect(["open.txt", "key.txt", "fixed.txt"].map(name => readFileSync(file(name), "utf8"))).toEqual(["changed", "key.txt", "fixed.txt"]);
    }, withRules("Read(deep/key.txt)", "Edit(deep/fixed.txt)"));
  });

  it.for(["reads", "writes"] as const)("starts beside another one that %s the same folder, and the file stays closed for both", { timeout: 240_000 }, async (use, context) => {
    await withApprovedServer(context, `settings-beside-${use}`, async ({ manager, command, entry, approved, ask }) => {
      const key = join(approved, "deep", "key.txt"), open = join(approved, "deep", "open.txt");
      const folders = [dirname(entry), ...(use === "reads" ? [approved] : [])];
      const second = await spawnMxcBundledHolder({
        label: "second", command, args: [entry, "second.log"], baseEnv: { SYSTEMROOT: windowsSystemRoot(), PATH: join(windowsSystemRoot(), "System32") }, holderEnv: {},
        allowRead: folders, ownedReadRoots: folders, allowWrite: use === "writes" ? [approved] : [],
        egressOwner: { kind: "worker", role: "mcp-server", pluginId: undefined, instanceId: "second" },
      });
      try {
        const answers = createInterface({ input: second.process.stdout })[Symbol.asyncIterator]();
        const askSecond = async (op: "read" | "write", input: { file: string; text?: string }): Promise<unknown> => {
          second.process.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { arguments: { op, ...input } } })}\n`);
          const line = await answers.next();
          if (line.done === true) throw new Error("The second server ended without an answer");
          return JSON.parse(JSON.parse(line.value).result.content[0].text);
        };
        expect(await ask("read", { file: key })).toEqual(REFUSED);
        expect(await askSecond("read", { file: key })).toEqual(REFUSED);
        expect(await ask("read", { file: open })).toEqual({ ok: true, text: "open.txt" });
        expect(await askSecond("read", { file: open })).toEqual({ ok: true, text: "open.txt" });
        expect(await askSecond("write", { file: open, text: "open.txt" })).toEqual(use === "writes" ? { ok: true } : REFUSED);

        await manager.disconnectAll();
        expect(await askSecond("read", { file: key })).toEqual(REFUSED);
        expect(await askSecond("read", { file: open })).toEqual({ ok: true, text: "open.txt" });
      } finally { await second.release(); }
      expect(accessLists(approved)).toEqual(listsBefore);
      expect(readFileSync(key, "utf8")).toBe("key.txt");
    }, async approved => {
      await withRules("Read(deep/key.txt)")(approved);
      listsBefore = accessLists(approved);
    });
  });

  it("does not start when a rule closes its whole folder, and names the rule", { timeout: 240_000 }, async context => {
    const run = vi.fn(async () => {});
    await expect(withApprovedServer(context, "settings-closed-folder", run, withRules("Read(**)"))).rejects.toThrow("Read(**)");
    expect(run).not.toHaveBeenCalled();
  });

  it("does not start with a deny of another source at the same place", { timeout: 240_000 }, async context => {
    const run = vi.fn(async () => {});
    await expect(withApprovedServer(context, "settings-older-deny", run, async approved => {
      await withRules("Read(deep/key.txt)")(approved);
      await initializeOsSandbox({ allowedDomains: [], denyRead: [join(approved, "deep", "key.txt")], windows: { externalConfinement: true } }, async () => false);
    })).rejects.toThrow("did not start");
    expect(run).not.toHaveBeenCalled();
  });

  it("keeps a file in its HOME across a stop and a new start", { timeout: 240_000 }, async context => {
    await withApprovedServer(context, "settings-restart", async ({ manager, id, home, ask }) => {
      const first = await ask("facts");
      const file = join(home, "kept.txt");
      expect(await ask("write", { file, text: String(first.instance) })).toEqual({ ok: true });

      await manager.killSwitch(id);
      expect(sandboxCapability.isMcpServerWrapped(id)).toBe(false);
      expect(readFileSync(file, "utf8")).toBe(first.instance);

      expect(await manager.startServer(id, undefined, undefined, () => true)).toEqual({ connected: true });
      expect(sandboxCapability.isMcpServerWrapped(id)).toBe(true);
      const second = await ask("facts");
      expect(second.instance).not.toBe(first.instance);
      expect(second.home).toBe(first.home);
      expect(await ask("read", { file })).toEqual({ ok: true, text: first.instance });
    });
  });
});
