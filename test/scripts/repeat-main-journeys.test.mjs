import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import test from "node:test";
import {
  actionsReader, attemptEnteredRepetition, requireProcessGroups, classifySample, EVIDENCE_ARTIFACT, executeObservation, listPages, observationCommand, planRequest,
  playwrightObservation, redactText, renderSummary, REPEAT_JOB, reportSample, ROUNDS, runSample, sampleIdentity,
  samplingHistory, scriptObservation, START_MARKER, SUITES, WORKFLOW_PATH,
} from "../../scripts/repeat-main-journeys.mjs";

const REPOSITORY = "ken-jo/ave";
const SHA = "a".repeat(40);
const OLD_SHA = "b".repeat(40);
const PACKAGE = JSON.parse(await readFile(new URL("../../package.json", import.meta.url), "utf8"));
const suite = (id) => SUITES.find((entry) => entry.id === id);

const SCHEDULE = Object.freeze({
  GITHUB_EVENT_NAME: "schedule", GITHUB_REF: "refs/heads/main", GITHUB_SHA: SHA, GITHUB_REPOSITORY: REPOSITORY,
  GITHUB_WORKFLOW_REF: `${REPOSITORY}/${WORKFLOW_PATH}@refs/heads/main`, GITHUB_RUN_ID: "900", GITHUB_RUN_ATTEMPT: "1",
});

// ---------------------------------------------------------------------------
// Actions history fixture: GET only, filtered like the REST API.
// ---------------------------------------------------------------------------

function run(id, overrides = {}) {
  return {
    id, run_attempt: 1, status: "completed", conclusion: "success", path: WORKFLOW_PATH, head_sha: SHA, head_branch: "main",
    event: "schedule", repository: { full_name: REPOSITORY }, head_repository: { full_name: REPOSITORY }, ...overrides,
  };
}

const planner = (id = 1) => ({ id, name: "Plan the main sample", status: "completed", conclusion: "success", steps: [] });
const repeat = (id, marker, { conclusion = "failure", status = "completed", attempt = 1 } = {}) => ({
  id, name: REPEAT_JOB, status, conclusion, run_attempt: attempt,
  steps: marker === undefined ? [] : [
    { name: "Set up job", status: "completed", conclusion: "success" },
    { name: START_MARKER, status: marker.status ?? "completed", conclusion: marker.conclusion },
  ],
});

function history({ runs: listed = [], jobs = {}, mutate, current = true } = {}) {
  // The API lists this very run (900) alongside earlier ones unless a test says otherwise.
  const runs = current && !listed.some(({ id }) => id === 900) ? [...listed, run(900, { status: "in_progress", conclusion: null })] : listed;
  const calls = [];
  async function transport(url, request) {
    assert.equal(request.method, "GET", "External write methods are unavailable");
    assert.equal(url.origin, "https://api.github.com");
    calls.push(`${url.pathname}${url.search}`);
    const page = Number(url.searchParams.get("page"));
    const size = Number(url.searchParams.get("per_page"));
    const respond = (key, list) => {
      const body = { total_count: list.length, [key]: list.slice((page - 1) * size, page * size) };
      mutate?.(body, page, key);
      return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    };
    const path = url.pathname.replace(`/repos/${REPOSITORY}/`, "");
    if (path === "actions/workflows/repeat-main-journeys.yml/runs") {
      assert.equal(url.searchParams.get("event"), "schedule");
      assert.equal(url.searchParams.get("branch"), "main");
      return respond("workflow_runs", runs.filter((entry) => entry.head_sha === url.searchParams.get("head_sha")));
    }
    const match = /^actions\/runs\/(\d+)\/attempts\/(\d+)\/jobs$/u.exec(path);
    if (match) {
      const list = jobs[`${match[1]}/${match[2]}`];
      if (!list) return new Response("not found", { status: 404 });
      return respond("jobs", list);
    }
    return new Response("not found", { status: 404 });
  }
  return { reader: actionsReader({ repository: REPOSITORY, token: "fixture-read", transport }), transport, calls };
}

const request = (overrides = {}) => planRequest({ ...SCHEDULE, ...overrides });

test("accepts only the scheduled exact main SHA of this workflow", () => {
  assert.deepEqual({ ...request() }, { repository: REPOSITORY, sha: SHA, runId: 900, attempt: 1 });
  for (const [env, pattern] of [
    [{ GITHUB_EVENT_NAME: "workflow_dispatch" }, /Only the scheduled event/u],
    [{ GITHUB_EVENT_NAME: "push" }, /Only the scheduled event/u],
    [{ GITHUB_REF: "refs/heads/feature" }, /refs\/heads\/main/u],
    [{ GITHUB_SHA: "main" }, /exact main SHA/u],
    [{ GITHUB_WORKFLOW_REF: `${REPOSITORY}/.github/workflows/ci.yml@refs/heads/main` }, /workflow ref/u],
    [{ GITHUB_RUN_ATTEMPT: "0" }, /run identity/u],
  ]) assert.throws(() => request(env), pattern);
});

test("the fixture and the reader expose no write method", async () => {
  const { reader, transport } = history();
  for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
    await assert.rejects(transport(new URL(`https://api.github.com/repos/${REPOSITORY}/issues`), { method }), /write methods are unavailable/u);
  }
  assert.deepEqual(Object.keys(reader), ["get"]);
  await assert.rejects(reader.get("https://example.com/x"), /Invalid GitHub API path/u);
});

