import type { ChildProcess } from "node:child_process";
import { createHmac } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deferred } from "../../__tests__/support/deferred.js";
import { queryDriveIdentity } from "../../shared/windows-drive-locality.js";
import { attachWindowsHelper, windowsHelper } from "../../shared/windows-native-host.js";
import { isWindowsHelperReplyOverflow } from "../../shared/windows-path-kind-errors.js";
import { pinWindowsPaths, readWindowsDaclSnapshot } from "../../shared/windows-path-facts.js";
import { TOOL_TIMEOUT_POLICY } from "../../shared/tool-timeout-policy.js";
import { heldFileOperations } from "../browser/browser-download-files.js";
import { helperRequests } from "../helper-requests.js";
import { configureHostResources } from "../host-resources.js";
import * as managed from "../managed-child-processes.js";
import { WindowsAclHost } from "../windows-acl-host.js";
import * as launcher from "../windows-path-kind-launcher.js";
import { holdWindowsFolderSelection } from "../windows-folder-capture.js";
import {
  queryDosDevice, queryWindowsDocumentsDirectory, queryWindowsSystemDirectorySync,
} from "../windows-path-kind-launcher.js";

vi.unmock("../../shared/windows-drive-locality.js");

const resources = resolve("resources");
const drive = process.env.SystemDrive ?? "C:";
const file = resolve("package.json");

function connect(poll: () => Buffer<ArrayBuffer> | undefined, push = (bytes: Buffer) => bytes.length) {
  const closed = deferred<number>();
  const abort = vi.fn(() => closed.resolve(1));
  const child = {
    closed: closed.promise, pid: 1, push: vi.fn(push), poll, abort,
    closeOwner: vi.fn(), writeKey: vi.fn(), send: vi.fn(), reply: vi.fn(),
  };
  const requests = helperRequests(child, Buffer.alloc(32));
  attachWindowsHelper({ requests, closed: child.closed });
  return child;
}

function helperPipes() {
  return Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    kill: vi.fn(), unref: vi.fn(), exitCode: null, signalCode: null,
  });
}

function receipt(kind: string, data: string) {
  const header = { jsonrpc: "2.0", id: 2 };
  const result = { seq: 1, kind, data };
  const auth = createHmac("sha256", Buffer.alloc(32)).update(JSON.stringify({ ...header, result })).digest("hex");
  return Buffer.from(`${JSON.stringify({ ...header, result: { ...result, auth } })}\n`);
}

it.each(["out", "err"])("distinguishes an oversized %s stream during a synchronous helper read", kind => {
  const child = connect(() => receipt(kind, "0102"));
  try {
    windowsHelper?.read(TOOL_TIMEOUT_POLICY.windowsAclRequestMs).sync(["--pin", file], 1);
    throw new Error("Expected the helper output limit");
  } catch (error) {
    expect(error).toMatchObject({ code: "ENOBUFS" });
    expect(isWindowsHelperReplyOverflow(error, 1)).toBe(kind === "out");
  }
  expect(child.abort).toHaveBeenCalledOnce();
});

