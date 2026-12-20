#!/usr/bin/env node
// Scheduled sampling of selected main paths (.github/workflows/repeat-main-journeys.yml).
//
//   plan    Read this workflow's scheduled history for the exact main SHA and decide
//           whether the SHA still needs its one sample. Any ambiguous read fails.
//   run     Run ROUNDS serial rounds of SUITES with zero retries, each observation
//           with its own HOME, AVE_HOME, TMPDIR, virtual display and app state, and
//           write one structured record per observation.
//   report  Redact the evidence, classify every suite and case, write the Actions
//           summary matrix, and exit non-zero for a flake, failure or incomplete
//           evidence after the report is written.
import { spawn, execFileSync } from "node:child_process";
import { appendFileSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const WORKFLOW_FILE = "repeat-main-journeys.yml";
export const WORKFLOW_PATH = `.github/workflows/${WORKFLOW_FILE}`;
/** The repetition job's name and its start-marker step: the planner keys sampled SHAs on both. */
export const REPEAT_JOB = "Repeat main journeys";
export const START_MARKER = "Enter the repetition sample";
export const ROUNDS = 3;
export const EVIDENCE_ARTIFACT = "repeat-main-journeys-evidence";

const SHA = /^[0-9a-f]{40}$/u;
const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u;
const API = "https://api.github.com/";
const PAGE_SIZE = 100;
const PAGE_LIMIT = 10;
const MINUTE = 60_000;
const KILL_GRACE_MS = 10_000;
// The background UI job's display (.github/workflows/ci.yml, background-ui).
const PLAYWRIGHT_DISPLAY = ["xvfb-run", "-a", "-s", "-screen 0 1600x1000x24"];
// The package action's launch-check session: a private D-Bus, an unlocked keyring and
// a fresh virtual display (.github/actions/package-linux/action.yml).
const PACKAGED_SESSION = 'password=$1\nshift\neval "$(printf %s "$password" | gnome-keyring-daemon --unlock --components=secrets)"\nexec xvfb-run -a "$@"';

/**
 * The four sampled suites, in their fixed order. Deadlines: the approval step's existing
 * five-minute limit for both background Playwright suites, the escape gate's own 210 s
 * step limit plus discovery, and the smoke's two 12 s launches with shutdown.
 */
export const SUITES = Object.freeze([
  {
    id: "approval-ui", title: "Approval UI E2E", kind: "playwright", deadlineMinutes: 5,
    specs: ["ui/approval-dialog.spec.ts", "ui/background-focus.spec.ts"],
  },
  {
    id: "packaged-smoke", title: "Packaged smoke", kind: "script", deadlineMinutes: 3,
    command: ["bun", "run", "test:packaged-smoke"],
    passMarker: "[packaged-smoke] first-launch seed and upgrade .new smoke passed",
    // A zero exit without the closing line is malformed evidence.
    unmarked: "incomplete",
  },
  {
    id: "escape-gate", title: "Packaged escape gate", kind: "script", deadlineMinutes: 4,
    command: ["node", "scripts/packaged-escape-gate.mjs", "--target", "linux"],
    passMarker: "[packaged-escape-gate] passed for ",
    // The design counts a skipped or incomplete gate as a failed observation.
    unmarked: "fail",
  },
  {
    id: "main-journeys", title: "Main-path journeys", kind: "playwright", deadlineMinutes: 5,
    // The chat-turn journey: a scripted loopback model, one approval card and the visible
    // final answer. ui/approval-bash-git-log.spec.ts, the design's first pick, runs only on
    // Windows, so it would register no case on this Linux-only sample.
    specs: ["ui/app-launch.spec.ts", "ui/tainted-project-read.spec.ts"],
  },
].map((suite) => Object.freeze(suite)));

const fail = (message) => {
  throw new Error(message);
};
const validId = (value) => Number.isSafeInteger(value) && value > 0;

// ---------------------------------------------------------------------------
// Planner
// ---------------------------------------------------------------------------

/** The exact scheduled main identity this run may sample. */
export function planRequest(env) {
  if (env.GITHUB_EVENT_NAME !== "schedule") fail(`Only the scheduled event samples main (got ${env.GITHUB_EVENT_NAME || "none"})`);
  if (env.GITHUB_REF !== "refs/heads/main") fail(`The scheduled run must be on refs/heads/main (got ${env.GITHUB_REF || "none"})`);
  if (!SHA.test(env.GITHUB_SHA ?? "")) fail("The scheduled run has no exact main SHA");
  if (!REPOSITORY.test(env.GITHUB_REPOSITORY ?? "")) fail("Invalid repository");
  const workflowRef = `${env.GITHUB_REPOSITORY}/${WORKFLOW_PATH}@refs/heads/main`;
  if (env.GITHUB_WORKFLOW_REF !== workflowRef) fail(`Unexpected workflow ref ${env.GITHUB_WORKFLOW_REF || "none"}`);
  const runId = Number(env.GITHUB_RUN_ID);
  const attempt = Number(env.GITHUB_RUN_ATTEMPT);
  if (!validId(runId) || !validId(attempt)) fail("Invalid run identity");
  return Object.freeze({ repository: env.GITHUB_REPOSITORY, sha: env.GITHUB_SHA, runId, attempt });
}

/** A GitHub REST reader for this repository. It issues GET requests only. */
export function actionsReader({ repository, token, transport = fetch }) {
  if (!REPOSITORY.test(repository ?? "")) fail("Invalid repository");
  const base = `${API}repos/${repository}/`;
  return Object.freeze({
    async get(path, timeout = 20_000) {
      const url = new URL(path, base);
      if (!url.href.startsWith(base) || url.username || url.password || url.hash) fail(`Invalid GitHub API path ${path}`);
      const headers = { Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" };
      if (token) headers.Authorization = `Bearer ${token}`;
      const response = await transport(url, { method: "GET", headers, redirect: "error", signal: AbortSignal.timeout(timeout) });
      if (response.status !== 200) {
        await response.body?.cancel();
        fail(`GitHub API read ${url.pathname} returned ${response.status}`);
      }
      return response.json();
    },
  });
}

/**
 * Every page of a list. A changed total, a duplicate ID, a short read or an overflow
 * means the history moved or is unreadable, so the caller cannot trust it.
 */
export async function listPages(reader, path, key) {
  const entries = [];
  const ids = new Set();
  let total;
  for (let page = 1; page <= PAGE_LIMIT; page += 1) {
    const data = await reader.get(`${path}${path.includes("?") ? "&" : "?"}per_page=${PAGE_SIZE}&page=${page}`);
    const list = data?.[key];
    if (!Array.isArray(list) || !Number.isSafeInteger(data.total_count) || data.total_count < 0) fail(`Malformed ${key} page ${page} for ${path}`);
    if (total === undefined) total = data.total_count;
    else if (data.total_count !== total) fail(`The ${key} total changed from ${total} to ${data.total_count} while paging ${path}`);
    for (const entry of list) {
      if (!validId(entry?.id)) fail(`A ${key} entry has no valid ID in ${path}`);
      if (ids.has(entry.id)) fail(`Duplicate ${key} entry ${entry.id} while paging ${path}`);
      ids.add(entry.id);
      entries.push(entry);
    }
    if (list.length < PAGE_SIZE) {
      if (entries.length !== total) fail(`Read ${entries.length} of ${total} ${key} for ${path}`);
      return entries;
    }
  }
  fail(`More than ${PAGE_LIMIT} pages of ${key} for ${path}`);
}

/** Whether one attempt's jobs show that the repetition loop started. */
export function attemptEnteredRepetition(jobs, { run, attempt }) {
  const matching = jobs.filter((job) => job?.name === REPEAT_JOB);
  if (matching.length > 1) fail(`Run ${run} attempt ${attempt} has ${matching.length} "${REPEAT_JOB}" jobs`);
  const [job] = matching;
  // A planner-only or skipped run has no repetition job, or one without steps.
  if (!job) return false;
  if (job.run_attempt !== attempt) fail(`Run ${run} attempt ${attempt} lists a job from attempt ${job.run_attempt}`);
  if (job.status !== "completed") fail(`Run ${run} attempt ${attempt} repetition job is ${job.status}`);
  if (!Array.isArray(job.steps)) fail(`Run ${run} attempt ${attempt} repetition job has no step list`);
  const markers = job.steps.filter((step) => step?.name === START_MARKER);
  if (markers.length > 1) fail(`Run ${run} attempt ${attempt} has ${markers.length} start markers`);
  const [marker] = markers;
  // Setup failures stop before the marker, which then is skipped or absent.
  if (!marker) return false;
  if (marker.status !== "completed") fail(`Run ${run} attempt ${attempt} start marker is ${marker.status}`);
  if (marker.conclusion === "success") return true;
  if (["skipped", "failure", "cancelled"].includes(marker.conclusion)) return false;
  fail(`Run ${run} attempt ${attempt} start marker has conclusion ${marker.conclusion}`);
}

/**
 * Whether any earlier scheduled attempt for the exact SHA entered repetition. A run
 * whose observations failed still counts, so a static SHA is sampled once.
 */
export async function samplingHistory(reader, request) {
  const runs = await listPages(reader,
    `actions/workflows/${WORKFLOW_FILE}/runs?event=schedule&branch=main&head_sha=${request.sha}&exclude_pull_requests=true`, "workflow_runs");
  // Check every listed run before reading any jobs, so an ambiguous list fails even
  // when an earlier run already sampled the SHA.
  const plans = runs.map((run) => {
    if (run.path !== WORKFLOW_PATH || run.head_sha !== request.sha || run.head_branch !== "main" || run.event !== "schedule" ||
      run.repository?.full_name !== request.repository || run.head_repository?.full_name !== request.repository) {
      fail(`Run ${run.id} does not match the exact scheduled main SHA it was listed for`);
    }
    if (!validId(run.run_attempt)) fail(`Run ${run.id} has no valid attempt`);
    const current = run.id === request.runId;
    if (current && run.run_attempt !== request.attempt) fail(`Run ${run.id} lists attempt ${run.run_attempt}, expected ${request.attempt}`);
    if (!current && run.status !== "completed") fail(`Run ${run.id} for the same SHA is ${run.status}`);
    // This run's own earlier attempts count: re-running all jobs must not resample.
    return { id: run.id, lastAttempt: current ? request.attempt - 1 : run.run_attempt };
  });
  // A list that lags behind this very run cannot be trusted to hold every earlier run.
  const currentCount = runs.filter((run) => run.id === request.runId).length;
  if (currentCount !== 1) fail(`The run list holds this run ${request.runId} ${currentCount} times; history is lagging or ambiguous`);
  let considered = 0;
  for (const { id, lastAttempt } of plans) {
    // Newest attempt first; one successful marker settles the SHA, so stop reading.
    for (let attempt = lastAttempt; attempt >= 1; attempt -= 1) {
      const jobs = await listPages(reader, `actions/runs/${id}/attempts/${attempt}/jobs`, "jobs");
      considered += 1;
      if (attemptEnteredRepetition(jobs, { run: id, attempt })) return { sampled: true, entered: [{ run: id, attempt }], considered };
    }
  }
  return { sampled: false, entered: [], considered };
}

// ---------------------------------------------------------------------------
// Repetition loop
// ---------------------------------------------------------------------------

/** The exact command for one observation. Playwright never retries. */
export function observationCommand(suite, dir) {
  if (suite.kind === "playwright") {
    return [...PLAYWRIGHT_DISPLAY, "bun", "run", "test:ui-e2e", ...suite.specs, "--retries=0", "--reporter=list,json", `--output=${join(dir, "cases")}`];
  }
  return ["dbus-run-session", "--", "bash", "-euo", "pipefail", "-c", PACKAGED_SESSION, "bash", suite.id, ...suite.command];
}

/**
 * The loop needs POSIX process groups (a detached leader, then a signal to -pid). Windows
 * has neither, and a negative-pid kill there would leave the observation waiting.
 */
export function requireProcessGroups(platform = process.platform) {
  if (platform === "win32") fail("repeat-main-journeys run is Linux-only: observations need POSIX process groups");
}

/** Evidence paths in records and the summary always use "/", whatever the host. */
const evidencePath = (evidence, path) => relative(evidence, path).split(sep).join("/");

function signalGroup(pid, signal) {
  try {
    process.kill(-pid, signal);
  } catch (error) {
    if (error.code !== "ESRCH") throw error;
  }
}

/**
 * Run one observation in its own process group under a hard deadline. `signal` is the
 * group signaller, injected so tests can make it fail. Any throw from a timer, the exit
 * handler or the sweep clears both timers and rejects with that error, exactly once.
 */
export function executeObservation(argv, { cwd, env, log, deadlineMs, signal = signalGroup }) {
  requireProcessGroups();
  const fd = openSync(log, "w");
  const started = Date.now();
  let child;
  try {
    child = spawn(argv[0], argv.slice(1), { cwd, env, detached: true, stdio: ["ignore", fd, fd] });
  } finally {
    closeSync(fd);
  }
  return new Promise((resolveExit, rejectExit) => {
    let timedOut = false;
    let settled = false;
    let timer;
    let killTimer;
    const settle = (complete) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(killTimer);
      complete();
    };
    const guarded = (callback) => (...args) => {
      try {
        callback(...args);
      } catch (error) {
        settle(() => rejectExit(error));
      }
    };
    timer = setTimeout(guarded(() => {
      if (settled) return;
      timedOut = true;
      signal(child.pid, "SIGTERM");
      killTimer = setTimeout(guarded(() => {
        if (!settled) signal(child.pid, "SIGKILL");
      }), KILL_GRACE_MS);
    }), deadlineMs);
    const finish = guarded((result) => {
      if (settled) return;
      clearTimeout(timer);
      clearTimeout(killTimer);
      // Sweep the group so no display server or app outlives its observation.
      if (child.pid) signal(child.pid, "SIGKILL");
      settle(() => resolveExit({ ...result, timedOut, ...(timedOut ? { killedBy: "deadline" } : {}), durationMs: Date.now() - started }));
    });
    child.once("error", (error) => finish({ exit: null, signal: null, error: error.message }));
    child.once("exit", (exit, exitSignal) => finish({ exit, signal: exitSignal }));
  });
}

const writeJson = (path, value) => writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);

