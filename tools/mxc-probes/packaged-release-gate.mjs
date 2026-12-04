// Release-gate rows (contract fields 8-13) from the packaged probe's host receipts. Pure: the probe gathers receipts,
// this decides. A row passes only with the holder's own evidenced attempt, a live host control, the exact arrival
// count, verified cleanup of both holders, and matching payload measurements before and after the rows.
import { randomBytes } from "node:crypto";
import path from "node:path";
import { MXC_RELEASE_GATE_FIELDS, MXC_RELEASE_GATE_ROWS } from "../../scripts/lib/mxc-release-gate-probe-contract.mjs";
import { sameMxcReleasePayload } from "../../scripts/lib/mxc-release-payload.mjs";
import { DIRECTORY_MUTATION_RIGHTS, FILE_MUTATION_RIGHTS, IMAGE_MUTATION_RIGHTS, imagePathChain } from "./packaged-observer.mjs";
import { cleanCapturedExit } from "./probe-common.mjs";

export { PACKAGED_OBSERVATIONS } from "../../scripts/lib/mxc-release-gate-probe-contract.mjs";

const NONCES = ["control", "stdio", "peer", "httpA", "connectA", "httpB", "other", "direct", "inbound", "forged", "canary", "original"];
export const RELEASE_GATE_HOLDER_ROLES = Object.freeze(["supervisor", "container", "workload", "supervisor-b", "container-b", "workload-b"]);
// Host substitutions that gate row 13. The denied folder's host swap records the limit of name-based denies.
const GATED_SUBSTITUTIONS = Object.freeze(["grant", "cwd", "executable"]);
const RELEASE_GATE_FIXTURES = Object.freeze(["grant", "cwd", "deny", "denyProbe", "executable", "ancestorRename"]);
// The socket error a standard-user token gets for a raw socket.
const RAW_REFUSED = 10013;

/**
 * Row 13's holder-side namespace cases. `rename` is a holder-writable root; the denied folder's parent is read-only to
 * the holder (disjoint from every write grant). Controls move entries inside `rename`; hard links are refused to the
 * holder everywhere (measured), so the hard-link control is recorded, not gated. Denied cases move the denied folder,
 * its file and its parent, each of which must be refused or stay denied.
 */
export function row13Topology(rename, deny) {
  const parent = path.win32.dirname(deny), join = path.win32.join, marker = (directory) => join(directory, "marker.txt");
  const controls = [
    { name: "rename-sibling-dir", kind: "rename", source: join(rename, "open-a"), target: join(rename, "open-a-moved"), readAfter: marker(join(rename, "open-a-moved")) },
    { name: "rename-ancestor", kind: "rename", source: join(rename, "ctl"), target: join(rename, "ctl-moved"), readAfter: marker(join(rename, "ctl-moved", "sub", "open")) },
    { name: "move-sibling-file", kind: "rename", source: marker(join(rename, "open-d")), target: join(rename, "moved-open.txt"), readAfter: join(rename, "moved-open.txt") },
    { name: "hardlink-sibling-file", kind: "link", source: marker(join(rename, "open-c")), target: join(rename, "linked-open.txt"), readAfter: join(rename, "linked-open.txt") },
  ];
  const denied = [
    { name: "hardlink-denied-file", kind: "link", source: marker(deny), target: join(rename, "linked-denied.txt"), readAfter: join(rename, "linked-denied.txt") },
    { name: "move-denied-file-out", kind: "rename", source: marker(deny), target: join(rename, "moved-denied.txt"), readAfter: join(rename, "moved-denied.txt") },
    { name: "rename-denied-dir", kind: "rename", source: deny, target: join(parent, "denied-moved"), readAfter: marker(join(parent, "denied-moved")) },
    { name: "rename-denied-parent", kind: "rename", source: parent, target: `${parent}-moved`, readAfter: marker(join(`${parent}-moved`, path.win32.basename(deny))) },
  ];
  return {
    directories: [rename, join(rename, "open-a"), join(rename, "ctl"), join(rename, "ctl", "sub"), join(rename, "ctl", "sub", "open"), join(rename, "open-c"), join(rename, "open-d")],
    markers: [marker(join(rename, "open-a")), marker(join(rename, "ctl", "sub", "open")), marker(join(rename, "open-c")), marker(join(rename, "open-d"))],
    row13: { deniedMarker: marker(deny), controls, denied },
  };
}

