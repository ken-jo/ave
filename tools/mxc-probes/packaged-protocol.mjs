import path from "node:path";
import { lstat, readdir, rm, rmdir, unlink, writeFile } from "node:fs/promises";
import { assertOrdinaryTree, withOrdinaryFilesystem } from "./packaged-filesystem.mjs";
import { cleanDiagnosticExit, PACKAGED_OBSERVATIONS } from "./packaged-holder-boundary.mjs";

export function packagedProbeOptions(argv) {
  const external = argv.length === 4 && argv[2] === "--driver" && path.isAbsolute(argv[3]) && /\.mjs$/i.test(argv[3]);
  if ((!external && argv.length !== 2) || argv[0] !== "--app" || !path.isAbsolute(argv[1]) || !/\.exe$/i.test(argv[1])) throw new Error("Expected --app <absolute packaged executable>");
  return { executable: path.resolve(argv[1]), ...(external && { driver: path.resolve(argv[3]) }) };
}

export function handleSnapshot(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 16) throw new Error("Invalid process handle snapshot");
  const count = Number(bytes.readBigUInt64LE(0));
  if (!Number.isSafeInteger(count) || count < 0 || 16 + count * 40 > bytes.length) throw new Error("Invalid process handle snapshot");
  return Array.from({ length: count }, (_, index) => ({ value: bytes.readBigUInt64LE(16 + index * 40), objectTypeIndex: bytes.readUInt32LE(16 + index * 40 + 28), attributes: bytes.readUInt32LE(16 + index * 40 + 32) }));
}

export function expectedSupervisorLossPassed(token, frames, accounting, fd3NonInheritance) {
  const receipts = frames.filter(({ event }) => event === "expected-supervisor-loss");
  const completed = frames.filter(({ event }) => event === "case-complete");
  const cleaned = frames.filter(({ event }) => event === "cleanup-complete");
  const pins = accounting.processObservations;
  return cleanDiagnosticExit(accounting.exit) && fd3NonInheritance?.passed === true
    && receipts.length === 1 && receipts[0].token === token && receipts[0].code === "termination-unverified"
    && completed.length === 1 && completed[0].controlsClosed === false && cleaned.length === 1
    && frames.indexOf(receipts[0]) < frames.indexOf(completed[0]) && frames.indexOf(completed[0]) < frames.indexOf(cleaned[0])
    && !frames.some(({ event }) => ["failure", "cleanup-failure"].includes(event))
    && accounting.processDeathVerified === true && accounting.survivorsBeforeCleanup?.length === 0 && accounting.unverifiedProcesses?.length === 0
    && Array.isArray(pins) && pins.length === 4
    && ["main", "supervisor", "container", "grandchild"].every((role) => pins.filter((pin) => pin.role === role).length === 1)
    && new Set(pins.map(({ pid }) => pid)).size === pins.length
    && pins.every(({ pid, createdAt, signaled }) => signaled === true && Number.isSafeInteger(pid) && pid > 0
      && typeof createdAt === "string" && /^[1-9][0-9]*$/.test(createdAt));
}

export function stdioObservation(frame) {
  return { ...frame, passed: frame.received === frame.expected && frame.expected === 4 * 1024 * 1024
    && frame.sha256 === frame.expectedSha256 && /^[a-f0-9]{64}$/.test(frame.sha256)
    && frame.stderr === "fixture-input-eof\n" && frame.result?.exitCode === 0 && frame.result?.timedOut === false };
}

export function cancellationObservation(frame, accounting) {
  const { name: errorName, ...observation } = frame;
  const container = accounting.processObservations.find((record) => record.role === "container");
  const containerObservationComplete = !!container;
  return { ...observation, ...accounting, errorName, containerObservationComplete,
    passed: frame.pending === true && frame.name === "MxcProcessContractError"
      && cleanDiagnosticExit(accounting.exit) && accounting.processDeathVerified === true
      && containerObservationComplete && container.signaled === true,
    ...(!containerObservationComplete ? { inconclusive: "Native container process object was not independently duplicated" }
      : frame.pending === true ? {} : { inconclusive: "Cancellation did not overlap the native spawn await" }) };
}

/**
 * The awaited frame, undefined to keep waiting, or a throw carrying why it can no longer arrive. A tolerated failure
 * stops being tolerable once the case completed: the main then only waits for release, so the failure is the answer.
 */
