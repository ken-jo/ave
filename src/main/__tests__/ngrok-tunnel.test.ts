import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { ChildProcess } from "node:child_process";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { FAKE_PUBLIC_URL, fakeNgrok, independentNgrok } from "../../__tests__/support/fake-ngrok.js";
import { processIsRunning } from "../../__tests__/support/process-is-running.js";
import { awaitSacrificialHostReady, spawnSacrificialHost } from "../../__tests__/support/sacrificial-host.js";
import { __resetManagedChildProcessesForTest, forceKillAndDrainManagedChildProcesses } from "../managed-child-processes.js";
import { _startNgrokTunnelForTest, isNgrokInstalled, startNgrokTunnel, stopNgrokTunnel } from "../ngrok-tunnel.js";

/** A stand-in app that opens the tunnel and then waits to be killed. */
const HOST = `
  const [tunnelPath, resourcesPath, resources, program] = process.argv.slice(1);
  const { configureHostResources } = await import(resourcesPath);
  configureHostResources({ resourcePath: resources, isPackaged: false });
  const { _startNgrokTunnelForTest } = await import(tunnelPath);
  const { publicBaseUrl } = await _startNgrokTunnelForTest(JSON.parse(program), { port: 41234, feature: "artifact-share" });
  process.send({ ready: publicBaseUrl });
  setInterval(() => undefined, 1_000);
`;

async function hostWithTunnel(program: object): Promise<ChildProcess> {
  const host = spawnSacrificialHost(HOST, [
    new URL("../ngrok-tunnel.ts", import.meta.url).href, new URL("../host-resources.ts", import.meta.url).href,
    resolve("resources"), JSON.stringify(program),
  ]);
  onTestFinished(() => { host.kill("SIGKILL"); });
  expect((await awaitSacrificialHostReady(host, 60_000)).value).toBe(FAKE_PUBLIC_URL);
  return host;
}

const request = { port: 41_234, feature: "artifact-share" } as const;

afterEach(async () => {
  await stopNgrokTunnel("artifact-share");
  await stopNgrokTunnel("worker-link");
  vi.unstubAllEnvs();
});

