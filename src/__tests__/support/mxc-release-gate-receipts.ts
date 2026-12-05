// @ts-expect-error standalone probe helpers intentionally have no declaration output
import { PACKAGED_OBSERVATIONS, releaseGatePlan, releaseGateRows, row13Topology } from "../../../tools/mxc-probes/packaged-release-gate.mjs";
// @ts-expect-error standalone probe helpers intentionally have no declaration output
import { imagePathChain } from "../../../tools/mxc-probes/packaged-observer.mjs";

export const PORTS = { httpA: 4101, connectA: 4102, httpB: 4103, directTcp: 4104, directUdp: 4105, unrelated: 4106 };
export const LAN = "192.0.2.10";
export const IMAGE = "C:\\temp\\app\\Ave.exe";
export type Read = { ok: boolean; content?: string; error?: string };
export const PATHS = { grant: "C:\\temp\\run-grant", cwd: "C:\\temp\\run-cwd", deny: "C:\\temp\\run-deny\\parent\\denied", denyProbe: "C:\\temp\\run-deny\\parent\\probe.txt",
  rename: "C:\\temp\\run-rename" };
type Row13Case = { name: string; kind: string };
export type Row13Result = { name: string; kind: string; op?: Read; readAfter?: Read; undo?: Read; skipped?: string };
const ROW13 = row13Topology(PATHS.rename, PATHS.deny).row13 as { controls: Row13Case[]; denied: Row13Case[]; deniedMarker: string };

const IMAGE_CHAIN = (imagePathChain(IMAGE) as string[]).map((path, index) => ({
  path, identity: `0000000000000001${(index + 1).toString(16).padStart(32, "0")}`,
}));
export const IMAGE_BOUNDARY = { event: "image-boundary-attempt", entries: IMAGE_CHAIN.map((entry, index) => ({
  ...entry, statuses: { delete: 5, writeDac: 5, writeOwner: 5, writeExtendedAttributes: 5, writeAttributes: 5,
    ...(index < IMAGE_CHAIN.length - 1 ? { addFile: 5, addDirectory: 5, deleteChild: 5 } : { writeData: 5, appendData: 5 }) },
})) };

export function created(imagePath: string, boundary = true) {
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
export function rawSocketReceipt(outcome: string, code?: number) {
  return { attempted: true, outcome, code, completion: { code: 0, signal: null, timedOut: false, transportClean: true } };
}

export function passingReleaseGateReceipts(payload: Record<string, string> = { "app.asar": "a".repeat(64) }) {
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
  const manifest = () => ({ ...payload });
  return {
    plan,
    attestation: { candidate: manifest(), candidateAfter: manifest(), copyBefore: manifest(), copyAfter: manifest() },
    standardUser: true,
    diagnosticMain: { exit: { code: 0, signal: null as string | null, transportClean: true } },
    cleanup: { processDeathVerified: true, holdersLiveBeforeDispose: true, serversClosed: true, leasesClosed: true,
      fixtures: { grant: true, cwd: true, deny: true, denyProbe: true, executable: true, ancestorRename: true } as Record<string, boolean>,
      roles: { supervisor: true, container: true, workload: true, "supervisor-b": true, "container-b": true, "workload-b": true } as Record<string, boolean> },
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


export function passingPackagedObservations(payload: Record<string, string>) {
  const receipt = passingReleaseGateReceipts(payload);
  const rows: { name: string; passed: boolean; observed?: unknown; receipts?: typeof receipt }[] =
    releaseGateRows(receipt).map((row: { name: string; passed: boolean; observed?: unknown }) => ({
      ...row, receipts: structuredClone(receipt),
    }));
  return [
    ...rows,
    ...PACKAGED_OBSERVATIONS.filter((name: string) => !rows.some((row) => row.name === name))
      .map((name: string) => ({ name, passed: true })),
  ];
}
