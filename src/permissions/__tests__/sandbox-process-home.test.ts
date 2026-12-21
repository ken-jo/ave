import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, win32 } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { appOwnedSandboxHomeRoot, ensureSandboxTempPrincipalDir } from "../os-sandbox.js";
import { sweepSandboxPrivateRoots } from "../../boot/steps/sandbox-init.js";
import { mxcRuntimeRootFloorPath, mxcSandboxHomesParent } from "../mxc-runtime-root.js";
import {
  _resolveHostOwnerMarkerForTest,
  createSandboxProcessHome,
  readSandboxHomeOwner,
  sandboxProcessHomesInUse,
  sandboxProcessProfileEnvironment,
} from "../sandbox-process-home.js";
import {
  runWithAgentObservationInvocation,
  runWithAgentObservationTurn,
  setAgentObservationSink,
  type AgentObservationSink,
} from "../../tools/agent-observation-context.js";

// The HOMEs are created under `<AVE_HOME>/sandbox/home` on macOS and Linux, so the real AVE_HOME is never the one these cases fill.
let aveHomeDir: string;
// Every directory a case creates belongs under the temp roots. A Windows profile built on a POSIX host names `\private\var\…\AppData\Local`, which `mkdirSync` there takes for ONE relative name and creates in the working directory — the checkout — so the working directory is held to its listing.
let cwdBefore: string[];
beforeEach(() => {
  cwdBefore = readdirSync(process.cwd()).sort();
  aveHomeDir = mkdtempSync(join(tmpdir(), "ave-process-home-"));
  vi.stubEnv("AVE_HOME", join(aveHomeDir, ".ave"));
});

afterEach(() => {
  setAgentObservationSink(undefined);
  vi.useRealTimers();
  vi.unstubAllEnvs();
  rmSync(aveHomeDir, { recursive: true, force: true });
  expect(readdirSync(process.cwd()).sort(), "a case created entries in the working directory").toEqual(cwdBefore);
});

