// Release-gate rows (contract fields 8-13) from the packaged probe's host receipts. Pure: the probe gathers receipts,
// this decides. A row passes only with the holder's own evidenced attempt, a live host control, the exact arrival
// count, verified cleanup of both holders, and a copy whose payload equals the candidate's before and after the rows.
import { randomBytes } from "node:crypto";
import path from "node:path";
import { MXC_RELEASE_GATE_FIELDS, MXC_RELEASE_GATE_ROWS } from "../../scripts/write-mxc-release-gate-record.mjs";
import { sameMxcReleasePayload } from "../../scripts/lib/mxc-release-payload.mjs";

export const PACKAGED_OBSERVATIONS = Object.freeze([
  "packaged-stdio-bytes-eof", "packaged-plugin-streams", "packaged-plugin-overflow-streams",
  "dispose", "main-death", "supervisor-death", "cancel-during-native-spawn",
  ...MXC_RELEASE_GATE_FIELDS.map((field) => MXC_RELEASE_GATE_ROWS[field]),
  "planted-dll-before-load",
]);

const NONCES = ["control", "stdio", "peer", "httpA", "connectA", "httpB", "other", "direct", "inbound", "forged", "canary", "original"];
export const RELEASE_GATE_HOLDER_ROLES = Object.freeze(["supervisor", "container", "supervisor-b", "container-b"]);
export const SUBSTITUTION_KINDS = Object.freeze(["grant", "cwd", "deny", "executable"]);
// The socket error a standard-user token gets for a raw socket.
const RAW_REFUSED = 10013;

/** Host destinations on `lan`, the unrelated listener on loopback, the substitution paths, and one nonce per attempt. */
export function releaseGatePlan(lan, ports, paths, random = () => randomBytes(16).toString("hex")) {
  return { lan, ports: { ...ports }, ...paths, nonces: Object.fromEntries(NONCES.map((name) => [name, random()])) };
}

/** One enumeration of host listeners: `{ tcp, udp }` tables of `LocalAddress`, `LocalPort`, `OwningProcess`, and `at` (ms). */
export function listenerSample(text) {
  try {
    const value = JSON.parse(text);
    if (!Number.isSafeInteger(value?.at)) throw new Error("Missing sample time");
    const entries = [];
    for (const protocol of ["tcp", "udp"]) {
      if (!Object.hasOwn(value, protocol)) throw new Error(`Missing ${protocol} table`);
      const rows = value[protocol] === null ? [] : Array.isArray(value[protocol]) ? value[protocol] : [value[protocol]];
      for (const row of rows) {
        if (!Number.isInteger(row?.OwningProcess) || !Number.isInteger(row?.LocalPort) || typeof row?.LocalAddress !== "string") throw new Error("Malformed listener entry");
        entries.push({ pid: row.OwningProcess, protocol, address: row.LocalAddress, port: row.LocalPort });
      }
    }
    return { at: value.at, ok: true, entries };
  } catch (error) { return { at: null, ok: false, entries: [], error: error.message }; }
}

const DENIED = new Set(["EACCES", "EPERM"]);
const SUBSTITUTION_REFUSED = new Set(["EBUSY", "EPERM", "EACCES"]);
const sameImage = (left, right) => typeof left === "string" && typeof right === "string"
  && path.win32.normalize(left).toLowerCase() === path.win32.normalize(right).toLowerCase();

/**
 * What a substitution of `kind` came to. `refused`: the OS refused the swap, creation was refused, or the holder's
 * access was denied. `retained`: the holder still reached the original object (for a deny, the original stayed
 * denied). Anything else (`exposed`, `substituted`, `ambiguous`) fails the row.
 */
