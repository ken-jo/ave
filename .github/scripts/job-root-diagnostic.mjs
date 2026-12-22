import { spawn } from "node:child_process";
import { resolveJobRootProbe } from "../../scripts/lib/windows-job-root-probe.mjs";

const STARTUP_TIMEOUT_MS = 5_000;
// Hosted scans have reached five seconds after startup. Allow more time for the
// process reads while keeping the scan and its subprocess bounded.
const ENUMERATION_TIMEOUT_MS = 15_000;
// A cold start on a loaded runner can miss the startup deadline once; each
// attempt is a fresh, fully bounded query in a new process.
const SCAN_ATTEMPTS = 3;
const QUERY_TIMEOUT_MS = STARTUP_TIMEOUT_MS + ENUMERATION_TIMEOUT_MS;
const OUTPUT_LIMIT = 64 * 1024;
const RESULT_LIMIT = 20;
const PROCESS_PROGRESS_LIMIT = 256;
// Each milestone is a small, numeric record. Give it a separate wire allowance.
const PROCESS_PROGRESS_OUTPUT_LIMIT = 512;
const QUERY_OUTPUT_LIMIT = OUTPUT_LIMIT + PROCESS_PROGRESS_OUTPUT_LIMIT;
const DENY_LIMIT = 8;
const PROCESS_PATH_LIMIT = 256;
const MAX_HOLDERS = 128;
const FILE_OUTPUT_LIMIT = 32 * 1024;
const HOLDER_OUTPUT_LIMIT = 52 * 1024;
const STATUS_RESERVE = 1024;
const PROCESS_MATCH_RESERVE = 2048;

// Only the default runner verifies the probe; an injected runner chooses its own executable.
export function runJobRootQuery(_command, args, { encoding, env, windowsHide }, done) {
  const { path } = resolveJobRootProbe();
  const child = spawn(path, args, { env, windowsHide, shell: false, stdio: ["ignore", "pipe", "ignore"] });
  child.stdout.setEncoding(encoding);
  child.once("error", done);
  child.once("close", (code, signal) => done(code === 0 ? null : new Error(
    signal ? `Job root query exited on ${signal}` : `Job root query exited with code ${code}`,
  )));
  return child;
}

function formatDenies(rules, omitted) {
  if (rules === null) return JSON.stringify("not determined");
  if (!Array.isArray(rules) || !Number.isSafeInteger(omitted) || omitted < 0) throw new Error("Invalid cleanup ACL details");
  const denies = rules.slice(0, DENY_LIMIT).map(({ sid, rights }) => {
    if (typeof sid !== "string" || typeof rights !== "string") throw new Error("Invalid cleanup deny rule");
    return { sid, rights };
  });
  return JSON.stringify(denies) + (omitted ? ` (+${omitted} more)` : "");
}

function formatOptionalText(value, limit) {
  if (value === null) return JSON.stringify("not determined");
  if (typeof value !== "string") throw new Error("Invalid cleanup text field");
  return JSON.stringify(value.slice(0, limit));
}

function formatCandidate({ path, attributes, owner, deny, denyOmitted, parentDeny, parentDenyOmitted, created, lastWrite }) {
  if (typeof path !== "string") throw new Error("Invalid cleanup path");
  return `candidate path=${JSON.stringify(path)} owner=${formatOptionalText(owner, 192)}` +
    ` deny=${formatDenies(deny, denyOmitted)} parent-deny=${formatDenies(parentDeny, parentDenyOmitted)}` +
    ` attributes=${formatOptionalText(attributes, 192)} handle="not determined"` +
    ` created=${formatOptionalText(created, 32)} last-write=${formatOptionalText(lastWrite, 32)}`;
}

function isProcessId(pid) {
  return Number.isSafeInteger(pid) && pid > 0;
}

function formatProcess({ kind, pid, unresolvedParentPid, image, created, path, app, service, reason }) {
  if (unresolvedParentPid !== null && (!Number.isSafeInteger(unresolvedParentPid) || unresolvedParentPid < 0)) {
    throw new Error("Invalid cleanup process parent PID");
  }
  const base = `${kind} pid=${pid} unresolved-parent-pid=${unresolvedParentPid ?? '"not determined"'} image=${formatOptionalText(image, PROCESS_PATH_LIMIT)}`;
  const started = `created=${formatOptionalText(created, 32)}`;
  if (kind === "holder") {
    if (typeof path !== "string") throw new Error("Invalid holder path");
    return `${base} path=${JSON.stringify(path)} app=${formatOptionalText(app, 256)} service=${formatOptionalText(service, 64)} ${started}`;
  }
  return `${base} match=${reason} ${started}`;
}

// The probe gets only the system directories; Windows environment names are case-insensitive.
function minimalProbeEnv(env = process.env) {
  const value = name => Object.entries(env).find(([key]) => key.toLowerCase() === name)?.[1];
  return { SystemRoot: value("systemroot"), WINDIR: value("windir") };
}

