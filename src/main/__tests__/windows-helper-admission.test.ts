import { type ChildProcess, execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { PassThrough } from "node:stream";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { windowsPeImageDigest } from "../../../scripts/lib/windows-path-kind-image-digest.mjs";
import { queryDriveIdentity } from "../../shared/windows-drive-locality.js";
import { attachWindowsHelper } from "../../shared/windows-native-host.js";
import { TOOL_TIMEOUT_POLICY } from "../../shared/tool-timeout-policy.js";
import { launchHelperDaemon } from "../helper-daemon.js";
import { configureHostResources } from "../host-resources.js";
import { WindowsAclHost } from "../windows-acl-host.js";
import { queryWindowsOemCodePage, withWindowsPathKindHelper } from "../windows-path-kind-launcher.js";

vi.unmock("../../shared/windows-drive-locality.js");

const resources = resolve("resources");
const drive = process.env.SystemDrive ?? "C:";

async function observeFact(operation: "descriptor" | "package") {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const child = Object.assign(new EventEmitter(), { stdin, stdout, stderr: new PassThrough(), kill: vi.fn(), unref: vi.fn() });
  const host = new WindowsAclHost(() => child as unknown as ChildProcess);
  const options = { windowsHide: true, env: {} } as const;
  const paths = operation === "descriptor" ? [resources] : [];
  const reply = host.request({ id: 1, paths, capSids: [], skipPackage: false, setOwner: false }, {
    command: "probe", args: [], options, packageFamily: "example",
    spawnFacts: start => withWindowsPathKindHelper(helper => start(helper, ["--executable-acl-facts"], options)),
  }, { timeoutMs: TOOL_TIMEOUT_POLICY.windowsAclRequestMs, maxBytes: 4096 });
  stdin.once("data", () => {
    stdin.once("data", () => stdout.write("observed\nEND 1\n"));
    queueMicrotask(() => stdout.write(`FACT 1 ${operation}\n`));
  });
  stdout.write("READY\n");
  try {
    return await reply;
  } finally {
    host.discard();
  }
}

describe.runIf(process.platform === "win32")("path helper admission", () => {
  let image: string;
  let directory: string | undefined;
  beforeAll(() => {
    // The transport suite may hold the resource image open in another worker.
    directory = mkdtempSync(resolve(tmpdir(), "daemon-admission-"));
    execFileSync(process.execPath, ["scripts/build-helper-daemon.mjs", directory], { windowsHide: true });
    image = resolve(directory, "ave-core.exe");
  });
  afterAll(() => {
    if (directory) rmSync(directory, { recursive: true, force: true });
  });

  afterEach(() => vi.unstubAllGlobals());

  it.each(["missing", "mismatched"])("refuses a %s helper on both transports", async failure => {
    const resourcePath = failure === "missing" ? resolve(resources, "missing") : resources;
    if (failure === "mismatched") vi.stubGlobal("__AVE_WINDOWS_PATH_KIND_SHA256__", "0".repeat(64));
    configureHostResources({ resourcePath, isPackaged: false });
    const verify = async () => {
      expect.soft(queryDriveIdentity(drive, resourcePath)).toMatchObject({ local: false, unavailable: expect.any(Error) });
      await expect.soft(observeFact("descriptor")).rejects.toThrow(/missing|does not match/u);
      await expect.soft(observeFact("package")).rejects.toThrow("package fact transport failed");
    };
    await verify();
    const session = await launchHelperDaemon(image, windowsPeImageDigest(readFileSync(image)));
    try {
      if (!session.requests) throw new Error("Missing native helper request channel");
      attachWindowsHelper({ requests: session.requests, closed: session.closed });
      await verify();
      expect(session.requests.count).toBe(0);
    } finally {
      await session.shutdown();
    }
  });

  it("requires the code page helper even with an authenticated daemon", async () => {
    configureHostResources({ resourcePath: resolve(resources, "missing"), isPackaged: false });
    const session = await launchHelperDaemon(image, windowsPeImageDigest(readFileSync(image)));
    try {
      if (!session.requests) throw new Error("Missing native helper request channel");
      attachWindowsHelper({ requests: session.requests, closed: session.closed });
      await expect(queryWindowsOemCodePage()).resolves.toBeUndefined();
      expect(session.requests.count).toBe(0);
    } finally {
      await session.shutdown();
    }
  });
});
