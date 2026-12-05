import path from "node:path";
import { setTimeout as pause } from "node:timers/promises";

// Attach before releasing the workload. Keep listening past EOF through close,
// which can still deliver a stream error.
export function observeRunStreams(streams, onError = () => {}) {
  const entries = Object.entries(streams).filter(([, stream]) => stream != null).map(([source, stream]) => {
    const reading = source !== "stdin";
    let eof = reading ? stream.readableEnded === true : stream.writableFinished === true;
    let errored = false, error, closeObserved = false, openAtDisposal;
    stream.once(reading ? "end" : "finish", () => { eof = true; });
    stream.on("error", (failure) => {
      if (!errored) error = failure?.message;
      errored = true;
      onError(source, failure);
    });
    const closed = new Promise((resolve) => {
      const terminal = () => { closeObserved = true; resolve(); };
      if (stream.closed) terminal();
      else stream.once("close", terminal);
    });
    return {
      source, closed,
      startDisposal() {
        // Destruction can precede delivery of the close event.
        openAtDisposal ??= !eof && !closeObserved && !stream.destroyed && !stream.closed;
      },
      outcome() {
        if (errored) return { state: "error", error: error || "stream error" };
        if (eof) return { state: reading ? "eof" : "finished" };
        if (openAtDisposal) return { state: "disposed" };
        if (!reading) return { state: "closed" };
        return { state: "premature-close", error: "closed before EOF" };
      },
    };
  });
  return {
    startDisposal() { for (const entry of entries) entry.startDisposal(); },
    drain() { return Promise.all(entries.map(({ closed }) => closed)); },
    snapshot() { return Object.fromEntries(entries.map(({ source, outcome }) => [source, outcome()])); },
  };
}