test("first run on a SHA samples it, and its own attempt does not count", async () => {
  const { reader, calls } = history({ runs: [run(900, { status: "in_progress", conclusion: null })] });
  assert.deepEqual(await samplingHistory(reader, request()), { sampled: false, entered: [], considered: 0 });
  assert.equal(calls.length, 1);
});

test("main moved: an earlier SHA's sample does not cover the new SHA", async () => {
  const runs = [run(800, { head_sha: OLD_SHA }), run(900, { status: "in_progress" })];
  const { reader } = history({ runs, jobs: { "800/1": [planner(), repeat(2, { conclusion: "success" }, { conclusion: "success" })] } });
  assert.equal((await samplingHistory(reader, request())).sampled, false);
  const unchanged = history({ runs: [run(800, { head_sha: OLD_SHA }), run(900, { head_sha: OLD_SHA, status: "in_progress" })], jobs: { "800/1": [planner(), repeat(2, { conclusion: "success" })] } });
  assert.equal((await samplingHistory(unchanged.reader, request({ GITHUB_SHA: OLD_SHA }))).sampled, true);
});

test("main unchanged: a sampled run skips even when its observations failed", async () => {
  const runs = [run(800, { conclusion: "failure" }), run(900, { status: "in_progress" })];
  const { reader } = history({ runs, jobs: { "800/1": [planner(), repeat(2, { conclusion: "success" }, { conclusion: "failure" })] } });
  assert.deepEqual(await samplingHistory(reader, request()), { sampled: true, entered: [{ run: 800, attempt: 1 }], considered: 1 });
});

test("planner-only, skipped and pre-repetition failures leave the SHA eligible", async () => {
  const runs = [run(700, { conclusion: "failure" }), run(710, { conclusion: "cancelled" }), run(720), run(730, { conclusion: "failure" })];
  const jobs = {
    // The planner failed, so the repetition job never appeared.
    "700/1": [{ ...planner(), conclusion: "failure" }],
    // Cancelled while packaging: the marker is skipped.
    "710/1": [planner(), repeat(2, { conclusion: "skipped" }, { conclusion: "cancelled" })],
    // Skipped repetition job with no steps.
    "720/1": [planner(), repeat(3, undefined, { conclusion: "skipped" })],
    // Setup failed before the marker was listed at all.
    "730/1": [planner(), { ...repeat(4, undefined), steps: [{ name: "Set up job", status: "completed", conclusion: "failure" }] }],
  };
  const { reader } = history({ runs, jobs });
  assert.deepEqual(await samplingHistory(reader, request()), { sampled: false, entered: [], considered: 4 });
});

test("reads every attempt of earlier runs and this run's earlier attempts", async () => {
  const runs = [run(800, { run_attempt: 2, conclusion: "failure" })];
  const jobs = {
    "800/1": [planner(), repeat(2, { conclusion: "success" }, { attempt: 1 })],
    "800/2": [planner(), repeat(3, { conclusion: "skipped" }, { attempt: 2, conclusion: "failure" })],
  };
  const prior = history({ runs, jobs });
  assert.deepEqual((await samplingHistory(prior.reader, request())).entered, [{ run: 800, attempt: 1 }]);
  assert.ok(prior.calls.some((call) => call.startsWith(`/repos/${REPOSITORY}/actions/runs/800/attempts/2/jobs`)));

  // Re-running all jobs of a run that already sampled must not sample again.
  const rerun = history({
    runs: [run(900, { run_attempt: 2, status: "in_progress" })],
    jobs: { "900/1": [planner(), repeat(2, { conclusion: "success" }, { attempt: 1 })] },
  });
  assert.equal((await samplingHistory(rerun.reader, request({ GITHUB_RUN_ATTEMPT: "2" }))).sampled, true);
  assert.ok(!rerun.calls.some((call) => call.includes("/attempts/2/")));
});

test("stops reading attempts once a successful marker settles the SHA", async () => {
  const runs = [run(800, { run_attempt: 3 }), run(810)];
  const jobs = {
    "800/3": [planner(), repeat(2, { conclusion: "success" }, { attempt: 3 })],
    "800/2": [planner(), repeat(3, { conclusion: "success" }, { attempt: 2 })],
    "800/1": [planner()],
    "810/1": [planner()],
  };
  const { reader, calls } = history({ runs, jobs });
  assert.deepEqual(await samplingHistory(reader, request()), { sampled: true, entered: [{ run: 800, attempt: 3 }], considered: 1 });
  const jobReads = calls.filter((call) => call.includes("/jobs"));
  assert.deepEqual(jobReads.map((call) => call.split("?")[0]), [`/repos/${REPOSITORY}/actions/runs/800/attempts/3/jobs`]);
  assert.equal(calls.length, 2);
});

test("pages through history and finds a sample beyond the first page", async () => {
  const runs = Array.from({ length: 150 }, (_, index) => run(1000 + index));
  const jobs = Object.fromEntries(runs.map(({ id }) => [`${id}/1`, [planner()]]));
  jobs["1149/1"] = [planner(), repeat(2, { conclusion: "success" })];
  const { reader, calls } = history({ runs, jobs });
  assert.deepEqual((await samplingHistory(reader, request())).entered, [{ run: 1149, attempt: 1 }]);
  assert.equal(calls.filter((call) => call.includes("/runs?")).length, 2);
});

