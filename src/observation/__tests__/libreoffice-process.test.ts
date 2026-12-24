import { EventEmitter } from "node:events";
import { createHash } from "node:crypto";
import { PassThrough } from "node:stream";
import { basename, dirname, join, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { chmod, mkdtemp, mkdir, writeFile, readFile, rm, stat, symlink } from "node:fs/promises";
import childProcess, { spawn, spawnSync, execFile } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import type { ChildProcess } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { VerifiedDocumentEngineInstallation } from "../../main/document-engine-installation.js";
import { PREVIEW_DOCUMENT_LIMITS } from "../../shared/preview-document.js";
import { TOOL_TIMEOUT_POLICY } from "../../shared/tool-timeout-policy.js";
import { afterQueuedCallbacks, deferred } from "../../__tests__/support/deferred.js";
import { setProcessPlatform } from "../../__tests__/support/process-platform.js";

const HOST_PLATFORM = process.platform;
const residentStartup = { publish: true };
/** `squat`: an entry someone else made appears at the resident's pipe name before its start checks that name. */
const pipeFixture = vi.hoisted(() => ({ squat: false, squatted: [] as string[] }));
const javaFixture = vi.hoisted(() => ({ home: undefined as string | undefined, broken: false, registrationFails: false }));
const engineRegistration = vi.hoisted(() => ({ beforeRetain: undefined as (() => void) | undefined }));
// win32 chmod maps only the read-only attribute, so a 0o400 create reads back as 0o444 (r--r--r--).
const READ_ONLY_FILE_MODE = process.platform === "win32" ? 0o444 : 0o400;

vi.mock("../../main/managed-child-processes.js", async original => {
  const actual = await original<typeof import("../../main/managed-child-processes.js")>();
  const spawnManaged: typeof actual.spawnManaged = vi.fn();
  return {
    ...actual,
    spawnManaged,
    // The fakes stand in for the office behind the launch gate; the gate has its own tests.
    spawnGatedManagedProcess: async (...[command, args, options, { label, onSpawn }]: Parameters<typeof actual.spawnGatedManagedProcess>) =>
      spawnManaged(command, args, options, { label, killProcessGroup: true }, onSpawn),
    forceKillManagedChildProcess: vi.fn(),
    observeManagedProcessGroup: (child: ChildProcess, scope?: Parameters<typeof actual.observeManagedProcessGroup>[1]) => {
      const group = actual.observeManagedProcessGroup(child, scope);
      if (child.pid !== undefined) return group;
      return { ...group, confirmExit: (reason: string) => {
        (child as unknown as ProcessFixture).end(null, "SIGKILL");
        return group.confirmExit(reason);
      } };
    },
  };
});
vi.mock("../../main/process-group-reaper.js", () => ({
  createProcessGroupReaper: () => ({ retain: () => engineRegistration.beforeRetain?.(), release: () => {}, shutdown: () => {} }),
}));
vi.mock("../../main/codex-executable-location.js", async original => ({
  ...await original<typeof import("../../main/codex-executable-location.js")>(),
  createPrivateTempDirectory: () => mkdtemp(join(directory, "session-")),
}));
vi.mock("node:fs/promises", async importOriginal => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  // A regular fixture file stands in for the instance's private UNIX socket.
  return { ...actual, lstat: vi.fn(async (path, ...args) => {
    if (!String(path).includes("OSL_PIPE_")) return actual.lstat(path, ...args);
    if (pipeFixture.squat) {
      pipeFixture.squat = false;
      await actual.writeFile(path, "not this resident's");
      pipeFixture.squatted.push(String(path));
    }
    return Object.assign(await actual.lstat(path), { isSocket: (): boolean => true, isFile: (): boolean => false });
  }),
    realpath: vi.fn(async (path, ...args) => javaFixture.home && String(path).includes("fixture-java")
      ? javaFixture.home : actual.realpath(path, ...args)),
    readdir: vi.fn(async (path, ...args) => ["/Library/Java/JavaVirtualMachines", "/usr/lib/jvm", "/usr/java"].includes(String(path))
      ? javaFixture.home ? [{ name: "fixture-java", isDirectory: (): boolean => true, isSymbolicLink: (): boolean => false }] : []
      : actual.readdir(path, ...args)),
  };
});

import { LibreOfficeSessionPool, sweepStaleDocumentEngineRuntimes } from "../libreoffice-process.js";

/** Where the office binds a resident's single-instance pipe: the shared temp on POSIX, named for its profile URL. */
const sharedPipes = new Set<string>();
function instancePipe(child: { ipc: string; profile: string }): string {
  if (process.platform === "win32") return join(child.ipc, "OSL_PIPE_501_SingleOfficeIPC_fixture");
  const digest = createHash("md5").update(Buffer.from(pathToFileURL(child.profile).href, "utf16le")).digest();
  const hash = [...digest].map(byte => byte.toString(16)).join("");
  const pipe = join(process.platform === "darwin" ? "/private/tmp" : "/tmp", `OSL_PIPE_${process.getuid?.()}_SingleOfficeIPC_${hash}`);
  // A case whose exit stays unconfirmed keeps its resources by contract; the fixture's shared-temp files go here.
  sharedPipes.add(pipe);
  return pipe;
}
import { __resetManagedChildProcessesForTest, spawnManaged, forceKillManagedChildProcess } from "../../main/managed-child-processes.js";
import { fakeFixtureAclTransport, installFixtureAclTransport } from "../../__tests__/support/native-executable.js";
import { _setWindowsAclTransportForTest } from "../../main/windows-acl-host.js";