/** The sample identity, checked against the checked-out tree. */
export function sampleIdentity(env, head) {
  if (!SHA.test(env.SAMPLE_SHA ?? "")) fail("SAMPLE_SHA is not an exact SHA");
  if (env.SAMPLE_SHA !== env.GITHUB_SHA || env.SAMPLE_SHA !== head) fail(`Checked-out ${head} is not the planned ${env.SAMPLE_SHA}`);
  const run = Number(env.GITHUB_RUN_ID);
  const attempt = Number(env.GITHUB_RUN_ATTEMPT);
  if (!validId(run) || !validId(attempt)) fail("Invalid run identity");
  return Object.freeze({ sha: env.SAMPLE_SHA, run, attempt });
}

/** Run every planned observation, serially, writing records as they complete. */
export async function runSample({ evidence, identity, budgetEndsAt, tempRoot, cwd = process.cwd(), env = process.env, execute = executeObservation, now = Date.now }) {
  mkdirSync(evidence, { recursive: true });
  writeJson(join(evidence, "plan.json"), {
    ...identity, rounds: ROUNDS,
    suites: SUITES.map(({ id, kind, specs, deadlineMinutes }) => ({ id, kind, specs, deadlineMinutes })),
  });
  const childEnv = { ...env };
  for (const name of ["GITHUB_TOKEN", "GH_TOKEN", "ACTIONS_RUNTIME_TOKEN", "ACTIONS_ID_TOKEN_REQUEST_TOKEN"]) delete childEnv[name];
  const records = [];
  for (let iteration = 1; iteration <= ROUNDS; iteration += 1) {
    for (const suite of SUITES) {
      const dir = join(evidence, `round-${iteration}`, suite.id);
      mkdirSync(dir, { recursive: true });
      const log = join(dir, "output.log");
      const results = suite.kind === "playwright" ? join(dir, "results.json") : undefined;
      const record = {
        ...identity, suite: suite.id, iteration, log: evidencePath(evidence, log),
        ...(results ? { results: evidencePath(evidence, results) } : {}),
      };
      const deadlineMs = suite.deadlineMinutes * MINUTE;
      if (now() + deadlineMs > budgetEndsAt) {
        writeFileSync(log, "Not run: the job budget could not hold this observation's deadline.\n");
        records.push({ ...record, exit: null, signal: null, timedOut: false, durationMs: 0, notRun: "job budget exhausted" });
      } else {
        // Short names: Chromium's singleton socket lives under TMPDIR, and Unix socket
        // paths stop at about 107 bytes (the background UI job uses a similar depth).
        const home = mkdtempSync(join(tempRoot, `rmj-${iteration}-${SUITES.indexOf(suite) + 1}.`));
        mkdirSync(join(home, "tmp"));
        const observationEnv = {
          ...childEnv, HOME: home, AVE_HOME: join(home, ".ave"), TMPDIR: join(home, "tmp"), AVE_E2E_OS_FOCUS: "0",
          ...(results ? { PLAYWRIGHT_JSON_OUTPUT_NAME: results } : {}),
        };
        const began = now();
        let outcome;
        try {
          outcome = await execute(observationCommand(suite, dir), { cwd, env: observationEnv, log, deadlineMs });
        } catch (error) {
          // A failed observation harness is incomplete evidence, never a pass or a hang.
          outcome = { exit: null, signal: null, timedOut: false, durationMs: now() - began, error: error.message };
        }
        records.push({ ...record, home, ...outcome });
      }
      writeJson(join(evidence, "observations.json"), records);
    }
  }
  return records;
}

