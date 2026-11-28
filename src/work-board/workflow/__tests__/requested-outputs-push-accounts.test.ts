import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:https";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Socket } from "node:net";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { en } from "../../../i18n/messages/en.js";
import * as managedChildren from "../../../main/managed-child-processes.js";
import { TOOL_TIMEOUT_POLICY } from "../../../shared/tool-timeout-policy.js";
import { canonicalWorkflowJson } from "../../../shared/workflow-template-output.js";
import { configuredWorkflowPush, createHostGit, executeWorkflowPush, type HostGit, HostGitError } from "../host-git.js";
import { runBranch } from "../workspace-layout.js";
import { gitFixture } from "./stage-git-fixture.js";

const ALICE_SECRET = "fixture-alice-credential";
const BOB_SECRET = "fixture-bob-credential";
const RUN_ID = "accounts";
const REF = `refs/heads/${runBranch(RUN_ID)}`;
// The ref lock spans Git preflight, TLS authentication and the receive backend.
const GIT_TIMEOUT_MS = 10_000;
const PREVIOUS_REF_LOCK_TIMEOUT_MS = 3_000;
// Hosted fixture setup and authentication have taken over eleven seconds in total.
const ACCOUNT_TEST_TIMEOUT_MS = 25_000;
// Leave time after the fixture guard for tree kill, pipe teardown and endpoint close.
const REF_LOCK_TEST_TIMEOUT_MS = ACCOUNT_TEST_TIMEOUT_MS + 2 * TOOL_TIMEOUT_POLICY.windowsProcessTreeKillMs;

// Withhold the SNI result so Git connects without sending an HTTP request.
const holdTlsHandshake = () => undefined;

async function bind(git: HostGit, repo: string) {
  const result = await configuredWorkflowPush(git, repo, RUN_ID, { remote: "origin" });
  if ("code" in result) throw new Error(result.code);
  return result.binding;
}

function receive(fixture: ReturnType<typeof gitFixture>, request: IncomingMessage, response: ServerResponse, remoteUser?: string) {
  const url = new URL(request.url ?? "/", "https://localhost");
  const git = spawn("git", ["http-backend"], { env: {
    ...fixture.env, GIT_PROJECT_ROOT: fixture.base, GIT_HTTP_EXPORT_ALL: "1", REMOTE_USER: remoteUser,
    PATH_INFO: url.pathname, QUERY_STRING: url.search.slice(1), REQUEST_METHOD: request.method,
    CONTENT_TYPE: request.headers["content-type"], CONTENT_LENGTH: request.headers["content-length"],
  } });
  let headers: Buffer = Buffer.alloc(0);
  const readHeaders = (chunk: Buffer) => {
    headers = Buffer.concat([headers, chunk]);
    const boundary = headers.indexOf("\r\n\r\n");
    if (boundary === -1) return;
    git.stdout.off("data", readHeaders);
    for (const entry of headers.subarray(0, boundary).toString().split("\r\n")) {
      const [name, ...value] = entry.split(":");
      const text = value.join(":").trim();
      if (name.toLowerCase() === "status") response.statusCode = Number.parseInt(text, 10);
      else if (name) response.setHeader(name, text);
    }
    response.write(headers.subarray(boundary + 4));
    git.stdout.pipe(response);
  };
  git.stdout.on("data", readHeaders);
  git.stderr.resume();
  git.on("error", () => response.destroy());
  git.stdin.on("error", () => response.destroy());
  git.on("close", () => { if (!response.writableEnded) response.end(); });
  request.pipe(git.stdin);
}