const managed = await vi.importActual<typeof import("../../main/managed-child-processes.js")>("../../main/managed-child-processes.js");

interface ConversionJob { source: string; outputDirectory: string; extension: string; filter: string; inputFilter?: string }

interface ProcessFixture extends EventEmitter {
  stdout: PassThrough;
  stderr: PassThrough;
  ended: boolean;
  args: readonly string[];
  profile: string;
  ipc: string;
  resident: boolean;
  holder?: string;
  job?: ConversionJob;
  end(code?: number | null, signal?: NodeJS.Signals | null): void;
}

let directory: string;
let installation: VerifiedDocumentEngineInstallation;
let pool: LibreOfficeSessionPool;
let children: ProcessFixture[];
let createProcessFixture: (command: string, args: readonly string[]) => ProcessFixture;
let conversion: (client: ProcessFixture, resident: ProcessFixture) => Promise<void>;
let readiness: (client: ProcessFixture, resident: ProcessFixture) => Promise<void>;

const residents = (): ProcessFixture[] => children.filter(child => child.resident);
const jobs = (): ProcessFixture[] => children.filter(child => child.job && !child.job.source.endsWith(".fodt"));
const probes = (): ProcessFixture[] => children.filter(child => child.job?.source.endsWith(".fodt"));

function destination(job: ConversionJob): string {
  return join(job.outputDirectory, basename(job.source).replace(/\.[^.]+$/u, `.${job.extension}`));
}

/** The forwarding client exits after the resident prints its receipt and writes the export. */
async function publish(client: ProcessFixture, resident: ProcessFixture): Promise<void> {
  const job = client.job!;
  resident.stdout.write(`convert ${job.source} as a Writer document -> ${destination(job)} using filter : ${job.filter}\n`);
  await writeFile(destination(job), job.extension === "pdf" ? "%PDF-1.4\nprivate preview\n" : `${job.extension} export`);
  client.end();
}

function parseJob(args: readonly string[]): ConversionJob {
  const conversionIndex = args.indexOf("--convert-to");
  const [extension, filter] = args[conversionIndex + 1]!.split(/:(.*)/su);
  const inputFilter = args.find(argument => argument.startsWith("--infilter="))?.slice("--infilter=".length);
  return { source: args.at(-1)!, outputDirectory: args[args.indexOf("--outdir") + 1]!, extension: extension!, filter: filter!,
    ...(inputFilter ? { inputFilter } : {}) };
}

async function eventually(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  throw new Error("Expected process boundary was not reached.");
}

beforeEach(async () => {
  vi.clearAllMocks();
  if (HOST_PLATFORM === "win32") installFixtureAclTransport(fakeFixtureAclTransport(execFile));
  javaFixture.home = undefined;
  javaFixture.broken = false;
  javaFixture.registrationFails = false;
  residentStartup.publish = true;
  directory = await mkdtemp(join(tmpdir(), "engine-process-contract-"));
  const root = join(directory, "runtime");
  await mkdir(root);
  installation = {
    root, executable: join(root, "soffice"), unopkg: join(root, "unopkg"), version: "26.8.1",
    extensionPath: join(root, "importer.oxt"), extensionSha256: "0".repeat(64),
    assertCurrent: vi.fn(), verifyBeforeSpawn: vi.fn(async signal => { signal.throwIfAborted(); }),
  };
  children = [];
  conversion = publish;
  readiness = publish;
  createProcessFixture = (command, args) => {
    const emitter = new EventEmitter() as ProcessFixture;
    emitter.stdout = new PassThrough();
    emitter.stderr = new PassThrough();
    emitter.args = args;
    emitter.ended = false;
    const profileArgument = args.find(argument => argument.startsWith("-env:UserInstallation="));
    emitter.profile = profileArgument ? fileURLToPath(profileArgument.slice("-env:UserInstallation=".length)) : children[0]?.profile ?? "";
    emitter.ipc = args.find(argument => argument.startsWith("-env:OSL_SOCKET_PATH="))?.slice("-env:OSL_SOCKET_PATH=".length) ?? "";
    emitter.resident = command === installation.executable && !args.includes("--convert-to") && args.at(-1)!.endsWith(".fodt");
    emitter.end = (code = 0, signal = null) => {
      if (emitter.ended) return;
      emitter.ended = true;
      emitter.emit("close", code, signal);
    };
    children.push(emitter);
    if (emitter.resident) {
      // The real instance publishes its private single-instance pipe (the lstat mock reports it as a socket) and
      // locks the holder document once that document is in a frame.
      emitter.holder = args.at(-1)!;
      if (residentStartup.publish) void Promise.all([writeFile(instancePipe(emitter), ""),
        writeFile(join(dirname(emitter.holder), `.~lock.${basename(emitter.holder)}#`), "")]);
    } else if (command === installation.executable && args.includes("--convert-to")) {
      emitter.job = parseJob(args);
      queueMicrotask(() => {
        const resident = [...residents()].reverse().find(candidate => candidate.profile === emitter.profile && !candidate.ended);
        if (!resident) { emitter.stderr.write("no resident"); emitter.end(1); return; }
        const handler = emitter.job!.source.endsWith(".fodt") ? readiness : conversion;
        void handler(emitter, resident).catch(error => { emitter.stderr.write(String(error)); emitter.end(1); });
      });
    }
    else if (command.endsWith(sep + join("bin", "java"))) queueMicrotask(() => { emitter.stderr.write(javaFixture.broken ? "runtime cannot start" : 'openjdk version "17.0.1"'); emitter.end(javaFixture.broken ? 1 : 0); });
    else if (args.includes("add") || args.includes("list")) queueMicrotask(() => {
      if (javaFixture.registrationFails) { emitter.stderr.write("ERROR: unopkg failed."); emitter.end(1); return; }
      emitter.stdout.write("H2Orestart registered");
      emitter.end();
    });
    return emitter;
  };
  vi.mocked(spawnManaged).mockImplementation((command, args, _options, _track, acquire) => {
    const child = createProcessFixture(command, args) as unknown as ChildProcess;
    acquire?.(child);
    return child;
  });
  vi.mocked(forceKillManagedChildProcess).mockImplementation(child => { (child as unknown as ProcessFixture).end(null, "SIGKILL"); });
  pool = new LibreOfficeSessionPool();
});

