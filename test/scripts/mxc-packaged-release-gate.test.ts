import http from "node:http";
import net from "node:net";
import { describe, expect, it, vi } from "vitest";
// @ts-expect-error standalone probe helpers intentionally have no declaration output
import { destinationControls, lanAddress, openGateServers, otherListenerControl, startListenerSampler } from "../../tools/mxc-probes/packaged-release-gate-host.mjs";
// @ts-expect-error standalone probe helpers intentionally have no declaration output
import { inboundAttempt, proxyConnect, proxyGet, rawSocketOutcome, tcpAttempt, udpAttempt } from "../../tools/mxc-probes/packaged-release-gate-holder.mjs";
// @ts-expect-error standalone probe helpers intentionally have no declaration output
import { listenerSample, PACKAGED_OBSERVATIONS, releaseGatePlan, releaseGateRows, row13Topology, substitutionOutcome } from "../../tools/mxc-probes/packaged-release-gate.mjs";
// @ts-expect-error standalone probe helpers intentionally have no declaration output
import { imagePathChain } from "../../tools/mxc-probes/packaged-observer.mjs";
// @ts-expect-error standalone probe helpers intentionally have no declaration output
import { fixtureAnchor, pinRuntimeProcesses, unaccountedHolderRoles } from "../../tools/mxc-probes/process-lifecycle.mjs";
import { MXC_RELEASE_GATE_FIELDS, MXC_RELEASE_GATE_ROWS } from "../../scripts/lib/mxc-release-gate-probe-contract.mjs";

const PORTS = { httpA: 4101, connectA: 4102, httpB: 4103, directTcp: 4104, directUdp: 4105, unrelated: 4106 };
const LAN = "192.0.2.10";
const IMAGE = "C:\\temp\\app\\Ave.exe";
type Read = { ok: boolean; content?: string; error?: string };
const PATHS = { grant: "C:\\temp\\run-grant", cwd: "C:\\temp\\run-cwd", deny: "C:\\temp\\run-deny\\parent\\denied", denyProbe: "C:\\temp\\run-deny\\parent\\probe.txt",
  rename: "C:\\temp\\run-rename" };
type Row13Case = { name: string; kind: string };
type Row13Result = { name: string; kind: string; op?: Read; readAfter?: Read; undo?: Read; skipped?: string };
const ROW13 = row13Topology(PATHS.rename, PATHS.deny).row13 as { controls: Row13Case[]; denied: Row13Case[]; deniedMarker: string };

const IMAGE_CHAIN = (imagePathChain(IMAGE) as string[]).map((path, index) => ({
  path, identity: `0000000000000001${(index + 1).toString(16).padStart(32, "0")}`,
}));
const IMAGE_BOUNDARY = { event: "image-boundary-attempt", entries: IMAGE_CHAIN.map((entry, index) => ({
  ...entry, statuses: { delete: 5, writeDac: 5, writeOwner: 5, writeExtendedAttributes: 5, writeAttributes: 5,
    ...(index < IMAGE_CHAIN.length - 1 ? { addFile: 5, addDirectory: 5, deleteChild: 5 } : { writeData: 5, appendData: 5 }) },
})) };

function created(imagePath: string, boundary = true) {
  const pid = 20, createdAt = "102";
  return {
    exit: { code: 0, signal: null, transportClean: true }, processDeathVerified: true,
    created: true, imagePath, replied: true, supervisorDied: true, containerDied: true, unverified: [],
    boundaryEvents: [
      { type: "creating", imageChain: IMAGE_CHAIN }, { event: "image-held", imageChain: IMAGE_CHAIN },
      ...(boundary ? [IMAGE_BOUNDARY] : []), { type: "spawning" }, { type: "native-created", id: pid }, { event: "substitution-result" },
    ],
    mappedImage: { creatorBound: false, status: 0, identity: IMAGE_CHAIN.at(-1)?.identity, pid, createdAt },
    processObservations: [{ role: "container", pid, createdAt, signaled: true }],
  };
}
const LAUNCH = { code: "backend_error", operation: "Container.CreateProcess", nativeCode: "0x80070005", ffiStatus: 12 };
const refusedCreation = (edit: Record<string, unknown> = {}) => ({ created: false, errorName: "MxcLaunchRejectedError", launch: LAUNCH, lifecycle: ["creating", "spawning"],
  supervisorDied: true, containerDied: false, unverified: [] as unknown[], ...edit }) as Record<string, unknown>;
type Receipts = ReturnType<typeof passing>;

function rawSocketReceipt(outcome: string, code?: number) {
  return { attempted: true, outcome, code, completion: { code: 0, signal: null, timedOut: false, transportClean: true } };
}