async function withPushEndpoint(
  body: (fixture: ReturnType<typeof gitFixture>, endpoint: string) => Promise<void>,
  handleRequest: (fixture: ReturnType<typeof gitFixture>, request: IncomingMessage, response: ServerResponse) => void,
  options?: { username?: string; stallHandshake?: (socket: Socket) => void },
) {
  const fixture = gitFixture();
  const key = join(fixture.base, "key.pem");
  const cert = join(fixture.base, "cert.pem");
  let server: ReturnType<typeof createServer> | undefined;
  const pendingHandshakes = new Set<Socket>();
  try {
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", cert, "-days", "1",
      "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost"], { stdio: "ignore" });
    const { username, stallHandshake } = options ?? {};
    server = createServer({
      key: readFileSync(key), cert: readFileSync(cert),
      ...(stallHandshake && { SNICallback: holdTlsHandshake }),
    }, (request, response) => {
      handleRequest(fixture, request, response);
    });
    if (stallHandshake) server.on("connection", socket => {
      pendingHandshakes.add(socket);
      socket.once("close", () => pendingHandshakes.delete(socket));
      stallHandshake(socket);
    });
    await new Promise<void>((resolve, reject) => {
      server?.once("error", reject);
      server?.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing loopback endpoint");
    const endpoint = `https://localhost:${address.port}/repo.git`;
    const git = (...args: string[]) => fixture.userGit(fixture.repo, ...args);
    git("update-ref", REF, "HEAD");
    git("config", "http.sslCAInfo", cert);
    git("remote", "add", "origin", username ? endpoint.replace("://", `://${username}@`) : endpoint);
    await body(fixture, endpoint);
  } finally {
    if (server) {
      for (const socket of pendingHandshakes) socket.destroy();
      server.closeAllConnections();
      await new Promise<void>(resolve => server?.close(() => resolve()));
    }
    await fixture.done();
  }
}

function withAccounts(
  body: (fixture: ReturnType<typeof gitFixture>, endpoint: string, requests: string[]) => Promise<void>,
  acceptAlice = false,
) {
  const requests: string[] = [];
  return withPushEndpoint(async (fixture, endpoint) => {
    if (acceptAlice) fixture.userGit(fixture.base, "init", "-q", "--bare", join(fixture.base, "repo.git"));
    await body(fixture, endpoint, requests);
  }, (fixture, request, response) => {
    const credential = Buffer.from(request.headers.authorization?.replace(/^Basic /u, "") ?? "", "base64").toString();
    requests.push(credential);
    if (acceptAlice && credential === `alice:${ALICE_SECRET}`) {
      receive(fixture, request, response, "alice");
      return;
    }
    response.writeHead(401, { "WWW-Authenticate": 'Basic realm="fixture"' });
    response.end();
  }, { username: "alice" });
}

function installHelper(fixture: ReturnType<typeof gitFixture>, endpoint: string): string {
  const script = join(fixture.base, "helper.sh");
  const trace = join(fixture.base, "helper.log");
  writeFileSync(script, `#!/bin/sh
if [ "$1" = get ]; then
  request=$(cat)
  printf '%s\\n' "$request" >> "${trace}"
  case "$request" in
    *username=*) printf 'username=bob\\npassword=${BOB_SECRET}\\n' ;;
    *) printf 'username=alice\\npassword=${ALICE_SECRET}\\n' ;;
  esac
fi
`, { mode: 0o700 });
  const git = (...args: string[]) => fixture.userGit(fixture.repo, ...args);
  git("config", "credential.helper", `!"${script}"`);
  git("config", `credential.${endpoint.replace("://", "://alice@")}.username`, "bob");
  return trace;
}

it('a push that would need a credential prompt fails with "push failed: authentication" and does not hang', () => withAccounts(async (fixture, endpoint, requests) => {
  const git = createHostGit({ env: { ...fixture.env, GIT_ASKPASS: "invalid-askpass-program" }, timeoutMs: GIT_TIMEOUT_MS });
  const binding = await bind(git, fixture.repo);
  expect(binding?.url).toBe(endpoint);
  const result = await executeWorkflowPush(git, fixture.repo, RUN_ID, { ...binding }, () => true, new AbortController().signal);
  expect(result.status).toBe("failed");
  expect(JSON.parse(result.detail)).toMatchObject({ exit: { code: "push-authentication" } });
  expect(requests).toEqual([""]);
}), ACCOUNT_TEST_TIMEOUT_MS);

