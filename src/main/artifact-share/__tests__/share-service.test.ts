import { request as httpRequest } from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeNgrok, independentNgrok } from "../../../__tests__/support/fake-ngrok.js";
import { processIsRunning } from "../../../__tests__/support/process-is-running.js";
import type { ArtifactShareEndReason, ArtifactShareMinutes, ArtifactShareMode, ArtifactShareSnapshot } from "../../../shared/artifact-share.js";
import { _startNgrokTunnelForTest, NgrokTunnelError, stopNgrokTunnel, type NgrokTunnel } from "../../ngrok-tunnel.js";
import { checkShareStart, type CheckedShareStart } from "../share-input.js";
import { createArtifactShareService, type ArtifactShareService } from "../share-service.js";

const { logged } = vi.hoisted(() => ({ logged: [] as unknown[] }));
vi.mock("../../../lib/logger.js", () => {
  const write = (...entry: unknown[]) => { logged.push(entry); };
  const logger = { trace: write, debug: write, info: write, warn: write, error: write, fatal: write };
  return { createLogger: () => logger, logger };
});

function shareInput(mode: ArtifactShareMode, minutes: number | null = 15): CheckedShareStart {
  const checked = checkShareStart({ mode, minutes, title: "Page", content: { kind: "html", html: "<p>shown</p>", allowScripts: false } });
  if (!checked) throw new Error("not shareable");
  return checked;
}

/** A tunnel in this process: what the service asked for, and a way to let it die. */
function tunnelInProcess() {
  let settle: (value: { reason: "stopped" | "died" }) => void = () => undefined;
  let port = 0;
  const start = vi.fn(async (asked: { port: number }): Promise<NgrokTunnel> => {
    port = asked.port;
    const stopped = new Promise<{ reason: "stopped" | "died" }>((resolve) => { settle = resolve; });
    return { publicBaseUrl: "https://made-up.example", stopped, stop: async () => settle({ reason: "stopped" }) };
  });
  const stop = vi.fn(async () => settle({ reason: "stopped" }));
  return { start, stop, die: () => settle({ reason: "died" }), port: () => port };
}

function running(service: ArtifactShareService): Extract<ArtifactShareSnapshot, { state: "running" }> {
  const snapshot = service.snapshot();
  if (snapshot.state !== "running") throw new Error(`share is ${snapshot.state}`);
  return snapshot;
}

function visit(port: number, path: string, typed?: string): Promise<number | "closed"> {
  return new Promise((resolve) => {
    const sent = httpRequest({ host: "127.0.0.1", port, path, method: typed === undefined ? "GET" : "POST", headers: { host: "made-up.example", origin: "https://made-up.example" } },
      (response) => { response.resume().on("end", () => resolve(response.statusCode ?? 0)); });
    sent.on("error", () => resolve("closed"));
    sent.end(typed === undefined ? undefined : `n=${typed}`);
  });
}

beforeEach(() => { logged.length = 0; });
afterEach(() => vi.useRealTimers());