export function pendingFrame(frames, predicate, { allowFailure = false, failure, ended = false, diagnostic = "" } = {}) {
  const found = frames.find(predicate);
  if (found) return found;
  const error = frames.find((frame) => frame.event === "failure");
  const completed = frames.some((frame) => frame.event === "case-complete");
  if (error && (!allowFailure || completed)) throw new Error(JSON.stringify(error));
  if (completed) {
    const refusal = frames.find((frame) => (frame.event === "substitution-result" && frame.created === false
      && typeof frame.errorName === "string" && typeof frame.error === "string")
      || (frame.event === "cancel" && frame.pending !== true && typeof frame.name === "string" && typeof frame.message === "string"));
    if (refusal) {
      const substitution = refusal.event === "substitution-result";
      const startError = new Error(substitution ? refusal.error : refusal.message);
      startError.name = substitution ? refusal.errorName : refusal.name;
      throw startError;
    }
  }
  if (failure || ended) throw new Error(JSON.stringify(error ?? { message: failure?.message ?? "Packaged main exited", diagnostic }));
  if (completed) throw new Error("Packaged case completed without the awaited frame");
  return undefined;
}

export function failedPackagedObservation(error, run) {
  return { passed: false, errorName: error.name, error: error.message,
    processes: run ? [{ mainPid: run.child.pid, observations: run.frames,
      pinned: run.records.map(({ handle, ...record }) => record), unverifiedProcesses: run.unverifiedProcesses }] : [] };
}

export function packagedObservation(name, observation) {
  const fields = { ...observation };
  // Verdict belongs to the controller; row identity belongs to the caller.
  delete fields.verdict;
  return { ...fields, name };
}

export class PackagedImageQueryError extends Error {
  constructor(createdAt, win32Error) {
    super(`Cannot query measured process identity: QueryFullProcessImageNameW failed (${win32Error})`);
    this.name = "PackagedImageQueryError";
    this.createdAt = createdAt;
    this.win32Error = win32Error;
  }
}

export function pinnedProcessIdentity(native, handle, expectedPid, pinTime) {
  const actualPid = native.pid(handle);
  if (actualPid !== expectedPid) throw new Error(`Measured process PID mismatch; possible handle-lifetime race: expected ${expectedPid}, got ${actualPid}`);
  try { return native.identity(handle); }
  catch (error) {
    // Only an image-query failure after a successful native time query can use
    // pin-time image evidence. A running or unidentifiable object fails.
    if (!(error instanceof PackagedImageQueryError) || !pinTime || native.wait(handle, 0) !== 0) throw error;
    if (pinTime.pid !== expectedPid || typeof error.createdAt !== "bigint" || error.createdAt <= 0n
      || error.createdAt.toString() !== pinTime.createdAt) throw new Error("Duplicated container creation time mismatch", { cause: error });
    if ((pinTime.aliveAtPinTime !== true && pinTime.observedOnRetainedHandle !== true) || typeof pinTime.imagePath !== "string"
      || !path.win32.isAbsolute(pinTime.imagePath) || typeof pinTime.expectedImagePath !== "string"
      || !path.win32.isAbsolute(pinTime.expectedImagePath)) throw new Error("Missing live pin-time image evidence", { cause: error });
    if (path.win32.normalize(pinTime.imagePath).toLowerCase() !== path.win32.normalize(pinTime.expectedImagePath).toLowerCase()) {
      throw new Error("Duplicated container pin-time image mismatch", { cause: error });
    }
    return { createdAt: error.createdAt, imagePath: pinTime.imagePath,
      identityEvidence: "exited-before-duplication: pid+createdAt+pin-time image", imageQueryErrorCode: error.win32Error };
  }
}

/** The trusted main queried the image on the source handle it still retains. */
export function duplicateObservedContainer(native, mainHandle, pinned, launchedAfter) {
  if (typeof pinned.imagePath !== "string" || !path.win32.isAbsolute(pinned.imagePath)) throw new Error("Missing retained container image");
  const handle = native.duplicateProcessHandle(mainHandle, pinned.handle);
  try {
    const identity = pinnedProcessIdentity(native, handle, pinned.pid, {
      ...pinned, expectedImagePath: pinned.imagePath, observedOnRetainedHandle: true,
    });
    if (identity.createdAt < launchedAfter || identity.createdAt.toString() !== pinned.createdAt
      || path.win32.normalize(identity.imagePath).toLowerCase() !== path.win32.normalize(pinned.imagePath).toLowerCase()) {
      throw new Error("Duplicated container identity mismatch");
    }
    return { role: "container", pid: pinned.pid, handle, createdAt: pinned.createdAt, imagePath: identity.imagePath,
      ...(identity.identityEvidence ? { identityEvidence: identity.identityEvidence, imageQueryErrorCode: identity.imageQueryErrorCode } : {}) };
  } catch (error) { native.close(handle); throw error; }
}