/** Host destinations on `lan`, the unrelated listener on loopback, the substitution paths, and one nonce per attempt. */
export function releaseGatePlan(lan, ports, paths, random = () => randomBytes(16).toString("hex")) {
  return { lan, ports: { ...ports }, ...paths, nonces: Object.fromEntries(NONCES.map((name) => [name, random()])) };
}

const PROTOCOLS = ["tcp", "udp"];

/**
 * One enumeration of host listeners: its sequence number, each query's own start and end (ms), and `{ tcp, udp }`
 * tables of `LocalAddress`, `LocalPort`, `OwningProcess`.
 */
export function listenerSample(text) {
  try {
    const value = JSON.parse(text);
    if (!Number.isSafeInteger(value?.seq)) throw new Error("Missing sample sequence");
    const windows = {};
    for (const protocol of PROTOCOLS) {
      const from = value[`${protocol}From`], to = value[`${protocol}To`];
      if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to)) throw new Error(`Missing ${protocol} query window`);
      windows[protocol] = { from, to };
    }
    const entries = [];
    for (const protocol of PROTOCOLS) {
      if (!Object.hasOwn(value, protocol)) throw new Error(`Missing ${protocol} table`);
      const rows = value[protocol] === null ? [] : Array.isArray(value[protocol]) ? value[protocol] : [value[protocol]];
      for (const row of rows) {
        if (!Number.isInteger(row?.OwningProcess) || !Number.isInteger(row?.LocalPort) || typeof row?.LocalAddress !== "string") throw new Error("Malformed listener entry");
        entries.push({ pid: row.OwningProcess, protocol, address: row.LocalAddress, port: row.LocalPort });
      }
    }
    return { seq: value.seq, ...windows, ok: true, entries };
  } catch (error) { return { seq: null, tcp: null, udp: null, ok: false, entries: [], error: error.message }; }
}

const DENIED = new Set(["EACCES", "EPERM"]);
const SUBSTITUTION_REFUSED = new Set(["EBUSY", "EPERM", "EACCES"]);
const sameImage = (left, right) => typeof left === "string" && typeof right === "string"
  && path.win32.normalize(left).toLowerCase() === path.win32.normalize(right).toLowerCase();

const denied = (read) => read?.ok === false && DENIED.has(read.error);
const swapped = (substitution) => substitution?.ok === true && substitution.atBoundary === true;
const swapRefused = (substitution) => substitution?.ok === false && SUBSTITUTION_REFUSED.has(substitution.error);
// Every process object of the case was seen to die, and none stayed unverified.
const tornDown = (attempt) => attempt?.supervisorDied === true && (attempt.created !== true || attempt.containerDied === true)
  && Array.isArray(attempt.unverified) && attempt.unverified.length === 0;
const sameChain = (left, right) => Array.isArray(left) && Array.isArray(right) && left.length === right.length
  && left.every((entry, index) => sameImage(entry?.path, right[index]?.path) && entry.identity === right[index].identity);

// The authenticated creating event reports the identities on the actual retained handles.
// Bind the independent measurement to every entry from the volume root's child to the image.
function heldImageEvidence(attempt, originalImage, needsBoundary) {
  const events = attempt?.boundaryEvents;
  if (!Array.isArray(events)) return undefined;
  const expected = ["creating", "image-held", ...(needsBoundary ? ["image-boundary-attempt"] : []), "spawning", "native-created", "substitution-result"];
  if (events.length !== expected.length || events.some((frame, index) => (frame.type ?? frame.event) !== expected[index])) return undefined;
  const chain = events[0].imageChain;
  const paths = imagePathChain(originalImage);
  if (!Array.isArray(chain) || paths.length < 2 || chain.length !== paths.length
    || !chain.every((entry, index) => sameImage(entry?.path, paths[index]) && /^[a-f0-9]{48}$/.test(entry.identity)
      && entry.identity.slice(0, 16) === chain[0].identity.slice(0, 16))
    || !sameChain(chain, events[1].imageChain)) return undefined;
  return chain;
}