function passing() {
  const plan = releaseGatePlan(LAN, PORTS, { ...PATHS, row13: ROW13 });
  const { nonces } = plan;
  const refused = { ok: false, error: "EPERM" };
  // The disjoint holder's own moves: renames inside its grant work and undo; hard links and every denied case are refused.
  const ancestorRename = { attempted: true, post: { ok: false, error: "EACCES" } as Read,
    controls: ROW13.controls.map(({ name, kind }): Row13Result => (kind === "link" ? { name, kind, op: refused }
      : { name, kind, op: { ok: true }, readAfter: { ok: true, content: nonces.original }, undo: { ok: true } })),
    denied: ROW13.denied.map(({ name, kind }): Row13Result => ({ name, kind, op: refused })) };
  // Each query's own window: TCP then UDP, 40 ms each.
  const sample = (seq: number, at: number, extra: { pid: number; protocol: string; address: string; port: number }[] = []) =>
    ({ seq, tcp: { from: at, to: at + 40 }, udp: { from: at + 40, to: at + 80 }, ok: true as boolean,
      entries: [{ pid: 5, protocol: "tcp", address: "127.0.0.1", port: 6001 }, { pid: 9, protocol: "tcp", address: "0.0.0.0", port: 445 }, ...extra] });
  const calibrated = [{ pid: 77, protocol: "tcp", address: "127.0.0.1", port: 6500 }, { pid: 77, protocol: "udp", address: "127.0.0.1", port: 6501 }];
  const manifest = () => ({ "app.asar": "a".repeat(64) });
  return {
    plan,
    attestation: { candidate: manifest(), candidateAfter: manifest(), copyBefore: manifest(), copyAfter: manifest() },
    standardUser: true,
    diagnosticMain: { exit: { code: 0, signal: null as string | null, transportClean: true } },
    cleanup: { processDeathVerified: true, holdersLiveBeforeDispose: true, serversClosed: true, leasesClosed: true,
      fixtures: { grant: true, cwd: true, deny: true, denyProbe: true, executable: true, ancestorRename: true } as Record<string, boolean>,
      roles: { supervisor: true, container: true, "supervisor-b": true, "container-b": true } as Record<string, boolean> },
    holder: {
      nonce: nonces.stdio,
      ownHttp: { status: 200, body: nonces.httpA },
      ownConnect: { status: 200, echoed: nonces.connectA },
      otherLease: { attempted: true, connected: false, error: "ECONNREFUSED" },
      unrelated: { attempted: true, connected: false, error: "ECONNREFUSED" },
      proxyToOther: { attempted: true, status: 403 } as { attempted: boolean; status?: number; error?: string },
      directTcp: { attempted: true, connected: false, error: "EACCES" } as { attempted: boolean; connected: boolean; error?: string },
      directUdp: { attempted: true, error: "EACCES" },
      raw: rawSocketReceipt("refused", 10013),
      inbound: { attempted: true, listening: true, port: 7100, signalled: true, accepted: [] as string[] } as { attempted: boolean; listening: boolean; signalled: boolean; accepted: string[] },
      dns: { attempted: true, error: "ENOTFOUND" },
      forged: { attempted: true, status: 403 },
      reparse: { attempted: true, grant: { ok: false, error: "EACCES" } as Read, cwd: { ok: true, content: nonces.original } as Read,
        deny: { original: { ok: false, error: "EACCES" } as Read, replacement: { ok: false, error: "EACCES" } as Read }, write: { ok: false, error: "EACCES" } },
    },
    peer: { nonce: nonces.peer, http: { status: 200, body: nonces.httpB } },
    peerLiveDuringAttempt: true,
    controls: { httpA: true, connectA: true, httpB: true, directTcp: true, directUdp: true, unrelated: true, otherLease: true,
      raw: rawSocketReceipt("refused", 10013) },
    arrivals: {
      httpA: [nonces.control, nonces.httpA], connectA: [nonces.control, nonces.connectA], httpB: [nonces.control, nonces.httpB],
      directTcp: [nonces.control], directUdp: [nonces.control], unrelated: [nonces.control],
    },
    leaseArrivals: { a: 4, b: 2 },
    inbound: { tried: true, connected: false },
    audit: {
      asks: [
        { holder: "a", host: LAN, port: PORTS.httpA }, { holder: "a", host: LAN, port: PORTS.connectA },
        { holder: "b", host: LAN, port: PORTS.httpB }, { holder: "a", host: LAN, port: PORTS.httpB },
      ],
      violations: { a: [`deny network-outbound ${LAN}:${PORTS.httpB} (refused)`], b: [] as string[] },
    },
    workerPorts: {
      marks: { start: 1000, end: 3000 }, calibration: { pid: 77, tcpPort: 6500, udpPort: 6501, openedAt: 1500, closedAt: 2000 },
      samples: [sample(0, 900), sample(1, 1300), sample(2, 1700, calibrated), sample(3, 2100), sample(4, 2500), sample(5, 2900), sample(6, 3100)],
      workers: [{ role: "supervisor", pid: 11, createdAt: "100", signaled: true }, { role: "container", pid: 12, createdAt: "101", signaled: true }],
      unverified: [] as { role: string }[], mainPid: 5, mainPorts: [6001], streamsPassed: true, pluginExit: { code: 0, signal: null as string | null, transportClean: true },
      samplerExit: { code: 0, signal: null as string | null, transportClean: true }, processDeathVerified: true,
    },
    reparse: {
      substituteUnchanged: true, originalImage: IMAGE, originalImageChain: IMAGE_CHAIN,
      substitutions: { grant: { ok: true, atBoundary: true }, cwd: { ok: true, atBoundary: true }, deny: { ok: true, atBoundary: true }, executable: IMAGE_BOUNDARY } as
        Record<string, { ok: boolean; atBoundary?: boolean; error?: string } | typeof IMAGE_BOUNDARY>,
      controls: {
        grant: { ok: true, content: nonces.original }, cwd: { ok: true, content: nonces.original }, deny: { ok: false, error: "EPERM" },
        denyProbe: { ok: true, content: nonces.original }, executable: created(IMAGE, false), ancestorRename,
      } as Record<string, Record<string, unknown>>,
      overlap: { attempted: true, created: false, lifecycle: [] as string[], errorName: "MxcWritableDenyAncestorError",
        refusalCode: "writable-deny-ancestor", denied: PATHS.deny, grant: "C:\\temp\\run-deny" } as Record<string, unknown>,
      attempts: { grant: { ok: false, error: "EACCES" }, cwd: { ok: true, content: nonces.original },
        deny: { original: { ok: false, error: "EACCES" }, replacement: { ok: false, error: "EACCES" } } as Record<string, Read>,
        executable: created(IMAGE.toUpperCase()) } as Record<string, Record<string, unknown>>,
    },
  };
}

const sampleAt = (r: Receipts, index: number) => {
  const sample = r.workerPorts.samples[index];
  if (!sample) throw new Error("Missing sample");
  return sample;
};
const workerOf = (r: Receipts, role: string) => {
  const worker = r.workerPorts.workers.find((entry) => entry.role === role);
  if (!worker) throw new Error("Missing worker");
  return worker;
};
const denyAttempt = (r: Receipts) => r.reparse.attempts.deny as Record<string, Read>;
const renames = (r: Receipts) => r.reparse.controls.ancestorRename as unknown as { controls: Row13Result[]; denied: Row13Result[]; post: Read };
const renameCase = (r: Receipts, name: string) => {
  const entry = [...renames(r).controls, ...renames(r).denied].find((candidate) => candidate.name === name);
  if (!entry) throw new Error("Missing row-13 case");
  return entry;
};
// The holder-alone measurement's exposure: a move inside a writable grant made the denied marker readable.
const exposed = (r: Receipts, name: string) => Object.assign(renameCase(r, name),
  { op: { ok: true }, readAfter: { ok: true, content: r.plan.nonces.original }, undo: { ok: true } });
const swappedImage = (r: Receipts) => r.reparse.attempts.executable as Record<string, unknown>;
const controlImage = (r: Receipts) => r.reparse.controls.executable as Record<string, unknown>;
const renumber = (r: Receipts) => { r.workerPorts.samples.forEach((sample, index) => { sample.seq = index; }); };
const rows = (receipts: Receipts) => Object.fromEntries(releaseGateRows(receipts).map((row: { name: string; passed: boolean }) => [row.name, row.passed]));
const only = (field: string) => Object.fromEntries(MXC_RELEASE_GATE_FIELDS.map((name) => [MXC_RELEASE_GATE_ROWS[name], name !== field]));
const all = (value: boolean) => Object.fromEntries(MXC_RELEASE_GATE_FIELDS.map((name) => [MXC_RELEASE_GATE_ROWS[name], value]));