test("ambiguous history reads fail instead of launching an untracked sample", async () => {
  const many = Array.from({ length: 150 }, (_, index) => run(1000 + index));
  const cases = [
    ["a race adds a run between pages", { runs: many, mutate: (body, page) => { if (page === 2) body.total_count += 1; } }, /total changed/u],
    ["a page repeats a run", { runs: many, mutate: (body, page) => { if (page === 2) body.workflow_runs[0] = many[0]; } }, /Duplicate workflow_runs/u],
    ["a short read", { runs: [run(800)], mutate: (body) => { body.total_count += 1; } }, /Read 2 of 3/u],
    ["an unbounded history", { runs: Array.from({ length: 1001 }, (_, index) => run(2000 + index)) }, /More than 10 pages/u],
    ["a malformed page", { runs: [run(800)], mutate: (body) => { body.workflow_runs = null; } }, /Malformed workflow_runs/u],
    ["a foreign run under the exact query", { runs: [run(800, { event: "workflow_dispatch" })] }, /does not match/u],
    ["a sibling run still in progress", { runs: [run(800, { status: "queued" })] }, /is queued/u],
    ["an unreadable attempt", { runs: [run(800)] }, /returned 404/u],
    ["two repetition jobs", { runs: [run(800)], jobs: { "800/1": [repeat(2, { conclusion: "success" }), repeat(3, { conclusion: "success" })] } }, /has 2/u],
    ["an unfinished marker", { runs: [run(800)], jobs: { "800/1": [repeat(2, { status: "in_progress", conclusion: null })] } }, /start marker is in_progress/u],
    ["an unknown marker conclusion", { runs: [run(800)], jobs: { "800/1": [repeat(2, { conclusion: "neutral" })] } }, /conclusion neutral/u],
    ["a job from another attempt", { runs: [run(800)], jobs: { "800/1": [repeat(2, { conclusion: "success" }, { attempt: 2 })] } }, /from attempt 2/u],
    ["a job with no attempt", { runs: [run(800)], jobs: { "800/1": [{ ...repeat(2, { conclusion: "success" }), run_attempt: undefined }] } }, /from attempt undefined/u],
    ["a list lagging behind this run", { runs: [run(800)], current: false, jobs: { "800/1": [repeat(2, { conclusion: "success" })] } }, /holds this run 900 0 times/u],
  ];
  for (const [name, fixture, pattern] of cases) {
    const { reader } = history(fixture);
    await assert.rejects(samplingHistory(reader, request()), pattern, name);
  }
  const unavailable = actionsReader({ repository: REPOSITORY, transport: async () => new Response("boom", { status: 500 }) });
  await assert.rejects(listPages(unavailable, "actions/runs", "workflow_runs"), /returned 500/u);
});

test("a marker that failed or was skipped is not a sample; success is", () => {
  const where = { run: 1, attempt: 1 };
  assert.equal(attemptEnteredRepetition([repeat(2, { conclusion: "success" })], where), true);
  for (const conclusion of ["skipped", "failure", "cancelled"]) {
    assert.equal(attemptEnteredRepetition([repeat(2, { conclusion })], where), false);
  }
  assert.equal(attemptEnteredRepetition([planner()], where), false);
  assert.throws(() => attemptEnteredRepetition([{ ...repeat(2, { conclusion: "success" }), steps: undefined }], where), /no step list/u);
});

// ---------------------------------------------------------------------------
// Loop
// ---------------------------------------------------------------------------

test("plans four suites with zero-retry Playwright and the existing packaged commands", () => {
  assert.deepEqual(SUITES.map(({ id }) => id), ["approval-ui", "packaged-smoke", "escape-gate", "main-journeys"]);
  assert.equal(ROUNDS, 3);
  for (const entry of SUITES.filter(({ kind }) => kind === "playwright")) {
    const argv = observationCommand(entry, "/evidence/round-1/x").map((arg) => arg.split(sep).join("/"));
    assert.deepEqual(argv.slice(0, 4), ["xvfb-run", "-a", "-s", "-screen 0 1600x1000x24"]);
    assert.deepEqual(argv.slice(4, 7), ["bun", "run", "test:ui-e2e"]);
    assert.deepEqual(argv.slice(7, 7 + entry.specs.length), entry.specs);
    assert.equal(argv.filter((arg) => arg.startsWith("--retries")).join(), "--retries=0");
    assert.ok(argv.includes("--reporter=list,json"));
    assert.ok(argv.includes("--output=/evidence/round-1/x/cases"));
  }
  assert.match(PACKAGE.scripts["test:ui-e2e"], /--project=background/u);
  assert.equal(PACKAGE.scripts["test:packaged-smoke"], "node scripts/smoke-packaged-app.mjs --target current");
  const smoke = observationCommand(suite("packaged-smoke"), "/e");
  assert.deepEqual(smoke.slice(0, 4), ["dbus-run-session", "--", "bash", "-euo"]);
  assert.match(smoke[6], /gnome-keyring-daemon --unlock --components=secrets/u);
  assert.match(smoke[6], /exec xvfb-run -a "\$@"/u);
  assert.deepEqual(smoke.slice(-3), ["bun", "run", "test:packaged-smoke"]);
  assert.deepEqual(observationCommand(suite("escape-gate"), "/e").slice(-4), ["node", "scripts/packaged-escape-gate.mjs", "--target", "linux"]);
});

const IDENTITY = Object.freeze({ sha: SHA, run: 900, attempt: 1 });