// ---------------------------------------------------------------------------
// Classification
// ---------------------------------------------------------------------------

function collectCases(report) {
  const cases = [];
  const visit = (node, path, file) => {
    for (const spec of node.specs ?? []) {
      for (const test of spec.tests ?? []) {
        cases.push({ file: spec.file ?? file, title: [...path, spec.title].join(" › "), test });
      }
    }
    for (const child of node.suites ?? []) visit(child, [...path, child.title], child.file ?? file);
  };
  for (const top of report.suites) visit(top, [], top.file);
  return cases;
}

function caseStatus(test) {
  if (test.projectName !== "background") return { status: "incomplete", reason: `ran in project ${test.projectName}` };
  if (!Array.isArray(test.results) || test.results.length !== 1) {
    return { status: "incomplete", reason: `has ${Array.isArray(test.results) ? test.results.length : "no"} results with retries disabled` };
  }
  const [result] = test.results;
  if (test.status === "skipped" || result.status === "skipped") return { status: "incomplete", reason: "was skipped" };
  if (test.status === "expected" && result.status === "passed") return { status: "pass" };
  if (test.status === "unexpected" && ["failed", "timedOut"].includes(result.status)) return { status: "fail" };
  return { status: "incomplete", reason: `has status ${test.status}/${result.status}` };
}

