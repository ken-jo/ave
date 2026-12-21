import { ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { spawnGatedManagedProcess } from "../../main/managed-child-processes.js";
import { TOOL_TIMEOUT_POLICY } from "../../shared/tool-timeout-policy.js";
import { verifiedFileIdentity } from "../../shared/verified-file-identity.js";
import * as admission from "../holder-admission-darwin.js";
import { measurePosixExecutableIdentity } from "../holder-admission-darwin.js";
import { MxcProcessCleanupError } from "../mxc-extension-errors.js";
import { linuxPrivateSocketRoots } from "../mxc-runtime-root.js";
import {
  assertLinuxCaptureFolder, checkBwrapCall, establishLinuxCaptureFolder, isLinuxLauncherExitUnverified, LINUX_HOLDER_LINKS, LINUX_HOLDER_OPTIONAL_BINDS, LINUX_HOLDER_OPTIONS_FD,
  linuxHolderReplay, parseBwrapRecord,
  readLinuxResidentSet, startLinuxHolder, translateLinuxHolderRequest, type LinuxProcessReader, waitForLinuxLauncher,
} from "../mxc-linux-holder-launch.js";

// The record the helper writes when it runs as `bwrap` (native/linux-shell-seccomp/src/main.rs `capture_record`).
function record(words: readonly string[], descriptors: ReadonlyArray<readonly [number, string]>): Buffer {
  const u32 = (value: number) => { const bytes = Buffer.alloc(4); bytes.writeUInt32LE(value); return bytes; };
  const bytes = (value: Buffer) => Buffer.concat([u32(value.length), value]);
  return Buffer.concat([Buffer.from("AVEBWRAPR"), u32(words.length), ...words.map(word => bytes(Buffer.from(word))),
    u32(descriptors.length), ...descriptors.flatMap(([fd, data]) => [u32(fd), bytes(Buffer.from(data))])]);
}
function errorRecord(message: string): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32LE(Buffer.byteLength(message));
  return Buffer.concat([Buffer.from("AVEBWRAPE"), length, Buffer.from(message)]);
}

const request = {
  process: { commandLine: "'/app/apply-seccomp' --ready-fd 4 -- '/usr/bin/node' 'server.js'" },
  filesystem: { readwritePaths: ["/work"], readonlyPaths: ["/usr", "/app"], deniedPaths: ["/work/.ave/hooks"] },
};
// The shape the pinned launcher wrote for a request like this one (logs/P1-probe-args.log), abridged.
const measured = [
  "--new-session", "--unshare-user", "--unshare-pid", "--unshare-ipc", "--unshare-uts", "--die-with-parent", "--unshare-net",
  "--symlink", "usr/bin", "/bin", "--ro-bind-try", "/usr/lib", "/usr/lib", "--dev", "/dev", "--proc", "/proc",
  "--tmpfs", "/tmp", "--tmpfs", "/run/systemd/resolve", "--dir", "/run/systemd/resolve",
  "--file", "11", "/run/systemd/resolve/stub-resolv.conf", "--remount-ro", "/run/systemd/resolve",
  "--ro-bind", "/usr", "/usr", "--ro-bind", "/app", "/app", "--bind", "/work", "/work",
  "--tmpfs", "/work/.ave/hooks", "--remount-ro", "/work/.ave/hooks", "--chdir", "/work", "--clearenv",
  "--setenv", "TOKEN", "secret", "--seccomp", "10",
] as const;
const call = [...measured, "--", "sh", "-c", request.process.commandLine];
const fds = [[11, "nameserver 127.0.0.53\n"], [10, "filter-bytes"]] as const;
const replace = (words: readonly string[], index: number, ...values: string[]) => [...words.slice(0, index), ...values, ...words.slice(index + 1)];

