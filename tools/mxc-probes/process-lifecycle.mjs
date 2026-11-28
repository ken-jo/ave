import path from "node:path";

export async function finishProcess(record, wait) {
  record.stdin.end();
  const result = await wait(record.completion);
  if (result.error) throw new Error(result.error);
  record.closed = true;
  record.processHandle.dispose();
  record.disposed = true;
  if (result.value.timedOut) throw new Error("SDK process deadline exceeded");
  if (record.transportError) throw new Error(record.transportError);
  return { ...result.value, stdout: record.stdout, stderr: record.stderr };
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
