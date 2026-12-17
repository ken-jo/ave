import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, parse, resolve } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveUvTarget } from "../../../scripts/uv-targets.mjs";
import { configureHostResources } from "../../main/host-resources.js";
import { createMxcHolderRequest } from "../../__tests__/support/mxc-supervisor.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { canCreateSymlinks } from "../../__tests__/support/symlink-capability.js";
import { assertOrdinaryManagedPythonPath, managedPythonMarkerMatches, selectManagedPythonWorker } from "../managed-python-worker.js";
import { parseMxcHolderCommand } from "../mxc-holder-command.js";
import { holdMxcSupervisorImage } from "../mxc-supervisor-image-hold.js";

describe.runIf(process.platform === "win32")("managed Python worker on NTFS", () => {
  let root: string;
  let image: string;
  let launcher: string;
  let marker: string;
  let script: string;
  const pin = resolveUvTarget("win32", "x64").managedPython;
  if (!pin) throw new Error("Expected a managed Python pin for Windows x64");
  const selection = { lockDigest: "a".repeat(64), target: "win32-x64", build: pin.key };

  beforeAll(() => configureHostResources({ resourcePath: resolve("resources"), isPackaged: false }));

  beforeEach(() => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), "managed python ")));
    vi.stubEnv("AVE_HOME", join(root, "home"));
    const environment = join(root, "home", "runtime", "python-envs", "environment");
    image = join(environment, "python", selection.build, "python.exe");
    launcher = join(environment, "venv", "Scripts", "python.exe");
    marker = join(environment, "venv", ".ready");
    script = join(root, "payload", "worker.py");
    for (const file of [image, launcher, script]) {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, "fixture");
    }
    writeFileSync(marker, JSON.stringify(selection));
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await cleanupTmpDir(root);
  });

  it("selects the base with a fixed bootstrap and keeps payload arguments separate", () => {
    const worker = { workerId: "indexer", control: "stdio-control-v1", command: launcher,
      args: [script, "one two", "--flag"], allowReadPaths: [dirname(script)] } as const;
    const assertCurrent = () => assertOrdinaryManagedPythonPath(image, false);
    const sitePackages = join(dirname(dirname(launcher)), "Lib", "site-packages");
    const binding = { launcher, image, sitePackages, assertCurrent };
    const effective = selectManagedPythonWorker(worker, binding);
    expect(effective.command).toBe(image);
    expect(effective.args?.slice(0, 4)).toEqual(["-I", "-S", "-B", "-c"]);
    expect(effective.args?.slice(5)).toEqual([sitePackages, dirname(script), script, "one two", "--flag"]);
    const { command } = createMxcHolderRequest(effective.command, effective.args);
    expect(parseMxcHolderCommand(command)?.originalImage).toBe(image);
    for (const command of [launcher, image]) {
      expect(() => selectManagedPythonWorker({ ...worker, command })).toThrow(expect.objectContaining({ code: "managed-python-unverified" }));
    }
    expect(() => selectManagedPythonWorker({ ...worker, command: image }, binding)).toThrow(expect.objectContaining({ code: "managed-python-unverified" }));
    expect(() => selectManagedPythonWorker({ ...worker, allowReadPaths: [] }, binding)).toThrow(expect.objectContaining({ code: "managed-python-unverified" }));
    const ordinary = { ...worker, command: join(root, "installed", "worker.exe") };
    expect(selectManagedPythonWorker(ordinary)).toBe(ordinary);
  });

  it("installs the event proactor before loading any managed worker payload", () => {
    const binding = { image, launcher, sitePackages: dirname(launcher), assertCurrent: () => {} };
    const worker = { workerId: "fixture", control: "stdio-control-v1", command: launcher,
      args: [script], allowReadPaths: [dirname(script)] } as const;
    const bootstrap = selectManagedPythonWorker(worker, binding).args?.[4];
    if (bootstrap === undefined) throw new Error("Expected a managed Python bootstrap argument");
    const otherArgs = selectManagedPythonWorker({ ...worker, workerId: "other" }, binding).args;
    if (!otherArgs) throw new Error("Expected managed Python worker arguments");
    expect(otherArgs[4]).toBe(bootstrap);
    for (const character of ["\0", "\r", "\n"]) expect(bootstrap).not.toContain(character);
    expect(bootstrap).toMatch(/asyncio\.set_event_loop_policy\(EventProactorPolicy\(\)\).*sys\.path\.extend.*runpy\.run_path/u);
    expect(bootstrap).toContain("return EventProactorLoop()");
    expect(bootstrap).toContain("_proactor.wait_for_handle(self._wake_event)");
    expect(bootstrap).not.toMatch(/socketpair|AF_INET|super\(\)\._make_self_pipe/u);
    expect(bootstrap).toContain("ManagedPythonSelfPipeUnavailable");
    expect(bootstrap).toContain("os._exit(78)");
  });

  it("uses the event policy in the pinned interpreter and fails closed on incompatible runtimes or event creation failure", (context) => {
    const source = process.env.AVE_TEST_MXC_MANAGED_PYTHON_ENV;
    const executable = source && join(source, "python", selection.build, "python.exe");
    if (!executable || !existsSync(executable)) {
      context.skip("Set AVE_TEST_MXC_MANAGED_PYTHON_ENV to a provisioned managed runtime environment");
      return;
    }
    writeFileSync(script, `
import asyncio
import socket
import sys
import threading

def guard(event, args):
    if event == "socket.__new__" and args[1] in (socket.AF_INET, socket.AF_INET6):
        raise AssertionError("Unexpected INET socket")

sys.addaudithook(guard)
assert sys.argv[1:] == ["space and quote \\"value\\""]

async def main():
    return 42

for _ in range(3):
    assert asyncio.run(main()) == 42

def thread_loop():
    loop = asyncio.new_event_loop()
    try:
        print(loop.run_until_complete(main()))
    finally:
        loop.close()

thread = threading.Thread(target=thread_loop)
thread.start()
thread.join()
`);
    const effective = selectManagedPythonWorker({
      workerId: "interpreter", control: "stdio-control-v1", command: launcher,
      args: [script, 'space and quote "value"'], allowReadPaths: [dirname(script)],
    }, { image: executable, launcher, sitePackages: dirname(launcher), assertCurrent: () => {} });
    if (!effective.args) throw new Error("Expected managed Python worker arguments");
    const args = [...effective.args];
    const options = { encoding: "utf8", timeout: 10_000, windowsHide: true } as const;
    const run = spawnSync(executable, args, options);
    expect(run.error).toBeUndefined();
    expect(run.stderr).toBe("");
    expect(run.stdout.trim()).toBe("42");
    expect(run.status).toBe(0);

    const [, version] = selection.build.split("-");
    const failures = [
      {
        patch: "import sys; sys.version_info = (0, 0, 0, 'final', 0)",
        diagnostic: `stage=compatibility version 0.0.0 != ${version}`,
      },
      {
        patch: "from asyncio.proactor_events import BaseProactorEventLoop; BaseProactorEventLoop._write_to_self = lambda self, x: None",
        diagnostic: "stage=compatibility BaseProactorEventLoop._write_to_self signature (self, x) != (self)",
      },
      {
        patch: "import _overlapped; _overlapped.CreateEvent = lambda EventAttributes, ManualReset, InitialState, Name, /: None",
        diagnostic: "stage=loop-create",
      },
    ];
    for (const { patch, diagnostic } of failures) {
      const patchedArgs = [...args];
      patchedArgs[4] = `${patch}; ${args[4]}`;
      const refused = spawnSync(executable, patchedArgs, options);
      expect(refused.error).toBeUndefined();
      expect(refused.status).toBe(78);
      expect(refused.stdout).toBe("");
      expect(refused.stderr).toContain(`ManagedPythonSelfPipeUnavailable ${diagnostic}`);
    }
  });

  it("requires a parsed marker matching the selected build and full lock digest", () => {
    expect(managedPythonMarkerMatches(marker, selection)).toBe(true);
    for (const contents of ["{}", "{", JSON.stringify({ ...selection, lockDigest: selection.lockDigest.slice(0, 24) })]) {
      writeFileSync(marker, contents);
      expect(managedPythonMarkerMatches(marker, selection)).toBe(false);
    }
  });

  it("refuses an ancestor junction, a leaf reparse point and an outside image", async () => {
    const junction = join(dirname(dirname(image)), "junction");
    symlinkSync(dirname(image), junction, "junction");
    const leaf = join(dirname(image), "linked.exe");
    if (canCreateSymlinks()) symlinkSync(image, leaf, "file");
    else symlinkSync(dirname(image), leaf, "junction");
    const outside = join(root, "python.exe");
    writeFileSync(outside, "fixture");
    const install = join(root, "installed");
    mkdirSync(install);
    const { default: ffi } = await import("koffi");
    const kernel = ffi.load("kernel32.dll");
    const drive = parse(root).root;
    for (const reparse of [join(junction, "python.exe"), leaf]) {
      expect(() => assertOrdinaryManagedPythonPath(reparse, false)).toThrow(expect.objectContaining({ code: "managed-python-unverified" }));
      expect(() => holdMxcSupervisorImage(kernel, `"${reparse}"`, install, () => undefined, drive, reparse))
        .toThrow(expect.objectContaining({ code: "image-path-unverified" }));
    }
    expect(() => assertOrdinaryManagedPythonPath(outside, false)).toThrow(expect.objectContaining({ code: "managed-python-unverified" }));
  });

  it("holds only the selected inner image on its own volume and checks its bytes through the hold", async () => {
    const installRoot = join(root, "installed");
    mkdirSync(installRoot);
    const { default: ffi } = await import("koffi");
    const kernel = ffi.load("kernel32.dll");
    const drive = parse(root).root;
    const otherDrive = drive.toUpperCase() === "C:\\" ? "D:\\" : "C:\\";
    const command = `"${image}" -I -S -B`;
    const dacl = vi.fn(() => undefined);
    const digest = createHash("sha256").update(readFileSync(image)).digest("hex");
    expect(() => holdMxcSupervisorImage(kernel, `"${launcher}"`, installRoot, dacl, drive, image, digest))
      .toThrow(expect.objectContaining({ code: "image-path-unverified" }));
    expect(() => holdMxcSupervisorImage(kernel, command, installRoot, dacl, drive, image))
      .toThrow(expect.objectContaining({ code: "image-path-unverified" }));
    expect(() => holdMxcSupervisorImage(kernel, command, installRoot, dacl, drive, image, "0".repeat(64)))
      .toThrow(expect.objectContaining({ code: "image-path-unverified" }));
    const held = holdMxcSupervisorImage(kernel, command, `${otherDrive}Ave`, dacl, otherDrive, image, digest);
    const replacement = join(dirname(image), "renamed.exe");
    try {
      expect(held.command).toBe(command);
      expect(held.chain.at(-1)).toMatchObject({ path: image, identity: expect.stringMatching(/^[a-f0-9]{48}$/u) });
      expect(() => renameSync(image, replacement)).toThrow();
      expect(dacl).not.toHaveBeenCalled();
    } finally { held.release(); }
    renameSync(image, replacement);
  });
});