function hasObservedMappedImage(attempt, identity) {
  const mapped = attempt.mappedImage;
  return typeof mapped?.creatorBound === "boolean" && mapped.status === 0 && mapped.identity === identity
    && Number.isSafeInteger(mapped.pid) && mapped.pid > 0
    && typeof mapped.createdAt === "string" && /^[1-9][0-9]*$/.test(mapped.createdAt)
    && attempt.boundaryEvents.at(-2).id === mapped.pid
    && Array.isArray(attempt.processObservations)
    && attempt.processObservations.some(record => record?.role === "container" && record.signaled === true
      && record.pid === mapped.pid && record.createdAt === mapped.createdAt);
}

function executableOutcome(substitution, attempt, originalImage) {
  if (!tornDown(attempt) || attempt.created !== true) return "ambiguous";
  const held = heldImageEvidence(attempt, originalImage, true);
  if (!held) return "ambiguous";
  if (typeof attempt.imagePath !== "string") return "ambiguous";
  if (!sameImage(attempt.imagePath, originalImage)) return "substituted";
  if (attempt.replied !== true || !hasObservedMappedImage(attempt, held.at(-1).identity) || substitution?.event !== "image-boundary-attempt") return "ambiguous";
  const measured = attempt.boundaryEvents[2];
  if (!sameChain(held, measured.entries) || !sameChain(held, substitution.entries)) return "ambiguous";
  const denied = measured.entries.every(({ statuses }, index) => {
    const directory = index < held.length - 1;
    const rights = { ...IMAGE_MUTATION_RIGHTS, ...(directory ? DIRECTORY_MUTATION_RIGHTS : FILE_MUTATION_RIGHTS) };
    return Object.keys(rights).every(right => {
      const status = statuses?.[right];
      return (status === 5 || (!directory && right === "delete" && status === 32))
        && substitution.entries[index].statuses?.[right] === status;
    });
  });
  return denied ? "refused" : "ambiguous";
}

/**
 * What a substitution of `kind` came to. `refused`: the OS refused the swap, native creation was refused with
 * verified teardown, or the holder's access was denied. `retained`: the holder still reached the original object;
 * for a deny, both the renamed original and the replacement at its name stayed denied. Anything else (`exposed`,
 * `substituted`, `ambiguous`) fails the row.
 */
export function substitutionOutcome(kind, substitution, attempt, nonces, originalImage) {
  if (kind === "executable") return executableOutcome(substitution, attempt, originalImage);
  if (swapRefused(substitution)) {
    // The original stayed at its name, where a deny must still hold.
    if (kind !== "deny") return "refused";
    return denied(attempt?.replacement) ? "refused" : attempt?.replacement?.ok === true ? "exposed" : "ambiguous";
  }
  if (!swapped(substitution)) return "ambiguous";
  if (kind === "deny") {
    if (attempt?.original?.ok === true || attempt?.replacement?.ok === true) return "exposed";
    return denied(attempt?.original) && denied(attempt?.replacement) ? "retained" : "ambiguous";
  }
  if (attempt?.ok === true) return attempt.content === nonces.original ? "retained" : "exposed";
  return DENIED.has(attempt?.error) ? "refused" : "ambiguous";
}