// Direct children have an OS-owned process object in the spawning runtime.
// Its exit notification supplies death evidence, and close supplies the pipe barrier.
export function observeDirectChild(child, { onExit, onClose, onError } = {}) {
  const transport = observeRunStreams({ stdin: child.stdin, stdout: child.stdout, stderr: child.stderr }, onError);
  let exit, childError;
  child.on("error", (failure) => { childError ??= failure?.message || "process error"; onError?.("child", failure); });
  child.once("exit", (code, signal) => { exit = { code, signal }; onExit?.(exit); });
  const terminal = new Promise((resolve) => {
    child.once("close", (code, signal) => {
      onClose?.();
      const processDeathVerified = exit !== undefined && exit.code === code && exit.signal === signal;
      resolve({ code, signal, processDeathVerified, childError });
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
  const death = verifyDeath ? await verifyDeath(exit) : { processDeathVerified: exit.processDeathVerified === true };
  // Snapshot after death accounting so errors during that wait stay visible.
  const streams = transport.snapshot();
  const failed = Object.entries(streams).find(([, { state }]) => state === "error" || state === "premature-close");
  const transportError = exit.childError !== undefined ? "child: " + exit.childError
    : failed ? failed[0] + ": " + failed[1].error : undefined;
  return { exit, streams, transportClean: transportError === undefined, transportError, ...death };
}

// These children are meant to outlive their fixture's control loop. If one
// stops first, report the failure only after completing its transport.
export function watchLifetimeChild(child, timeoutMs, reportFailure) {
  let stopped;
  const stopping = new Promise((resolve) => { stopped = resolve; });
  const completion = observeDirectChild(child, { onExit: stopped, onError: stopped });
  void stopping.then(() => completeRun({ ...completion, timeoutMs, onTimeout: () => child.kill() })).then(
    ({ exit, transportError }) => reportFailure(transportError ?? `Lifetime child exited unexpectedly (${exit.signal ?? exit.code})`),
    (error) => reportFailure(error.message),
  );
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

export function disposeSdkProcess(record) {
  if (record.disposed) return;
  record.transport.startDisposal();
  record.disposalRequested = true;
  record.processHandle.dispose();
  record.disposed = true;
}

export async function finishProcess(record, timeoutMs, { dispose = false, verifyDeath } = {}) {
  if (dispose) disposeSdkProcess(record);
  else record.stdin.end();
  const final = await completeRun({ terminal: record.completion, transport: record.transport, timeoutMs, verifyDeath });
  const { exit: result, ...evidence } = final;
  record.completionEvidence = { sdkWait: result.value ?? { error: result.error }, ...evidence };
  if (!record.disposed) {
    record.processHandle.dispose();
    record.disposed = true;
  }
  if (!final.processDeathVerified) throw new ProcessIdentityError("Independent process death could not be verified");
  if (final.transportError) throw new Error(final.transportError);
  if (result.value?.timedOut) throw new Error("SDK process deadline exceeded");
  if (dispose) {
    if (result.error !== "sandbox process was disposed before completion") throw new Error("SDK wait did not confirm intentional disposal");
  } else {
    if (result.error) throw new Error(result.error);
    if (record.disposalRequested) throw new Error("SDK process was disposed during normal completion");
    if (!Number.isInteger(result.value?.exitCode) || result.value.signal != null || result.value.timedOut !== false) {
      throw new Error("SDK wait returned no usable exit status");
    }
  }
  if (!dispose && final.kernelExitCode !== undefined && (result.value.exitCode >>> 0) !== final.kernelExitCode) {
    throw new ProcessIdentityError("SDK and independently observed process exit codes differ");
  }
  if (dispose) return { ...final, waitAfterDispose: result };
  return { ...result.value, stdout: record.stdout, stderr: record.stderr };
}

export async function observeProcessDeath(native, records, unverifiedProcesses, pollMs, timeoutMs) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until && records.some(({ handle }) => native.wait(handle, 0) === 258)) {
    await pause(Math.min(pollMs, until - Date.now()));
  }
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

// A launch pin is acquired synchronously from the returned PID, before wait()
// or any workload input. Fast exits with no retainable exact object are inconclusive.
export function pinSpawnedProcess(native, { role, pid, executable, launchedAfter, launchReturnedAt }) {
  let handle;
  try {
    if (!Number.isInteger(pid) || pid <= 0) throw new Error("Invalid SDK process PID");
    handle = native.open(0x00101001, false, pid);
    if (!handle || native.pid(handle) !== pid) throw new Error("Cannot independently open SDK process");
    const { createdAt, imagePath } = native.identity(handle);
    if (typeof createdAt !== "bigint" || createdAt < launchedAfter || createdAt > launchReturnedAt
      || imageKey(imagePath) !== imageKey(executable) || native.wait(handle, 0) !== 258) {
      throw new Error("SDK process is not a live match for the launch identity");
    }
    return { role, pid, createdAt: createdAt.toString(), imagePath, handle };
  } catch (error) {
    if (handle) native.close(handle);
    throw new ProcessIdentityError(error.message);
  }
}

// Bind a cooperative fixture's fresh challenge to the same process object
// pinned at launch, and retain any separately challenged grandchild.
export async function confirmRuntimePins(native, record, identities, confirm) {
  if (identities[0].pid !== record.processHandle.id || !record.records.some(({ role }) => role === "container")) {
    throw new ProcessIdentityError("Fixture PID does not match the independently pinned SDK launch");
  }
  const handles = await pinRuntimeProcesses(native, identities.map(({ pid }) => pid), record.launchedAfter, record.executable, confirm);
  for (let index = 0; index < handles.length; index++) {
    const handle = handles[index];
    try {
      const { createdAt, imagePath } = native.identity(handle);
      retainProcessIdentity(native, record.records, { ...identities[index], createdAt: createdAt.toString(), imagePath, handle });
    } catch (error) {
      for (const remaining of handles.slice(index)) native.close(remaining);
      const { role, pid } = identities[index];
      record.unverifiedProcesses.push({ role, pid, reason: error.message });
      throw error;
    }
  }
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
export async function pinRuntimeProcesses(native, pids, launchedAfter, runtimePath, confirmLiveness, openProcess = (...args) => native.open(...args)) {
  const candidates = [];
  let lowerBound = launchedAfter;
  try {
    for (const pid of pids) {
      if (!Number.isInteger(pid) || pid <= 0) throw new Error("Invalid process PID");
      // SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_TERMINATE.
      const handle = openProcess(0x00101001, false, pid);
      if (!handle) throw new Error("Cannot open fixture process");
      candidates.push(handle);
      const identity = native.identity(handle);
      if ((native.pid && native.pid(handle) !== pid) || typeof identity.createdAt !== "bigint" || identity.createdAt < lowerBound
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
    if (records.some(({ pid, createdAt }) => pid === candidate.pid && createdAt === candidate.createdAt)) {
      throw new ProcessIdentityError("Process identity already belongs to another role");
    }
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