describe("Linux holder bwrap record", () => {
  it("reads one record and renumbers its two data descriptors for the replay", () => {
    const checked = checkBwrapCall(parseBwrapRecord(record(call, fds)), request);
    expect(checked.command).toEqual(["sh", "-c", request.process.commandLine]);
    expect(checked.options.slice(checked.options.indexOf("--seccomp"))).toEqual(["--seccomp", "5"]);
    expect(checked.options[checked.options.indexOf("--file") + 1]).toBe("6");
    expect(checked.seccomp.toString()).toBe("filter-bytes");
    expect(checked.resolver?.toString()).toBe("nameserver 127.0.0.53\n");
  });

  it("puts every option on the options descriptor and only --args, -- and the command on the command line", () => {
    const replay = linuxHolderReplay(checkBwrapCall(parseBwrapRecord(record(call, fds)), request));
    expect(replay.argv).toEqual(["--args", String(LINUX_HOLDER_OPTIONS_FD), "--", "sh", "-c", request.process.commandLine]);
    expect(replay.argv.join(" ")).not.toContain("secret");
    const options = replay.descriptors.get(LINUX_HOLDER_OPTIONS_FD)?.toString().split("\0");
    expect(options?.at(-1)).toBe("");
    expect(options?.slice(0, -1)).toEqual(checkBwrapCall(parseBwrapRecord(record(call, fds)), request).options);
    expect([...replay.descriptors.keys()]).toEqual([5, 6, 7]);
  });

  it.each([
    ["two records", Buffer.concat([record(call, fds), record(call, fds)]), "more than one bwrap call"],
    ["a truncated record", record(call, fds).subarray(0, 40), "truncated"],
    ["no header", Buffer.from("not a record"), "no header"],
    ["an error record", errorRecord("--userns takes a descriptor the capture cannot replay"), "--userns takes a descriptor"],
  ] as const)("refuses %s", (_name, bytes, reason) => {
    expect(() => checkBwrapCall(parseBwrapRecord(bytes), request)).toThrow(reason);
  });

  it.each([
    ["an option outside the allowlist", [...measured.slice(0, 7), "--cap-add", "ALL", ...measured.slice(7)], "outside the allowlist: --cap-add"],
    ["an overlay option", [...measured, "--overlay-src", "/work", "--ro-overlay", "/work"], "outside the allowlist: --overlay-src"],
    ["a third descriptor kind", [...measured, "--userns", "12"], "outside the allowlist: --userns"],
    ["a missing --unshare-net", measured.filter(word => word !== "--unshare-net"), "lacks --unshare-net"],
    ["a missing --die-with-parent", measured.filter(word => word !== "--die-with-parent"), "lacks --die-with-parent"],
    ["a second --seccomp", [...measured, "--seccomp", "10"], "one --seccomp"],
    ["a bind of a path not in the request", [...measured, "--bind", "/home/user", "/home/user"], "not a path of the request"],
    ["a bind of another source", replace(measured, measured.indexOf("/work"), "/elsewhere"), "at another path"],
    ["a read-only bind of a path not in the request", [...measured, "--ro-bind", "/etc/shadow", "/etc/shadow"], "not a path of the request"],
    ["the empty device over a write grant", [...measured, "--ro-bind", "/dev/null", "/work"], "at another path"],
    ["the empty device writable over a denied file", [...measured, "--bind", "/dev/null", "/work/.ave/hooks"], "at another path"],
  ] as const)("refuses a call with %s", (_name, options, reason) => {
    expect(() => checkBwrapCall(parseBwrapRecord(record([...options, "--", "sh", "-c", request.process.commandLine], fds)), request)).toThrow(reason);
  });

  it("accepts the empty device read-only over a denied file, the launcher's file deny", () => {
    const checked = checkBwrapCall(parseBwrapRecord(record([...measured, "--ro-bind", "/dev/null", "/work/.ave/hooks", "--", "sh", "-c", request.process.commandLine], fds)), request);
    expect(checked.options.slice(-3)).toEqual(["--ro-bind", "/dev/null", "/work/.ave/hooks"]);
  });

  // Rows V-01..V-07: the account's socket directory in the call the launcher made, read in mount order.
  // POSIX hosts only: the directory is named from the account's numeric id, which a Windows host does not have, so the
  // product names none there and there is nothing for these rows to place. The body of a skipped group is still read
  // when the file loads, so the name it would use must not be required here.
  describe.runIf(process.platform !== "win32")("the account's socket directory in the recorded mounts", () => {
    const directory = linuxPrivateSocketRoots()[0] ?? "/host-names-no-socket-directory";
    const above = dirname(directory);
    const socket = join(directory, "h-own", "proxy.sock");
    const other = join(directory, "h-other", "proxy.sock");
    const holder = {
      process: request.process,
      filesystem: { readwritePaths: ["/work"], readonlyPaths: ["/usr", "/app", above, socket], deniedPaths: ["/work/.ave/hooks", directory] },
    };
    const base = measured.slice(0, measured.indexOf("--chdir"));
    const tail = measured.slice(measured.indexOf("--chdir"));
    const check = (mounts: readonly string[], shape = holder) =>
      checkBwrapCall(parseBwrapRecord(record([...base, ...mounts, ...tail, "--", "sh", "-c", request.process.commandLine], fds)), shape);
    const reach = ["--ro-bind", above, above];
    const mask = ["--tmpfs", directory, "--remount-ro", directory];
    const own = ["--ro-bind", socket, socket];

    it("V-01 accepts the mask after the bind that reaches the directory, then the launch's own socket", () => {
      const checked = check([...reach, ...mask, ...own]);
      expect(checked.options.join(" ")).toContain(`--ro-bind ${above} ${above} --tmpfs ${directory} --remount-ro ${directory} --ro-bind ${socket} ${socket}`);
      // The read-only remount may equally follow the socket's bind: it is not a mount.
      expect(() => check([...reach, "--tmpfs", directory, ...own, "--remount-ro", directory])).not.toThrow();
    });

    it("V-02 accepts a call that mounts nothing at or above the directory, with or without the launch's socket", () => {
      const narrow = { ...holder, filesystem: { ...holder.filesystem, readonlyPaths: ["/usr", "/app", socket], deniedPaths: ["/work/.ave/hooks"] } };
      expect(() => check([], narrow)).not.toThrow();
      expect(() => check(own, narrow)).not.toThrow();
    });

    it.each([
      ["V-03 no mask after the bind that reaches the directory", [...reach], "shows the account's socket directory without a mask over it"],
      ["V-03 a mask made before the bind that reaches the directory", [...mask, ...reach], "shows the account's socket directory without a mask over it"],
      ["V-03 the directory bound again after its mask", [...reach, ...mask, ...reach], "shows the account's socket directory without a mask over it"],
      ["V-04 the launch's socket bound before the mask", [...reach, ...own, ...mask], `--ro-bind mounts ${JSON.stringify(socket)} before the account's socket directory is masked`],
      ["V-05 a mask made again over the launch's socket", [...reach, ...mask, ...own, ...mask], `--tmpfs mounts ${JSON.stringify(directory)} over the account's socket directory after the launch's socket was mounted in it`],
      ["V-05 a bind above the directory after the launch's socket", [...reach, ...mask, ...own, ...reach], `--ro-bind mounts ${JSON.stringify(above)} over the account's socket directory after the launch's socket was mounted in it`],
    ] as const)("refuses %s", (_name, mounts, reason) => {
      expect(() => check(mounts)).toThrow(reason);
    });

    it("V-06 refuses a writable bind or a tmpfs inside the directory", () => {
      const writable = { ...holder, filesystem: { ...holder.filesystem, readwritePaths: ["/work", socket] } };
      expect(() => check([...reach, ...mask, "--bind", socket, socket], writable)).toThrow(`--bind mounts ${JSON.stringify(socket)} inside the account's socket directory`);
      const denied = { ...holder, filesystem: { ...holder.filesystem, deniedPaths: ["/work/.ave/hooks", directory, dirname(socket)] } };
      expect(() => check([...reach, ...mask, "--tmpfs", dirname(socket)], denied)).toThrow(`--tmpfs mounts ${JSON.stringify(dirname(socket))} inside the account's socket directory`);
    });

    // Rows V-09..V-13 (round 10): binds the request's rows do not cover, and names that hide what a bind reaches.
    it.each([
      ["V-09 the root at another path, as an optional bind", ["--ro-bind-try", "/", "/usr/share"], `--ro-bind-try binds "/" at "/usr/share", which is not a system folder the launcher may add`],
      ["V-09 the root at its own path, as an optional bind", ["--ro-bind-try", "/", "/"], `--ro-bind-try binds "/" at "/", which is not a system folder the launcher may add`],
      ["V-10 the temporary directory at a system folder, as an optional bind", ["--ro-bind-try", above, "/etc"], `--ro-bind-try binds ${JSON.stringify(above)} at "/etc", which is not a system folder the launcher may add`],
      ["V-10 the temporary directory at its own path, as an optional bind", ["--ro-bind-try", above, above], "which is not a system folder the launcher may add"],
      ["V-11 the socket directory itself, as an optional bind after its mask", [...reach, ...mask, "--ro-bind-try", directory, directory], "which is not a system folder the launcher may add"],
      ["V-11 a folder outside the list, as an optional bind", ["--ro-bind-try", "/home", "/home"], "which is not a system folder the launcher may add"],
      ["V-11 a listed folder spelled with a trailing separator", ["--ro-bind-try", "/etc/", "/etc/"], `--ro-bind-try names "/etc/", which is not one plain absolute path`],
      ["V-11 a link outside the list", ["--symlink", above, "/usr/share/host-temp"], "which is not a link the launcher may add"],
    ] as const)("refuses %s", (_name, mounts, reason) => {
      expect(() => check(mounts)).toThrow(reason);
    });

    it("V-12 refuses a row that reaches the directory under another spelling or another name", () => {
      // A second spelling of the temporary directory: the request lists it, so the row check alone would pass it.
      for (const spelled of [`${above}/.`, `${above}/`, `/${above}`, `${above}/../${above.split("/").at(-1)}`]) {
        const shape = { ...holder, filesystem: { ...holder.filesystem, readonlyPaths: ["/usr", "/app", spelled] } };
        expect(() => check(["--ro-bind", spelled, spelled], shape), spelled).toThrow(`--ro-bind names ${JSON.stringify(spelled)}, which is not one plain absolute path`);
      }
      // A link to it: a plain path, and another name for the folder that holds the directory.
      const links = realpathSync.native(mkdtempSync(join(tmpdir(), "ave-holder-names-")));
      try {
        const link = join(links, "temp");
        symlinkSync(above, link);
        const shape = { ...holder, filesystem: { ...holder.filesystem, readonlyPaths: ["/usr", "/app", link] } };
        expect(() => check(["--ro-bind", link, link], shape))
          .toThrow(`--ro-bind binds ${JSON.stringify(link)}, another name for a folder that holds the account's socket directory`);
        // Control: a link to a folder that holds no part of the directory is an ordinary row.
        const elsewhere = join(links, "elsewhere");
        symlinkSync(links, elsewhere);
        expect(() => check(["--ro-bind", elsewhere, elsewhere], { ...holder, filesystem: { ...holder.filesystem, readonlyPaths: ["/usr", "/app", elsewhere] } })).not.toThrow();
      } finally { rmSync(links, { recursive: true, force: true }); }
    });

    it("V-13 accepts the narrow canary call with every listed optional bind and link, and no bind kind outside the list", () => {
      const narrow = { ...holder, filesystem: { ...holder.filesystem, readonlyPaths: ["/usr", "/app", socket], deniedPaths: ["/work/.ave/hooks"] } };
      const listed = [
        ...[...LINUX_HOLDER_OPTIONAL_BINDS].flatMap(path => ["--ro-bind-try", path, path]),
        ...[...LINUX_HOLDER_LINKS].flatMap(link => ["--symlink", ...link.split(" ")]),
      ];
      const checked = check([...listed, ...own], narrow);
      expect(checked.options.filter(word => word === "--ro-bind-try")).toHaveLength(LINUX_HOLDER_OPTIONAL_BINDS.size + 1);
      // A device bind is no option of the measured call at all.
      expect(() => check(["--dev-bind", above, above], narrow)).toThrow("outside the allowlist: --dev-bind");
      expect(() => check(["--bind-try", above, above], narrow)).toThrow("outside the allowlist: --bind-try");
    });

    it("V-07 still refuses a bind inside the directory that is not a path of the request", () => {
      expect(() => check([...reach, ...mask, "--ro-bind", other, other])).toThrow("not a path of the request");
    });
  });

  it.each([
    [["sh", "-c", "true"]],
    [["sh", "-c", request.process.commandLine, "extra"]],
    [["bash", "-c", request.process.commandLine]],
  ])("refuses a call whose command words are not the request's: %j", (command) => {
    expect(() => checkBwrapCall(parseBwrapRecord(record([...measured, "--", ...command], fds)), request)).toThrow("not the request's command line");
  });

  // Review P3-5: options are found by position, so an environment value that spells an option or the separator is data.
  it("reads options by arity: an environment value of --seccomp, --file, --args or -- is an operand, not an option", () => {
    const values = ["--seccomp", "--file", "--args", "--"];
    const options = [...measured.slice(0, 7), ...values.flatMap((value, index) => ["--setenv", `V${index}`, value]), ...measured.slice(7)];
    const checked = checkBwrapCall(parseBwrapRecord(record([...options, "--", "sh", "-c", request.process.commandLine], fds)), request);
    expect(checked.command).toEqual(["sh", "-c", request.process.commandLine]);
    expect(checked.options.slice(7, 7 + 3 * values.length)).toEqual(values.flatMap((value, index) => ["--setenv", `V${index}`, value]));
    expect(checked.options.slice(-2)).toEqual(["--seccomp", "5"]);
    expect(checked.seccomp.toString()).toBe("filter-bytes");
    expect(checked.resolver?.toString()).toBe("nameserver 127.0.0.53\n");
  });

  it("refuses recorded descriptors that are not the ones the call names", () => {
    expect(() => checkBwrapCall(parseBwrapRecord(record(call, [[10, "filter-bytes"]])), request)).toThrow("not the ones the call names");
    expect(() => checkBwrapCall(parseBwrapRecord(record(call, [...fds, [12, "x"]])), request)).toThrow("not the ones the call names");
  });
});