function collectQuery(root, preflight, maxBuffer, readRecord, invalidRecord, run) {
  const args = ["--mode", preflight ? "preflight" : "full", "--root", root];
  const options = { encoding: "utf8", windowsHide: true, timeout: QUERY_TIMEOUT_MS, maxBuffer, env: minimalProbeEnv() };
  return new Promise(resolve => {
    let child;
    let settled = false;
    let failure;
    let pending = "";
    let inputBytes = 0;
    const startedAt = performance.now();
    const overallDeadline = startedAt + QUERY_TIMEOUT_MS;
    let phaseDeadline = startedAt + STARTUP_TIMEOUT_MS;
    let enumerating = false;
    let deadline;

    function consume(chunk) {
      if (settled || deadlineReached()) return;
      const size = Buffer.byteLength(chunk);
      if (inputBytes + size > maxBuffer) {
        failure = `Cleanup query output exceeded ${maxBuffer} bytes`;
        if (inputBytes === maxBuffer) return;
        chunk = Buffer.from(chunk).subarray(0, maxBuffer - inputBytes).toString("utf8");
      }
      inputBytes = Math.min(maxBuffer, inputBytes + size);
      const lines = (pending + chunk).split("\n");
      pending = lines.pop();
      for (const line of lines) {
        if (deadlineReached()) return;
        try {
          const now = performance.now();
          if (readRecord(JSON.parse(line), Math.round(now - startedAt))) {
            enumerating = true;
            phaseDeadline = Math.min(now + ENUMERATION_TIMEOUT_MS, overallDeadline);
            clearTimeout(deadline);
            deadline = setTimeout(expire, Math.ceil(phaseDeadline - now));
          }
        } catch (error) {
          failure ??= error instanceof SyntaxError ? "Invalid cleanup JSON record" : error.message;
          invalidRecord();
        }
      }
    }

    function finish(reason) {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      resolve(reason ?? failure ?? (pending ? "Cleanup query ended with a partial record" : undefined));
    }

    function expire() {
      finish(enumerating
        ? `Cleanup process enumeration reached its ${ENUMERATION_TIMEOUT_MS} ms deadline`
        : `Cleanup query startup reached its ${STARTUP_TIMEOUT_MS} ms deadline`);
      // The query starts no processes; its console host exits with it.
      child?.kill?.();
      child?.stdin?.destroy();
      child?.stdout?.destroy();
      child?.stderr?.destroy();
      child?.unref?.();
    }

    function deadlineReached() {
      if (performance.now() < phaseDeadline) return false;
      expire();
      return true;
    }

    deadline = setTimeout(expire, STARTUP_TIMEOUT_MS);
    try {
      child = run("ave-job-root-probe.exe", args, options, (error, stdout) => {
        if (settled || deadlineReached()) return;
        if (!child?.stdout && stdout) consume(stdout);
        if (!settled && !deadlineReached()) finish(error ? queryError(error) : undefined);
      });
      child?.stdout?.on("data", consume);
    } catch (error) { finish(queryError(error)); }
  });
}

function queryError(error) {
  return `Cleanup query failed: ${error?.code ?? error?.message ?? "unknown error"}`;
}

/**
 * Before a refused rename is retried: the full inspection (entries, native file
 * holders and processes) must finish without reaching any entry, holder-lookup,
 * record or output bound, and find no holder and no writer. A root with more
 * entries or files than the inspection covers cannot be proven clear.
 */
export async function inspectJobRootHolders(root, run) {
  const evidence = [];
  try {
    const result = await inspectJobRoot(root, line => evidence.push(line), run, false);
    return { clear: result.exhaustive && !result.holderFound && !result.writerFound, evidence };
  } catch (error) {
    if (evidence.length === 0) evidence.push(error.message);
    return { clear: false, evidence };
  }
}

export async function diagnoseJobRoot(root, diagnostic, run) {
  await inspectJobRoot(root, diagnostic, run, false);
}

/**
 * Deletion needs one complete scan with no writer. A writer match refuses at once;
 * an incomplete scan is repeated in a new query process, at most SCAN_ATTEMPTS times
 * in all, and refuses when every attempt was incomplete. Each attempt keeps its own
 * startup and enumeration deadlines, so the whole check stays bounded.
 */