async function scratch(t) {
  const dir = await mkdtemp(join(tmpdir(), "repeat-main-journeys-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test("checks the checked-out tree against the planned SHA", () => {
  const env = { SAMPLE_SHA: SHA, GITHUB_SHA: SHA, GITHUB_RUN_ID: "900", GITHUB_RUN_ATTEMPT: "1" };
  assert.deepEqual({ ...sampleIdentity(env, SHA) }, IDENTITY);
  assert.throws(() => sampleIdentity(env, OLD_SHA), /not the planned/u);
  assert.throws(() => sampleIdentity({ ...env, GITHUB_SHA: OLD_SHA }, SHA), /not the planned/u);
});

test("runs 3 x 4 serial observations, each in fresh state, and records every one", async (t) => {
  const dir = await scratch(t);
  const evidence = join(dir, "evidence");
  const calls = [];
  const records = await runSample({
    evidence, identity: IDENTITY, tempRoot: dir, budgetEndsAt: Number.MAX_SAFE_INTEGER, cwd: dir,
    env: { PATH: "/usr/bin", GITHUB_TOKEN: "ghs_secretsecretsecretsecret", GH_TOKEN: "x", HOME: "/home/runner" },
    execute: async (argv, options) => {
      calls.push({ argv, ...options });
      await writeFile(options.log, "ok\n");
      return { exit: 0, signal: null, timedOut: false, durationMs: 1000 };
    },
  });
  assert.equal(records.length, 12);
  assert.deepEqual(records.map(({ iteration, suite: id }) => `${iteration}:${id}`), [1, 2, 3].flatMap((round) => SUITES.map(({ id }) => `${round}:${id}`)));
  for (const key of ["HOME", "AVE_HOME", "TMPDIR"]) assert.equal(new Set(calls.map(({ env }) => env[key])).size, 12, key);
  for (const call of calls) {
    assert.equal(call.env.GITHUB_TOKEN, undefined);
    assert.equal(call.env.GH_TOKEN, undefined);
    assert.equal(call.env.AVE_E2E_OS_FOCUS, "0");
    assert.equal(call.env.AVE_HOME, join(call.env.HOME, ".ave"));
    assert.ok(call.env.HOME.startsWith(dir));
  }
  const pw = calls.filter(({ env }) => env.PLAYWRIGHT_JSON_OUTPUT_NAME);
  assert.equal(pw.length, 6);
  assert.equal(new Set(pw.map(({ env }) => env.PLAYWRIGHT_JSON_OUTPUT_NAME)).size, 6);
  assert.deepEqual(calls.map(({ deadlineMs }) => deadlineMs / 60_000).slice(0, 4), [5, 3, 4, 5]);
  const [first] = records;
  assert.deepEqual(Object.keys(first).sort(), ["attempt", "durationMs", "exit", "home", "iteration", "log", "results", "run", "sha", "signal", "suite", "timedOut"]);
  assert.equal(first.log, "round-1/approval-ui/output.log");
  assert.equal(first.results, "round-1/approval-ui/results.json");
  assert.deepEqual(JSON.parse(await readFile(join(evidence, "observations.json"), "utf8")), records);
  const plan = JSON.parse(await readFile(join(evidence, "plan.json"), "utf8"));
  assert.equal(plan.sha, SHA);
  assert.equal(plan.rounds, 3);
});

test("keeps observation temp paths no deeper than the background UI job's", async (t) => {
  const dir = await scratch(t);
  const temps = [];
  await runSample({
    evidence: join(dir, "evidence"), identity: IDENTITY, tempRoot: dir, cwd: dir, env: {}, budgetEndsAt: Number.MAX_SAFE_INTEGER,
    execute: async (_argv, { log, env }) => {
      temps.push(env.TMPDIR);
      await writeFile(log, "");
      return { exit: 0, signal: null, timedOut: false, durationMs: 1 };
    },
  });
  // ci.yml background-ui: mktemp -d "$RUNNER_TEMP/background-ui-home.XXXXXX" with tmp/ inside.
  const precedent = "/background-ui-home.XXXXXX/tmp".length;
  for (const temp of temps) {
    assert.ok(temp.startsWith(join(dir, "rmj-")), temp);
    assert.ok(temp.length - dir.length <= precedent, temp);
  }
});

test("the loop refuses Windows with a clear Linux-only error instead of waiting", () => {
  assert.throws(() => requireProcessGroups("win32"), /Linux-only: observations need POSIX process groups/u);
  for (const platform of ["linux", "darwin"]) assert.doesNotThrow(() => requireProcessGroups(platform));
  if (process.platform === "win32") {
    assert.throws(() => executeObservation([process.execPath, "-e", ""], { cwd: ".", env: {}, log: "unused.log", deadlineMs: 1 }), /Linux-only/u);
  }
});

const POSIX_PROCESS_GROUPS = { skip: process.platform === "win32" && "requires POSIX process groups (the loop is Linux-only)" };

test("a real observation records its exit, and a deadline kills its process group", POSIX_PROCESS_GROUPS, async (t) => {
  const dir = await scratch(t);
  const env = { PATH: process.env.PATH };
  const clean = await executeObservation([process.execPath, "-e", "console.log('observed'); process.exit(3)"], { cwd: dir, env, log: join(dir, "clean.log"), deadlineMs: 30_000 });
  assert.equal(clean.exit, 3);
  assert.equal(clean.timedOut, false);
  assert.ok(Number.isFinite(clean.durationMs));
  assert.equal(await readFile(join(dir, "clean.log"), "utf8"), "observed\n");
  const started = Date.now();
  const sleeper = await executeObservation([process.execPath, "-e", "setInterval(() => {}, 1000)"], { cwd: dir, env, log: join(dir, "sleep.log"), deadlineMs: 200 });
  assert.equal(sleeper.timedOut, true);
  assert.equal(sleeper.signal, "SIGTERM");
  assert.ok(Date.now() - started < 5_000);
  assert.equal(sleeper.killedBy, "deadline");
  assert.equal(clean.killedBy, undefined);

  // The leader exits at once and leaves a grandchild behind; the group sweep must end it.
  const grandchild = "const c = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' }); console.log(c.pid); process.exit(0)";
  const orphaned = await executeObservation([process.execPath, "-e", grandchild], { cwd: dir, env, log: join(dir, "grandchild.log"), deadlineMs: 30_000 });
  assert.equal(orphaned.exit, 0);
  assert.equal(orphaned.timedOut, false);
  const pid = Number((await readFile(join(dir, "grandchild.log"), "utf8")).trim());
  assert.ok(Number.isSafeInteger(pid) && pid > 0);
  const alive = () => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      assert.equal(error.code, "ESRCH");
      return false;
    }
  };
  const until = Date.now() + 5_000;
  while (alive() && Date.now() < until) await new Promise((resolveWait) => setTimeout(resolveWait, 50));
  const survived = alive();
  if (survived) process.kill(pid, "SIGKILL");
  assert.equal(survived, false, "the grandchild outlived its observation");
  const missing = await executeObservation(["/nonexistent/repeat-main-journeys-binary"], { cwd: dir, env, log: join(dir, "missing.log"), deadlineMs: 1_000 });
  assert.equal(missing.exit, null);
  assert.match(missing.error, /ENOENT/u);
});