/** One Playwright observation: its outcome, reasons and per-case statuses. */
export function playwrightObservation(suite, record, reportText) {
  const reasons = [];
  let cases = null;
  if (reportText !== undefined) {
    let report;
    try {
      report = JSON.parse(reportText);
    } catch {
      reasons.push("malformed Playwright JSON");
    }
    if (report && !Array.isArray(report.suites)) reasons.push("Playwright JSON has no suites");
    else if (report) {
      if (Array.isArray(report.errors) && report.errors.length) reasons.push(`Playwright reported ${report.errors.length} top-level errors`);
      cases = {};
      for (const { file, title, test } of collectCases(report)) {
        const id = `${file} › ${title}`;
        if (!suite.specs.includes(file)) reasons.push(`unplanned case ${id}`);
        if (Object.hasOwn(cases, id)) reasons.push(`duplicate case ${id}`);
        const { status, reason } = caseStatus(test);
        if (reason) reasons.push(`${id} ${reason}`);
        cases[id] = status;
      }
      const ids = Object.keys(cases);
      if (!ids.length) reasons.push("zero matching cases");
      for (const spec of suite.specs) {
        if (ids.length && !ids.some((id) => id.startsWith(`${spec} › `))) reasons.push(`required spec ${spec} ran no case`);
      }
    }
  }
  const statuses = Object.values(cases ?? {});
  const failed = statuses.includes("fail");
  if (record.notRun) return { outcome: "incomplete", reasons: [`not run: ${record.notRun}`], cases };
  if (record.error) return { outcome: "incomplete", reasons: [`observation error: ${record.error}`], cases };
  if (record.timedOut) return { outcome: "fail", reasons: [`deadline: killed after ${suite.deadlineMinutes} min`, ...reasons], cases };
  if (record.signal) return { outcome: "incomplete", reasons: [`cancelled by ${record.signal}`], cases };
  if (reportText === undefined) return { outcome: "incomplete", reasons: ["missing Playwright JSON"], cases };
  if (reasons.length) return { outcome: "incomplete", reasons, cases };
  if ((record.exit === 0) === failed) {
    return { outcome: "incomplete", reasons: [`exit ${record.exit} disagrees with the case results`], cases };
  }
  return { outcome: failed ? "fail" : "pass", reasons: [], cases };
}

