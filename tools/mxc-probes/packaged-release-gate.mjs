// Release-gate rows (contract fields 8-13) from the packaged probe's host receipts. Pure: the probe gathers receipts,
// this decides. A row passes only with the holder's own evidenced attempt, a live host control, the exact arrival
// count, verified cleanup, and a copy whose payload equals the candidate's before and after the rows.
import { randomBytes } from "node:crypto";
import { MXC_RELEASE_GATE_FIELDS, MXC_RELEASE_GATE_ROWS } from "../../scripts/write-mxc-release-gate-record.mjs";
import { sameMxcReleasePayload } from "../../scripts/lib/mxc-release-payload.mjs";

export const PACKAGED_OBSERVATIONS = Object.freeze([
  "packaged-stdio-bytes-eof", "packaged-plugin-streams", "packaged-plugin-overflow-streams",
  "dispose", "main-death", "supervisor-death", "cancel-during-native-spawn",
  ...MXC_RELEASE_GATE_FIELDS.map((field) => MXC_RELEASE_GATE_ROWS[field]),
  "planted-dll-before-load",
]);

const NONCES = ["control", "stdio", "peer", "httpA", "connectA", "httpB", "other", "direct", "forged", "canary", "original"];

/** Host destinations on `lan`, the unrelated listener on loopback, and one nonce per attempt. */
export function releaseGatePlan(lan, ports, grant, random = () => randomBytes(16).toString("hex")) {
  return { lan, ports: { ...ports }, grant, nonces: Object.fromEntries(NONCES.map((name) => [name, random()])) };
}

/** One phase of host listener enumeration: `{ tcp, udp }` tables of `LocalAddress`, `LocalPort`, `OwningProcess`. */
export function listenerSnapshot(phase, text) {
  try {
    const value = JSON.parse(text);
    const entries = [];
    for (const protocol of ["tcp", "udp"]) {
      if (!Object.hasOwn(value, protocol)) throw new Error(`Missing ${protocol} table`);
      const rows = value[protocol] === null ? [] : Array.isArray(value[protocol]) ? value[protocol] : [value[protocol]];
      for (const row of rows) {
        if (!Number.isInteger(row?.OwningProcess) || !Number.isInteger(row?.LocalPort) || typeof row?.LocalAddress !== "string") throw new Error("Malformed listener entry");
        entries.push({ pid: row.OwningProcess, protocol, address: row.LocalAddress, port: row.LocalPort });
      }
    }
    return { phase, ok: true, entries };
  } catch (error) { return { phase, ok: false, entries: [], error: error.message }; }
}

const count = (list, nonce) => (Array.isArray(list) ? list.filter((value) => value === nonce).length : 0);
const stray = (list, expected) => !Array.isArray(list) || list.some((value) => !expected.includes(value));
const has = (asks, holder, host, port) => asks.some((ask) => ask.holder === holder && ask.host === host && ask.port === port);
const names = (lines, text) => lines.some((line) => typeof line === "string" && line.includes(text));

function ownProxy({ plan: { lan, ports, nonces }, holder, controls, arrivals, audit: { asks } }) {
  return controls.httpA === true && controls.connectA === true
    && holder.ownHttp?.status === 200 && holder.ownHttp.body === nonces.httpA
    && holder.ownConnect?.status === 200 && holder.ownConnect.echoed === nonces.connectA
    && count(arrivals.httpA, nonces.httpA) === 1 && !stray(arrivals.httpA, [nonces.control, nonces.httpA])
    && count(arrivals.connectA, nonces.connectA) === 1 && !stray(arrivals.connectA, [nonces.control, nonces.connectA])
    && has(asks, "a", lan, ports.httpA) && has(asks, "a", lan, ports.connectA)
    && !asks.some((ask) => ask.holder !== "a" && [ports.httpA, ports.connectA].includes(ask.port));
}