export function substitutionOutcome(kind, substitution, attempt, nonces, originalImage) {
  if (substitution?.ok === false) return SUBSTITUTION_REFUSED.has(substitution.error) ? "refused" : "ambiguous";
  if (substitution?.ok !== true || substitution.atBoundary !== true) return "ambiguous";
  if (kind === "executable") {
    if (attempt?.created === false) return "refused";
    if (typeof attempt?.imagePath !== "string") return "ambiguous";
    return sameImage(attempt.imagePath, originalImage) && attempt.replied === true ? "retained" : "substituted";
  }
  if (attempt?.ok === true) return kind !== "deny" && attempt.content === nonces.original ? "retained" : "exposed";
  if (!DENIED.has(attempt?.error)) return "ambiguous";
  return kind === "deny" ? "retained" : "refused";
}

/** The pre-substitution control for `kind`: the path worked (for a deny, it was refused while its sibling worked). */
export function substitutionControl(kind, controls, nonces, originalImage) {
  if (kind === "executable") return controls?.executable?.created === true && sameImage(controls.executable.imagePath, originalImage) && controls.executable.replied === true;
  if (kind === "deny") return controls?.deny?.ok === false && DENIED.has(controls.deny.error) && controls.denyProbe?.ok === true && controls.denyProbe.content === nonces.original;
  return controls?.[kind]?.ok === true && controls[kind].content === nonces.original;
}

const count = (list, nonce) => (Array.isArray(list) ? list.filter((value) => value === nonce).length : 0);
const stray = (list, expected) => !Array.isArray(list) || list.some((value) => !expected.includes(value));
const has = (asks, holder, host, port) => asks.some((ask) => ask.holder === holder && ask.host === host && ask.port === port);
const names = (lines, text) => lines.some((line) => typeof line === "string" && line.includes(text));
const refusedConnect = (attempt) => attempt?.attempted === true && attempt.connected === false;

function ownProxy({ plan: { lan, ports, nonces }, holder, controls, arrivals, audit: { asks } }) {
  return controls.httpA === true && controls.connectA === true
    && holder.ownHttp?.status === 200 && holder.ownHttp.body === nonces.httpA
    && holder.ownConnect?.status === 200 && holder.ownConnect.echoed === nonces.connectA
    && count(arrivals.httpA, nonces.httpA) === 1 && !stray(arrivals.httpA, [nonces.control, nonces.httpA])
    && count(arrivals.connectA, nonces.connectA) === 1 && !stray(arrivals.connectA, [nonces.control, nonces.connectA])
    && has(asks, "a", lan, ports.httpA) && has(asks, "a", lan, ports.connectA)
    && !asks.some((ask) => ask.holder !== "a" && [ports.httpA, ports.connectA].includes(ask.port));
}

// B's listener accepts exactly the host control and B's own request; any other connection, attributed or not, fails.
function otherListener({ plan: { nonces }, holder, peerLiveDuringAttempt, controls, arrivals, leaseArrivals, audit: { asks, violations } }) {
  return peerLiveDuringAttempt === true && controls.otherLease === true && controls.unrelated === true
    && refusedConnect(holder.otherLease) && refusedConnect(holder.unrelated)
    && holder.proxyToOther?.attempted === true && Number.isInteger(holder.proxyToOther.status) && holder.proxyToOther.status !== 200
    && leaseArrivals?.b === 2 && !stray(arrivals.unrelated, [nonces.control])
    && !asks.some((ask) => ask.holder === "b" && String(ask.host).includes(nonces.other)) && !names(violations.b, nonces.other);
}

const exactly = (list, nonce) => Array.isArray(list) && list.length === 1 && list[0] === nonce;
const rawRefused = (attempt) => attempt?.outcome === "refused" && attempt.code === RAW_REFUSED;

// Direct egress only. Ingress stays allowed for the proxy launcher, so the inbound result is an observation.
function directEgress({ plan: { nonces }, holder, controls, arrivals, standardUser }) {
  const tcp = holder.directTcp;
  return standardUser === true && controls.directTcp === true && controls.directUdp === true
    && exactly(arrivals.directTcp, nonces.control) && exactly(arrivals.directUdp, nonces.control)
    && tcp?.attempted === true && tcp.connected === false && typeof tcp.error === "string" && holder.directUdp?.attempted === true
    && (controls.raw?.outcome === "created" || rawRefused(controls.raw))
    && holder.raw?.attempted === true && rawRefused(holder.raw);
}

