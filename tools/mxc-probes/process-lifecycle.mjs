import path from "node:path";

export async function finishProcess(record, wait) {
  record.stdin.end();
  const result = await wait(record.completion);
  if (result.error) throw new Error(result.error);
  record.closed = true;
  record.processHandle.dispose();
  record.disposed = true;
  if (result.value.timedOut) throw new Error("SDK process deadline exceeded");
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

const holderSuffix = (frame) => (frame.holder === "b" ? "-b" : "");

const CERTIFIED_REFUSAL = "MxcLaunchRejectedError";

/** Every holder whose supervisor started or whose native creation began, judged independently: each needs its own
 * retained supervisor, and a container pin, a recorded reason it has none, or a certified refusal with no native
 * process reported. */
export function unaccountedHolderRoles(frames, records, unverified) {
  const missing = [];
  const has = (role) => records.some((record) => record.role === role);
  const ofHolder = (suffix, test) => frames.some((frame) => holderSuffix(frame) === suffix && test(frame));
  const neverCreated = (suffix) => ofHolder(suffix, (frame) => frame.event === "creation-refused"
    && ((frame.errorName === CERTIFIED_REFUSAL && typeof frame.launch?.nativeCode === "string")
      || (frame.errorName === "MxcImagePathUnverifiedError" && frame.refusalCode === "image-path-unverified"
        && !ofHolder(suffix, (event) => event.event === "lifecycle" && event.type === "spawning"))))
    && !ofHolder(suffix, (frame) => frame.event === "lifecycle" && frame.type === "native-created");
  for (const frame of frames) {
    if (frame.event !== "lifecycle") continue;
    const suffix = holderSuffix(frame);
    if (frame.type === "supervisor-started" && !has(`supervisor${suffix}`) && !missing.some((entry) => entry.role === `supervisor${suffix}`)) {
      missing.push({ role: `supervisor${suffix}`, pid: frame.pid, reason: "Supervisor process object was not independently duplicated" });
    }
    if (frame.type === "creating" && !has(`container${suffix}`) && !neverCreated(suffix) && !unverified.some((entry) => entry.role === `container${suffix}`)
      && !missing.some((entry) => entry.role === `container${suffix}`)) {
      missing.push({ role: `container${suffix}`, reason: "Native creation reached without a pinned container identity" });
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