afterEach(async () => { pipeFixture.squat = false; for (const pipe of pipeFixture.squatted.splice(0)) await rm(pipe, { force: true }); await pool.dispose(); for (const pipe of sharedPipes) await rm(pipe, { force: true }); sharedPipes.clear(); if (HOST_PLATFORM === "win32") _setWindowsAclTransportForTest(undefined); await rm(directory, { recursive: true, force: true }); });

function mockManagedEngineGroup(startResident = false) {
  setProcessPlatform("linux");
  // The simulated POSIX engine names its pipe by uid; a Windows host has no getuid, so the fixture lends one.
  const lentUid = process.getuid === undefined;
  if (lentUid) process.getuid = () => 501;
  const groupPid = 14002;
  const launched = deferred<EventEmitter>();
  let child: EventEmitter | undefined;
  let groupAlive = true;
  const nativeKill = process.kill;
  const kill = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
    if (Math.abs(pid) !== groupPid) return nativeKill(pid, signal);
    if (!groupAlive) throw Object.assign(new Error("Group exited"), { code: "ESRCH" });
    if (signal === 0) return true;
    throw Object.assign(new Error("Group still running"), { code: "EPERM" });
  });
  vi.mocked(spawnManaged).mockImplementationOnce((...args) => {
    const acquired = Object.assign(startResident ? createProcessFixture(args[0], args[1]) : new EventEmitter(), {
      pid: groupPid, spawnfile: "/fixture-engine", exitCode: null, signalCode: null,
    });
    child = acquired;
    const spawnFixture = vi.spyOn(childProcess, "spawn").mockReturnValueOnce(acquired as unknown as ChildProcess);
    syncBuiltinESMExports();
    try { return managed.spawnManaged(...args); }
    finally {
      spawnFixture.mockRestore();
      syncBuiltinESMExports();
      launched.resolve(acquired);
    }
  });
  const markGroupGone = (): void => { groupAlive = false; };
  return { pid: groupPid, launched, kill, markGroupGone, restore: async () => {
    markGroupGone();
    child?.emit("close", null, "SIGKILL");
    if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(TOOL_TIMEOUT_POLICY.processGroupPollMs);
    await pool.dispose().catch(() => {});
    pool = new LibreOfficeSessionPool();
    engineRegistration.beforeRetain = undefined;
    __resetManagedChildProcessesForTest();
    kill.mockRestore();
    if (lentUid) delete (process as { getuid?: () => number }).getuid;
    setProcessPlatform(HOST_PLATFORM);
    vi.useRealTimers();
  } };
}