describe("ngrok tunnel", () => {
  it("gives the address ngrok reports for its own port and ends the program on stop", async () => {
    const other = await independentNgrok();
    const fake = await fakeNgrok();
    const tunnel = await _startNgrokTunnelForTest(fake.program, request);
    expect(tunnel.publicBaseUrl).toBe(FAKE_PUBLIC_URL);
    const { pid, args } = fake.seen();
    expect(args).toEqual(["http", "127.0.0.1:41234", "--inspect=false", "--log=stdout", "--log-format=json", "--log-level=info"]);
    expect(processIsRunning(pid)).toBe(true);
    await tunnel.stop();
    expect(await tunnel.stopped).toEqual({ reason: "stopped" });
    await vi.waitFor(() => expect(processIsRunning(pid)).toBe(false), 5_000);
    expect(processIsRunning(other)).toBe(true);
  });

  it("says that the program died when it ends by itself, and is free for the next start", async () => {
    const dying = await fakeNgrok({ exitAfterMs: 1_500 });
    const tunnel = await _startNgrokTunnelForTest(dying.program, request);
    expect(await tunnel.stopped).toEqual({ reason: "died" });
    const next = await fakeNgrok();
    await expect(_startNgrokTunnelForTest(next.program, request)).resolves.toMatchObject({ publicBaseUrl: FAKE_PUBLIC_URL });
  });

  it.each([["4018", "not-signed-in"], ["105", "not-signed-in"], ["108", "limit-reached"], ["9999", "start-failed"]])("reports ngrok error %s as %s", async (failure, code) => {
    const fake = await fakeNgrok({ failure });
    await expect(_startNgrokTunnelForTest(fake.program, request)).rejects.toMatchObject({ code });
  });

  it("gives up when no address comes, and leaves no program behind", async () => {
    const fake = await fakeNgrok({ opens: false, startTimeoutMs: 2_000 });
    await expect(_startNgrokTunnelForTest(fake.program, request)).rejects.toMatchObject({ code: "start-failed" });
    await vi.waitFor(() => expect(processIsRunning(fake.seen().pid)).toBe(false), 5_000);
  });

  it("does not find ngrok where none is installed", async () => {
    const empty = mkdtempSync(join(tmpdir(), "no-ngrok-"));
    onTestFinished(() => rmSync(empty, { recursive: true, force: true }));
    vi.stubEnv("PATH", empty);
    vi.stubEnv("LOCALAPPDATA", empty);
    expect(isNgrokInstalled()).toBe(false);
    await expect(startNgrokTunnel(request)).rejects.toMatchObject({ code: "not-installed" });
  });

  it("holds one tunnel for the whole app and names the feature that has it", async () => {
    const fake = await fakeNgrok();
    const first = _startNgrokTunnelForTest(fake.program, { port: 41_235, feature: "worker-link" });
    await expect(_startNgrokTunnelForTest(fake.program, request)).rejects.toMatchObject({ code: "in-use", usedBy: "worker-link" });
    await first;
    await stopNgrokTunnel("artifact-share");
    expect(processIsRunning(fake.seen().pid)).toBe(true);
    await stopNgrokTunnel("worker-link");
    await expect(_startNgrokTunnelForTest((await fakeNgrok()).program, request)).resolves.toBeDefined();
  });

  it("can be stopped while it is still starting", async () => {
    const fake = await fakeNgrok({ opens: false });
    const starting = expect(_startNgrokTunnelForTest(fake.program, request)).rejects.toMatchObject({ code: "start-failed" });
    await vi.waitFor(() => fake.seen(), 5_000);
    await stopNgrokTunnel("artifact-share");
    await starting;
    await vi.waitFor(() => expect(processIsRunning(fake.seen().pid)).toBe(false), 5_000);
  });

  it("rejects a stop that did not end the program, holds the tunnel, and ends it on the next stop", async () => {
    const fake = await fakeNgrok();
    const tunnel = await _startNgrokTunnelForTest(fake.program, request);
    const { pid } = fake.seen();
    const signal = process.kill.bind(process);
    const failing = [
      vi.spyOn(ChildProcess.prototype, "kill").mockReturnValue(false),
      vi.spyOn(process, "kill").mockImplementation((target, name) => name === 0 ? signal(target, name) : true),
    ];
    await expect(tunnel.stop()).rejects.toThrow("still runs");
    for (const spy of failing) spy.mockRestore();
    expect(processIsRunning(pid)).toBe(true);
    await expect(_startNgrokTunnelForTest(fake.program, request)).rejects.toMatchObject({ code: "in-use" });
    await tunnel.stop();
    expect(await tunnel.stopped).toEqual({ reason: "stopped" });
    await vi.waitFor(() => expect(processIsRunning(pid)).toBe(false), 5_000);
  }, 60_000);

  it.each(["is open", "is still opening"])("ends with the quit of the app while it %s, and leaves another ngrok alone", async (stage) => {
    const other = await independentNgrok();
    onTestFinished(() => __resetManagedChildProcessesForTest());
    const fake = await fakeNgrok(stage === "is open" ? {} : { opens: false });
    const starting = _startNgrokTunnelForTest(fake.program, request).then(() => "opened", () => "ended");
    await vi.waitFor(() => fake.seen(), 15_000);
    if (stage === "is open") expect(await starting).toBe("opened");
    const stopping = stopNgrokTunnel("artifact-share");
    await forceKillAndDrainManagedChildProcesses("test quit", 10_000);
    await vi.waitFor(() => expect(processIsRunning(fake.seen().pid)).toBe(false), 5_000);
    await Promise.all([starting, stopping]);
    expect(processIsRunning(other)).toBe(true);
    await expect(_startNgrokTunnelForTest(fake.program, request)).rejects.toMatchObject({ code: "start-failed" });
  }, 60_000);

  it("ends when the app is killed, and leaves another ngrok alone", async () => {
    const other = await independentNgrok();
    const fake = await fakeNgrok();
    const host = await hostWithTunnel(fake.program);
    const { pid } = fake.seen();
    expect(processIsRunning(pid)).toBe(true);
    host.kill("SIGKILL");
    await vi.waitFor(() => expect(processIsRunning(pid)).toBe(false), 15_000);
    expect(processIsRunning(other)).toBe(true);
  }, 120_000);

  it.skipIf(process.platform === "win32")("takes ngrok's own children with it when the app is killed, also one that ignores SIGTERM", async () => {
    const directory = mkdtempSync(join(tmpdir(), "ngrok-family-"));
    onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
    const pidsPath = join(directory, "pids");
    const family = `
      sleep 300 & plain=$!
      (trap '' TERM; exec sleep 300) & stubborn=$!
      echo "$$ $plain $stubborn" > "$1"
      printf '{"msg":"started tunnel","addr":{"Host":"%s"},"url":"${FAKE_PUBLIC_URL}"}\\n' "$3"
      wait`;
    const host = await hostWithTunnel({ executable: "/bin/sh", leadingArgs: ["-c", family, "ngrok", pidsPath], startTimeoutMs: 15_000 });
    const pids = readFileSync(pidsPath, "utf8").trim().split(" ").map(Number);
    expect(pids.map(processIsRunning)).toEqual([true, true, true]);
    await delay(1_000);
    expect(pids.map(processIsRunning)).toEqual([true, true, true]);
    host.kill("SIGKILL");
    await vi.waitFor(() => expect(pids.map(processIsRunning)).toEqual([false, false, false]), 10_000);
  }, 120_000);

  it("gives ngrok none of the app's own keys, and its own sign-in the way it looks for it", async () => {
    vi.stubEnv("OPENROUTER_API_KEY", "made-up-provider-key");
    vi.stubEnv("AVE_HOME", "made-up-home");
    const fake = await fakeNgrok();
    await _startNgrokTunnelForTest(fake.program, request);
    const names = fake.seen().environmentNames.map((name) => name.toUpperCase());
    expect(names.filter((name) => /API_KEY|^AVE_|TOKEN/u.test(name))).toEqual([]);
    expect(names).toContain(process.platform === "win32" ? "LOCALAPPDATA" : "HOME");
  });
});