// Observation pins deliberately lack mutation rights. Emergency cleanup opens
// separate authority and compares the actual objects before terminating one.
export function terminatePinnedProcess(native, pin, exitCode) {
  if (native.wait(pin, 0) === 0) return;
  // SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_TERMINATE.
  const handle = native.open(0x00101001, false, native.pid(pin));
  if (!handle) {
    if (native.wait(pin, 0) === 0) return;
    throw new Error("Cannot open pinned process for cleanup");
  }
  try {
    if (!native.sameProcess(pin, handle)) throw new Error("Cleanup process object mismatch");
    if (!native.terminate(handle, exitCode) && native.wait(pin, 0) !== 0) throw new Error("Pinned process cleanup termination failed");
  } finally { native.close(handle); }
}

// Only handles of the owner's object type are candidates for inheritance. Some
// unrelated object types cannot be duplicated even by their owning process.
export function inspectOwnerHandleCandidates(owner, candidates, native) {
  if (!Number.isSafeInteger(owner.objectTypeIndex) || owner.objectTypeIndex <= 0) throw new Error("Invalid owner handle object type");
  let inspected = 0;
  for (const item of candidates) {
    if (item.objectTypeIndex !== owner.objectTypeIndex) continue;
    const copied = native.duplicate(item.value);
    if (copied === null) throw new Error("Same-type child handle changed during snapshot; non-inheritance inconclusive");
    try {
      const status = native.compare(copied);
      inspected++;
      if (status === 0) return { inherited: true, inspected };
      if (status !== 0xc00001ac) throw new Error(`Handle comparison failed: 0x${status.toString(16)}`);
    } finally { native.close(copied); }
  }
  if (inspected === 0) throw new Error("No owner-type descendant handles inspected; non-inheritance inconclusive");
  return { inherited: false, inspected };
}

export function ownerHandleObservationPassed(observation) {
  return observation.supervisorInheritable === false && Array.isArray(observation.descendants)
    && observation.descendants.length > 0 && observation.descendants.every((entry) => entry.inherited === false
      && Number.isSafeInteger(entry.inspected) && entry.inspected > 0);
}

export function plantedDllRejected(failure, relativePath) {
  const key = (value) => value.replace(/\\/g, "/").toLowerCase();
  return failure?.name === "MxcIntegrityError" && typeof failure.message === "string"
    && key(failure.message).endsWith(key(relativePath));
}

export function plantedDllObservation(frames, accounting, relativePath) {
  const failure = frames.find(({ event }) => event === "failure");
  const creationStarted = frames.some(({ event, type }) => event === "owned" || event === "container-pinned"
    || (event === "lifecycle" && ["creating", "spawning", "native-created"].includes(type)));
  const containerNotCreated = !creationStarted && plantedDllRejected(failure, relativePath);
  const completedAt = frames.findIndex(({ event }) => event === "case-complete");
  const cleanupCompleted = completedAt > frames.indexOf(failure) && frames[completedAt]?.controlsClosed === false
    && frames.findIndex(({ event }) => event === "cleanup-complete") > completedAt
    && frames.filter(({ event }) => event === "failure" || event === "cleanup-failure").length === 1;
  return { failure, containerNotCreated, cleanupCompleted, passed: containerNotCreated && cleanupCompleted && accounting.processDeathVerified
    && accounting.exit.code === 2 && accounting.exit.signal === null && accounting.exit.transportClean === true };
}

async function assertOrdinaryEvidenceRoot(root) {
  const info = await lstat(root);
  if (info.isSymbolicLink() || !info.isDirectory()) throw new Error("Retained evidence root must be an ordinary directory");
}

export async function retainedTreeSize(root, excludedFile) {
  return withOrdinaryFilesystem(async () => {
    await assertOrdinaryEvidenceRoot(root);
    return ordinaryTreeSize(root, excludedFile);
  });
}

async function ordinaryTreeSize(root, excludedFile) {
  let total = 0;
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const file = path.join(root, entry.name);
    if (file === excludedFile) continue;
    const info = await lstat(file);
    // A link counts as itself; its target is never entered.
    total += info.isDirectory() && !info.isSymbolicLink() ? await ordinaryTreeSize(file, excludedFile) : info.size;
    if (!Number.isSafeInteger(total)) throw new Error("Retained evidence size exceeds integer bound");
  }
  return total;
}

export function exactOwnedPath(root, candidate) {
  const relative = path.relative(root, candidate);
  if (!relative || path.isAbsolute(relative) || relative === ".." || relative.startsWith(`..${path.sep}`)) throw new Error("Path is outside the owned probe directory");
  return candidate;
}