describe("Linux holder launcher cancellation", () => {
  const fakeLauncher = () => {
    const stderr = new PassThrough();
    const capture = new PassThrough();
    const child = Object.assign(new ChildProcess(), {
      stdio: [null, null, stderr, null, null, null, null, null, null, capture],
    });
    return { child, stderr, capture };
  };
  const abortError = () => new DOMException("The operation was aborted", "AbortError");

  it.each(["exit", "close"] as const)("rejects with the original abort after %s", async (event) => {
    const { child, stderr, capture } = fakeLauncher();
    const error = abortError();
    const observed = vi.fn();
    const result = waitForLinuxLauncher(child).catch(observed);
    child.emit("error", error);
    await Promise.resolve();
    expect(observed).not.toHaveBeenCalled();

    child.emit(event, null, "SIGKILL");
    await result;
    expect(observed.mock.calls[0]?.[0]).toBe(error);
    expect(isLinuxLauncherExitUnverified(error)).toBe(false);
    if (event === "exit") {
      expect(stderr.destroyed).toBe(true);
      expect(capture.destroyed).toBe(true);
    }
  });

  it("rejects by the deadline and handles a late launcher error until close", async () => {
    vi.useFakeTimers();
    try {
      const { child, stderr, capture } = fakeLauncher();
      const error = abortError();
      const observed = vi.fn();
      const result = waitForLinuxLauncher(child).catch(observed);
      child.emit("error", error);
      const deadline = TOOL_TIMEOUT_POLICY.mxcLinuxShellStopMs;
      await vi.advanceTimersByTimeAsync(deadline - 1);
      expect(observed).not.toHaveBeenCalled();
      expect(capture.destroyed).toBe(false);

      await vi.advanceTimersByTimeAsync(1);
      expect(observed.mock.calls[0]?.[0]).toBe(error);
      await result;
      expect(stderr.destroyed).toBe(true);
      expect(capture.destroyed).toBe(true);
      expect(isLinuxLauncherExitUnverified(error)).toBe(true);
      expect(() => child.emit("error", new Error("late launcher timeout"))).not.toThrow();
      child.emit("close", null);
      expect(child.listenerCount("error")).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

// POSIX only: the capture folder is checked by owner, mode and realpath, and the launchers here are sh scripts. The
// record parsing and structure checks above are platform-neutral and run everywhere.
describe.runIf(process.platform !== "win32")("Linux holder capture folder and translation", () => {
  let root: string;
  let helper: string;
  let pin: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "ave-holder-launch-"));
    helper = join(root, "apply-seccomp");
    writeFileSync(helper, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    pin = createHash("sha256").update(readFileSync(helper)).digest("hex");
  });
  afterEach(() => { rmSync(root, { recursive: true, force: true }); });

  const canonical = () => {
    const runtime = join(root, "runtime");
    mkdirSync(runtime, { recursive: true, mode: 0o700 });
    return realpathSync.native(runtime);
  };

  it("holds exactly the pinned helper as bwrap, and refuses a second entry, a group-writable file or other bytes", () => {
    const folder = establishLinuxCaptureFolder(canonical(), helper, pin);
    expect(() => assertLinuxCaptureFolder(folder, pin)).not.toThrow();
    writeFileSync(join(folder, "extra"), "");
    expect(() => assertLinuxCaptureFolder(folder, pin)).toThrow("not only bwrap");
    rmSync(join(folder, "extra"));
    chmodSync(join(folder, "bwrap"), 0o720);
    expect(() => assertLinuxCaptureFolder(folder, pin)).toThrow("writable by group or others");
    chmodSync(join(folder, "bwrap"), 0o500);
    expect(() => assertLinuxCaptureFolder(folder, "0".repeat(64))).toThrow("not the pinned helper");
  });

  async function translate(script: string, log = "") {
    const runtime = canonical();
    const folder = establishLinuxCaptureFolder(runtime, helper, pin);
    const launcher = join(root, "launcher");
    writeFileSync(join(root, "record"), record(call, fds));
    writeFileSync(launcher, `#!/bin/sh\nprintf %s ${JSON.stringify(log)} >> "$2"\n${script}\n`, { mode: 0o755 });
    return translateLinuxHolderRequest({
      launcher, env: { PATH: "/usr/bin:/bin" }, captureFolder: folder, helperSha256: pin, bwrap: "/usr/bin/bwrap",
      requestPath: join(root, "request.json"), logPath: join(root, "launcher.log"), request,
    });
  }

  it("returns the checked call the launcher's bwrap recorded, with the capture folder first on its PATH", async () => {
    const result = await translate(`case $PATH in */bwrap-capture:/usr/bin:/bin) ;; *) exit 9 ;; esac\n[ "$AVE_BWRAP_CAPTURE_FD" = 9 ] || exit 8\ncat ${JSON.stringify(join(root, "record"))} >&9`);
    expect(result.command).toEqual(["sh", "-c", request.process.commandLine]);
  });

  it("refuses a launcher that exits non-zero with the launcher log's reason, never stderr", async () => {
    await expect(translate("echo 'Error: forged on stderr' >&2\nexit 1", "Error: backend_error: mount information entry 29\n"))
      .rejects.toThrow("backend_error: mount information entry 29");
  });

  it("refuses a launcher that made no call", async () => {
    await expect(translate("exit 0")).rejects.toThrow("made no bwrap call");
  });
});

// Review #758 P2-3 and P3-2: the set at the ready byte is outer bwrap, inner bwrap, the launcher's `sh -c` when it did
// not exec (measured: dash keeps it), the helper, and the holder under the bridge when online. A member that cannot be
// read is named, never filled in from the one above it.
describe("Linux holder resident set", () => {
  const launcher = ["sh", "-c", "'/app/apply-seccomp' --ready-fd 4 -- '/usr/bin/node' 'server.js'"];
  type Entry = { readonly children?: readonly number[] | undefined; readonly parent?: number; readonly words?: readonly string[] };
  // outer 10 -> inner 11 -> launcher sh 12 -> helper 13 -> (online) holder 14 -> the holder's own child 15
  function reader(over: Record<number, Entry | undefined> = {}): LinuxProcessReader {
    const tree: Record<number, Entry | undefined> = {
      10: { children: [11] }, 11: { children: [12], parent: 10 }, 12: { children: [13], parent: 11, words: launcher },
      13: { children: [14], parent: 12, words: ["/app/apply-seccomp", "--ready-fd", "4"] }, 14: { children: [15], parent: 13 },
      15: { children: [], parent: 14 }, ...over,
    };
    return {
      start: (pid) => tree[pid] === undefined ? null : `boot:${pid}`,
      parent: (pid) => tree[pid]?.parent,
      children: (pid) => tree[pid]?.children,
      commandLine: (pid) => tree[pid] === undefined ? undefined : tree[pid]?.words ?? ["x"],
    };
  }

  it("reads the full set online, with the launcher's shell and the holder as the bridge's single child", () => {
    expect(readLinuxResidentSet(10, true, launcher, reader())).toMatchObject({
      processes: [{ pid: 10 }, { pid: 11 }, { pid: 12 }, { pid: 13 }], helper: { pid: 13 }, holder: { pid: 14, start: "boot:14" },
    });
  });

  it("reads the set where the launcher's shell executed the helper itself", () => {
    const set = readLinuxResidentSet(10, true, launcher, reader({ 11: { children: [13], parent: 10 }, 12: undefined, 13: { children: [14], parent: 11 } }));
    expect(set).toMatchObject({ processes: [{ pid: 10 }, { pid: 11 }, { pid: 13 }], helper: { pid: 13 }, holder: { pid: 14 } });
  });

  it("takes the helper as the holder offline, never the holder's own child", () => {
    // Offline the helper executed the holder; a holder with exactly one child of its own keeps its TERM.
    const set = readLinuxResidentSet(10, false, launcher, reader({ 13: { children: [15], parent: 12 }, 14: undefined, 15: { children: [], parent: 13 } }));
    expect(set).toMatchObject({ processes: [{ pid: 10 }, { pid: 11 }, { pid: 12 }, { pid: 13 }], helper: { pid: 13 }, holder: { pid: 13 } });
  });

  it("keeps the launcher shell among the holder's orphans, which its namespace's init (the inner bwrap) adopted", () => {
    const set = readLinuxResidentSet(10, true, launcher, reader({ 11: { children: [16, 12, 17], parent: 10 }, 16: { children: [], parent: 11 },
      17: { children: [], parent: 11 } }));
    expect(set).toMatchObject({ processes: [{ pid: 10 }, { pid: 11 }, { pid: 12 }, { pid: 13 }], helper: { pid: 13 }, holder: { pid: 14 } });
  });

  it("takes the first-started child as the helper where no shell remains, and names a tie", () => {
    const orphans = { 11: { children: [16, 13], parent: 10 }, 12: undefined, 13: { children: [14], parent: 11 }, 16: { children: [], parent: 11 } };
    expect(readLinuxResidentSet(10, true, launcher, reader(orphans))).toMatchObject({ helper: { pid: 13 }, holder: { pid: 14 } });
    const tied = { ...reader(orphans), start: (pid: number) => pid === 13 || pid === 16 ? "boot:5" : `boot:${pid}` };
    expect(readLinuxResidentSet(10, true, launcher, tied)).toBe("the inner bwrap has 2 children and no single first one");
  });

  it("tells a set that cannot be read from one whose member is gone", () => {
    // A kernel without CONFIG_PROC_CHILDREN, or a denied read, at either bwrap: unreadable, which the start refuses
    // whether or not its run ended (review #764 P2-1).
    expect(readLinuxResidentSet(10, true, launcher, reader({ 10: { children: undefined } }))).toEqual({ unreadable: "the outer bwrap's children cannot be read" });
    expect(readLinuxResidentSet(10, true, launcher, reader({ 11: { children: undefined, parent: 10 } }))).toEqual({ unreadable: "the inner bwrap's children cannot be read" });
    expect(readLinuxResidentSet(10, true, launcher, reader({ 11: undefined }))).toBe("the child of the outer bwrap is gone");
  });

  it.each([
    ["an inner bwrap that is gone", { 11: undefined }, "the child of the outer bwrap is gone"],
    ["an inner bwrap with two launcher shells", { 11: { children: [12, 16], parent: 10 }, 16: { children: [], parent: 11, words: launcher } },
      "the inner bwrap has 2 launcher shells, not one"],
    ["a launcher shell with no child", { 12: { children: [], parent: 11, words: launcher } }, "the launcher shell has 0 children, not one"],
    ["a bridge with no child", { 13: { children: [], parent: 12 } }, "the bridge has 0 children, not one"],
    ["a holder under another parent", { 14: { children: [], parent: 99 } }, "the holder under the bridge is gone"],
  ] as const)("names %s instead of shrinking the set", (_name, over, reason) => {
    expect(readLinuxResidentSet(10, true, launcher, reader(over))).toBe(reason);
  });
});

// Review #764 P3-6: the filter helper's capture and Ave's call check walk the same words by the same arities. A drift
// fails closed, but it would refuse every holder start; both tables are read from their sources and must be equal.
describe("bwrap option arities", () => {
  it("are the same in the filter helper's capture (Rust) and Ave's call check (TypeScript)", async () => {
    const { readFileSync } = await import("node:fs");
    const ts = readFileSync("src/permissions/mxc-linux-holder-launch.ts", "utf8");
    const rust = readFileSync("native/linux-shell-seccomp/src/main.rs", "utf8");
    const tsBlock = /const OPTION_ARITY: Readonly<Record<string, number>> = \{([^}]*)\};/u.exec(ts)?.[1];
    const rustBlock = /const OPTION_ARITY: \[\(&str, usize\); (\d+)\] = \[([^\]]*)\];/u.exec(rust);
    if (tsBlock === undefined || rustBlock === null) throw new Error("an OPTION_ARITY table was not found where it is expected");
    const tsTable = Object.fromEntries([...tsBlock.matchAll(/"(--[a-z-]+)": (\d+)/gu)].map(([, name, arity]) => [name, Number(arity)]));
    const rustTable = Object.fromEntries([...(rustBlock[2] ?? "").matchAll(/\("(--[a-z-]+)", (\d+)\)/gu)].map(([, name, arity]) => [name, Number(arity)]));
    expect(Object.keys(rustTable)).toHaveLength(Number(rustBlock[1]));
    expect(Object.keys(tsTable).length).toBeGreaterThan(0);
    expect(rustTable).toEqual(tsTable);
  });
});


