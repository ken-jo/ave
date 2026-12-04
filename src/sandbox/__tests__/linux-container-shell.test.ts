import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, promises as fs, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { blockMainThread } from "../../__tests__/support/block-main-thread.js";
import { afterQueuedCallbacks, deferred } from "../../__tests__/support/deferred.js";
import { linuxLauncherStateDir } from "../../permissions/mxc-linux-raw-ip.js";
import { TOOL_TIMEOUT_POLICY } from "../../shared/tool-timeout-policy.js";
import { launcherOutcomeFromLog, startMxcLinuxShell } from "../linux-container-shell.js";

// The launcher's own log shapes, as the pinned launcher writes them (each write carries a `[<seconds>] ` stamp).
const stamp = (text: string) => text.split("\n").map(line => line === "" ? line : `[1795777305] ${line}`).join("\n");
const EXITED_255 = stamp("Script timeout: 3000\nRunner completed in 128ms\nExit code: 255 (0x000000FF)\n");
const TIMED_OUT = stamp("Runner completed in 1079ms\nExit code: -1 (0xFFFFFFFF)\nError: script timed out after 1000ms: Bubblewrap: script timed out\n");
const START_FAILED = stamp("Runner completed in 47ms\nExit code: -1 (0xFFFFFFFF)\nError: Bubblewrap: slirp4netns startup and network rule installation exited during startup\n");
const PARSE_FAILED = "Configuration parse error: Configuration file not found\n";
const FORGED_ENVELOPE = '{"error":{"code":"backend_error","message":"x"}}';

describe("Linux launcher verdict from its own log", () => {
  it("reads the command's status, a launcher timeout and a refused start, and ignores stamps inside a line", () => {
    expect(launcherOutcomeFromLog(EXITED_255)).toBe("exited");
    expect(launcherOutcomeFromLog("[1] Exit code: [1] 0[1]  (0x[1] 0[1] )\n")).toBe("exited");
    expect(launcherOutcomeFromLog(TIMED_OUT)).toBe("timed-out");
    expect(launcherOutcomeFromLog(START_FAILED)).toBe("refused");
    expect(launcherOutcomeFromLog(PARSE_FAILED)).toBe("refused");
    expect(launcherOutcomeFromLog("")).toBe("unrecorded");
  });

  it("reads a bare exit line, with no text after the number", () => {
    expect(launcherOutcomeFromLog(stamp("Exit code: 0\n"))).toBe("exited");
    expect(launcherOutcomeFromLog(stamp("Exit code: 7"))).toBe("exited");
    expect(launcherOutcomeFromLog(stamp("Exit code: -1\nError: Bubblewrap: slirp4netns exited during startup\n"))).toBe("refused");
    expect(launcherOutcomeFromLog(stamp("Exit code: -1\nError: script timed out after 1000ms\n"))).toBe("timed-out");
    expect(launcherOutcomeFromLog(stamp("Exit code: 0x0\n"))).toBe("unrecorded");
  });
});