/** One packaged-script observation, judged by exit, deadline and its closing line. */
export function scriptObservation(suite, record, logText) {
  if (record.notRun) return { outcome: "incomplete", reasons: [`not run: ${record.notRun}`] };
  if (record.error) return { outcome: "incomplete", reasons: [`observation error: ${record.error}`] };
  if (record.timedOut) return { outcome: "fail", reasons: [`deadline: killed after ${suite.deadlineMinutes} min`] };
  if (record.signal) return { outcome: "incomplete", reasons: [`cancelled by ${record.signal}`] };
  if (!Number.isInteger(record.exit)) return { outcome: "incomplete", reasons: ["no exit status"] };
  if (record.exit !== 0) return { outcome: "fail", reasons: [`exit ${record.exit}`] };
  if (logText === undefined) return { outcome: "incomplete", reasons: ["missing log"] };
  if (logText.includes(suite.passMarker)) return { outcome: "pass", reasons: [] };
  return { outcome: suite.unmarked, reasons: ["exit 0 without the pass line"] };
}

function aggregate(outcomes) {
  if (outcomes.some((outcome) => outcome !== "pass" && outcome !== "fail")) return "incomplete";
  if (outcomes.every((outcome) => outcome === "pass")) return "pass";
  if (outcomes.every((outcome) => outcome === "fail")) return "failure";
  return "flake";
}

