import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { afterQueuedCallbacks, deferred } from "../../__tests__/support/deferred.js";
import { readMxcRawIpProbeScript } from "../../__tests__/support/mxc-raw-ip-probe.js";
import type { MxcRawIpUdpArrival } from "../mxc-raw-ip-udp.js";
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
  const command = Buffer.from(request.process.commandLine.split(" ").at(-1) ?? "", "base64").toString("utf16le");
  if (command.endsWith("\nexit 0")) return { code, stdout: "", stderr: "" };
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

  async function launcherIdentity() {
    return (await import("../mxc-windows.js")).getHostWxcExecIdentity();
  }

  async function start(code = 0) {
    const { probeMxcPowerShellStart } = await import("../mxc-windows.js");
    const watch = await import("../mxc-start-watch.js");
    const whole = vi.fn<(support: MxcStartSupport) => void>();
    const answer = watch.checkBootStart(async (early) => {
      const support = await probeMxcPowerShellStart({
        platform: "win32", arch: "x64", resourcePath: "C:\\example\\resources", windowsBuild: STARTED.windowsBuild,
        probeDirectory: "C:\\example\\scratch", systemRoot: "C:\\Windows", exists: () => true, sha256: async () => "",
        run: async (_file, args) => answerOf(args, code),
      }, async () => ({ port: 49153, url: "http://127.0.0.1:49153", close: async () => {} }), early);
      whole(support);
      return support;
    });
    return { answer: answer.then(result => result.support), whole, watch };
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

  it("reports a packet even for a refused boot start", async () => {
    const { answer, whole } = await start(1);
    arrival.resolve("arrived");
    expect(await answer).toMatchObject({ state: "unavailable", reason: "powershell-start-failed" });
    expect(whole).toHaveBeenCalledOnce();
    expect(h.warn.mock.calls).toEqual([[UDP_WARNING]]);
  });

  it("closes the listener at quit without waiting for a packet, and lets no later check wait", async () => {
    const first = await start();
    await first.answer;
    first.watch.endMxcStartWatches();
    await vi.waitFor(() => expect(first.whole).toHaveBeenCalledOnce());
    expect(close).toHaveBeenCalledOnce();
    expect(h.warn).not.toHaveBeenCalled();
    const later = await start();
    expect(await later.answer).toMatchObject({ ...STARTED, rawIpProbe: { udpArrival: "unmeasured" } });
    await vi.waitFor(() => expect(close).toHaveBeenCalledTimes(2));
  });

  it("passes on a check that fails before it has an answer", async () => {
    const { checkBootStart } = await import("../mxc-start-watch.js");
    await expect(checkBootStart(async () => { throw new Error("no launcher"); })).rejects.toThrow("no launcher");
  });

  describe.runIf(process.platform === "win32" && existsSync(join("resources", "mxc", process.arch, "wxc-exec.exe")))("on this host", () => {
    it("requires a new contained exit per admission and measures packets on loss confirmation", async () => {
      await simulateHostLauncher();
      const evidence = await import("../windows-confinement-evidence.js");
      expect(await evidence.WINDOWS_BACKEND_EVIDENCE.container.provider.probeRoute()).toBe(true);
      expect(await evidence.WINDOWS_BACKEND_EVIDENCE.container.provider.probeRoute()).toBe(true);
      expect(h.execFile).toHaveBeenCalledTimes(2);
      for (const [, args] of h.execFile.mock.calls) expect(args[0]).toBe("--config-base64");
      expect(h.udp).not.toHaveBeenCalled();

      const settled = vi.fn();
      const recheck = evidence.recheckWindowsContainerBackendAfterShellFailure().then(settled);
      await vi.waitFor(() => expect(h.udp).toHaveBeenCalledOnce());
      await afterQueuedCallbacks();
      expect(settled).not.toHaveBeenCalled();
      arrival.resolve("absent");
      await recheck;
      expect(close).toHaveBeenCalledOnce();
    });

    it.each([
      { start: "the parser's check", run: async () => { await (await import("../windows-confinement-evidence.js")).checkParserStart(await launcherIdentity()); } },
      { start: "the shell's recheck", run: async () => { await (await import("../windows-confinement-evidence.js")).recheckWindowsContainerBackendAfterShellFailure(); } },
    ])("ends the container of $start at quit and launches no other", async ({ run }) => {
      await simulateHostLauncher();
      h.execFile.mockImplementation((_file: string, _args: string[], options: { signal?: AbortSignal }, done: (error: Error, stdout: string, stderr: string) => void) => {
        options.signal?.addEventListener("abort", () => { done(new Error("ended"), "", ""); });
        return { exitCode: null, signalCode: null };
      });
      const { endMxcStartWatches } = await import("../mxc-start-watch.js");
      const running = run();
      await vi.waitFor(() => expect(h.execFile).toHaveBeenCalledOnce());
      endMxcStartWatches();
      await running;
      await run();
      expect(h.execFile).toHaveBeenCalledOnce();
    });

    it("launches nothing when the quit comes while a start is prepared", async () => {
      await simulateHostLauncher();
      const { probeHostMxcStartWithoutProxy } = await import("../mxc-windows.js");
      const quit = new AbortController();
      const identity = await launcherIdentity();
      const preparing = probeHostMxcStartWithoutProxy(identity, quit.signal);
      quit.abort();
      await expect(preparing).rejects.toThrow();
      expect(h.execFile).not.toHaveBeenCalled();
    });

    it("rejects an admission if the private runtime root changed before cleanup", async () => {
      await simulateHostLauncher();
      rootAfterStart = "changed";
      const evidence = await import("../windows-confinement-evidence.js");
      expect(await evidence.WINDOWS_BACKEND_EVIDENCE.container.provider.probeRoute()).toBe(false);
      expect(h.udp).not.toHaveBeenCalled();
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