describe("private conversion process ownership", () => {
  it.each([
    "verifier resolves",
    "verifier rejects",
    "verifier throws synchronously",
    "caller cancels",
    "timer fires first",
    "final identity returns",
    "final identity throws",
  ] as const)(
    "classifies launch verification when %s", async path => {
      const deadlineMs = TOOL_TIMEOUT_POLICY.documentEngineLaunchVerificationMs;
      const caller = new AbortController();
      const cancellation = new Error("Request cancelled.");
      const integrityError = new Error("Installation identity changed.");
      const entered = deferred<AbortSignal>();
      const verification = deferred<void>();
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
      const clock = vi.spyOn(performance, "now").mockReturnValue(0);
      const expire = (): void => { clock.mockReturnValue(deadlineMs); };
      const reachesFinalIdentity = path === "final identity returns" || path === "final identity throws";
      if (reachesFinalIdentity) {
        vi.mocked(installation.assertCurrent).mockImplementationOnce(() => {}).mockImplementationOnce(() => {
          expire();
          if (path === "final identity throws") throw integrityError;
        });
      }
      vi.mocked(installation.verifyBeforeSpawn).mockImplementationOnce(signal => {
        entered.resolve(signal);
        if (path === "verifier throws synchronously") {
          expire();
          throw integrityError;
        }
        if (path === "verifier rejects") return verification.promise.then(() => { throw integrityError; });
        return verification.promise;
      });
      try {
        const result = pool.prepare(installation, "verification-settlement", "docx", caller.signal)
          .catch((error: unknown) => error);
        const verificationSignal = await entered.promise;
        expect(verificationSignal.aborted).toBe(false);
        expect(vi.getTimerCount()).toBe(1);
        if (path === "timer fires first") {
          await vi.advanceTimersByTimeAsync(deadlineMs - 1);
          expect(verificationSignal.aborted).toBe(false);
          await vi.advanceTimersByTimeAsync(1);
        } else if (path === "caller cancels") {
          expire();
          caller.abort(cancellation);
        } else if (path !== "verifier throws synchronously") {
          if (!reachesFinalIdentity) expire();
          verification.resolve();
        }
        if (path === "caller cancels") {
          await expect(result).resolves.toBe(cancellation);
        } else {
          await expect(result).resolves.toMatchObject({ name: "TableDocumentError", code: "engine-verification-timeout" });
        }
        expect(verificationSignal.aborted).toBe(true);
        expect(verificationSignal.reason).toBe(await result);
      } finally {
        verification.resolve();
        clock.mockRestore();
        vi.useRealTimers();
      }
      await afterQueuedCallbacks();
      expect(installation.assertCurrent).toHaveBeenCalledTimes(reachesFinalIdentity ? 2 : 1);
      expect(spawnManaged).not.toHaveBeenCalled();
    },
  );

  it.each(["verifier rejects", "verifier throws synchronously", "final identity throws"] as const)(
    "preserves the in-budget integrity error when %s", async path => {
      const integrityError = new Error("Installation identity changed.");
      const entered = deferred<AbortSignal>();
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
      vi.mocked(installation.verifyBeforeSpawn).mockImplementationOnce(signal => {
        entered.resolve(signal);
        if (path === "verifier rejects") return Promise.reject(integrityError);
        if (path === "verifier throws synchronously") throw integrityError;
        return Promise.resolve();
      });
      if (path === "final identity throws") {
        vi.mocked(installation.assertCurrent).mockImplementationOnce(() => {}).mockImplementationOnce(() => {
          throw integrityError;
        });
      }
      try {
        await expect(pool.prepare(installation, "verification-error", "docx", new AbortController().signal))
          .rejects.toBe(integrityError);
        expect((await entered.promise).aborted).toBe(false);
        expect(spawnManaged).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("excludes pre-spawn verification from the unchanged conversion deadline", async () => {
    const signal = new AbortController().signal;
    await pool.prepare(installation, "conversion-timeout", "docx", signal);
    const entered = deferred<AbortSignal>();
    const verification = deferred<void>();
    const launched = deferred<void>();
    vi.mocked(installation.verifyBeforeSpawn).mockImplementationOnce(verificationSignal => {
      entered.resolve(verificationSignal);
      return verification.promise;
    });
    conversion = async () => { launched.resolve(); };
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    try {
      const result = pool.convert(installation, "conversion-timeout", Buffer.from("input"), "docx", signal)
        .catch((error: unknown) => error);
      await entered.promise;
      const verificationMs = 20_000;
      await vi.advanceTimersByTimeAsync(verificationMs);
      verification.resolve();
      await launched.promise;
      await vi.advanceTimersByTimeAsync(TOOL_TIMEOUT_POLICY.documentEngineConversionMs - 1);
      expect(jobs().at(-1)?.ended).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await expect(result).resolves.toMatchObject({ code: "parse-timeout", message: "Document engine conversion timed out." });
    } finally {
      verification.resolve();
      vi.useRealTimers();
    }
  });

  it("keeps one resident profile and revalidates each launch while preserving the immutable input", async () => {
    const input = Buffer.from("admitted bytes");
    let received: Buffer | undefined;
    conversion = async (client, resident) => {
      const source = client.job!.source;
      received = await readFile(source);
      expect((await stat(source)).mode & 0o777).toBe(READ_ONLY_FILE_MODE);
      await publish(client, resident);
    };
    expect((await pool.convert(installation, "one", input, "docx", new AbortController().signal)).pdf.toString()).toContain("%PDF-");
    await pool.convert(installation, "one", input, "pptx", new AbortController().signal);
    expect(received).toEqual(input);
    expect(input.toString()).toBe("admitted bytes");
    expect(residents()).toHaveLength(1);
    expect(children.some(child => child.args.some(arg => arg.startsWith("--accept=")))).toBe(false);
    expect(children[1].job).toMatchObject({ extension: "pdf", filter: "writer_pdf_Export" });
    expect(probes()).toHaveLength(1);
    expect(jobs().map(child => child.job!.filter)).toEqual(["writer_pdf_Export", "impress_pdf_Export"]);
    expect(new Set(children.map(child => child.profile)).size).toBe(1);
    const launches = vi.mocked(spawnManaged).mock.invocationCallOrder;
    const verifications = vi.mocked(installation.verifyBeforeSpawn).mock.invocationCallOrder;
    const identityChecks = vi.mocked(installation.assertCurrent).mock.invocationCallOrder;
    expect(launches).toHaveLength(4);
    expect(verifications).toHaveLength(launches.length);
    expect(identityChecks).toHaveLength(launches.length + 1);
    for (const [index, launch] of launches.entries()) {
      expect(verifications[index]).toBeGreaterThan(launches[index - 1] ?? 0);
      expect(identityChecks[index + 1]).toBeGreaterThan(verifications[index]);
      expect(identityChecks[index + 1]).toBeLessThan(launch);
    }
    const profile = children[0].profile;
    const settings = await readFile(join(profile, "user", "registrymodifications.xcu"), "utf8");
    expect(settings).toMatch(/Security\/Scripting">(?:(?!<\/item>)[\s\S])*<prop oor:name="BlockUntrustedRefererLinks" oor:op="fuse"><value>true<\/value><\/prop>/);
    expect(JSON.parse(await readFile(join(dirname(dirname(profile)), "owner.json"), "utf8")))
      .toEqual({ kind: "ave-document-engine-runtime", pid: process.pid });
    // Owner decision 2026-11-28: the installed app itself is started, with no sandbox launcher in front of it.
    for (const [command, , options] of vi.mocked(spawnManaged).mock.calls) {
      expect(command).toBe(installation.executable);
      expect(options.env?.HOME).toBe(options.cwd);
      expect(options.env?.SAL_USE_VCLPLUGIN).toBe("svp");
    }
  });

  it("waits for the resident's readiness probe before staging admitted bytes", async () => {
    let resume!: () => void;
    const hold = new Promise<void>(resolve => { resume = resolve; });
    readiness = async (client, resident) => { await hold; if (!client.ended) await publish(client, resident); };
    const pending = pool.convert(installation, "one", Buffer.from("bytes"), "docx", new AbortController().signal);
    await eventually(() => probes().length === 1);
    expect(jobs()).toHaveLength(0);
    resume();
    await pending;
    expect(jobs()).toHaveLength(1);
  });

  // Host-skipped on Windows: there the office pipe is a named pipe with no /tmp name to squat, so the start has no such check.
  it.skipIf(HOST_PLATFORM === "win32")("refuses a start whose pipe name is taken, by name, and leaves that entry alone", async () => {
    pipeFixture.squat = true;
    await expect(pool.prepare(installation, "one", "docx", new AbortController().signal))
      .rejects.toMatchObject({ code: "engine-failed", message: "Document engine instance pipe name is already in use." });
    expect(residents()).toHaveLength(0);
    const [squatted] = pipeFixture.squatted;
    if (!squatted) throw new Error("Expected the squatted pipe name.");
    expect(await readFile(squatted, "utf8")).toBe("not this resident's");
  });

  it("forwards nothing until the resident's holder document is framed and its pipe exists", async () => {
    residentStartup.publish = false;
    const pending = pool.convert(installation, "one", Buffer.from("bytes"), "docx", new AbortController().signal);
    await eventually(() => residents().length === 1);
    const resident = residents()[0];
    const pipe = instancePipe(resident);
    await writeFile(pipe, "");
    await new Promise(resolve => setTimeout(resolve, 250));
    expect(probes()).toHaveLength(0);
    await writeFile(join(dirname(resident.holder!), `.~lock.${basename(resident.holder!)}#`), "");
    await pending;
    expect(probes()).toHaveLength(1);
    expect(dirname(resident.holder!)).toBe(join(dirname(resident.ipc), "holder"));
    // The office leaves its shared-temp pipe behind when killed: the resident's receipt removes it.
    await pool.releaseSession("one");
    if (process.platform !== "win32") await expect(stat(pipe)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("forwards host-selected recalculation exports for workbooks", async () => {
    const xlsx = await pool.convert(installation, "one", Buffer.from("xlsx"), "xlsx", new AbortController().signal);
    const ods = await pool.convert(installation, "one", Buffer.from("ods"), "ods", new AbortController().signal);
    expect(xlsx).toMatchObject({ pdf: Buffer.alloc(0) });
    expect(xlsx.recalculated?.toString()).toBe("xlsx export");
    expect(ods.recalculated?.toString()).toBe("ods export");
    expect(jobs().map(child => child.job!.filter)).toEqual(["Calc MS Excel 2007 XML", "calc8"]);
    expect(residents()).toHaveLength(1);
  });

  it("serializes one session while independent sessions keep separate profiles", async () => {
    let resume!: () => void;
    const hold = new Promise<void>(resolve => { resume = resolve; });
    let requests = 0;
    conversion = async (client, resident) => { if (++requests === 1) await hold; if (!client.ended) await publish(client, resident); };
    const first = pool.convert(installation, "one", Buffer.from("first"), "docx", new AbortController().signal);
    await eventually(() => requests === 1);
    const second = pool.convert(installation, "one", Buffer.from("second"), "docx", new AbortController().signal);
    const other = pool.convert(installation, "two", Buffer.from("other"), "docx", new AbortController().signal);
    await other;
    expect(requests).toBe(2);
    expect(new Set(children.map(child => child.profile)).size).toBe(2);
    resume();
    await Promise.all([first, second]);
    expect(requests).toBe(3);
  });

  it("drops a cancelled queued request before a second launch and preserves the active request", async () => {
    let resume!: () => void;
    const hold = new Promise<void>(resolve => { resume = resolve; });
    conversion = async (client, resident) => { await hold; if (!client.ended) await publish(client, resident); };
    const active = pool.convert(installation, "one", Buffer.from("active"), "docx", new AbortController().signal);
    await eventually(() => jobs().length === 1);
    const controller = new AbortController();
    const queued = pool.convert(installation, "one", Buffer.from("queued"), "docx", controller.signal);
    controller.abort(new Error("queued request cancelled"));
    await expect(queued).rejects.toThrow("queued request cancelled");
    expect(forceKillManagedChildProcess).not.toHaveBeenCalled();
    resume();
    await active;
    expect(children).toHaveLength(3);
  });

  it("rebuilds private process state after an ordinary superseding cancellation", async () => {
    let resume!: () => void;
    const hold = new Promise<void>(resolve => { resume = resolve; });
    conversion = async (client, resident) => { await hold; if (!client.ended) await publish(client, resident); };
    const controller = new AbortController();
    const first = pool.convert(installation, "one", Buffer.from("old"), "docx", controller.signal);
    await eventually(() => jobs().length === 1);
    const oldProfile = children[0].profile;
    controller.abort(new Error("superseded"));
    await expect(first).rejects.toThrow("superseded");
    resume();
    conversion = publish;
    await pool.convert(installation, "one", Buffer.from("new"), "docx", new AbortController().signal);
    expect(residents()[1].profile).not.toBe(oldProfile);
    expect(children[0].ended).toBe(true);
    await expect(stat(oldProfile)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("reports an unexpected resident exit and does not silently restart it", async () => {
    await pool.convert(installation, "one", Buffer.from("bytes"), "docx", new AbortController().signal);
    children[0].end(1);
    await expect(pool.convert(installation, "one", Buffer.from("bytes"), "docx", new AbortController().signal))
      .rejects.toMatchObject({ code: "engine-failed" });
    expect(children).toHaveLength(3);
  });

  it.each(["refused document", "ended resident", "app admitted anew"] as const)("replaces the instance for the next document after: %s", async (cause) => {
    const signal = new AbortController().signal;
    const convert = () => pool.convert(installation, "one", Buffer.from("bytes"), "docx", signal);
    if (cause === "refused document") {
      const good = conversion;
      conversion = async (client, resident) => {
        resident.stderr.write("Error: Please verify input parameters... (SfxBaseModel::impl_store failed)\n");
        await publish(client, resident);
      };
      await expect(convert()).rejects.toMatchObject({ code: "engine-failed" });
      conversion = good;
    } else {
      await convert();
      expect(pool.isReusable("one")).toBe(true);
      await pool.replaceStale("one", installation);
      expect(residents()).toHaveLength(1);
      if (cause === "ended resident") children[0].end(1);
      else installation = { ...installation };
    }
    if (cause !== "app admitted anew") expect(pool.isReusable("one")).toBe(false);
    await pool.replaceStale("one", installation);
    await convert();
    expect(residents().map(({ ended }) => ended)).toEqual([true, false]);
  });

  it("rejects a forwarded conversion whose promised document output is missing", async () => {
    conversion = async (client, resident) => {
      const job = client.job!;
      resident.stdout.write(`convert ${job.source} as a Writer document -> ${destination(job)} using filter : ${job.filter}\n`);
      client.end();
    };
    await expect(pool.convert(installation, "one", Buffer.from("bytes"), "docx", new AbortController().signal))
      .rejects.toMatchObject({ code: "engine-failed", message: "Document engine did not produce the expected output." });
    expect(children[0].ended).toBe(true);
    expect(children).toHaveLength(3);
  });

  it("rejects a conversion the resident reported as failed even though the client exited cleanly", async () => {
    conversion = async (client, resident) => {
      resident.stderr.write("Error: Please verify input parameters... (SfxBaseModel::impl_store failed)\n");
      await publish(client, resident);
    };
    await expect(pool.convert(installation, "one", Buffer.from("bytes"), "docx", new AbortController().signal))
      .rejects.toMatchObject({ code: "engine-failed", message: "Document engine rejected the conversion." });
  });

  it("refuses a client that performed the conversion itself instead of forwarding it", async () => {
    conversion = async client => {
      const job = client.job!;
      client.stdout.write(`convert ${job.source} as a Writer document -> ${destination(job)} using filter : ${job.filter}\n`);
      await writeFile(destination(job), "%PDF-1.4\n");
      client.end();
    };
    await expect(pool.convert(installation, "one", Buffer.from("bytes"), "docx", new AbortController().signal))
      .rejects.toMatchObject({ code: "engine-failed", message: "Document engine conversion bypassed the session instance." });
  });

  it("requires the resident's receipt before accepting a forwarded export", async () => {
    conversion = async client => {
      await writeFile(destination(client.job!), "%PDF-1.4\n");
      client.end();
    };
    await expect(pool.convert(installation, "one", Buffer.from("bytes"), "docx", new AbortController().signal))
      .rejects.toMatchObject({ code: "engine-failed", message: "Document engine session instance did not acknowledge the conversion." });
  });

  it("rejects an unavailable importer runtime explicitly and still permits another format", async () => {
    await expect(pool.convert(installation, "one", Buffer.from("hwp"), "hwp", new AbortController().signal))
      .rejects.toMatchObject({ code: "engine-runtime-unavailable" });
    await pool.convert(installation, "one", Buffer.from("docx"), "docx", new AbortController().signal);
    expect(residents()).toHaveLength(2);
  });

  it("registers the pinned importer only from a read-only private input copy", async () => {
    const home = join(directory, "java");
    await mkdir(join(home, "bin"), { recursive: true });
    await writeFile(join(home, "bin", "java"), "test runtime", { mode: 0o500 });
    await writeFile(join(home, "release"), 'JAVA_VERSION="17.0.1"\n');
    javaFixture.home = home;
    const extension = Buffer.from("authenticated import extension");
    await writeFile(installation.extensionPath, extension);
    installation = { ...installation, extensionSha256: createHash("sha256").update(extension).digest("hex") };
    const result = await pool.convert(installation, "one", Buffer.from("HWP admitted bytes"), "hwp", new AbortController().signal);
    expect(result.pdf.toString()).toContain("%PDF-");
    expect(result.structured?.toString()).toBe("odt export");
    expect(jobs().map(child => [child.job!.extension, child.job!.inputFilter])).toEqual([["pdf", "Hwp2002_Reader"], ["odt", "Hwp2002_Reader"]]);
    const add = vi.mocked(spawnManaged).mock.calls.find(call => call[1].includes("add"))!;
    const staged = add[1].at(-1)!;
    expect(add[0]).toBe(installation.unopkg);
    expect(dirname(staged)).toBe(join(dirname(add[2].cwd as string), "input"));
    expect(staged).not.toBe(installation.extensionPath);
    expect((await stat(staged)).mode & 0o777).toBe(READ_ONLY_FILE_MODE);
    expect(await readFile(staged)).toEqual(extension);
    expect(add[2].env?.UNO_JAVA_JFW_JREHOME).toMatch(/^file:/u);
  });

  it("reports a broken importer runtime and recovers ordinary conversion on the next request", async () => {
    const home = join(directory, "java");
    await mkdir(join(home, "bin"), { recursive: true });
    await writeFile(join(home, "bin", "java"), "test runtime", { mode: 0o500 });
    await writeFile(join(home, "release"), 'JAVA_VERSION="17.0.1"\n');
    javaFixture.home = home;
    javaFixture.broken = true;
    await expect(pool.convert(installation, "one", Buffer.from("hwp"), "hwp", new AbortController().signal))
      .rejects.toMatchObject({ code: "engine-runtime-unavailable" });
    await pool.convert(installation, "one", Buffer.from("docx"), "docx", new AbortController().signal);
    expect(residents()).toHaveLength(2);
  });

  it("reports failed importer registration as an unavailable runtime without poisoning the session", async () => {
    const home = join(directory, "java");
    await mkdir(join(home, "bin"), { recursive: true });
    await writeFile(join(home, "bin", "java"), "test runtime", { mode: 0o500 });
    await writeFile(join(home, "release"), 'JAVA_VERSION="17.0.1"\n');
    javaFixture.home = home;
    javaFixture.registrationFails = true;
    const extension = Buffer.from("authenticated import extension");
    await writeFile(installation.extensionPath, extension);
    installation = { ...installation, extensionSha256: createHash("sha256").update(extension).digest("hex") };
    await expect(pool.convert(installation, "one", Buffer.from("hwp"), "hwp", new AbortController().signal))
      .rejects.toMatchObject({ code: "engine-runtime-unavailable", message: "Document importer registration failed in the private profile." });
    await pool.convert(installation, "one", Buffer.from("docx"), "docx", new AbortController().signal);
    expect(residents()).toHaveLength(2);
  });

  it.each(["startup", "existing runtime"] as const)("retains the files after live-group registration failure during %s", async entry => {
    const controller = new AbortController();
    if (entry === "existing runtime") await pool.prepare(installation, "one", "docx", controller.signal);
    const group = mockManagedEngineGroup();
    engineRegistration.beforeRetain = () => {
      if (entry === "existing runtime") controller.abort(new Error("Stopped during registration"));
      throw new Error("Injected engine registration failure");
    };
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const request = entry === "startup"
      ? pool.prepare(installation, "one", "docx", controller.signal)
      : pool.convert(installation, "one", Buffer.from("retained input"), "docx", controller.signal);
    const settlement = request.catch((error: unknown) => error);
    try {
      const child = await group.launched.promise;
      child.emit("close", null, "SIGKILL");
      await vi.advanceTimersByTimeAsync(TOOL_TIMEOUT_POLICY.processTreeKillMs);
      const verdict = await settlement;
      expect(verdict).toMatchObject({ code: "engine-termination-unverified", message: "Document engine termination was not confirmed." });
      expect(group.kill).toHaveBeenCalledWith(-group.pid, 0);
      const launch = vi.mocked(spawnManaged).mock.calls.at(-1);
      if (!launch) throw new Error("Expected an acquired engine launch.");
      expect((await stat(dirname(launch[2].cwd as string))).isDirectory()).toBe(true);
      if (entry === "existing runtime") {
        const input = launch[1].at(-1);
        if (!input) throw new Error("Expected a staged document.");
        expect(await readFile(input, "utf8")).toBe("retained input");
      }
      await expect(pool.releaseSession("one")).rejects.toBe(verdict);
    } finally { await group.restore(); }
  });

  // Host-skipped on Windows: these start a simulated POSIX resident, whose readiness waits for its pipe in /tmp, a folder a
  // Windows host does not have. The termination proof they check is covered there by the registration-failure cases above.
  it.skipIf(HOST_PLATFORM === "win32").each(["missing close", "leader close with a surviving group"] as const)("reports unconfirmed shutdown after %s", async exit => {
    const group = mockManagedEngineGroup(true);
    try {
      await pool.prepare(installation, "one", "docx", new AbortController().signal);
      const child = await group.launched.promise;
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      if (exit !== "missing close") child.emit("close", 0, null);
      let verdict: unknown;
      const release = pool.releaseSession("one").catch((error: unknown) => { verdict = error; });
      if (exit === "missing close") group.markGroupGone();
      await vi.advanceTimersByTimeAsync(TOOL_TIMEOUT_POLICY.processTreeKillMs - 1);
      expect(verdict).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      await afterQueuedCallbacks();
      expect(verdict).toMatchObject({ code: "engine-termination-unverified", message: "Document engine termination was not confirmed." });
      if (exit === "missing close") expect(group.kill).toHaveBeenCalledWith(-group.pid, "SIGKILL");
      else expect(group.kill.mock.calls.every(([, kind]) => kind === 0)).toBe(true);
      const holder = residents()[0]?.holder;
      if (!holder) throw new Error("Expected the resident holder file.");
      expect((await stat(holder)).isFile()).toBe(true);
      await release;
    } finally { await group.restore(); }
  });

  it("refuses empty and over-budget requests without starting a process", async () => {
    await expect(pool.convert(installation, "one", Buffer.alloc(0), "xlsx", new AbortController().signal))
      .rejects.toMatchObject({ code: "corrupt-document" });
    await expect(pool.convert(installation, "one", Buffer.alloc(PREVIEW_DOCUMENT_LIMITS.maxFileBytes + 1), "xlsx", new AbortController().signal))
      .rejects.toMatchObject({ code: "too-large" });
    expect(spawnManaged).not.toHaveBeenCalled();
  });
});

describe("stale private runtime directories", () => {
  async function runtimeDirectory(root: string, name: string, pid: number | undefined, mode = 0o700): Promise<string> {
    const path = join(root, name);
    await mkdir(join(path, "input"), { recursive: true });
    await writeFile(join(path, "input", "source.docx"), "admitted copy", { mode: 0o400 });
    if (pid !== undefined) await writeFile(join(path, "owner.json"), JSON.stringify({ kind: "ave-document-engine-runtime", pid }), { mode: 0o600 });
    await chmod(path, mode);
    return path;
  }

  it("removes only this user's marked directories whose owning process no longer runs", async () => {
    const root = await mkdtemp(join(tmpdir(), "ave-runtime-sweep-"));
    try {
      if (process.platform === "win32") {
        // No POSIX owner identity and no converter runtime on Windows: the sweep owns nothing there.
        await runtimeDirectory(root, "avd-dead", 2 ** 30);
        expect(await sweepStaleDocumentEngineRuntimes(root)).toEqual([]);
        return;
      }
      const exited = spawnSync(process.execPath, ["-e", ""], { env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" } });
      expect(exited.status).toBe(0);
      const dead = await runtimeDirectory(root, "avd-dead", exited.pid);
      const live = await runtimeDirectory(root, "avd-live", process.ppid);
      const self = await runtimeDirectory(root, "avd-self", process.pid);
      const unmarked = await runtimeDirectory(root, "avd-unmarked", undefined);
      const shared = await runtimeDirectory(root, "avd-shared", exited.pid, 0o755);
      const unrelated = await runtimeDirectory(root, "other-dead", exited.pid);
      const target = await runtimeDirectory(root, "link-target", exited.pid);
      await symlink(target, join(root, "avd-link"));
      // The office leaves its pipe behind when killed; the sweep removes the one named for the stale profile only.
      const pipeOf = (directory: string): string => instancePipe({ ipc: "", profile: join(directory, "output", "profile") });
      for (const directory of [dead, live]) {
        await writeFile(pipeOf(directory), "");
        sharedPipes.add(pipeOf(directory));
      }
      // The crashed owner's confined resident outlives it; it is recognised only by that directory's unique profile.
      const orphan = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", "--", `-env:UserInstallation=${pathToFileURL(join(dead, "output", "profile")).href}`],
        { stdio: "ignore", env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" } });
      const bystander = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", "--", `-env:UserInstallation=${pathToFileURL(join(live, "output", "profile")).href}`],
        { stdio: "ignore", env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" } });
      const exitOf = (child: typeof orphan) => new Promise<NodeJS.Signals | null>((resolve) => child.once("exit", (_code, signal) => resolve(signal)));
      const orphanExit = exitOf(orphan);
      try {
        await vi.waitFor(() => expect(orphan.pid).toBeTypeOf("number"));
        expect(await sweepStaleDocumentEngineRuntimes(root)).toEqual([]);
        expect(orphan.exitCode).toBeNull();
        expect(orphan.signalCode).toBeNull();
        expect((await stat(dead)).isDirectory()).toBe(true);
        expect((await stat(pipeOf(dead))).isFile()).toBe(true);
        orphan.kill("SIGTERM");
        expect(await orphanExit).toBe("SIGTERM");
        expect(await sweepStaleDocumentEngineRuntimes(root)).toEqual([dead]);
        expect(bystander.exitCode).toBeNull();
        expect(bystander.signalCode).toBeNull();
      } finally { orphan.kill("SIGKILL"); bystander.kill("SIGKILL"); }
      await expect(stat(dead)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(stat(pipeOf(dead))).rejects.toMatchObject({ code: "ENOENT" });
      expect((await stat(pipeOf(live))).isFile()).toBe(true);
      for (const kept of [live, self, unmarked, shared, unrelated, target]) expect((await stat(kept)).isDirectory()).toBe(true);
    } finally { await rm(root, { recursive: true, force: true }); }
  });
});