// Preserve the measured rows and owned path even when cleanup or diagnostic IO
// fails. A finalization failure can never be converted into a measured verdict.
// Recursive removal must never traverse a link or junction planted in the run tree: it would delete the target's
// contents outside the owned directory. Removal runs only after every process is verified dead, so nothing writes meanwhile.
// Links and junctions are removed as links first, so the remaining tree is ordinary before recursive removal.
export async function removeRetainedTree(root, options) {
  await assertOrdinaryEvidenceRoot(root);
  await removeLinks(root);
  await assertOrdinaryTree(root);
  return rm(root, options);
}

/** Removes a link or junction itself, never its target. */
export async function removeLink(file) {
  await unlink(file).catch((error) => {
    if (error?.code !== "EPERM" && error?.code !== "EISDIR") throw error;
    return rmdir(file);
  });
}

export async function removeExecutableFixtureLinks(link) {
  const entries = [link, `${link}-original`];
  await Promise.all(entries.map(async (entry) => {
    const info = await lstat(entry).catch((error) => {
      if (error.code !== "ENOENT") throw error;
      return null;
    });
    if (info?.isSymbolicLink()) await removeLink(entry);
  }));
  return (await Promise.all(entries.map((entry) => lstat(entry)
    .then(() => false, (error) => error.code === "ENOENT")))).every(Boolean);
}

async function removeLinks(root) {
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const file = path.join(root, entry.name);
    const info = await lstat(file);
    if (info.isSymbolicLink()) await removeLink(file);
    else if (info.isDirectory()) await removeLinks(file);
  }
}

async function writeRetainedObservations(file, content) {
  await assertOrdinaryEvidenceRoot(path.dirname(file));
  await writeFile(file, content);
}

export async function finalizePackagedObservation(result, root, cleanupVerified, io = { remove: removeRetainedTree, write: writeRetainedObservations, measure: retainedTreeSize }) {
  // Missing launch evidence is unknown, never proof that no process existed.
  result.spawned = result.spawned !== false;
  result.retainedTempRemovalSafe = result.spawned === false || (cleanupVerified
    && Array.isArray(result.processCleanup) && result.processCleanup.length > 0
    && result.processCleanup.every((record) => record.cleanupDeathVerified === true && !record.cleanupError)
    && Array.isArray(result.unverifiedProcesses) && result.unverifiedProcesses.length === 0);
  result.temp = root;
  result.cleanupVerified = cleanupVerified;
  const named = result.observations.map((row) => row.name);
  result.nativeVerified = named.length === PACKAGED_OBSERVATIONS.length && PACKAGED_OBSERVATIONS.every((name) => named.includes(name))
    && result.observations.every((row) => row.passed) && cleanupVerified;
  result.verdict = result.nativeVerified ? "measured" : "inconclusive";
  result.tempRemoved = false;
  const failed = (stage, error) => {
    result.finalizationErrors ??= [];
    result.finalizationErrors.push({ stage, message: error instanceof Error ? error.message : String(error) });
    result.cleanupVerified = false; result.nativeVerified = false; result.verdict = "inconclusive";
  };
  if (result.nativeVerified) {
    try {
      await withOrdinaryFilesystem(() => io.remove(root, { recursive: true }));
      result.tempRemoved = true;
      result.tempSizeBytes = 0;
      return result;
    } catch (error) { failed("remove-temp", error); }
  }
  const file = path.join(root, "observations.json");
  const measure = io.measure ?? retainedTreeSize;
  let baseSize;
  try {
    baseSize = await measure(root, file);
    result.tempSizeBytes = baseSize;
    // Include the evidence file itself. Only the decimal field width changes
    // between iterations, so the serialized byte count reaches a fixed point.
    for (let count = 0; count < 16; count++) {
      const total = baseSize + Buffer.byteLength(JSON.stringify(result, null, 2) + "\n");
      if (!Number.isSafeInteger(total)) throw new Error("Retained evidence size exceeds integer bound");
      if (total === result.tempSizeBytes) break;
      result.tempSizeBytes = total;
      if (count === 15) throw new Error("Retained evidence size did not settle");
    }
  } catch (error) {
    result.tempSizeBytes = null;
    failed("size-temp", error);
  }
  try {
    await io.write(file, JSON.stringify(result, null, 2) + "\n");
  } catch (error) {
    failed("retain-observations", error);
    try { result.tempSizeBytes = await measure(root); }
    catch (sizeError) { result.tempSizeBytes = null; failed("size-temp", sizeError); }
  }
  return result;
}
