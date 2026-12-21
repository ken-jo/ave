import { createHmac } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deferred } from "../../__tests__/support/deferred.js";
import { queryDriveIdentity } from "../../shared/windows-drive-locality.js";
import { attachWindowsHelper } from "../../shared/windows-native-host.js";
import { pinWindowsPaths, readWindowsDaclSnapshot } from "../../shared/windows-path-facts.js";
import { TOOL_TIMEOUT_POLICY } from "../../shared/tool-timeout-policy.js";
import { heldFileOperations } from "../browser/browser-download-files.js";
import { helperRequests } from "../helper-requests.js";
import { configureHostResources } from "../host-resources.js";
import {
  holdWindowsFolderSelection, queryDosDevice, queryWindowsDocumentsDirectory, queryWindowsSystemDirectorySync,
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

function refusal() {
  const header = { jsonrpc: "2.0", id: 2 };
  const result = { seq: 1, kind: "exit", data: "01" };
  const auth = createHmac("sha256", Buffer.alloc(32)).update(JSON.stringify({ ...header, result })).digest("hex");
  return Buffer.from(`${JSON.stringify({ ...header, result: { ...result, auth } })}\n`);
}

describe.runIf(process.platform === "win32")("read recovery after dispatch", () => {
  beforeEach(() => configureHostResources({ resourcePath: resources, isPackaged: false }));
  afterEach(() => {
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

  it.each(["sync", "async"])("honors an authenticated %s refusal", async mode => {
    const child = connect(refusal);
    if (mode === "sync") expect(queryDriveIdentity(drive)).toMatchObject({ local: false, absent: true });
    else await expect(queryDosDevice(drive)).resolves.toBeNull();
    expect(child.push).toHaveBeenCalledOnce();
    child.abort();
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