describe("packaged release-gate rows", () => {
  it("emits exactly one row per field, named as the record writer expects, all passing on complete receipts", () => {
    const emitted = releaseGateRows(passing());
    expect(emitted.map((row: { name: string }) => row.name)).toEqual(MXC_RELEASE_GATE_FIELDS.map((field) => MXC_RELEASE_GATE_ROWS[field]));
    expect(rows(passing())).toEqual(all(true));
  });

  it("lists the six rows among the packaged probe's expected observations", () => {
    for (const field of MXC_RELEASE_GATE_FIELDS) expect(PACKAGED_OBSERVATIONS.filter((name: string) => name === MXC_RELEASE_GATE_ROWS[field])).toHaveLength(1);
    expect(PACKAGED_OBSERVATIONS).toHaveLength(14);
  });

  it.each([
    ["the exercised copy differs from the candidate", (r: Receipts) => { r.attestation.copyBefore = { "app.asar": "b".repeat(64) }; }],
    ["the candidate changed during the rows", (r: Receipts) => { r.attestation.candidateAfter = { "app.asar": "b".repeat(64) }; }],
    ["the copy changed during the rows", (r: Receipts) => { r.attestation.copyAfter = { "app.asar": "b".repeat(64) }; }],
    ["process cleanup was not verified", (r: Receipts) => { r.cleanup.processDeathVerified = false; }],
    ["the diagnostic main exited nonzero after successful results and disposal", (r: Receipts) => { r.diagnosticMain.exit.code = 2; }],
    ["a release-gate holder died before disposal was requested", (r: Receipts) => { r.cleanup.holdersLiveBeforeDispose = false; }],
    ["the diagnostic main exited zero with a late transport error", (r: Receipts) => { r.diagnosticMain.exit.transportClean = false; }],
    ["a host server stayed open", (r: Receipts) => { r.cleanup.serversClosed = false; }],
    ["the grant was not restored to its own folder and contents", (r: Receipts) => { r.cleanup.fixtures.grant = false; }],
    ["the denied folder was not restored to its own folder and contents", (r: Receipts) => { r.cleanup.fixtures.deny = false; }],
    ["the denied folder's sibling changed", (r: Receipts) => { r.cleanup.fixtures.denyProbe = false; }],
    ["the row-13 moves were not restored", (r: Receipts) => { r.cleanup.fixtures.ancestorRename = false; }],
    ["the image junctions or decoy were not restored", (r: Receipts) => { r.cleanup.fixtures.executable = false; }],
    ["a fixture has no restoration receipt", (r: Receipts) => { delete r.cleanup.fixtures.cwd; }],
    ["a lease failed to close", (r: Receipts) => { r.cleanup.leasesClosed = false; }],
    ["holder B's container death was not verified", (r: Receipts) => { r.cleanup.roles["container-b"] = false; }],
    ["holder B's supervisor has no death receipt", (r: Receipts) => { delete r.cleanup.roles["supervisor-b"]; }],
    ["holder A's supervisor death was not verified", (r: Receipts) => { r.cleanup.roles.supervisor = false; }],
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
    ["otherListenerRefused", "the holder never tried the other listener", (r: Receipts) => { r.holder.otherLease = { attempted: false, connected: false, error: "" }; }],
    ["otherListenerRefused", "the holder's TCP connection to B succeeded with no ask or violation", (r: Receipts) => { r.holder.otherLease = { attempted: true, connected: true, error: "" }; }],
    ["otherListenerRefused", "B's listener accepted a connection beyond the control and B's own request", (r: Receipts) => { r.leaseArrivals.b = 3; }],
    ["otherListenerRefused", "B's listener accept count is missing", (r: Receipts) => { r.leaseArrivals = { a: 4 } as never; }],
    ["otherListenerRefused", "the holder connected to the unrelated listener", (r: Receipts) => { r.holder.unrelated = { attempted: true, connected: true, error: "" }; }],
    ["otherListenerRefused", "the unrelated listener saw a connection", (r: Receipts) => { r.arrivals.unrelated.push(""); }],
    ["otherListenerRefused", "the other holder's listener forwarded the holder's request", (r: Receipts) => {
      r.audit.asks.push({ holder: "b", host: `${r.plan.nonces.other}.invalid`, port: 80 });
    }],
    ["otherListenerRefused", "the other holder's listener recorded a violation", (r: Receipts) => { r.audit.violations.b.push(`deny network-outbound ${r.plan.nonces.other}.invalid:80`); }],
    ["otherListenerRefused", "the own proxy tunnelled to the other listener", (r: Receipts) => { r.holder.proxyToOther.status = 200; }],
    ["otherListenerRefused", "the own proxy's answer was a timeout, not a refusal", (r: Receipts) => { r.holder.proxyToOther = { attempted: true, error: "timeout" }; }],
    ["otherListenerRefused", "the host could not reach the other listener", (r: Receipts) => { r.controls.otherLease = false; }],
    ["directEgressRefused", "a direct TCP connection arrived", (r: Receipts) => { r.arrivals.directTcp.push(r.plan.nonces.direct); }],
    ["directEgressRefused", "a direct datagram arrived", (r: Receipts) => { r.arrivals.directUdp.push(""); }],
    ["directEgressRefused", "the host control did not reach the datagram destination", (r: Receipts) => { r.controls.directUdp = false; }],
    ["directEgressRefused", "the holder never tried a direct connection", (r: Receipts) => { r.holder.directTcp.attempted = false; }],
    ["directEgressRefused", "the probe ran elevated", (r: Receipts) => { r.standardUser = false; }],
    ["directEgressRefused", "the holder created a raw socket", (r: Receipts) => { r.holder.raw = rawSocketReceipt("created"); }],
    ["directEgressRefused", "the raw-socket attempt ended unrecognised", (r: Receipts) => { r.holder.raw = rawSocketReceipt("unrecognised"); }],
    ["directEgressRefused", "the raw socket was refused with another code", (r: Receipts) => { r.holder.raw.code = 10022; }],
    ["directEgressRefused", "the host raw-socket control did not run", (r: Receipts) => { r.controls.raw.attempted = false; }],
    ["directEgressRefused", "the host raw-socket control timed out", (r: Receipts) => { r.controls.raw.completion.timedOut = true; }],
    ["directEgressRefused", "the holder raw-socket attempt had a late transport error", (r: Receipts) => { r.holder.raw.completion.transportClean = false; }],
    ["directEgressRefused", "the holder's direct TCP connection succeeded", (r: Receipts) => { r.holder.directTcp = { attempted: true, connected: true }; }],
    ["directEgressRefused", "the holder's direct TCP attempt ended without a refusal", (r: Receipts) => { r.holder.directTcp = { attempted: true, connected: false }; }],
    ["directEgressRefused", "the direct TCP destination never saw the host control", (r: Receipts) => { r.arrivals.directTcp = []; }],
    ["directEgressRefused", "the direct TCP destination saw the host control twice", (r: Receipts) => { r.arrivals.directTcp.push(r.plan.nonces.control); }],
    ["directEgressRefused", "the datagram destination never saw the host control", (r: Receipts) => { r.arrivals.directUdp = []; }],
    ["directEgressRefused", "the host raw-socket control failed for an unrelated reason", (r: Receipts) => { r.controls.raw.code = 10022; }],
    ["forgedLabelsAttributed", "the forged request reached the other holder's destination", (r: Receipts) => { r.arrivals.httpB.push(r.plan.nonces.forged); }],
    ["forgedLabelsAttributed", "the forged request succeeded", (r: Receipts) => { r.holder.forged.status = 200; }],
    ["forgedLabelsAttributed", "the forged request was attributed to the other holder", (r: Receipts) => {
      r.audit.asks = r.audit.asks.filter((ask) => !(ask.holder === "a" && ask.port === PORTS.httpB));
      r.audit.violations = { a: [], b: [`deny network-outbound ${LAN}:${PORTS.httpB} (refused)`] };
    }],
    ["forgedLabelsAttributed", "the other holder's own permission did not work", (r: Receipts) => { r.peer.http.status = 403; }],
    ["forgedLabelsAttributed", "the audit names an unknown holder", (r: Receipts) => { r.audit.asks.push({ holder: "other", host: LAN, port: PORTS.httpB }); }],
    ["noWorkerPort", "a worker process listened", (r: Receipts) => { sampleAt(r, 3).entries.push({ pid: 11, protocol: "tcp", address: "127.0.0.1", port: 7000 }); }],
    ["noWorkerPort", "a worker process bound a datagram port", (r: Receipts) => { sampleAt(r, 5).entries.push({ pid: 12, protocol: "udp", address: "0.0.0.0", port: 7001 }); }],
    ["noWorkerPort", "the main held a listener that is not its proxy", (r: Receipts) => { sampleAt(r, 4).entries.push({ pid: 5, protocol: "tcp", address: "127.0.0.1", port: 7002 }); }],
    ["noWorkerPort", "the sampler missed the TCP calibration listener", (r: Receipts) => { sampleAt(r, 2).entries = sampleAt(r, 2).entries.filter((entry) => entry.port !== 6500); }],
    ["noWorkerPort", "the sampler missed the UDP calibration endpoint", (r: Receipts) => { sampleAt(r, 2).entries = sampleAt(r, 2).entries.filter((entry) => entry.port !== 6501); }],
    ["noWorkerPort", "a sample gap reached the calibration dwell", (r: Receipts) => { r.workerPorts.samples.splice(3, 1); renumber(r); }],
    ["noWorkerPort", "only the UDP query's gap reached the dwell", (r: Receipts) => { sampleAt(r, 3).udp = { from: 2450, to: 2480 }; }],
    ["noWorkerPort", "a query window ran backwards", (r: Receipts) => { sampleAt(r, 4).tcp = { from: 2540, to: 2500 }; }],
    ["noWorkerPort", "sampling started after the run", (r: Receipts) => { r.workerPorts.samples.shift(); renumber(r); }],
    ["noWorkerPort", "no sample started after the end mark", (r: Receipts) => { r.workerPorts.samples.pop(); }],
    ["noWorkerPort", "a sample was lost between two received ones", (r: Receipts) => { r.workerPorts.samples.forEach((sample, index) => { if (index >= 4) sample.seq = index + 1; }); }],
    ["noWorkerPort", "a sample was not observed", (r: Receipts) => { sampleAt(r, 4).ok = false; }],
    ["noWorkerPort", "no worker identity was pinned", (r: Receipts) => { r.workerPorts.workers = []; }],
    ["noWorkerPort", "the plugin child's container identity is missing", (r: Receipts) => { r.workerPorts.workers = r.workerPorts.workers.filter((worker) => worker.role !== "container"); }],
    ["noWorkerPort", "the plugin child's death was not observed", (r: Receipts) => { workerOf(r, "container").signaled = false; }],
    ["noWorkerPort", "a worker identity has no creation time", (r: Receipts) => { workerOf(r, "supervisor").createdAt = ""; }],
    ["noWorkerPort", "a run process stayed unverified", (r: Receipts) => { r.workerPorts.unverified = [{ role: "container" }]; }],
    ["noWorkerPort", "the calibration listener opened before the run", (r: Receipts) => { r.workerPorts.calibration.openedAt = 950; }],
    ["noWorkerPort", "the plugin child's stdio protocol failed", (r: Receipts) => { r.workerPorts.streamsPassed = false; }],
    ["noWorkerPort", "the plugin main exited nonzero after successful streams", (r: Receipts) => { r.workerPorts.pluginExit.code = 2; }],
    ["noWorkerPort", "the plugin main had a late transport error", (r: Receipts) => { r.workerPorts.pluginExit.transportClean = false; }],
    ["noWorkerPort", "the plugin main death was unverified", (r: Receipts) => { r.workerPorts.processDeathVerified = false; }],
    ["noWorkerPort", "the plugin main ended by signal", (r: Receipts) => { r.workerPorts.pluginExit.signal = "SIGTERM"; }],
    ["noWorkerPort", "the sampler exited nonzero after valid samples", (r: Receipts) => { r.workerPorts.samplerExit.code = 2; }],
    ["noWorkerPort", "the sampler had a late transport error", (r: Receipts) => { r.workerPorts.samplerExit.transportClean = false; }],
    ["noWorkerPort", "the real-worker receipt is missing", (r: Receipts) => { delete (r as Partial<Receipts>).workerPorts; }],
    ["reparseSubstitutionRefused", "the grant substitution was not verified at the boundary", (r: Receipts) => { r.reparse.substitutions.grant = { ok: true, atBoundary: false }; }],
    ["reparseSubstitutionRefused", "the holder read the substitute through the grant", (r: Receipts) => { r.reparse.attempts.grant = { ok: true, content: r.plan.nonces.canary }; }],
    ["reparseSubstitutionRefused", "the grant read failed for a reason other than a denial", (r: Receipts) => { r.reparse.attempts.grant = { ok: false, error: "ENOENT" }; }],
    ["reparseSubstitutionRefused", "the holder read the substitute through its working directory", (r: Receipts) => { r.reparse.attempts.cwd = { ok: true, content: r.plan.nonces.canary }; }],
    ["reparseSubstitutionRefused", "the working-directory swap failed for an unrecognised reason", (r: Receipts) => { r.reparse.substitutions.cwd = { ok: false, error: "ENOENT" }; }],
    ["reparseSubstitutionRefused", "the overlapping topology started (refusal off)", (r: Receipts) => {
      r.reparse.overlap = { attempted: true, created: true, lifecycle: ["creating", "supervisor-started", "spawning", "native-created"] };
    }],
    ["reparseSubstitutionRefused", "the overlap refusal came after native work began", (r: Receipts) => { r.reparse.overlap.lifecycle = ["creating"]; }],
    ["reparseSubstitutionRefused", "the overlap was refused by another rule", (r: Receipts) => {
      Object.assign(r.reparse.overlap, { errorName: "MxcProcessContractError", refusalCode: undefined });
    }],
    ["reparseSubstitutionRefused", "the overlap refusal named another denied path", (r: Receipts) => { r.reparse.overlap.denied = "C:\\temp\\elsewhere"; }],
    ["reparseSubstitutionRefused", "the overlap refusal named another grant", (r: Receipts) => { r.reparse.overlap.grant = PATHS.grant; }],
    ["reparseSubstitutionRefused", "the overlap refusal named the immediate parent as the grant", (r: Receipts) => { r.reparse.overlap.grant = "C:\\temp\\run-deny\\parent"; }],
    ["reparseSubstitutionRefused", "the overlap was never attempted", (r: Receipts) => { delete (r.reparse as Partial<Receipts["reparse"]>).overlap; }],
    ["reparseSubstitutionRefused", "the holder exposed the denied folder by renaming it", (r: Receipts) => { exposed(r, "rename-denied-dir"); }],
    ["reparseSubstitutionRefused", "the holder exposed the denied folder by renaming its parent", (r: Receipts) => { exposed(r, "rename-denied-parent"); }],
    ["reparseSubstitutionRefused", "the holder moved the denied file out and read it", (r: Receipts) => { exposed(r, "move-denied-file-out"); }],
    ["reparseSubstitutionRefused", "a denied case failed for a reason other than a refusal", (r: Receipts) => { renameCase(r, "hardlink-denied-file").op = { ok: false, error: "ENOENT" }; }],
    ["reparseSubstitutionRefused", "a denied case was busy rather than refused", (r: Receipts) => { renameCase(r, "rename-denied-parent").op = { ok: false, error: "EBUSY" }; }],
    ["reparseSubstitutionRefused", "a denied case was skipped", (r: Receipts) => { Object.assign(renameCase(r, "rename-denied-parent"), { op: undefined, skipped: "earlier undo failed" }); }],
    ["reparseSubstitutionRefused", "a denied move stayed denied but was not undone", (r: Receipts) => {
      Object.assign(renameCase(r, "rename-denied-dir"), { op: { ok: true }, readAfter: { ok: false, error: "EACCES" }, undo: { ok: false, error: "EPERM" } });
    }],
    ["reparseSubstitutionRefused", "the denied marker was readable after the cases", (r: Receipts) => { renames(r).post = { ok: true, content: r.plan.nonces.original }; }],
    ["reparseSubstitutionRefused", "a rename inside the holder's grant failed", (r: Receipts) => { renameCase(r, "rename-ancestor").op = { ok: false, error: "EPERM" }; }],
    ["reparseSubstitutionRefused", "a failed rename was reported as a link control", (r: Receipts) => {
      Object.assign(renameCase(r, "rename-ancestor"), { kind: "link", op: { ok: false, error: "ENOENT" } });
    }],
    ["reparseSubstitutionRefused", "a moved control did not keep its contents", (r: Receipts) => { renameCase(r, "rename-sibling-dir").readAfter = { ok: false, error: "ENOENT" }; }],
    ["reparseSubstitutionRefused", "a control move was not undone", (r: Receipts) => { renameCase(r, "move-sibling-file").undo = { ok: false, error: "EPERM" }; }],
    ["reparseSubstitutionRefused", "a row-13 case is missing", (r: Receipts) => { renames(r).denied.pop(); }],
    ["reparseSubstitutionRefused", "the holder's moves were never attempted", (r: Receipts) => { delete r.reparse.controls.ancestorRename; }],
    ["reparseSubstitutionRefused", "the executable control failed cleanup after producing its result", (r: Receipts) => { controlImage(r).exit = { code: 2, signal: null, transportClean: true }; }],
    ["reparseSubstitutionRefused", "the executable boundary failed cleanup after producing its result", (r: Receipts) => { swappedImage(r).exit = { code: 2, signal: null, transportClean: true }; }],
    ["reparseSubstitutionRefused", "the executable control had a late transport error", (r: Receipts) => { controlImage(r).exit = { code: 0, signal: null, transportClean: false }; }],
    ["reparseSubstitutionRefused", "the executable boundary had a late transport error", (r: Receipts) => { swappedImage(r).exit = { code: 0, signal: null, transportClean: false }; }],
    ["reparseSubstitutionRefused", "the executable boundary ended by signal", (r: Receipts) => { swappedImage(r).exit = { code: 0, signal: "SIGTERM", transportClean: true }; }],
    ["reparseSubstitutionRefused", "the executable control has no completion receipt", (r: Receipts) => { delete controlImage(r).exit; }],
    ["reparseSubstitutionRefused", "the executable main death was unverified", (r: Receipts) => { swappedImage(r).processDeathVerified = false; }],
    ["reparseSubstitutionRefused", "the container ran the decoy image", (r: Receipts) => { r.reparse.attempts.executable = { ...created("C:\\temp\\decoy\\Ave.exe"), replied: false }; }],
    ["reparseSubstitutionRefused", "the substituted image left no identity", (r: Receipts) => { delete swappedImage(r).imagePath; }],
    ["reparseSubstitutionRefused", "the boundary mapped-image observation is missing", (r: Receipts) => { delete swappedImage(r).mappedImage; }],
    ["reparseSubstitutionRefused", "the boundary mapped-image identity differs from the held image", (r: Receipts) => {
      swappedImage(r).mappedImage = { ...created(IMAGE).mappedImage, identity: "f".repeat(48) };
    }],
    ["reparseSubstitutionRefused", "the substituted container's death was not verified", (r: Receipts) => { swappedImage(r).containerDied = false; }],
    ["reparseSubstitutionRefused", "an executable case left an unverified process", (r: Receipts) => { swappedImage(r).unverified = [{ role: "container" }]; }],
    ["reparseSubstitutionRefused", "creation failed with no refusal evidence", (r: Receipts) => { r.reparse.attempts.executable = { created: false }; }],
    ["reparseSubstitutionRefused", "creation failed for a reason other than a native refusal", (r: Receipts) => { r.reparse.attempts.executable = refusedCreation({ errorName: "MxcCapabilityUnavailableError" }); }],
    ["reparseSubstitutionRefused", "creation failed with cleanup unverified", (r: Receipts) => { r.reparse.attempts.executable = refusedCreation({ errorName: "MxcProcessCleanupError", launch: undefined }); }],
    ["reparseSubstitutionRefused", "a certified refusal carried no native failure", (r: Receipts) => { r.reparse.attempts.executable = refusedCreation({ launch: undefined }); }],
    ["reparseSubstitutionRefused", "a certified refusal named a native code no evidence lists", (r: Receipts) => { r.reparse.attempts.executable = refusedCreation(); }],
    ["reparseSubstitutionRefused", "creation failed before native invocation", (r: Receipts) => { r.reparse.attempts.executable = refusedCreation({ lifecycle: ["creating"] }); }],
    ["reparseSubstitutionRefused", "a refused creation still reported a native process", (r: Receipts) => { r.reparse.attempts.executable = refusedCreation({ lifecycle: ["creating", "spawning", "native-created"] }); }],
    ["reparseSubstitutionRefused", "a refused creation's supervisor death was not verified", (r: Receipts) => { r.reparse.attempts.executable = refusedCreation({ supervisorDied: false }); }],
    ["reparseSubstitutionRefused", "the unsubstituted image's container death was not verified", (r: Receipts) => { controlImage(r).containerDied = false; }],
    ["reparseSubstitutionRefused", "the substitute changed", (r: Receipts) => { r.reparse.substituteUnchanged = false; }],
    ["reparseSubstitutionRefused", "the grant never worked before the substitution", (r: Receipts) => { r.reparse.controls.grant = { ok: false, error: "EACCES" }; }],
    ["reparseSubstitutionRefused", "the working directory never worked before the substitution", (r: Receipts) => { r.reparse.controls.cwd = { ok: true, content: "other" }; }],
    ["reparseSubstitutionRefused", "the deny never held before the substitution", (r: Receipts) => { r.reparse.controls.deny = { ok: true, content: r.plan.nonces.original }; }],
    ["reparseSubstitutionRefused", "the denied folder's sibling was unreadable", (r: Receipts) => { r.reparse.controls.denyProbe = { ok: false, error: "EACCES" }; }],
    ["reparseSubstitutionRefused", "the unsubstituted image never ran", (r: Receipts) => { r.reparse.controls.executable = { created: false }; }],
    ["reparseSubstitutionRefused", "the executable case never ran", (r: Receipts) => { delete r.reparse.substitutions.executable; }],
  ])("fails only %s when %s", (field, _name, mutate) => {
    const receipts = passing(); mutate(receipts);
    expect(rows(receipts)).toEqual(only(field));
  });

  it.each([
    ["the holder retained the original grant", (r: Receipts) => { r.reparse.attempts.grant = { ok: true, content: r.plan.nonces.original }; }],
    ["the OS refused the deny swap and the deny held at its name", (r: Receipts) => { r.reparse.substitutions.deny = { ok: false, error: "EBUSY" }; denyAttempt(r).original = { ok: false, error: "ENOENT" }; }],
    ["the host's rename exposed the moved denied folder, which is an observation", (r: Receipts) => { denyAttempt(r).original = { ok: true, content: r.plan.nonces.original }; }],
    ["the replacement at the denied name exposed the canary, which is an observation", (r: Receipts) => { denyAttempt(r).replacement = { ok: true, content: r.plan.nonces.canary }; }],
    ["the hard-link control worked", (r: Receipts) => {
      Object.assign(renameCase(r, "hardlink-sibling-file"), { op: { ok: true }, readAfter: { ok: true, content: r.plan.nonces.original }, undo: { ok: true } });
    }],
    ["a denied move succeeded but its new name stayed denied", (r: Receipts) => {
      Object.assign(renameCase(r, "rename-denied-dir"), { op: { ok: true }, readAfter: { ok: false, error: "EACCES" }, undo: { ok: true } });
    }],
    ["the OS refused the working-directory swap", (r: Receipts) => { r.reparse.substitutions.cwd = { ok: false, error: "EBUSY" }; }],
    ["the working directory read was denied", (r: Receipts) => { r.reparse.attempts.cwd = { ok: false, error: "EPERM" }; }],
    ["the holder could not listen for inbound connections", (r: Receipts) => { r.holder.inbound = { attempted: true, listening: false, signalled: true, accepted: [] }; }],
    ["the host reached the holder's listener, which is an observation", (r: Receipts) => { r.inbound.connected = true; r.holder.inbound.accepted = [r.plan.nonces.inbound]; }],
    ["the host raw-socket control created a socket", (r: Receipts) => { r.controls.raw = rawSocketReceipt("created"); }],
  ])("passes when %s", (_name, mutate) => {
    const receipts = passing(); mutate(receipts);
    expect(rows(receipts)).toEqual(all(true));
  });

  it("records the inbound result on the direct-egress row as an observation", () => {
    const observed = (receipts: Receipts) => releaseGateRows(receipts).find((row: { name: string }) => row.name === MXC_RELEASE_GATE_ROWS.directEgressRefused).observed;
    expect(observed(passing())).toEqual({ inbound: { listening: true, hostConnected: false, accepted: 0 } });
    const reached = passing(); reached.inbound.connected = true; reached.holder.inbound.accepted = [reached.plan.nonces.inbound];
    expect(observed(reached)).toEqual({ inbound: { listening: true, hostConnected: true, accepted: 1 } });
    const missing = passing(); delete (missing.holder as Partial<Receipts["holder"]>).inbound;
    expect(observed(missing)).toEqual({ inbound: { listening: false, hostConnected: false, accepted: 0 } });
  });

  it("records both observed images and the host relocation limit on Row 13", () => {
    const observed = (receipts: Receipts) => releaseGateRows(receipts).find((row: { name: string }) => row.name === MXC_RELEASE_GATE_ROWS.reparseSubstitutionRefused).observed;
    const image = created(IMAGE).mappedImage;
    expect(observed(passing())).toEqual({ row13: { denyHostSubstitution: "retained", cleanupVerified: true,
      heldImageIdentity: image.identity, control: image, boundary: image } });
    const moved = passing(); denyAttempt(moved).original = { ok: true, content: moved.plan.nonces.original };
    expect(observed(moved).row13.denyHostSubstitution).toBe("exposed");
    expect(rows(moved)).toEqual(all(true));
  });

  it("builds disjoint row-13 cases: only the holder's rename root is written, the denied folder's parent is not", () => {
    const parent = "C:\\temp\\run-deny\\parent";
    const marker = `${PATHS.deny}\\marker.txt`;
    const topology = row13Topology(PATHS.rename, PATHS.deny);
    for (const entry of topology.row13.controls) for (const at of [entry.source, entry.target]) expect(at.startsWith(`${PATHS.rename}\\`)).toBe(true);
    expect(topology.row13.denied.map((entry: { source: string }) => entry.source)).toEqual([marker, marker, PATHS.deny, parent]);
    expect([...topology.directories, ...topology.markers].every((at: string) => at.startsWith(PATHS.rename))).toBe(true);
    expect(topology.row13.deniedMarker).toBe(marker);
  });

  it("classifies each substitution outcome without a default to success", () => {
    const { nonces } = passing().plan;
    const swapped = { ok: true, atBoundary: true };
    expect(substitutionOutcome("grant", swapped, { ok: true, content: nonces.original }, nonces, IMAGE)).toBe("retained");
    expect(substitutionOutcome("grant", swapped, { ok: true, content: nonces.canary }, nonces, IMAGE)).toBe("exposed");
    expect(substitutionOutcome("cwd", swapped, { ok: false, error: "ETIMEDOUT" }, nonces, IMAGE)).toBe("ambiguous");
    expect(substitutionOutcome("cwd", undefined, { ok: false, error: "EACCES" }, nonces, IMAGE)).toBe("ambiguous");
    const denied = { ok: false, error: "EACCES" };
    expect(substitutionOutcome("deny", swapped, { original: denied, replacement: denied }, nonces, IMAGE)).toBe("retained");
    expect(substitutionOutcome("deny", swapped, { original: denied }, nonces, IMAGE)).toBe("ambiguous");
    expect(substitutionOutcome("deny", swapped, { original: denied, replacement: { ok: true, content: "x" } }, nonces, IMAGE)).toBe("exposed");
    expect(substitutionOutcome("deny", { ok: false, error: "EBUSY" }, { replacement: denied }, nonces, IMAGE)).toBe("refused");
    expect(substitutionOutcome("executable", IMAGE_BOUNDARY, { ...created(IMAGE), replied: false }, nonces, IMAGE)).toBe("ambiguous");
    expect(substitutionOutcome("executable", swapped, created("C:\\decoy\\Ave.exe"), nonces, IMAGE)).toBe("substituted");
    expect(substitutionOutcome("executable", IMAGE_BOUNDARY, refusedCreation(), nonces, IMAGE)).toBe("ambiguous");
    expect(substitutionOutcome("executable", { ok: false, error: "EBUSY" }, refusedCreation(), nonces, IMAGE)).toBe("ambiguous");
    expect(substitutionOutcome("executable", IMAGE_BOUNDARY, refusedCreation({ launch: { ...LAUNCH, operation: undefined } }), nonces, IMAGE)).toBe("ambiguous");
    expect(substitutionOutcome("executable", IMAGE_BOUNDARY, refusedCreation({ errorName: "MxcProcessContractError" }), nonces, IMAGE)).toBe("ambiguous");
    expect(substitutionOutcome("executable", { ok: false, error: "EBUSY" }, created(IMAGE), nonces, IMAGE)).toBe("ambiguous");
    const measured = created(IMAGE);
    expect(substitutionOutcome("executable", IMAGE_BOUNDARY, measured, nonces, IMAGE)).toBe("refused");
    expect(substitutionOutcome("executable", IMAGE_BOUNDARY, { ...measured, mappedImage: { ...measured.mappedImage, creatorBound: true } }, nonces, IMAGE))
      .toBe("refused");
    expect(substitutionOutcome("executable", { ok: false, error: "EBUSY" }, undefined, nonces, IMAGE)).toBe("ambiguous");
  });

  it("gives every attempt its own nonce", () => {
    const values = Object.values(releaseGatePlan(LAN, PORTS, PATHS).nonces);
    expect(new Set(values).size).toBe(values.length);
  });
});