describe("createSandboxProcessHome", () => {
  it("creates a unique private profile and removes it idempotently", async () => {
    const first = createSandboxProcessHome();
    const second = createSandboxProcessHome();
    try {
      expect(first.path).not.toBe(second.path);
      expect(first.env.HOME).toBe(first.path);
      expect(first.env.AVE_DOCUMENT_JOURNAL).toBe(join(first.path, "document-observation", "journal.jsonl"));
      expect(statSync(dirname(first.env.AVE_DOCUMENT_JOURNAL!)).isDirectory()).toBe(true);
      expect(existsSync(first.env.AVE_DOCUMENT_JOURNAL!)).toBe(false);
      expect(statSync(first.path).isDirectory()).toBe(true);
      if (process.platform !== "win32") {
        expect(statSync(first.path).mode & 0o777).toBe(0o700);
      }

      if (process.platform === "win32") {
        expect(first.env.USERPROFILE).toBe(first.path);
        expect(first.env.APPDATA).toContain(first.path);
        expect(first.env.LOCALAPPDATA).toContain(first.path);
        expect(first.env.HOMEDRIVE).toBeDefined();
        expect(first.env.HOMEPATH).toBeDefined();
      } else {
        expect(first.env.XDG_CONFIG_HOME).toContain(first.path);
        expect(first.env.XDG_DATA_HOME).toContain(first.path);
        expect(first.env.XDG_CACHE_HOME).toContain(first.path);
        expect(first.env.XDG_STATE_HOME).toContain(first.path);
      }

      writeFileSync(`${first.path}/.gitconfig`, "[test]\nvalue = isolated\n", "utf8");
    } finally {
      first.cleanup();
      await first.cleanup({ waitForRemoval: true });
      await second.cleanup();
    }

    expect(existsSync(first.path)).toBe(false);
    expect(existsSync(second.path)).toBe(false);
  });

  it("keeps HOME preparation unobserved until an agent invocation is admitted", async () => {
    const poll = vi.fn();
    const finish = vi.fn(async () => {});
    const sink: AgentObservationSink = {
      openJournal: vi.fn(() => ({ poll, finish, dispose: () => {} })),
      beforeMutation: async () => async () => {},
      finishInvocation: async () => {},
      revokeInvocation: () => {},
      finishTurn: () => {},
    };
    setAgentObservationSink(sink);
    const home = createSandboxProcessHome();
    try {
      expect(sink.openJournal).not.toHaveBeenCalled();
      await runWithAgentObservationTurn({ sessionId: "home-session", turnId: "home-turn" }, () =>
        runWithAgentObservationInvocation({ sessionId: "home-session", toolUseId: "home-tool", commandRoute: undefined }, async () => {
          expect(sink.openJournal).toHaveBeenCalledExactlyOnceWith({
            sessionId: "home-session", turnId: "home-turn", toolUseId: "home-tool",
          }, home.path);
          await home.cleanup();
          expect(finish).toHaveBeenCalledTimes(1);
          expect(poll).not.toHaveBeenCalled();
          expect(existsSync(home.path)).toBe(false);
        }, home.path),
      );
    } finally { home.cleanup(); }
  });

  it("drains an admitted HOME journal before removing the directory", async () => {
    const order: string[] = [];
    const sink: AgentObservationSink = {
      openJournal: vi.fn((_identity: unknown, homePath: string) => ({
        poll: () => { order.push("poll"); },
        finish: async () => {
          expect(readFileSync(join(homePath, "document-observation", "journal.jsonl"), "utf8"))
            .toBe("bounded journal contents\n");
          order.push("finish");
        },
        dispose: () => {},
      })),
      beforeMutation: async () => async () => {},
      finishInvocation: async () => {},
      revokeInvocation: () => {},
      finishTurn: () => {},
    };
    setAgentObservationSink(sink);
    await runWithAgentObservationTurn({ sessionId: "home-session", turnId: "home-turn" }, () =>
      runWithAgentObservationInvocation({ sessionId: "home-session", toolUseId: "home-tool", commandRoute: undefined }, async () => {
        const home = createSandboxProcessHome(process.platform, (path, options) => {
          order.push("remove");
          rmSync(path, options);
        });
        expect(sink.openJournal).toHaveBeenCalledExactlyOnceWith({
          sessionId: "home-session", turnId: "home-turn", toolUseId: "home-tool",
        }, home.path);
        writeFileSync(home.env.AVE_DOCUMENT_JOURNAL!, "bounded journal contents\n");
        home.cleanup();
        home.cleanup();
        expect(order).toEqual(["finish", "remove"]);
      }),
    );
  });

  it("settles cleanup and reports a journal finish that throws synchronously", async () => {
    const failure = new Error("journal finish failed");
    const order: string[] = [];
    const leases: Array<{ finish(): Promise<void> }> = [];
    const sink: AgentObservationSink = {
      openJournal: vi.fn(() => {
        const lease = { poll: () => {}, finish: (): Promise<void> => { order.push("finish"); throw failure; }, dispose: () => {} };
        leases.push(lease);
        return lease;
      }),
      beforeMutation: async () => async () => {},
      // Mirrors DocumentObservationRuntime: the owner re-calls each lease's finish.
      finishInvocation: async () => { for (const lease of leases) await lease.finish(); },
      revokeInvocation: () => {},
      finishTurn: () => {},
    };
    setAgentObservationSink(sink);
    let homePath = "";
    let cleanupThrew: unknown;
    const invocation = runWithAgentObservationTurn({ sessionId: "home-session", turnId: "home-turn" }, () =>
      runWithAgentObservationInvocation({ sessionId: "home-session", toolUseId: "home-tool", commandRoute: undefined }, async () => {
        const home = createSandboxProcessHome(process.platform, (path, options) => {
          order.push("remove");
          rmSync(path, options);
        });
        homePath = home.path;
        try { home.cleanup(); } catch (error) { cleanupThrew = error; }
      }),
    );
    await expect(invocation).rejects.toBe(failure);
    expect(cleanupThrew).toBeUndefined();
    expect(order).toEqual(["finish", "remove", "finish"]);
    expect(existsSync(homePath)).toBe(false);
  });

  it("removes a newly created HOME when observation admission fails", async () => {
    const originalHomes = [...sandboxProcessHomesInUse()];
    const createdHomes: string[] = [];
    const failure = new Error("Observation journal limit exceeded.");
    const sink: AgentObservationSink = {
      openJournal: vi.fn((_identity, path) => { createdHomes.push(path); throw failure; }),
      beforeMutation: async () => async () => {},
      finishInvocation: async () => {},
      revokeInvocation: () => {},
      finishTurn: () => {},
    };
    setAgentObservationSink(sink);
    await runWithAgentObservationTurn({ sessionId: "home-session", turnId: "home-turn" }, () =>
      runWithAgentObservationInvocation({ sessionId: "home-session", toolUseId: "home-tool", commandRoute: undefined }, async () => {
        for (let attempt = 0; attempt < 2; attempt += 1) {
          expect(() => createSandboxProcessHome()).toThrow(failure);
        }
      }),
    );
    expect(createdHomes).toHaveLength(2);
    for (const path of createdHomes) expect(existsSync(path)).toBe(false);
    expect([...sandboxProcessHomesInUse()]).toEqual(originalHomes);
  });

  it.skipIf(process.platform === "win32")(
    "creates each HOME under the app-owned root the read floor denies, and tracks it until removed",
    async () => {
      const home = createSandboxProcessHome();
      try {
        expect(dirname(home.path)).toBe(realpathSync(appOwnedSandboxHomeRoot()));
        expect(statSync(appOwnedSandboxHomeRoot()).mode & 0o777).toBe(0o700);
        expect(sandboxProcessHomesInUse().has(home.path)).toBe(true);
      } finally {
        await home.cleanup();
      }
      expect(sandboxProcessHomesInUse().has(home.path)).toBe(false);
    },
  );

  it.skipIf(process.platform === "win32")(
    "the boot sweep removes a HOME left by an earlier run and keeps one this process made",
    async () => {
      const live = createSandboxProcessHome();
      const { dir: liveTemp } = ensureSandboxTempPrincipalDir({ kind: "plugin", id: "home-sweep" });
      try {
        writeFileSync(join(live.path, "kept"), "kept");
        const stale = join(appOwnedSandboxHomeRoot(), "ave-sandbox-home-stale");
        mkdirSync(join(stale, "config"), { recursive: true, mode: 0o700 });
        await sweepSandboxPrivateRoots();
        expect(existsSync(stale)).toBe(false);
        expect(readdirSync(live.path)).toContain("kept");
        expect(existsSync(liveTemp)).toBe(true);
      } finally {
        await live.cleanup();
      }
    },
  );

  // Windows only: the profile's paths are Windows paths (`win32.join`), which only a Windows host creates where they name.
  it.runIf(process.platform === "win32")("creates the Windows HOME and its temp directory under the container runtime root, outside the host temp directory", async () => {
    const home = createSandboxProcessHome("win32");
    try {
      expect(dirname(home.path)).toBe(realpathSync.native(mxcSandboxHomesParent()));
      expect(dirname(home.path)).toBe(join(realpathSync.native(mxcRuntimeRootFloorPath()), "homes"));
      const temp = realpathSync.native(tmpdir()).toLowerCase();
      for (const path of [home.path, home.env.TEMP ?? "", home.env.TMP ?? ""]) {
        expect(path.toLowerCase().startsWith(`${home.path.toLowerCase()}`), path).toBe(true);
        expect(path.toLowerCase().startsWith(`${temp}\\`), path).toBe(false);
      }
      expect(readdirSync(join(home.path, ".ave"))).toEqual([]);
      expect(existsSync(join(home.path, ".agents"))).toBe(false);
      expect(existsSync(appOwnedSandboxHomeRoot())).toBe(false);
    } finally {
      await home.cleanup();
    }
  });

  it.runIf(process.platform === "win32")("marks a Windows HOME with a sibling owner marker and removes it on cleanup", async () => {
    const startTime = "133000000000000000";
    const probe = vi.fn(async (pids: readonly number[]) =>
      new Map(pids.map((pid) => [pid, { running: true, startTime } as const])));
    const first = createSandboxProcessHome("win32", rmSync, probe);
    let second: ReturnType<typeof createSandboxProcessHome> | undefined;
    try {
      await _resolveHostOwnerMarkerForTest(probe);
      expect(await readSandboxHomeOwner(first.path)).toEqual({ pid: process.pid, startTime });
      expect(existsSync(join(first.path, ".owner"))).toBe(false);
      // Known start time: the marker exists before the HOME is returned.
      second = createSandboxProcessHome("win32", rmSync, probe);
      expect(readFileSync(`${second.path}.owner`, "utf8")).toBe(JSON.stringify({ pid: process.pid, startTime }));
      expect(probe).toHaveBeenCalledTimes(1);
    } finally {
      await first.cleanup();
      await second?.cleanup();
    }
    expect(existsSync(`${first.path}.owner`)).toBe(false);
    expect(existsSync(`${second!.path}.owner`)).toBe(false);
  });

  it.runIf(process.platform === "win32")("leaves a tree-owned HOME unmarked for the boot sweep", async () => {
    const home = createSandboxProcessHome("win32", undefined, null);
    try {
      expect(await readSandboxHomeOwner(home.path)).toBeNull();
    } finally {
      await home.cleanup();
    }
    expect(existsSync(home.path)).toBe(false);
  });

  it.runIf(process.platform === "win32")("leaves a Windows HOME unmarked when the host start time is unknown, and retries after a backoff", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-01-01T00:00:00Z") });
    const probe = vi.fn(async (pids: readonly number[]) =>
      new Map(pids.map((pid) => [pid, { running: true, startTime: null } as const])));
    const first = createSandboxProcessHome("win32", rmSync, probe);
    try {
      expect(await _resolveHostOwnerMarkerForTest(probe)).toBeNull();
      expect(existsSync(`${first.path}.owner`)).toBe(false);
      await createSandboxProcessHome("win32", rmSync, probe).cleanup();
      expect(probe).toHaveBeenCalledTimes(1);
      vi.setSystemTime(new Date("2026-01-01T00:01:01Z"));
      await createSandboxProcessHome("win32", rmSync, probe).cleanup();
      expect(probe).toHaveBeenCalledTimes(2);
    } finally {
      await first.cleanup();
    }
  });

  it.skipIf(process.platform === "win32")("refuses a HOME root that is a link, and creates nothing behind it", () => {
    const outside = mkdtempSync(join(aveHomeDir, "outside-"));
    mkdirSync(dirname(appOwnedSandboxHomeRoot()), { recursive: true });
    symlinkSync(outside, appOwnedSandboxHomeRoot());
    expect(() => createSandboxProcessHome()).toThrow(/not a directory the host created/);
    expect(lstatSync(appOwnedSandboxHomeRoot()).isSymbolicLink()).toBe(true);
    expect(readdirSync(outside)).toEqual([]);
  });

  // A Windows profile on a POSIX host joins `AppData\Local` onto a POSIX temp root, which this kernel would create as one relative name in the working directory. The case runs from a disposable working directory, so a regression leaves those names there instead of in the checkout.
  it.skipIf(process.platform === "win32")("refuses a Windows profile on a POSIX host and leaves neither the HOME nor a working-directory entry", () => {
    const parent = realpathSync.native(mkdtempSync(join(aveHomeDir, "windows-temp-")));
    const workingDirectory = realpathSync.native(mkdtempSync(join(aveHomeDir, "cwd-")));
    vi.stubEnv("TMPDIR", parent);
    const probe = vi.fn(async () => new Map());
    const previousCwd = process.cwd();
    process.chdir(workingDirectory);
    try {
      expect(() => createSandboxProcessHome("win32", rmSync, probe)).toThrow(/not an absolute path on this host: \\.*AppData/);
      expect(readdirSync(parent)).toEqual([]);
      expect(readdirSync(workingDirectory)).toEqual([]);
    } finally {
      process.chdir(previousCwd);
    }
  });

  it("overrides the Windows HOME drive pair for a non-drive temp path", () => {
    const path = "\\\\server\\temp\\ave-sandbox-home-test";
    const env = sandboxProcessProfileEnvironment(path, "win32");
    expect(env.HOMEDRIVE).toBe("");
    expect(env.HOMEPATH).toBe(path);
  });

  it("keeps the owner marker and live registration until asynchronous HOME removal finishes", async () => {
    // Exercise the real owner protocol with native directory separators on every host.
    const paths = process.platform === "win32" ? undefined : vi.spyOn(win32, "join").mockImplementation(join);
    const probe = async () => new Map([[process.pid, { running: true, startTime: "123" } as const]]);
    await _resolveHostOwnerMarkerForTest(probe);
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    const remove = vi.fn(async (path: string, options: Parameters<typeof rmSync>[1]) => {
      await pending;
      rmSync(path, options);
    });
    try {
      const home = createSandboxProcessHome("win32", remove, probe);
      const marker = `${home.path}.owner`;
      const finished = vi.fn();
      const cleanup = Promise.resolve(home.cleanup({ waitForRemoval: true })).then(finished);
      home.cleanup();
      try {
        await Promise.resolve();
        expect(existsSync(home.path)).toBe(true);
        expect(existsSync(marker)).toBe(true);
        expect(sandboxProcessHomesInUse().has(home.path)).toBe(true);
        expect(finished).not.toHaveBeenCalled();
        expect(remove).toHaveBeenCalledOnce();
      } finally {
        release();
        await cleanup;
      }
      expect(existsSync(home.path)).toBe(false);
      expect(existsSync(marker)).toBe(false);
      expect(sandboxProcessHomesInUse().has(home.path)).toBe(false);
    } finally {
      paths?.mockRestore();
    }
  });

  it("keeps cleanup retryable until the profile is actually absent", () => {
    let attempts = 0;
    const profile = createSandboxProcessHome(process.platform, (path, options) => {
      attempts += 1;
      if (attempts === 1) {
        const err = new Error("locked") as NodeJS.ErrnoException;
        err.code = "EPERM";
        throw err;
      }
      rmSync(path, options);
    });
    profile.cleanup();
    expect(existsSync(profile.path)).toBe(true);
    profile.cleanup();
    expect(attempts).toBe(2);
    expect(existsSync(profile.path)).toBe(false);
  });

  it("automatically retries a transient cleanup failure", () => {
    vi.useFakeTimers();
    let attempts = 0;
    const profile = createSandboxProcessHome(process.platform, (path, options) => {
      attempts += 1;
      if (attempts === 1) {
        const err = new Error("busy") as NodeJS.ErrnoException;
        err.code = "EBUSY";
        throw err;
      }
      rmSync(path, options);
    });

    profile.cleanup();
    expect(existsSync(profile.path)).toBe(true);
    vi.advanceTimersByTime(50);
    expect(attempts).toBe(2);
    expect(existsSync(profile.path)).toBe(false);
  });

  it("keeps awaited cleanup pending until retry removes the profile", async () => {
    vi.useFakeTimers();
    const remove = vi.fn<typeof rmSync>()
      .mockImplementationOnce(() => { throw new Error("Profile is busy"); })
      .mockImplementation(rmSync);
    const profile = createSandboxProcessHome("linux", remove);
    const complete = vi.fn();
    try {
      const cleanup = Promise.resolve(profile.cleanup({ waitForRemoval: true })).then(complete);
      await Promise.resolve();
      expect(existsSync(profile.path)).toBe(true);
      expect(complete).not.toHaveBeenCalled();
      await vi.runAllTimersAsync();
      await cleanup;
      expect(remove).toHaveBeenCalledTimes(2);
      expect(existsSync(profile.path)).toBe(false);
    } finally {
      profile.cleanup();
    }
  });

  it("rejects awaited cleanup if the profile remains after the retry budget", async () => {
    vi.useFakeTimers();
    const remove = vi.fn<typeof rmSync>().mockImplementation(() => { throw new Error("Profile is busy"); });
    const profile = createSandboxProcessHome("linux", remove);
    try {
      const outcome = expect(profile.cleanup({ waitForRemoval: true })).rejects.toThrow("Sandbox process HOME removal failed");
      await vi.runAllTimersAsync();
      await outcome;
      expect(remove).toHaveBeenCalledTimes(4);
      expect(existsSync(profile.path)).toBe(true);
    } finally {
      remove.mockImplementation(rmSync);
      profile.cleanup();
    }
  });
});