it('the push of a remote whose https URL names alice asks the helper with the URL without a user name, and ends in one of two ways: it uses the credential the fixture configures for that URL, or it ends failed with "push failed: authentication"', () => withAccounts(async (fixture, endpoint, requests) => {
  const trace = installHelper(fixture, endpoint);
  const runner = createHostGit({ env: fixture.env, timeoutMs: GIT_TIMEOUT_MS });
  const resolved = await bind(runner, fixture.repo);
  expect(resolved?.url).toBe(endpoint);
  const result = await executeWorkflowPush(runner, fixture.repo, RUN_ID, { ...resolved }, () => true, new AbortController().signal);
  const observed = readFileSync(trace, "utf8");
  expect(observed).toContain("protocol=https");
  expect(observed).not.toContain("username=");
  expect(observed.match(/protocol=https/gu)).toHaveLength(1);
  expect(requests).toEqual(["", `alice:${ALICE_SECRET}`]);
  expect(requests.join(" ")).not.toContain(BOB_SECRET);
  expect(result.status).toBe("failed");
  expect(JSON.parse(result.detail)).toMatchObject({ remote: "origin", host: "localhost", branch: runBranch(RUN_ID), sha: resolved?.sha, exit: { code: "push-authentication" } });
  expect(result.detail).toBe(canonicalWorkflowJson(JSON.parse(result.detail)));
  expect(JSON.stringify({ resolved, result, observed })).not.toContain(ALICE_SECRET);
  expect(JSON.stringify({ resolved, result, observed })).not.toContain(BOB_SECRET);
  expect(en["reasonCodes.push-authentication"]).toBe("push failed: authentication");
}), ACCOUNT_TEST_TIMEOUT_MS);

it("after a push through a credential helper, and after a failed one, the run record, the audit log and the logs hold no credential and no password or token from a URL; the record holds only the remote name, the URL host, the branch, the pushed SHA and the exit result", async () => {
  for (const succeeds of [true, false]) {
    await withAccounts(async (fixture, endpoint, requests) => {
      const trace = installHelper(fixture, endpoint);
      const runner = createHostGit({ env: fixture.env, timeoutMs: GIT_TIMEOUT_MS });
      const binding = await bind(runner, fixture.repo);
      const result = await executeWorkflowPush(runner, fixture.repo, RUN_ID, { ...binding }, () => true, new AbortController().signal);
      expect(result.status, result.detail).toBe(succeeds ? "done" : "failed");
      if (succeeds) expect(fixture.userGit(join(fixture.base, "repo.git"), "rev-parse", REF)).toBe(binding?.sha);
      const receipt = JSON.parse(result.detail);
      expect(Object.keys(receipt).sort()).toEqual(["branch", "exit", "host", "remote", "sha"]);
      expect(JSON.stringify({ binding, receipt })).not.toContain(ALICE_SECRET);
      expect(JSON.stringify({ binding, receipt })).not.toContain(BOB_SECRET);
      expect(readFileSync(trace, "utf8").match(/protocol=https/gu)).toHaveLength(1);
      expect(requests.join(" ")).not.toContain(BOB_SECRET);
    }, succeeds);
  }
}, 2 * ACCOUNT_TEST_TIMEOUT_MS);

it.each([
  { title: "a completed 401 produces an authentication receipt", verify: (value: AccountObservation) => {
    expect(value.exitCode).toBe("push-authentication");
  } },
  { title: "the helper is asked for one push attempt and nothing is retried", verify: (value: AccountObservation) => expect(value.helper.match(/protocol=https/gu)).toHaveLength(1) },
  { title: "bob's secret is never sent to the endpoint", verify: (value: AccountObservation) => expect(value.requested.join(" ")).not.toContain(BOB_SECRET) },
  { title: "neither secret is in the run record, the audit log, the logs or the card text", verify: (value: AccountObservation) => {
    expect(value.hostText).not.toContain(ALICE_SECRET);
    expect(value.hostText).not.toContain(BOB_SECRET);
  } },
])("$title", ({ verify }) => withAccounts(async (fixture, endpoint, requested) => {
  const trace = installHelper(fixture, endpoint);
  const runner = createHostGit({ env: { ...fixture.env, GIT_ASKPASS: "invalid-askpass-program" }, timeoutMs: GIT_TIMEOUT_MS });
  const binding = await bind(runner, fixture.repo);
  const result = await executeWorkflowPush(runner, fixture.repo, RUN_ID, { ...binding }, () => true, new AbortController().signal);
  expect(result.status).toBe("failed");
  const helper = readFileSync(trace, "utf8");
  verify({ exitCode: JSON.parse(result.detail).exit.code, helper, requested, hostText: JSON.stringify({ binding, result, helper }) });
}), ACCOUNT_TEST_TIMEOUT_MS);