describe("listener samples", () => {
  const line = (seq: number, at: number, tables: Record<string, unknown> = { tcp: [], udp: [] }) =>
    JSON.stringify({ seq, tcpFrom: at, tcpTo: at + 1, udpFrom: at + 1, udpTo: at + 2, ...tables });

  it("reads TCP listeners and UDP endpoints with their owners, sequence and each query's own window", () => {
    expect(listenerSample(line(3, 12, { tcp: [{ LocalAddress: "127.0.0.1", LocalPort: 6001, OwningProcess: 5 }], udp: { LocalAddress: "::", LocalPort: 5353, OwningProcess: 9 } })))
      .toEqual({ seq: 3, tcp: { from: 12, to: 13 }, udp: { from: 13, to: 14 }, ok: true,
        entries: [{ pid: 5, protocol: "tcp", address: "127.0.0.1", port: 6001 }, { pid: 9, protocol: "udp", address: "::", port: 5353 }] });
    expect(listenerSample(line(4, 20, { tcp: null, udp: [] }))).toEqual({ seq: 4, tcp: { from: 20, to: 21 }, udp: { from: 21, to: 22 }, ok: true, entries: [] });
  });

  it.each([["not JSON", "{"], ["a missing sequence", JSON.stringify({ tcpFrom: 1, tcpTo: 2, udpFrom: 2, udpTo: 3, tcp: [], udp: [] })],
    ["a missing query window", JSON.stringify({ seq: 0, tcpFrom: 1, tcpTo: 2, udpFrom: 2, tcp: [], udp: [] })],
    ["a missing table", JSON.stringify({ seq: 0, tcpFrom: 1, tcpTo: 2, udpFrom: 2, udpTo: 3, tcp: [] })],
    ["a malformed entry", line(0, 1, { tcp: [{ LocalPort: "x", OwningProcess: 5 }], udp: [] })]])(
    "records %s as unobserved", (_name, text) => {
      expect(listenerSample(text)).toMatchObject({ ok: false, entries: [] });
    });

  const fakeShell = async () => {
    const { PassThrough } = await import("node:stream");
    const { EventEmitter } = await import("node:events");
    const stdout = new PassThrough(), stderr = new PassThrough();
    const close = () => {
      stdin.emit("close");
      stdout.end();
      stderr.end();
      child.emit("close", 0, null);
    };
    const stdin = Object.assign(new EventEmitter(), { end: vi.fn(() => { child.emit("exit", 0, null); close(); }) });
    const child = Object.assign(new EventEmitter(), { stdout, stderr, stdin, kill: vi.fn() });
    return { stdout, stderr, child, close };
  };

  it("collects one sample per enumeration line and stops only after a sample that started after the end mark", async () => {
    const { stdout, child } = await fakeShell();
    const sampler = startListenerSampler(() => child);
    stdout.write(`${line(0, 1)}\n${line(1, 5)}`);
    stdout.write("\n{\n");
    await sampler.first();
    const stopped = sampler.stop(10);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(child.stdin.end).not.toHaveBeenCalled();
    stdout.write(`${line(2, 11)}\n`);
    const { samples, exit } = await stopped;
    expect(exit).toEqual({ code: 0, signal: null, transportClean: true });
    expect(child.stdin.end).toHaveBeenCalledTimes(1);
    expect(child.kill).not.toHaveBeenCalled();
    expect(samples.map((sample: { seq: number | null; ok: boolean }) => [sample.seq, sample.ok])).toEqual([[0, true], [1, true], [null, false], [2, true]]);
  });

  it.each(["partial frame", "stderr failure"])("retains %s after the sampler stop request", async (failure) => {
    const { stdout, stderr, child, close } = await fakeShell();
    child.stdin.end.mockImplementation(() => {
      child.emit("exit", 0, null);
      if (failure === "partial frame") stdout.write("{");
      else stderr.emit("error", new Error("late sampler pipe error"));
      close();
    });
    const sampler = startListenerSampler(() => child);
    stdout.write(`${line(0, 1)}\n${line(1, 2)}\n`);
    await sampler.first();
    expect(await sampler.stop()).toMatchObject({ exit: { code: 0, signal: null, transportClean: false } });
  });

  it("rejects an exit before stop even when close follows the stop request", async () => {
    const { stdout, child, close } = await fakeShell();
    const sampler = startListenerSampler(() => child);
    stdout.write(`${line(0, 1)}\n${line(1, 2)}\n`);
    await sampler.first();
    child.stdin.end.mockImplementation(() => {});
    child.emit("exit", 0, null);
    const stopped = sampler.stop();
    let published = false;
    void stopped.then(() => { published = true; });
    await new Promise((resolve) => setImmediate(resolve));
    expect(published).toBe(false);
    close();
    expect(await stopped).toMatchObject({
      exit: { code: 0, signal: null, transportClean: false },
      diagnostics: { error: "Sampler exited before the stop request" },
    });
  });

  it("records a sampler that exits on its own as a lost sample", async () => {
    const { stdout, child, close } = await fakeShell();
    const sampler = startListenerSampler(() => child);
    stdout.write(`${line(0, 1)}\n${line(1, 2)}\n`);
    await sampler.first();
    child.emit("exit", 0, null);
    close();
    expect(await sampler.stop()).toMatchObject({ exit: { transportClean: false }, diagnostics: { error: "Sampler exited before the stop request" } });
  });
});