describe("artifact share", () => {
  it("opens nothing until it is started, then one address for the set time", async () => {
    const tunnel = tunnelInProcess();
    const service = createArtifactShareService(tunnel, () => undefined);
    expect(service.snapshot()).toEqual({ state: "idle" });
    expect(tunnel.start).not.toHaveBeenCalled();
    const before = Date.now();
    expect(await service.start(shareInput("private", 60))).toEqual({ ok: true });
    const { endsAt, number, url } = running(service);
    expect(Number(endsAt) - before).toBeGreaterThanOrEqual(3_600_000);
    expect(Number(endsAt) - before).toBeLessThan(3_660_000);
    expect(url).not.toContain(number);
    expect(tunnel.start).toHaveBeenCalledWith({ port: expect.any(Number), feature: "artifact-share" });
    expect(await service.start(shareInput("public"))).toEqual({ ok: false, error: "already-sharing" });
    await service.stop();
  });

  it.each<[ArtifactShareEndReason, (setup: { service: ArtifactShareService; tunnel: ReturnType<typeof tunnelInProcess>; path: string; number: string }) => unknown]>([
    ["stopped", ({ service }) => service.stop()],
    ["tunnel-died", ({ tunnel }) => tunnel.die()],
    ["too-many-tries", async ({ tunnel, path, number }) => {
      const wrong = String((Number(number) + 1) % 1_000_000).padStart(6, "0");
      for (let attempt = 0; attempt < 10; attempt += 1) await visit(tunnel.port(), path, wrong);
    }],
  ])("closes the page and the tunnel when it ends as %s", async (reason, endIt) => {
    const tunnel = tunnelInProcess();
    const onChanged = vi.fn();
    const service = createArtifactShareService(tunnel, onChanged);
    await service.start(shareInput("private"));
    const { url, number = "" } = running(service);
    const path = new URL(url).pathname;
    expect(await visit(tunnel.port(), path)).toBe(200);
    await endIt({ service, tunnel, path, number });
    await vi.waitFor(() => expect(service.snapshot()).toEqual({ state: "ended", mode: "private", title: "Page", reason }));
    await vi.waitFor(async () => expect(await visit(tunnel.port(), path)).toBe("closed"));
    expect(onChanged).toHaveBeenCalled();
    expect(tunnel.start).toHaveBeenCalledTimes(1);
    if (reason !== "tunnel-died") expect(tunnel.stop).toHaveBeenCalledWith("artifact-share");
  });

  it("ends when the set time is over", async () => {
    const tunnel = tunnelInProcess();
    const service = createArtifactShareService(tunnel, () => undefined);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    await service.start(shareInput("public", 15));
    await vi.advanceTimersByTimeAsync(15 * 60_000 - 1_000);
    expect(service.snapshot().state).toBe("running");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(service.snapshot()).toMatchObject({ state: "ended", reason: "expired" });
    expect(tunnel.stop).toHaveBeenCalledWith("artifact-share");
  });

  it("stays open for days when it has no set time, until it is stopped", async () => {
    const tunnel = tunnelInProcess();
    const service = createArtifactShareService(tunnel, () => undefined);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    await service.start(shareInput("private", null));
    const { endsAt, url, number = "" } = running(service);
    expect(endsAt).toBeNull();
    await vi.advanceTimersByTimeAsync(3 * 24 * 3_600_000);
    const path = new URL(url).pathname;
    const wrong = String((Number(number) + 1) % 1_000_000).padStart(6, "0");
    expect(await visit(tunnel.port(), path, wrong)).toBe(403);
    expect(tunnel.start).toHaveBeenCalledTimes(1);
    await service.stop();
    expect(service.snapshot()).toMatchObject({ state: "ended", reason: "stopped" });
    expect(await visit(tunnel.port(), path)).toBe("closed");
  });

  it("notices the end after the computer slept over it", async () => {
    const service = createArtifactShareService(tunnelInProcess(), () => undefined);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    await service.start(shareInput("public", 60));
    vi.setSystemTime(Date.now() + 2 * 3_600_000);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(service.snapshot()).toMatchObject({ state: "ended", reason: "expired" });
  });

  it("leaves nothing open when it is stopped while ngrok still starts", async () => {
    const tunnel = tunnelInProcess();
    const inner = tunnel.start.getMockImplementation() as typeof tunnel.start;
    let release: () => void = () => undefined;
    tunnel.start.mockImplementation(async (asked) => {
      await new Promise<void>((resolve) => { release = resolve; });
      return inner(asked);
    });
    const service = createArtifactShareService(tunnel, () => undefined);
    const starting = service.start(shareInput("private"));
    await vi.waitFor(() => expect(tunnel.start).toHaveBeenCalled());
    const port = tunnel.start.mock.calls[0]?.[0].port ?? 0;
    await service.stop();
    release();
    await starting;
    expect(service.snapshot()).toMatchObject({ state: "ended", reason: "stopped" });
    expect(await visit(port, "/")).toBe("closed");
  });

  it("refuses everyone but keeps the port while ngrok does not end, and closes on the next stop", async () => {
    const tunnel = tunnelInProcess();
    const service = createArtifactShareService(tunnel, () => undefined);
    await service.start(shareInput("public"));
    const path = new URL(running(service).url).pathname;
    expect(await visit(tunnel.port(), path)).toBe(200);
    tunnel.stop.mockRejectedValueOnce(new Error("still running"));
    await service.stop();
    expect(service.snapshot()).toEqual({ state: "stop-failed", mode: "public", title: "Page" });
    expect(await visit(tunnel.port(), path)).toBe(410);
    expect(await service.start(shareInput("public"))).toEqual({ ok: false, error: "already-sharing" });
    await service.stop();
    expect(service.snapshot()).toMatchObject({ state: "ended", reason: "stopped" });
    expect(await visit(tunnel.port(), path)).toBe("closed");
  });

  it("gives its port back only after the tunnel is gone", async () => {
    const tunnel = tunnelInProcess();
    const service = createArtifactShareService(tunnel, () => undefined);
    await service.start(shareInput("public"));
    const path = new URL(running(service).url).pathname;
    const duringStop: unknown[] = [];
    tunnel.stop.mockImplementationOnce(async () => { duringStop.push(await visit(tunnel.port(), path), service.snapshot().state); });
    await service.stop();
    expect(duringStop).toEqual([410, "running"]);
    expect(await visit(tunnel.port(), path)).toBe("closed");
  });

  it("says why ngrok did not start and which feature holds it", async () => {
    const tunnel = tunnelInProcess();
    const service = createArtifactShareService(tunnel, () => undefined);
    tunnel.start.mockRejectedValueOnce(new NgrokTunnelError("in-use", "worker-link"));
    expect(await service.start(shareInput("private"))).toEqual({ ok: false, error: "in-use", usedBy: "worker-link" });
    tunnel.start.mockRejectedValueOnce(new NgrokTunnelError("not-installed"));
    expect(await service.start(shareInput("private"))).toEqual({ ok: false, error: "not-installed" });
    expect(service.snapshot()).toEqual({ state: "idle" });
  });

  it("writes neither the number, the address nor the title into the log", async () => {
    const tunnel = tunnelInProcess();
    const service = createArtifactShareService(tunnel, () => undefined);
    await service.start(shareInput("private"));
    const { number = "none", url } = running(service);
    await visit(tunnel.port(), new URL(url).pathname, number);
    await visit(tunnel.port(), new URL(url).pathname, "000000");
    await service.stop();
    expect(logged.length).toBeGreaterThan(0);
    const written = JSON.stringify(logged);
    for (const secret of [number, "made-up.example", new URL(url).pathname, '"Page"']) expect(written).not.toContain(secret);
  });

  it("shares through a stand-in ngrok from the click to the stop", async () => {
    const fake = await fakeNgrok();
    let port = 0;
    const service = createArtifactShareService({
      start: (asked) => { port = asked.port; return _startNgrokTunnelForTest(fake.program, asked); },
      stop: stopNgrokTunnel,
    }, () => undefined);
    expect(await service.start(shareInput("private"))).toEqual({ ok: true });
    const { url, number } = running(service);
    const path = new URL(url).pathname;
    const { pid, args } = fake.seen();
    expect(args[1]).toBe(`127.0.0.1:${port}`);
    expect(JSON.stringify(args)).not.toContain(number);
    expect(await visit(port, path)).toBe(200);
    expect(await visit(port, `${path}page`)).toBe(403);
    expect(await visit(port, path, number)).toBe(303);
    await service.stop();
    expect(await visit(port, path)).toBe("closed");
    await vi.waitFor(() => expect(processIsRunning(pid)).toBe(false), 5_000);
  });

  it("ends its own ngrok when the time is over, and no other", async () => {
    const other = await independentNgrok();
    const fake = await fakeNgrok();
    const service = createArtifactShareService({ start: (asked) => _startNgrokTunnelForTest(fake.program, asked), stop: stopNgrokTunnel }, () => undefined);
    const twoSeconds = (2 / 60) as ArtifactShareMinutes;
    expect(await service.start({ ...shareInput("public"), minutes: twoSeconds })).toEqual({ ok: true });
    const { pid } = fake.seen();
    expect(processIsRunning(pid)).toBe(true);
    await vi.waitFor(() => expect(service.snapshot()).toMatchObject({ state: "ended", reason: "expired" }), 15_000);
    await vi.waitFor(() => expect(processIsRunning(pid)).toBe(false), 5_000);
    expect(processIsRunning(other)).toBe(true);
  });
});
