import path from "node:path";
import { setTimeout as pause } from "node:timers/promises";

// Attach before releasing the workload. Keep listening past EOF through close,
// which can still deliver a stream error.
export function observeRunStreams(streams, onError = () => {}) {
  let disposing = false;
  const entries = Object.entries(streams).filter(([, stream]) => stream != null).map(([source, stream]) => {
    const reading = source !== "stdin";
    let eof = reading ? stream.readableEnded === true : stream.writableFinished === true;
    let error, closedDuringDisposal;
    stream.once(reading ? "end" : "finish", () => { eof = true; });
    stream.on("error", (failure) => { error ??= failure; onError(source, failure); });
    const closed = new Promise((resolve) => {
      const terminal = () => { closedDuringDisposal = disposing; resolve(); };
      if (stream.closed) terminal();
      else stream.once("close", terminal);
    });
    return { source, closed, outcome() {
      if (error) return { state: "error", error: error.message };
      if (eof) return { state: reading ? "eof" : "finished" };
      if (closedDuringDisposal) return { state: "disposed" };
      if (!reading) return { state: "closed" };
      return { state: "premature-close", error: "closed before EOF" };
    } };
  });
  return {
    startDisposal() { disposing = true; },
    drain() { return Promise.all(entries.map(({ closed }) => closed)); },
    snapshot() { return Object.fromEntries(entries.map(({ source, outcome }) => [source, outcome()])); },
  };
}

// Direct children have an OS-owned process object in the spawning runtime.
// Its exit notification supplies death evidence, and close supplies the pipe barrier.
export function observeDirectChild(child, { onExit, onClose, onError } = {}) {
  const transport = observeRunStreams({ stdin: child.stdin, stdout: child.stdout, stderr: child.stderr }, onError);
  let exit, error;
  child.on("error", (failure) => { error ??= failure; onError?.("child", failure); });
  child.once("exit", (code, signal) => { exit = { code, signal }; onExit?.(exit); });
  const terminal = new Promise((resolve) => {
    child.once("close", (code, signal) => {
      onClose?.();
      const processDeathVerified = exit !== undefined && exit.code === code && exit.signal === signal;
      resolve({ code, signal, processDeathVerified, error: error?.message });
    });
  });
  return { terminal, transport };
}

export class DiagnosticCompletionTimeoutError extends Error {}

// Every receipt crosses the same final barrier. Mode-specific status and
// refusal predicates run on this completed evidence in the caller.
export async function completeRun({ terminal, transport, timeoutMs, onTimeout, verifyDeath }) {
  let timer, exit;
  try {
    [exit] = await Promise.race([Promise.all([terminal, transport.drain()]), new Promise((_, reject) => {
      timer = setTimeout(() => {
        try { onTimeout?.(); } catch (error) { reject(error); return; }
        reject(new DiagnosticCompletionTimeoutError("Diagnostic completion deadline exceeded"));
      }, timeoutMs);
    })]);
  } finally { clearTimeout(timer); }
  const death = verifyDeath ? await verifyDeath() : { processDeathVerified: exit.processDeathVerified === true };
  // Snapshot after death accounting so errors during that wait stay visible.
  const streams = transport.snapshot();
  const failed = Object.entries(streams).find(([, state]) => state.error);
  const transportError = failed ? failed[0] + ": " + failed[1].error : undefined;
  return { exit, streams, transportClean: transportError === undefined, transportError, ...death };
}

// The packaged supervisor owns the inner native pipes and reports their outcome.
// The outer packaged controller independently accounts for the process objects.
export function observeManagedProcess(owned) {
  const transport = observeRunStreams({ stdin: owned.stdin, stdout: owned.stdout, stderr: owned.stderr });
  const terminal = owned.completion.then((value) => ({ value }), (error) => ({ error }));
  return async (timeoutMs, allowFailure = () => false) => {
    owned.stdout.resume(); owned.stderr.resume();
    const final = await completeRun({ terminal, transport, timeoutMs });
    if (final.transportError) throw new Error(final.transportError);
    if (final.exit.value?.timedOut) throw new Error("Managed process deadline exceeded");
    if (final.exit.error && !allowFailure(final.exit.error)) throw final.exit.error;
    return final.exit.value;
  };
}

export async function finishProcess(record, timeoutMs, { dispose = false, verifyDeath } = {}) {
  if (dispose) {
    record.transport.startDisposal();
    record.processHandle.dispose();
    record.disposed = true;
  } else record.stdin.end();
  const final = await completeRun({ terminal: record.completion, transport: record.transport, timeoutMs, verifyDeath });
  const result = final.exit;
  if (!dispose) {
    record.closed = !result.error;
    record.processHandle.dispose();
    record.disposed = true;
  }
  if (final.transportError) throw new Error(final.transportError);
  if (result.value?.timedOut) throw new Error("SDK process deadline exceeded");
  if (dispose) {
    if (result.error !== "sandbox process was disposed before completion") throw new Error("SDK wait did not confirm intentional disposal");
    return { ...final, waitAfterDispose: result };
  }
  if (result.error) throw new Error(result.error);
  return { ...result.value, stdout: record.stdout, stderr: record.stderr };
}

