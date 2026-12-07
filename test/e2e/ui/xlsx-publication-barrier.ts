import type { ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { type BigIntStats, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const PUBLICATION_BARRIER_PRELUDE = String.raw`"use strict";
(() => {
  const fileSystem = require("node:fs");
  if (process.argv.length === 4) return;
  const [readyPath, releasePath] = process.argv.splice(4, 2);
  if (!readyPath || !releasePath || process.argv.length !== 4) throw new Error("Expected workbook publication markers");
  const nativeWrite = fileSystem.writeSync;
  const waiter = new Int32Array(new SharedArrayBuffer(4));
  let pending = true;
  fileSystem.writeSync = function(descriptor, bytes, ...args) {
    if (pending && Buffer.isBuffer(bytes) && bytes.length >= 4 && (args[0] ?? 0) === 0
        && bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04) {
      pending = false;
      fileSystem.writeFileSync(readyPath, "ready\n", { flag: "wx", mode: 0o600 });
      while (!fileSystem.existsSync(releasePath)) Atomics.wait(waiter, 0, 0, 10);
      fileSystem.writeSync = nativeWrite;
    }
    return Reflect.apply(nativeWrite, fileSystem, [descriptor, bytes, ...args]);
  };
})();
`;

function digest(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export interface FixtureBuildIo {
  canonical(path: string): string;
  copy(source: string, target: string): void;
  link(target: string, path: string): void;
  write(path: string, bytes: Uint8Array): void;
  lstat(path: string): BigIntStats | undefined;
  unlink(path: string): void;
  remove(path: string): void;
}

/** The copy reaches the checkout's dependencies through this link; removal drops it alone, never what it points to. */
const DEPENDENCY_LINK = "node_modules";

export const fileSystemIo: FixtureBuildIo = {
  canonical: (path) => realpathSync.native(path),
  copy: (source, target) => cpSync(source, target, { recursive: true, errorOnExist: true, force: false }),
  // A junction needs no privilege on Windows; elsewhere the type is ignored.
  link: (target, path) => symlinkSync(target, path, "junction"),
  write: (path, bytes) => writeFileSync(path, bytes, { flag: "wx" }),
  lstat: (path) => lstatSync(path, { bigint: true, throwIfNoEntry: false }),
  unlink: (path) => unlinkSync(path),
  remove: (path) => rmSync(path, { recursive: true, force: true, maxRetries: 5 }),
};

export interface FixtureDeadlines {
  readonly shutdownMs: number;
  readonly closeMs: number;
  readonly launchMs: number;
  readonly removeMs: number;
}
export const FIXTURE_DEADLINES: FixtureDeadlines & { readonly startupMs: number; readonly diagnosticMs: number;
  readonly serverMs: number; readonly bodyMs: number } = Object.freeze({ startupMs: 90_000, shutdownMs: 30_000,
  closeMs: 15_000, launchMs: 15_000, removeMs: 10_000, diagnosticMs: 5_000, serverMs: 5_000, bodyMs: 180_000 });
/** The longest settle() takes with a profile and home seeded: close, launch settlement, then each removal. */
export const FIXTURE_CLEANUP_MS = FIXTURE_DEADLINES.shutdownMs + FIXTURE_DEADLINES.closeMs + FIXTURE_DEADLINES.launchMs
  + 3 * FIXTURE_DEADLINES.removeMs;
/** settle(), the model server's close, the join of launch and close work, then the workspace removal. */
export const FIXTURE_TEARDOWN_MS = FIXTURE_CLEANUP_MS + FIXTURE_DEADLINES.serverMs + FIXTURE_DEADLINES.launchMs
  + FIXTURE_DEADLINES.shutdownMs + FIXTURE_DEADLINES.closeMs + 2 * FIXTURE_DEADLINES.removeMs;

export interface TestBudget {
  readonly bodyMs: number;
  readonly diagnosticMs: number;
  readonly teardownMs: number;
}
/** Body, its diagnostics, then teardown, each under its own deadline. */
export const FIXTURE_TEST_BUDGET: TestBudget = Object.freeze({ bodyMs: FIXTURE_DEADLINES.bodyMs,
  diagnosticMs: 3 * FIXTURE_DEADLINES.diagnosticMs, teardownMs: FIXTURE_TEARDOWN_MS });

/**
 * Runs the body under its own deadline, then diagnostics and teardown under theirs. At the deadline the body's signal
 * aborts, so every step that checks it stops before launch, state, model reply or approval work.
 */
export async function runBoundedTest(steps: { body(signal: AbortSignal): Promise<void>; diagnose(error: unknown): Promise<void>;
  teardown(): Promise<unknown[]> }, budget: TestBudget = FIXTURE_TEST_BUDGET): Promise<void> {
  let bodyFailure: { error: unknown } | undefined;
  const body = new AbortController();
  try { await withinDeadline(Promise.resolve().then(() => steps.body(body.signal)), budget.bodyMs, "Workbook test body"); }
  catch (error) {
    body.abort(error);
    bodyFailure = { error };
    await withinDeadline(Promise.resolve().then(() => steps.diagnose(error)), budget.diagnosticMs, "Workbook diagnostics")
      .catch(() => {});
  }
  let failures: unknown[];
  try { failures = await withinDeadline(Promise.resolve().then(() => steps.teardown()), budget.teardownMs, "Workbook teardown"); }
  catch (error) { failures = [error]; }
  if (failures.length) {
    throw new AggregateError(bodyFailure ? [bodyFailure.error, ...failures] : failures, "Workbook observation cleanup failed");
  }
  if (bodyFailure) throw bodyFailure.error;
}

interface ModelServer {
  readonly listening: boolean;
  closeAllConnections(): void;
  close(callback: (error?: Error) => void): unknown;
}

/** Releases and settles the fixture, closes the model server, and removes the workspace only after a confirmed close. */
export async function teardownWorkbookTest(fixture: { release(): void;
  settle(deadlines: FixtureDeadlines): Promise<{ closed: boolean; failures: unknown[] }>; join(deadlines: FixtureDeadlines): Promise<unknown[]> } | undefined,
  server: ModelServer, workspace: string, deadlines: FixtureDeadlines & { readonly serverMs: number } = FIXTURE_DEADLINES): Promise<unknown[]> {
  const failures: unknown[] = [];
  const step = async (action: () => void | Promise<void>) => {
    try { await action(); } catch (error) { failures.push(error); }
  };
  await step(() => fixture?.release());
  const settled = fixture ? await fixture.settle(deadlines) : { closed: true, failures: [] };
  failures.push(...settled.failures);
  await step(() => server.closeAllConnections());
  await step(() => server.listening ? withinDeadline(new Promise<void>((resolve, reject) =>
    server.close((error) => error ? reject(error) : resolve())), deadlines.serverMs, "Workbook model server close") : undefined);
  if (fixture) failures.push(...await fixture.join(deadlines));
  if (settled.closed) await step(() => rmSync(workspace, { recursive: true, force: true, maxRetries: 5 }));
  return failures;
}

/** The handles a launch supplies: graceful close, and the process it started. */
export interface OwnedApp {
  close(): Promise<void>;
  process(): ChildProcess;
}

/** A close listener the launcher armed when it first held the process, so an earlier close is not missed. */
export interface CloseReceipt {
  closed: Promise<void>;
  isClosed(): boolean;
}

interface OwnedLifetime {
  app: OwnedApp;
  child: ChildProcess;
  closed: Promise<void>;
  isClosed(): boolean;
}

function ownLifetime(app: OwnedApp, receipt?: CloseReceipt): OwnedLifetime {
  const child = app.process();
  if (receipt) return { app, child, closed: receipt.closed, isClosed: receipt.isClosed };
  let closed = false;
  const closing = new Promise<void>((resolve) => child.once("close", () => { closed = true; resolve(); }));
  return { app, child, closed: closing, isClosed: () => closed };
}

// Only the owned handles act: graceful close, then the child handle's kill. Each step is best effort and bounded.
async function closeOwned(owned: OwnedLifetime, deadlines: FixtureDeadlines = FIXTURE_DEADLINES): Promise<unknown[]> {
  const failures: unknown[] = [];
  if (owned.isClosed()) return failures;
  try { await withinDeadline(Promise.resolve().then(() => owned.app.close()), deadlines.shutdownMs, "Workbook app close"); }
  catch (error) { failures.push(error); }
  if (!owned.isClosed() && owned.child.exitCode === null && owned.child.signalCode === null) {
    try { owned.child.kill(); } catch (error) { failures.push(error); }
  }
  if (!owned.isClosed()) {
    try { await withinDeadline(owned.closed, deadlines.closeMs, "Workbook app pipe closure"); }
    catch (error) { failures.push(error); }
  }
  return failures;
}

/** Best-effort diagnostics: the fallback on failure or once the deadline passes, so cleanup always starts. */
export function boundedDiagnostic<T>(work: () => Promise<T>, fallback: T, ms = FIXTURE_DEADLINES.diagnosticMs): Promise<T> {
  return withinDeadline(Promise.resolve().then(work), ms, "Workbook diagnostic").catch(() => fallback);
}

/** Rejects once `ms` pass; a late settlement of `work` is then ignored. */
export function withinDeadline<T>(work: Promise<T>, ms: number, label: string): Promise<T> {
  work.catch(() => {});
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} exceeded ${ms} ms`)), ms);
  });
  return Promise.race([work, expired]).finally(() => clearTimeout(timer));
}

/** Runs one body step only while the body is live, and stops its continuation if the body aborted meanwhile. */
export function liveSteps(signal: AbortSignal): <T>(work: () => T | Promise<T>) => Promise<T> {
  return async (work) => {
    signal.throwIfAborted();
    const result = await work();
    signal.throwIfAborted();
    return result;
  };
}

export interface WorkbookArchive {
  file(name: string, data: Uint8Array): unknown;
  generateAsync(options: { type: "nodebuffer"; compression: "DEFLATE" }): Promise<Buffer>;
}

/** Builds the observed workbook and writes it with its edit request; no compression or write starts after an abort. */
export async function seedLiveWorkbook(step: ReturnType<typeof liveSteps>, load: () => Promise<WorkbookArchive>,
  files: { path: string; requestPath: string; request: string },
  write: (path: string, bytes: Uint8Array) => void = (path, bytes) => writeFileSync(path, bytes)): Promise<Buffer> {
  const archive = await step(load);
  archive.file("xl/media/observation-fixture.bin", randomBytes(9 * 1024 * 1024));
  const bytes = await step(() => archive.generateAsync({ type: "nodebuffer", compression: "DEFLATE" }));
  write(files.path, bytes);
  write(files.requestPath, Buffer.from(files.request));
  return bytes;
}

/** Answers 503 once the body aborted; true when the request was refused. */
export function refuseAborted(signal: AbortSignal | undefined, response: { writeHead(status: number): { end(): unknown } }): boolean {
  if (!signal?.aborted) return false;
  response.writeHead(503).end();
  return true;
}

/** The PowerShell or POSIX command the model sends for this argv. */
export function renderWorkbookCommand(platform: NodeJS.Platform, argv: readonly string[]): string {
  return platform === "win32"
    ? `$env:ELECTRON_RUN_AS_NODE='1'; & ${argv.map((value) => `'${value.replaceAll("'", "''")}'`).join(" ")}`
    : `ELECTRON_RUN_AS_NODE=1 ${argv.map((value) => `'${value.replaceAll("'", "'\\''")}'`).join(" ")}`;
}

/**
 * Copy the checkout's build into a disposable root that only one application instance runs, then install the
 * publication prelude there. The checkout's build is only read. Leftover roots stay in the checkout's ignored cache.
 */
export function prepareWorkbookPublicationBuild(checkoutPath: string, workspace: string, io: FixtureBuildIo = fileSystemIo) {
  const checkout = resolve(checkoutPath);
  const sharedScripts = join(checkout, "dist", "skill-scripts");
  const manifest = JSON.parse(readFileSync(join(sharedScripts, "manifest.json"), "utf8")) as { version: number; scripts: Record<string, string> };
  const name = "edit-xlsx.cjs";
  const producer = readFileSync(join(sharedScripts, name));
  if (manifest.version !== 1 || manifest.scripts[name] !== digest(producer)) {
    throw new Error("Workbook producer does not match its resource manifest");
  }
  // The host verifier's script name shape: a direct basename, so no copy can leave the disposable root.
  const invalid = Object.keys(manifest.scripts).find((entry) => !/^[a-z][a-z0-9-]*\.cjs$/.test(entry));
  if (invalid !== undefined) throw new Error(`Resource manifest names a script outside its directory: ${JSON.stringify(invalid)}`);
  const dependencies = join(checkout, DEPENDENCY_LINK);
  if (!statSync(dependencies, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error("The checkout has no installed dependencies directory for its copy");
  }
  const script = Buffer.concat([Buffer.from(PUBLICATION_BARRIER_PRELUDE), producer]);
  const preparedManifest = Buffer.from(`${JSON.stringify({ ...manifest,
    scripts: { ...manifest.scripts, [name]: digest(script) } }, null, 2)}\n`);
  const outputs = join(checkout, ".cache");
  mkdirSync(outputs, { recursive: true });
  let root = mkdtempSync(join(outputs, "xlsx-publication-build-"));
  const identity = lstatSync(root, { bigint: true });
  if (!identity.isDirectory()) throw new Error(`Workbook build root is not a directory: ${root}`);
  const verifyRoot = (path: string): boolean => {
    const current = io.lstat(path);
    if (!current) return false;
    if (!current.isDirectory() || current.dev !== identity.dev || current.ino !== identity.ino) {
      throw new Error(`Workbook build root was replaced: ${path}`);
    }
    return true;
  };
  const removeBuild = (): void => {
    if (!verifyRoot(root)) return;
    // These path-based operations are separate. A concurrent rename after the root check can still redirect them.
    const link = join(root, DEPENDENCY_LINK);
    if (io.lstat(link)?.isSymbolicLink()) io.unlink(link);
    io.remove(root);
  };
  const scriptsDirectory = () => join(root, "dist", "skill-scripts");
  try {
    const canonicalRoot = io.canonical(root);
    if (!verifyRoot(canonicalRoot)) throw new Error(`Workbook build root disappeared: ${canonicalRoot}`);
    root = canonicalRoot;
    io.copy(join(checkout, "dist", "src"), join(root, "dist", "src"));
    io.copy(join(checkout, "resources"), join(root, "resources"));
    if (existsSync(join(checkout, "build"))) io.copy(join(checkout, "build"), join(root, "build"));
    // An unpackaged app finds the container shell SDK under its own root (mxcShellSupervisorLocation). Without it the
    // copy boots with the shell container unavailable, runs the edit on the host and never journals its cells.
    io.link(dependencies, join(root, DEPENDENCY_LINK));
    mkdirSync(scriptsDirectory());
    for (const entry of Object.keys(manifest.scripts)) {
      if (entry !== name) io.copy(join(sharedScripts, entry), join(scriptsDirectory(), entry));
    }
    io.write(join(scriptsDirectory(), name), script);
    io.write(join(scriptsDirectory(), "manifest.json"), preparedManifest);
  } catch (error) {
    try { removeBuild(); } catch { /* A leftover root is never consumed by another instance. */ }
    throw error;
  }
  const scriptPath = join(scriptsDirectory(), name);
  const readyPath = join(workspace, "publication-ready");
  const releasePath = join(workspace, "publication-release");
  let disposed = false;
  const dispose = (): void => {
    if (disposed) return;
    removeBuild();
    disposed = true;
  };
  const seededPaths: { path: string; remove: () => void | Promise<void> }[] = [];
  let launch: { settled: Promise<void>; pending: boolean } | undefined;
  let started = false;
  let owned: OwnedLifetime | undefined;
  let phase: "open" | "settling" | "settled" = "open";
  let settleDeadlines: FixtureDeadlines = FIXTURE_DEADLINES;
  type CloseWork = { done: boolean; work: Promise<unknown[]> };
  const closeWork = (work: Promise<unknown[]>): CloseWork => {
    const entry = { done: false, work };
    void work.finally(() => { entry.done = true; });
    return entry;
  };
  let arrival: (CloseWork & { joined: boolean; lifetime: OwnedLifetime }) | undefined;
  const lateArrivals: CloseWork[] = [];
  const track = (work: Promise<unknown[]>) => { lateArrivals.push(closeWork(work)); };
  const retainedPaths = () => [root, ...seededPaths.map((entry) => entry.path), workspace].filter((path) => existsSync(path)).join(", ");
  const reportLate = (message: string, failures: unknown[] = []): void => { console.error(message, ...failures); };
  const fence = (operation: string): void => {
    if (phase !== "open") throw new Error(`The workbook fixture was settled before ${operation}`);
  };
  return {
    root,
    workspace,
    mainEntry: join(root, "dist", "src", "main", "main.js"),
    scriptPath,
    argv(runtime: string, workbookPath: string, requestPath: string): string[] {
      fence("its command was built");
      return [runtime, scriptPath, workbookPath, requestPath, readyPath, releasePath];
    },
    readyPath,
    releasePath,
    release(): void {
      try { writeFileSync(releasePath, "release\n", { flag: "wx", mode: 0o600 }); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST" || readFileSync(releasePath, "utf8") !== "release\n") throw error;
      }
    },
    /** Call only after the owned application and its command process have closed. */
    dispose,
    /** Start the one launch this copy serves; settle() keeps every path while it is still in progress. */
    launch<T>(start: () => Promise<T>, startupMs = FIXTURE_DEADLINES.startupMs): Promise<T> {
      fence("its launch");
      if (launch) throw new Error("The workbook fixture serves exactly one launch");
      const started = Promise.resolve().then(start);
      const state = { pending: true, settled: Promise.resolve() };
      state.settled = started.then(() => { state.pending = false; }, () => { state.pending = false; });
      launch = state;
      return withinDeadline(started, startupMs, "Workbook app startup");
    },
    /** Record each seeded path the moment it exists, with its remover; it goes with the copy. */
    seeded(path: string, remove: () => void | Promise<void> = () => io.remove(path)): void {
      seededPaths.push({ path, remove });
      if (phase === "settled") {
        const failure = new Error(`Workbook app seeded after its fixture was settled; retained paths: ${retainedPaths()}`);
        reportLate(failure.message);
        track(Promise.resolve([failure]));
      }
    },
    /** A child may exist from now on, so nothing is removed without an owned close. */
    starting(): void {
      started = true;
    },
    /**
     * Register the handles launch supplies, with the launcher's close receipt when it has one. An arrival during settle
     * is closed within that settle's budget; one after it is closed through its handles and its outcome reported.
     */
    own(app: OwnedApp, receipt?: CloseReceipt): void {
      if (phase === "settled") {
        const failure = new Error(`Workbook app arrived after its fixture was settled; retained paths: ${retainedPaths()}`);
        reportLate(failure.message);
        const lifetime = ownLifetime(app, receipt);
        track(closeOwned(lifetime).then((failures) => {
          reportLate(`Late workbook app close ${lifetime.isClosed() ? "confirmed" : "not confirmed"}; retained paths: ${retainedPaths()}`, failures);
          return [failure, ...failures];
        }));
        throw failure;
      }
      if (owned) throw new Error("The workbook fixture already owns an app");
      owned = ownLifetime(app, receipt);
      if (phase === "settling") arrival = Object.assign(closeWork(closeOwned(owned, settleDeadlines)), { joined: false, lifetime: owned });
    },
    /** Reports from arrivals after settle, each bounded by the close deadlines. */
    async late(): Promise<unknown[]> {
      return (await Promise.all(lateArrivals.map((entry) => entry.work))).flat();
    },
    /**
     * Joins the pending launch and every close registered after settle began, rechecking for new work, under one
     * absolute deadline. What is still open then is reported with the current retained paths.
     */
    async join(deadlines: FixtureDeadlines = FIXTURE_DEADLINES): Promise<unknown[]> {
      const ms = deadlines.launchMs + deadlines.shutdownMs + deadlines.closeMs + deadlines.removeMs;
      const end = Date.now() + ms;
      const closes = () => [...(arrival && !arrival.joined ? [arrival] : []), ...lateArrivals];
      const open = () => [...(launch?.pending ? [launch.settled] : []), ...closes().filter((entry) => !entry.done).map((entry) => entry.work)];
      for (let work = open(); work.length; work = open()) {
        try { await withinDeadline(Promise.all(work), Math.max(0, end - Date.now()), "Workbook launch and close join"); }
        catch {
          const pending = closes().filter((entry) => !entry.done).length;
          const failure = new Error(`Workbook launch or close unresolved after ${ms} ms (launch ${launch?.pending ? "pending" : "settled"}, ${
            pending} of ${closes().length} closes pending); retained paths: ${retainedPaths()}`);
          reportLate(failure.message);
          return [failure];
        }
      }
      // Only finished work is read here, so nothing after the deadline is awaited.
      const failures: unknown[] = [];
      if (arrival && !arrival.joined && arrival.done) {
        arrival.joined = true;
        const closeFailures = await arrival.work;
        reportLate(`Workbook app close after settlement ${arrival.lifetime.isClosed() ? "confirmed" : "not confirmed"}; retained paths: ${retainedPaths()}`, closeFailures);
        failures.push(...closeFailures);
      }
      for (const entry of lateArrivals) if (entry.done) failures.push(...await entry.work);
      return failures;
    },
    /**
     * Close the owned app through its handles within deadlines. The copy, profile and home are removed only after the
     * launch settled and the owned process closed (exit and pipe closure); otherwise every retained path is reported.
     */
    async settle(deadlines: FixtureDeadlines = FIXTURE_DEADLINES): Promise<{ closed: boolean; failures: unknown[] }> {
      if (phase !== "open") throw new Error("The workbook fixture settles once");
      phase = "settling";
      settleDeadlines = deadlines;
      const end = Date.now() + deadlines.shutdownMs + deadlines.closeMs + deadlines.launchMs;
      const remaining = () => Math.max(0, end - Date.now());
      const failures: unknown[] = [];
      if (owned) failures.push(...await closeOwned(owned, deadlines));
      if (launch?.pending) {
        try { await withinDeadline(launch.settled, Math.min(deadlines.launchMs, remaining()), "Workbook app launch settlement"); }
        catch (error) { failures.push(error); }
      }
      if (arrival) {
        try {
          failures.push(...await withinDeadline(arrival.work, remaining(), "Workbook app close after a late arrival"));
          arrival.joined = true;
        } catch (error) { failures.push(error); }
      }
      phase = "settled";
      const reason = launch?.pending ? "the launch is still in progress"
        : started && !owned ? "a child may exist without an owned app"
          : owned && !owned.isClosed() ? "the owned app did not close" : undefined;
      if (reason) {
        failures.push(new Error(`Workbook fixture paths retained because ${reason}: ${retainedPaths()}`));
        const pending = owned;
        if (pending && !pending.isClosed()) {
          void pending.closed.then(() => reportLate(`Workbook app closed after its fixture settled; retained paths: ${retainedPaths()}`));
        }
        return { closed: false, failures };
      }
      for (const entry of seededPaths) {
        try { await withinDeadline(Promise.resolve().then(entry.remove), deadlines.removeMs, `Removal of ${entry.path}`); }
        catch (error) { failures.push(new Error(`Workbook fixture path left at ${entry.path}`, { cause: error })); }
      }
      try { dispose(); } catch (error) { failures.push(new Error(`Workbook fixture path left at ${root}`, { cause: error })); }
      return { closed: true, failures };
    },
  };
}
