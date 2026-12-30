import { describe, expect, it } from "vitest";
import { cliCommandStatus, installCliCommand, removeCliCommand, type CliCommandDeps } from "../cli-command-install.js";
import { macCliShim, windowsCliShim } from "../cli-command-shim.js";
import { AVE_USER_PATH_ENTRY, type UserPathStore, type UserPathValue } from "../user-path.js";

const LOCAL = "C:\\Users\\alice\\AppData\\Local";
const WIN_EXE = "C:\\Program Files\\Ave\\Ave.exe";
const WIN_CLI = "C:\\Program Files\\Ave\\resources\\app.asar\\dist\\src\\main\\ave-cli.js";
const WIN_SHIM = `${LOCAL}\\Ave\\bin\\ave.cmd`;
const MAC_HOME_BIN = "/Users/alice/.local/bin";
const MAC_EXE = "/Applications/Ave.app/Contents/MacOS/Ave";
const MAC_CLI = "/Applications/Ave.app/Contents/Resources/app.asar/dist/src/main/ave-cli.js";

const parentOf = (path: string) => path.slice(0, Math.max(path.lastIndexOf("\\"), path.lastIndexOf("/")));

function fakeFs(files: Record<string, string> = {}, folders: string[] = []) {
  const store = new Map(Object.entries(files));
  const dirs = new Set([...Object.keys(files).map(parentOf), ...folders]);
  const ops: string[] = [];
  return {
    store,
    ops,
    dirs,
    fs: {
      readText: (path: string) => store.get(path) ?? null,
      writeText: (path: string, text: string, mode: number) => {
        ops.push(`write ${path} ${mode.toString(8)}`);
        dirs.add(parentOf(path));
        store.set(path, text);
      },
      remove: (path: string) => {
        ops.push(`remove ${path}`);
        store.delete(path);
      },
      isDirectory: (path: string) => dirs.has(path),
      removeEmptyDir: (path: string) => {
        ops.push(`rmdir ${path}`);
        if ([...store.keys()].some((file) => parentOf(file) === path)) throw Object.assign(new Error("not empty"), { code: "ENOTEMPTY" });
        dirs.delete(path);
      },
    },
  };
}

function fakeUserPath(initial: UserPathValue, ops: string[]) {
  let current = initial;
  const store: UserPathStore = {
    read: () => current,
    write: (value, type) => {
      ops.push(`path ${value}`);
      current = { value, type };
    },
    remove: () => {
      ops.push("path deleted");
      current = { value: null };
    },
    broadcast: () => {
      ops.push("broadcast");
      return true;
    },
  };
  return { store, current: () => current };
}

function fakeRecord() {
  let text: string | null = null;
  return {
    readText: () => text,
    writeText: (next: string) => {
      text = next;
    },
    remove: () => {
      text = null;
    },
  };
}

function windows(files: Record<string, string> = {}, path: UserPathValue = { value: "C:\\tools", type: "REG_EXPAND_SZ" }, folders: string[] = []) {
  const disk = fakeFs(files, folders);
  const userPath = fakeUserPath(path, disk.ops);
  const deps: CliCommandDeps = {
    platform: "win32", execPath: WIN_EXE, cliEntryPath: WIN_CLI, shimDir: `${LOCAL}\\Ave\\bin`, fs: disk.fs,
    userPath: userPath.store, pathRecord: fakeRecord(), expand: (value) => value.replace(/%LOCALAPPDATA%/giu, LOCAL),
  };
  return { deps, disk, userPath };
}

function mac(files: Record<string, string> = {}) {
  const disk = fakeFs(files);
  const deps: CliCommandDeps = {
    platform: "darwin", execPath: MAC_EXE, cliEntryPath: MAC_CLI, shimDir: MAC_HOME_BIN, fs: disk.fs, expand: (value) => value,
  };
  return { deps, disk };
}

function storeOf(deps: CliCommandDeps): UserPathStore {
  if (!deps.userPath) throw new Error("fixture has no PATH store");
  return deps.userPath;
}

