import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { afterQueuedCallbacks, deferred } from "../../__tests__/support/deferred.js";
import { readMxcRawIpProbeScript } from "../../__tests__/support/mxc-raw-ip-probe.js";
import type { MxcRawIpUdpArrival } from "../mxc-raw-ip-udp.js";
import type { MxcEarlyStartAnswer } from "../mxc-start-watch.js";
import type { MxcContainerRequest, MxcStartSupport } from "../mxc-windows.js";

const h = vi.hoisted(() => ({ warn: vi.fn(), udp: vi.fn(), execFile: vi.fn(), root: "root" }));
vi.mock("../../lib/logger.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/logger.js")>();
  return { ...actual, createLogger: (...args: Parameters<typeof actual.createLogger>) => Object.assign(actual.createLogger(...args), { warn: h.warn }) };
});
vi.mock("../mxc-raw-ip-udp.js", () => ({ openMxcRawIpUdpListener: h.udp }));
vi.mock("../egress-invocation-listener.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../egress-invocation-listener.js")>(),
  openInvocationProxyListener: async () => ({ port: 49153, url: "http://127.0.0.1:49153", close: async () => {} }),
}));
vi.mock("../mxc-runtime-root.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../mxc-runtime-root.js")>(), requireMxcContainerStartRoot: () => h.root,
}));
vi.mock("node:child_process", async (importOriginal) => ({
  ...await importOriginal<typeof import("node:child_process")>(), execFile: h.execFile,
}));

const STARTED = { state: "available", windowsBuild: "10.0.26300" } as const;
const UDP_WARNING = "raw-ip-reachable (udp)";

function answerOf(args: readonly string[], code = 0) {
  if (args[0] !== "--config-base64") return { code: 0, stdout: "192.0.2.2:49152", stderr: "" };
  const request: MxcContainerRequest = JSON.parse(Buffer.from(args[1] ?? "", "base64").toString("utf8"));
  const prefix = /'(AVE_MXC_RAW_IP [a-f0-9]{32} )'/.exec(readMxcRawIpProbeScript(request.process.commandLine))?.[1];
  if (!prefix) throw new Error("Missing probe inputs");
  const evidence = { control: true, t4: 10013, t6: 10013, tl: 10013, capabilitySids: [], udp: "sent" };
  return { code, stdout: `${prefix}${JSON.stringify(evidence)}\r\n`, stderr: "" };
}

