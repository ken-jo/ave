import { execFileSync, spawn } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import { once } from "node:events";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { buildSync } from "esbuild";
import { helperProcessApi, startHelperProcess } from "../helper-process.js";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { TOOL_TIMEOUT_POLICY } from "../../shared/tool-timeout-policy.js";
import { deferred } from "../../__tests__/support/deferred.js";
import { lockWindowsExecutable } from "../../../scripts/lib/windows-locked-executable.mjs";
import { windowsPeImageDigest } from "../../../scripts/lib/windows-path-kind-image-digest.mjs";
import { launchHelperDaemon, superviseHelperDaemon } from "../helper-daemon.js";

const image = resolve("resources/ave-core", process.arch, "ave-core.exe");
const initialize = '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1,"capabilities":{}}}';
const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const stop of cleanup.splice(0)) stop();
});

function connect(inspect?: (process: bigint) => void) {
  const locked = lockWindowsExecutable(image);
  cleanup.push(locked.close);
  const child = startHelperProcess(locked.path, inspect);
  cleanup.push(child.abort);
  const send = (key: Buffer) => {
    const auth = createHmac("sha256", key).update(initialize).digest("hex");
    child.send(Buffer.from(`${initialize.slice(0, -2)},"auth":"${auth}"}}\n`));
  };
  return { ...child, send, identity: locked.identity(), depth: locked.path.split("\\").length - 6 };
}