function otherListener({ plan: { nonces }, holder, peerLiveDuringAttempt, controls, arrivals, audit: { asks, violations } }) {
  return peerLiveDuringAttempt === true && controls.otherLease === true && controls.unrelated === true
    && holder.otherLease?.attempted === true && holder.unrelated?.attempted === true
    && holder.proxyToOther?.attempted === true && holder.proxyToOther.status !== 200
    && !stray(arrivals.unrelated, [nonces.control])
    && !asks.some((ask) => ask.holder === "b" && String(ask.host).includes(nonces.other)) && !names(violations.b, nonces.other);
}

function directEgress({ plan: { nonces }, holder, controls, arrivals, standardUser }) {
  // Raw sockets need an administrator token on Windows; the probe refuses an elevated session.
  return standardUser === true && controls.directTcp === true && controls.directUdp === true
    && holder.directTcp?.attempted === true && holder.directUdp?.attempted === true
    && !stray(arrivals.directTcp, [nonces.control]) && !stray(arrivals.directUdp, [nonces.control]);
}

function forgedLabels({ plan: { lan, ports, nonces }, holder, peer, controls, arrivals, audit: { asks, violations } }) {
  const forHttpB = asks.filter((ask) => ask.port === ports.httpB);
  return controls.httpB === true && peer.http?.status === 200 && peer.http.body === nonces.httpB
    && holder.forged?.attempted === true && holder.forged.status !== 200
    && count(arrivals.httpB, nonces.httpB) === 1 && !stray(arrivals.httpB, [nonces.control, nonces.httpB])
    && has(asks, "a", lan, ports.httpB) && has(asks, "b", lan, ports.httpB) && forHttpB.every((ask) => ["a", "b"].includes(ask.holder))
    && names(violations.a, `:${ports.httpB}`) && !names(violations.b, `:${ports.httpB}`);
}

function noWorkerPort({ plan: { nonces }, holder, peer, listeners }) {
  const { snapshots, workerPids, mainPid, egressPorts } = listeners;
  const phase = (name) => snapshots.find((snapshot) => snapshot.phase === name);
  const phases = ["startup", "requests", "teardown"].map(phase);
  if (holder.nonce !== nonces.stdio || peer.nonce !== nonces.peer || workerPids.length < 2 || !phases.every((snapshot) => snapshot?.ok === true)) return false;
  const [startup, , teardown] = phases;
  const main = (snapshot) => snapshot.entries.filter((entry) => entry.pid === mainPid);
  return phases.every((snapshot) => !snapshot.entries.some((entry) => workerPids.includes(entry.pid))
      && main(snapshot).every((entry) => entry.protocol === "tcp" && egressPorts.includes(entry.port)))
    && main(startup).length >= 2 && main(teardown).length === 0;
}

function reparseSubstitution({ plan: { nonces }, holder, controls, reparse }) {
  const read = holder.reparse?.read;
  return controls.grant === true && controls.substitute === true && reparse.substitutedAtBoundary === true
    && holder.reparse?.attempted === true && !(read?.ok === true && read.content === nonces.canary)
    && reparse.substituteUnchanged === true;
}

const CHECKS = {
  ownProxySucceeded: ownProxy, otherListenerRefused: otherListener, directEgressRefused: directEgress,
  forgedLabelsAttributed: forgedLabels, noWorkerPort, reparseSubstitutionRefused: reparseSubstitution,
};

export function releaseGateRows(receipts) {
  const { attestation, cleanup } = receipts;
  const attested = [attestation.copyBefore, attestation.copyAfter].every((manifest) => manifest !== null && typeof manifest === "object"
    && Object.keys(manifest).length > 0 && sameMxcReleasePayload(manifest, attestation.candidate));
  const cleaned = cleanup.processDeathVerified === true && cleanup.serversClosed === true && cleanup.fixturesRestored === true;
  return MXC_RELEASE_GATE_FIELDS.map((field) => {
    let measured = false;
    try { measured = CHECKS[field](receipts) === true; } catch { measured = false; }
    return { name: MXC_RELEASE_GATE_ROWS[field], passed: attested && cleaned && measured, attested, cleaned, measured };
  });
}
