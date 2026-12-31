import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { withSourceHostResources } from "../../__tests__/support/source-host-resources.js";
import type { SandboxAskCallback } from "../sandbox-config-types.js";
import { connect, createServer, type Socket, type AddressInfo } from "node:net";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EgressApprovalAnswer, EgressApprovalRequest } from "../egress-ask.js";
import { createEgressAskCallback } from "../../__tests__/support/egress-permission.js";
import { EgressGrantStore } from "../egress-grants.js";
import { openEgressInvocation, type EgressInvocationOwner } from "../egress-invocations.js";
import { egressIdentityStrength } from "../egress-identity.js";
import { startEgressDenyMonitor } from "../egress-deny-monitor.js";
import { openHostEgressListener } from "../egress-host-listener.js";
import {
  egressRelayViolationLines,
  setEgressRelayRouter,
  startEgressRelayService,
  stopEgressRelayService,
  subscribeEgressRelayViolations,
} from "../egress-relay/relay.js";
import { prepareOwnedMxcShellLaunch } from "../../__tests__/support/contained-shell-launch.js";
import type { SandboxEgressDecisionAuditEntry, SandboxEgressDenyAuditEntry, SandboxEgressFailureAuditEntry } from "../../permissions/egress-observation.js";
import { createUpstreamProxyRouter } from "../upstream-proxy.js";
import { DEFAULT_UPSTREAM_PROXY, type UpstreamProxySettings } from "../../shared/upstream-proxy.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { registerMxcShellLaunchAdmissionFixture } from "../../__tests__/support/mxc-shell-launch-admission.js";
import { sandboxCasesRun } from "../../plugins/isolation/__tests__/sandbox-cases.js";

vi.mock("../os-sandbox.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../os-sandbox.js")>(),
  getProtectedReadDenyFloor: () => [],
}));
vi.mock("../mxc-windows.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../mxc-windows.js")>(),
  getHostWxcExecIdentity: () => "verified-launcher",
  resolveHostWxcExecPath: async () => String.raw`C:\Ave\resources\mxc\x64\wxc-exec.exe`,
}));

const TOKEN = "0123456789abcdef0123456789abcdef";
const SHELL: EgressInvocationOwner = {
  kind: "shell",
  toolName: "bash",
  toolUseId: "egress-tool",
  context: { sessionId: "egress-session", workspaceRoot: "/work/egress", approvalSurface: "interactive" },
};
const directories: string[] = [];

withSourceHostResources();
beforeEach(async (context) => {
  if (process.platform !== "win32" && !(await sandboxCasesRun())) context.skip("sandbox backend is unavailable");
});

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => cleanupTmpDir(directory)));
});

function approvalFixture(invocationToken = TOKEN) {
  const directory = mkdtempSync(join(tmpdir(), "egress-class-routing-"));
  directories.push(directory);
  const grants = new EgressGrantStore(join(directory, "grants.json"));
  const requests: EgressApprovalRequest[] = [];
  const decisions: SandboxEgressDecisionAuditEntry[] = [];
  let time = Date.now();
  let answer = async (_request: EgressApprovalRequest): Promise<EgressApprovalAnswer> => ({ allow: false, reason: "destination refused" });
  const callback = createEgressAskCallback({
    identityStrength: egressIdentityStrength,
    ownerOf: (token) => token === invocationToken ? SHELL : undefined,
    abortSignalOf: () => undefined,
    workerAllowedDomains: () => [],
    grants,
    networkRule: async () => undefined,
    shellAskEnabled: () => true,
    requester: () => async (request) => {
      requests.push(request);
      return answer(request);
    },
    audit: (entry) => decisions.push(entry),
    now: () => new Date(time),
  });
  return {
    callback,
    grants,
    requests,
    decisions,
    advance(ms: number) { time += ms; },
    set answer(requester: typeof answer) { answer = requester; },
  };
}

