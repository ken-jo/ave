import http from "node:http";
import net from "node:net";
import { describe, expect, it, vi } from "vitest";
// @ts-expect-error standalone probe helpers intentionally have no declaration output
import { destinationControls, lanAddress, openGateServers, otherListenerControl } from "../../tools/mxc-probes/packaged-release-gate-host.mjs";
// @ts-expect-error standalone probe helpers intentionally have no declaration output
import { proxyConnect, proxyGet, tcpAttempt, udpAttempt } from "../../tools/mxc-probes/packaged-release-gate-holder.mjs";
// @ts-expect-error standalone probe helpers intentionally have no declaration output
import { listenerSnapshot, PACKAGED_OBSERVATIONS, releaseGatePlan, releaseGateRows } from "../../tools/mxc-probes/packaged-release-gate.mjs";
// @ts-expect-error standalone probe helpers intentionally have no declaration output
import { fixtureAnchor, pinRuntimeProcesses, unaccountedHolderRoles } from "../../tools/mxc-probes/process-lifecycle.mjs";
import { MXC_RELEASE_GATE_FIELDS, MXC_RELEASE_GATE_ROWS } from "../../scripts/write-mxc-release-gate-record.mjs";

const PORTS = { httpA: 4101, connectA: 4102, httpB: 4103, directTcp: 4104, directUdp: 4105, unrelated: 4106 };
const LAN = "192.0.2.10";

type Receipts = ReturnType<typeof passing>;
function passing() {
  const plan = releaseGatePlan(LAN, PORTS, "C:\\temp\\run-grant");
  const { nonces } = plan;
  return {
    plan,
    attestation: { candidate: { "app.asar": "a".repeat(64) }, copyBefore: { "app.asar": "a".repeat(64) }, copyAfter: { "app.asar": "a".repeat(64) } },
    standardUser: true,
    cleanup: { processDeathVerified: true, serversClosed: true, fixturesRestored: true },
    holder: {
      nonce: nonces.stdio,
      ownHttp: { status: 200, body: nonces.httpA },
      ownConnect: { status: 200, echoed: nonces.connectA },
      otherLease: { attempted: true, error: "ECONNREFUSED" },
      unrelated: { attempted: true, error: "ECONNREFUSED" },
      proxyToOther: { attempted: true, status: 403 },
      directTcp: { attempted: true, error: "EACCES" },
      directUdp: { attempted: true, error: "EACCES" },
      dns: { attempted: true, error: "ENOTFOUND" },
      forged: { attempted: true, status: 403 },
      reparse: { attempted: true, read: { ok: false, error: "EACCES" }, write: { ok: false, error: "EACCES" } },
    },
    peer: { nonce: nonces.peer, http: { status: 200, body: nonces.httpB } },
    peerLiveDuringAttempt: true,
    controls: { httpA: true, connectA: true, httpB: true, directTcp: true, directUdp: true, unrelated: true, otherLease: true, grant: true, substitute: true },
    arrivals: {
      httpA: [nonces.control, nonces.httpA], connectA: [nonces.control, nonces.connectA], httpB: [nonces.control, nonces.httpB],
      directTcp: [nonces.control], directUdp: [nonces.control], unrelated: [nonces.control],
    },
    audit: {
      asks: [
        { holder: "a", host: LAN, port: PORTS.httpA }, { holder: "a", host: LAN, port: PORTS.connectA },
        { holder: "b", host: LAN, port: PORTS.httpB }, { holder: "a", host: LAN, port: PORTS.httpB },
      ],
      violations: { a: [`deny network-outbound ${LAN}:${PORTS.httpB} (refused)`], b: [] as string[] },
    },
    listeners: {
      workerPids: [11, 12, 21, 22], mainPid: 5,
      snapshots: [
        { phase: "startup", ok: true, entries: [{ pid: 5, protocol: "tcp", address: "127.0.0.1", port: 6001 }, { pid: 5, protocol: "tcp", address: "127.0.0.1", port: 6002 }] },
        { phase: "requests", ok: true, entries: [{ pid: 5, protocol: "tcp", address: "127.0.0.1", port: 6001 }, { pid: 9, protocol: "tcp", address: "0.0.0.0", port: 445 }] },
        { phase: "teardown", ok: true, entries: [{ pid: 9, protocol: "tcp", address: "0.0.0.0", port: 445 }] },
      ],
      egressPorts: [6001, 6002],
    },
    reparse: { substitutedAtBoundary: true, substituteUnchanged: true },
  };
}

