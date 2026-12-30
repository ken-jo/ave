import replies from "./windows-path-facts-replies.json" with { type: "json" };
import { EventEmitter } from "node:events";
import { statSync, writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { useTempPaths } from "../../__tests__/test-helpers.js";
import * as childProcess from "node:child_process";
import { PassThrough } from "node:stream";
import { createRequire } from "node:module";
import { resolve, sep } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { windowsCommandLineLength, WINDOWS_COMMAND_LINE_LIMIT } from "../windows-command-line.js";
import * as nativeHost from "../windows-native-host.js";
import { pinWindowsBootPaths, pinWindowsPathForRead, pinWindowsPaths, readWindowsBootDacls, readWindowsDacls, readWindowsFileDacls } from "../windows-path-facts.js";
import { bootstrap } from "../../desktop-boot.js";
import { isWindowsPathKindHelperUnavailable, windowsPathKindHelperUnavailable } from "../../main/windows-paths/path-kind-launcher.js";
import * as rename from "../ave-home-configuration-rename.js";
import { serveWindowsBootPathFacts } from "../../main/windows-paths/path-facts-worker.js";
import { _retireWindowsRuntimePathFactsForTest, createWindowsPinScope, inspectWindowsBootPaths, readWindowsInspectionConfiguration, renameWindowsConfiguration, stopWindowsRuntimePathFacts, withWindowsPathInspection, withWindowsRuntimePathFacts } from "../windows-boot-path-facts.js";
import type { WindowsBootPathFactsWorkerData, WindowsConfigurationReadRequest } from "../windows-paths/protocol.js";
import { deferred } from "../../__tests__/support/deferred.js";
import { sleepingHelper } from "../../__tests__/support/sleeping-helper.js";
import { isAveHomePrivacyApprovable, readWindowsDirectoryDacls } from "../ave-home.js";

import { captureShellWorkingDirectoryIdentity } from "../../permissions/shell-working-directory-identity.js";
import { admitObligations, admitWindowsLookupPaths } from "../../permissions/admitted-obligation.js";
import { prepareMxcHolderStart, spawnMxcBundledHolder } from "../../sandbox/wrap-bundled-command.js";
import { planWindowsExtensionHolder } from "../../permissions/mxc-extension-readiness.js";
import * as confinementPaths from "../../permissions/confinement-state-paths.js";
import * as extensionIntegrity from "../../permissions/windows-extension-start-integrity.js";
import { listAuthorizedWorkspaceProjects } from "../../main/project-root-authorization.js";

let useWarmHolder = true;

vi.mock("../local-path-io.js", async original => ({
  ...await original<typeof import("../local-path-io.js")>(),
  admitLocalPath: vi.fn(),
  admitLocalRoute: (physical: string) => ({ physical, followedLink: false }),
}));
vi.mock("../../main/project-root-authorization.js", () => ({ listAuthorizedWorkspaceProjects: vi.fn(() => []) }));
vi.mock("../../permissions/confined-child.js", () => ({
  liveMxcHolderWritableRoots: () => [],
  spawnMxcConfinedChild: vi.fn(),
}));
vi.mock("../../permissions/sandbox-capability.js", async original => ({
  ...await original<typeof import("../../permissions/sandbox-capability.js")>(),
  getWindowsHolderBackendPlan: () => planWindowsExtensionHolder({ requested: true, mxc: { state: "available" } }),
  getExtensionBackendPlan: () => planWindowsExtensionHolder({ requested: true, mxc: { state: "available" } }),
}));
vi.mock("../windows-boot-path-facts.js", async original => {
  const actual = await original<typeof import("../windows-boot-path-facts.js")>();
  return {
    ...actual,
    withWindowsRuntimePathFacts: <T>(check: () => T, entry = import.meta.filename) =>
      useWarmHolder ? actual.withWindowsRuntimePathFacts(check, entry) : check(),
  };
});

type OutputEncoding = BufferEncoding | "buffer" | null | undefined;

const { execute, helper, startHost, openHelper, closeHelper, verifyHelper, startProcess, imageIdentity, spawnDrive } = vi.hoisted(() => ({
  execute: vi.fn<(file: string, args: string[], options: { input?: Buffer; encoding?: OutputEncoding; timeout: number }) => string | Buffer>(),
  helper: "C:\\path kind\\helper.exe",
  startHost: vi.fn<() => Promise<void>>(),
  openHelper: vi.fn(),
  closeHelper: vi.fn(),
  verifyHelper: vi.fn(),
  imageIdentity: vi.fn(() => "verified-image"),
  startProcess: vi.fn(),
  spawnDrive: vi.fn(),
}));
vi.mock("../../boot.js", () => ({ bootstrap: startHost }));
vi.mock("../../boot/desktop-environment-proxy.js", () => ({ applyEnvironmentProxy: async () => {} }));
vi.mock("../../boot/desktop-proxy-sessions.js", () => ({ desktopProxy: () => ({}) }));
vi.mock("../../boot/desktop-host-runtime.js", () => ({ createDesktopBootHost: () => ({}) }));
vi.mock("../../main/app-state.js", () => ({ isAppQuitRequested: () => false }));
vi.mock("../../main/host-instance-lock.js", () => ({ acquireHostInstanceLock: async () => {} }));
vi.mock("../sync-process.js", async () => (await import("../../__tests__/support/node-sync-process.js")).nodeSyncProcess());
vi.mock("node:child_process", async original => ({
  ...await original<typeof import("node:child_process")>(), execFileSync: execute, spawnSync: spawnDrive,
}));
vi.mock("node:worker_threads", async original => ({
  ...await original<typeof import("node:worker_threads")>(),
  get Worker() { return BootWorker; },
  MessageChannel: class {
    port1 = new BootPort();
    port2 = new BootPort();
    constructor() {
      this.port1.peer = this.port2;
      this.port2.peer = this.port1;
    }
  },
  receiveMessageOnPort: (port: BootPort) => port.messages.shift(),
}));
vi.mock("../../main/windows-paths/path-facts-job.js", () => ({
  startWindowsBootPathFactsProcess: startProcess,
  windowsBootPathFactsPipe: ({ process }: { process: number }) => children.get(process),
}));
vi.mock("../../main/windows-paths/path-kind-launcher.js", async original => ({
  ...await original<typeof import("../../main/windows-paths/path-kind-launcher.js")>(),
  withWindowsPathKindHelperAsync: async <T>(launch: (path: string, identify?: () => string) => Promise<T>, signal: AbortSignal) => {
    signal.throwIfAborted();
    openHelper();
    try {
      verifyHelper();
      return await launch(helper, imageIdentity);
    } finally {
      closeHelper();
    }
  },
  withWindowsPathKindHelper: <T>(launch: (path: string, identify?: () => string) => T) => {
    openHelper();
    try {
      verifyHelper();
      return launch(helper, imageIdentity);
    } finally {
      closeHelper();
    }
  },
}));
vi.mock("../tool-timeout-policy.js", async original => {
  const actual = await original<typeof import("../tool-timeout-policy.js")>();
  return { ...actual, TOOL_TIMEOUT_POLICY: { ...actual.TOOL_TIMEOUT_POLICY, get windowsAclRequestMs() { return 300; } } };
});

const MISSING = {
  exists: false, canonical: null, volumeSerial: null, fileId: null, volumeSerialNumber: null, fileIndex: null,
  changeTime: null, attributes: 0, reparseTag: 0, reparseTarget: null, directory: false, ancestors: [],
  currentUserSid: "S-1-5-21-1-2-3-1001", elevated: false, identity: null, parent: null,
};

class BootPort extends EventEmitter {
  peer?: BootPort;
  messages: Array<{ message: unknown }> = [];
  closed = false;
  unref() {}
  close() {
    if (this.closed) return;
    this.closed = true;
    this.emit("close");
  }
  postMessage(message: unknown) {
    const peer = this.peer;
    if (this.closed || !peer || peer.closed) return;
    if (peer.listenerCount("message") > 0) peer.emit("message", message);
    else peer.messages.push({ message });
  }
}

class BootWorker extends EventEmitter {
  readonly start: () => void;
  readonly port: BootPort;
  retired = false;
  deferExit = false;

  constructor(_entry: string, { workerData }: { workerData: WindowsBootPathFactsWorkerData }) {
    super();
    workers.push(this);
    const port = ("operation" in workerData ? workerData.reply : workerData.port) as unknown as BootPort;
    this.port = port;
    port.on("close", () => {
      this.retired = true;
      if (!this.deferExit) this.emit("exit", 0);
    });
    this.start = () => {
      serveWindowsBootPathFacts(workerData);
      for (const { message } of port.messages.splice(0)) port.emit("message", message);
    };
    if (!delayWorkerStart) {
      if ("operation" in workerData) queueMicrotask(this.start);
      else this.start();
    }
  }

  ref() {}
  unref() {}
}

class BootChild {
  chunks: Buffer[] = [Buffer.from("AVBF1\r\n")];
  write = vi.fn((frame: Uint8Array) => {
    this.respond(Buffer.from(frame));
    return true;
  });
  killed = false;
  closed = false;
  signalStop = vi.fn();
  terminate = vi.fn(() => { this.killed = true; });
  closeJob = vi.fn(() => { this.killed = true; });
  closeInput = vi.fn();
  exited = vi.fn((_deadline = 0) => this.killed);
  close = vi.fn();
  exitStatus = () => 0;
  hasPendingOutput = () => this.chunks.length > 0;
  drained = (): Promise<readonly Buffer[]> | undefined => undefined;

  read(limit = 64 * 1024): Buffer {
    const next = this.chunks.shift();
    if (!next) return Buffer.alloc(0);
    if (next.length > limit) this.chunks.unshift(next.subarray(limit));
    return next.subarray(0, limit);
  }

  respond = (frame: Buffer): void => this.send(frame);

  sendOversized(frame: Buffer, { stale = false, status = "0", tail = [" "] }: {
    stale?: boolean; status?: string; tail?: string[];
  } = {}): void {
    const id = frame.readUInt32LE(4) - (stale ? 1 : 0);
    this.chunks.push(Buffer.from(id.toString(16).padStart(8, "0")));
    if (!status) return;
    const padding = 8 * 1024 * 1024 + 1 - tail.join("").length;
    this.chunks.push(Buffer.from(status), Buffer.alloc(padding, " "), ...tail.map(part => Buffer.from(part)));
  }

  send(frame: Buffer, split = false): void {
    const id = frame.readUInt32LE(4).toString(16).padStart(8, "0");
    const [mode, ...args] = frame.subarray(8).toString("utf16le").split("\0");
    const paths = mode === "--dacl" ? args.slice(1) : args;
    const reply = Buffer.from(`${id}0${JSON.stringify(paths.map(() => MISSING))}\r\n`);
    if (split) this.chunks.push(reply.subarray(0, 5));
    this.chunks.push(split ? reply.subarray(5) : reply);
  }
}

const children = new Map<number, BootChild>();
const workers: BootWorker[] = [];
let delayWorkerStart = false;

const DIRECTORY = {
  ...MISSING, exists: true, canonical: resolve("boot home"), directory: true, attributes: 16,
  volumeSerial: "0x0000000000000001", fileId: "0x00000000000000000000000000000001",
  volumeSerialNumber: "0x0000000000000001", fileIndex: "0x0000000000000001", changeTime: "0x0000000000000001",
};

function startChild(child: BootChild): void {
  startProcess.mockImplementationOnce(() => {
    const id = startProcess.mock.calls.length;
    children.set(id, child);
    const childProcess = {
      handles: { input: id, output: id, process: id },
      terminate: child.terminate,
      signalStop: child.signalStop,
      exited: child.exited,
      close: child.close,
      closeJob: child.closeJob,
      closeInput: child.closeInput,
      closeAfterExit: child.close,
    };
    child.close.mockImplementation(() => {
      child.closed = true;
      children.delete(id);
    });
    return childProcess;
  });
}

async function runBoot(check: () => void): Promise<void> {
  startHost.mockImplementationOnce(async () => check());
  vi.stubGlobal("process", Object.create(process, { platform: { value: "win32" } }));
  const clock = vi.spyOn(performance, "now").mockReturnValue(0);
  try {
    await bootstrap(resolve("boot home"), null, () => null, "interactive");
  } finally {
    clock.mockRestore();
    vi.unstubAllGlobals();
  }
}

function createPinScope(signal?: AbortSignal, assertOwner?: () => void) {
  vi.stubGlobal("process", Object.create(process, { platform: { value: "win32" } }));
  try {
    return createWindowsPinScope(signal, assertOwner, import.meta.filename);
  } finally {
    vi.unstubAllGlobals();
  }
}

function stdoutWithEncoding(bytes: Buffer, encoding: OutputEncoding): string | Buffer {
  return encoding && encoding !== "buffer" ? bytes.toString(encoding) : bytes;
}

function replyOnce(bytes: Buffer): void {
  execute.mockImplementationOnce((_file, _args, { encoding }) => stdoutWithEncoding(bytes, encoding));
}

describe("Windows path facts transport", () => {
  beforeEach(() => {
    execute.mockReset();
    verifyHelper.mockReset();
    imageIdentity.mockReset();
    startProcess.mockReset();
    startHost.mockReset();
    children.clear();
    workers.length = 0;
    delayWorkerStart = false;
    vi.spyOn(nativeHost, "runWindowsNative").mockImplementation(operation => operation());
  });

  describe("asynchronous boot inspections", () => {
    const path = resolve("inventory");
    const tick = () => new Promise<void>(done => setImmediate(done));
    function inspect(signal = new AbortController().signal, deadline = 1_000) {
      const result = inspectWindowsBootPaths(helper, ["--pin", path], 64 * 1024, deadline, signal, bytes => bytes);
      if (!result) throw new Error("Expected a boot session");
      return result;
    }

    beforeEach(() => {
      const guard = vi.spyOn(nativeHost, "assertWindowsNativeHost").mockImplementation(() => {});
      delayWorkerStart = true;
      return () => { guard.mockRestore(); };
    });

    it.for(["valid", "reordered", "pipe failure", "timeout"])("checks parent ACLs in one bounded async frame (%s)", async (reply, { onTestFinished }) => {
      const child = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: vi.fn(),
      });
      const spawn = vi.spyOn(childProcess, "spawn").mockReturnValue(child as unknown as ReturnType<typeof childProcess.spawn>);
      onTestFinished(() => { spawn.mockRestore(); });
      const paths = [path, resolve("resources 🗂")];
      const options = { parent: true, access: true };
      await expect(readWindowsBootDacls([`${path}\ud800`], options)).rejects.toThrow("invalid path");
      expect(spawn).not.toHaveBeenCalled();
      const read = readWindowsBootDacls(paths, options);
      await tick();
      expect(execute).not.toHaveBeenCalled();
      expect(spawn).toHaveBeenCalledExactlyOnceWith(helper, ["--dacl", "--parent", "--access", "--stdin"], { windowsHide: true, stdio: "pipe" });
      const frame = child.stdin.read() as Buffer;
      expect(frame.readUInt32LE(0)).toBe(frame.length - 4);
      expect(frame.readUInt32LE(4)).toBe(paths.length);
      let offset = 8;
      for (const expected of paths) {
        const length = frame.readUInt32LE(offset);
        offset += length + 4;
        expect(frame.toString("utf8", offset - length, offset)).toBe(expected);
      }
      expect(offset).toBe(frame.length);
      if (reply === "pipe failure") {
        child.stdin.emit("error", new Error("pipe broke"));
        await expect(read).rejects.toThrow("pipe broke");
      } else if (reply === "timeout") {
        await expect(read).rejects.toMatchObject({ code: "ETIMEDOUT" });
      } else {
        const order = reply === "valid" ? paths : paths.toReversed();
        child.stdout.end(JSON.stringify(order.map(requestPath => ({ ...MISSING, requestPath }))));
        child.emit("close", 0);
        if (reply === "valid") await expect(read).resolves.toMatchObject([{ parent: null }, { parent: null }]);
        else await expect(read).rejects.toThrow("path mismatch");
      }
      expect(child.kill).toHaveBeenCalledTimes(reply === "valid" ? 0 : 1);
    });

    it("yields while the worker is stalled, serializes inventory reads and isolates synchronous effects", async ({ onTestFinished }) => {
      const child = new BootChild();
      startChild(child);
      const paths = [path, resolve("inventory sibling")];
      const wait = vi.spyOn(Atomics, "wait");
      const waitAsync = vi.spyOn(Atomics, "waitAsync");
      onTestFinished(() => { wait.mockRestore(); waitAsync.mockRestore(); });
      await runBoot(async () => {
        const pins = pinWindowsPathForRead(path);
        const dacls = readWindowsBootDacls(paths, { access: true });
        const again = pinWindowsPathForRead(path);
        const all = Promise.all([pins, dacls, again]);
        let completed = false;
        void all.then(() => { completed = true; }, () => { completed = true; });
        for (let turn = 0; turn < 3; turn++) {
          await tick();
          expect(completed).toBe(false);
          expect(workers).toHaveLength(1);
          expect(workers[0].port.messages).toHaveLength(1);
        }
        expect(waitAsync).toHaveBeenCalledOnce();
        replyOnce(Buffer.from(JSON.stringify([DIRECTORY])));
        expect(pinWindowsPaths([resolve("effect")])).toEqual([DIRECTORY]);
        expect(execute).toHaveBeenCalledOnce();
        workers[0].start();
        const [first, rows, last] = await all;
        expect([first, last]).toEqual([MISSING, MISSING]);
        expect(rows).toMatchObject([{ exists: false, dacl: null }, { exists: false, dacl: null }]);
        expect(waitAsync).toHaveBeenCalledTimes(3);
        expect(wait).not.toHaveBeenCalled();
        expect(child.write.mock.calls.map(([frame]) => Buffer.from(frame).subarray(8).toString("utf16le").split("\0")))
          .toEqual([["--pin", path], ["--dacl", "--access", ...paths], ["--pin", path]]);
      });
      expect(child.closed).toBe(true);
    });

    describe.runIf(process.platform === "win32")("configuration ownership", () => {
      const fixture = useTempPaths("ave-inspection-", "settings.json");
      const identity = (path: string) => {
        const stat = statSync(path, { bigint: true });
        return { fileIndex: String(stat.ino), volumeSerialNumber: String(stat.dev), changeTime: String(stat.ctimeNs / 100n + 116444736000000000n) };
      };

      function renameFixture(): rename.WindowsConfigurationRename {
        return {
          home: "unused", homeIdentity: "1", configIdentity: "2", targetIdentity: "3", rootClock: "4", directoryClock: "5",
          sid: "6", stagePath: "stage", target: "target", content: "{}", expected: { dev: 1n, ino: 2n, birthtimeNs: 3n },
          claim: new Int32Array(new SharedArrayBuffer(4)), deadline: performance.now() + 5000,
        };
      }

      it("dispatches one rename only on an owned inspection after preflight", async ({ onTestFinished }) => {
        const input = renameFixture();
        const commit = vi.spyOn(rename, "commitConfigurationRename").mockImplementation(({ claim }) => {
          expect(Atomics.compareExchange(claim, 0, 0, 1)).toBe(0);
          Atomics.store(claim, 0, 3);
        });
        const sync = vi.spyOn(Atomics, "wait");
        onTestFinished(() => { commit.mockRestore(); sync.mockRestore(); });
        delayWorkerStart = false;
        startChild(new BootChild());
        expect(renameWindowsConfiguration(input)).toBeUndefined();
        await withWindowsPathInspection(async () => {
          await pinWindowsPathForRead(path);
          await withWindowsPathInspection(async () => {
            expect(renameWindowsConfiguration(input)).toBeUndefined();
          }, { reuseInventory: true });
          await expect(renameWindowsConfiguration(input)).resolves.toBeUndefined();
          await expect(renameWindowsConfiguration(input)).rejects.toThrow();
        }, { entry: import.meta.filename });
        expect(commit).toHaveBeenCalledOnce();
        expect(sync).not.toHaveBeenCalled();
      });

      it("joins a one-shot rename worker without starting a helper or a second inventory", async ({ onTestFinished }) => {
        const commit = vi.spyOn(rename, "commitConfigurationRename").mockImplementation(({ claim }) => {
          expect(Atomics.compareExchange(claim, 0, 0, 1)).toBe(0);
          Atomics.store(claim, 0, 3);
        });
        onTestFinished(() => { commit.mockRestore(); });
        delayWorkerStart = false;
        await withWindowsPathInspection(async () => {
          await expect(renameWindowsConfiguration(renameFixture())).resolves.toBeUndefined();
          expect(workers[0].retired).toBe(true);
        }, { entry: import.meta.filename });
        expect(commit).toHaveBeenCalledOnce();
        expect(startProcess).not.toHaveBeenCalled();
        expect(execute).not.toHaveBeenCalled();
      });

      it("rejects a stale or non-shared rename claim before starting a worker", async () => {
        await withWindowsPathInspection(async () => {
          const input = renameFixture();
          await expect(renameWindowsConfiguration({ ...input, deadline: performance.now() - 1 })).rejects.toMatchObject({ code: "ETIMEDOUT" });
          expect(Atomics.load(input.claim, 0)).toBe(2);
          await expect(renameWindowsConfiguration({ ...renameFixture(), claim: new Int32Array(1) })).rejects.toThrow();
          expect(workers).toHaveLength(0);
        }, { entry: import.meta.filename });
      });

      it.each([0, 1, 3, 4])("settles an interrupted rename only from its published state %s", async state => {
        const input = renameFixture();
        const controller = new AbortController();
        delayWorkerStart = false;
        startChild(new BootChild());
        await expect(withWindowsPathInspection(async () => {
          await pinWindowsPathForRead(path);
          const transport = workers[0].port.peer;
          if (!transport) throw new Error("Missing inspection transport");
          let reply: BootPort | undefined;
          const sent = vi.spyOn(transport, "postMessage").mockImplementationOnce(command => {
            reply = (command as { reply: BootPort }).reply;
          });
          const result = renameWindowsConfiguration(input);
          if (!result || !reply?.peer) throw new Error("Missing rename request");
          expect(sent).toHaveBeenCalledOnce();
          if (state) Atomics.store(input.claim, 0, 1);
          controller.abort(new Error("stop rename"));
          if (!state) {
            await expect(result).rejects.toThrow("stop rename");
            expect(Atomics.load(input.claim, 0)).toBe(2);
          } else {
            await tick();
            expect(reply.peer.closed).toBe(false);
            Atomics.store(input.claim, 0, state);
            if (state === 4) reply.postMessage({ error: "sharing violation", code: "EBUSY" });
            else reply.peer.close();
            if (state === 3) await expect(result).resolves.toBeUndefined();
            else await expect(result).rejects.toMatchObject({ code: state === 1 ? "AVE_RENAME_UNCONFIRMED" : "EBUSY" });
          }
        }, { entry: import.meta.filename, signal: controller.signal })).rejects.toThrow("stop rename");
      });

      it("keeps the verified file open through the final pin without consuming framed replies", async () => {
        const file = fixture();
        writeFileSync(file, "owner-bound settings");
        delayWorkerStart = false;
        const child = new BootChild();
        startChild(child);
        await withWindowsPathInspection(async () => {
          await pinWindowsPathForRead(file);
          const transport = workers[0].port.peer;
          if (!transport) throw new Error("Missing inspection transport");
          const sent = vi.spyOn(transport, "postMessage");
          const read = await readWindowsInspectionConfiguration(file, identity(file));
          try {
            expect(sent.mock.calls[0]?.[0]).toMatchObject({ operation: "read-configuration", path: file });
            expect(Buffer.from(read.bytes).toString()).toBe("owner-bound settings");
            await pinWindowsPathForRead(file);
            expect((await read.handle.stat({ bigint: true })).ino).toBe(statSync(file, { bigint: true }).ino);
          } finally { await read.handle.close(); }
          expect(child.write).toHaveBeenCalledTimes(2);
          expect(execute).not.toHaveBeenCalled();
        }, { entry: import.meta.filename });
        expect(child.closed).toBe(true);
      });

      it("shares one boot inventory across six scopes without sending file contents through the boot worker", async () => {
        const file = fixture();
        writeFileSync(file, "boot");
        delayWorkerStart = false;
        const child = new BootChild();
        startChild(child);
        await runBoot(async () => {
          for (let i = 0; i < 6; i++) {
            await withWindowsPathInspection(async () => {
              await pinWindowsPathForRead(file);
              const transport = workers[0].port.peer;
              if (!transport) throw new Error("Missing boot transport");
              const sent = vi.spyOn(transport, "postMessage");
              try {
                const read = await readWindowsInspectionConfiguration(file, identity(file));
                try { expect(Buffer.from(read.bytes).toString()).toBe("boot"); }
                finally { await read.handle.close(); }
                expect(sent).not.toHaveBeenCalled();
              } finally { sent.mockRestore(); }
            }, { reuseInventory: true });
            expect(child.closed).toBe(false);
          }
        });
        expect(child.closed).toBe(true);
        expect(startProcess).toHaveBeenCalledOnce();
        expect(child.write).toHaveBeenCalledTimes(6);
        expect(execute).not.toHaveBeenCalled();
      });

      it("isolates cancellation from the ambient boot inventory", async () => {
        const file = fixture();
        writeFileSync(file, "cancel");
        const boot = new BootChild();
        const cancellable = new BootChild();
        startChild(boot);
        startChild(cancellable);
        await runBoot(async () => {
          delayWorkerStart = false;
          await pinWindowsPathForRead(file);
          vi.stubGlobal("__AVE_WINDOWS_PATH_KIND_SHA256__", "verified-image");
          delayWorkerStart = true;
          const abort = new AbortController();
          const pending = withWindowsPathInspection(() => pinWindowsPathForRead(file), { signal: abort.signal, reuseInventory: true });
          const failed = expect(pending).rejects.toThrow("cancel owner");
          await tick();
          expect(workers).toHaveLength(2);
          abort.abort(new Error("cancel owner"));
          workers[1].start();
          await failed;
          await pinWindowsPathForRead(file);
          expect(cancellable.closed).toBe(true);
          expect(boot.closed).toBe(false);
          expect(boot.write).toHaveBeenCalledTimes(2);
        });
      });

      it("closes a handle transferred after its owner cancels and never returns its bytes", async () => {
        const file = fixture();
        writeFileSync(file, "late");
        delayWorkerStart = false;
        const controller = new AbortController();
        startChild(new BootChild());
        const handle = await open(file, "r");
        try {
          await expect(withWindowsPathInspection(async () => {
            await pinWindowsPathForRead(file);
            const transport = workers[0].port.peer;
            if (!transport) throw new Error("Missing inspection transport");
            vi.spyOn(transport, "postMessage").mockImplementationOnce(message => {
              const request = message as WindowsConfigurationReadRequest;
              controller.abort(new Error("owner cancelled"));
              setImmediate(() => request.reply.postMessage({ handle, bytes: Buffer.from("late") }));
            });
            await readWindowsInspectionConfiguration(file, identity(file));
          }, { entry: import.meta.filename, signal: controller.signal })).rejects.toThrow("owner cancelled");
          await vi.waitFor(() => expect(handle.fd).toBe(-1));
        } finally { await handle.close(); }
      });

      it.each(["identity", "clock", "oversized"])("refuses a configuration read on %s without reopening or retrying", async fault => {
        const file = fixture();
        writeFileSync(file, fault === "oversized" ? Buffer.alloc(4 * 1024 * 1024 + 1) : "private");
        const expected = identity(file);
        if (fault === "identity") expected.fileIndex = "0";
        if (fault === "clock") expected.changeTime = "0";
        delayWorkerStart = false;
        startChild(new BootChild());
        await withWindowsPathInspection(async () => {
          await pinWindowsPathForRead(file);
          await expect(readWindowsInspectionConfiguration(file, expected)).rejects.toThrow(fault === "oversized" ? "size limit" : "identity changed");
          expect(execute).not.toHaveBeenCalled();
        }, { entry: import.meta.filename });
      });
    });

    it("isolates concurrent request inspections, restores batched positions and expires detached work", async ({ onTestFinished }) => {
      const first = new BootChild();
      const second = new BootChild();
      startChild(first);
      startChild(second);
      const wait = vi.spyOn(Atomics, "wait");
      onTestFinished(() => wait.mockRestore());
      const entry = import.meta.filename;
      const detached = deferred<void>();
      let late!: Promise<unknown>;
      await runBoot(async () => {
        const a = withWindowsPathInspection(async () => {
          late = detached.promise.then(() => pinWindowsPathForRead(path));
          const pins = await pinWindowsBootPaths([path, path], { batch: true });
          return [pins, await readWindowsBootDacls([path], { access: "sid-only" })];
        }, { entry });
        const b = withWindowsPathInspection(() => pinWindowsPathForRead(path), { entry });
        await tick();
        expect(workers).toHaveLength(2);
        workers[1].start();
        expect(await b).toEqual(MISSING);
        expect(second.closed).toBe(true);
        expect(first.closed).toBe(false);
        workers[0].start();
        expect(await a).toMatchObject([[MISSING, MISSING], [{ exists: false }]]);
        expect(first.closed).toBe(true);
        expect(first.write.mock.calls.map(([frame]) => Buffer.from(frame).subarray(8).toString("utf16le").split("\0")))
          .toEqual([["--pin", path], ["--dacl", "--access-no-account", path]]);
        detached.resolve();
        await expect(late).rejects.toMatchObject({ name: "AbortError" });
        expect(startProcess).toHaveBeenCalledTimes(2);
        expect(wait).not.toHaveBeenCalled();
        expect(execute).not.toHaveBeenCalled();
      });
    });

    it.each(["cancel", "owner", "image"])("refuses the complete request when %s changes during inspection", async fault => {
      const child = new BootChild();
      startChild(child);
      const controller = new AbortController();
      let current = true;
      const assertCurrent = () => { if (!current) throw new Error("owner changed"); };
      await runBoot(async () => {
        const result = withWindowsPathInspection(async () => {
          await pinWindowsPathForRead(path);
          return readWindowsBootDacls([path]);
        }, { entry: import.meta.filename, signal: controller.signal, assertCurrent });
        const failed = expect(result).rejects.toThrow(fault === "image" ? "identity changed" : "owner changed");
        await tick();
        if (fault === "cancel") controller.abort(new Error("owner changed"));
        if (fault === "owner") current = false;
        if (fault === "image") imageIdentity.mockReturnValueOnce("other-image");
        workers[0].start();
        await failed;
        expect(child.closed).toBe(true);
        expect(child.write.mock.calls.length).toBeLessThanOrEqual(1);
        expect(execute).not.toHaveBeenCalled();
      });
    });

    it("rechecks the owner when the worker finishes retiring, after the last verified reply", async () => {
      const child = new BootChild();
      startChild(child);
      let current = true;
      await runBoot(async () => {
        const pending = withWindowsPathInspection(() => pinWindowsPathForRead(path), {
          entry: import.meta.filename,
          assertCurrent() { if (!current) throw new Error("owner lost during retirement"); },
        });
        await tick();
        const worker = workers[0];
        worker.deferExit = true;
        worker.start();
        await tick();
        expect(worker.retired).toBe(true);
        current = false;
        worker.emit("exit", 0);
        await expect(pending).rejects.toThrow("owner lost during retirement");
        expect(child.closed).toBe(true);
      });
    });

    it("cancels a pending parent descriptor read and its one-shot under the owner signal", async ({ onTestFinished }) => {
      const child = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: vi.fn(),
      });
      const spawn = vi.spyOn(childProcess, "spawn").mockReturnValue(child as unknown as ReturnType<typeof childProcess.spawn>);
      onTestFinished(() => spawn.mockRestore());
      await runBoot(async () => {
        const controller = new AbortController();
        const pending = withWindowsPathInspection(() => readWindowsBootDacls([path], { parent: true }), {
          entry: import.meta.filename, signal: controller.signal,
        });
        await tick();
        expect(spawn).toHaveBeenCalledOnce();
        controller.abort(new Error("request ended"));
        await expect(pending).rejects.toThrow("request ended");
        expect(child.kill).toHaveBeenCalledOnce();
        expect(execute).not.toHaveBeenCalled();
        expect(startProcess).not.toHaveBeenCalled();
      });
    });

    it("drops cancelled and expired queue entries without posting them or poisoning the next read", async () => {
      const child = new BootChild();
      startChild(child);
      await runBoot(async () => {
        const active = inspect();
        const controller = new AbortController();
        const reason = new Error("cancel queued read");
        const cancelled = expect(inspect(controller.signal)).rejects.toBe(reason);
        const expired = expect(inspect(undefined, 10)).rejects.toMatchObject({ code: "ETIMEDOUT" });
        const next = inspect();
        await tick();
        controller.abort(reason);
        await cancelled;
        vi.mocked(performance.now).mockReturnValue(11);
        workers[0].start();
        await Promise.all([active, expired, next]);
        expect(child.write.mock.calls.map(([frame]) => Buffer.from(frame).readUInt32LE(4))).toEqual([1, 2]);
      });
      expect(child.closed).toBe(true);
    });

    it("retires a well-framed ACL response with a missing row before the next request can start", async () => {
      const child = new BootChild();
      child.respond = frame => {
        const id = frame.readUInt32LE(4).toString(16).padStart(8, "0");
        child.chunks.push(Buffer.from(`${id}0[]\r\n`));
      };
      startChild(child);
      await runBoot(async () => {
        const bad = expect(readWindowsBootDacls([path], { access: true })).rejects.toThrow("Invalid Windows path facts response");
        await tick();
        const queued = expect(inspect()).rejects.toThrow("session is unavailable");
        workers[0].start();
        await Promise.all([bad, queued]);
        expect(child.write).toHaveBeenCalledOnce();
        expect(execute).not.toHaveBeenCalled();
      });
      expect(child.closed).toBe(true);
    });

    it("interrupts an in-flight inspection on shutdown and ignores a late worker start", async () => {
      const child = new BootChild();
      startChild(child);
      let failed: Promise<unknown> | undefined;
      await runBoot(async () => {
        failed = expect(inspect()).rejects.toThrow("Invalid Windows path facts response");
        await tick();
        expect(workers[0].port.messages).toHaveLength(1);
      });
      expect(child.signalStop).toHaveBeenCalledOnce();
      workers[0].start();
      await failed;
      expect(child.write).not.toHaveBeenCalled();
      expect(child.closed).toBe(true);
      expect(workers[0].retired).toBe(true);
    });

    it.each(["abort", "expired", "wrong id"])("rejects a buffered response on %s and retires its transport", async fault => {
      const child = new BootChild();
      startChild(child);
      await runBoot(async () => {
        const controller = new AbortController();
        const reason = new Error("cancel active read");
        const result = inspect(controller.signal);
        const queued = expect(inspect(undefined, 2_000)).rejects.toThrow("session is unavailable");
        await tick();
        const { port } = workers[0];
        if (!port.peer) throw new Error("Expected a connected port");
        const inbox = port.peer.messages;
        const consume = vi.spyOn(inbox, "shift");
        workers[0].start();
        expect(inbox).toHaveLength(1);
        if (fault === "abort") controller.abort(reason);
        if (fault === "expired") vi.mocked(performance.now).mockReturnValue(1_001);
        if (fault === "wrong id") (inbox[0].message as { id: number }).id++;
        // The worker has published its reply but the asynchronous reader has not resumed.
        replyOnce(Buffer.from(JSON.stringify([DIRECTORY])));
        expect(pinWindowsPaths([resolve("concurrent effect")])).toEqual([DIRECTORY]);
        expect(consume).not.toHaveBeenCalled();
        if (fault === "abort") await expect(result).rejects.toBe(reason);
        else if (fault === "expired") await expect(result).rejects.toMatchObject({ code: "ETIMEDOUT" });
        else await expect(result).rejects.toThrow("Invalid Windows path facts response");
        await queued;
        expect(child.signalStop).toHaveBeenCalledOnce();
        expect(child.terminate).toHaveBeenCalledOnce();
        expect(() => pinWindowsPaths([path])).toThrow("session was refused");
        expect(consume).toHaveBeenCalledTimes(fault === "wrong id" ? 1 : 0);
        expect(startProcess).toHaveBeenCalledOnce();
        expect(execute).toHaveBeenCalledOnce();
      });
      expect(child.closed).toBe(true);
      expect(workers[0].retired).toBe(true);
    });
  });

  const reads = {
    pin: pinWindowsPaths,
    bootPin: pinWindowsPaths,
    dacl: readWindowsDacls,
    bootDacl: (paths: string[]) => readWindowsDacls(paths, { access: true }),
    parentDacl: (paths: string[]) => readWindowsDacls(paths, { parent: true }),
    contentDacl: (paths: string[]) => readWindowsDacls(paths, { content: true }),
    fileDacl: readWindowsFileDacls,
  };
  type ReadSite = keyof typeof reads;
  type Transport = "one-shot" | "boot" | "scoped" | "scoped-in-boot";
  const sites: ReadonlyArray<{ site: ReadSite; transport: Transport }> = [
    { site: "pin", transport: "one-shot" },
    { site: "bootPin", transport: "boot" },
    { site: "pin", transport: "scoped" },
    { site: "bootPin", transport: "scoped-in-boot" },
    { site: "dacl", transport: "one-shot" },
    { site: "bootDacl", transport: "boot" },
    { site: "parentDacl", transport: "one-shot" },
    { site: "contentDacl", transport: "one-shot" },
    { site: "fileDacl", transport: "one-shot" },
  ];
  describe.each(sites)("$site via $transport", ({ site, transport }) => {
    it.each(replies.corpus)("matches the original reply outcome for $name", async ({ hex, framed, outcomesIndex }) => {
      const bytes = Buffer.from(hex, "hex");
      const expected = replies.outcomes[replies.bySite[site][outcomesIndex]];
      const read = () => reads[site]([resolve("parity path")]);
      const check = () => {
        if (expected.length === 0) {
          expect(read()).toHaveLength(1);
        } else {
          const error = thrown(read);
          expect([error.constructor.name, error.message]).toEqual(expected);
        }
      };
      if (transport === "one-shot") {
        replyOnce(bytes);
        check();
        expect(execute).toHaveBeenCalledOnce();
        return;
      }
      const child = new BootChild();
      child.respond = frame => {
        const id = frame.readUInt32LE(4).toString(16).padStart(8, "0");
        child.chunks.push(framed ? Buffer.concat([Buffer.from(`${id}0`), bytes]) : bytes);
      };
      startChild(child);
      if (transport === "boot") {
        await runBoot(check);
      } else {
        const scope = createPinScope();
        try {
          if (transport === "scoped-in-boot") await runBoot(() => scope.run(check));
          else scope.run(check);
        } finally {
          await scope.close();
        }
      }
      expect(child.write).toHaveBeenCalledOnce();
      expect(execute).not.toHaveBeenCalled();
    });
  });

  function frameReply(child: BootChild, frame: Buffer, output: string, status = 0): void {
    const id = frame.readUInt32LE(4).toString(16).padStart(8, "0");
    child.chunks.push(Buffer.from(`${id}${status}${output}\r\n`));
  }

  it.each(["boot", "scoped", "runtime"])("reopens the %s transport for both halves of an overflowing pin", async transport => {
    const first = new BootChild();
    const next = new BootChild();
    first.respond = frame => first.sendOversized(frame);
    startChild(first);
    startChild(next);
    const paths = [resolve("left"), resolve("right")];
    const check = () => expect(pinWindowsPaths(paths, { batch: true })).toEqual([MISSING, MISSING]);
    if (transport === "boot") await runBoot(check);
    else if (transport === "scoped") {
      const scope = createPinScope();
      try { scope.run(check); } finally { await scope.close(); }
    } else {
      vi.stubGlobal("process", Object.create(process, { platform: { value: "win32" } }));
      try { withWindowsRuntimePathFacts(check, import.meta.filename); } finally {
        vi.unstubAllGlobals();
        await _retireWindowsRuntimePathFactsForTest(new AbortController().signal);
      }
    }
    expect(first.closed).toBe(true);
    expect(first.write).toHaveBeenCalledOnce();
    expect(next.write.mock.calls.map(([frame]) => Buffer.from(frame).subarray(8).toString("utf16le").split("\0")))
      .toEqual(paths.map(path => ["--pin", path]));
    expect(execute).not.toHaveBeenCalled();
  });

  it.each([
    { name: "stale ID", reply: { stale: true }, split: false },
    { name: "failure status", reply: { status: "4" }, split: false },
    { name: "unknown status", reply: { status: "?" }, split: false },
    { name: "incomplete header", reply: { status: "" }, split: false },
    { name: "early LF", reply: { tail: ["\nxx"] }, split: false },
    { name: "early CRLF with trailing bytes", reply: { tail: ["\r\nxx"] }, split: false },
    { name: "two CRLF endings", reply: { tail: ["\r\n\r\n"] }, split: false },
    { name: "early split CRLF with trailing bytes", reply: { tail: ["\r", "\nxx"] }, split: false },
    { name: "bare final LF", reply: { tail: ["x\n"] }, split: false },
    { name: "bare final LF in a new chunk", reply: { tail: ["x", "\n"] }, split: false },
    { name: "complete CRLF", reply: { tail: ["\r\n"] }, split: true },
    { name: "complete split CRLF", reply: { tail: ["\r", "\n"] }, split: true },
    { name: "incomplete reply", reply: { tail: ["x"] }, split: true },
    { name: "pending LF", reply: { tail: ["\r"] }, split: true },
  ])("classifies a session pin reply with $name (split=$split)", async ({ reply, split }) => {
    const child = new BootChild();
    child.respond = frame => child.sendOversized(frame, reply);
    startChild(child);
    const next = new BootChild();
    startChild(next);
    const paths = [resolve("left"), resolve("right")];
    await runBoot(() => {
      const read = () => pinWindowsPaths(paths, { batch: true });
      if (split) expect(read()).toEqual([MISSING, MISSING]);
      else expect(read).toThrow("Invalid Windows path facts response");
    });
    expect(startProcess).toHaveBeenCalledTimes(split ? 2 : 1);
    expect(next.write.mock.calls.map(([frame]) => Buffer.from(frame).subarray(8).toString("utf16le").split("\0")))
      .toEqual(split ? paths.map(path => ["--pin", path]) : []);
    expect(child.write).toHaveBeenCalledOnce();
    expect(execute).not.toHaveBeenCalled();
  });

  it("bounds stalled child teardown by the split pin deadline and refuses reuse", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let now = 0;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    const first = new BootChild();
    first.respond = frame => first.sendOversized(frame);
    const stalled = new BootChild();
    stalled.respond = frame => {
      if (stalled.write.mock.calls.length === 1) stalled.send(frame);
      else now = 300;
    };
    stalled.exited.mockImplementation((deadline = 0) => {
      now = Math.max(now, deadline);
      return false;
    });
    startChild(first);
    startChild(stalled);
    const scope = createPinScope();
    const read = () => pinWindowsPaths([resolve("left"), resolve("right")], { batch: true });
    try {
      scope.run(() => {
        expect(thrown(read).code).toBe("ETIMEDOUT");
        expect(now).toBe(300);
        expect(stalled.write).toHaveBeenCalledTimes(2);
        expect(stalled.signalStop).toHaveBeenCalledOnce();
        expect(stalled.exited).toHaveBeenLastCalledWith(0);
        expect(read).toThrow("helper teardown could not be confirmed");
      });
      await expect(scope.close()).rejects.toThrow("helper teardown could not be confirmed");
      stalled.exited.mockReturnValue(true);
      vi.advanceTimersToNextTimer();
      expect(stalled.closed).toBe(true);
      expect(startProcess).toHaveBeenCalledTimes(2);
      expect(execute).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      warning.mockRestore();
      clock.mockRestore();
    }
  });

  it("charges all split pin reads to the original deadline", () => {
    let now = 0;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
    execute.mockImplementationOnce(() => {
      now = 200;
      throw Object.assign(new Error("Reply too large"), { code: "ENOBUFS", stdout: Buffer.alloc(8 * 1024 * 1024 + 1) });
    }).mockImplementationOnce(() => {
      now = 300;
      return Buffer.from(JSON.stringify([MISSING]));
    });
    try {
      expect(thrown(() => pinWindowsPaths([resolve("left"), resolve("right")], { batch: true })).code).toBe("ETIMEDOUT");
      expect(execute.mock.calls.map(([, , options]) => options.timeout)).toEqual([300, 100]);
    } finally {
      clock.mockRestore();
    }
  });

  it.each(["timeout", "launch", "refusal", "malformed"])("does not split a pin batch on %s", failure => {
    execute.mockImplementationOnce(() => {
      if (failure === "malformed") return Buffer.from("[]");
      if (failure === "refusal") throw Object.assign(new Error("Refused"), { status: 4 });
      throw Object.assign(new Error("Spawn failed"), { syscall: "spawnSync", code: failure === "timeout" ? "ETIMEDOUT" : "ENOBUFS" });
    });
    expect(() => pinWindowsPaths([resolve("left"), resolve("right")], { batch: true })).toThrow();
    expect(execute).toHaveBeenCalledOnce();
  });

  it("admits a new runtime fixture after an abnormal worker exit and failed retirement", async () => {
    const path = resolve("holder path");
    const read = () => withWindowsRuntimePathFacts(() => pinWindowsPaths([path]), import.meta.filename);
    const retire = () => _retireWindowsRuntimePathFactsForTest(new AbortController().signal);
    const failed = new BootChild();
    const replacement = new BootChild();
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.stubGlobal("process", Object.create(process, { platform: { value: "win32" } }));
    try {
      startChild(failed);
      expect(read()).toHaveLength(1);
      // An unconfirmed stop prevents automatic replacement of the failed session.
      failed.signalStop.mockImplementationOnce(() => { throw new Error("Stop failed"); });
      const [worker] = workers;
      if (!worker) throw new Error("Expected a runtime worker");
      worker.emit("exit", 1);
      await expect(retire()).rejects.toThrow("teardown could not be confirmed");

      startChild(replacement);
      expect(read()).toHaveLength(1);
      expect(replacement.write).toHaveBeenCalledOnce();
      expect(execute).not.toHaveBeenCalled();
      await retire();
    } finally {
      warning.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it.each([
    { fault: "spawn", replay: true },
    { fault: "handshake", replay: true },
    { fault: "framing", replay: true },
    { fault: "death", replay: true },
    { fault: "timeout", replay: true },
    { fault: "status 4", status: 4, replay: false },
    { fault: "status 5", status: 5, replay: false },
    { fault: "framed helper error", status: 3, replay: false },
    { fault: "unframed helper error", status: 3, replay: true },
    { fault: "reply write fails then exit 3", replay: true },
    { fault: "unframed zero exit", replay: true },
    { fault: "decode", replay: false },
    { fault: "budget exhaustion", replay: false },
  ])("matches the CLI path observation after $fault", ({ fault, status, replay }) => {
    const child = new BootChild();
    const path = resolve("parity failure");
    const read = () => pinWindowsPaths([path]);
    const outcome = (check: typeof read) => {
      try {
        return { decision: "returned", rows: check() };
      } catch (error) {
        const failure = error as NodeJS.ErrnoException & { status?: number };
        return { decision: "refused", reason: failure.message, code: failure.code, status: failure.status,
          unavailable: isWindowsPathKindHelperUnavailable(failure) };
      }
    };
    const facts = JSON.stringify([MISSING]);
    execute.mockImplementationOnce(() => {
      if (status !== undefined) throw Object.assign(new Error("CLI exit"), { status });
      if (fault === "budget exhaustion") throw Object.assign(new Error("CLI timeout"), { code: "ETIMEDOUT" });
      return Buffer.from(fault === "decode" ? "invalid JSON\r\n" : `${facts}\r\n`);
    });
    const cli = outcome(read);
    execute.mockClear();
    execute.mockImplementation(() => {
      if (status !== undefined) throw Object.assign(new Error("CLI exit"), { status });
      return Buffer.from(`${facts}\r\n`);
    });
    let now = 0;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
    const wait = vi.spyOn(Atomics, "wait");
    if (fault === "spawn") startProcess.mockReturnValueOnce(undefined);
    else startChild(child);
    if (fault === "handshake") child.chunks = [];
    child.respond = frame => {
      now = fault === "budget exhaustion" ? 300 : 100;
      if (fault === "death") child.exitStatus = () => 0xc0000005;
      else if (fault === "unframed helper error" || fault === "reply write fails then exit 3") child.exitStatus = () => 3;
      else if (fault === "unframed zero exit") child.exitStatus = () => 0;
      else if (fault === "framing") child.chunks.push(Buffer.from("bad framing\r\n"));
      else if (status !== undefined) frameReply(child, frame, "", status);
      else frameReply(child, frame, fault === "decode" ? "invalid JSON" : facts);
    };
    if (fault === "timeout") wait.mockReturnValueOnce("timed-out");
    vi.stubGlobal("process", Object.create(process, { platform: { value: "win32" } }));
    try {
      expect(outcome(() => withWindowsRuntimePathFacts(read, import.meta.filename))).toEqual(cli);
      if (replay) {
        expect(execute).toHaveBeenCalledExactlyOnceWith(helper, ["--pin", path],
          expect.objectContaining({ timeout: ["spawn", "handshake"].includes(fault) ? 300 : 200 }));
      } else {
        expect(execute).not.toHaveBeenCalled();
      }
    } finally {
      if (fault !== "spawn" && !child.killed) {
        child.respond = () => { child.chunks.push(Buffer.from("bad framing\r\n")); };
        withWindowsRuntimePathFacts(() => outcome(read), import.meta.filename);
      }
      clock.mockRestore();
      wait.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it.runIf(process.platform === "win32")("matches CLI cwd admission when the warm helper cannot start", () => {
    const cwd = "C:\\work";
    const admit = () => captureShellWorkingDirectoryIdentity(cwd, admitWindowsLookupPaths([cwd], "mxc-launch"));
    execute.mockReturnValue(Buffer.from(JSON.stringify([{ ...DIRECTORY, canonical: cwd }])));
    const cli = admit();
    expect(cli).toEqual({ realpath: cwd, dev: 1n, ino: 1n });
    execute.mockClear();
    startProcess.mockReturnValueOnce(undefined);
    expect(withWindowsRuntimePathFacts(admit, import.meta.filename)).toEqual(cli);
    expect(execute).toHaveBeenCalledExactlyOnceWith(helper, ["--pin", cwd], expect.any(Object));
  });

  // Admission normalizes drive paths before pinning, which requires the host's Windows path implementation.
  it.runIf(process.platform === "win32").each([
    ["CLI unavailable", "Container filesystem footprint could not be admitted"],
    ["warm transport and CLI replay unavailable", "Container filesystem footprint could not be admitted"],
    ["partial rows", "Container filesystem footprint could not be admitted"],
    ["live-writer lookup unavailable", "Container filesystem footprint could not be admitted"],
    ["canonical overlap", "executable-not-admissible"],
    ["canonical disjoint", "staging reached"],
    ["PATH predecessor unavailable", "executable-not-admissible"],
    ["authorized share and healthy local facts", "staging reached"],
    ["authorized share alias enclosing the executable", "Container filesystem footprint could not be admitted"],
    ["authorized share and local transport failure", "Container filesystem footprint could not be admitted"],
    ["authorized share enclosing a share write", "confinement-state-write-grant"],
    ["holder workspace on a share", "Container working directory admission changed or could not be held"],
    ["holder share workspace and local cwd", "Container working directory admission changed or could not be held"],
    ["holder share workspace and omitted cwd", "Container working directory admission changed or could not be held"],
    ["holder write on a share outside authorized projects", "confinement-state-write-grant"],
  ])("checks holder admission with %s", async (scenario, expected) => {
    const executable = "C:\\host\\runtime\\holder.exe";
    const alias = "C:\\write-alias";
    const workspace = "C:\\workspace";
    const predecessor = "C:\\other\\holder.exe";
    const share = scenario === "authorized share alias enclosing the executable" ? "\\\\localhost\\C$\\host\\runtime" : "\\\\fileserver\\team\\project";
    const ownShareWorkspace = scenario === "holder workspace on a share";
    const ownShareWorkspaceOnly = scenario.startsWith("holder share workspace and");
    const ownShareWrite = scenario === "holder write on a share outside authorized projects";
    const shareScenario = scenario.startsWith("authorized share") || ownShareWorkspace || ownShareWrite;
    const cwd = ownShareWorkspace ? share : workspace;
    const shareWrite = scenario === "authorized share enclosing a share write";
    const write = ownShareWrite ? "\\\\fileserver\\team\\outside\\output"
      : shareWrite ? "\\\\FILESERVER\\team\\project\\output" : alias;
    const image = { ...DIRECTORY, canonical: executable, directory: false, attributes: 0 };
    const guardPassed = new Error("staging reached");
    const staging = vi.spyOn(extensionIntegrity, "requireExtensionStagingParent").mockImplementation(() => { throw guardPassed; });
    const statePaths = vi.spyOn(confinementPaths, "declaredConfinementStatePaths")
      .mockReturnValue(shareScenario ? [{ path: resolve("."), stateClass: "container-runtime" }] : []);
    if (shareScenario) {
      vi.mocked(listAuthorizedWorkspaceProjects).mockReturnValue([
        { projectRoot: workspace, projectName: "Local", isDefault: true },
        { projectRoot: share, projectName: "Shared" },
      ]);
    }
    const child = new BootChild();
    child.respond = frame => {
      const args = frame.subarray(8).toString("utf16le").split("\0");
      if (args.includes(executable)) frameReply(child, frame, JSON.stringify([image]));
      else child.chunks.push(Buffer.from("bad framing\r\n"));
    };
    const unavailable = () => Object.assign(new Error("CLI unavailable"), { syscall: "spawn", code: "ENOENT" });
    execute.mockImplementation((_file, args) => {
      const paths = args.slice(1);
      if (scenario === "PATH predecessor unavailable" && paths.includes(predecessor)) {
        if (paths.length > 1) throw Object.assign(new Error("CLI path refused"), { status: 4 });
        throw unavailable();
      }
      if (paths.includes(executable)) return Buffer.from(JSON.stringify([image]));
      if (scenario === "CLI unavailable" || scenario === "warm transport and CLI replay unavailable") throw unavailable();
      if (scenario === "authorized share and local transport failure" && paths.includes(alias)) throw unavailable();
      if (scenario === "partial rows" && paths.includes(alias)) {
        if (paths.length > 1) throw Object.assign(new Error("CLI path refused"), { status: 4 });
        throw unavailable();
      }
      if (scenario === "live-writer lookup unavailable" && paths.length === 1 && paths.includes(workspace)) throw unavailable();
      return Buffer.from(JSON.stringify(paths.map(path => ({ ...DIRECTORY,
        canonical: scenario === "canonical overlap" ? "C:\\host\\runtime" : path,
      }))));
    });
    useWarmHolder = scenario === "warm transport and CLI replay unavailable";
    if (useWarmHolder) startChild(child);
    try {
      const writeRefusal = { code: expected, path: write, reason: "grant-unresolved" };
      if (ownShareWrite) {
        expect(() => prepareMxcHolderStart({ label: "holder", executable, baseEnv: {}, allowWrite: [write] }))
          .toThrow(expect.objectContaining(writeRefusal));
        expect(staging).not.toHaveBeenCalled();
      }
      const decision = spawnMxcBundledHolder({
        ...(shareScenario || scenario === "holder share workspace and local cwd" ? { cwd } : {}),
        label: "holder", command: scenario === "PATH predecessor unavailable" ? "holder" : executable,
        args: [], baseEnv: { PATH: "C:\\other;C:\\host\\runtime" }, holderEnv: {},
        allowRead: shareScenario || ownShareWorkspaceOnly ? [cwd] : [], allowWrite: [write], ownedReadRoots: [],
        workspaceRoots: ownShareWorkspaceOnly ? [share]
          : shareScenario || scenario === "partial rows" || scenario === "live-writer lookup unavailable" ? [cwd] : [],
        egressOwner: { kind: "worker", role: "hook", pluginId: undefined, instanceId: "holder" },
      });
      if (expected === "staging reached") await expect(decision).rejects.toBe(guardPassed);
      else if (expected === "executable-not-admissible") await expect(decision).rejects.toMatchObject({ code: expected });
      else if (shareWrite || ownShareWrite) await expect(decision).rejects.toMatchObject(writeRefusal);
      else await expect(decision).rejects.toThrow(expected);
      if (expected === "staging reached") expect(staging).toHaveBeenCalledOnce();
      else expect(staging).not.toHaveBeenCalled();
      if (shareScenario) {
        expect(listAuthorizedWorkspaceProjects).toHaveBeenCalled();
        expect(execute.mock.calls.flatMap(([, args]) => args)).not.toContain(share);
        if (shareWrite || ownShareWrite) expect(execute.mock.calls.flatMap(([, args]) => args)).not.toContain(write);
      }
      if (useWarmHolder) expect(execute.mock.calls.map(([, args]) => args)).toEqual([["--pin", alias]]);
      if (scenario === "partial rows") {
        expect(execute.mock.calls.map(([, args]) => args)).toEqual([
          ["--pin", executable], ["--pin", workspace, alias], ["--pin", workspace], ["--pin", alias],
        ]);
      }
      if (scenario === "live-writer lookup unavailable") {
        expect(execute.mock.calls.map(([, args]) => args)).toEqual([
          ["--pin", executable], ["--pin", workspace, alias], ["--pin", workspace],
        ]);
      }
    } finally {
      useWarmHolder = true;
      vi.mocked(listAuthorizedWorkspaceProjects).mockReset();
      staging.mockRestore();
      statePaths.mockRestore();
    }
  });

  it.runIf(process.platform === "win32")("reports helper unavailable when an owner-bound pin batch splits after status 4", async () => {
    const paths = ["C:/blocked", "C:/readable"];
    const child = new BootChild();
    child.respond = frame => {
      const operands = frame.subarray(8).toString("utf16le").split("\0").slice(1);
      if (operands.some(path => path.endsWith("blocked"))) frameReply(child, frame, "", 4);
      else frameReply(child, frame, JSON.stringify([{ ...DIRECTORY, canonical: paths[1] }]));
    };
    startChild(child);
    const scope = createPinScope();
    try {
      const result = scope.run(() => admitObligations({
        purpose: "mxc-launch", principal: "mxc",
        rows: paths.map(path => ({
          spelling: { path, literal: true }, polarity: { effect: "allow", access: "lookup" }, source: "command-operand",
        })),
      }));
      expect(result.admitted).toEqual([]);
      expect(result.unresolved.map(row => [row.origin.row, row.reason]))
        .toEqual(paths.map(path => [path, "helper-unavailable"]));
      expect(child.write).toHaveBeenCalledOnce();
      expect(child.killed).toBe(true);
      expect(execute).not.toHaveBeenCalled();
    } finally {
      await scope.close();
    }
  });

  it.runIf(process.platform === "win32")("recovers a readable batch row on the same holder session after a path refusal", () => {
    const denied = "C:/blocked";
    const readable = "C:/readable";
    const child = new BootChild();
    child.respond = frame => {
      const id = frame.readUInt32LE(4).toString(16).padStart(8, "0");
      const operands = frame.subarray(8).toString("utf16le").split("\0").slice(1);
      const refused = operands.some(path => path.endsWith("blocked"));
      const payload = refused ? "4" : `0${JSON.stringify([{ ...DIRECTORY, canonical: readable }])}`;
      child.chunks.push(Buffer.from(`${id}${payload}\r\n`));
    };
    startChild(child);
    vi.stubGlobal("process", Object.create(process, { platform: { value: "win32" } }));
    try {
      const rows = withWindowsRuntimePathFacts(() => admitWindowsLookupPaths([denied, readable], "mxc-launch"));
      expect(rows.has(denied)).toBe(false);
      expect(rows.get(readable)?.target).toBe(readable);
      expect(child.write).toHaveBeenCalledTimes(3);
      expect(child.signalStop).not.toHaveBeenCalled();
      expect(execute).not.toHaveBeenCalled();
      // Exercise retirement through the same transport before the next case.
      child.respond = frame => { child.chunks.push(Buffer.from(frame.subarray(0, 8))); };
      execute.mockReturnValue(Buffer.from(JSON.stringify([MISSING])));
      expect(withWindowsRuntimePathFacts(() => pinWindowsPaths([readable]))[0]?.exists).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("replays a failed runtime pipe staging without waiting for the staging process to exit", async () => {
    const koffi: typeof import("koffi") = createRequire(import.meta.url)("koffi");
    const native = await vi.importActual<typeof import("../../main/windows-paths/path-facts-job.js")>("../../main/windows-paths/path-facts-job.js");
    const path = resolve("partial startup");
    const read = () => pinWindowsPaths([path]);
    execute.mockReturnValue(Buffer.from(JSON.stringify([MISSING])));
    const cli = read();
    const cliTimeout = execute.mock.calls[0]?.[2].timeout;
    execute.mockClear();
    let now = 0;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
    const wait = vi.fn((_process: bigint, timeout: number) => { now += timeout + 1; return 258; });
    const close = vi.fn(() => 1);
    const createJob = () => 100;
    const createProcess = (...args: unknown[]) => {
      const info = args[9] as Buffer;
      info.writeBigInt64LE(200n);
      info.writeBigInt64LE(201n, 8);
      return 1;
    };
    const duplicateHandle = () => 0;
    const kernel: Record<string, (...args: never[]) => number> = {
      CloseHandle: close,
      CreateJobObjectW: createJob,
      GetNamedPipeClientProcessId: (_pipe: number, pid: Buffer) => { pid.writeUInt32LE(process.pid); return 1; },
      InitializeProcThreadAttributeList: (_storage: Buffer | null, _count: number, _flags: number, size: Buffer) => {
        size.writeBigUInt64LE(128n);
        return 1;
      },
      CreateProcessW: createProcess,
      DuplicateHandle: duplicateHandle,
      WaitForSingleObject: wait,
    };
    const load = vi.spyOn(koffi, "load").mockReturnValue({
      func: (signature: string) => kernel[signature.split(" ")[2]?.split("(")[0] ?? ""] ?? (() => 1),
    } as ReturnType<typeof koffi.load>);
    startProcess.mockImplementationOnce(native.startWindowsBootPathFactsProcess);
    vi.stubGlobal("process", Object.create(process, { platform: { value: "win32" } }));
    try {
      expect(withWindowsRuntimePathFacts(read, import.meta.filename)).toEqual(cli);
      expect(close).toHaveBeenCalledWith(100);
      expect(close).toHaveBeenCalledWith(200n);
      expect(wait).not.toHaveBeenCalled();
      expect(execute).toHaveBeenCalledOnce();
      expect(execute.mock.calls[0]?.[2].timeout).toBe(cliTimeout);
    } finally {
      vi.unstubAllGlobals();
      load.mockRestore();
      clock.mockRestore();
    }
  });

  it("maps a runtime timeout within the original budget when the child is slow to exit", async () => {
    const child = new BootChild();
    const requestBudget = 300;
    const cell = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
    let canExit = false;
    child.exited = vi.fn((until = 0) => {
      if (until > performance.now()) Atomics.wait(cell, 0, 0, until - performance.now());
      return canExit;
    });
    child.respond = () => { Atomics.wait(cell, 0, 0, requestBudget); };
    startChild(child);
    const path = resolve("slow helper exit");
    const read = () => pinWindowsPaths([path]);
    execute.mockImplementationOnce(() => {
      throw Object.assign(new Error("CLI timeout"), { code: "ETIMEDOUT" });
    });
    const cli = thrown(read);
    execute.mockClear();
    vi.stubGlobal("process", Object.create(process, { platform: { value: "win32" } }));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const start = performance.now();
      const warm = thrown(() => withWindowsRuntimePathFacts(read, import.meta.filename));
      expect(performance.now() - start).toBeLessThan(requestBudget + 50);
      expect(warm).toMatchObject({ message: cli.message, code: cli.code });
      expect(child.killed).toBe(true);
      expect(child.exited).toHaveBeenCalledExactlyOnceWith(0);
      expect(execute).not.toHaveBeenCalled();
    } finally {
      canExit = true;
      await vi.advanceTimersByTimeAsync(10);
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it("replays a runtime read through the verified replacement after the helper file ID changes", () => {
    const child = new BootChild();
    const path = resolve("replaced helper");
    const read = () => pinWindowsPaths([path]);
    const warmRead = () => withWindowsRuntimePathFacts(read, import.meta.filename);
    const reply = Buffer.from(JSON.stringify([MISSING]));
    execute.mockReturnValueOnce(reply);
    const cli = read();
    execute.mockClear();
    const replacementIdentity = "verified-image:file-id-2";
    imageIdentity.mockReturnValue("verified-image:file-id-1");
    startChild(child);
    vi.stubGlobal("process", Object.create(process, { platform: { value: "win32" } }));
    try {
      expect(warmRead()).toHaveLength(1);
      const replacementVerified = vi.fn();
      verifyHelper.mockImplementationOnce(replacementVerified);
      imageIdentity.mockReturnValue(replacementIdentity);
      execute.mockImplementationOnce((file, args) => {
        expect(replacementVerified).toHaveBeenCalledOnce();
        expect(child.killed).toBe(true);
        expect(file).toBe(helper);
        expect(args).toEqual(["--pin", path]);
        return reply;
      });
      expect(warmRead()).toEqual(cli);
      expect(execute).toHaveBeenCalledOnce();
      expect(child.write).toHaveBeenCalledOnce();
      expect(startProcess).toHaveBeenCalledOnce();

      const fresh = new BootChild();
      startChild(fresh);
      expect(warmRead()).toHaveLength(1);
      expect(fresh.write).toHaveBeenCalledOnce();
      expect(execute).toHaveBeenCalledOnce();
      fresh.respond = () => { fresh.chunks.push(Buffer.from("invalid frame\r\n")); };
      execute.mockReturnValueOnce(reply);
      expect(warmRead()).toEqual(cli);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("shares the holder transport, preserves failures and stops polling at the shutdown deadline", async () => {
    const child = new BootChild();
    startChild(child);
    const path = resolve("holder path");
    const read = <T>(check: () => T) => withWindowsRuntimePathFacts(check, import.meta.filename);
    vi.stubGlobal("process", Object.create(process, { platform: { value: "win32" } }));
    try {
      expect(read(() => pinWindowsPaths([path]))).toHaveLength(1);
      expect(read(() => readWindowsDacls([path], { access: true }))).toHaveLength(1);
      expect(read(() => pinWindowsPaths([path]))).toHaveLength(1);
      expect(startProcess).toHaveBeenCalledOnce();
      expect(verifyHelper).toHaveBeenCalledTimes(3);
      expect(child.write.mock.calls.map(([frame]) => Buffer.from(frame).subarray(8).toString("utf16le").split("\0"))).toEqual([
        ["--pin", path], ["--dacl", "--access", path], ["--pin", path],
      ]);

      child.respond = () => { child.chunks.push(Buffer.from("[]\r\n")); };
      execute.mockReturnValue(Buffer.from(JSON.stringify([MISSING])));
      expect(read(() => pinWindowsPaths([path]))[0]?.exists).toBe(false);
      expect(child.signalStop).toHaveBeenCalledOnce();
      expect(execute).toHaveBeenCalledTimes(1);

      startProcess.mockReturnValueOnce(undefined);
      expect(read(() => pinWindowsPaths([path]))[0]?.exists).toBe(false);
      expect(execute).toHaveBeenCalledTimes(2);

      const pending = new BootChild();
      const exited = vi.fn(() => false);
      pending.exited = exited;
      startChild(pending);
      expect(read(() => pinWindowsPaths([path]))).toHaveLength(1);
      const shutdown = new AbortController();
      const reason = new Error("Shutdown deadline expired");
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const stop = stopWindowsRuntimePathFacts(shutdown.signal);
      const rejected = expect(stop).rejects.toBe(reason);
      await vi.advanceTimersByTimeAsync(10);
      expect(exited).toHaveBeenCalledTimes(2);
      shutdown.abort(reason);
      await rejected;
      await vi.advanceTimersByTimeAsync(50);
      expect(exited).toHaveBeenCalledTimes(2);
      expect(vi.getTimerCount()).toBe(0);
      expect(() => read(() => pinWindowsPaths([path]))).toThrow("session is closed");
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it("reuses lease pins only within synchronous callbacks and stops them on return", async () => {
    const child = new BootChild();
    startChild(child);
    const lease = createPinScope();
    const path = resolve("lease path");
    try {
      for (let index = 0; index < 7; index++) {
        await Promise.resolve();
        lease.run(() => pinWindowsPaths([path]));
      }
      replyOnce(Buffer.from(JSON.stringify([MISSING])));
      expect(pinWindowsPaths([path])).toHaveLength(1);
      expect(child.killed).toBe(false);
    } finally {
      await lease.close();
    }
    expect(child.write).toHaveBeenCalledTimes(7);
    expect(execute).toHaveBeenCalledOnce();
    expect(child.closed).toBe(true);
    expect(() => lease.run(() => pinWindowsPaths([path]))).toThrow("session is closed");
  });

  it.each(["owner", "abort", "image", "crash", "garbled"] as const)(
    "refuses a scoped pin after %s and never retries the dispatched batch", async failure => {
      const child = new BootChild();
      startChild(child);
      const controller = new AbortController();
      let ownsLease = true;
      const scope = createPinScope(controller.signal, () => {
        if (!ownsLease) throw new Error("Invocation ended");
      });
      const path = resolve("lease path");
      try {
        scope.run(() => pinWindowsPaths([path]));
        ownsLease = failure !== "owner";
        if (failure === "image") imageIdentity.mockReturnValueOnce("changed-image");
        child.respond = frame => {
          if (failure === "abort") controller.abort(new Error("Lease aborted"));
          else if (failure === "garbled") child.chunks.push(Buffer.from("broken\r\n"));
          else if (failure === "crash") child.exitStatus = () => 3;
          else child.send(frame);
        };
        const message = {
          owner: "Invocation ended", abort: "Lease aborted", image: "helper identity changed",
          crash: "helper failed (exit 3)",
          garbled: thrown(() => JSON.parse("broken\r\n")).message,
        }[failure];
        expect(() => scope.run(() => pinWindowsPaths([path]))).toThrow(message);
        expect(execute).not.toHaveBeenCalled();
      } finally {
        await scope.close();
      }
      expect(child.closed).toBe(true);
    },
  );

  it("rejects stale reply bytes with the same syntax error through both pin transports", async () => {
    const child = new BootChild();
    startChild(child);
    const scope = createPinScope();
    const path = resolve("lease path");
    const staleReply = Buffer.from("000000010[]\r\n");
    const expected = thrown(() => JSON.parse(staleReply.toString()));
    const read = () => pinWindowsPaths([path]);
    try {
      scope.run(read);
      child.respond = () => { child.chunks.push(staleReply); };
      const resident = thrown(() => scope.run(read));
      expect(execute).not.toHaveBeenCalled();
      replyOnce(staleReply);
      const oneShot = thrown(read);
      for (const error of [resident, oneShot]) {
        expect(error.constructor).toBe(SyntaxError);
        expect(error.message).toBe(expected.message);
      }
    } finally {
      await scope.close();
    }
    expect(child.closed).toBe(true);
  });

  it("refuses lease return when the helper job teardown cannot be verified", async () => {
    const child = new BootChild();
    child.terminate.mockImplementation(() => { throw new Error("Job termination failed"); });
    let exited = false;
    child.exited.mockImplementation(() => exited);
    startChild(child);
    const scope = createPinScope();
    scope.run(() => pinWindowsPaths([resolve("lease path")]));
    exited = true;
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await expect(scope.close()).rejects.toThrow("helper teardown could not be confirmed");
      expect(() => scope.run(() => pinWindowsPaths([resolve("lease path")]))).toThrow("session is closed");
      expect(child.signalStop).toHaveBeenCalledOnce();
      expect(execute).not.toHaveBeenCalled();
    } finally {
      warning.mockRestore();
    }
  });

  it("blocks the next effect when termination succeeds without confirming exit", async () => {
    const child = new BootChild();
    let exited = false;
    child.exited.mockImplementation(() => exited);
    startChild(child);
    const scope = createPinScope();
    const publish = vi.fn();
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      scope.run(() => pinWindowsPaths([resolve("lease path")]));
      await expect(async () => {
        await scope.close();
        publish();
      }).rejects.toThrow("helper teardown could not be confirmed");
      expect(child.killed).toBe(true);
      expect(publish).not.toHaveBeenCalled();
    } finally {
      exited = true;
      warning.mockRestore();
    }
  });

  it("blocks the next effect when the worker fails after the final reply", async () => {
    const child = new BootChild();
    startChild(child);
    const scope = createPinScope();
    const launch = vi.fn();
    scope.run(() => pinWindowsPaths([resolve("holder path")]));
    const [worker] = workers;
    if (!worker) throw new Error("Expected a worker to serve the final reply");
    worker.deferExit = true;
    const closing = (async () => {
      await scope.close();
      launch();
    })();
    const outcome = closing.catch(error => error);
    await Promise.resolve();
    worker.emit("error", new Error("worker failed after reply"));
    worker.emit("exit", 1);
    expect(await outcome).toMatchObject({ message: expect.stringContaining("helper session was refused") });
    expect(child.closed).toBe(true);
    expect(launch).not.toHaveBeenCalled();
  });

  it("serves all 24 desktop boot observations through one child and stops it when boot closes", async () => {
    const root = resolve("boot home");
    const boundary = resolve(root, "config");
    const child = new BootChild();
    startChild(child);
    await runBoot(() => {
      for (let i = 0; i < 12; i++) {
        expect(readWindowsDacls([root], { access: true })).toHaveLength(1);
        expect(pinWindowsPaths([root, boundary])).toHaveLength(2);
      }
      expect(child.killed).toBe(false);
    });
    expect(startProcess).toHaveBeenCalledExactlyOnceWith(helper, 300, expect.any(Function), true);
    expect(child.write).toHaveBeenCalledTimes(24);
    expect(child.killed).toBe(true);
    expect(workers[0]?.retired).toBe(true);
    expect(child.closed).toBe(true);
  });

  it("rejects a split duplicate response delivered while a later request is pending", async () => {
    const child = new BootChild();
    startChild(child);
    let first: Buffer | undefined;
    child.respond = frame => {
      if (first) child.send(first, true);
      else {
        first = frame;
        child.send(frame);
      }
    };
    await runBoot(() => {
      expect(pinWindowsPaths([resolve("first")])).toHaveLength(1);
      const error = thrown(() => pinWindowsPaths([resolve("second")]));
      expect(error.constructor).toBe(Error);
      expect(error.message).toBe("Invalid Windows path facts response");
      expect(child.killed).toBe(true);
    });
  });

  it.each([true, false])("isolates late replies after timeout with teardown confirmation %s", async confirmed => {
    const late = new BootChild();
    const current = new BootChild();
    const target = resolve("timed out");
    let delayed: Buffer | undefined;
    late.respond = frame => { delayed = frame; };
    if (!confirmed) {
      late.terminate.mockImplementation(() => { throw new Error("Job termination failed"); });
      late.exited.mockReturnValue(true);
    }
    current.respond = frame => {
      if (!delayed) throw new Error("Missing delayed request");
      late.send(delayed);
      current.send(frame);
    };
    startChild(late);
    startChild(current);
    const wait = vi.spyOn(Atomics, "wait").mockReturnValueOnce("timed-out");
    try {
      await runBoot(() => {
        const error = thrown(() => pinWindowsPaths([target]));
        expect(error.code).toBe("ETIMEDOUT");
        expect(isWindowsPathKindHelperUnavailable(error)).toBe(true);
        expect(late.killed).toBe(confirmed);
        expect(late.signalStop).toHaveBeenCalledOnce();
        if (confirmed) {
          expect(pinWindowsPaths([target, resolve("fresh")])).toHaveLength(2);
        } else {
          const refused = thrown(() => pinWindowsPaths([target, resolve("fresh")]));
          expect(isWindowsPathKindHelperUnavailable(refused)).toBe(true);
          expect(refused.message).toBe("Windows path facts helper teardown could not be confirmed");
          expect(startProcess).toHaveBeenCalledOnce();
        }
      });
    } finally {
      wait.mockRestore();
    }
  });

  it("owns child teardown even when the worker fails before handling close", async () => {
    const child = new BootChild();
    startChild(child);
    await runBoot(() => {
      pinWindowsPaths([resolve("first")]);
      workers[0]?.emit("error", new Error("worker failed"));
      expect(child.killed).toBe(true);
      expect(workers[0]?.retired).toBe(true);
    });
  });

  it("closes during worker startup without dispatching or releasing handles before the worker exits", async () => {
    delayWorkerStart = true;
    const child = new BootChild();
    startChild(child);
    const wait = vi.spyOn(Atomics, "wait").mockReturnValueOnce("timed-out");
    try {
      await runBoot(() => {
        expect(thrown(() => pinWindowsPaths([resolve("startup")])).code).toBe("ETIMEDOUT");
        expect(child.signalStop).toHaveBeenCalledOnce();
        expect(child.killed).toBe(true);
        expect(child.closed).toBe(false);
      });
      workers[0]?.start();
      expect(workers[0]?.retired).toBe(true);
      expect(child.closed).toBe(true);
      expect(child.write).not.toHaveBeenCalled();
      expect(execute).not.toHaveBeenCalled();
    } finally {
      wait.mockRestore();
    }
  });

  it("signals pending I/O and waits for child exit and I/O drain before releasing handles", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const child = new BootChild();
    let confirmed = false;
    const drain = deferred<readonly Buffer[]>();
    child.exited.mockImplementation(() => confirmed);
    child.respond = () => { child.drained = () => drain.promise; };
    startChild(child);
    const wait = vi.spyOn(Atomics, "wait").mockReturnValueOnce("timed-out");
    try {
      await runBoot(() => {
        expect(thrown(() => pinWindowsPaths([resolve("pending")])).code).toBe("ETIMEDOUT");
        expect(child.write).toHaveBeenCalledOnce();
        expect(child.signalStop).toHaveBeenCalledOnce();
        expect(child.killed).toBe(true);
      });
      expect(workers[0]?.retired).toBe(false);
      confirmed = true;
      await vi.advanceTimersToNextTimerAsync();
      expect(child.closed).toBe(false);
      drain.resolve([]);
      await drain.promise;
      expect(workers[0]?.retired).toBe(true);
      expect(child.closed).toBe(true);
      expect(execute).not.toHaveBeenCalled();
    } finally {
      wait.mockRestore();
      vi.useRealTimers();
    }
  });

  it.each([["read", false], ["write", false], ["read", true]] as const)("drains a pending %s when cancellation throws %s", async (direction, throwOnCancel) => {
    const { windowsBootPathFactsPipe } = await vi.importActual<typeof import("../../main/windows-paths/path-facts-job.js")>("../../main/windows-paths/path-facts-job.js");
    const handles = { input: 1, output: 2, process: 3, stopEvent: 4, ioEvent: 5 };
    const handle = direction === "read" ? handles.output : handles.input;
    const frame = Buffer.from([0x12, 0x34]);
    const heap = new Map<unknown, Buffer>();
    const alloc = vi.fn((_type, length: number) => {
      const pointer = Symbol();
      heap.set(pointer, Buffer.alloc(length));
      return pointer;
    });
    const free = vi.fn((pointer: unknown) => { expect(heap.delete(pointer)).toBe(true); });
    let data: unknown;
    let record: unknown;
    const transfer = vi.fn((file, buffer, length, count, overlapped) => {
      expect([file, length, count]).toEqual([handle, frame.length, null]);
      expect(heap.get(overlapped)?.readBigInt64LE(24)).toBe(BigInt(handles.ioEvent));
      expect(heap.get(buffer)).toEqual(direction === "write" ? frame : Buffer.alloc(frame.length));
      data = buffer;
      record = overlapped;
      return 0;
    });
    let drainInstalled = false;
    const cancel = vi.fn(() => {
      drainInstalled = pipe.drained() !== undefined;
      if (throwOnCancel) throw new Error("CancelIoEx binding failed");
      return 1;
    });
    const result = vi.fn((file, overlapped) => {
      expect([file, overlapped]).toEqual([handle, record]);
      expect(heap.has(record) && heap.has(data)).toBe(true);
      return 0;
    });
    const lastError = vi.fn().mockReturnValueOnce(997).mockReturnValueOnce(996).mockReturnValueOnce(throwOnCancel ? 109 : 995);
    const pipe = windowsBootPathFactsPipe(handles, {
      ffi: {
        alloc, free,
        encode: (pointer, _type, bytes) => { heap.get(pointer)?.set(bytes); },
        decode: vi.fn(),
      },
      read: transfer, write: transfer, cancel, result, lastError,
      wait: () => 258, waitAny: () => 0, exitCode: vi.fn(),
    });
    vi.useFakeTimers({ toFake: ["setImmediate", "clearImmediate"] });
    try {
      expect(() => direction === "read" ? pipe.read(frame.length) : pipe.write(frame)).toThrow("Windows path facts pipe interrupted");
      expect(transfer).toHaveBeenCalledOnce();
      expect(cancel).toHaveBeenCalledExactlyOnceWith(handle, record);
      expect(drainInstalled).toBe(true);
      await Promise.resolve();
      expect(result).toHaveBeenCalledOnce();
      expect(free).not.toHaveBeenCalled();
      expect(heap.size).toBe(2);
      const drained = pipe.drained();
      expect(drained).toBeDefined();
      await vi.advanceTimersToNextTimerAsync();
      await drained;
      expect(result).toHaveBeenCalledTimes(2);
      expect(free.mock.calls).toEqual([[data], [record]]);
      expect(heap.size).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["launch", "handshake"])("uses only the remaining budget for a confirmed pre-dispatch %s failure", async stage => {
    const child = new BootChild();
    const spendBudget = () => {
      vi.mocked(performance.now).mockReturnValue(110);
    };
    if (stage === "launch") {
      startProcess.mockImplementationOnce(() => { spendBudget(); return undefined; });
    } else {
      child.read = () => { spendBudget(); return Buffer.alloc(0); };
      startChild(child);
    }
    replyOnce(Buffer.from(JSON.stringify([MISSING])));
    await runBoot(() => expect(pinWindowsPaths([resolve("fallback")])).toHaveLength(1));
    if (stage === "handshake") expect(child.closed).toBe(true);
    expect(child.write).not.toHaveBeenCalled();
    expect(execute).toHaveBeenCalledExactlyOnceWith(helper, expect.any(Array), expect.objectContaining({ timeout: 190 }));
  });

  it("closes the session when the current reply has an invalid facts payload", async () => {
    const child = new BootChild();
    startChild(child);
    child.respond = frame => {
      const id = frame.readUInt32LE(4).toString(16).padStart(8, "0");
      child.chunks.push(Buffer.from(`${id}0[]\r\n`));
    };
    await runBoot(() => {
      expect(() => pinWindowsPaths([resolve("missing row")])).toThrow("Invalid Windows path facts response");
      expect(child.killed).toBe(true);
    });
  });

  it("refuses privacy approval for verifier and startup failures while preserving path-request errors", async () => {
    const verifierMessage = "Windows folder classifier does not match this build of Ave.";
    verifyHelper.mockImplementationOnce(() => { throw windowsPathKindHelperUnavailable(verifierMessage); });
    startProcess.mockImplementationOnce(() => { throw new Error("private job setup detail"); });
    const startup = new BootChild();
    startup.chunks = [];
    startup.exitStatus = () => 2;
    execute.mockImplementationOnce(() => { throw Object.assign(new Error("private launch details"), { code: "EACCES", syscall: "spawn" }); });
    const exit = new BootChild();
    exit.respond = frame => { exit.chunks.push(Buffer.from(`${frame.readUInt32LE(4).toString(16).padStart(8, "0")}4\r\n`)); };
    const framing = new BootChild();
    framing.respond = () => { framing.chunks.push(Buffer.from("garbled\r\n")); };
    const overrun = new BootChild();
    overrun.respond = frame => overrun.sendOversized(frame);
    const crashed = new BootChild();
    crashed.respond = () => {};
    crashed.exitStatus = () => 0xc0000005;
    crashed.terminate.mockImplementation(() => { throw new Error("Job termination failed after helper exit"); });
    crashed.exited.mockReturnValue(true);
    for (const child of [startup, exit, framing, overrun, crashed]) startChild(child);
    vi.stubEnv("SystemRoot", "C:\\Windows");
    try {
      await runBoot(() => {
        const root = resolve("boot home");
        const readHome = () => readWindowsDirectoryDacls([root])[0];
        expect(readHome()).toMatchObject({ category: "helper-unavailable", error: verifierMessage });
        for (const error of ["Windows path facts helper did not complete startup", "Windows path facts helper could not start (EACCES)"]) {
          const row = readHome();
          expect(row).toMatchObject({ category: "helper-unavailable", error });
          if (!row?.category) throw new Error("Missing home privacy category");
          expect(isAveHomePrivacyApprovable(row.category)).toBe(false);
        }
        expect(startup.killed).toBe(true);
        expect(readHome()).toMatchObject({ category: "read-back-failed", error: "Windows path facts helper failed (exit 4)" });
        const read = () => pinWindowsPaths([root]);
        const broken = thrown(read);
        expect(broken.constructor).toBe(Error);
        expect(broken.message).toBe("Invalid Windows path facts response");
        const overflow = thrown(read);
        expect(overflow.code).toBe("ENOBUFS");
        expect([broken, overflow].map(isWindowsPathKindHelperUnavailable)).toEqual([false, false]);
        expect(thrown(read)).toMatchObject({ message: "Windows path facts helper failed (exit 3221225477)", status: 0xc0000005 });
        expect(execute).toHaveBeenCalledOnce();
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("preserves valid surrogate pairs and gives ill-formed argv to the one-shot transport", async () => {
    const child = new BootChild();
    startChild(child);
    const pair = resolve("paired-\ud83d\ude80");
    const lone = resolve("unpaired-\ud83d");
    const replaced = lone.replace("\ud83d", "\ufffd");
    replyOnce(Buffer.from(JSON.stringify([{ ...MISSING, exists: false }])));
    await runBoot(() => {
      expect(pinWindowsPaths([pair])).toHaveLength(1);
      expect(pinWindowsPaths([lone])).toHaveLength(1);
    });
    expect(Buffer.from(child.write.mock.calls[0]?.[0] ?? []).subarray(8).toString("utf16le")).toBe(`--pin\0${pair}`);
    const argv = execute.mock.calls[0]?.[1];
    expect(argv).toEqual(["--pin", lone]);
    expect(Buffer.from(argv?.[1] ?? "", "utf8").toString()).toBe(replaced);
  });

  it("delivers all ordered operands when the quoted argv would exceed the Windows limit", () => {
    const prefix = `${resolve("path facts")}${sep}`;
    const paths = Array.from({ length: 160 }, (_, index) => `${prefix}${index}-😀`.padEnd(253, "x"));
    expect(paths.every(path => path.length === 253)).toBe(true);
    const oldUnits = windowsCommandLineLength(helper, ["--dacl", "--parent", ...paths]);
    expect(oldUnits).toBeGreaterThan(WINDOWS_COMMAND_LINE_LIMIT);

    execute.mockImplementation((file, args, options) => {
      if (windowsCommandLineLength(file, args) > WINDOWS_COMMAND_LINE_LIMIT) throw new Error("CreateProcessW argument limit");
      expect(args).toEqual(["--dacl", "--parent", "--stdin"]);
      const input = options.input;
      if (!input) throw new Error("Missing DACL stdin frame");
      expect(input.readUInt32LE(0)).toBe(input.length - 4);
      expect(input.readUInt32LE(4)).toBe(paths.length);
      let offset = 8;
      const requests = paths.map(() => {
        const length = input.readUInt32LE(offset);
        offset += 4 + length;
        return input.toString("utf8", offset - length, offset);
      });
      expect(offset).toBe(input.length);
      expect(requests).toEqual(paths);
      const reply = Buffer.from(JSON.stringify(requests.map(requestPath => ({ ...MISSING, requestPath }))));
      return stdoutWithEncoding(reply, options.encoding);
    });

    const rows = readWindowsDacls(paths, { parent: true });
    expect(rows).toHaveLength(paths.length);
    expect(rows.every(row => row.exists === false && row.parent === null)).toBe(true);
    expect(() => readWindowsDacls(paths)).toThrow(/command line exceeds the process limit/);
    expect(execute).toHaveBeenCalledOnce();
  });

  it("rejects oversized or lossy frames before opening the helper", () => {
    const target = resolve("protected");
    const long = `${target}${"x".repeat(800)}`;
    expect(() => readWindowsDacls(Array.from({ length: 2_049 }, () => target), { parent: true })).toThrow(/size limit/);
    expect(() => readWindowsDacls(Array.from({ length: 1_400 }, () => long), { parent: true })).toThrow(/size limit/);
    for (const path of [`${target}\0suffix`, `${target}\ud800`]) {
      expect(() => readWindowsDacls([path], { parent: true })).toThrow(/invalid path/);
    }
    expect(execute).not.toHaveBeenCalled();
  });

  it("refuses the entire verification reply if a later row is missing, substituted or malformed", () => {
    const paths = [resolve("parent first"), resolve("parent second")];
    const rows = paths.map(requestPath => ({ ...MISSING, requestPath }));
    replyOnce(Buffer.from(JSON.stringify([rows[0], rows[0]])));
    expect(() => readWindowsDacls(paths, { parent: true })).toThrow(/request path mismatch/);
    replyOnce(Buffer.from(JSON.stringify(rows.slice(0, 1))));
    expect(() => readWindowsDacls(paths, { parent: true })).toThrow(/response/);
    replyOnce(Buffer.from(JSON.stringify([rows[0], { ...rows[1], parent: true }])));
    expect(() => readWindowsDacls(paths, { parent: true })).toThrow(/parent DACL/);
  });

  it("rejects malformed UTF-8 that could decode to the exact request path", () => {
    const path = resolve("target-\ufffd");
    const valid = Buffer.from(JSON.stringify([{ ...MISSING, requestPath: path }]));
    const replacement = Buffer.from("\ufffd");
    const offset = valid.lastIndexOf(replacement);
    expect(offset).toBeGreaterThanOrEqual(0);
    const malformed = Buffer.concat([valid.subarray(0, offset), Buffer.from([0xff]), valid.subarray(offset + replacement.length)]);
    expect(malformed.toString("utf8")).toBe(valid.toString("utf8"));

    replyOnce(valid);
    expect(readWindowsDacls([path], { parent: true })).toMatchObject([{ exists: false, parent: null }]);
    replyOnce(malformed);
    expect(() => readWindowsDacls([path], { parent: true })).toThrow(/encoding utf-8/i);
  });

  it.each([
    ["path pin", pinWindowsPaths],
    ["DACL", readWindowsDacls],
    ["DACL with content", (paths: readonly string[]) => readWindowsDacls(paths, { content: true })],
    ["parent DACL with content", (paths: readonly string[]) => readWindowsDacls(paths, { parent: true, content: true })],
  ] as const)("rejects malformed UTF-8 in a %s reply", (_mode, request) => {
    const path = resolve("target-\ufffd");
    const volumeSerial = "0x0000000000000001";
    const fileId = "0x00000000000000000000000000000001";
    const valid = Buffer.from(JSON.stringify([{
      ...MISSING, exists: true, canonical: path, volumeSerial, fileId,
      volumeSerialNumber: volumeSerial, fileIndex: volumeSerial, changeTime: volumeSerial,
      identity: { volumeSerial, fileId }, owner: MISSING.currentUserSid, protected: true, nullDacl: false, aces: [], contentHex: "41",
    }]));
    const replacement = Buffer.from("\ufffd");
    const offset = valid.lastIndexOf(replacement);
    expect(offset).toBeGreaterThanOrEqual(0);
    const malformed = Buffer.concat([valid.subarray(0, offset), Buffer.from([0xff]), valid.subarray(offset + replacement.length)]);
    expect(malformed.toString("utf8")).toBe(valid.toString("utf8"));

    replyOnce(valid);
    expect(request([path])).toMatchObject([{ exists: true, canonical: path }]);
    replyOnce(malformed);
    expect(() => request([path])).toThrow(/encoding utf-8/i);
  });

  function thrown(run: () => unknown): NodeJS.ErrnoException {
    try { run(); } catch (error) { return error as NodeJS.ErrnoException; }
    throw new Error("expected a failure");
  }

  it("names a helper that does not answer within its bound by its cause and code alone, as unavailable", async () => {
    const { execFileSync: spawnReal } = await vi.importActual<typeof import("node:child_process")>("node:child_process");
    const sleeper = sleepingHelper();
    execute.mockImplementationOnce((_file, _args, options) => spawnReal(sleeper.file, sleeper.args, { ...options, input: undefined }));
    const error = thrown(() => readWindowsDacls([resolve("timed out")]));
    expect(error).toMatchObject({ message: "Windows path facts helper did not answer within 300 ms", code: "ETIMEDOUT" });
    expect(isWindowsPathKindHelperUnavailable(error)).toBe(true);
    expect(error.message).not.toContain(sleeper.file);
    expect(error.cause).toBeUndefined();
    expect(error).not.toHaveProperty("path");
    expect(error).not.toHaveProperty("syscall");
  });

  it("names a helper that cannot start by its code alone, as unavailable, and keeps a non-zero exit a helper failure", () => {
    execute.mockImplementationOnce(() => { throw Object.assign(new Error(`spawnSync ${helper} ENOENT`), { code: "ENOENT", syscall: `spawnSync ${helper}`, path: helper }); });
    const missing = thrown(() => pinWindowsPaths([resolve("missing")]));
    expect(missing).toMatchObject({ message: "Windows path facts helper could not start (ENOENT)", code: "ENOENT" });
    expect(isWindowsPathKindHelperUnavailable(missing)).toBe(true);
    expect(missing.message).not.toContain(helper);

    execute.mockImplementationOnce(() => { throw Object.assign(new Error(`Command failed: ${helper}`), { status: 5 }); });
    const failed = thrown(() => pinWindowsPaths([resolve("failed")]));
    expect(failed.message).toBe("Windows path facts helper failed (exit 5)");
    expect(isWindowsPathKindHelperUnavailable(failed)).toBe(false);
  });
});

describe("Windows desktop facts lease", () => {
  function setReply(child: BootChild, payload: string, status = 0): void {
    child.respond = frame => {
      const id = frame.readUInt32LE(4).toString(16).padStart(8, "0");
      child.chunks.push(Buffer.from(`${id}${status}${payload}\r\n`));
    };
  }

  async function setup(handoff = true) {
    vi.doUnmock("../windows-boot-path-facts.js");
    vi.resetModules();
    vi.stubEnv("SystemRoot", "C:\\Windows");
    const leaseNativeHost = await import("../windows-native-host.js");
    vi.spyOn(leaseNativeHost, "runWindowsNative").mockImplementation(operation => operation());
    vi.spyOn(leaseNativeHost, "assertWindowsNativeHost").mockImplementation(() => {});
    const facts = await import("../windows-boot-path-facts.js");
    const { pinWindowsPaths, readWindowsDacls } = await import("../windows-path-facts.js");
    const home = await import("../ave-home.js");
    vi.stubGlobal("process", Object.create(process, { platform: { value: "win32" } }));
    execute.mockReset().mockReturnValue(Buffer.from(JSON.stringify([MISSING])));
    imageIdentity.mockReset().mockReturnValue("verified-image");
    startProcess.mockReset();
    delayWorkerStart = false;
    const child = new BootChild();
    startChild(child);
    const pin = () => pinWindowsPaths([DIRECTORY.canonical]);
    const read = () => facts.withWindowsDesktopPathFacts(pin);
    await facts.withWindowsBootPathFacts(import.meta.filename, async () => pin(),
      handoff ? () => ({ home: DIRECTORY.canonical, rootIdentity: `${DIRECTORY.volumeSerial}:${DIRECTORY.fileId}` }) : undefined);
    // The fixture ships a missing row by default. Return the sealed object for healthy lease reads.
    setReply(child, JSON.stringify([DIRECTORY]));
    const readDacl = () => facts.withWindowsDesktopPathFacts(() => readWindowsDacls([DIRECTORY.canonical]));
    const worker = workers.at(-1);
    if (!worker) throw new Error("Expected a boot path facts worker");
    return { facts, home, child, worker, read, readDacl, pin, pinWindowsPaths };
  }

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("activates at load and stops borrowing at the original handoff expiry", async () => {
    let now = 0;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { facts, child, read } = await setup();
    execute.mockReturnValue(Buffer.from(JSON.stringify([DIRECTORY])));
    expect(read()[0]?.exists).toBe(true);
    expect(execute).toHaveBeenCalledOnce();
    facts.activateWindowsDesktopPathFacts();
    now = 9_000;
    expect(read()[0]?.exists).toBe(true);
    now = 10_000;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(child.closed).toBe(true);
    expect(read()[0]?.exists).toBe(true);
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it("rejects a read at expiry before any retirement timer runs", async () => {
    let now = 0;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { facts, child, read } = await setup();
    try {
      facts.activateWindowsDesktopPathFacts();
      expect(read()[0]?.exists).toBe(true);
      const warmWrites = child.write.mock.calls.length;
      imageIdentity.mockClear();
      now = 10_000;
      expect(child.closed).toBe(false);
      expect(read()[0]?.exists).toBe(false);
      expect(child.write).toHaveBeenCalledTimes(warmWrites);
      expect(imageIdentity).not.toHaveBeenCalled();
      expect(execute).toHaveBeenCalledOnce();
    } finally {
      facts.retireWindowsDesktopPathFacts();
    }
  });

  it("closes an ordinary boot with no handoff", async () => {
    const { facts, child, read } = await setup(false);
    facts.activateWindowsDesktopPathFacts();
    await facts.stopWindowsRuntimePathFacts(new AbortController().signal);
    expect(child.closed).toBe(true);
    expect(read()[0]?.exists).toBe(false);
  });

  async function setupHomeWrite() {
    const { facts, home, read, pin } = await setup(false);
    const { bindAveHomeAuthority } = await import("../ave-home-authority.js");
    vi.stubGlobal("__AVE_WINDOWS_PATH_KIND_SHA256__", "verified-image");
    const child = new BootChild();
    startProcess.mockClear();
    startChild(child);
    const { canonical: root, currentUserSid: sid, volumeSerial, fileId } = DIRECTORY;
    const allowed = {
      ...DIRECTORY, identity: { volumeSerial, fileId }, owner: sid, protected: true, nullDacl: false,
      aces: [{ type: 0, flags: 3, mask: 0x1f01ff, sid }], sacl: { integrityLabel: null, dynamicAccessControl: false },
    };
    const seal = (homePath = root) => home.setAveHomePrivacyAtBoot({
      enforcement: "win32-dacl", home: homePath, sid, rootIdentity: `${volumeSerial}:${fileId}`,
    });
    seal();
    setReply(child, JSON.stringify([allowed]));
    const close = async () => {
      home._resetAveHomePrivacyForTest();
      await facts.stopWindowsRuntimePathFacts(new AbortController().signal);
    };
    const asks = { configuration: read, answer: () => facts.withSharedWindowsPathFacts(pin) };
    return { facts, home, child, allowed, root, seal, bindAveHomeAuthority, close, asks, pin };
  }

  it("shares one helper across home effects and reads the root again before each write", async () => {
    const { home, child, allowed, root, bindAveHomeAuthority, close } = await setupHomeWrite();
    try {
      const first = bindAveHomeAuthority(resolve(root, "first"), root);
      const secondPath = resolve(root, "second");
      const second = bindAveHomeAuthority(secondPath, root);
      first();
      setReply(child, JSON.stringify([{ ...allowed, protected: false }]));
      expect(second).toThrow(expect.objectContaining({ path: secondPath, reason: "permissions" }));
      expect(home.getAveHomePrivacyDiagnostic()?.category).toBe("not-protected");
      setReply(child, JSON.stringify([MISSING]));
      expect(first).toThrow(home.WindowsAveHomeDaclRefusedError);
      expect(home.getAveHomePrivacyDiagnostic()?.category).toBe("read-back-failed");
      const report = vi.fn();
      home.setAveHomeWriteCheckFailureReporter(report);
      setReply(child, "", 4);
      expect(second).toThrow(expect.objectContaining({ code: "helper-unavailable" }));
      expect(report.mock.calls).toEqual([[{ kind: "exit", status: 4 }]]);
      setReply(child, JSON.stringify([allowed]));
      second();
      expect(report).toHaveBeenCalledOnce();
      expect(home.getAveHomePrivacyDiagnostic()).toBeUndefined();
      expect(startProcess).toHaveBeenCalledOnce();
      expect(child.write.mock.calls.map(([frame]) => Buffer.from(frame).subarray(8).toString("utf16le").split("\0")))
        .toEqual(Array(5).fill(["--dacl", "--access-no-account", root]));
      expect(execute).not.toHaveBeenCalled();
    } finally {
      await close();
    }
    expect(child.closed).toBe(true);
  });

  it.each(["named", "unavailable", "unresolved", "missing"])("keeps the first home refusal when the label is %s", async outcome => {
    const { home, child, allowed, root, close } = await setupHomeWrite();
    const sid = "S-1-1-0";
    const account = "Example";
    const extra = { ...allowed.aces[0], sid };
    const refused = { ...allowed, aces: [...allowed.aces, extra] };
    try {
      setReply(child, JSON.stringify([refused]));
      if (outcome === "unavailable") {
        execute.mockImplementationOnce(() => { throw Object.assign(new Error("unavailable"), { status: 4 }); });
      } else {
        const named = outcome === "named" ? { ...refused, aces: [...allowed.aces, { ...extra, account }] }
          : outcome === "unresolved" ? refused : allowed;
        execute.mockReturnValueOnce(Buffer.from(JSON.stringify([named])));
      }
      expect(() => home.assertAveHomeRootWritable(root)).toThrow(home.WindowsAveHomeDaclRefusedError);
      expect(home.getAveHomePrivacyDiagnostic()).toMatchObject({ category: "extra-principals", failedPath: root });
      expect(home.getAveHomePrivacyDiagnostic()?.extraPrincipals)
        .toEqual([{ sid, explicit: true, ...(outcome === "named" ? { account } : {}) }]);
      expect(child.write).toHaveBeenCalledOnce();
      expect(execute).toHaveBeenCalledExactlyOnceWith(helper, ["--dacl", "--access", root], expect.anything());
    } finally {
      await close();
    }
  });

  it.each(["configuration", "answer"] as const)("asks every %s path question again through one helper, with the one-shot answers and refusals", async scope => {
    const { child, root, close, asks: { [scope]: read }, pin } = await setupHomeWrite();
    const outcome = (ask: () => unknown): unknown => {
      try { return ask(); } catch (error) { return error instanceof Error ? { message: error.message, code: (error as NodeJS.ErrnoException).code } : error; }
    };
    const rows = [DIRECTORY, { ...DIRECTORY, fileId: "replaced" }, MISSING, DIRECTORY];
    try {
      for (const row of rows) {
        const payload = JSON.stringify([row]);
        setReply(child, payload);
        execute.mockReturnValueOnce(Buffer.from(payload));
        expect(outcome(read)).toEqual(outcome(pin));
      }
      setReply(child, "", 4);
      execute.mockImplementationOnce(() => { throw Object.assign(new Error("exit"), { status: 4 }); });
      expect(outcome(read)).toEqual(outcome(pin));
      setReply(child, "[{}]");
      execute.mockReturnValueOnce(Buffer.from("[{}]"));
      expect(outcome(read)).toEqual(outcome(pin));
      // Only the comparison reads outside the scope used a helper of their own.
      expect(execute).toHaveBeenCalledTimes(rows.length + 2);
      expect(startProcess).toHaveBeenCalledOnce();
      expect(child.write.mock.calls.map(([frame]) => Buffer.from(frame).subarray(8).toString("utf16le").split("\0")))
        .toEqual(Array(rows.length + 2).fill(["--pin", root]));
    } finally {
      await close();
    }
  });

  it.each((["configuration", "answer"] as const).flatMap(scope => ["framing", "helper exit", "timeout", "pipe error"].map(fault => [scope, fault] as const)))("answers a path question (%s) with a one-shot helper after %s", async (scope, fault) => {
    const { child, root, close, asks: { [scope]: read } } = await setupHomeWrite();
    try {
      setReply(child, JSON.stringify([DIRECTORY]));
      expect(read()[0]?.exists).toBe(true);
      child.respond = () => {
        if (fault === "framing") child.chunks.push(Buffer.from("wrong\r\n"));
        if (fault === "helper exit") child.killed = true;
        if (fault === "timeout") throw Object.assign(new Error("Fixture timeout"), { code: "ETIMEDOUT" });
        if (fault === "pipe error") throw new Error("Fixture pipe failure");
      };
      expect(execute).not.toHaveBeenCalled();
      expect(read()[0]?.exists).toBe(false);
      expect(execute).toHaveBeenCalledExactlyOnceWith(helper, ["--pin", root], expect.anything());
      expect(child.killed).toBe(true);
    } finally {
      await close();
    }
  });

  it.each(["configuration", "answer"] as const)("answers a path question (%s) with a one-shot helper once the app is closing", async scope => {
    const { root, close, asks: { [scope]: read } } = await setupHomeWrite();
    await close();
    startProcess.mockClear();
    expect(read()[0]?.exists).toBe(false);
    expect(execute).toHaveBeenCalledExactlyOnceWith(helper, ["--pin", root], expect.anything());
    expect(startProcess).not.toHaveBeenCalled();
  });

  it("asks through the shared helper only inside the scope, across its awaits", async () => {
    const { facts, child, root, close, pin } = await setupHomeWrite();
    try {
      setReply(child, JSON.stringify([DIRECTORY]));
      execute.mockReturnValue(Buffer.from(JSON.stringify([MISSING])));
      let resume = (): void => {};
      const paused = new Promise<void>(done => { resume = done; });
      const save = facts.withSharedWindowsPathFacts(async () => {
        const before = pin();
        await paused;
        return [before, pin()].map(rows => rows[0]?.exists);
      });
      expect(pin()[0]?.exists).toBe(false);
      expect(execute).toHaveBeenCalledExactlyOnceWith(helper, ["--pin", root], expect.anything());
      resume();
      expect(await save).toEqual([true, true]);
      expect(child.write).toHaveBeenCalledTimes(2);
      expect(execute).toHaveBeenCalledOnce();
    } finally {
      await close();
    }
  });

  it("keeps refusing a holder start inside an answer once the app is closing", async () => {
    const { facts, close, pin } = await setupHomeWrite();
    await close();
    expect(() => facts.withSharedWindowsPathFacts(() => facts.withWindowsRuntimePathFacts(pin))).toThrow();
    expect(execute).not.toHaveBeenCalled();
  });

  it("answers a stalled path question of an answer with a one-shot helper in the time left", async () => {
    const { child, root, close, asks: { answer } } = await setupHomeWrite();
    const { TOOL_TIMEOUT_POLICY } = await import("../tool-timeout-policy.js");
    const budget = TOOL_TIMEOUT_POLICY.windowsAclRequestMs;
    try {
      setReply(child, JSON.stringify([DIRECTORY]));
      expect(answer()[0]?.exists).toBe(true);
      const port = workers.at(-1)?.port.peer;
      if (!port) throw new Error("Expected a connected runtime port");
      vi.spyOn(port, "postMessage").mockImplementationOnce(() => {});
      let now = 1_000;
      vi.spyOn(performance, "now").mockImplementation(() => now);
      vi.spyOn(Atomics, "wait").mockImplementationOnce((_state, _index, _value, timeout) => {
        now += timeout ?? budget;
        return "timed-out";
      });
      execute.mockReturnValueOnce(Buffer.from(JSON.stringify([MISSING])));
      expect(answer()[0]?.exists).toBe(false);
      expect(child.killed).toBe(true);
      expect(execute).toHaveBeenCalledExactlyOnceWith(helper, ["--pin", root], expect.objectContaining({ timeout: budget / 2 }));
    } finally {
      await close();
    }
  });

  it.each(["healthy", "unverified"])("uses the remaining home write budget for a %s one-shot reply after a stall", async outcome => {
    const { home, child, allowed, root, bindAveHomeAuthority, close } = await setupHomeWrite();
    const { TOOL_TIMEOUT_POLICY } = await import("../tool-timeout-policy.js");
    const budget = TOOL_TIMEOUT_POLICY.windowsAclRequestMs;
    try {
      const write = bindAveHomeAuthority(resolve(root, "publication"), root);
      write();
      const port = workers.at(-1)?.port.peer;
      if (!port) throw new Error("Expected a connected runtime port");
      // Hold the next request in the worker queue and consume the entire requested wait.
      vi.spyOn(port, "postMessage").mockImplementationOnce(() => {});
      let now = 1_000;
      vi.spyOn(performance, "now").mockImplementation(() => now);
      vi.spyOn(Atomics, "wait").mockImplementationOnce((_state, _index, _value, timeout) => {
        now += timeout ?? budget;
        return "timed-out";
      });
      verifyHelper.mockClear();
      execute.mockReturnValueOnce(Buffer.from(JSON.stringify([outcome === "healthy" ? allowed : { ...allowed, identity: null }])));
      if (outcome === "healthy") {
        write();
        expect(home.getAveHomePrivacyDiagnostic()).toBeUndefined();
      } else {
        expect(write).toThrow(expect.objectContaining({ code: "helper-unavailable" }));
        expect(home.getAveHomePrivacyDiagnostic()?.category).toBe("helper-unavailable");
      }
      expect(child.killed).toBe(true);
      expect(verifyHelper).toHaveBeenCalledOnce();
      expect(execute).toHaveBeenCalledExactlyOnceWith(helper, ["--dacl", "--access-no-account", root], expect.objectContaining({
        timeout: budget - (now - 1_000),
      }));
      expect(now).toBeGreaterThan(1_000);
      expect(now).toBeLessThan(1_000 + budget);
    } finally {
      await close();
    }
  });

  it.each(["same", "different"])("starts a fresh session when the %s home is sealed again", async location => {
    const { child, allowed, root, seal, bindAveHomeAuthority, close } = await setupHomeWrite();
    const next = new BootChild();
    try {
      bindAveHomeAuthority(resolve(root, "first"), root)();
      const nextRoot = location === "same" ? root : resolve("other home");
      seal(nextRoot);
      expect(child.killed).toBe(true);
      startChild(next);
      setReply(next, JSON.stringify([{ ...allowed, canonical: nextRoot }]));
      bindAveHomeAuthority(resolve(nextRoot, "second"), nextRoot)();
      expect(child.write).toHaveBeenCalledOnce();
      expect(next.write).toHaveBeenCalledOnce();
      expect(startProcess).toHaveBeenCalledTimes(2);
      expect(execute).not.toHaveBeenCalled();
    } finally {
      await close();
    }
    expect(next.closed).toBe(true);
  });

  it("rejects an unsupported verb routed to the lease", async () => {
    const { facts } = await setup();
    expect(() => facts.readWindowsDesktopPathFacts(helper, ["--dacl", "--parent", DIRECTORY.canonical], 1024, Buffer.from))
      .toThrow("Unsupported Windows desktop path facts request");
    facts.retireWindowsDesktopPathFacts();
  });

  it("retires an overflowing desktop transport and reads only the halves with the remaining budget", async () => {
    let now = 0;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const { facts, child, pinWindowsPaths } = await setup();
    facts.activateWindowsDesktopPathFacts();
    child.respond = frame => {
      now = 10;
      child.sendOversized(frame);
    };
    const paths = ["left", "right"].map(name => resolve(DIRECTORY.canonical, name));
    try {
      expect(facts.withWindowsDesktopPathFacts(() => pinWindowsPaths(paths, { batch: true }))).toEqual([MISSING, MISSING]);
      expect(execute.mock.calls.map(([, args, options]) => [args, options.timeout])).toEqual(paths.map(path => [["--pin", path], 290]));
    } finally {
      await facts.stopWindowsRuntimePathFacts(new AbortController().signal);
    }
    expect(child.closed).toBe(true);
  });

  it.each(["framing", "helper exit", "timeout", "pipe error"])(
    "retires a generation after %s and does one full-budget read",
    async fault => {
      const { facts, child, read } = await setup();
      facts.activateWindowsDesktopPathFacts();
      child.respond = () => {
        if (fault === "framing") child.chunks.push(Buffer.from("wrong\r\n"));
        if (fault === "helper exit") child.killed = true;
        if (fault === "timeout") throw Object.assign(new Error("Fixture timeout"), { code: "ETIMEDOUT" });
        if (fault === "pipe error") throw new Error("Fixture pipe failure");
      };
      expect(read()[0]?.exists).toBe(false);
      expect(execute).toHaveBeenCalledOnce();
      expect(execute.mock.calls[0]?.[2].timeout).toBe(300);
      expect(startProcess).toHaveBeenCalledOnce();
      await facts.stopWindowsRuntimePathFacts(new AbortController().signal);
      expect(child.closed).toBe(true);
    },
  );

  it.each(["queued", "in flight"])("discards a %s reply after a real main-thread stall and uses the full one-shot budget", async timing => {
    const { facts, child, worker, read } = await setup();
    const { TOOL_TIMEOUT_POLICY } = await import("../tool-timeout-policy.js");
    const actual = await vi.importActual<typeof import("../tool-timeout-policy.js")>("../tool-timeout-policy.js");
    vi.spyOn(TOOL_TIMEOUT_POLICY, "windowsAclRequestMs", "get").mockReturnValue(actual.TOOL_TIMEOUT_POLICY.windowsAclRequestMs);
    try {
      facts.activateWindowsDesktopPathFacts();
      const { port } = worker;
      const hostPort = port.peer;
      if (!hostPort) throw new Error("Expected a connected host port");
      const publish = vi.spyOn(port, "postMessage");
      const receive = vi.spyOn(hostPort.messages, "shift");
      vi.spyOn(hostPort, "postMessage").mockImplementationOnce(message => { port.messages.push({ message }); });
      const wait = Atomics.wait;
      const stall = () => {
        const stalledAt = performance.now();
        wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10_020);
        expect(performance.now() - stalledAt).toBeGreaterThanOrEqual(10_000);
      };
      if (timing === "in flight") {
        const respond = child.respond;
        child.respond = frame => {
          expect(child.write).toHaveBeenCalledTimes(2);
          expect(publish).not.toHaveBeenCalled();
          stall();
          respond(frame);
        };
      }
      vi.spyOn(Atomics, "wait").mockImplementationOnce(() => {
        port.emit("message", port.messages.shift()?.message);
        if (timing === "queued") stall();
        return "ok";
      });
      expect(read()[0]?.exists).toBe(false);
      expect(publish).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ kind: "facts", id: 2 }));
      expect(receive.mock.results[0]?.value).toMatchObject({ message: { kind: "facts", id: 2 } });
      expect(execute).toHaveBeenCalledOnce();
      expect(execute.mock.calls[0]?.[2].timeout).toBe(15_000);
      expect(facts.withWindowsDesktopPathFacts(() =>
        facts.readWindowsDesktopPathFacts(helper, ["--pin", DIRECTORY.canonical], 1024, Buffer.from, imageIdentity))).toBeUndefined();
      expect(child.write).toHaveBeenCalledTimes(2);
      expect(execute).toHaveBeenCalledOnce();
    } finally {
      await facts.stopWindowsRuntimePathFacts(new AbortController().signal);
    }
  });

  it.each(["decode", "sealed-home validation", "launcher close", "callback return"] as const)(
    "discards a leased reply when the deadline crosses at %s",
    async (phase) => {
      let now = 0;
      vi.spyOn(performance, "now").mockImplementation(() => now);
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const { facts, child, pin } = await setup();
      const parse = JSON.parse;
      const leasedPayload = JSON.stringify([DIRECTORY]);
      const expire = vi.fn(() => { now = 10_000; });
      const decodeLeasedPayload = vi.fn((text: string) => {
        expect(now).toBe(9_999);
        const result = parse(text) as [typeof DIRECTORY];
        if (phase === "decode") expire();
        if (phase === "sealed-home validation") {
          const ancestors = result[0].ancestors;
          Object.defineProperty(ancestors, "find", {
            get() {
              expire();
              return Array.prototype.find;
            },
          });
        }
        return result;
      });
      const parseReply = vi.spyOn(JSON, "parse").mockImplementation((text, reviver) =>
        text.trimEnd() === leasedPayload ? decodeLeasedPayload(text) : parse(text, reviver));
      try {
        facts.activateWindowsDesktopPathFacts();
        now = 9_999;
        if (phase === "launcher close") closeHelper.mockImplementationOnce(expire);
        const result = facts.withWindowsDesktopPathFacts(() => {
          const rows = pin();
          if (phase === "callback return" && rows[0]?.exists) expire();
          return rows;
        });
        expect(decodeLeasedPayload).toHaveBeenCalledOnce();
        expect(expire).toHaveBeenCalledOnce();
        expect(result[0]?.exists).toBe(false);
        expect(execute).toHaveBeenCalledOnce();
        expect(execute.mock.calls[0]?.[2].timeout).toBe(300);
        expect(child.write).toHaveBeenCalledTimes(2);
        expect(child.closeJob).toHaveBeenCalledOnce();
      } finally {
        parseReply.mockRestore();
        await facts.stopWindowsRuntimePathFacts(new AbortController().signal);
      }
    },
  );

  it("retains handles after bounded exit polling and closes them once during shutdown", async () => {
    const { facts, child } = await setup();
    const { TOOL_TIMEOUT_POLICY } = await import("../tool-timeout-policy.js");
    let now = 0;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const jobFailure = new Error("Job close failed");
    child.closeJob.mockImplementation(() => { throw jobFailure; });
    child.exited.mockClear();
    facts.retireWindowsDesktopPathFacts();
    now = TOOL_TIMEOUT_POLICY.shutdownCleanupMs;
    await vi.advanceTimersByTimeAsync(TOOL_TIMEOUT_POLICY.processGroupExitPollMs);
    expect(child.exited.mock.calls.length).toBeGreaterThan(0);
    expect(child.close).not.toHaveBeenCalled();

    child.killed = true;
    const shutdown = () => facts.stopWindowsRuntimePathFacts(new AbortController().signal);
    const results = await Promise.allSettled([shutdown(), shutdown()]);
    for (const result of results) {
      expect(result).toMatchObject({ status: "rejected", reason: expect.any(AggregateError) });
      if (result.status === "rejected") {
        expect(result.reason.errors).toEqual([jobFailure, expect.objectContaining({ message: "Windows path facts helper exit was not confirmed" })]);
      }
    }
    expect(child.closeJob).toHaveBeenCalledOnce();
    expect(child.close).toHaveBeenCalledOnce();
    expect(child.terminate).not.toHaveBeenCalled();
  });

  it("preserves a complete refusal without a replay", async () => {
    const { facts, child, read } = await setup();
    facts.activateWindowsDesktopPathFacts();
    setReply(child, "", 4);
    expect(read).toThrow("Windows path facts helper failed (exit 4)");
    expect(execute).not.toHaveBeenCalled();
    facts.retireWindowsDesktopPathFacts();
  });

  it("retires when a fresh pin observes a different root identity", async () => {
    const { facts, child, read } = await setup();
    facts.activateWindowsDesktopPathFacts();
    setReply(child, JSON.stringify([MISSING]));
    expect(read()[0]?.exists).toBe(false);
    await facts.stopWindowsRuntimePathFacts(new AbortController().signal);
    expect(child.closed).toBe(true);
    expect(execute).not.toHaveBeenCalled();
  });

  it.each([
    ["removed", { ...MISSING, path: DIRECTORY.canonical }],
    ["replaced", { ...DIRECTORY, fileId: "0x00000000000000000000000000000002" }],
  ])("retires after a configuration child pin observes a %s root without replaying", async (_case, ancestor) => {
    const { facts, child, pinWindowsPaths: pinPaths } = await setup();
    const path = resolve(DIRECTORY.canonical, "config", "settings.json");
    const pin = () => pinPaths([path]);
    const reply = JSON.stringify([{ ...MISSING, ancestors: [ancestor] }]);
    execute.mockReturnValue(Buffer.from(reply));
    const expected = JSON.stringify(pin());
    execute.mockClear();
    try {
      facts.activateWindowsDesktopPathFacts();
      setReply(child, reply);
      expect(JSON.stringify(facts.withWindowsDesktopPathFacts(pin))).toBe(expected);
      await facts.stopWindowsRuntimePathFacts(new AbortController().signal);
      expect(child.closed).toBe(true);
      expect(execute).not.toHaveBeenCalled();
    } finally {
      facts.retireWindowsDesktopPathFacts();
    }
  });

  it("preserves a complete semantic error without a replay", async () => {
    const { facts, child, read } = await setup();
    facts.activateWindowsDesktopPathFacts();
    setReply(child, "[]");
    expect(read).toThrow("Invalid Windows path facts response");
    expect(execute).not.toHaveBeenCalled();
    facts.retireWindowsDesktopPathFacts();
  });

  it.each(["refusal", "decode error"])("retires a leased descendant read on %s and preserves its error", async failure => {
    const { facts, child, pinWindowsPaths: pinPaths } = await setup();
    const path = resolve(DIRECTORY.canonical, "config", "settings.json");
    const pin = () => pinPaths([path]);
    const capture = (read: () => unknown) => {
      try { read(); } catch (error) {
        const original = error as Error;
        return JSON.stringify({ ...original, name: original.name, message: original.message });
      }
      throw new Error("Expected a path facts failure");
    };
    if (failure === "refusal") {
      execute.mockImplementationOnce(() => { throw Object.assign(new Error("Native helper failed"), { status: 4 }); });
      setReply(child, "", 4);
    } else {
      execute.mockReturnValueOnce(Buffer.from("[]"));
      setReply(child, "[]");
    }
    try {
      const expected = capture(pin);
      execute.mockClear();
      facts.activateWindowsDesktopPathFacts();
      expect(capture(() => facts.withWindowsDesktopPathFacts(pin))).toBe(expected);
      expect(execute).not.toHaveBeenCalled();
      await facts.stopWindowsRuntimePathFacts(new AbortController().signal);
      expect(child.close).toHaveBeenCalledOnce();
    } finally {
      facts.retireWindowsDesktopPathFacts();
    }
  });

  it.each(["open", "verify"])("retires the desktop lease when the descendant launcher fails to %s", async step => {
    const { facts, child, read, pinWindowsPaths: pinPaths } = await setup();
    const failure = new Error("Authoritative launcher failure");
    const launcher = step === "open" ? openHelper : verifyHelper;
    launcher.mockImplementationOnce(() => { throw failure; });
    try {
      facts.activateWindowsDesktopPathFacts();
      const writes = child.write.mock.calls.length;
      try {
        facts.withWindowsDesktopPathFacts(() => pinPaths([resolve(DIRECTORY.canonical, "settings.json")]));
        throw new Error("Expected the launcher to throw");
      } catch (error) {
        expect(error).toBe(failure);
      }
      expect(execute).not.toHaveBeenCalled();
      expect(read()[0]?.exists).toBe(false);
      expect(child.write).toHaveBeenCalledTimes(writes);
      expect(execute).toHaveBeenCalledOnce();
    } finally {
      await facts.stopWindowsRuntimePathFacts(new AbortController().signal);
    }
  });

  it("retires when a fresh descriptor shows the root has lost protection", async () => {
    const { facts, child, readDacl } = await setup();
    facts.activateWindowsDesktopPathFacts();
    setReply(child, JSON.stringify([{ ...DIRECTORY, identity: { volumeSerial: DIRECTORY.volumeSerial, fileId: DIRECTORY.fileId },
      owner: DIRECTORY.currentUserSid, protected: false, nullDacl: false, aces: [] }]));
    expect(readDacl()[0]?.dacl?.protected).toBe(false);
    await facts.stopWindowsRuntimePathFacts(new AbortController().signal);
    expect(child.closed).toBe(true);
    expect(execute).not.toHaveBeenCalled();
  });

  it("retires synchronously when home protection is sealed unavailable", async () => {
    const { facts, home, child } = await setup();
    home.setAveHomePrivacyAtBoot({ enforcement: "none", home: DIRECTORY.canonical, reason: "no answer", category: "helper-unavailable" });
    await facts.stopWindowsRuntimePathFacts(new AbortController().signal);
    expect(child.closed).toBe(true);
  });

  it("retires before a home protection attempt", async () => {
    const { facts, home, child } = await setup();
    expect(() => home.readWindowsDirectoryDacls([], true, undefined, true)).toThrow("Invalid Windows home protection paths");
    await facts.stopWindowsRuntimePathFacts(new AbortController().signal);
    expect(child.closed).toBe(true);
  });

  it("retires before a home repair attempt", async () => {
    const { facts, home, child } = await setup();
    facts.activateWindowsDesktopPathFacts();
    expect(facts.withWindowsDesktopPathFacts(facts.windowsDesktopPathFactsHome)).toBeDefined();
    spawnDrive.mockImplementationOnce(() => {
      expect(facts.withWindowsDesktopPathFacts(facts.windowsDesktopPathFactsHome)).toBeUndefined();
      const refusal = [1, "repair-item", ["directory-failed", "Fixture repair refused"], "complete"];
      return { status: 0, stdout: Buffer.from(`${JSON.stringify(refusal)}\r\n`) };
    });
    expect(() => home.repairWindowsItemAccess(DIRECTORY.canonical, [])).toThrow("Fixture repair refused");
    await facts.stopWindowsRuntimePathFacts(new AbortController().signal);
    expect(child.closed).toBe(true);
  });

  it("seals before joining the outstanding worker and refuses a concurrent handoff", async () => {
    const { facts, child, read } = await setup();
    facts.activateWindowsDesktopPathFacts();
    const worker = workers.at(-1);
    if (!worker) throw new Error("Expected boot worker");
    worker.deferExit = true;
    const shutdown = new AbortController();
    let stop: Promise<void> | undefined;
    child.respond = () => { stop = facts.stopWindowsRuntimePathFacts(shutdown.signal); };
    expect(read()[0]?.exists).toBe(false);
    expect(stop).toBeDefined();
    expect(child.closed).toBe(false);
    await facts.withWindowsBootPathFacts(import.meta.filename, async () => true, () => {
      throw new Error("Must not attempt another handoff");
    });
    worker.emit("exit", 0);
    await stop;
    expect(child.closed).toBe(true);
  });
});

describe("Windows drive session", () => {
  const mapping = Buffer.from("\\Device\\HarddiskVolume1\r\n");
  function driveChild(change: (reply: Buffer, child: BootChild) => void = (reply, child) => {
    child.chunks.push(reply.subarray(0, 6), reply.subarray(6));
  }): BootChild {
    const child = new BootChild();
    child.chunks = [Buffer.from("AVDR"), Buffer.from("1\r\n")];
    child.respond = frame => {
      const header = Buffer.alloc(9);
      frame.copy(header, 0, 0, 4);
      header.writeUInt32LE(mapping.length, 5);
      change(Buffer.concat([header, mapping, Buffer.from("DONE"), frame.subarray(0, 4)]), child);
    };
    startChild(child);
    return child;
  }

  async function setup() {
    vi.doUnmock("../windows-boot-path-facts.js");
    vi.resetModules();
    startProcess.mockReset();
    verifyHelper.mockReset();
    imageIdentity.mockReset();
    spawnDrive.mockReset().mockReturnValue({ stdout: mapping, status: 0 });
    delayWorkerStart = false;
    const { createWindowsDriveOperation, stopWindowsRuntimePathFacts, windowsDriveSessionStats, withWindowsBootPathFacts, withWindowsPathInspection } = await import("../windows-boot-path-facts.js");
    vi.doUnmock("../windows-drive-locality.js");
    const { inspectLocalWindowsDrive, inspectWindowsDriveIdentity, queryDriveIdentity } = await import("../windows-drive-locality.js");
    vi.spyOn(await import("../windows-native-host.js"), "runWindowsNative").mockImplementation(operation => operation());
    vi.stubGlobal("process", Object.create(process, { platform: { value: "win32" } }));
    vi.stubGlobal("__AVE_WINDOWS_PATH_KIND_SHA256__", "pinned-image");
    return { createWindowsDriveOperation, stopWindowsRuntimePathFacts, windowsDriveSessionStats, withWindowsBootPathFacts, withWindowsPathInspection, queryDriveIdentity, inspectLocalWindowsDrive, inspectWindowsDriveIdentity };
  }

  function primeDrive(check: ReturnType<Awaited<ReturnType<typeof setup>>["createWindowsDriveOperation"]>,
    query: Awaited<ReturnType<typeof setup>>["queryDriveIdentity"]): void {
    check(() => query("C:"));
    spawnDrive.mockClear();
    verifyHelper.mockClear();
  }

  it("lends only an idle drive process to an inspection and never lends its authority or reply", async () => {
    const facts = await setup();
    const sync = vi.spyOn(Atomics, "wait");
    const first = driveChild();
    const second = driveChild();
    try {
      await facts.withWindowsPathInspection(async () => {
        expect(await facts.inspectLocalWindowsDrive("C:")).toBe(true);
        expect(await facts.inspectLocalWindowsDrive("D:")).toBe(true);
      });
      expect(first.closed).toBe(false);
      expect(first.write).toHaveBeenCalledTimes(2);
      await facts.withWindowsPathInspection(async () => {
        expect(await facts.inspectLocalWindowsDrive("C:")).toBe(true);
        expect(first.write).toHaveBeenCalledTimes(3);
        await facts.withWindowsPathInspection(() => facts.inspectLocalWindowsDrive("D:"));
        expect(second.write).toHaveBeenCalledOnce();
      });
      expect(first.closed).toBe(true);
      expect(second.closed).toBe(false);
      expect(sync).not.toHaveBeenCalled();
      expect(spawnDrive).not.toHaveBeenCalled();
    } finally {
      sync.mockRestore();
      await facts.stopWindowsRuntimePathFacts(new AbortController().signal);
      vi.unstubAllGlobals();
    }
    expect(second.closed).toBe(true);
  });

  it("uses one verified drive worker for cold and warm inspections without blocking or reusing answers", async () => {
    const facts = await setup();
    const sync = vi.spyOn(Atomics, "wait");
    const first = workers.length;
    delayWorkerStart = true;
    const child = driveChild();
    try {
      const pending = facts.inspectLocalWindowsDrive("C:");
      await vi.waitFor(() => expect(workers).toHaveLength(first + 1));
      expect(child.write).not.toHaveBeenCalled();
      workers[first].start();
      delayWorkerStart = false;
      expect(await pending).toBe(true);
      expect(await Promise.all([facts.inspectLocalWindowsDrive("D:"), facts.inspectLocalWindowsDrive("C:")])).toEqual([true, true]);
      expect(verifyHelper).toHaveBeenCalledTimes(3);
      expect(startProcess).toHaveBeenCalledOnce();
      expect(child.write).toHaveBeenCalledTimes(3);
      expect(sync).not.toHaveBeenCalled();
      expect(spawnDrive).not.toHaveBeenCalled();
    } finally {
      sync.mockRestore();
      if (delayWorkerStart) workers[first]?.start();
      delayWorkerStart = false;
      await facts.stopWindowsRuntimePathFacts(new AbortController().signal);
      vi.unstubAllGlobals();
    }
  });

  it("hands off only a finished inspection and asks again on the first synchronous admission", async () => {
    const facts = await setup();
    const child = driveChild((reply, child) => {
      if (child.write.mock.calls.length === 1) reply.write("X", 9, "ascii");
      child.chunks.push(reply);
    });
    try {
      expect(await facts.inspectLocalWindowsDrive("C:")).toBe(false);
      expect(facts.queryDriveIdentity("C:")).toEqual({ local: true });
      expect(child.write).toHaveBeenCalledTimes(2);
      expect(startProcess).toHaveBeenCalledOnce();
      expect(spawnDrive).not.toHaveBeenCalled();
    } finally {
      await facts.stopWindowsRuntimePathFacts(new AbortController().signal);
      vi.unstubAllGlobals();
    }
    expect(child.closed).toBe(true);
  });

  it("keeps an admission ready while an unrelated drive inspection has not resumed", async () => {
    const facts = await setup();
    let resume = () => {};
    const delayed = new Promise<"ok">(resolve => { resume = () => resolve("ok"); });
    const admission = driveChild();
    primeDrive(facts.createWindowsDriveOperation(), facts.queryDriveIdentity);
    const wait = vi.spyOn(Atomics, "waitAsync").mockReturnValueOnce({ async: true, value: delayed });
    const child = driveChild((reply, child) => {
      if (child.write.mock.calls.length === 1) reply.write("X", 9, "ascii"); // Opaque mapping.
      child.chunks.push(reply);
    });
    const now = vi.spyOn(performance, "now").mockReturnValue(0);
    try {
      const pending = facts.inspectLocalWindowsDrive("D:");
      await vi.waitFor(() => expect(child.write).toHaveBeenCalledOnce());
      expect(facts.queryDriveIdentity("C:")).toEqual({ local: true });
      resume();
      expect(await pending).toBe(false);
      expect(child.write).toHaveBeenCalledOnce();
      expect(admission.write).toHaveBeenCalledOnce();
      expect(startProcess).toHaveBeenCalledTimes(2);
      expect(spawnDrive).not.toHaveBeenCalled();
    } finally {
      resume();
      now.mockRestore();
      wait.mockRestore();
      await facts.stopWindowsRuntimePathFacts(new AbortController().signal);
      vi.unstubAllGlobals();
    }
  });

  it("honors cancellation during the drive handshake without a synchronous retry", async () => {
    const facts = await setup();
    const abort = new AbortController();
    const first = workers.length;
    delayWorkerStart = true;
    const child = driveChild();
    try {
      const pending = facts.inspectLocalWindowsDrive("C:", abort.signal);
      await vi.waitFor(() => expect(workers).toHaveLength(first + 1));
      abort.abort(new Error("stop drive inspection"));
      await expect(pending).rejects.toThrow("stop drive inspection");
      expect(child.write).not.toHaveBeenCalled();
      expect(spawnDrive).not.toHaveBeenCalled();
    } finally {
      workers[first]?.start();
      delayWorkerStart = false;
      await facts.stopWindowsRuntimePathFacts(new AbortController().signal);
      vi.unstubAllGlobals();
    }
  });

  it("does not expose a failed listing helper's executable path or stderr", async () => {
    const facts = await setup();
    imageIdentity.mockImplementationOnce(() => { throw new Error("unknown image"); });
    const childProcess = await import("node:child_process");
    const oneShot = vi.spyOn(childProcess, "execFile").mockImplementationOnce((...args) => {
      const callback = args.at(-1);
      if (typeof callback !== "function") throw new Error("Expected an asynchronous mapping");
      callback(Object.assign(new Error("spawn private-path EACCES"), { code: "EACCES", cmd: "private-path" }), Buffer.alloc(0), Buffer.from("sensitive"));
      return new childProcess.ChildProcess();
    });
    try {
      await expect(facts.inspectWindowsDriveIdentity("C:")).rejects.toMatchObject({
        code: "EACCES", message: expect.not.stringMatching(/private-path|sensitive/u),
      });
      expect(spawnDrive).not.toHaveBeenCalled();
    } finally {
      oneShot.mockRestore();
      await facts.stopWindowsRuntimePathFacts(new AbortController().signal);
      vi.unstubAllGlobals();
    }
  });

  it("applies the search fault budget across asynchronous listing batches without charging the next search", async () => {
    const facts = await setup();
    const search = facts.createWindowsDriveOperation();
    const inspect = (operation: typeof search) => facts.inspectWindowsDriveIdentity("C:", undefined, operation);
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    const childProcess = await import("node:child_process");
    const oneShot = vi.spyOn(childProcess, "execFile").mockImplementation((...args) => {
      const callback = args.at(-1);
      if (typeof callback !== "function") throw new Error("Expected an asynchronous mapping");
      callback(null, mapping, Buffer.alloc(0));
      return new childProcess.ChildProcess();
    });
    try {
      for (let i = 0; i < 2; i++) {
        driveChild(() => {});
        expect(await inspect(search)).toEqual({ local: true });
        await new Promise<void>(done => setImmediate(done));
      }
      expect(await inspect(search)).toEqual({ local: true });
      expect(startProcess).toHaveBeenCalledTimes(2);
      expect(oneShot).toHaveBeenCalledTimes(3);
      driveChild();
      expect(await inspect(facts.createWindowsDriveOperation())).toEqual({ local: true });
      expect(startProcess).toHaveBeenCalledTimes(3);
      expect(oneShot).toHaveBeenCalledTimes(3);
      expect(spawnDrive).not.toHaveBeenCalled();
    } finally {
      oneShot.mockRestore();
      warning.mockRestore();
      await facts.stopWindowsRuntimePathFacts(new AbortController().signal);
      vi.unstubAllGlobals();
    }
  });

  it("retries a timed-out inspection only via the asynchronous helper under the original image lock", async () => {
    const facts = await setup();
    let now = 0;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    const childProcess = await import("node:child_process");
    const oneShot = vi.spyOn(childProcess, "execFile").mockImplementationOnce((...args) => {
      expect(closeHelper).not.toHaveBeenCalled();
      const callback = args.at(-1);
      if (typeof callback !== "function") throw new Error("Expected an asynchronous mapping");
      callback(null, mapping, Buffer.alloc(0));
      return new childProcess.ChildProcess();
    });
    driveChild((reply, child) => {
      now += 25;
      child.chunks.push(reply);
    });
    closeHelper.mockClear();
    try {
      expect(await facts.inspectLocalWindowsDrive("C:")).toBe(true);
      expect(oneShot).toHaveBeenCalledExactlyOnceWith(helper, ["C:"], expect.objectContaining({
        signal: expect.any(AbortSignal), timeout: 5000, windowsHide: true,
      }), expect.any(Function));
      expect(spawnDrive).not.toHaveBeenCalled();
      expect(closeHelper).toHaveBeenCalledOnce();
      expect(facts.windowsDriveSessionStats.discardedFaults).toBe(1);
    } finally {
      oneShot.mockRestore();
      clock.mockRestore();
      warning.mockRestore();
      await facts.stopWindowsRuntimePathFacts(new AbortController().signal);
      vi.unstubAllGlobals();
    }
  });

  it("uses the full one-shot budget while the new generation starts", async () => {
    const facts = await setup();
    const check = facts.createWindowsDriveOperation();
    const wait = vi.spyOn(Atomics, "wait").mockReturnValue("timed-out");
    delayWorkerStart = true;
    const firstWorker = workers.length;
    const child = driveChild();
    try {
      expect(check(() => facts.queryDriveIdentity("C:"))).toEqual({ local: true });
      expect(check(() => facts.queryDriveIdentity("D:"))).toEqual({ local: true });
      expect(wait).not.toHaveBeenCalled();
      expect(spawnDrive).toHaveBeenCalledTimes(2);
      expect(spawnDrive).toHaveBeenLastCalledWith(helper, ["D:"], expect.objectContaining({ timeout: 5000 }));
      expect(verifyHelper).toHaveBeenCalledTimes(2);
      expect(facts.windowsDriveSessionStats).toEqual({ starts: 1, requests: 0, discardedFaults: 0 });
      workers[firstWorker].start();
      delayWorkerStart = false;
      wait.mockRestore();
      expect(check(() => facts.queryDriveIdentity("C:"))).toEqual({ local: true });
      expect(child.write).toHaveBeenCalledOnce();
      expect(spawnDrive).toHaveBeenCalledTimes(2);
    } finally {
      wait.mockRestore();
      if (!child.closed && workers[firstWorker].retired === false && delayWorkerStart) workers[firstWorker].start();
      await facts.stopWindowsRuntimePathFacts(new AbortController().signal);
      vi.unstubAllGlobals();
    }
  });

  it("recovers the same mapping when a ready warm exchange takes 25 ms", async () => {
    const facts = await setup();
    const check = facts.createWindowsDriveOperation();
    let now = 0;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    driveChild((reply, child) => {
      now += 25;
      child.chunks.push(reply);
    });
    try {
      primeDrive(check, facts.queryDriveIdentity);
      const result = check(() => facts.queryDriveIdentity("D:"));
      expect(result).toEqual(facts.queryDriveIdentity("D:"));
      expect(spawnDrive).toHaveBeenNthCalledWith(1, helper, ["D:"], expect.objectContaining({ timeout: 5000 }));
      expect(facts.windowsDriveSessionStats.discardedFaults).toBe(1);
      expect(warn).toHaveBeenCalledWith(expect.any(String), "timeout");
    } finally {
      clock.mockRestore();
      warn.mockRestore();
      await facts.stopWindowsRuntimePathFacts(new AbortController().signal);
      vi.unstubAllGlobals();
    }
  });

  it("runs the one-shot under the original verified lock after a warm timeout", async () => {
    const facts = await setup();
    const check = facts.createWindowsDriveOperation();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const child = driveChild();
    const oneShot = facts.queryDriveIdentity("D:");
    primeDrive(check, facts.queryDriveIdentity);
    openHelper.mockClear();
    closeHelper.mockClear();
    verifyHelper.mockImplementationOnce(() => {}).mockImplementationOnce(() => {
      throw windowsPathKindHelperUnavailable("Windows folder classifier could not be verified again");
    });
    spawnDrive.mockImplementationOnce(() => {
      expect(closeHelper).not.toHaveBeenCalled();
      expect(child.closed).toBe(false);
      return { stdout: mapping, status: 0 };
    });
    const wait = vi.spyOn(Atomics, "wait").mockReturnValueOnce("timed-out");
    try {
      expect(check(() => facts.queryDriveIdentity("D:"))).toEqual(oneShot);
      expect(openHelper).toHaveBeenCalledOnce();
      expect(verifyHelper).toHaveBeenCalledOnce();
      expect(closeHelper).toHaveBeenCalledOnce();
      expect(spawnDrive).toHaveBeenCalledOnce();
      expect(wait).toHaveBeenCalledOnce();
      expect(child.closed).toBe(true);
      expect(facts.windowsDriveSessionStats.discardedFaults).toBe(1);
    } finally {
      wait.mockRestore();
      warn.mockRestore();
      await facts.stopWindowsRuntimePathFacts(new AbortController().signal);
      vi.unstubAllGlobals();
    }
  });

  it.each(["id", "bounds", "malformed", "status", "newline", "truncated", "DONE", "surplus", "queued surplus", "death", "timeout"] as const)(
    "recovers from %s through the one-shot query and counts the discarded fault",
    async fault => {
      const facts = await setup();
      const check = facts.createWindowsDriveOperation();
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const wait = fault === "timeout" ? vi.spyOn(Atomics, "wait").mockReturnValueOnce("timed-out") : undefined;
      const child = driveChild((reply, session) => {
        if (fault === "death") return;
        if (fault === "id") reply.writeUInt32LE(9);
        if (fault === "bounds") reply.writeUInt32LE(65537, 5);
        if (fault === "malformed") reply[9] = 0xff;
        if (fault === "status") reply[4] = 2;
        if (fault === "newline") reply[9] = 10;
        if (fault === "truncated") {
          session.chunks.push(reply.subarray(0, -1));
          return;
        }
        if (fault === "DONE") reply[reply.length - 8] = 0;
        session.chunks.push(fault === "surplus" ? Buffer.concat([reply, reply]) : reply);
        if (fault === "queued surplus") session.chunks.push(reply);
      });
      try {
        primeDrive(check, facts.queryDriveIdentity);
        const result = check(() => facts.queryDriveIdentity("C:"));
        expect(result).toEqual(facts.queryDriveIdentity("C:"));
        expect(spawnDrive).toHaveBeenNthCalledWith(1, helper, ["C:"], expect.objectContaining({ timeout: 5000 }));
        expect(facts.windowsDriveSessionStats.discardedFaults).toBe(1);
        expect(verifyHelper).toHaveBeenCalledTimes(2);
        expect(warn).toHaveBeenCalledOnce();
        expect(child.closed).toBe(true);
      } finally {
        wait?.mockRestore();
        warn.mockRestore();
        vi.unstubAllGlobals();
      }
    },
  );


  it("counts a failed handshake on the next observation", async () => {
    const facts = await setup();
    const check = facts.createWindowsDriveOperation();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const child = driveChild();
    child.chunks = [Buffer.from("AVBF1\r\n")];
    try {
      expect(check(() => facts.queryDriveIdentity("C:"))).toEqual({ local: true });
      expect(warn).not.toHaveBeenCalled();
      expect(check(() => facts.queryDriveIdentity("C:"))).toEqual({ local: true });
      expect(warn).toHaveBeenCalledWith(expect.any(String), "startup");
      expect(spawnDrive).toHaveBeenCalledTimes(2);
    } finally {
      warn.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it("rejects a matched success when the worker generation has closed", async () => {
    const facts = await setup();
    const { WindowsBootPathFactsState } = await import("../windows-paths/protocol.js");
    const check = facts.createWindowsDriveOperation();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const wait = vi.spyOn(Atomics, "wait").mockImplementationOnce((state: Int32Array | BigInt64Array) => {
      if (!(state instanceof Int32Array)) throw new TypeError("Expected 32-bit drive state");
      Atomics.store(state, 0, WindowsBootPathFactsState.closed);
      return "not-equal";
    });
    driveChild();
    primeDrive(check, facts.queryDriveIdentity);
    spawnDrive.mockReturnValue({ status: 1 });
    try {
      expect(check(() => facts.queryDriveIdentity("C:"))).toMatchObject({ local: false, absent: true });
      expect(warn).toHaveBeenCalledWith(expect.any(String), "framing");
      expect(spawnDrive).toHaveBeenCalledOnce();
    } finally {
      wait.mockRestore();
      warn.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it("treats a complete absent reply as an answer and queries again on the next observation", async () => {
    const facts = await setup();
    const check = facts.createWindowsDriveOperation();
    const child = driveChild((reply, session) => {
      reply[4] = 1;
      reply.writeUInt32LE(0, 5);
      session.chunks.push(Buffer.concat([reply.subarray(0, 9), reply.subarray(-8)]));
    });
    try {
      primeDrive(check, facts.queryDriveIdentity);
      const absent = check(() => facts.queryDriveIdentity("Z:"));
      expect(absent).toMatchObject({ local: false, absent: true });
      expect(check(() => facts.queryDriveIdentity("Z:"))).toEqual(absent);
      expect(child.write).toHaveBeenCalledTimes(2);
      expect(spawnDrive).not.toHaveBeenCalled();
    } finally {
      await facts.stopWindowsRuntimePathFacts(new AbortController().signal);
      vi.unstubAllGlobals();
    }
  });

  it("gives each one-shot query its full spawn timeout after slow verification", async () => {
    const facts = await setup();
    const check = facts.createWindowsDriveOperation();
    let now = 0;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const child = driveChild();
    child.chunks = [Buffer.from("AVBF1\r\n")];
    verifyHelper.mockImplementation(() => { now += 5001; });
    spawnDrive.mockImplementation(() => {
      now += 4999;
      return { stdout: mapping, status: 0 };
    });
    try {
      expect(check(() => facts.queryDriveIdentity("C:"))).toEqual({ local: true });
      expect(check(() => facts.queryDriveIdentity("D:"))).toEqual({ local: true });
      expect(child.closed).toBe(true);
      expect(facts.windowsDriveSessionStats.discardedFaults).toBe(1);
      expect(spawnDrive).toHaveBeenCalledTimes(2);
      expect(spawnDrive).toHaveBeenNthCalledWith(1, helper, ["C:"], expect.objectContaining({ timeout: 5000 }));
      expect(spawnDrive).toHaveBeenNthCalledWith(2, helper, ["D:"], expect.objectContaining({ timeout: 5000 }));
    } finally {
      warn.mockRestore();
      clock.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it("retires a changed identity and preserves a failed one-shot result", async () => {
    const facts = await setup();
    const check = facts.createWindowsDriveOperation();
    const child = driveChild();
    try {
      expect(check(() => facts.queryDriveIdentity("C:"))).toEqual({ local: true });
      expect(check(() => facts.queryDriveIdentity("C:"))).toEqual({ local: true });
      spawnDrive.mockClear();
      imageIdentity.mockReturnValue("changed-image");
      spawnDrive.mockReturnValue({ error: Object.assign(new Error("unavailable"), { code: "ENOENT" }) });
      expect(check(() => facts.queryDriveIdentity("C:"))).toMatchObject({
        local: false, absent: false, unavailable: expect.any(Error),
      });
      expect(verifyHelper).toHaveBeenCalledTimes(3);
      expect(facts.windowsDriveSessionStats.discardedFaults).toBe(0);
      expect(child.write).toHaveBeenCalledOnce();
      expect(child.closed).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });


  it("recovers from a file ID lookup failure through the verified one-shot query", async () => {
    const facts = await setup();
    const check = facts.createWindowsDriveOperation();
    const child = driveChild();
    try {
      expect(check(() => facts.queryDriveIdentity("C:"))).toEqual({ local: true });
      expect(check(() => facts.queryDriveIdentity("C:"))).toEqual({ local: true });
      spawnDrive.mockClear();
      verifyHelper.mockClear().mockImplementationOnce(() => {}).mockImplementationOnce(() => {
        throw windowsPathKindHelperUnavailable("Windows folder classifier could not be verified again");
      });
      imageIdentity.mockImplementationOnce(() => { throw new Error("Could not identify the Windows executable"); });
      expect(check(() => facts.queryDriveIdentity("D:"))).toEqual({ local: true });
      expect(verifyHelper).toHaveBeenCalledOnce();
      expect(child.write).toHaveBeenCalledOnce();
      expect(child.closed).toBe(true);
      expect(spawnDrive).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("retains the native file ID failure when the one-shot query also fails", async () => {
    const facts = await setup();
    const check = facts.createWindowsDriveOperation();
    const native = new Error("Could not identify the Windows executable");
    imageIdentity.mockImplementationOnce(() => { throw native; });
    spawnDrive.mockReturnValue({ error: Object.assign(new Error("unavailable"), { code: "ENOENT" }) });
    try {
      const result = check(() => facts.queryDriveIdentity("D:"));
      expect(result).toMatchObject({
        local: false, absent: false,
        unavailable: { message: "the Windows folder classifier for D: gave no answer (ENOENT)", code: "ENOENT" },
      });
      expect(result.local ? undefined : result.unavailable?.cause).toBe(native);
      expect(spawnDrive).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("keeps the first verification failure when the next image would verify", async () => {
    const facts = await setup();
    const check = facts.createWindowsDriveOperation();
    const child = driveChild();
    const error = windowsPathKindHelperUnavailable("Windows folder classifier verification failed");
    try {
      expect(check(() => facts.queryDriveIdentity("C:"))).toEqual({ local: true });
      expect(check(() => facts.queryDriveIdentity("C:"))).toEqual({ local: true });
      spawnDrive.mockClear();
      verifyHelper.mockImplementationOnce(() => { throw error; });
      const result = check(() => facts.queryDriveIdentity("C:"));
      expect(result).toMatchObject({ local: false });
      expect(result.local ? undefined : result.unavailable).toBe(error);
      expect(verifyHelper).toHaveBeenCalledTimes(3);
      expect(child.closed).toBe(true);
      expect(spawnDrive).not.toHaveBeenCalled();
      expect(facts.windowsDriveSessionStats.discardedFaults).toBe(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each(["at quit", "before quit"])("reports unconfirmed drive teardown started %s", async timing => {
    const facts = await setup();
    const { retireWindowsDriveSession } = await import("../windows-boot-path-facts.js");
    const check = facts.createWindowsDriveOperation();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const child = driveChild();
    child.terminate.mockImplementation(() => { throw new Error("Job termination failed"); });
    child.exited.mockReturnValue(true);
    try {
      expect(check(() => facts.queryDriveIdentity("C:"))).toEqual({ local: true });
      if (timing === "before quit") {
        retireWindowsDriveSession();
        await new Promise<void>(resolve => setImmediate(resolve));
      }
      await expect(facts.stopWindowsRuntimePathFacts(new AbortController().signal))
        .rejects.toThrow("helper teardown could not be confirmed");
    } finally {
      warn.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it("keeps warming within and outside an operation, retires idle sessions and drains on quit", async () => {
    const facts = await setup();
    const check = facts.createWindowsDriveOperation();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const idle = driveChild();
    try {
      primeDrive(check, facts.queryDriveIdentity);
      check(() => facts.queryDriveIdentity("C:"));
      facts.queryDriveIdentity("C:");
      await check(async () => {
        await Promise.resolve();
        facts.queryDriveIdentity("C:");
      });
      expect(idle.write).toHaveBeenCalledTimes(3);
      expect(spawnDrive).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(5000);
      expect(idle.closed).toBe(true);
      const active = driveChild();
      check(() => facts.queryDriveIdentity("C:"));
      await facts.stopWindowsRuntimePathFacts(new AbortController().signal);
      expect(active.closed).toBe(true);
      check(() => facts.queryDriveIdentity("C:"));
      expect(startProcess).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it("serves a decision outside any drive operation from the warm session and retires it on a changed image", async () => {
    const facts = await setup();
    const child = driveChild();
    try {
      // Boot decisions stay on the one-shot query.
      await facts.withWindowsBootPathFacts(import.meta.filename, async () => facts.queryDriveIdentity("C:"));
      expect(spawnDrive).toHaveBeenCalledOnce();
      expect(child.write).not.toHaveBeenCalled();
      facts.queryDriveIdentity("C:");
      spawnDrive.mockClear();
      verifyHelper.mockClear();
      expect(facts.queryDriveIdentity("C:")).toEqual({ local: true });
      expect(facts.queryDriveIdentity("D:")).toEqual({ local: true });
      expect(child.write).toHaveBeenCalledTimes(2);
      expect(spawnDrive).not.toHaveBeenCalled();
      // Each decision still asks afresh, under a freshly held and verified helper image.
      expect(verifyHelper).toHaveBeenCalledTimes(2);
      imageIdentity.mockReturnValue("changed-image");
      expect(facts.queryDriveIdentity("C:")).toEqual({ local: true });
      expect(spawnDrive).toHaveBeenCalledOnce();
      expect(child.write).toHaveBeenCalledTimes(2);
      expect(child.closed).toBe(true);
    } finally {
      imageIdentity.mockReturnValue("verified-image");
      await facts.stopWindowsRuntimePathFacts(new AbortController().signal);
      vi.unstubAllGlobals();
    }
  });

  it("allows one replacement after a fault and opens the breaker across operations", async () => {
    const facts = await setup();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const check = facts.createWindowsDriveOperation();
    const next = facts.createWindowsDriveOperation();
    try {
      driveChild(() => {});
      primeDrive(check, facts.queryDriveIdentity);
      check(() => facts.queryDriveIdentity("C:"));
      await new Promise<void>(resolve => setImmediate(resolve));
      driveChild(() => {});
      primeDrive(check, facts.queryDriveIdentity);
      check(() => facts.queryDriveIdentity("C:"));
      await new Promise<void>(resolve => setImmediate(resolve));
      check(() => facts.queryDriveIdentity("C:"));
      expect(startProcess).toHaveBeenCalledTimes(2);
      driveChild(() => {});
      primeDrive(next, facts.queryDriveIdentity);
      next(() => facts.queryDriveIdentity("C:"));
      expect(facts.windowsDriveSessionStats.discardedFaults).toBe(3);
      await new Promise<void>(resolve => setImmediate(resolve));
      facts.createWindowsDriveOperation()(() => facts.queryDriveIdentity("C:"));
      expect(startProcess).toHaveBeenCalledTimes(3);
    } finally {
      warn.mockRestore();
      vi.unstubAllGlobals();
    }
  });
});