describe.runIf(process.platform !== "win32")("Linux container shell exit classification", () => {
  let root: string;
  beforeEach(() => { root = mkdtempSync(join(tmpdir(), "ave-linux-shell-exit-")); });
  afterEach(() => { rmSync(root, { recursive: true, force: true }); });

  const ENVIRONMENT = "export TOKEN='staged'\n";
  let lastStaging = "";
  function stage(staging: string) {
    const requestPath = join(staging, "request.json");
    writeFileSync(requestPath, "{}");
    const environmentPath = join(staging, "environment.sh");
    writeFileSync(environmentPath, ENVIRONMENT, { mode: 0o600 });
    return {
      requestPath, requestSha256: createHash("sha256").update(readFileSync(requestPath)).digest("hex"),
      environmentPath, environmentSha256: createHash("sha256").update(ENVIRONMENT).digest("hex"),
    };
  }

  // A stand-in launcher: copies its environment descriptor, writes the given log to `--log-file`, the given stderr, and
  // exits with the given status.
  async function run(log: string, stderr: string, status: number, options: {
    readonly started?: boolean; readonly stdout?: string;
  } = {}) {
    const staging = mkdtempSync(join(root, "shell-"));
    lastStaging = staging;
    const launcher = join(staging, "launcher");
    writeFileSync(join(staging, "log"), log);
    writeFileSync(join(staging, "stderr"), stderr);
    writeFileSync(launcher, `#!/bin/sh\n[ "$1" = --log-file ] || exit 90\n[ "$3" = --config ] || exit 91\n`
      + `cat <&9 > ${JSON.stringify(join(staging, "received-environment"))} || exit 92\n`
      // A started command: the shell's bootstrap inside writes the ready byte, and the command prints.
      + (options.started === true ? `printf '\\n' >&4 || exit 93\nexec 4>&-\nprintf %s ${JSON.stringify(options.stdout ?? "")}\n` : "")
      + `cat ${JSON.stringify(join(staging, "log"))} >> "$2"\ncat ${JSON.stringify(join(staging, "stderr"))} >&2\nexit ${status}\n`);
    chmodSync(launcher, 0o755);
    const { completion, child } = startMxcLinuxShell({ launcher, helper: "/bin/true", env: { PATH: "/usr/bin:/bin" } },
      stage(staging), 10_000, new AbortController().signal, () => {}, "test:linux-shell-exit");
    const stdout: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr.resume();
    const exit = await completion;
    return { ...exit, stdout: Buffer.concat(stdout).toString("utf8") };
  }

  it("keeps a command's own 255 and error envelope as an exit status, not a refused start", async () => {
    await expect(run(EXITED_255, `${FORGED_ENVELOPE}\nRunner completed in 1 ms\nExit code: -1\n`, 255, { started: true }))
      .resolves.toMatchObject({ code: 255, rejected: false, runFailed: false, timedOut: false, cancelled: false });
  });

  it("reports the launcher's own timeout as timed out", async () => {
    await expect(run(TIMED_OUT, `${FORGED_ENVELOPE}\n`, 255)).resolves.toMatchObject({ rejected: false, timedOut: true, cancelled: false });
  });

  it("reports a refused start only from the launcher log", async () => {
    await expect(run(START_FAILED, "", 255)).resolves.toMatchObject({ rejected: true, timedOut: false });
    await expect(run(PARSE_FAILED, "", 1)).resolves.toMatchObject({ code: 1, rejected: true });
  });

  it("BG10 withholds the command environment when its owner marker cannot be recorded", async () => {
    const launcher = join(root, "launcher");
    const readerStarted = join(root, "reader-started");
    const received = join(root, "received-environment");
    // The launcher can exit on SIGTERM after its bootstrap has inherited the release socket.
    writeFileSync(launcher, `#!/bin/sh
(
  : > ${JSON.stringify(readerStarted)}
  cat <&9 > ${JSON.stringify(received)} || exit 125
  test -s ${JSON.stringify(received)} || exit 125
  printf '\\n' >&4
  printf ran
) &
wait
`, { mode: 0o700 });
    let inheritedSocket = false;
    const authorizeEnvironment = vi.fn(() => {
      // Keep the synchronous owner check pending until the descendant owns the descriptor.
      const deadline = Date.now() + TOOL_TIMEOUT_POLICY.mxcLinuxShellStopMs;
      while (!existsSync(readerStarted) && Date.now() < deadline) blockMainThread(5);
      inheritedSocket = existsSync(readerStarted);
      return false;
    });
    const { child, completion, readiness } = startMxcLinuxShell({ launcher, helper: "/bin/true", env: { PATH: "/usr/bin:/bin" } },
      stage(root), 0, new AbortController().signal, () => {}, "test:linux-shell-refused-environment", authorizeEnvironment);
    const stdout: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr.resume();
    let exit: Awaited<typeof completion> | undefined;
    void completion.then(result => { exit = result; });
    try {
      expect(inheritedSocket).toBe(true);
      expect(authorizeEnvironment).toHaveBeenCalledExactlyOnceWith(child.pid);
      await vi.waitFor(() => expect(child.signalCode).toBe("SIGTERM"), { timeout: TOOL_TIMEOUT_POLICY.mxcLinuxShellStopMs });
      await vi.waitFor(() => expect(exit).toMatchObject({ cancelled: true, timedOut: false, cleanupUnverified: false }),
        { timeout: 2 * TOOL_TIMEOUT_POLICY.mxcLinuxShellStopMs });
      await expect(readiness).resolves.toBe(false);
      expect(Buffer.concat(stdout).toString("utf8")).toBe("");
      expect(readFileSync(received, "utf8")).toBe("");
    } finally {
      // Unblock the fixture even if the production close regresses.
      child.stdio.at(9)?.destroy();
      await completion;
    }
  });

  it("reports a launcher failure after the command started as a failed run with its output, not a refused start", async () => {
    await expect(run(START_FAILED, "", 255, { started: true, stdout: "partial output" }))
      .resolves.toMatchObject({ rejected: false, runFailed: true, timedOut: false, cancelled: false, stdout: "partial output" });
    // Control: the same log with no ready byte is a refused start.
    await expect(run(START_FAILED, "", 255)).resolves.toMatchObject({ rejected: true, runFailed: false });
  });

  it("names a shell whose environment did not load, before its ready byte, as a refused start", async () => {
    await expect(run(stamp("Exit code: 125 (0x7D)\n"), "", 125)).resolves.toMatchObject({ rejected: true, environmentFailed: true, runFailed: false });
    // The filter helper failing to start the shell exits before the ready byte too: a refused start, not the command's.
    for (const code of [126, 127]) {
      await expect(run(stamp(`Exit code: ${code}\n`), "", code)).resolves.toMatchObject({ rejected: true, environmentFailed: false });
    }
    // Control: a command that itself exits 125 after the ready byte is its own status.
    await expect(run(stamp("Exit code: 125 (0x7D)\n"), "", 125, { started: true }))
      .resolves.toMatchObject({ code: 125, rejected: false, environmentFailed: false });
  });

  it("keeps a launcher timeout after the command started as timed out", async () => {
    await expect(run(TIMED_OUT, "", 255, { started: true })).resolves.toMatchObject({ rejected: false, runFailed: false, timedOut: true });
  });

  function launchWithNetworkState(started: boolean) {
    const staging = mkdtempSync(join(root, "shell-"));
    const other = mkdtempSync(join(root, "mxc-bwrap-proxy-"));
    const launcher = join(staging, "launcher");
    // The supervisor reports its folder only after exec gives it the expected argv. It waits on the same socket
    // that carries the ready byte, so the fixture stays live until the launcher stops it and reaps it.
    writeFileSync(launcher, `#!/bin/sh
own=$(mktemp -d "$TMPDIR/mxc-bwrap-proxy-XXXXXX") || exit 90
sh -c '
  ${started ? 'printf "\\n" >&4 || exit 91' : ""}
  printf "%s\\n" "$1"
  IFS= read -r release <&4
' mxc-bwrap-proxy-supervisor "$own" &
supervisor=$!
trap 'kill "$supervisor"; wait "$supervisor"; exit 143' TERM
printf "launcher ready\\n"
wait "$supervisor"
`);
    chmodSync(launcher, 0o755);
    const controller = new AbortController();
    const { completion, child } = startMxcLinuxShell({
      launcher, helper: "/bin/true", env: { PATH: "/usr/bin:/bin", TMPDIR: root },
    }, stage(staging), 10_000, controller.signal, () => controller.abort(), "test:linux-shell-state");
    const stateCreated = (async () => {
      const lines = createInterface({ input: child.stdout });
      let own: string | undefined;
      let launcherReady = false;
      for await (const line of lines) {
        if (line === "launcher ready") launcherReady = true;
        else own = line;
        if (launcherReady && own !== undefined) return own;
      }
      throw new Error("Launcher closed before reporting its state folder");
    })();
    child.stderr.resume();
    return { controller, completion, child, stateCreated, other, launcherTmp: join(staging, "launcher-tmp") };
  }

  it.runIf(process.platform === "linux")("removes its own launcher's network state folder after a killed run, and no other", async () => {
    const { controller, completion, child, stateCreated, other } = launchWithNetworkState(true);
    try {
      const own = await stateCreated;
      if (child.pid === undefined) throw new Error("Launcher has no PID");
      await expect(linuxLauncherStateDir(child.pid)).resolves.toBe(own);
      controller.abort();
      await expect(completion).resolves.toMatchObject({ cancelled: true, cleanupUnverified: false });
      expect(existsSync(own)).toBe(false);
      expect(existsSync(other)).toBe(true);
    } finally {
      controller.abort();
      await completion;
    }
  });

  it("waits for state discovery after a kill before readiness and preserves foreign state", async () => {
    const { controller, completion, child, stateCreated, other, launcherTmp } = launchWithNetworkState(false);
    const lookupEntered = deferred<void>();
    const releaseLookup = deferred<void>();
    const readdir = fs.readdir;
    const lookup = vi.spyOn(fs, "readdir").mockImplementation(async (...args: Parameters<typeof fs.readdir>) => {
      if (args[0] === launcherTmp) {
        lookupEntered.resolve();
        await releaseLookup.promise;
      }
      return readdir(...args);
    });
    try {
      const own = await stateCreated;
      controller.abort();
      expect(await Promise.race([lookupEntered.promise.then(() => "lookup"), completion.then(() => "completion")])).toBe("lookup");
      expect(child.exitCode ?? child.signalCode).not.toBeNull();
      expect(existsSync(own)).toBe(true);
      // Give completion a turn to settle if it ignored the held lookup.
      expect(await Promise.race([completion.then(() => "completion"), afterQueuedCallbacks().then(() => "pending")])).toBe("pending");
      releaseLookup.resolve();
      await expect(completion).resolves.toMatchObject({ cancelled: true, cleanupUnverified: false });
      expect(existsSync(own)).toBe(false);
      expect(existsSync(other)).toBe(true);
    } finally {
      controller.abort();
      releaseLookup.resolve();
      await completion.finally(() => lookup.mockRestore());
    }
  });

  it("reports unverified cleanup when post-close state discovery never resolves", async () => {
    const { controller, completion, stateCreated, other, launcherTmp } = launchWithNetworkState(false);
    const readdir = fs.readdir;
    const lookup = vi.spyOn(fs, "readdir").mockImplementation((...args: Parameters<typeof fs.readdir>) =>
      args[0] === launcherTmp ? deferred<never>().promise : readdir(...args));
    const warn = vi.spyOn(console, "warn");
    try {
      const own = await stateCreated;
      controller.abort();
      await expect(completion).resolves.toMatchObject({ cancelled: true, timedOut: false, cleanupUnverified: true });
      expect(lookup).toHaveBeenCalledWith(launcherTmp);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("cleanup could not be verified"), launcherTmp,
        expect.stringContaining("cleanup deadline expired"));
      expect(existsSync(own)).toBe(true);
      expect(existsSync(other)).toBe(true);
    } finally {
      controller.abort();
      lookup.mockRestore();
      warn.mockRestore();
    }
  }, 3 * TOOL_TIMEOUT_POLICY.mxcLinuxShellStopMs);

  it("refuses to reuse an existing launcher log", async () => {
    const staged = stage(root);
    writeFileSync(join(root, "launcher.log"), "Exit code: 0 (0x0)\n");
    expect(() => startMxcLinuxShell({ launcher: "/bin/false", helper: "/bin/true", env: {} },
      staged, 1_000, new AbortController().signal, () => {}, "test:linux-shell-exit"))
      .toThrow(expect.objectContaining({ code: "EEXIST" }));
  });

  it("sends the release frame on the launcher's environment descriptor", async () => {
    await run(EXITED_255, "", 255);
    expect(readFileSync(join(lastStaging, "received-environment"), "utf8"))
      .toBe(`grant ${Buffer.byteLength(ENVIRONMENT)}\n${ENVIRONMENT}.`);
  });

  it("refuses an environment that changed after it was staged", () => {
    const staged = stage(root);
    writeFileSync(staged.environmentPath, "export TOKEN='replaced'\n");
    expect(() => startMxcLinuxShell({ launcher: "/bin/false", helper: "/bin/true", env: {} },
      staged, 1_000, new AbortController().signal, () => {}, "test:linux-shell-exit"))
      .toThrow("Linux container environment changed before launch");
  });
});