test("a signaller that throws rejects the observation once and leaves no timer pending", POSIX_PROCESS_GROUPS, async (t) => {
  const dir = await scratch(t);
  const env = { PATH: process.env.PATH };
  const timers = () => process.getActiveResourcesInfo().filter((name) => name === "Timeout").length;
  const eperm = () => Object.assign(new Error("kill EPERM"), { code: "EPERM" });

  // The deadline timer's SIGTERM throws: the promise rejects instead of hanging.
  const signalled = [];
  const baseline = timers();
  const deadline = executeObservation([process.execPath, "-e", "setInterval(() => {}, 1000)"], {
    cwd: dir, env, log: join(dir, "eperm-deadline.log"), deadlineMs: 100,
    signal: (pid, name) => {
      signalled.push([pid, name]);
      throw eperm();
    },
  });
  try {
    await assert.rejects(deadline, { code: "EPERM" });
    assert.deepEqual(signalled.map(([, name]) => name), ["SIGTERM"]);
    assert.equal(timers(), baseline, "a deadline or kill timer is still pending");
  } finally {
    // The injected signaller never killed the sleeper; end it here.
    process.kill(-signalled[0][0], "SIGKILL");
  }
  // Its later exit must not settle the promise a second time.
  await new Promise((resolveWait) => setTimeout(resolveWait, 200));
  assert.deepEqual(signalled.map(([, name]) => name), ["SIGTERM"]);

  // The exit handler's sweep throws: the promise rejects and the 30 s deadline is cleared.
  const before = timers();
  await assert.rejects(executeObservation([process.execPath, "-e", "process.exit(0)"], {
    cwd: dir, env, log: join(dir, "eperm-sweep.log"), deadlineMs: 30_000,
    signal: () => {
      throw eperm();
    },
  }), { code: "EPERM" });
  assert.equal(timers(), before, "the deadline timer is still pending");
});

test("an observation whose harness throws is recorded as incomplete", async (t) => {
  const dir = await scratch(t);
  const records = await runSample({
    evidence: join(dir, "evidence"), identity: IDENTITY, tempRoot: dir, cwd: dir, env: {}, budgetEndsAt: Number.MAX_SAFE_INTEGER,
    execute: async (_argv, { log }) => {
      await writeFile(log, "");
      if (log.split(/[\\/]/u).includes("escape-gate")) throw Object.assign(new Error("kill EPERM"), { code: "EPERM" });
      return { exit: 0, signal: null, timedOut: false, durationMs: 1 };
    },
  });
  assert.equal(records.length, 12);
  const gate = records.filter(({ suite: id }) => id === "escape-gate");
  assert.ok(gate.every((record) => record.error === "kill EPERM" && record.exit === null));
  assert.deepEqual(scriptObservation(suite("escape-gate"), gate[0], undefined), { outcome: "incomplete", reasons: ["observation error: kill EPERM"] });
});

test("records observations the job budget cannot hold as not run", async (t) => {
  const dir = await scratch(t);
  let clock = 0;
  const records = await runSample({
    evidence: join(dir, "evidence"), identity: IDENTITY, tempRoot: dir, cwd: dir, env: {}, now: () => clock,
    budgetEndsAt: 30 * 60_000,
    execute: async (_argv, { log, deadlineMs }) => {
      clock += deadlineMs;
      await writeFile(log, "");
      return { exit: 1, signal: null, timedOut: true, durationMs: deadlineMs };
    },
  });
  assert.equal(records.length, 12);
  const notRun = records.filter((record) => record.notRun);
  assert.ok(notRun.length > 0);
  assert.ok(notRun.every((record) => record.iteration >= 2));
});