const RECORD_KEYS = ["sha", "run", "attempt", "suite", "iteration", "log", "durationMs"];

/**
 * Classify the whole sample. `read(path)` returns an evidence file's text or undefined.
 * Mixed pass/fail is a flake, all failures a consistent failure, and anything not
 * observed cleanly is incomplete. Each count is kept separately.
 */
export function classifySample(plan, records, read) {
  const contract = [];
  if (!plan || !SHA.test(plan.sha ?? "") || plan.rounds !== ROUNDS) contract.push("missing or malformed sample plan");
  const cells = new Map();
  for (const record of Array.isArray(records) ? records : []) {
    const key = `${record?.suite}#${record?.iteration}`;
    if (!RECORD_KEYS.every((name) => record?.[name] !== undefined)) {
      contract.push(`malformed record ${key}`);
      continue;
    }
    if (!SUITES.some((suite) => suite.id === record.suite) || !(record.iteration >= 1 && record.iteration <= ROUNDS)) {
      contract.push(`unplanned record ${key}`);
      continue;
    }
    if (plan && (record.sha !== plan.sha || record.run !== plan.run || record.attempt !== plan.attempt)) {
      contract.push(`record ${key} belongs to ${record.sha}/${record.run}/${record.attempt}`);
    }
    cells.set(key, cells.has(key) ? "duplicate" : record);
  }
  if (!Array.isArray(records)) contract.push("missing observation records");

  const suites = SUITES.map((suite) => {
    const rounds = [];
    for (let iteration = 1; iteration <= ROUNDS; iteration += 1) {
      const record = cells.get(`${suite.id}#${iteration}`);
      if (record === undefined) rounds.push({ iteration, outcome: "incomplete", reasons: ["missing observation"], cases: null });
      else if (record === "duplicate") rounds.push({ iteration, outcome: "incomplete", reasons: ["duplicate observation"], cases: null });
      else {
        const judged = suite.kind === "playwright"
          ? playwrightObservation(suite, record, read(record.results))
          : scriptObservation(suite, record, read(record.log));
        rounds.push({ iteration, durationMs: record.durationMs, exit: record.exit, timedOut: record.timedOut, log: record.log, ...judged });
      }
    }
    const reasons = [];
    let cls = aggregate(rounds.map((round) => round.outcome));
    let cases = [];
    if (suite.kind === "playwright") {
      const selections = rounds.filter((round) => round.cases).map((round) => Object.keys(round.cases).sort().join("\n"));
      if (new Set(selections).size > 1) {
        reasons.push("inconsistent test selection across rounds");
        cls = "incomplete";
      }
      const ids = [...new Set(rounds.flatMap((round) => Object.keys(round.cases ?? {})))].sort();
      cases = ids.map((id) => {
        const statuses = rounds.map((round) => round.cases?.[id] ?? "missing");
        return { id, statuses, class: aggregate(statuses) };
      });
    }
    if (contract.length) cls = "incomplete";
    return { id: suite.id, title: suite.title, class: cls, reasons, rounds, cases, durationMs: rounds.reduce((sum, round) => sum + (round.durationMs ?? 0), 0) };
  });

  const count = (items) => Object.fromEntries(["pass", "flake", "failure", "incomplete"].map((cls) => [cls, items.filter((item) => item.class === cls).length]));
  const counts = { suites: count(suites), cases: count(suites.flatMap((suite) => suite.cases)) };
  return { sha: plan?.sha, run: plan?.run, attempt: plan?.attempt, contract, suites, counts, red: contract.length > 0 || suites.some((suite) => suite.class !== "pass") };
}

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------