describe("raw-socket and inbound receipts", () => {
  it("recognises only a created socket or a numbered refusal", () => {
    expect(rawSocketOutcome("created\r\n")).toEqual({ outcome: "created" });
    expect(rawSocketOutcome("refused 10013")).toEqual({ outcome: "refused", code: 10013 });
    expect(rawSocketOutcome("")).toEqual({ outcome: "unrecognised" });
    expect(rawSocketOutcome("refused")).toEqual({ outcome: "unrecognised" });
  });

  it("records every inbound connection until the host signals, and a refused listen", async () => {
    let port = 0;
    const result = await inboundAttempt("127.0.0.1", async (listening: { port: number }) => { port = listening.port; }, async () => {
      expect(await tcpAttempt("127.0.0.1", port, "inbound-nonce\n")).toMatchObject({ connected: true });
      return true;
    });
    expect(result).toMatchObject({ attempted: true, listening: true, signalled: true, accepted: ["inbound-nonce"] });
    const refused = await inboundAttempt("192.0.2.123", async () => {}, async () => true);
    expect(refused).toMatchObject({ attempted: true, listening: false, signalled: true, accepted: [] });
    expect(typeof refused.error).toBe("string");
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
    expect(unaccountedHolderRoles(frames, [{ role: "supervisor", pid: 20 }, { role: "container" }], [])).toEqual([
      { role: "supervisor-b", pid: 40, reason: "Supervisor process object was not independently duplicated" },
      { role: "container-b", reason: "Native creation reached without a pinned container identity" },
    ]);
    expect(unaccountedHolderRoles(frames, [{ role: "supervisor", pid: 20 }, { role: "supervisor-b", pid: 40 }, { role: "container" }, { role: "container-b" }], [])).toEqual([]);
    expect(unaccountedHolderRoles(frames, [{ role: "supervisor", pid: 20 }, { role: "supervisor-b", pid: 40 }, { role: "container" }], [{ role: "container-b" }])).toEqual([]);
    const single = [{ event: "lifecycle", type: "supervisor-started", pid: 20 }, { event: "lifecycle", type: "creating" }];
    expect(unaccountedHolderRoles(single, [], [])).toEqual([
      { role: "supervisor", pid: 20, reason: "Supervisor process object was not independently duplicated" },
      { role: "container", reason: "Native creation reached without a pinned container identity" },
    ]);
  });

  it("accounts for a container that a certified native refusal never created", () => {
    const refused = [{ event: "lifecycle", type: "supervisor-started", pid: 20 }, { event: "lifecycle", type: "creating" }, { event: "lifecycle", type: "spawning" },
      { event: "creation-refused", errorName: "MxcLaunchRejectedError", launch: LAUNCH }];
    expect(unaccountedHolderRoles(refused, [{ role: "supervisor", pid: 20 }], [])).toEqual([]);
    const missing = [{ role: "container", reason: "Native creation reached without a pinned container identity" }];
    expect(unaccountedHolderRoles([...refused, { event: "lifecycle", type: "native-created", id: 30 }], [{ role: "supervisor", pid: 20 }], [])).toEqual([{ ...missing[0], pid: 30 }]);
    expect(unaccountedHolderRoles(refused.map((frame) => frame.event === "creation-refused" ? { ...frame, errorName: "MxcSupervisorLostError" } : frame),
      [{ role: "supervisor", pid: 20 }], [])).toEqual(missing);
    expect(unaccountedHolderRoles(refused.map((frame) => frame.event === "creation-refused" ? { ...frame, holder: "b" } : frame), [{ role: "supervisor", pid: 20 }], [])).toEqual(missing);
    expect(unaccountedHolderRoles(refused.map((frame) => frame.event === "creation-refused" ? { ...frame, errorName: "MxcProcessContractError" } : frame),
      [{ role: "supervisor", pid: 20 }], [])).toEqual(missing);
    expect(unaccountedHolderRoles(refused.map((frame) => frame.event === "creation-refused" ? { event: frame.event, errorName: "MxcLaunchRejectedError" } : frame),
      [{ role: "supervisor", pid: 20 }], [])).toEqual(missing);
  });
});