// ---------------------------------------------------------------------------
// Classification
// ---------------------------------------------------------------------------

function report(cases, { errors = [] } = {}) {
  const files = [...new Set(cases.map(({ file }) => file))];
  const testStatus = { passed: "expected", failed: "unexpected", timedOut: "unexpected", skipped: "skipped" };
  return JSON.stringify({
    errors,
    suites: files.map((file) => ({
      title: file, file, suites: [],
      specs: cases.filter((entry) => entry.file === file).map(({ title, status, results = 1, project = "background" }) => ({
        title, file, tests: [{ projectName: project, status: testStatus[status], results: Array.from({ length: results }, () => ({ status })) }],
      })),
    })),
  });
}

const APPROVAL_CASES = (status = "passed") => [
  { file: "ui/approval-dialog.spec.ts", title: "approval dock floats", status },
  { file: "ui/background-focus.spec.ts", title: "background keyboard input", status: "passed" },
];
const JOURNEY_CASES = () => [
  { file: "ui/app-launch.spec.ts", title: "app launches", status: "passed" },
  { file: "ui/tainted-project-read.spec.ts", title: "an explain-the-repo turn", status: "passed" },
];

/** A complete sample in memory. `override(suiteId, iteration)` may replace a record or its files. */
function sample(override = () => ({})) {
  const files = new Map();
  const records = [];
  for (let iteration = 1; iteration <= ROUNDS; iteration += 1) {
    for (const entry of SUITES) {
      const log = `round-${iteration}/${entry.id}/output.log`;
      const results = entry.kind === "playwright" ? `round-${iteration}/${entry.id}/results.json` : undefined;
      const record = { ...IDENTITY, suite: entry.id, iteration, log, ...(results ? { results } : {}), exit: 0, signal: null, timedOut: false, durationMs: 2000 };
      files.set(log, entry.passMarker ? `${entry.passMarker}/x\n` : "list output\n");
      if (results) files.set(results, report(entry.id === "approval-ui" ? APPROVAL_CASES() : JOURNEY_CASES()));
      const change = override(entry.id, iteration) ?? {};
      if (change.files) for (const [key, value] of Object.entries(change.files(record))) files.set(key, value);
      records.push(...(change.records ?? [{ ...record, ...change.record }]));
    }
  }
  const plan = { ...IDENTITY, rounds: ROUNDS };
  return { result: classifySample(plan, records, (path) => files.get(path)), files, records, plan };
}

test("three passes of every suite are green: no flake observed in this sample", () => {
  const { result } = sample();
  assert.equal(result.red, false);
  assert.deepEqual(result.counts.suites, { pass: 4, flake: 0, failure: 0, incomplete: 0 });
  assert.deepEqual(result.counts.cases, { pass: 4, flake: 0, failure: 0, incomplete: 0 });
  assert.match(renderSummary(result), /GREEN.*no flake observed in this sample/u);
});

test("mixed pass and fail is a flake, all failures a consistent failure, each counted separately", () => {
  const { result } = sample((id, iteration) => {
    if (id === "approval-ui" && iteration === 2) {
      return { record: { exit: 1 }, files: ({ results }) => ({ [results]: report(APPROVAL_CASES("failed")) }) };
    }
    if (id === "escape-gate") return { record: { exit: 1 } };
    return {};
  });
  const classes = Object.fromEntries(result.suites.map(({ id, class: cls }) => [id, cls]));
  assert.deepEqual(classes, { "approval-ui": "flake", "packaged-smoke": "pass", "escape-gate": "failure", "main-journeys": "pass" });
  assert.deepEqual(result.counts.suites, { pass: 2, flake: 1, failure: 1, incomplete: 0 });
  const approval = result.suites.find(({ id }) => id === "approval-ui");
  assert.deepEqual(approval.cases.map(({ class: cls }) => cls), ["flake", "pass"]);
  assert.deepEqual(approval.cases[0].statuses, ["pass", "fail", "pass"]);
  assert.equal(result.red, true);
  const summary = renderSummary(result, { runUrl: "https://github.com/ken-jo/ave/actions/runs/900", jobSeconds: 1800 });
  assert.match(summary, /RED.*1 flake, 1 consistent failure, 0 incomplete, 2 pass/u);
  assert.match(summary, /\| Approval UI E2E \| pass 2s `round-1\/approval-ui\/output.log` \| FAIL 2s/u);
  assert.match(summary, /\| ↳ ui\/approval-dialog.spec.ts › approval dock floats \| pass \| FAIL \| pass \| FLAKE/u);
  assert.match(summary, /\[run 900 attempt 1\]\(https:\/\/github.com\/ken-jo\/ave\/actions\/runs\/900\)/u);
  assert.match(summary, /Incremental runtime: 24s in observations, 1800s/u);
  assert.match(summary, new RegExp(EVIDENCE_ARTIFACT, "u"));
});