export async function assertNoJobRootWriters(root, run) {
  const earlier = [];
  const refuse = (reason, evidence) => new Error(
    [`Cannot clean up job root ${root}: ${reason}. Directory left in place.`, ...earlier, ...evidence].join("\n"));
  for (let attempt = 1; attempt <= SCAN_ATTEMPTS; attempt++) {
    const evidence = [];
    let scan;
    try {
      scan = await inspectJobRoot(root, line => evidence.push(line), run, true);
    } catch (error) {
      if (evidence.length === 0) evidence.push(error.message);
      // A match in an unfinished scan refuses as a match; only a scan without one is repeated.
      if (error.writerFound) throw refuse("live processes can still access the job root", evidence);
      earlier.push(`Cleanup writer scan attempt ${attempt} of ${SCAN_ATTEMPTS} was incomplete`, ...evidence);
      continue;
    }
    if (scan.writerFound) throw refuse("live processes can still access the job root", evidence);
    return [...earlier, ...evidence, formatScanTiming(attempt, scan.timing)];
  }
  throw refuse("writer evidence is incomplete", []);
}

function formatScanTiming(attempt, { startedMs, firstRowMs, finishedMs }) {
  const after = (from, to) => (Number.isSafeInteger(from) && Number.isSafeInteger(to) ? `${to - from} ms` : "not reported");
  return `Cleanup writer scan passed on attempt ${attempt} of ${SCAN_ATTEMPTS}: startup ${after(0, startedMs)},`
    + ` first process row ${after(startedMs, firstRowMs)}, process scan ${after(startedMs, finishedMs)}, total ${after(0, finishedMs)}`;
}