describe("container start answer before the packet watch ends", () => {
  let arrival: ReturnType<typeof deferred<MxcRawIpUdpArrival>>;
  let rootAfterStart: string;
  let close: ReturnType<typeof vi.fn<() => Promise<void>>>;

  beforeEach(() => {
    vi.resetModules();
    h.warn.mockReset();
    h.root = rootAfterStart = "root";
    arrival = deferred<MxcRawIpUdpArrival>();
    close = vi.fn(async () => {});
    h.udp.mockReset().mockImplementation(async () => ({ address: "192.0.2.2", port: 49154, observe: () => arrival.promise, close }));
  });

  async function simulateHostLauncher() {
    const { configureHostResources } = await import("../../main/host-resources.js");
    configureHostResources({ resourcePath: resolve("resources"), isPackaged: false });
    h.execFile.mockReset().mockImplementation((_file: string, args: string[], _options: unknown, done: (error: null, stdout: string, stderr: string) => void) => {
      const { stdout, stderr } = answerOf(args);
      if (args[0] === "--config-base64") h.root = rootAfterStart;
      done(null, stdout, stderr);
    });
  }

  async function start(code = 0) {
    const { probeMxcPowerShellStart } = await import("../mxc-windows.js");
    const watch = await import("../mxc-start-watch.js");
    const whole = vi.fn<(support: MxcStartSupport) => void>();
    const answer = watch.answerBeforeWatchEnds(async (early) => {
      const support = await probeMxcPowerShellStart({
        platform: "win32", arch: "x64", resourcePath: "C:\\example\\resources", windowsBuild: STARTED.windowsBuild,
        probeDirectory: "C:\\example\\scratch", systemRoot: "C:\\Windows", exists: () => true, sha256: async () => "",
        run: async (_file, args) => answerOf(args, code),
      }, async () => ({ port: 49153, url: "http://127.0.0.1:49153", close: async () => {} }), early);
      whole(support);
      return support;
    });
    return { answer, whole, watch };
  }

  it("reports a packet that arrives after the answer, and then closes the listener", async () => {
    const { answer, whole } = await start();
    expect(await answer).toEqual(STARTED);
    expect(whole).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
    expect(h.warn).not.toHaveBeenCalled();
    arrival.resolve("arrived");
    await vi.waitFor(() => expect(whole).toHaveBeenCalledOnce());
    expect(h.warn.mock.calls).toEqual([[UDP_WARNING]]);
    expect(whole).toHaveBeenCalledWith({ ...STARTED, rawIpProbe: expect.objectContaining({ udpArrival: "arrived" }) });
    expect(close).toHaveBeenCalledOnce();
  });

  it("gives a refused start as early and still reports the packet", async () => {
    const { answer, whole } = await start(1);
    expect(await answer).toMatchObject({ state: "unavailable", reason: "powershell-start-failed" });
    expect(whole).not.toHaveBeenCalled();
    arrival.resolve("arrived");
    await vi.waitFor(() => expect(h.warn.mock.calls).toEqual([[UDP_WARNING]]));
  });

  it("closes the listener at quit without waiting for a packet, and lets no later check wait", async () => {
    const first = await start();
    await first.answer;
    first.watch.endMxcStartWatches();
    await vi.waitFor(() => expect(first.whole).toHaveBeenCalledOnce());
    expect(close).toHaveBeenCalledOnce();
    expect(h.warn).not.toHaveBeenCalled();
    const later = await start();
    expect(await later.answer).toEqual(STARTED);
    await vi.waitFor(() => expect(close).toHaveBeenCalledTimes(2));
  });

  it("starts the next check only when the watch of the last one is over", async () => {
    const { answerBeforeWatchEnds } = await import("../mxc-start-watch.js");
    const watchEnd = deferred<void>();
    const check = vi.fn(async (early: MxcEarlyStartAnswer): Promise<MxcStartSupport> => {
      early.onAnswer(STARTED);
      await watchEnd.promise;
      throw new Error("the watch failed");
    });
    expect(await answerBeforeWatchEnds(check)).toBe(STARTED);
    const next = answerBeforeWatchEnds(check);
    await afterQueuedCallbacks();
    expect(check).toHaveBeenCalledTimes(1);
    watchEnd.resolve();
    expect(await next).toBe(STARTED);
    expect(check).toHaveBeenCalledTimes(2);
  });

  it("passes on a check that fails before it has an answer", async () => {
    const { answerBeforeWatchEnds } = await import("../mxc-start-watch.js");
    await expect(answerBeforeWatchEnds(async () => { throw new Error("no launcher"); })).rejects.toThrow("no launcher");
  });

  describe.runIf(process.platform === "win32" && existsSync(join("resources", "mxc", process.arch, "wxc-exec.exe")))("on this host", () => {
    it("gives the evidence owner its answer early, while the check after a failed shell waits for the watch", async () => {
      await simulateHostLauncher();
      const evidence = await import("../windows-confinement-evidence.js");
      expect(await evidence.WINDOWS_BACKEND_EVIDENCE.container.provider.probeRoute()).toBe(true);
      expect(close).not.toHaveBeenCalled();
      arrival.resolve("absent");
      await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());

      arrival = deferred<MxcRawIpUdpArrival>();
      const settled = vi.fn();
      const recheck = evidence.recheckWindowsContainerBackendAfterShellFailure().then(settled);
      await vi.waitFor(() => expect(h.udp).toHaveBeenCalledTimes(2));
      await afterQueuedCallbacks();
      expect(settled).not.toHaveBeenCalled();
      arrival.resolve("absent");
      await recheck;
    });

    it("leaves no folder when the process ends while the container still runs", async () => {
      await simulateHostLauncher();
      const launched = deferred<MxcContainerRequest>();
      let finish = (): void => {};
      h.execFile.mockImplementation((_file: string, args: string[], _options: unknown, done: (error: Error) => void) => {
        finish = () => done(new Error("ended"));
        launched.resolve(JSON.parse(Buffer.from(args[1] ?? "", "base64").toString("utf8")));
      });
      const listeners = new Set(process.listeners("exit"));
      const { probeHostMxcPowerShellStart } = await import("../mxc-windows.js");
      const whole = probeHostMxcPowerShellStart();
      const [folder = ""] = (await launched.promise).filesystem.readwritePaths;
      expect(folder.toLowerCase()).toContain(join(tmpdir(), "ave-mxc-probe-").toLowerCase());
      expect(existsSync(folder)).toBe(true);
      const added = process.listeners("exit").filter((listener) => !listeners.has(listener));
      try {
        for (const listener of added) listener.call(process, 0);
        expect(existsSync(folder)).toBe(false);
      } finally {
        finish();
        await whole;
      }
      expect(process.listeners("exit").filter((listener) => !listeners.has(listener))).toEqual([]);
    });

    it("gives no early answer when the runtime root changed during the start", async () => {
      await simulateHostLauncher();
      rootAfterStart = "another root";
      const { probeHostMxcPowerShellStart } = await import("../mxc-windows.js");
      const onAnswer = vi.fn();
      const whole = probeHostMxcPowerShellStart(undefined, { onAnswer, signal: new AbortController().signal });
      arrival.resolve("absent");
      expect(await whole).toMatchObject({ state: "unavailable", reason: "runtime-root-unproved" });
      expect(onAnswer).not.toHaveBeenCalled();
    });
  });
});