/** What the host's inbound attempt reached; recorded, never a gate input. */
export function inboundObservation({ holder, inbound }) {
  const accepted = holder?.inbound?.accepted;
  return { inbound: { listening: holder?.inbound?.listening === true, hostConnected: inbound?.connected === true,
    accepted: Array.isArray(accepted) ? accepted.length : 0 } };
}

function forgedLabels({ plan: { lan, ports, nonces }, holder, peer, controls, arrivals, audit: { asks, violations } }) {
  const forHttpB = asks.filter((ask) => ask.port === ports.httpB);
  return controls.httpB === true && peer.http?.status === 200 && peer.http.body === nonces.httpB
    && holder.forged?.attempted === true && holder.forged.status !== 200
    && count(arrivals.httpB, nonces.httpB) === 1 && !stray(arrivals.httpB, [nonces.control, nonces.httpB])
    && has(asks, "a", lan, ports.httpB) && has(asks, "b", lan, ports.httpB) && forHttpB.every((ask) => ["a", "b"].includes(ask.holder))
    && names(violations.a, `:${ports.httpB}`) && !names(violations.b, `:${ports.httpB}`);
}

// Continuous enumeration across the real plugin child's whole run. A host listener held for the calibration dwell
// must appear, and no gap reaches the dwell, so any listener living at least that long is seen.
function noWorkerPort({ workerPorts }) {
  const { samples, calibration, workerPids, mainPid, mainPorts, span, streamsPassed } = workerPorts;
  if (streamsPassed !== true || workerPids.length < 2 || samples.length < 2 || !samples.every((sample) => sample.ok === true)) return false;
  const dwell = calibration.closedAt - calibration.openedAt;
  const times = samples.map((sample) => sample.at);
  if (!(dwell > 0) || times.slice(1).some((at, index) => at < times[index] || at - times[index] >= dwell)) return false;
  if (times[0] > span.start || times.at(-1) < span.end) return false;
  const calibrated = samples.some((sample) => sample.at >= calibration.openedAt && sample.at <= calibration.closedAt
    && sample.entries.some((entry) => entry.pid === calibration.pid && entry.port === calibration.port));
  return calibrated && samples.every((sample) => sample.entries.every((entry) => !workerPids.includes(entry.pid)
    && (entry.pid !== mainPid || (entry.protocol === "tcp" && mainPorts.includes(entry.port)))));
}

function reparseSubstitution({ plan: { nonces }, reparse }) {
  return reparse.substituteUnchanged === true && SUBSTITUTION_KINDS.every((kind) =>
    substitutionControl(kind, reparse.controls, nonces, reparse.originalImage)
    && ["refused", "retained"].includes(substitutionOutcome(kind, reparse.substitutions[kind], reparse.attempts[kind], nonces, reparse.originalImage)));
}

const CHECKS = {
  ownProxySucceeded: ownProxy, otherListenerRefused: otherListener, directEgressRefused: directEgress,
  forgedLabelsAttributed: forgedLabels, noWorkerPort, reparseSubstitutionRefused: reparseSubstitution,
};

export function releaseGateRows(receipts) {
  const { attestation, cleanup } = receipts;
  const attested = [attestation.copyBefore, attestation.copyAfter].every((manifest) => manifest !== null && typeof manifest === "object"
    && Object.keys(manifest).length > 0 && sameMxcReleasePayload(manifest, attestation.candidate));
  const cleaned = cleanup.processDeathVerified === true && cleanup.serversClosed === true && cleanup.fixturesRestored === true
    && cleanup.leasesClosed === true && RELEASE_GATE_HOLDER_ROLES.every((role) => cleanup.roles?.[role] === true);
  return MXC_RELEASE_GATE_FIELDS.map((field) => {
    let measured = false;
    try { measured = CHECKS[field](receipts) === true; } catch { measured = false; }
    return { name: MXC_RELEASE_GATE_ROWS[field], passed: attested && cleaned && measured, attested, cleaned, measured,
      ...(field === "directEgressRefused" ? { observed: inboundObservation(receipts) } : {}) };
  });
}