async function inspectJobRoot(root, diagnostic, run = runJobRootQuery, preflight) {
  let outputBytes = 0;
  let outputLimited = false;
  let failed = false;

  function emit(line, limit = OUTPUT_LIMIT - STATUS_RESERVE) {
    const size = Buffer.byteLength(line) + 1;
    if (outputBytes + size <= limit) {
      diagnostic(line);
      outputBytes += size;
    } else {
      outputLimited = true;
    }
  }

  // The precondition query streams only process records.
  let filesComplete = preflight;
  let holdersComplete = preflight;
  let processScanStarted = false;
  let processesComplete = false;
  let processScanIncomplete = false;
  let processProgress;
  let fileCount = 0;
  let processCount = 0;
  let writerFound = false;
  let holderFound = false;
  // Every bound the entry, holder and process reports can reach; an exhaustive inspection reached none.
  let exhaustive = true;
  let holdersOutputEnd = 0;
  // Milliseconds since the query started; the success line reports them.
  const timing = { startedMs: undefined, firstRowMs: undefined, finishedMs: undefined };
  function incomplete(row, ...flags) {
    for (const key of flags) {
      if (typeof row[key] !== "boolean") throw new Error(`Invalid cleanup ${row.kind} status field: ${key}`);
    }
    return flags.some(key => row[key]);
  }

  const queryFailure = await collectQuery(root, preflight, QUERY_OUTPUT_LIMIT, (row, elapsedMs) => {
    if (!filesComplete && row.kind === "candidate") {
      if (fileCount++ < RESULT_LIMIT) emit(formatCandidate(row), FILE_OUTPUT_LIMIT);
    } else if (!filesComplete && row.kind === "files") {
      failed ||= row.failed;
      exhaustive &&= !row.limited && !row.changed;
      filesComplete = true;
      if (row.empty && !row.failed) emit("Cleanup path scan found no surviving entries");
      if (row.changed) emit("Cleanup path scan skipped an entry whose directory or reparse attributes changed");
      if (row.limited) emit("Cleanup path scan reached its inspection or reporting limit");
      holdersOutputEnd = outputBytes + HOLDER_OUTPUT_LIMIT - FILE_OUTPUT_LIMIT;
    } else if (filesComplete && !holdersComplete) {
      if (row.kind === "holders") {
        failed ||= row.failed;
        holdersComplete = true;
        exhaustive &&= !row.limited && !row.lookupLimited;
        if (row.failed) emit("Native file holder lookup was incomplete");
        if (row.recordLimited) emit(`Native file holder records exceeded the ${MAX_HOLDERS}-record limit`);
        if (row.byteLimited) emit(`Native file holder output reached its ${HOLDER_OUTPUT_LIMIT}-byte limit`);
        if (row.limited && !row.recordLimited && !row.byteLimited) emit("Native file holder output reached its reporting limit");
        if (row.lookupLimited) emit(`Native file holder lookup covered only the first ${RESULT_LIMIT} files`);
      } else if (row.kind === "holderFailure") {
        exhaustive = false;
        if (typeof row.path !== "string" || !["unverified-path", "query"].includes(row.operation)) {
          throw new Error("Invalid native file holder operation");
        }
        emit(`Native file holder lookup failed path=${JSON.stringify(row.path)} operation=${row.operation}`, holdersOutputEnd);
      } else if (row.kind === "handleQuery") {
        exhaustive = false;
        if (typeof row.path !== "string" || !Number.isInteger(row.status)) throw new Error("Invalid native file holder status");
        const suffix = row.limited ? ` (over ${MAX_HOLDERS} holder records)` : "";
        emit(`Native file holder lookup failed path=${JSON.stringify(row.path)} status=${row.status}${suffix}`, holdersOutputEnd);
      } else if (row.kind === "holder") {
        holderFound = true;
        if (!isProcessId(row.pid)) throw new Error("Invalid native file holder PID");
        emit(formatProcess(row), holdersOutputEnd);
      } else {
        throw new Error("Unexpected holder record");
      }
    } else if (holdersComplete && !processesComplete) {
      if (row.kind === "processScanStarted" && !processScanStarted) {
        processScanStarted = true;
        timing.startedMs = elapsedMs;
        emit(`Cleanup process scan started after ${elapsedMs} ms`, OUTPUT_LIMIT - STATUS_RESERVE - PROCESS_MATCH_RESERVE);
        return true;
      }
      if (!processScanStarted && ["processes", "process", "processUnreadable", "processProgress"].includes(row.kind)) {
        throw new Error("Cleanup process scan did not report its start");
      }
      if (row.kind === "processes") {
        processesComplete = true;
        timing.finishedMs = elapsedMs;
        exhaustive &&= !row.limited && !row.failed;
        if (row.limited) emit("Cleanup process scan reached its inspection or reporting limit");
        if (row.matchLimited) emit(`Cleanup process scan exceeded ${RESULT_LIMIT} process matches`);
        if (row.byteLimited) emit(`Cleanup process output reached its ${OUTPUT_LIMIT}-byte budget`);
        if (row.reason) emit(`Cleanup process scan failed: ${row.reason}`);
        if (Number.isSafeInteger(row.inspected) && Number.isSafeInteger(row.elapsedMs)) {
          emit(`Cleanup process scan inspected ${row.inspected} process rows in ${row.elapsedMs} ms`);
        }
        processScanIncomplete = preflight ? incomplete(row, "failed", "limited") : row.failed;
      } else if (row.kind === "processProgress") {
        if (!Number.isSafeInteger(row.inspected) || row.inspected <= 0 || row.inspected > PROCESS_PROGRESS_LIMIT) {
          throw new Error("Invalid cleanup process progress");
        }
        processProgress = { inspected: row.inspected, elapsedMs };
        if (row.inspected === 1) timing.firstRowMs ??= elapsedMs;
      } else if (row.kind === "process") {
        const { pid, reason } = row;
        if (!isProcessId(pid) || !["image", "cwd", "argument"].includes(reason)) {
          throw new Error("Invalid process match record");
        }
        writerFound = true;
        if (processCount++ < RESULT_LIMIT) {
          let line;
          try { line = formatProcess(row); }
          catch {
            emit(`process pid=${pid} match=${reason}`);
            emit(`Cleanup process match metadata was unavailable for pid=${pid}`);
            return;
          }
          emit(line);
        }
      } else if (row.kind === "processUnreadable") {
        const { pid, reason } = row;
        if (!isProcessId(pid) || typeof reason !== "string" || !reason) {
          throw new Error("Invalid unreadable process record");
        }
        emit(`process unreadable pid=${pid} reason=${formatOptionalText(reason, PROCESS_PATH_LIMIT)}`,
          OUTPUT_LIMIT - STATUS_RESERVE - PROCESS_MATCH_RESERVE);
      } else {
        throw new Error("Unexpected process record");
      }
    } else {
      throw new Error("Unexpected cleanup record");
    }
  }, () => { failed ||= !holdersComplete; }, run);
  if (preflight) {
    if (queryFailure) emit(queryFailure, OUTPUT_LIMIT);
    if (!processesComplete) {
      emit("Cleanup process scan did not report completion", OUTPUT_LIMIT);
      if (processProgress) {
        emit(`Cleanup process scan reached row ${processProgress.inspected} after ${processProgress.elapsedMs} ms`, OUTPUT_LIMIT);
      } else if (processScanStarted) {
        emit("Cleanup process scan did not report a process row", OUTPUT_LIMIT);
      }
    }
  } else if (filesComplete && !holdersComplete) emit("Native file holder lookup was incomplete");
  const processQueryIncomplete = Boolean(queryFailure) || !processesComplete;
  if (processScanIncomplete || (preflight && (processQueryIncomplete || outputLimited))) {
    emit("Cleanup process scan was incomplete");
  }
  if (outputLimited) emit("Cleanup diagnostic output reached its byte limit", OUTPUT_LIMIT);
  // Process references are the precondition's live-reference evidence: an unfinished scan without a match refuses.
  if (failed || !filesComplete || !holdersComplete || processQueryIncomplete
    || (preflight && processScanIncomplete && !writerFound)) {
    throw Object.assign(new Error("Cleanup query was incomplete"), { writerFound });
  }
  return { writerFound, holderFound, exhaustive: exhaustive && !outputLimited, timing };
}