describe.runIf(process.platform === "win32")("private helper transport", () => {
  beforeAll(() => {
    execFileSync(process.execPath, ["scripts/build-helper-daemon.mjs"], { windowsHide: true });
  }, 60_000);

  it("refuses a different launch key", async () => {
    const { send, writeKey, closed } = connect();
    writeKey(randomBytes(32));
    send(randomBytes(32));
    expect(await closed).toBe(1);
  });

  it("refuses a missing launch key", async () => {
    const { closeOwner, closed } = connect();
    closeOwner();
    expect(await closed).toBe(1);
  });

  it("exits on owner EOF even while the request pipe remains open", async () => {
    const { send, writeKey, reply, closeOwner, closed, identity, depth } = connect();
    const key = randomBytes(32);
    writeKey(key);
    send(key);
    expect(JSON.parse((await reply()).toString()).result).toMatchObject({ protocolVersion: 1, image: identity, depth });
    closeOwner();
    expect(await closed).toBe(0);
  });

  it("refuses launch when the handle list cannot be installed", () => {
    const api = helperProcessApi();
    const duplicate = api.duplicate;
    const staging = [0];
    const copies = vi.spyOn(api, "duplicate").mockImplementationOnce((source, handle, target, ...args) => {
      expect(duplicate(-1, target, -1, staging, 0x100000, 0, 0)).toBe(1);
      return duplicate(source, handle, target, ...args);
    });
    const wait = vi.spyOn(api, "wait");
    const update = api.update;
    const attributes = vi.spyOn(api, "update").mockImplementation((list, flags, kind, ...args) =>
      kind === 0x20002 ? 0 : update(list, flags, kind, ...args));
    const resume = vi.spyOn(api, "resume");
    try {
      expect(() => connect()).toThrow("Helper process attribute rejected");
      expect(resume).not.toHaveBeenCalled();
      expect(wait).toHaveReturnedWith(0);
      expect(api.wait(staging[0], 0)).toBe(0);
    } finally {
      wait.mockRestore();
      copies.mockRestore();
      if (staging[0]) api.close(staging[0]);
      attributes.mockRestore();
      resume.mockRestore();
    }
  });

  it("terminates the suspended daemon if staging exit times out", () => {
    const api = helperProcessApi();
    const wait = vi.spyOn(api, "wait").mockReturnValueOnce(258);
    const resume = vi.spyOn(api, "resume");
    const terminate = vi.spyOn(api, "terminate");
    try {
      expect(() => connect()).toThrow("Helper staging teardown failed");
      expect(resume).not.toHaveBeenCalled();
      const [staging, timeout] = wait.mock.calls[0];
      expect(timeout).toBeGreaterThan(0);
      expect(timeout).toBeLessThan(0xffffffff);
      const daemon = terminate.mock.calls.find(([process]) => process !== staging)?.[0];
      expect(daemon).toBeTruthy();
      expect(wait).toHaveBeenCalledWith(daemon, expect.any(Number));
    } finally {
      wait.mockRestore();
      resume.mockRestore();
      terminate.mockRestore();
    }
  });

  it("inherits exactly the four connected endpoints even with another inheritable handle", async () => {
    const api = helperProcessApi();
    const duplicate = api.duplicate;
    const extra = [0];
    const copies = vi.spyOn(api, "duplicate").mockImplementationOnce((source, handle, target, ...args) => {
      // A fifth inheritable handle in the actual inheritance source.
      expect(duplicate(source, handle, target, extra, 0, 1, 2)).toBe(1);
      return duplicate(source, handle, target, ...args);
    });
    try {
      const query = api.ffi.load("ntdll.dll").func("int32_t __stdcall NtQueryInformationProcess(intptr_t, int, void *, uint32_t, void *)");
      const observed: bigint[] = [];
      const child = connect(processHandle => {
        // ProcessHandleInformation, before the child runs or clears any flags.
        const table = Buffer.alloc(65536);
        expect(query(processHandle, 51, table, table.length, null)).toBe(0);
        const count = Number(table.readBigUInt64LE());
        for (let i = 0; i < count; i++) {
          const offset = 16 + i * 40;
          if (table.readUInt32LE(offset + 32) & 2) observed.push(table.readBigUInt64LE(offset));
        }
      });
      const expected = copies.mock.calls.map(call => BigInt(call[3][0]));
      expect(expected).toHaveLength(4);
      expect(observed.sort()).toEqual(expected.sort());
      expect(observed).not.toContain(BigInt(extra[0]));
      child.closeOwner();
      expect(await child.closed).toBe(1);
    } finally {
      copies.mockRestore();
    }
  });

  it.each(["staging", "authenticated"])("exits when its launcher is killed during %s operation", async phase => {
    const bundle = buildSync({
      stdin: {
        resolveDir: process.cwd(),
        contents: `
          import { launchHelperDaemon } from "./src/main/helper-daemon.ts";
          import { helperProcessApi } from "./src/main/helper-process.ts";
          if (process.argv[4] === "staging") {
            const api = helperProcessApi();
            const pid = api.kernel.func("uint32_t __stdcall GetProcessId(intptr_t)");
            // Hold both processes suspended until the test kills the launcher.
            api.terminate = handle => {
              process.send(pid(handle));
              api.wait(handle, 10000);
              return 0;
            };
          }
          launchHelperDaemon(process.argv[2], process.argv[3]).then(session => process.send(session.pid));
        `,
      },
      platform: "node", format: "cjs",
      bundle: true, write: false, external: ["koffi"], logLevel: "silent",
    }).outputFiles[0].text;
    const launcher = spawn(process.execPath, ["-", image, windowsPeImageDigest(readFileSync(image)), phase],
      { windowsHide: true, stdio: ["pipe", "ignore", "inherit", "ipc"] });
    cleanup.push(() => launcher.kill());
    if (!launcher.stdin) throw new Error("Launcher input unavailable");
    launcher.stdin.end(bundle);
    const [pid] = await Promise.race([once(launcher, "message"), once(launcher, "exit").then(() => {
      throw new Error("Launcher exited before ready");
    })]);
    const api = helperProcessApi();
    const open = api.kernel.func("intptr_t __stdcall OpenProcess(uint32_t, int, uint32_t)");
    const handle = open(0x100000, 0, pid);
    expect(handle).toBeTruthy();
    try {
      expect(api.wait(handle, 0)).toBe(258);
      const exited = once(launcher, "exit");
      expect(launcher.kill("SIGKILL")).toBe(true);
      await exited;
      expect(api.wait(handle, 3000)).toBe(0);
    } finally {
      api.close(handle);
    }
  });

  it("authenticates both receipts and waits for exit on shutdown", async () => {
    const session = await launchHelperDaemon(image, windowsPeImageDigest(readFileSync(image)));
    await session.shutdown();
    expect(await session.closed).toBe(0);
  });

  it("refuses handoff if the ready receipt changes in transit", async () => {
    const api = helperProcessApi();
    const read = api.read;
    let changed = false;
    const spy = vi.spyOn(api, "read").mockImplementation((handle, target, size, count, ...rest) => {
      const result = read(handle, target, size, count, ...rest);
      if (result && Buffer.isBuffer(target)) {
        const offset = target.indexOf('"image":"');
        if (offset >= 0) {
          target.writeUInt8(target.readUInt8(offset + 9) ^ 1, offset + 9);
          changed = true;
        }
      }
      return result;
    });
    try {
      await expect(launchHelperDaemon(image, windowsPeImageDigest(readFileSync(image)))).rejects.toThrow("unauthenticated");
      expect(changed).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  it("denies write and delete access and renames throughout the held chain until exit", async () => {
    const root = mkdtempSync(resolve(tmpdir(), "daemon-image-"));
    const directory = resolve(root, "runtime");
    const api = helperProcessApi();
    const staged = resolve(directory, "ave-core.exe");
    const paths = [root, directory, staged];
    const probe = (locked: boolean) => {
      for (const path of paths) {
        for (const access of [2, 0x10000]) {
          const handle = api.open(path, access, 7, null, 3, 0x02200000, 0);
          const error = api.lastError();
          if (BigInt(handle) !== -1n) api.close(handle);
          expect(BigInt(handle) === -1n).toBe(locked);
          if (locked) expect(error).toBe(32);
        }
        if (locked) expect(() => renameSync(path, `${path}.moved`)).toThrow();
      }
    };
    try {
      mkdirSync(directory);
      copyFileSync(image, staged);
      probe(false);
      const resume = api.resume;
      const guard = vi.spyOn(api, "resume").mockImplementation(thread => {
        probe(true);
        return resume(thread);
      });
      const session = await launchHelperDaemon(staged, windowsPeImageDigest(readFileSync(image))).finally(() => guard.mockRestore());
      try {
        probe(true);
      } finally {
        await session.shutdown();
      }
      probe(false);
      const digest = windowsPeImageDigest(readFileSync(staged));
      const replacement = readFileSync(staged);
      replacement.writeUInt8(replacement.readUInt8(1024) ^ 1, 1024);
      writeFileSync(staged, replacement);
      await expect(launchHelperDaemon(staged, digest)).rejects.toThrow("digest");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("authenticates ordered native replies, including split frames and refusals", async () => {
    const session = await launchHelperDaemon(image, windowsPeImageDigest(readFileSync(image)));
    try {
      if (!session.requests) throw new Error("Missing native helper request channel");
      const { sync, exec } = session.requests;
      const args = ["--pin", ...Array<string>(50).fill(image)];
      const reply = sync(args, TOOL_TIMEOUT_POLICY.windowsAclRequestMs, 8 * 1024 * 1024);
      expect(reply?.status).toBe(0);
      expect(JSON.parse(reply?.stdout.toString() ?? "")).toHaveLength(50);
      expect((await exec(["--dacl", "--invalid"], TOOL_TIMEOUT_POLICY.windowsAclRequestMs, 4096))?.status).toBe(2);
      expect((await exec(["--system-directory"], TOOL_TIMEOUT_POLICY.windowsAclRequestMs, 4096))?.status).toBe(0);
    } finally {
      await session.shutdown();
    }
  });

  it("keeps admission and the final mutation on the held directory, including cancellation", async () => {
    const { configureHostResources } = await import("../host-resources.js");
    const nativeHost = await import("../../shared/windows-native-host.js");
    const { heldFileOperations } = await import("../browser/browser-download-files.js");
    const { holdWindowsFolderSelection, statWindowsFolderEntry } = await import("../windows-folder-capture.js");
    const { pinWindowsPaths } = await import("../../shared/windows-path-facts.js");
    const root = realpathSync(mkdtempSync(resolve(tmpdir(), "held-native-")));
    const path = resolve(root, "entry.txt");
    const session = await launchHelperDaemon(image, windowsPeImageDigest(readFileSync(image)));
    const shutdown = await superviseHelperDaemon(async () => session, error => { throw error; });
    try {
      if (!session.requests) throw new Error("Missing native helper request channel");
      const resourcePath = resolve("resources");
      configureHostResources({ resourcePath, isPackaged: false });
      expect(nativeHost.windowsHelper).toBe(session.requests);
      writeFileSync(path, "fixed");
      const [facts] = pinWindowsPaths([root]);
      if (!facts?.volumeSerial || !facts.fileId) throw new Error("Missing directory identity");
      const { dev, ino } = statSync(root, { bigint: true });
      const directory = { path: root, dev, ino };
      const files = heldFileOperations(resourcePath);
      const stamp = await files.stamp(directory, "entry.txt");
      if (!stamp) throw new Error("Missing stamp");
      const stop = new AbortController().signal;
      expect(await files.remove(directory, "entry.txt", () => {
        expect(() => renameSync(root, `${root}.moved`)).toThrow();
        return false;
      }, stop, stamp)).toBe("cancelled");
      expect((await statWindowsFolderEntry(path)).kind).toBe("file");
      const selection = await holdWindowsFolderSelection(path, []);
      try {
        expect(() => renameSync(path, `${path}.moved`)).toThrow();
        expect((await selection.readFile(20)).toString()).toBe("fixed");
        await selection.finish();
      } finally {
        await selection.close();
      }
      expect(await files.remove(directory, "entry.txt", () => true, stop, stamp)).toBe("removed");
      expect(await files.stamp(directory, "entry.txt")).toBeNull();
      expect(session.requests.count).toBe(7);
      const { createWindowsPinScope } = await import("../../shared/windows-boot-path-facts.js");
      let current = true;
      const scope = createWindowsPinScope(undefined, () => {
        if (!current) throw new Error("Observation owner changed");
      }, image);
      try {
        expect(scope.run(() => pinWindowsPaths([root]))[0]?.directory).toBe(true);
        expect(() => scope.run(() => {
          current = false;
          return pinWindowsPaths([root]);
        })).toThrow("Observation owner changed");
        expect(session.requests.count).toBe(8);
      } finally {
        await scope.close();
      }
    } finally {
      await shutdown();
      rmSync(root, { recursive: true, force: true });
    }
    expect(nativeHost.windowsHelper).toBeUndefined();
  });

  it("rejects an unavailable or mismatched image", async () => {
    await expect(launchHelperDaemon(`${image}.missing`, "0".repeat(64))).rejects.toThrow("unavailable");
    await expect(launchHelperDaemon(image, "0".repeat(64))).rejects.toThrow("digest");
  });
});

it("waits for a pending replacement to close during shutdown", async () => {
  const restarting = deferred<void>();
  const ready = deferred<void>();
  let launches = 0;
  let stopped = 0;
  const stop = await superviseHelperDaemon(async () => {
    if (++launches === 1) return { closed: Promise.resolve(1), shutdown: async () => {} };
    restarting.resolve();
    await ready.promise;
    return { closed: Promise.resolve(0), shutdown: async () => { stopped++; } };
  }, error => { throw error; });
  await restarting.promise;
  const stopping = stop();
  ready.resolve();
  await stopping;
  await stop();
  expect(stopped).toBe(1);
  expect(launches).toBe(2);
});

it("limits crash restarts and reports exhaustion", async () => {
  let starts = 0;
  const failure = deferred<Error>();
  const stop = await superviseHelperDaemon(async () => {
    starts++;
    return { closed: Promise.resolve(1), shutdown: async () => {} };
  }, failure.resolve);
  expect((await failure.promise).message).toContain("restart");
  await stop();
  expect(starts).toBe(4);
});