const seconds = (ms) => `${Math.round((ms ?? 0) / 1000)}s`;
const LABEL = { pass: "pass", fail: "FAIL", incomplete: "incomplete", missing: "missing", flake: "FLAKE", failure: "FAILURE" };
const cell = (text) => String(text).replace(/\|/gu, "\\|").replace(/\r?\n/gu, " ");

/** The Actions summary: the verdict, separate counts, and the pass/fail matrix. */
export function renderSummary(result, { runUrl, jobSeconds } = {}) {
  const lines = [`## Repeat main journeys · \`${String(result.sha ?? "unknown").slice(0, 12)}\``, ""];
  const run = runUrl ? `[run ${result.run} attempt ${result.attempt}](${runUrl})` : `run ${result.run} attempt ${result.attempt}`;
  lines.push(`${run}: ${ROUNDS} rounds × ${SUITES.length} suites, Playwright retries 0. Evidence artifact \`${EVIDENCE_ARTIFACT}\` (7 days).`, "");
  const { suites, cases } = result.counts;
  lines.push(result.red
    ? `**RED** · suites: ${suites.flake} flake, ${suites.failure} consistent failure, ${suites.incomplete} incomplete, ${suites.pass} pass.`
    : "**GREEN** · every suite passed all three observations: no flake observed in this sample.", "");
  for (const problem of result.contract) lines.push(`- Evidence contract: ${cell(problem)}`);
  if (result.contract.length) lines.push("");
  lines.push("| Class | Suites | Cases |", "| --- | --- | --- |");
  for (const cls of ["pass", "flake", "failure", "incomplete"]) lines.push(`| ${cls} | ${suites[cls]} | ${cases[cls]} |`);
  lines.push("", `| Suite | ${Array.from({ length: ROUNDS }, (_, index) => `Round ${index + 1}`).join(" | ")} | Class | Runtime |`,
    `| --- | ${"--- | ".repeat(ROUNDS)}--- | --- |`);
  for (const suite of result.suites) {
    const rounds = suite.rounds.map((round) => {
      const detail = round.reasons.length ? ` (${round.reasons.slice(0, 2).join("; ")})` : "";
      return cell(`${LABEL[round.outcome]} ${seconds(round.durationMs)}${round.log ? ` \`${round.log}\`` : ""}${detail}`);
    });
    lines.push(`| ${suite.title} | ${rounds.join(" | ")} | ${LABEL[suite.class]}${suite.reasons.length ? ` (${cell(suite.reasons.join("; "))})` : ""} | ${seconds(suite.durationMs)} |`);
    for (const testCase of suite.cases) {
      lines.push(`| ↳ ${cell(testCase.id)} | ${testCase.statuses.map((status) => LABEL[status]).join(" | ")} | ${LABEL[testCase.class]} | |`);
    }
  }
  const loop = result.suites.reduce((sum, suite) => sum + suite.durationMs, 0);
  lines.push("", `Incremental runtime: ${seconds(loop)} in observations${jobSeconds === undefined ? "" : `, ${jobSeconds}s for the repetition job so far`}.`, "");
  return `${lines.join("\n")}\n`;
}

const TOKEN_PATTERNS = [
  [/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/gu, "<redacted-token>"],
  [/\b(authorization\s*[:=]\s*)(?:bearer|token|basic)\s+[^\s"']+/giu, "$1<redacted>"],
  [/\bBearer\s+[A-Za-z0-9._~+/-]{16,}=*/gu, "Bearer <redacted>"],
];

/** Remove token-shaped strings, known secret values and private home paths. */
export function redactText(text, { secrets = [], paths = [] } = {}) {
  let result = text;
  for (const value of secrets.filter((secret) => typeof secret === "string" && secret.length >= 8)) result = result.split(value).join("<redacted>");
  for (const [pattern, replacement] of TOKEN_PATTERNS) result = result.replace(pattern, replacement);
  for (const [path, label] of paths.filter(([path]) => path && path.length > 1).sort((a, b) => b[0].length - a[0].length)) {
    result = result.split(path).join(label);
  }
  return result;
}

function readEvidence(evidence, path) {
  if (typeof path !== "string" || !path) return undefined;
  const absolute = resolve(evidence, path);
  if (relative(evidence, absolute).startsWith("..")) return undefined;
  try {
    return readFileSync(absolute, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return undefined;
    throw error;
  }
}

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT" || error instanceof SyntaxError) return undefined;
    throw error;
  }
}

function textFiles(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter((entry) => entry.isFile() && /\.(?:log|json|txt|md)$/u.test(entry.name))
    .map((entry) => join(entry.parentPath, entry.name));
}

/** Redact every text evidence file in place, then classify and write the summary. */
export function reportSample({ evidence, env = process.env, now = Date.now }) {
  const records = readJson(join(evidence, "observations.json"));
  const homes = [[homedir(), "<runner-home>"]];
  for (const record of Array.isArray(records) ? records : []) if (typeof record?.home === "string") homes.push([record.home, "<observation-home>"]);
  // JSON evidence holds the same paths with escaped separators on Windows.
  const paths = homes.flatMap(([path, label]) => [[path, label], [JSON.stringify(path).slice(1, -1), label]]);
  const redaction = { secrets: [env.GITHUB_TOKEN, env.GH_TOKEN], paths };
  for (const file of textFiles(evidence)) writeFileSync(file, redactText(readFileSync(file, "utf8"), redaction));
  const plan = readJson(join(evidence, "plan.json"));
  const result = classifySample(plan, readJson(join(evidence, "observations.json")), (path) => readEvidence(evidence, path));
  const started = Number(env.REPEAT_JOB_STARTED_AT);
  const runUrl = env.GITHUB_SERVER_URL && env.GITHUB_REPOSITORY && env.GITHUB_RUN_ID
    ? `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}` : undefined;
  const summary = renderSummary(result, { runUrl, jobSeconds: started > 0 ? Math.round(now() / 1000 - started) : undefined });
  mkdirSync(evidence, { recursive: true });
  writeJson(join(evidence, "classification.json"), result);
  writeFileSync(join(evidence, "summary.md"), summary);
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, summary);
  return result;
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function option(args, name) {
  const index = args.indexOf(name);
  const value = index === -1 ? undefined : args[index + 1];
  if (!value || value.startsWith("--")) fail(`${name} is required`);
  return value;
}

function minutes(args, name) {
  const value = Number(option(args, name));
  if (!Number.isInteger(value) || value <= 0) fail(`${name} must be a positive whole number of minutes`);
  return value;
}

async function main([command, ...args]) {
  if (command === "plan") {
    const request = planRequest(process.env);
    const history = await samplingHistory(actionsReader({ repository: request.repository, token: process.env.GH_TOKEN }), request);
    const sample = !history.sampled;
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `sample=${sample}\nsha=${request.sha}\nattempt=${request.attempt}\n`);
    const note = sample
      ? `Sampling ${request.sha}: no earlier scheduled attempt entered repetition (${history.considered} attempts read).`
      : `Skipping ${request.sha}: already sampled in ${history.entered.map(({ run, attempt }) => `run ${run} attempt ${attempt}`).join(", ")}.`;
    console.log(note);
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `## Repeat main journeys plan\n\n${note}\n`);
    return 0;
  }
  if (command === "run") {
    requireProcessGroups();
    const evidence = resolve(option(args, "--evidence"));
    const jobMinutes = minutes(args, "--job-minutes");
    const reserveMinutes = minutes(args, "--reserve-minutes");
    const started = Number(process.env.REPEAT_JOB_STARTED_AT);
    if (!(started > 0)) fail("REPEAT_JOB_STARTED_AT is required");
    if (!process.env.RUNNER_TEMP) fail("RUNNER_TEMP is required");
    const head = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    const identity = sampleIdentity(process.env, head);
    await runSample({ evidence, identity, tempRoot: process.env.RUNNER_TEMP, budgetEndsAt: started * 1000 + (jobMinutes - reserveMinutes) * MINUTE });
    return 0;
  }
  if (command === "report") {
    const result = reportSample({ evidence: resolve(option(args, "--evidence")) });
    if (result.red) console.error(`::error::Repeat main journeys is red: ${JSON.stringify(result.counts.suites)}`);
    return result.red ? 1 : 0;
  }
  fail("Usage: node scripts/repeat-main-journeys.mjs plan | run --evidence <dir> --job-minutes <n> --reserve-minutes <n> | report --evidence <dir>");
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  }, (error) => {
    console.error(`::error::${error.message}`);
    process.exitCode = 1;
  });
}
