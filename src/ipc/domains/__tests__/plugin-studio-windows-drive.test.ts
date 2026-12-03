import { type ChildProcess, execFile, type ExecFileOptionsWithBufferEncoding } from "node:child_process";
import { EventEmitter } from "node:events";
import { accessSync } from "node:fs";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { dialog, ipcMain } from "electron";
import { expect, it, vi } from "vitest";
import { setProcessPlatform } from "../../../__tests__/support/process-platform.js";
import { registerSourceHostResources } from "../../../__tests__/support/source-host-resources.js";
import { hostFrameEvent } from "../../../__tests__/test-helpers.js";
import { CHANNELS } from "../../../contract/app-contract.js";
import { windowsPathKindHelperIn } from "../../../main/windows-path-kind-launcher.js";
import { AGENT_PLUGINS_SCHEMA_URL } from "../../../plugins/public-contract.js";
import * as nativeHost from "../../../shared/windows-native-host.js";
import { registerPluginStudioHandlers } from "../plugin-studio.js";

vi.mock("electron", () => ({ ipcMain: { handle: vi.fn() }, dialog: { showOpenDialog: vi.fn() } }));
vi.mock("node:fs/promises", { spy: true });
vi.mock("node:child_process", { spy: true });
vi.mock("node:path", async (original) => {
  const actual = await original<typeof import("node:path")>();
  return { ...actual, isAbsolute: (path: string) => actual.isAbsolute(path) || actual.win32.isAbsolute(path) };
});
vi.mock("node:fs", async (original) => {
  const actual = await original<typeof import("node:fs")>();
  return { ...actual, accessSync: vi.fn(actual.accessSync) };
});

const originalPlatform = process.platform;

it.runIf(originalPlatform === "darwin" || originalPlatform === "linux")("requires host resources to preview a plugin folder on a Windows drive", async () => {
  const { accessSync: actualAccessSync, lstatSync, readdirSync, readFileSync } = await vi.importActual<typeof import("node:fs")>("node:fs");
  const actualFs = await vi.importActual<typeof fs>("node:fs/promises");
  const actualProcess = await vi.importActual<typeof import("node:child_process")>("node:child_process");
  const root = await actualFs.mkdtemp(join(tmpdir(), "ave-studio-drive-"));
  const helper = windowsPathKindHelperIn(resolve("resources"));
  const launch = vi.mocked(execFile);
  try {
    const selected = join(root, "selected");
    await actualFs.mkdir(selected);
    await actualFs.writeFile(join(selected, "plugin.json"), JSON.stringify({
      $schema: AGENT_PLUGINS_SCHEMA_URL, name: "team-kit", version: "1.0.0", description: "Notes",
    }));
    registerPluginStudioHandlers({} as never, async () => null);
    const registration = vi.mocked(ipcMain.handle).mock.calls.find(([channel]) => channel === CHANNELS.pluginStudio.previewInstallFromFile);
    if (!registration) throw new Error("Studio preview handler was not registered");
    const [, preview] = registration;
    vi.mocked(dialog.showOpenDialog).mockResolvedValue({ canceled: false, filePaths: ["C:\\selected"] });

    // Map the drive to real fixtures and emulate the native helper's replies.
    const fixturePath = (path: unknown): unknown => typeof path === "string" && path.startsWith("C:\\")
      ? join(root, ...path.slice(3).split(/[\\/]+/u)) : path;
    vi.mocked(fs.lstat).mockImplementation(((path, ...args) => Reflect.apply(actualFs.lstat, undefined, [fixturePath(path), ...args])) as typeof fs.lstat);
    vi.spyOn(nativeHost, "runWindowsNative").mockImplementation(operation => operation());
    vi.mocked(accessSync).mockImplementation((path, mode) => {
      if (path !== helper) actualAccessSync(path, mode);
    });
    const mapping = "\\Device\\HarddiskVolume1";
    const binding = `C:${mapping}`;
    const capture = (fixture: string) => {
      const stats = lstatSync(fixture, { bigint: true });
      return `${stats.isDirectory() ? "directory" : "file"} ${stats.dev} ${stats.ino} ${stats.size}`;
    };
    launch.mockImplementation(((file: string, args: string[], options: ExecFileOptionsWithBufferEncoding,
      callback: (error: Error | null, stdout: Buffer, stderr: Buffer) => void) => {
      if (file !== helper) return Reflect.apply(actualProcess.execFile, undefined, [file, args, options, callback]);
      const [mode, path] = args;
      if (mode === "C:") {
        expect(args).toEqual(["C:"]);
        callback(null, Buffer.from(`${mapping}\r\n`), Buffer.alloc(0));
        return {} as ChildProcess;
      }
      const fixture = String(fixturePath(path));
      if (mode === "--dir-capture-hold") {
        // The held selection replies with its metadata and on-disk name, then waits for the finish byte.
        expect(args).toEqual([mode, path, binding]);
        const child = Object.assign(new EventEmitter(), {
          stdout: new EventEmitter(), exitCode: null as number | null, signalCode: null,
          stdin: { on() {}, write() {}, end() { child.exitCode = 0; callback(null, Buffer.alloc(0), Buffer.alloc(0)); } },
          kill() { callback(new Error("killed"), Buffer.alloc(0), Buffer.alloc(0)); },
        });
        const name = Buffer.from(basename(fixture), "utf16le").toString("hex");
        queueMicrotask(() => child.stdout.emit("data", Buffer.from(`${capture(fixture)} ${name}\n`)));
        return child as unknown as ChildProcess;
      }
      if (mode === "--dir-capture-stat") {
        expect(args).toEqual([mode, path, binding]);
        callback(null, Buffer.from(`${capture(fixture)}\n`), Buffer.alloc(0));
        return {} as ChildProcess;
      }
      const [, , volume, index, limit] = args;
      const stats = lstatSync(fixture, { bigint: true });
      expect([volume, index]).toEqual([String(stats.dev), String(stats.ino)]);
      expect(args.at(-1)).toBe(binding);
      let bytes: Buffer;
      if (mode === "--dir-capture-list") {
        bytes = Buffer.from(readdirSync(fixture).map(name => `${name}\0`).join(""), "utf16le");
      } else {
        expect(mode).toBe("--dir-capture-read");
        bytes = readFileSync(fixture).subarray(0, Number(limit) + 1);
      }
      callback(null, bytes, Buffer.alloc(0));
      return {} as ChildProcess;
    }) as typeof execFile);

    setProcessPlatform("win32");
    await expect(preview(hostFrameEvent())).resolves.toMatchObject({ ok: false, message: /: host-resources-unavailable$/u });
    expect(launch).not.toHaveBeenCalled();

    registerSourceHostResources();
    const registered = await preview(hostFrameEvent());
    expect(registered, JSON.stringify(registered)).toMatchObject({ ok: true, value: { name: "team-kit" } });
    expect(launch).toHaveBeenCalledWith(helper, ["C:"], expect.any(Object), expect.any(Function));
    expect(fs.open).not.toHaveBeenCalled();
    expect(fs.readdir).not.toHaveBeenCalled();
  } finally {
    setProcessPlatform(originalPlatform);
    vi.resetAllMocks();
    await actualFs.rm(root, { recursive: true, force: true });
  }
});