interface AccountObservation {
  exitCode: string;
  helper: string;
  requested: string[];
  hostText: string;
}

it.each([
  { title: "a stalled push reaches the ref-lock deadline without an authentication receipt", timeoutMs: GIT_TIMEOUT_MS, completes: false, stallsCleanup: false },
  { title: "a delayed transport exhausts the previous ref-lock deadline", timeoutMs: PREVIOUS_REF_LOCK_TIMEOUT_MS, completes: false, stallsCleanup: false },
  { title: "the ref-lock deadline settles when the lock child keeps its pipes open", timeoutMs: PREVIOUS_REF_LOCK_TIMEOUT_MS, completes: false, stallsCleanup: true },
  { title: "the current ref-lock budget lets the same delayed transport push the bound SHA", timeoutMs: GIT_TIMEOUT_MS, completes: true, stallsCleanup: false },
  { title: "the fixture guard cancels Git during a stalled TLS handshake", timeoutMs: GIT_TIMEOUT_MS, completes: false, stallsCleanup: false, stallsHandshake: true },
])("$title", async ({ timeoutMs, completes, stallsCleanup, stallsHandshake }) => {
  const finishBy = Date.now() + ACCOUNT_TEST_TIMEOUT_MS - 2_000;
  const guardError = new Error("The push did not settle within the fixture budget");
  let expireGuardSoon: (() => void) | undefined;
  let transportReached!: (respond: () => void) => void;
  const transport = new Promise<() => void>(resolve => { transportReached = resolve; });
  const authorizationHeaders: boolean[] = [];
  let stalledSocket: Socket | undefined;
  const push = withPushEndpoint(async fixture => {
    const remote = join(fixture.base, "repo.git");
    fixture.userGit(fixture.base, "init", "-q", "--bare", remote);
    fixture.userGit(remote, "config", "http.receivepack", "true");
    const runner = createHostGit({ env: fixture.env, timeoutMs, teardownMs: stallsCleanup ? 100 : undefined });
    const binding = await bind(runner, fixture.repo);
    const controller = new AbortController();
    let lockFailure: HostGitError["reason"] | undefined;
    let pushFailure: HostGitError["reason"] | undefined;
    const observed: HostGit = {
      ...runner,
      async run(cwd, args, call) {
        // The workflow's authority signal reaches the transport. Also cancel the
        // prepared lock and preflight commands when the fixture guard expires.
        const signal = call?.signal ? AbortSignal.any([call.signal, controller.signal]) : controller.signal;
        try {
          return await runner.run(cwd, args, { ...call, signal });
        } catch (error) {
          if (error instanceof HostGitError) {
            if (call?.holdPreparedRef) lockFailure = error.reason;
            if (args[0] === "push") pushFailure = error.reason;
          }
          throw error;
        }
      },
    };
    let stalledLock: ChildProcess | undefined;
    let lockPipesWereOpen = false;
    const forceKill = managedChildren.forceKillManagedChildProcess;
    const kill = stallsCleanup ? vi.spyOn(managedChildren, "forceKillManagedChildProcess").mockImplementation((child, reason) => {
      if (reason === "host git timeout" && child.spawnargs.includes("update-ref")) {
        stalledLock = child;
        lockPipesWereOpen = child.stdin?.destroyed === false && child.stdout?.destroyed === false;
        return;
      }
      return forceKill(child, reason);
    }) : undefined;
    const scheduleGuard = setTimeout;
    const clearGuard = clearTimeout;
    let budgetTimer: ReturnType<typeof scheduleGuard> | undefined;
    const cancel = () => {
      controller.abort();
      if (vi.isFakeTimers()) {
        // An exiting child may already have armed its pipe watchdog on the fake
        // clock. Run queued timers before switching asynchronous cleanup to real time.
        vi.runOnlyPendingTimers();
        vi.useRealTimers();
      }
    };
    const budget = new Promise<never>((_resolve, reject) => {
      const expire = () => {
        reject(guardError);
        cancel();
      };
      budgetTimer = scheduleGuard(expire, Math.max(0, finishBy - Date.now()));
      expireGuardSoon = () => {
        clearGuard(budgetTimer);
        budgetTimer = scheduleGuard(expire, 100);
      };
    });
    vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
    const startedAt = performance.now();
    const result = executeWorkflowPush(observed, fixture.repo, RUN_ID, { ...binding }, () => true, controller.signal);
    let settled = false;
    const earlyResult = result.then(outcome => {
      settled = true;
      throw new Error(`Push finished before reaching the delayed transport: ${outcome.detail}`);
    });
    try {
      const respond = await Promise.race([transport, earlyResult, budget]);
      // Fire the ref-lock deadline while Git is waiting for the first response. Restore
      // native timers before the timeout callback's asynchronous tree kill and teardown.
      vi.advanceTimersByTime(completes ? PREVIOUS_REF_LOCK_TIMEOUT_MS : timeoutMs);
      if (completes) {
        respond();
        // Leave the simulated clock at the explicit delay while HTTPS and Git finish.
        const outcome = await Promise.race([result, budget]);
        expect(performance.now() - startedAt).toBe(PREVIOUS_REF_LOCK_TIMEOUT_MS);
        expect(lockFailure).toBeUndefined();
        expect(outcome.status, outcome.detail).toBe("done");
        expect(JSON.parse(outcome.detail)).toMatchObject({ sha: binding?.sha, exit: "ok" });
        expect(fixture.userGit(remote, "rev-parse", REF)).toBe(binding?.sha);
      } else {
        vi.useRealTimers();
        expect(await Promise.race([result, budget])).toEqual({ status: "failed", detail: "push-ref-changed" });
        expect(lockFailure).toBe("timeout");
        expect(authorizationHeaders).toHaveLength(1);
        if (stallsCleanup) {
          expect(lockPipesWereOpen).toBe(true);
          expect(stalledLock?.stdin?.destroyed).toBe(true);
          expect(stalledLock?.stdout?.destroyed).toBe(true);
        }
      }
      expect(authorizationHeaders).not.toContain(true);
    } finally {
      clearGuard(budgetTimer);
      try {
        if (!settled && !controller.signal.aborted) cancel();
        const outcome = await result;
        if (stallsHandshake) {
          expect(outcome).toEqual({ status: "failed", detail: "push-ref-changed" });
          expect(lockFailure).toBe("terminated");
          expect(pushFailure).toBe("terminated");
        }
      } finally {
        vi.useRealTimers();
        kill?.mockRestore();
        stalledLock?.stdin?.destroy();
      }
    }
  }, (fixture, request, response) => {
    authorizationHeaders.push(request.headers.authorization !== undefined);
    if (authorizationHeaders.length === 1) {
      stalledSocket = request.socket;
      transportReached(() => receive(fixture, request, response));
    } else receive(fixture, request, response);
  }, stallsHandshake ? { stallHandshake: socket => {
    stalledSocket = socket;
    expireGuardSoon?.();
  } } : undefined);
  if (stallsHandshake) {
    await expect(push).rejects.toBe(guardError);
    expect(authorizationHeaders).toHaveLength(0);
  } else await push;
  expect(vi.isFakeTimers()).toBe(false);
  expect(stalledSocket?.destroyed).toBe(true);
}, REF_LOCK_TEST_TIMEOUT_MS);