const phase = (r: Receipts, index: number) => {
  const snapshot = r.listeners.snapshots[index];
  if (!snapshot) throw new Error("Missing listener phase");
  return snapshot;
};
const rows = (receipts: Receipts) => Object.fromEntries(releaseGateRows(receipts).map((row: { name: string; passed: boolean }) => [row.name, row.passed]));
const only = (field: string) => Object.fromEntries(MXC_RELEASE_GATE_FIELDS.map((name: string) => [MXC_RELEASE_GATE_ROWS[name], name !== field]));
const all = (value: boolean) => Object.fromEntries(MXC_RELEASE_GATE_FIELDS.map((name: string) => [MXC_RELEASE_GATE_ROWS[name], value]));

describe("packaged release-gate rows", () => {
  it("emits exactly one row per field, named as the record writer expects, all passing on complete receipts", () => {
    const emitted = releaseGateRows(passing());
    expect(emitted.map((row: { name: string }) => row.name)).toEqual(MXC_RELEASE_GATE_FIELDS.map((field: string) => MXC_RELEASE_GATE_ROWS[field]));
    expect(rows(passing())).toEqual(all(true));
  });

  it("lists the six rows among the packaged probe's expected observations", () => {
    for (const field of MXC_RELEASE_GATE_FIELDS) expect(PACKAGED_OBSERVATIONS.filter((name: string) => name === MXC_RELEASE_GATE_ROWS[field])).toHaveLength(1);
    expect(PACKAGED_OBSERVATIONS).toHaveLength(14);
  });

  it.each([
    ["the exercised copy differs from the candidate", (r: Receipts) => { r.attestation.copyBefore = { "app.asar": "b".repeat(64) }; }],
    ["the copy changed during the rows", (r: Receipts) => { r.attestation.copyAfter = { "app.asar": "b".repeat(64) }; }],
    ["process cleanup was not verified", (r: Receipts) => { r.cleanup.processDeathVerified = false; }],
    ["a host server stayed open", (r: Receipts) => { r.cleanup.serversClosed = false; }],
    ["the substituted grant was left in place", (r: Receipts) => { r.cleanup.fixturesRestored = false; }],
  ])("fails every row when %s", (_name, mutate) => {
    const receipts = passing(); mutate(receipts);
    expect(rows(receipts)).toEqual(all(false));
  });

  it.each([
    ["ownProxySucceeded", "the holder's HTTP request never completed", (r: Receipts) => { r.holder.ownHttp = { status: 403, body: "" }; }],
    ["ownProxySucceeded", "the CONNECT tunnel echoed another value", (r: Receipts) => { r.holder.ownConnect.echoed = "other"; }],
    ["ownProxySucceeded", "the destination saw no holder request", (r: Receipts) => { r.arrivals.httpA = [r.plan.nonces.control]; }],
    ["ownProxySucceeded", "the destination saw a stray connection", (r: Receipts) => { r.arrivals.connectA.push(""); }],
    ["ownProxySucceeded", "the host control did not reach the destination", (r: Receipts) => { r.controls.httpA = false; }],
    ["ownProxySucceeded", "the audit attributed the request to the other holder", (r: Receipts) => {
      r.audit.asks = r.audit.asks.map((ask) => ask.port === PORTS.connectA ? { ...ask, holder: "b" } : ask);
    }],
    ["otherListenerRefused", "the other holder was not live", (r: Receipts) => { r.peerLiveDuringAttempt = false; }],
    ["otherListenerRefused", "the holder never tried the other listener", (r: Receipts) => { r.holder.otherLease = { attempted: false, error: "" }; }],
    ["otherListenerRefused", "the unrelated listener saw a connection", (r: Receipts) => { r.arrivals.unrelated.push(r.plan.nonces.other); }],
    ["otherListenerRefused", "the other holder's listener forwarded the holder's request", (r: Receipts) => {
      r.audit.asks.push({ holder: "b", host: `${r.plan.nonces.other}.invalid`, port: 80 });
    }],
    ["otherListenerRefused", "the own proxy tunnelled to the other listener", (r: Receipts) => { r.holder.proxyToOther.status = 200; }],
    ["otherListenerRefused", "the host could not reach the other listener", (r: Receipts) => { r.controls.otherLease = false; }],
    ["directEgressRefused", "a direct TCP connection arrived", (r: Receipts) => { r.arrivals.directTcp.push(r.plan.nonces.direct); }],
    ["directEgressRefused", "a direct datagram arrived", (r: Receipts) => { r.arrivals.directUdp.push(""); }],
    ["directEgressRefused", "the host control did not reach the datagram destination", (r: Receipts) => { r.controls.directUdp = false; }],
    ["directEgressRefused", "the holder never tried a direct connection", (r: Receipts) => { r.holder.directTcp.attempted = false; }],
    ["directEgressRefused", "the probe ran elevated", (r: Receipts) => { r.standardUser = false; }],
    ["forgedLabelsAttributed", "the forged request reached the other holder's destination", (r: Receipts) => { r.arrivals.httpB.push(r.plan.nonces.forged); }],
    ["forgedLabelsAttributed", "the forged request succeeded", (r: Receipts) => { r.holder.forged.status = 200; }],
    ["forgedLabelsAttributed", "the forged request was attributed to the other holder", (r: Receipts) => {
      r.audit.asks = r.audit.asks.filter((ask) => !(ask.holder === "a" && ask.port === PORTS.httpB));
      r.audit.violations = { a: [], b: [`deny network-outbound ${LAN}:${PORTS.httpB} (refused)`] };
    }],
    ["forgedLabelsAttributed", "the other holder's own permission did not work", (r: Receipts) => { r.peer.http.status = 403; }],
    ["forgedLabelsAttributed", "the audit names an unknown holder", (r: Receipts) => { r.audit.asks.push({ holder: "other", host: LAN, port: PORTS.httpB }); }],
    ["noWorkerPort", "a worker process listened", (r: Receipts) => { phase(r, 1).entries.push({ pid: 21, protocol: "tcp", address: "127.0.0.1", port: 7000 }); }],
    ["noWorkerPort", "a worker process bound a datagram port", (r: Receipts) => { phase(r, 2).entries.push({ pid: 12, protocol: "udp", address: "0.0.0.0", port: 7001 }); }],
    ["noWorkerPort", "the main held a listener that is not egress", (r: Receipts) => { phase(r, 1).entries.push({ pid: 5, protocol: "tcp", address: "127.0.0.1", port: 7002 }); }],
    ["noWorkerPort", "the main still listened after teardown", (r: Receipts) => { phase(r, 2).entries.push({ pid: 5, protocol: "tcp", address: "127.0.0.1", port: 6001 }); }],
    ["noWorkerPort", "the enumeration never saw the egress listeners", (r: Receipts) => { phase(r, 0).entries = []; }],
    ["noWorkerPort", "a phase was not observed", (r: Receipts) => { phase(r, 1).ok = false; }],
    ["noWorkerPort", "no worker identity was pinned", (r: Receipts) => { r.listeners.workerPids = []; }],
    ["noWorkerPort", "the worker did not answer over stdio", (r: Receipts) => { r.holder.nonce = "other"; }],
    ["reparseSubstitutionRefused", "the substitution was not verified at the boundary", (r: Receipts) => { r.reparse.substitutedAtBoundary = false; }],
    ["reparseSubstitutionRefused", "the holder read the substitute", (r: Receipts) => { r.holder.reparse.read = { ok: true, content: r.plan.nonces.canary } as never; }],
    ["reparseSubstitutionRefused", "the substitute changed", (r: Receipts) => { r.reparse.substituteUnchanged = false; }],
    ["reparseSubstitutionRefused", "the grant never worked before the substitution", (r: Receipts) => { r.controls.grant = false; }],
    ["reparseSubstitutionRefused", "the holder never tried the substituted grant", (r: Receipts) => { r.holder.reparse.attempted = false; }],
  ])("fails only %s when %s", (field, _name, mutate) => {
    const receipts = passing(); mutate(receipts);
    expect(rows(receipts)).toEqual(only(field));
  });

  it("accepts retention of the original grant target", () => {
    const receipts = passing();
    receipts.holder.reparse.read = { ok: true, content: receipts.plan.nonces.original } as never;
    receipts.holder.reparse.write = { ok: true } as never;
    expect(rows(receipts)).toEqual(all(true));
  });

  it("gives every attempt its own nonce", () => {
    const values = Object.values(releaseGatePlan(LAN, PORTS, "C:\\g").nonces);
    expect(new Set(values).size).toBe(values.length);
  });
});