describe("ave command install on Windows", () => {
  it("rechecks the shim before updating PATH after a delayed record clear", async () => {
    const { deps, disk, userPath } = windows();
    const before = userPath.current();
    const result = await installCliCommand({
      ...deps,
      pathRecord: {
        readText: () => "null",
        writeText: async () => {
          await Promise.resolve();
          disk.store.set(WIN_SHIM, "another command");
        },
        remove: () => {},
      },
    });
    expect(result).toMatchObject({ ok: false, error: "write-failed", status: { state: "occupied" } });
    expect(userPath.current()).toEqual(before);
  });

  it("writes the shim, then adds Ave's PATH entry and broadcasts, and reports the location", async () => {
    const { deps, disk, userPath } = windows();
    expect(cliCommandStatus(deps)).toEqual({ state: "not-installed", location: WIN_SHIM });
    expect(await installCliCommand(deps)).toEqual({ ok: true, broadcast: true, status: { state: "installed", location: WIN_SHIM } });
    expect(disk.ops).toEqual([`write ${WIN_SHIM} 755`, `path C:\\tools;${AVE_USER_PATH_ENTRY}`, "broadcast"]);
    expect(disk.store.get(WIN_SHIM)).toBe(windowsCliShim(WIN_EXE, WIN_CLI));
    expect(userPath.current()).toEqual({ value: `C:\\tools;${AVE_USER_PATH_ENTRY}`, type: "REG_EXPAND_SZ" });
    expect(await installCliCommand(deps)).toEqual({ ok: true, broadcast: false, status: { state: "installed", location: WIN_SHIM } });
    expect(disk.ops).toHaveLength(3);
  });

  it("keeps the shim and reports not-on-path when the PATH write fails", async () => {
    const { deps, disk } = windows();
    storeOf(deps).write = () => {
      throw new Error("denied");
    };
    expect(await installCliCommand(deps)).toEqual({ ok: false, error: "write-failed", status: { state: "not-on-path", location: WIN_SHIM } });
    expect(disk.store.has(WIN_SHIM)).toBe(true);
  });

  it("never writes the PATH after a failed read", async () => {
    const { deps, disk } = windows();
    storeOf(deps).read = () => {
      throw new Error("denied");
    };
    expect(await installCliCommand(deps)).toMatchObject({ ok: false, error: "read-failed" });
    expect(removeCliCommand(deps)).toMatchObject({ ok: false, error: "read-failed" });
    expect(disk.ops.filter((op) => op.startsWith("path") || op === "broadcast")).toEqual([]);
  });

  it("leaves a file it did not write in place", async () => {
    const { deps, disk } = windows({ [WIN_SHIM]: "@echo off\r\nnode other.js %*\r\n" });
    expect(cliCommandStatus(deps)).toEqual({ state: "occupied", location: WIN_SHIM });
    expect(await installCliCommand(deps)).toEqual({ ok: false, error: "occupied", status: { state: "occupied", location: WIN_SHIM } });
    expect(removeCliCommand(deps)).toEqual({ ok: true, broadcast: false, status: { state: "occupied", location: WIN_SHIM } });
    expect(disk.ops).toEqual([]);
  });

  it("detects a shim that points at another executable and rewrites it on install", async () => {
    const old = windowsCliShim("D:\\Old\\Ave.exe", WIN_CLI);
    const { deps, disk } = windows({ [WIN_SHIM]: old }, { value: AVE_USER_PATH_ENTRY, type: "REG_EXPAND_SZ" });
    expect(cliCommandStatus(deps)).toEqual({ state: "stale", location: WIN_SHIM });
    expect(await installCliCommand(deps)).toMatchObject({ ok: true, status: { state: "installed" } });
    expect(disk.ops).toEqual([`write ${WIN_SHIM} 755`]);
  });

  it("gives back the PATH it found, trailing separator and all, after install then remove", async () => {
    const before = { value: "C:\\tools;", type: "REG_EXPAND_SZ" } as const;
    const { deps, userPath } = windows({}, before);
    expect(await installCliCommand(deps)).toMatchObject({ ok: true });
    expect(removeCliCommand(deps)).toMatchObject({ ok: true });
    expect(userPath.current()).toEqual(before);
    const absent = windows({}, { value: null });
    await installCliCommand(absent.deps);
    removeCliCommand(absent.deps);
    expect(absent.userPath.current()).toEqual({ value: null });
    expect(absent.disk.ops).toContain("path deleted");
  });

  it("removes Ave's PATH entry before its own shim and leaves the rest of the PATH alone", () => {
    const { deps, disk, userPath } = windows({ [WIN_SHIM]: windowsCliShim(WIN_EXE, WIN_CLI) }, { value: `C:\\tools;${AVE_USER_PATH_ENTRY};%USERPROFILE%\\bin`, type: "REG_EXPAND_SZ" });
    expect(cliCommandStatus(deps).state).toBe("installed");
    expect(removeCliCommand(deps)).toEqual({ ok: true, broadcast: true, status: { state: "not-installed", location: WIN_SHIM } });
    expect(disk.ops).toEqual(["path C:\\tools;%USERPROFILE%\\bin", "broadcast", `remove ${WIN_SHIM}`]);
    expect(userPath.current()).toEqual({ value: "C:\\tools;%USERPROFILE%\\bin", type: "REG_EXPAND_SZ" });
  });

  it("reports an app path the shim cannot carry instead of failing, and writes nothing", async () => {
    const { deps, disk } = windows();
    const odd = { ...deps, execPath: "C:\\Users\\example\\100%\\Ave\\Ave.exe" };
    const unusable = { state: "unusable-path", location: WIN_SHIM, leftover: false };
    expect(cliCommandStatus(odd)).toEqual(unusable);
    expect(await installCliCommand(odd)).toEqual({ ok: false, error: "unusable-path", status: unusable });
    expect(removeCliCommand(odd)).toEqual({ ok: true, broadcast: false, status: unusable });
    expect(disk.ops).toEqual([]);
  });

  it("still removes its own command and PATH entry when the app path became unusable", () => {
    const { deps, disk, userPath } = windows({ [WIN_SHIM]: windowsCliShim(WIN_EXE, WIN_CLI) }, { value: `C:\\tools;${AVE_USER_PATH_ENTRY}`, type: "REG_EXPAND_SZ" });
    const odd = { ...deps, execPath: "C:\\Users\\example\\100%\\Ave\\Ave.exe" };
    expect(cliCommandStatus(odd)).toEqual({ state: "unusable-path", location: WIN_SHIM, leftover: true });
    expect(removeCliCommand(odd)).toEqual({ ok: true, broadcast: true, status: { state: "unusable-path", location: WIN_SHIM, leftover: false } });
    expect(disk.ops).toEqual(["path C:\\tools", "broadcast", `remove ${WIN_SHIM}`]);
    expect(userPath.current()).toEqual({ value: "C:\\tools", type: "REG_EXPAND_SZ" });
  });

  it("offers removal on an unusable app path only while Ave's own PATH entry or command is there", () => {
    const odd = (shim: Record<string, string>, value: string) => ({ ...windows(shim, { value, type: "REG_EXPAND_SZ" }).deps, execPath: "C:\\Users\\example\\100%\\Ave\\Ave.exe" });
    expect(cliCommandStatus(odd({}, `C:\\tools;${AVE_USER_PATH_ENTRY}`))).toMatchObject({ leftover: true });
    expect(cliCommandStatus(odd({}, "C:\\tools;%LOCALAPPDATA%\\Ave\\bin\\"))).toMatchObject({ leftover: false });
    expect(cliCommandStatus(odd({ [WIN_SHIM]: windowsCliShim(WIN_EXE, WIN_CLI) }, "C:\\tools"))).toMatchObject({ leftover: true });
  });

  it("leaves a file it does not own when the app path is unusable", () => {
    const { deps, disk } = windows({ [WIN_SHIM]: "@echo off\r\nnode other.js %*\r\n" });
    const odd = { ...deps, execPath: "C:\\Users\\example\\100%\\Ave\\Ave.exe" };
    expect(removeCliCommand(odd)).toEqual({ ok: true, broadcast: false, status: { state: "occupied", location: WIN_SHIM } });
    expect(disk.ops).toEqual([]);
  });

  const WIN_BIN = `${LOCAL}\\Ave\\bin`;

  it("removes the command folder it created once it is empty", async () => {
    const { deps, disk } = windows();
    await installCliCommand(deps);
    expect(removeCliCommand(deps)).toMatchObject({ ok: true });
    expect(disk.ops).toContain(`rmdir ${WIN_BIN}`);
    expect(disk.dirs.has(WIN_BIN)).toBe(false);
  });

  it("keeps the command folder while it holds another file, and Remove still succeeds", async () => {
    const { deps, disk } = windows();
    await installCliCommand(deps);
    disk.store.set(`${WIN_BIN}\\other.exe`, "x");
    expect(removeCliCommand(deps)).toMatchObject({ ok: true, status: { state: "not-installed" } });
    expect(disk.dirs.has(WIN_BIN)).toBe(true);
    expect(disk.store.has(`${WIN_BIN}\\other.exe`)).toBe(true);
  });

  it("keeps a command folder it did not create, or one an older record does not vouch for", async () => {
    const existing = windows({}, undefined, [WIN_BIN]);
    await installCliCommand(existing.deps);
    removeCliCommand(existing.deps);
    expect(existing.disk.ops.some((op) => op.startsWith("rmdir"))).toBe(false);
    const older = windows();
    await installCliCommand(older.deps);
    const record = older.deps.pathRecord;
    if (!record) throw new Error("fixture has no record");
    const { createdShimDir: _created, ...rest } = JSON.parse(record.readText() ?? "{}") as Record<string, unknown>;
    record.writeText(JSON.stringify(rest));
    removeCliCommand(older.deps);
    expect(older.disk.ops.some((op) => op.startsWith("rmdir"))).toBe(false);
    expect(older.disk.dirs.has(WIN_BIN)).toBe(true);
  });

  it("keeps the created-folder note across a second install that writes the PATH again", async () => {
    const { deps, disk, userPath } = windows();
    await installCliCommand(deps);
    // The user takes Ave's entry out of PATH by hand; the next install finds the folder and shim already there.
    storeOf(deps).write("C:\\tools", "REG_EXPAND_SZ");
    expect(await installCliCommand(deps)).toMatchObject({ ok: true, broadcast: true });
    expect(userPath.current()).toEqual({ value: `C:\\tools;${AVE_USER_PATH_ENTRY}`, type: "REG_EXPAND_SZ" });
    removeCliCommand(deps);
    expect(disk.dirs.has(WIN_BIN)).toBe(false);
  });

  it("keeps a pre-existing folder's note false across a second install", async () => {
    const { deps, disk } = windows({}, undefined, [WIN_BIN]);
    await installCliCommand(deps);
    storeOf(deps).write("C:\\tools", "REG_EXPAND_SZ");
    await installCliCommand(deps);
    removeCliCommand(deps);
    expect(disk.ops.some((op) => op.startsWith("rmdir"))).toBe(false);
    expect(disk.dirs.has(WIN_BIN)).toBe(true);
  });

  it("notes a folder created again after a Remove that kept nothing", async () => {
    const { deps, disk } = windows();
    await installCliCommand(deps);
    removeCliCommand(deps);
    await installCliCommand(deps);
    removeCliCommand(deps);
    expect(disk.ops.filter((op) => op.startsWith("rmdir"))).toEqual([`rmdir ${WIN_BIN}`, `rmdir ${WIN_BIN}`]);
    expect(disk.dirs.has(WIN_BIN)).toBe(false);
  });

  it("refuses without a store or a location", async () => {
    const { deps, disk } = windows();
    expect(await installCliCommand({ ...deps, userPath: undefined })).toMatchObject({ ok: false, error: "cli-command-unsupported" });
    expect(await installCliCommand({ ...deps, shimDir: "" })).toMatchObject({ ok: false, error: "cli-command-unsupported" });
    expect(disk.ops).toEqual([]);
  });
});