test("missing, retried, skipped, unplanned and zero-match results are incomplete", () => {
  const expectations = [
    ["missing JSON", ({ results }) => ({ [results]: undefined }), /missing Playwright JSON/u],
    ["malformed JSON", ({ results }) => ({ [results]: "{" }), /malformed Playwright JSON/u],
    ["a retried case", ({ results }) => ({ [results]: report([{ ...APPROVAL_CASES()[0], results: 2 }, APPROVAL_CASES()[1]]) }), /2 results with retries disabled/u],
    ["a skipped case", ({ results }) => ({ [results]: report([{ ...APPROVAL_CASES()[0], status: "skipped" }, APPROVAL_CASES()[1]]) }), /was skipped/u],
    ["zero matches", ({ results }) => ({ [results]: report([]) }), /zero matching cases/u],
    ["a required spec with no case", ({ results }) => ({ [results]: report([APPROVAL_CASES()[0]]) }), /required spec ui\/background-focus.spec.ts ran no case/u],
    ["an unplanned case", ({ results }) => ({ [results]: report([...APPROVAL_CASES(), { file: "ui/other.spec.ts", title: "x", status: "passed" }]) }), /unplanned case/u],
    ["a duplicate case", ({ results }) => ({ [results]: report([...APPROVAL_CASES(), APPROVAL_CASES()[0]]) }), /duplicate case/u],
    ["another project", ({ results }) => ({ [results]: report([{ ...APPROVAL_CASES()[0], project: "os-focus" }, APPROVAL_CASES()[1]]) }), /project os-focus/u],
    ["top-level errors", ({ results }) => ({ [results]: report(APPROVAL_CASES(), { errors: [{ message: "x" }] }) }), /top-level errors/u],
  ];
  for (const [name, files, reason] of expectations) {
    const { result } = sample((id, iteration) => (id === "approval-ui" && iteration === 3 ? { files } : {}));
    const approval = result.suites.find(({ id }) => id === "approval-ui");
    assert.equal(approval.class, "incomplete", name);
    assert.equal(approval.rounds[2].outcome, "incomplete", name);
    assert.match(approval.rounds[2].reasons.join("; "), reason, name);
    assert.equal(result.counts.suites.incomplete, 1, name);
    assert.equal(result.red, true, name);
  }
});

test("a journey spec that registers no case on this platform is incomplete, never a pass", () => {
  const { result } = sample((id) => (id === "main-journeys"
    ? { files: ({ results }) => ({ [results]: report([JOURNEY_CASES()[0]]) }) } : {}));
  const journeys = result.suites.find(({ id }) => id === "main-journeys");
  assert.equal(journeys.class, "incomplete");
  assert.ok(journeys.rounds.every(({ reasons }) => reasons.includes("required spec ui/tainted-project-read.spec.ts ran no case")));
});

test("exit status that disagrees with case results and inconsistent selection are incomplete", () => {
  const disagree = sample((id, iteration) => (id === "main-journeys" && iteration === 1 ? { record: { exit: 1 } } : {}));
  assert.match(disagree.result.suites.find(({ id }) => id === "main-journeys").rounds[0].reasons[0], /exit 1 disagrees/u);
  const passingExit = sample((id, iteration) => (id === "approval-ui" && iteration === 1
    ? { files: ({ results }) => ({ [results]: report(APPROVAL_CASES("failed")) }) } : {}));
  assert.equal(passingExit.result.suites[0].rounds[0].outcome, "incomplete");

  const selection = sample((id, iteration) => (id === "approval-ui" && iteration === 2
    ? { files: ({ results }) => ({ [results]: report([...APPROVAL_CASES(), { file: "ui/approval-dialog.spec.ts", title: "new case", status: "passed" }]) }) } : {}));
  const approval = selection.result.suites[0];
  assert.equal(approval.class, "incomplete");
  assert.deepEqual(approval.reasons, ["inconsistent test selection across rounds"]);
  assert.equal(approval.cases.find(({ id }) => id.endsWith("new case")).class, "incomplete");
});

test("missing, duplicate and foreign records are incomplete evidence", () => {
  const missing = sample((id, iteration) => (id === "packaged-smoke" && iteration === 2 ? { records: [] } : {}));
  assert.equal(missing.result.suites[1].class, "incomplete");
  assert.deepEqual(missing.result.suites[1].rounds[1].reasons, ["missing observation"]);

  const duplicate = sample((id, iteration) => {
    if (id !== "escape-gate" || iteration !== 1) return {};
    const record = { ...IDENTITY, suite: id, iteration, log: "round-1/escape-gate/output.log", exit: 0, signal: null, timedOut: false, durationMs: 1 };
    return { records: [record, record] };
  });
  assert.deepEqual(duplicate.result.suites[2].rounds[0].reasons, ["duplicate observation"]);

  const foreign = sample((id, iteration) => (id === "escape-gate" && iteration === 1 ? { record: { sha: OLD_SHA } } : {}));
  assert.equal(foreign.result.red, true);
  assert.match(foreign.result.contract[0], /belongs to b{40}/u);
  assert.ok(foreign.result.suites.every(({ class: cls }) => cls === "incomplete"));

  const none = classifySample(undefined, undefined, () => undefined);
  assert.deepEqual(none.contract, ["missing or malformed sample plan", "missing observation records"]);
  assert.equal(none.counts.suites.incomplete, 4);
});