const gate = vi.hoisted(() => ({ spawn: vi.fn(), confirmExit: vi.fn() }));
vi.mock("../../main/managed-child-processes.js", async importOriginal => ({
  ...await importOriginal<typeof import("../../main/managed-child-processes.js")>(),
  spawnGatedManagedProcess: gate.spawn,
  observeManagedProcessGroup: () => ({ confirmExit: gate.confirmExit }),
}));

it.each(["before release", "after release"])("binds the sealed image across replacement %s", async when => {
  const dir = mkdtempSync(join(tmpdir(), "holder-image-"));
  const path = join(dir, "worker");
  const mount = "/.ave-worker-test";
  const body = "\x7fELF-original";
  const checked = checkBwrapCall(parseBwrapRecord(record(call, fds)), request);
  const options = linuxHolderReplay(checked, mount).descriptors.get(LINUX_HOLDER_OPTIONS_FD)?.toString().split("\0");
  expect(options?.slice(-4)).toEqual(["--ro-bind-fd", "8", mount, ""]);
  const launcher = vi.spyOn(admission, "measurePosixExecutableIdentity").mockReturnValue("launcher");
  const replaceImage = () => {
    renameSync(path, join(dir, "original"));
    writeFileSync(path, "\x7fELF-replaced");
  };
  const release = vi.fn();
  let fd = -1;
  try {
    writeFileSync(path, body);
    const identity = verifiedFileIdentity(lstatSync(path, { bigint: true }));
    gate.spawn.mockImplementationOnce(async (_command, _args, spawn, hooks) => {
      fd = spawn.stdio[8];
      hooks.assertStillValid();
      release();
      replaceImage();
      expect(readFileSync(fd, "utf8")).toBe(body);
      throw new Error("Stopped before native execution");
    });
    await expect(startLinuxHolder(checked, {
      label: "sealed", bwrap: { path: "/launcher", identity: "launcher" }, cwd: dir, online: false,
      sealedImage: { path, identity, mount }, admittedDigest: "current", assertStillValid: () => {},
      currentDigest: () => {
        if (when === "before release") replaceImage();
        return "current";
      },
    })).rejects.toThrow(when === "before release" ? /Sealed worker image changed/ : /Stopped before native execution/);
    expect(release).toHaveBeenCalledTimes(when === "before release" ? 0 : 1);
    expect(fd).toBeGreaterThanOrEqual(0);
    expect(() => fstatSync(fd)).toThrow();
  } finally {
    launcher.mockRestore();
    gate.spawn.mockReset();
    rmSync(dir, { recursive: true, force: true });
  }
});