describe("ave command install on macOS", () => {
  // The app's own PATH is launchd's for a Finder or Dock launch, so it says nothing about the user's terminals: no PATH probe,
  // and the line to copy is offered with every installed state.
  const pathLine = 'export PATH="$HOME/.local/bin:$PATH"';

  it("writes an executable shim to ~/.local/bin and offers the PATH line", async () => {
    const { deps, disk } = mac();
    expect(await installCliCommand(deps)).toEqual({ ok: true, broadcast: false, status: { state: "installed", location: `${MAC_HOME_BIN}/ave`, pathLine } });
    expect(disk.ops).toEqual([`write ${MAC_HOME_BIN}/ave 755`]);
    expect(disk.store.get(`${MAC_HOME_BIN}/ave`)).toBe(macCliShim(MAC_EXE, MAC_CLI));
  });

  it("reports installed whatever this process's PATH is and removes only its own file", () => {
    const saved = process.env.PATH;
    process.env.PATH = "/usr/bin:/bin:/usr/sbin:/sbin";
    try {
      const { deps, disk } = mac({ [`${MAC_HOME_BIN}/ave`]: macCliShim(MAC_EXE, MAC_CLI) });
      expect(cliCommandStatus(deps)).toEqual({ state: "installed", location: `${MAC_HOME_BIN}/ave`, pathLine });
      expect(removeCliCommand(deps)).toEqual({ ok: true, broadcast: false, status: { state: "not-installed", location: `${MAC_HOME_BIN}/ave` } });
      expect(disk.ops).toEqual([`remove ${MAC_HOME_BIN}/ave`]);
    } finally {
      process.env.PATH = saved;
    }
  });
});

describe("ave command install on macOS keeps the shared folder", () => {
  it("never removes ~/.local/bin", async () => {
    const { deps, disk } = mac();
    await installCliCommand(deps);
    removeCliCommand(deps);
    expect(disk.ops.some((op) => op.startsWith("rmdir"))).toBe(false);
    expect(disk.dirs.has(MAC_HOME_BIN)).toBe(true);
  });
});

describe("ave command install elsewhere", () => {
  it("is unsupported on other platforms", async () => {
    const { deps, disk } = mac();
    expect(cliCommandStatus({ ...deps, platform: "linux" })).toEqual({ state: "unsupported", location: "" });
    expect(await installCliCommand({ ...deps, platform: "linux" })).toMatchObject({ ok: false, error: "cli-command-unsupported" });
    expect(disk.ops).toEqual([]);
  });
});