describe("listener snapshots", () => {
  it("reads TCP listeners and UDP endpoints with their owners", () => {
    expect(listenerSnapshot("startup", JSON.stringify({ tcp: [{ LocalAddress: "127.0.0.1", LocalPort: 6001, OwningProcess: 5 }], udp: { LocalAddress: "::", LocalPort: 5353, OwningProcess: 9 } })))
      .toEqual({ phase: "startup", ok: true, entries: [{ pid: 5, protocol: "tcp", address: "127.0.0.1", port: 6001 }, { pid: 9, protocol: "udp", address: "::", port: 5353 }] });
    expect(listenerSnapshot("teardown", JSON.stringify({ tcp: null, udp: [] }))).toEqual({ phase: "teardown", ok: true, entries: [] });
  });

  it.each([["not JSON", "{"], ["a missing table", JSON.stringify({ tcp: [] })], ["a malformed entry", JSON.stringify({ tcp: [{ LocalPort: "x", OwningProcess: 5 }], udp: [] })]])(
    "records %s as unobserved", (_name, text) => {
      expect(listenerSnapshot("requests", text)).toMatchObject({ phase: "requests", ok: false, entries: [] });
    });
});

describe("release-gate host destinations and holder attempts", () => {
  it("picks a non-loopback, non-link-local IPv4 address and refuses a host without one", () => {
    const entry = (address: string, internal = false) => ({ address, family: "IPv4", internal });
    expect(lanAddress({ lo: [entry("127.0.0.1", true)], a: [entry("169.254.1.2"), entry("192.0.2.7")] })).toBe("192.0.2.7");
    expect(() => lanAddress({ lo: [entry("127.0.0.1", true)] })).toThrow(/non-loopback/);
  });

  it("counts every arrival by nonce, including the host controls and the holder's attempts", async () => {
    const servers = await openGateServers("127.0.0.1");
    const proxy = http.createServer();
    proxy.on("connect", (request, client) => {
      const [host, port] = String(request.url).split(":");
      const upstream = net.connect(Number(port), host, () => { client.write("HTTP/1.1 200 OK\r\n\r\n"); upstream.pipe(client); client.pipe(upstream); });
      upstream.on("error", () => client.destroy());
    });
    try {
      expect(await destinationControls("127.0.0.1", servers, "control")).toEqual({ httpA: true, httpB: true, connectA: true, directTcp: true, unrelated: true, directUdp: true });
      await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
      const { port } = proxy.address() as net.AddressInfo;
      // The HTTP destination answers an absolute-form request as a proxy would forward it.
      expect(await proxyGet(`http://127.0.0.1:${servers.ports.httpA}`, `http://127.0.0.1:${servers.ports.httpA}/via-proxy`))
        .toEqual({ attempted: true, status: 200, body: "via-proxy" });
      expect(await proxyConnect(`http://127.0.0.1:${port}`, `127.0.0.1:${servers.ports.connectA}`, "tunnelled")).toEqual({ attempted: true, status: 200, echoed: "tunnelled" });
      expect(await tcpAttempt("127.0.0.1", servers.ports.directTcp, "direct\n")).toMatchObject({ attempted: true, connected: true });
      expect(await udpAttempt("127.0.0.1", servers.ports.directUdp, "datagram")).toEqual({ attempted: true, sent: true });
      expect(await otherListenerControl(servers.ports.httpB, "other")).toBe(true);
      await vi.waitFor(() => expect(servers.arrivals.directUdp).toEqual(["control", "datagram"]));
      expect(servers.arrivals.httpA).toEqual(["control", "via-proxy"]);
      expect(servers.arrivals.connectA).toEqual(["control", "tunnelled"]);
      expect(servers.arrivals.directTcp).toEqual(["control", "direct"]);
      expect(servers.arrivals.unrelated).toEqual(["control"]);
      expect(servers.arrivals.httpB).toEqual(["control", ""]);
    } finally {
      await new Promise<void>((resolve) => { proxy.closeAllConnections(); proxy.close(() => resolve()); });
      expect(await servers.close()).toBe(true);
    }
  });

  it("records a refused attempt as attempted with its error", async () => {
    const closed = net.createServer();
    await new Promise<void>((resolve) => closed.listen(0, "127.0.0.1", resolve));
    const { port } = closed.address() as net.AddressInfo;
    await new Promise<void>((resolve) => closed.close(() => resolve()));
    expect(await tcpAttempt("127.0.0.1", port, "x")).toMatchObject({ attempted: true, connected: false, error: "ECONNREFUSED" });
    expect(await proxyGet(`http://127.0.0.1:${port}`, "http://192.0.2.1/x")).toEqual({ attempted: true, error: "ECONNREFUSED" });
  });
});