// The recording server observes writes independently of the approval callback.
async function recordingUpstream() {
  const requests: string[] = [];
  let bytesReceived = 0;
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    let head = "";
    const handleData = (chunk: Buffer): void => {
      bytesReceived += chunk.length;
      head += chunk.toString("latin1");
      if (!head.includes("\r\n\r\n")) return;
      socket.removeListener("data", handleData);
      requests.push(head.split("\r\n")[0]!);
      socket.end("HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
    };
    socket.on("data", handleData);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    port: (server.address() as AddressInfo).port,
    requests,
    get bytesReceived() { return bytesReceived; },
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function routingFixture(port: number, initialMode: "system" | "manual" = "system") {
  let settings: UpstreamProxySettings = { ...DEFAULT_UPSTREAM_PROXY, mode: initialMode, manualUrl: `http://127.0.0.1:${port}` };
  const router = createUpstreamProxyRouter({ settings: () => settings, manualCredentials: async () => null, env: () => ({}) });
  return {
    router: router.router,
    useUpstream(resolvesNames = false) {
      settings = { ...settings, mode: "manual", resolvesNames };
      router.invalidate();
    },
  };
}

function wireRequest(
  lane: { front: number; proxy: URL },
  method: "GET" | "CONNECT" = "GET",
  destination = { host: "data.egress.example", port: 443 },
): Promise<string> {
  const authority = `${destination.host}:${destination.port}`;
  const target = method === "CONNECT" ? authority : `http://${authority}/`;
  const credentials = Buffer.from(`${decodeURIComponent(lane.proxy.username)}:${decodeURIComponent(lane.proxy.password)}`).toString("base64");
  return new Promise((resolve, reject) => {
    const socket = connect(lane.front, "127.0.0.1");
    let response = "";
    socket.setTimeout(5_000, () => socket.destroy(new Error("Proxy fixture request timed out")));
    socket.once("error", reject);
    socket.once("end", () => reject(new Error("Proxy fixture received no complete response")));
    socket.once("connect", () => {
      socket.write(`${method} ${target} HTTP/1.1\r\nHost: ${authority}\r\nProxy-Authorization: Basic ${credentials}\r\nConnection: close\r\n\r\n`);
    });
    socket.setEncoding("latin1");
    socket.on("data", chunk => {
      response += chunk;
      if (!response.includes("\r\n\r\n")) return;
      resolve(response);
      socket.destroy();
    });
  });
}

describe.runIf(process.platform === "win32")("egress grant class through the container lane", () => {
  registerMxcShellLaunchAdmissionFixture(TOKEN, "fedcba9876543210fedcba9876543210");

  // The relay's resolver, answered by the test.
  let resolveName: (name: string) => Promise<Array<{ address: string; family: number }>>;
  beforeEach(() => { resolveName = async () => []; });
  afterEach(stopEgressRelayService);

  async function initializeProxy(callback: SandboxAskCallback) {
    startEgressRelayService({ ask: callback, resolve: (name) => resolveName(name) });
  }

  async function launchFor(token: string) {
    // The launch admits its grants on native path facts, so the workspace is a real folder.
    const workspace = realpathSync.native(mkdtempSync(join(tmpdir(), "egress-class-workspace-")));
    directories.push(workspace);
    const launch = await prepareOwnedMxcShellLaunch({
      egressToken: token,
      commandLine: "cmd.exe /d /c echo hi",
      cwd: workspace,
      filesystem: { allowWrite: [workspace], allowRead: [], denyRead: [], denyWrite: [] },
      env: { SYSTEMROOT: String.raw`C:\Windows`, LOCALAPPDATA: String.raw`C:\Users\u\AppData\Local` },
      timeoutMs: 5_000,
      exists: () => true,
    });
    launch.activate();
    return launch;
  }

  function laneFor(port: number) {
    // Deliberately supply a different username; the host listener must replace it.
    return { front: port, proxy: new URL("http://srt:client-supplied@127.0.0.1") };
  }

  it("approves and attributes the invocation through its host-owned listener", async () => {
    const approval = approvalFixture();
    const upstream = await recordingUpstream();
    approval.answer = async () => ({ allow: true, scope: "once" });
    await initializeProxy(approval.callback);
    const launch = await launchFor(TOKEN);
    try {
      resolveName = async () => [{ address: "203.0.113.10", family: 4 }];
      const routing = routingFixture(upstream.port, "manual");
      routing.useUpstream(true);
      setEgressRelayRouter(routing.router);
      expect(await wireRequest(laneFor(launch.proxyPort), "GET")).toMatch(/^HTTP\/1\.1 200/u);
      expect(approval.requests).toHaveLength(2);
      expect(approval.requests.every((request) => request.origin === "shell" && request.toolUseId === "egress-tool")).toBe(true);
      expect(approval.requests[0]?.scopes).toContain("always");
      expect(approval.decisions).toMatchObject([{ decision: "allow", invocation: { kind: "shell", toolUseId: "egress-tool" } }]);
      expect(upstream.requests).toHaveLength(1);
    } finally {
      await launch.release();
      await upstream.close();
    }
  });

  it.each([["a name this computer cannot look up", []], ["a name in a plain HTTP request", [{ address: "203.0.113.10", family: 4 }]]] as const)("one yes, once, opens one connection for %s", async (_name, addresses) => {
    const approval = approvalFixture();
    const upstream = await recordingUpstream();
    approval.answer = async (request) => ({ allow: true, scope: "once", ...(request.byName ? { coversUnchecked: true as const } : {}) });
    await initializeProxy(approval.callback);
    const launch = await launchFor(TOKEN);
    try {
      resolveName = async () => [...addresses];
      const { router, useUpstream: forwardNames } = routingFixture(upstream.port, "manual");
      forwardNames(true);
      setEgressRelayRouter(router);
      for (const count of [1, 2]) {
        expect(await wireRequest(laneFor(launch.proxyPort), "GET")).toMatch(/^HTTP\/1\.1 200/u);
        expect(approval.requests.map((request) => request.network)).toEqual(Array(count).fill("public"));
        expect(upstream.requests).toHaveLength(count);
      }
    } finally {
      await launch.release();
      await upstream.close();
    }
  });

  it("records a listener refusal in invocation output and network denials", async () => {
    const invocation = openEgressInvocation({ ...SHELL, requiresListener: true });
    const approval = approvalFixture(invocation.token);
    const rows: (SandboxEgressDenyAuditEntry | SandboxEgressDecisionAuditEntry | SandboxEgressFailureAuditEntry)[] = [];
    await initializeProxy(approval.callback);
    const stop = await startEgressDenyMonitor({
      subscribe: async (listener) => subscribeEgressRelayViolations(listener),
      emit: async (entry) => { rows.push(entry); },
      capability: () => ({ kind: "os-sandbox", confidence: "verified" }),
    });
    const launch = await launchFor(invocation.token);
    try {
      expect(await wireRequest(laneFor(launch.proxyPort), "CONNECT", { host: "localhost", port: 443 }))
        .toMatch(/^HTTP\/1\.1 403/u);
      expect(approval.requests).toEqual([]);
      expect(egressRelayViolationLines(invocation.token)).toEqual(["deny http-request CONNECT localhost (loopback destination)"]);
      expect(rows.filter((row) => row.entryKind === "egress-deny")).toMatchObject([
        { invocation: { kind: "shell", toolUseId: "egress-tool" }, deny: { host: "localhost", reason: "loopback destination" } },
      ]);
      expect(rows.filter((row) => row.entryKind === "egress-decision")).toHaveLength(1);
    } finally {
      stop();
      await launch.release();
      invocation.release();
    }
  });

  it("masks refusal data before it enters the violation record", async () => {
    await initializeProxy(async () => true);
    const relay = await openHostEgressListener(TOKEN);
    const secret = `ghp_${"a1B2c3D4e5".repeat(4).slice(0, 36)}`;
    try {
      relay.recordRefusal(`${secret}.example:443`, `refused ${secret}`);
      const line = egressRelayViolationLines(TOKEN).at(-1);
      expect(line).toContain("deny network-outbound");
      expect(line).not.toContain(secret);
      expect(line).toContain("REDACTED");
    } finally {
      await relay.close();
    }
  });

  it("refuses a credential the relay did not issue without asking", async () => {
    const approval = approvalFixture();
    await initializeProxy(approval.callback);
    const relay = await openHostEgressListener(TOKEN);
    try {
      const username = `srt.${Buffer.from(TOKEN).toString("base64")}`;
      const shared = new URL(`http://127.0.0.1:${relay.port}`);
      shared.username = username;
      shared.password = "0".repeat(64);
      expect(await wireRequest({ front: relay.port, proxy: shared })).toMatch(/^HTTP\/1\.1 407/u);
      expect(approval.requests).toEqual([]);
    } finally {
      await relay.close();
    }
  });

  it.each([
    { host: "127.0.0.1", rebind: false },
    { host: "relay.egress.example", rebind: false },
    { host: "relay.egress.example", rebind: true },
  ])("refuses a route chaining listener A to listener B by $host (rebind: $rebind)", async ({ host, rebind }) => {
    const approval = approvalFixture();
    approval.answer = async () => ({ allow: true, scope: "once" });
    await initializeProxy(approval.callback);
    const first = await launchFor(TOKEN);
    const second = await launchFor("fedcba9876543210fedcba9876543210");
    let proxyLookups = 0;
    try {
      resolveName = async (name) => [{
        address: name === host && (!rebind || ++proxyLookups > 1) ? "127.0.0.1" : "203.0.113.10", family: 4,
      }];
      setEgressRelayRouter(async () => ({ routes: [{ kind: "http", host, port: second.proxyPort, resolvesNames: !rebind }] }));
      expect(await wireRequest(laneFor(first.proxyPort), "GET")).toMatch(/^HTTP\/1\.1 403/u);
      expect(approval.requests).toHaveLength(host === "127.0.0.1" ? 1 : 2);
      expect(egressRelayViolationLines(TOKEN).at(-1)).toContain("sandbox proxy listener");
      expect(egressRelayViolationLines("fedcba9876543210fedcba9876543210")).toHaveLength(0);
      if (rebind) expect(proxyLookups).toBeGreaterThan(1);
    } finally {
      await first.release();
      await second.release();
    }
  });

  it("re-asks when the route changes from public to unverified before the dial", async () => {
    const approval = approvalFixture();
    const upstream = await recordingUpstream();
    const routing = routingFixture(upstream.port);
    approval.answer = async (request) => request.network === "public"
      ? { allow: true, scope: "always" }
      : { allow: false, reason: "unverified destination refused" };
    let confirmations = 0;
    await initializeProxy(async (destination, context) => {
      const answer = await approval.callback(destination, context);
      if (context?.phase === "resolved" && ++confirmations === 1) routing.useUpstream(true);
      return answer;
    });
    const launch = await launchFor(TOKEN);
    try {
      resolveName = async () => [{ address: "203.0.113.10", family: 4 }];
      setEgressRelayRouter(routing.router);
      expect(await wireRequest(laneFor(launch.proxyPort), "GET")).toMatch(/^HTTP\/1\.1 403/u);
      expect(approval.requests.map((request) => request.network)).toEqual(["public", "unverified"]);
      expect(approval.requests.at(-1)?.scopes).not.toContain("always");
      expect(confirmations).toBe(2);
      expect(upstream.bytesReceived).toBe(0);
    } finally {
      await launch.release();
      await upstream.close();
    }
  });
});