test("packaged script observations: timeouts fail, cancellations and unmarked smoke are incomplete", () => {
  const smoke = suite("packaged-smoke");
  const gate = suite("escape-gate");
  const base = { exit: 0, signal: null, timedOut: false };
  assert.deepEqual(scriptObservation(gate, base, `${gate.passMarker}/opt/Ave\n`), { outcome: "pass", reasons: [] });
  assert.deepEqual(scriptObservation(gate, { ...base, exit: null, signal: "SIGTERM", timedOut: true }, ""), { outcome: "fail", reasons: ["deadline: killed after 4 min"] });
  assert.deepEqual(scriptObservation(gate, base, "gate output without pass\n"), { outcome: "fail", reasons: ["exit 0 without the pass line"] });
  assert.deepEqual(scriptObservation(smoke, base, "partial\n"), { outcome: "incomplete", reasons: ["exit 0 without the pass line"] });
  assert.equal(scriptObservation(smoke, { ...base, exit: null, signal: "SIGTERM" }, "").outcome, "incomplete");
  assert.equal(scriptObservation(smoke, { ...base, exit: 1 }, "").outcome, "fail");
  assert.equal(scriptObservation(smoke, { ...base, notRun: "job budget exhausted" }, "").outcome, "incomplete");
  assert.equal(scriptObservation(smoke, { ...base, exit: null, error: "spawn ENOENT" }, "").outcome, "incomplete");
  const killed = playwrightObservation(suite("main-journeys"), { ...base, exit: null, signal: "SIGTERM", timedOut: true, killedBy: "deadline" }, undefined);
  assert.deepEqual(killed, { outcome: "fail", reasons: ["deadline: killed after 5 min"], cases: null });
});

test("a deadline kill shows its own reason in the summary", () => {
  const { result } = sample((id, iteration) => (id === "main-journeys" && iteration === 2
    ? { record: { exit: null, signal: "SIGTERM", timedOut: true, killedBy: "deadline", durationMs: 300_000 }, files: ({ results }) => ({ [results]: undefined }) } : {}));
  const journeys = result.suites.find(({ id }) => id === "main-journeys");
  assert.equal(journeys.class, "flake");
  assert.deepEqual(journeys.rounds[1].reasons, ["deadline: killed after 5 min"]);
  assert.match(renderSummary(result), /FAIL 300s `round-2\/main-journeys\/output.log` \(deadline: killed after 5 min\)/u);
});

test("redacts token-shaped strings, known secrets and private homes", () => {
  const text = [
    "token ghp_abcdefghijklmnopqrstuvwxyz0123 and github_pat_abcdefghijklmnopqrstuvwxyz",
    "Authorization: Bearer abc.def.ghi-jkl", "value super-secret-value",
    "at /tmp/runner/repeat-r1-approval-ui-XYZ/tmp/file and /home/runner/work",
  ].join("\n");
  const out = redactText(text, { secrets: ["super-secret-value", "short"], paths: [["/tmp/runner/repeat-r1-approval-ui-XYZ", "<observation-home>"], ["/home/runner", "<runner-home>"]] });
  assert.doesNotMatch(out, /ghp_|github_pat_|abc\.def|super-secret-value|repeat-r1|\/home\/runner/u);
  assert.match(out, /<observation-home>\/tmp\/file and <runner-home>\/work/u);
});

test("report redacts evidence in place, writes the matrix and stays red after reporting", async (t) => {
  const dir = await scratch(t);
  const evidence = join(dir, "evidence");
  const summaryFile = join(dir, "summary.md");
  let index = 0;
  await runSample({
    evidence, identity: IDENTITY, tempRoot: dir, cwd: dir, env: {}, budgetEndsAt: Number.MAX_SAFE_INTEGER,
    execute: async (_argv, { log, env }) => {
      index += 1;
      const failing = index === 1;
      await writeFile(log, `${env.HOME}/trace leaked ghs_abcdefghijklmnopqrstuvwxyz0123\n`);
      if (env.PLAYWRIGHT_JSON_OUTPUT_NAME) {
        const cases = env.PLAYWRIGHT_JSON_OUTPUT_NAME.includes("approval-ui") ? APPROVAL_CASES(failing ? "failed" : "passed") : JOURNEY_CASES();
        await writeFile(env.PLAYWRIGHT_JSON_OUTPUT_NAME, report(cases));
      } else {
        await writeFile(log, `${env.HOME} ${SUITES.find(({ id }) => log.split(/[\\/]/u).includes(id)).passMarker}x\n`);
      }
      return { exit: failing ? 1 : 0, signal: null, timedOut: false, durationMs: 1500 };
    },
  });
  const result = reportSample({ evidence, env: { GITHUB_STEP_SUMMARY: summaryFile, REPEAT_JOB_STARTED_AT: "100" }, now: () => 400_000 });
  assert.equal(result.red, true);
  assert.deepEqual(result.counts.suites, { pass: 3, flake: 1, failure: 0, incomplete: 0 });
  const log = await readFile(join(evidence, "round-1/approval-ui/output.log"), "utf8");
  assert.doesNotMatch(log, /ghs_|rmj-1-1\./u);
  assert.match(log, /<observation-home>\/trace leaked <redacted-token>/u);
  assert.doesNotMatch(await readFile(join(evidence, "observations.json"), "utf8"), new RegExp(dir.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"), "u"));
  const summary = await readFile(summaryFile, "utf8");
  assert.equal(summary, await readFile(join(evidence, "summary.md"), "utf8"));
  assert.match(summary, /\| Suite \| Round 1 \| Round 2 \| Round 3 \| Class \| Runtime \|/u);
  assert.match(summary, /300s for the repetition job so far/u);
  assert.equal(JSON.parse(await readFile(join(evidence, "classification.json"), "utf8")).red, true);
});