export async function observeProcessDeath(native, records, unverifiedProcesses, pollMs, timeoutMs) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until && records.some(({ handle }) => native.wait(handle, 0) === 258)) await pause(pollMs);
  const processObservations = records.map(({ handle, ...record }) => ({ ...record, signaled: native.wait(handle, 0) === 0 }));
  const survivorsBeforeCleanup = processObservations.filter(({ signaled }) => !signaled);
  return { processObservations, survivorsBeforeCleanup, unverifiedProcesses,
    processDeathVerified: records.length > 0 && survivorsBeforeCleanup.length === 0 && unverifiedProcesses.length === 0 };
}

export class ProcessIdentityError extends Error {
  constructor(message) { super(message); this.name = "ProcessIdentityError"; }
}

function imageKey(image) {
  return path.win32.normalize(image.replace(/^\\\\\?\\/, "")).toLowerCase();
}

/** The retained record a fixture's creation time is bounded below by: a holder's container by that holder's own
 * supervisor, its grandchild by its own container. Never another holder's, which may start later. */
export function fixtureAnchor(records, kind, suffix = "") {
  return records.find((record) => record.role === (kind === "grandchild" ? "container" : "supervisor") + suffix);
}

export function holderProcessRole(kind, holder) {
  return holder === undefined || holder === "a" ? kind : `${kind}-${holder}`;
}

const CERTIFIED_REFUSAL = "MxcLaunchRejectedError";

/** Match the lifecycle of each holder to its own process objects. A certified refusal can account for an
 * attempted container only when the same holder reported no created process. */
export function unaccountedHolderRoles(frames, records, unverified) {
  const missing = [];
  const requirePin = (kind, holder, pid) => {
    const role = holderProcessRole(kind, holder);
    const matches = (entry) => entry.role === role && (pid === undefined || entry.pid === pid);
    if (records.some(matches) || unverified.some(matches) || missing.some(matches)) return;
    const reason = kind === "supervisor" ? "Supervisor process object was not independently duplicated"
      : "Native creation reached without a pinned container identity";
    missing.push({ role, ...(pid !== undefined && { pid }), reason });
  };
  const related = (holder, test) => frames.some((frame) => holderProcessRole("container", frame.holder) === holderProcessRole("container", holder) && test(frame));
  for (const frame of frames) {
    const { holder } = frame;
    if (frame.event === "supervisor-pinned" || (frame.event === "lifecycle" && frame.type === "supervisor-started")) {
      requirePin("supervisor", holder, frame.pid);
    }
    if (frame.event === "container-pinned" || (frame.event === "lifecycle" && frame.type === "native-created")) {
      requirePin("container", holder, frame.pid ?? frame.id);
    }
    if (frame.event === "lifecycle" && (frame.type === "creating" || frame.type === "spawning")) {
      const hasTerminalEvidence = related(holder, (entry) => entry.event === "container-pinned"
        || (entry.event === "lifecycle" && entry.type === "native-created")
        || (entry.event === "creation-refused" && entry.errorName === CERTIFIED_REFUSAL && typeof entry.launch?.nativeCode === "string"));
      if (!hasTerminalEvidence) requirePin("container", holder);
    }
    if (frame.event === "overlap-result" && frame.created === true) {
      requirePin("supervisor", "overlap");
      requirePin("container", "overlap", frame.pid);
    }
  }
  return missing;
}

// A failed candidate is closed without becoming eligible for termination.
// The caller supplies a deadline-bound challenge to the toolkit-owned fixture, not untrusted extension code.
export async function pinRuntimeProcesses(native, pids, launchedAfter, runtimePath, confirmLiveness) {
  const candidates = [];
  let lowerBound = launchedAfter;
  try {
    for (const pid of pids) {
      if (!Number.isInteger(pid) || pid <= 0) throw new Error("Invalid process PID");
      // SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_TERMINATE.
      const handle = native.open(0x00101001, false, pid);
      if (!handle) throw new Error("Cannot open fixture process");
      candidates.push(handle);
      const identity = native.identity(handle);
      if (typeof identity.createdAt !== "bigint" || identity.createdAt < lowerBound
        || imageKey(identity.imagePath) !== imageKey(runtimePath) || native.wait(handle, 0) !== 258) {
        throw new Error("Fixture process identity mismatch");
      }
      lowerBound = identity.createdAt;
    }
    // A fresh challenge over the owned child/grandchild pipes also excludes a reused
    // PID belonging to another instance of the same runtime created after launch.
    await confirmLiveness();
    if (candidates.some((handle) => native.wait(handle, 0) !== 258)) throw new Error("Fixture exited before identity confirmation");
    return candidates;
  } catch (error) {
    for (const handle of candidates) native.close(handle);
    throw new ProcessIdentityError(error.message);
  }
}

// The first verified handle owns the role. A later independent sighting must agree,
// even when it arrived through a different channel.
export function retainProcessIdentity(native, records, candidate) {
  const existing = records.find(({ role }) => role === candidate.role);
  if (!existing) {
    records.push(candidate);
    return candidate;
  }
  if (existing.pid !== candidate.pid || existing.createdAt !== candidate.createdAt) {
    throw new ProcessIdentityError(`Conflicting process identity for ${candidate.role}`);
  }
  if (existing.handle !== candidate.handle && native.close(candidate.handle) === false) {
    throw new ProcessIdentityError(`Cannot close duplicate process pin for ${candidate.role}`);
  }
  return existing;
}

export function pinnedRolesLive(native, records, roles) {
  const peers = records.filter(({ role }) => roles.includes(role));
  return peers.length === roles.length && peers.every(({ handle }) => native.wait(handle, 0) === 258);
}