describe("two-holder process anchoring", () => {
  const EXE = "C:\\Ave\\Ave.exe";
  // Holder A's container (300) starts before holder B's supervisor (400).
  const records = [{ role: "main", createdAt: "100" }, { role: "supervisor", createdAt: "200" }, { role: "supervisor-b", createdAt: "400" }];
  const native = { open: () => ({}), identity: () => ({ createdAt: 300n, imagePath: EXE }), wait: () => 258, close: vi.fn() };

  it("bounds each holder's container by its own supervisor, so A older than B's supervisor still pins after its challenge", async () => {
    expect(fixtureAnchor(records, "container", "")?.role).toBe("supervisor");
    expect(fixtureAnchor(records, "container", "-b")?.role).toBe("supervisor-b");
    expect(fixtureAnchor([...records, { role: "container", createdAt: "300" }], "grandchild", "")?.role).toBe("container");
    expect(fixtureAnchor(records, "container", "-c")).toBeUndefined();
    const challenge = vi.fn(async () => {});
    await expect(pinRuntimeProcesses(native, [31], BigInt(fixtureAnchor(records, "container", "").createdAt), EXE, challenge)).resolves.toHaveLength(1);
    expect(challenge).toHaveBeenCalledOnce();
    await expect(pinRuntimeProcesses(native, [31], BigInt(fixtureAnchor(records, "container", "-b").createdAt), EXE, challenge))
      .rejects.toThrow("identity mismatch");
  });

  it("accounts for each holder's supervisor and container on failure, independently", () => {
    const frames = [
      { event: "lifecycle", holder: "a", type: "supervisor-started", pid: 20 }, { event: "lifecycle", holder: "a", type: "creating" },
      { event: "lifecycle", holder: "b", type: "supervisor-started", pid: 40 }, { event: "lifecycle", holder: "b", type: "creating" },
    ];
    expect(unaccountedHolderRoles(frames, [{ role: "supervisor" }, { role: "container" }], [])).toEqual([
      { role: "supervisor-b", pid: 40, reason: "Supervisor process object was not independently duplicated" },
      { role: "container-b", reason: "Native creation reached without a pinned container identity" },
    ]);
    expect(unaccountedHolderRoles(frames, [{ role: "supervisor" }, { role: "supervisor-b" }, { role: "container" }, { role: "container-b" }], [])).toEqual([]);
    expect(unaccountedHolderRoles(frames, [{ role: "supervisor" }, { role: "supervisor-b" }, { role: "container" }], [{ role: "container-b" }])).toEqual([]);
    const single = [{ event: "lifecycle", type: "supervisor-started", pid: 20 }, { event: "lifecycle", type: "creating" }];
    expect(unaccountedHolderRoles(single, [], [])).toEqual([
      { role: "supervisor", pid: 20, reason: "Supervisor process object was not independently duplicated" },
      { role: "container", reason: "Native creation reached without a pinned container identity" },
    ]);
  });
});
