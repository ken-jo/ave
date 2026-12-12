import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type * as Ffi from "koffi";
import { describe, expect, it } from "vitest";
import { awaitSacrificialHostReady, spawnSacrificialHost, stopSacrificialHost, waitForFixture } from "../../__tests__/support/sacrificial-host.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";

const HOST_SOURCE = `
import { spawn } from "node:child_process";
import { join, resolve } from "node:path";
import { configureHostResources } from "./src/main/host-resources.ts";
import { TOOL_TIMEOUT_POLICY } from "./src/shared/tool-timeout-policy.ts";
import { holdWindowsOwnedDirectory } from "./src/shared/verified-file-identity.ts";
import { holdWindowsDirectory } from "./src/shared/windows-path-facts.ts";

try {
  const [project, mode, node] = process.argv.slice(1);
  const parent = resolve(project, "..");
  const marker = join(parent, ".git");
  configureHostResources({ resourcePath: resolve("resources"), isPackaged: false });
  TOOL_TIMEOUT_POLICY.windowsHoldStopMs = 1000;
  const hold = await holdWindowsDirectory(project);
  if (!hold) throw new Error("Could not hold fixture working directory");
  const pins = [parent, marker, join(marker, "objects")].map(holdWindowsOwnedDirectory);
  if (pins.some(pin => !pin) || hold.keepJobPins?.(pins) !== true) {
    await hold.release();
    throw new Error("The job keeper did not retain the fixture pins");
  }
  const target = hold.command(node, [join(project, "heartbeat.cjs")]);
  // The fixture leaves shutdown to the outer job. The launcher's owner watcher would otherwise stop
  // the child independently on host death, before the order of the outer job's cleanup could be measured.
  const launcher = spawn(target.executable, target.args, {
    cwd: project, stdio: ["ignore", ...hold.stdio.slice(1)], windowsHide: true, detached: true,
  });
  const run = hold.bind(launcher);
  for (const pin of pins) pin.release();
  launcher.stdout.resume();
  launcher.stderr.resume();
  process.on("message", async message => {
    if (message === "stop" && mode === "unconfirmed stop") {
      const verdict = await run.stop();
      if (process.connected) process.send({ verdict });
    }
  });
  process.on("disconnect", () => { void hold.release(); });
  process.send({ ready: true });
} catch (error) {
  process.send({ failed: String(error) });
  process.disconnect();
}
`;

const HEARTBEAT_SOURCE = `
const { spawn } = require("node:child_process");
const { appendFileSync, writeFileSync } = require("node:fs");
if (process.argv[2] === "leaf") {
  writeFileSync("leaf.pid", String(process.pid));
  setInterval(() => appendFileSync("beat.txt", "."), 20);
} else {
  writeFileSync("root.pid", String(process.pid));
  spawn(process.execPath, [__filename, "leaf"], { stdio: "ignore", windowsHide: true });
}
setTimeout(() => process.exit(0), 30_000);
`;

interface ProcessIdentity {
  readonly ProcessId: number;
  readonly CommandLine: string;
}

function fixtureProcesses(filter: string): ProcessIdentity[] {
  const json = execFileSync("powershell.exe", ["-NoProfile", "-Command",
    `ConvertTo-Json -Compress -InputObject @(Get-CimInstance Win32_Process -Filter "${filter}" | Select-Object ProcessId, CommandLine)`,
  ], { encoding: "utf8", windowsHide: true });
  return JSON.parse(json) as ProcessIdentity[];
}

