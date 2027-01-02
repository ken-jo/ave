import { type ChildProcess, execFile, type ExecFileOptionsWithBufferEncoding } from "node:child_process";
import { accessSync } from "node:fs";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { dialog, ipcMain } from "electron";
import { expect, it, vi } from "vitest";
import { setProcessPlatform } from "../../../__tests__/support/process-platform.js";
import { unregisterHostResources } from "../../../__tests__/support/source-host-resources.js";
import { hostFrameEvent } from "../../../__tests__/test-helpers.js";
import { CHANNELS } from "../../../contract/app-contract.js";
import { windowsPathKindHelperIn } from "../../../main/windows-paths/path-kind-launcher.js";
import { AGENT_PLUGINS_SCHEMA_URL } from "../../../plugins/public-contract.js";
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

it("requires host resources to preview a plugin folder on a Windows drive", async () => {
  const { accessSync: actualAccessSync } = await vi.importActual<typeof import("node:fs")>("node:fs");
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
    registerPluginStudioHandlers({} as never, async () => null, async () => { throw new Error("Marketplace is unavailable"); });
    const registration = vi.mocked(ipcMain.handle).mock.calls.find(([channel]) => channel === CHANNELS.pluginStudio.previewInstallFromFile);
    if (!registration) throw new Error("Studio preview handler was not registered");
    const [, preview] = registration;
    vi.mocked(dialog.showOpenDialog).mockResolvedValue({ canceled: false, filePaths: ["C:\\selected"] });

    // Exercise the ordinary adapter with zero IDs while retaining the drive classifier.
    const fixturePath = (path: unknown): unknown => typeof path === "string" && path.startsWith("C:\\")
      ? join(root, ...path.slice(3).split(/[\\/]+/u)) : path;
    const fixtureStat = async (path: Parameters<typeof fs.lstat>[0]) => {
      const info = await actualFs.lstat(fixturePath(path) as string, { bigint: true });
      info.ino = 0n;
      return info;
    };
    vi.mocked(fs.lstat).mockImplementation(fixtureStat as typeof fs.lstat);
    vi.mocked(fs.readdir).mockImplementation(((path, ...args) => Reflect.apply(actualFs.readdir, undefined, [fixturePath(path), ...args])) as typeof fs.readdir);
    vi.mocked(fs.open).mockImplementation(async (path, ...args) => {
      const file = await actualFs.open(fixturePath(path) as string, ...args);
      const stat = file.stat.bind(file);
      file.stat = (async (...options: Parameters<typeof stat>) => {
        const info = await stat(...options);
        info.ino = 0n;
        return info;
      }) as typeof file.stat;
      return file;
    });
    vi.mocked(accessSync).mockImplementation((path, mode) => {
      if (path !== helper) actualAccessSync(path, mode);
    });
    launch.mockImplementation(((file: string, args: string[], options: ExecFileOptionsWithBufferEncoding,
      callback: (error: Error | null, stdout: Buffer, stderr: Buffer) => void) => {
      if (file !== helper) return Reflect.apply(actualProcess.execFile, undefined, [file, args, options, callback]);
      if (args[0] === "C:") callback(null, Buffer.from("\\Device\\HarddiskVolume1\r\n"), Buffer.alloc(0));
      else queueMicrotask(() => callback(Object.assign(new Error("Native capture returned exit 7"), { code: 7 }), Buffer.alloc(0), Buffer.alloc(0)));
      return {} as ChildProcess;
    }) as typeof execFile);

    setProcessPlatform("win32");
    const restoreResources = await unregisterHostResources();
    await expect(preview(hostFrameEvent())).resolves.toMatchObject({ ok: false, message: /: host-resources-unavailable$/u });
    expect(launch).not.toHaveBeenCalled();

    restoreResources();
    const registered = await preview(hostFrameEvent());
    expect(registered, JSON.stringify(registered)).toMatchObject({ ok: true, value: { name: "team-kit" } });
    expect(launch).toHaveBeenCalledWith(helper, ["C:"], expect.any(Object), expect.any(Function));
    expect(launch.mock.calls.filter(([file, args]) => file === helper && Array.isArray(args) && args[0] !== "C:")).toEqual([]);
    expect(vi.mocked(fs.open).mock.calls.map(([path]) => path)).toEqual(["C:\\selected\\plugin.json"]);
    expect(fs.readdir).toHaveBeenCalledWith("C:\\", { withFileTypes: true });
  } finally {
    setProcessPlatform(originalPlatform);
    vi.resetAllMocks();
    await actualFs.rm(root, { recursive: true, force: true });
  }
});