describe.runIf(process.platform === "win32")("read recovery after dispatch", () => {
  beforeEach(() => configureHostResources({ resourcePath: resources, isPackaged: false }));
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("uses the verified drive helper after a broken write", () => {
    const child = connect(() => undefined, () => { throw new Error("Pipe closed"); });
    expect(queryDriveIdentity(drive)).toEqual({ local: true });
    expect(child.abort).toHaveBeenCalledOnce();
  });

  it("reserves time for the drive helper when the daemon stops answering", () => {
    const child = connect(() => undefined);
    const now = performance.now.bind(performance);
    const clock = vi.spyOn(performance, "now");
    child.push.mockImplementation(bytes => {
      clock.mockImplementation(() => now() + TOOL_TIMEOUT_POLICY.windowsDriveLocalityMs * 0.75);
      return bytes.length;
    });
    expect(queryDriveIdentity(drive)).toEqual({ local: true });
    expect(child.abort).toHaveBeenCalledOnce();
  });

  it("reserves snapshot retry time after slow image verification", async () => {
    vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
    const budget = TOOL_TIMEOUT_POLICY.windowsAclRequestMs;
    const child = connect(() => undefined);
    vi.spyOn(launcher, "withWindowsPathKindHelperAsync").mockImplementation(async launch => {
      vi.advanceTimersByTime(budget * 0.6);
      return launcher.withWindowsPathKindHelper(launch);
    });
    const snapshot = readWindowsDaclSnapshot(file);
    await vi.advanceTimersByTimeAsync(budget * 0.2);
    expect.soft(child.abort).toHaveBeenCalledOnce();
    if (!child.abort.mock.calls.length) child.abort();
    await expect(snapshot).resolves.toBeDefined();
  });

  it("reserves time for a verified descriptor retry late in an ACL request", async () => {
    vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
    const budget = TOOL_TIMEOUT_POLICY.windowsAclRequestMs;
    const child = connect(() => undefined);
    const probe = helperPipes();
    const facts = helperPipes();
    const host = new WindowsAclHost(command => {
      if (command === "probe") return probe as unknown as ChildProcess;
      setTimeout(() => {
        facts.stdout.write("READY\n");
        facts.stdout.write("descriptor\nEND 1\n");
      }, budget * 0.05);
      return facts as unknown as ChildProcess;
    });
    const options = { windowsHide: true, env: {} } as const;
    const request = host.request({ id: 1, paths: [file], capSids: [], skipPackage: true, setOwner: false }, {
      command: "probe", args: [], options,
      spawnFacts: start => launcher.withWindowsPathKindHelper(helper => {
        vi.advanceTimersByTime(budget * 0.1);
        return start(helper, ["--executable-acl-facts"], options);
      }),
    }, { timeoutMs: budget, maxBytes: 4096 });
    try {
      probe.stdin.on("data", line => {
        if (String(line) === "descriptor\n") probe.stdout.write("observed\nEND 1\n");
      });
      probe.stdout.write("READY\n");
      vi.advanceTimersByTime(budget * 0.5);
      probe.stdout.write("FACT 1 descriptor\n");
      await Promise.all([vi.advanceTimersByTimeAsync(budget * 0.4), expect(request).resolves.toBe("observed")]);
      expect(child.abort).toHaveBeenCalledOnce();
    } finally {
      child.abort();
      host.discard();
    }
  });

  it.each(["sync", "async"])("honors an authenticated %s refusal", async mode => {
    const child = connect(() => receipt("exit", "01"));
    if (mode === "sync") expect(queryDriveIdentity(drive)).toMatchObject({ local: false, absent: true });
    else await expect(queryDosDevice(drive)).resolves.toBeNull();
    expect(child.push).toHaveBeenCalledOnce();
    child.abort();
  });

  it("renews the one-shot idle limit per phase after losing the directory helper past ready", async () => {
    vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
    const stall = TOOL_TIMEOUT_POLICY.browserDownloadHelperStallMs;
    const child = connect(vi.fn()
      .mockImplementationOnce(() => {
        vi.advanceTimersByTime(stall * 0.4);
        return receipt("out", Buffer.from("ready\n").toString("hex"));
      })
      .mockImplementationOnce(() => {
        vi.advanceTimersByTime(stall * 14 / 30);
        throw new Error("Pipe closed");
      }));
    const retry = helperPipes();
    vi.spyOn(managed, "spawnManaged").mockImplementation(() => {
      setTimeout(() => retry.stdout.write("ready\n"), stall * 8 / 30);
      retry.stdin.once("data", () => setTimeout(() => {
        retry.stdout.write("absent\n");
        retry.emit("close", 0, null);
      }, stall * 0.8));
      return retry as unknown as ChildProcess;
    });
    vi.spyOn(managed, "forceKillManagedChildProcess").mockImplementation(() => {
      retry.emit("close", null, "SIGKILL");
    });
    const { dev, ino } = statSync(resources, { bigint: true });
    const stamp = heldFileOperations(resources).stamp({ path: resources, dev, ino }, "missing.txt");
    await Promise.all([vi.advanceTimersByTimeAsync(stall * 2), expect(stamp).resolves.toBeNull()]);
    expect(child.abort).toHaveBeenCalledOnce();
    expect(managed.spawnManaged).toHaveBeenCalledOnce();
  });

  it("leaves mutation recovery to the caller after a broken exchange", async () => {
    const path = mkdtempSync(resolve(tmpdir(), "held-removal-"));
    try {
      const { dev, ino } = statSync(path, { bigint: true });
      const directory = { path, dev, ino };
      const files = heldFileOperations(resources);
      const entry = resolve(path, "entry");
      writeFileSync(entry, "original");
      const stamp = await files.stamp(directory, "entry");
      if (!stamp) throw new Error("Missing file stamp");
      const child = connect(() => Buffer.from("{}\n"));
      await expect(files.remove(directory, "entry", () => true, new AbortController().signal, stamp)).rejects.toThrow();
      expect(child.abort).toHaveBeenCalledOnce();
      expect(readFileSync(entry, "utf8")).toBe("original");
    } finally {
      rmSync(path, { recursive: true, force: true });
    }
  });

  it("checks the pin again before spawning after an asynchronous transport fault", async () => {
    const child = connect(() => {
      vi.stubGlobal("__AVE_WINDOWS_PATH_KIND_SHA256__", "0".repeat(64));
      throw new Error("Pipe closed");
    });
    await expect(queryWindowsDocumentsDirectory()).rejects.toThrow(/does not match/u);
    expect(child.abort).toHaveBeenCalledOnce();
  });

  it("keeps cancellation final after dispatch", async () => {
    const controller = new AbortController();
    const child = connect(() => undefined);
    const request = queryWindowsDocumentsDirectory(controller.signal);
    controller.abort(new Error("Cancelled"));
    await expect(request).rejects.toThrow("Cancelled");
    expect(child.abort).toHaveBeenCalledOnce();
  });

  it.each([
    ["drive", async () => expect(await queryDosDevice(drive)).toMatch(/^\\Device\\/u)],
    ["system directory", () => expect(queryWindowsSystemDirectorySync()).toBeTruthy()],
    ["pin", () => expect(pinWindowsPaths([resources])[0]?.directory).toBe(true)],
    ["snapshot", async () => expect(await readWindowsDaclSnapshot(file)).toBeDefined()],
    ["held selection", async () => {
      const selection = await holdWindowsFolderSelection(file, []);
      try { expect(selection.name).toBe("package.json"); } finally { await selection.close(); }
    }],
    ["file stamp", async () => {
      const { dev, ino } = statSync(resources, { bigint: true });
      expect(await heldFileOperations(resources).stamp({ path: resources, dev, ino }, "missing.txt")).toBeNull();
    }],
  ] as const)("discards a corrupt receipt and completes the current %s read", async (_name, read) => {
    const child = connect(() => Buffer.from("{}\n"));
    await read();
    expect(child.abort).toHaveBeenCalledOnce();
  });
});