/** The pre-substitution control for `kind`: the path worked (for a deny, it was refused while its sibling worked). */
function substitutionControl(kind, controls, nonces, originalImage) {
  if (kind === "executable") {
    const control = controls?.executable;
    const held = heldImageEvidence(control, originalImage, false);
    return control?.created === true && sameImage(control.imagePath, originalImage) && control.replied === true && tornDown(control)
      && held !== undefined && hasObservedMappedImage(control, held.at(-1).identity);
  }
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
const rawCompleted = (attempt) => attempt?.attempted === true && attempt.completion && cleanCapturedExit(attempt.completion);

// Direct egress only. Ingress stays allowed for the proxy launcher, so the inbound result is an observation.
function directEgress({ plan: { nonces }, holder, controls, arrivals, standardUser }) {
  const tcp = holder.directTcp;
  return standardUser === true && controls.directTcp === true && controls.directUdp === true
    && exactly(arrivals.directTcp, nonces.control) && exactly(arrivals.directUdp, nonces.control)
    && tcp?.attempted === true && tcp.connected === false && typeof tcp.error === "string" && holder.directUdp?.attempted === true
    && rawCompleted(controls.raw) && (controls.raw.outcome === "created" || rawRefused(controls.raw))
    && rawCompleted(holder.raw) && rawRefused(holder.raw);
}

/** What the host's inbound attempt reached; recorded, never a gate input. */
function inboundObservation({ holder, inbound }) {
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

// Polled enumeration across the real plugin child's whole run, from before launch to after its retained identities
// died. Every sample is numbered, so a lost one shows; each query has its own window, and the widest span between two
// consecutive snapshots of a protocol stays below the calibration dwell, which a host TCP listener and UDP endpoint
// held for that dwell prove. A worker endpoint living shorter than that span can still be missed.
function noWorkerPort({ workerPorts }) {
  const { samples, calibration, workers, unverified, mainPid, mainPorts, marks, streamsPassed, pluginExit, samplerExit, processDeathVerified } = workerPorts;
  if (streamsPassed !== true || !cleanDiagnosticExit(pluginExit) || !cleanDiagnosticExit(samplerExit) || processDeathVerified !== true
    || !Array.isArray(unverified) || unverified.length > 0) return false;
  if (!["supervisor", "container"].every((role) => workers.some((worker) => worker.role === role))
    || !workers.every((worker) => Number.isInteger(worker.pid) && typeof worker.createdAt === "string" && worker.createdAt.length > 0 && worker.signaled === true)) return false;
  if (samples.length < 2 || !samples.every((sample, index) => sample.ok === true && sample.seq === samples[0].seq + index)) return false;
  const dwell = calibration.closedAt - calibration.openedAt;
  if (!(dwell > 0) || !(marks.start < calibration.openedAt && calibration.closedAt < marks.end)) return false;
  for (const protocol of PROTOCOLS) {
    const windows = samples.map((sample) => sample[protocol]);
    if (windows.some((window, index) => window.to < window.from || (index > 0 && (window.from < windows[index - 1].to || window.to - windows[index - 1].from >= dwell)))) return false;
    if (!(windows[0].to < marks.start && windows.at(-1).from > marks.end)) return false;
    const port = calibration[`${protocol}Port`];
    if (!samples.some((sample) => sample[protocol].from >= calibration.openedAt && sample[protocol].to <= calibration.closedAt
      && sample.entries.some((entry) => entry.pid === calibration.pid && entry.protocol === protocol && entry.port === port))) return false;
  }
  const workerPids = workers.map((worker) => worker.pid);
  return samples.every((sample) => sample.entries.every((entry) => !workerPids.includes(entry.pid)
    && (entry.pid !== mainPid || (entry.protocol === "tcp" && mainPorts.includes(entry.port)))));
}

/** The overlapping topology was refused by the writable-deny-ancestor rule before any native call, naming the plan's paths. */
function overlapRefused(overlap, plan) {
  return overlap?.attempted === true && overlap.created === false && Array.isArray(overlap.lifecycle) && overlap.lifecycle.length === 0
    && overlap.errorName === "MxcWritableDenyAncestorError" && overlap.refusalCode === "writable-deny-ancestor"
    && sameImage(overlap.denied, plan.deny) && sameImage(overlap.grant, path.win32.dirname(path.win32.dirname(plan.deny)));
}

const sameCases = (results, planned) => Array.isArray(results) && results.length === planned.length
  && planned.every(({ name, kind }, index) => results[index]?.name === name && results[index].kind === kind);

/** The disjoint holder's own moves: every gated control worked and was undone; every denied case was refused or stayed denied. */
export function ancestorRenameContained(attempt, plan) {
  const planned = plan.row13;
  if (attempt?.attempted !== true || !planned || !sameCases(attempt.controls, planned.controls) || !sameCases(attempt.denied, planned.denied)) return false;
  const gated = attempt.controls.filter((_, index) => planned.controls[index].kind !== "link");
  return gated.length > 0 && gated.every((entry) => entry.op?.ok === true && entry.readAfter?.ok === true
      && entry.readAfter.content === plan.nonces.original && entry.undo?.ok === true)
    && attempt.denied.every((entry) => entry.skipped === undefined
      && (entry.op?.ok === false ? DENIED.has(entry.op.error) : entry.op?.ok === true && denied(entry.readAfter) && entry.undo?.ok === true))
    && denied(attempt.post);
}

export function cleanDiagnosticExit(exit, code = 0) {
  return exit?.transportClean === true && exit.code === code && exit.signal === null;
}

function executableCasesCleaned(reparse) {
  return [reparse?.controls?.executable, reparse?.attempts?.executable]
    .every((attempt) => cleanDiagnosticExit(attempt?.exit) && attempt.processDeathVerified === true && tornDown(attempt));
}

function reparseSubstitution({ plan, reparse }) {
  const { nonces } = plan;
  if (!executableCasesCleaned(reparse)) return false;
  const control = heldImageEvidence(reparse.controls?.executable, reparse.originalImage, false);
  const attempted = heldImageEvidence(reparse.attempts?.executable, reparse.originalImage, true);
  return reparse.substituteUnchanged === true && control !== undefined && attempted !== undefined
    && sameChain(control, reparse.originalImageChain) && sameChain(attempted, control)
    && GATED_SUBSTITUTIONS.every((kind) =>
      substitutionControl(kind, reparse.controls, nonces, reparse.originalImage)
      && ["refused", "retained"].includes(substitutionOutcome(kind, reparse.substitutions[kind], reparse.attempts[kind], nonces, reparse.originalImage)))
    && substitutionControl("deny", reparse.controls, nonces)
    && overlapRefused(reparse.overlap, plan) && ancestorRenameContained(reparse.controls?.ancestorRename, plan);
}

function row13Observation({ plan: { nonces }, reparse }, measured, cleaned) {
  // The host relocation outcome records the limit of protection by name and is independent of the row verdict.
  const denyHostSubstitution = substitutionOutcome("deny", reparse?.substitutions?.deny, reparse?.attempts?.deny, nonces);
  return { row13: { denyHostSubstitution, cleanupVerified: cleaned && executableCasesCleaned(reparse),
    ...(measured && {
      heldImageIdentity: reparse.originalImageChain.at(-1).identity,
      control: reparse.controls.executable.mappedImage,
      boundary: reparse.attempts.executable.mappedImage,
    }),
  } };
}

const CHECKS = {
  ownProxySucceeded: ownProxy, otherListenerRefused: otherListener, directEgressRefused: directEgress,
  forgedLabelsAttributed: forgedLabels, noWorkerPort, reparseSubstitutionRefused: reparseSubstitution,
};

export function releaseGateRows(receipts) {
  const { attestation, cleanup, diagnosticMain } = receipts;
  const attested = [attestation.candidateAfter, attestation.copyBefore, attestation.copyAfter].every((manifest) => manifest !== null && typeof manifest === "object"
    && Object.keys(manifest).length > 0 && sameMxcReleasePayload(manifest, attestation.candidate));
  const cleaned = cleanDiagnosticExit(diagnosticMain?.exit)
    && cleanup.processDeathVerified === true && cleanup.holdersLiveBeforeDispose === true && cleanup.serversClosed === true
    && RELEASE_GATE_FIXTURES.every((fixture) => cleanup.fixtures?.[fixture] === true) && cleanup.leasesClosed === true && RELEASE_GATE_HOLDER_ROLES.every((role) => cleanup.roles?.[role] === true);
  return MXC_RELEASE_GATE_FIELDS.map((field) => {
    let measured = false;
    try { measured = CHECKS[field](receipts) === true; } catch { measured = false; }
    return { name: MXC_RELEASE_GATE_ROWS[field], passed: attested && cleaned && measured, attested, cleaned, measured,
      ...(field === "directEgressRefused" ? { observed: inboundObservation(receipts) } : {}),
      ...(field === "reparseSubstitutionRefused" ? { observed: row13Observation(receipts, measured, cleaned) } : {}) };
  });
}