describe.runIf(process.platform === "win32")("native job directory pins", () => {
  it.each(["unconfirmed stop", "host death"] as const)("releases the marker pins after the child and descendant stop on %s", { timeout: 60_000 }, async mode => {
    const base = mkdtempSync(join(tmpdir(), "ave-job-pins-"));
    const project = join(base, "project");
    const marker = join(base, ".git");
    const objects = join(marker, "objects");
    const beat = join(project, "beat.txt");
    mkdirSync(objects, { recursive: true });
    mkdirSync(project);
    const script = join(project, "heartbeat.cjs");
    writeFileSync(script, HEARTBEAT_SOURCE);
    const node = process.env.AVE_TEST_NODE_EXEC_PATH;
    if (node === undefined) throw new Error("Run with test:vitest and a native Node executable");
    const require = createRequire(import.meta.url);
    const ffi: typeof Ffi = require("koffi");
    const kernel = ffi.load("kernel32.dll");
    const ntdll = ffi.load("ntdll.dll");
    const open = kernel.func("intptr_t __stdcall OpenProcess(uint32_t, int, uint32_t)");
    const wait = kernel.func("uint32_t __stdcall WaitForSingleObject(intptr_t, uint32_t)");
    const close = kernel.func("int __stdcall CloseHandle(intptr_t)");
    const suspend = ntdll.func("int32_t __stdcall NtSuspendProcess(intptr_t)");
    const resume = ntdll.func("int32_t __stdcall NtResumeProcess(intptr_t)");
    const handles: (number | bigint)[] = [];
    const openProcess = (pid: number, access: number): number | bigint => {
      const handle = open(access, 0, pid) as number | bigint;
      expect(Boolean(handle), `could not open fixture process ${pid}`).toBe(true);
      handles.push(handle);
      return handle;
    };
    const host = spawnSacrificialHost(HOST_SOURCE, [project, mode, node], { TSX_DISABLE_CACHE: "1" });
    let paused: number | bigint | undefined;
    let verdict: unknown;
    host.on("message", (message: { verdict?: unknown }) => { verdict ??= message.verdict; });
    const until = () => performance.now() + 10_000;
    const alive = (handle: number | bigint) => wait(handle, 0) === 258;
    try {
      await awaitSacrificialHostReady(host, 12_000);
      expect(host.pid).toBeGreaterThan(0);
      const [identity] = fixtureProcesses(`ProcessId=${host.pid}`);
      expect(identity?.CommandLine).toContain(project);
      expect(identity?.CommandLine).toContain(mode);
      const helpers = fixtureProcesses(`ParentProcessId=${host.pid} AND Name='ave-path-kind.exe'`).filter(row => row.CommandLine?.includes("--hold") && row.CommandLine.includes(project));
      expect(helpers).toHaveLength(1);
      const [keeper] = helpers;
      if (keeper === undefined) throw new Error("The fixture job keeper was not found");
      const helper = openProcess(keeper.ProcessId, 0x100800);
      const pid = (role: string) => waitForFixture(`${role} PID`, () => {
        try {
          const value = Number(readFileSync(join(project, `${role}.pid`), "utf8"));
          return Number.isInteger(value) && value > 0 ? value : undefined;
        } catch {
          return undefined;
        }
      }, until());
      const processes: (number | bigint)[] = [];
      for (const role of ["root", "leaf"]) {
        const id = await pid(role);
        expect(fixtureProcesses(`ProcessId=${id}`)[0]?.CommandLine).toContain(script);
        processes.push(openProcess(id, 0x100000));
      }
      // Hold the helper before it can terminate the job. The descendants must still be live but
      // neither directory may become movable, even with an unconfirmed launcher or a dead host.
      expect(suspend(helper)).toBe(0);
      paused = helper;
      await waitForFixture("descendant heartbeat", () => {
        try { return statSync(beat).size > 0 ? true : undefined; } catch { return undefined; }
      }, until());
      if (mode === "host death") {
        await stopSacrificialHost(host, until());
      } else {
        host.send("stop");
        await delay(1500); // Past the fixture launcher's unconfirmed-stop deadline.
      }
      const size = statSync(beat).size;
      await waitForFixture("descendant heartbeat during shutdown", () => statSync(beat).size > size ? true : undefined, until());
      expect(processes.every(alive)).toBe(true);
      expect(alive(helper)).toBe(true);
      expect(() => renameSync(objects, join(base, "objects-moved"))).toThrow();
      expect(() => renameSync(marker, join(base, "marker-moved"))).toThrow();

      expect(resume(helper)).toBe(0);
      paused = undefined;
      const movedObjects = join(base, "objects-moved");
      const movedMarker = join(base, "marker-moved");
      const moved = new Set<string>();
      let beatAtRelease: number | undefined;
      await waitForFixture("marker and objects pin release", () => {
        for (const [path, destination] of [[objects, movedObjects], [marker, movedMarker]] as const) {
          if (moved.has(path)) continue;
          try { renameSync(path, destination); } catch { continue; }
          beatAtRelease ??= statSync(beat).size;
          moved.add(path);
          // Keep the objects path available until its own pin can be tested.
          if (path === marker && !moved.has(objects)) renameSync(destination, path);
        }
        return moved.size === 2 ? true : undefined;
      }, until());
      // The job count drops as a process enters exit, a moment before its handle signals, so the
      // descendants must signal promptly and none may beat after the first pin came free.
      await waitForFixture("descendant exit", () => processes.every(handle => wait(handle, 0) === 0) ? true : undefined, performance.now() + 2000);
      await delay(100);
      expect(statSync(beat).size).toBe(beatAtRelease);
      if (mode === "unconfirmed stop") {
        expect(await waitForFixture("unconfirmed verdict", () => verdict, until())).toEqual({ kind: "unconfirmed" });
      }
    } finally {
      if (paused !== undefined) resume(paused);
      if (host.connected) host.disconnect();
      try {
        await waitForFixture("fixture host exit", () => host.exitCode !== null || host.signalCode !== null ? true : undefined, until());
      } finally {
        for (const handle of handles) close(handle);
        await cleanupTmpDir(base);
      }
    }
  });
});
