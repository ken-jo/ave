import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMxcProbeDirectory, scheduleMxcProbeDirectorySweep, sweepMxcProbeDirectories } from "../mxc-probe-directory.js";

const DAY_MS = 24 * 60 * 60 * 1_000;

describe("container check folders", () => {
  let root: string;
  let endedPid: number;
  const make = (name: string): string => {
    const path = join(root, name);
    mkdirSync(path);
    return path;
  };

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "probe-sweep-"));
    endedPid = spawnSync(process.execPath, ["-e", ""], { env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" } }).pid;
  });
  afterEach(() => { rmSync(root, { recursive: true, force: true }); });

  it("carry the process id of their owner", async () => {
    const path = await createMxcProbeDirectory();
    expect(basename(path)).toMatch(new RegExp(`^ave-mxc-probe-${process.pid}-[A-Za-z0-9]{6}$`));
    rmSync(path, { recursive: true });
  });

  it("removes the folder of an ended process with its content and keeps that of a running one", async () => {
    const left = make(`ave-mxc-probe-${endedPid}-aB3dE6`);
    // What a container leaves in its LOCALAPPDATA.
    mkdirSync(join(left, "Packages", "sandbox.0123abcd", "AC"), { recursive: true });
    make(`ave-mxc-probe-${process.pid}-aB3dE6`);
    expect(await sweepMxcProbeDirectories(root)).toBe(1);
    expect(readdirSync(root)).toEqual([`ave-mxc-probe-${process.pid}-aB3dE6`]);
  });

  it("cleans up a few seconds after it was scheduled, not at once", async () => {
    vi.stubEnv("TEMP", root);
    vi.stubEnv("TMPDIR", root);
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    try {
      const left = make(`ave-mxc-probe-${endedPid}-aB3dE6`);
      scheduleMxcProbeDirectorySweep();
      vi.advanceTimersByTime(4_000);
      expect(vi.getTimerCount()).toBe(1);
      expect(existsSync(left)).toBe(true);
      vi.advanceTimersByTime(2_000);
      vi.useRealTimers();
      await vi.waitFor(() => expect(existsSync(left)).toBe(false));
    } finally {
      vi.useRealTimers();
      vi.unstubAllEnvs();
    }
  });

  it("removes a folder without an owner only after a day", async () => {
    make("ave-mxc-probe-aB3dE6");
    expect(await sweepMxcProbeDirectories(root, Date.now() + DAY_MS / 2)).toBe(0);
    expect(await sweepMxcProbeDirectories(root, Date.now() + DAY_MS + 60_000)).toBe(1);
    expect(readdirSync(root)).toEqual([]);
  });

  it("leaves every other name and a file of the same name alone", async () => {
    const names = ["ave-mxc-probe-", "ave-mxc-probe-aB3dE", "ave-mxc-probe-aB3dE67", "ave-mxc-probe-aB3dE6.bak", "ave-mxc-probe-0-aB3dE6",
      `ave-mxc-probe-${endedPid}-x-aB3dE6`, "my-ave-mxc-probe-aB3dE6", "ave-scratch-aB3dE6"];
    for (const name of names) make(name);
    const file = `ave-mxc-probe-${endedPid}-fIle00`;
    writeFileSync(join(root, file), "x");
    expect(await sweepMxcProbeDirectories(root, Date.now() + 2 * DAY_MS)).toBe(0);
    expect(readdirSync(root).sort()).toEqual([...names, file].sort());
  });

  it("follows no link, neither as the folder nor inside it", async () => {
    const outside = make("outside");
    writeFileSync(join(outside, "kept"), "x");
    symlinkSync(outside, join(root, `ave-mxc-probe-${endedPid}-lInk00`), "junction");
    const left = make(`ave-mxc-probe-${endedPid}-aB3dE6`);
    symlinkSync(outside, join(left, "inner"), "junction");
    expect(await sweepMxcProbeDirectories(root)).toBe(1);
    expect(existsSync(left)).toBe(false);
    expect(existsSync(join(root, `ave-mxc-probe-${endedPid}-lInk00`))).toBe(true);
    expect(readdirSync(outside)).toEqual(["kept"]);
  });

  it.runIf(process.platform === "win32")("keeps a folder another process still works in, until that one ends", async () => {
    const held = make(`ave-mxc-probe-${endedPid}-hEld00`);
    const holder = spawn(process.execPath, ["-e", "process.stdout.write('in'); setInterval(() => {}, 1000)"],
      { cwd: held, env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" }, stdio: ["ignore", "pipe", "ignore"] });
    const ended = once(holder, "exit");
    try {
      await once(holder.stdout, "data");
      expect(await sweepMxcProbeDirectories(root)).toBe(0);
      expect(existsSync(held)).toBe(true);
    } finally {
      holder.kill();
      await ended;
    }
    expect(await sweepMxcProbeDirectories(root)).toBe(1);
  });
});