describe.runIf(process.platform !== "win32")("Linux holder launch gate cleanup", () => {
  const refusal = new Error("holder route revoked at the launch gate");
  const checked = checkBwrapCall(parseBwrapRecord(record(call, fds)), request);
  const start = () => startLinuxHolder(checked, {
    label: "offline", bwrap: { path: "/bin/sh", identity: measurePosixExecutableIdentity("/bin/sh") },
    cwd: tmpdir(), admittedDigest: "fixture", currentDigest: () => "fixture", online: false,
    assertStillValid: () => { throw refusal; },
  });

  beforeEach(() => {
    gate.spawn.mockImplementation(async (_command, _args, _spawnOptions, options: Parameters<typeof spawnGatedManagedProcess>[3]) => {
      const stdio = Array.from({ length: 8 }, () => new PassThrough());
      options.onSpawn(Object.assign(new ChildProcess(), { pid: process.pid, stdin: stdio[0], stdout: stdio[1], stderr: stdio[2], stdio }));
      options.assertStillValid();
    });
  });
  afterEach(() => {
    gate.spawn.mockReset();
    gate.confirmExit.mockReset();
  });

  it("reports unverified cleanup when a post-spawn rejection has no stop receipt", async () => {
    gate.confirmExit.mockResolvedValue(undefined);
    const result = start();
    await expect(result).rejects.toBeInstanceOf(MxcProcessCleanupError);
    await expect(result).rejects.toHaveProperty("cause", refusal);
    expect(gate.confirmExit).toHaveBeenCalledExactlyOnceWith("holder launch gate refused");
  });

  it("reports unverified cleanup when the post-spawn stop observation rejects", async () => {
    gate.confirmExit.mockRejectedValue(new Error("stop observation failed"));
    await expect(start()).rejects.toBeInstanceOf(MxcProcessCleanupError);
  });

  it("preserves the gate refusal when the spawned process has a stop receipt", async () => {
    gate.confirmExit.mockResolvedValue({ kind: "confirmed" });
    await expect(start()).rejects.toBe(refusal);
    expect(gate.confirmExit).toHaveBeenCalledOnce();
  });

  it("preserves a pre-spawn refusal without awaiting a stop receipt", async () => {
    gate.spawn.mockRejectedValue(refusal);
    await expect(start()).rejects.toBe(refusal);
    expect(gate.confirmExit).not.toHaveBeenCalled();
  });
});
