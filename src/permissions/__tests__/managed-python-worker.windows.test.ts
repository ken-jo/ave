import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { cp } from "node:fs/promises";
import { dirname, join, parse, resolve } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, type TestContext, vi } from "vitest";
import { resolveUvTarget } from "../../../scripts/uv-targets.mjs";
import { configureHostResources } from "../../main/host-resources.js";
import { createMxcHolderRequest } from "../../__tests__/support/mxc-supervisor.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { canCreateSymlinks } from "../../__tests__/support/symlink-capability.js";
import { protectAveHomeFixture, testRunHome } from "../../__tests__/support/ave-home-privacy.js";
import * as aveHomeAuthority from "../../shared/ave-home-authority.js";
import { win32SystemBinary } from "../../shared/ave-home.js";
import { TOOL_TIMEOUT_POLICY } from "../../shared/tool-timeout-policy.js";
import { windowsCommandLine } from "../../shared/windows-command-line.js";
import * as windowsPathFacts from "../../shared/windows-path-facts.js";
import { windowsPowerShellEnv } from "../../shared/windows-powershell-env.js";
import { assertManagedPythonBootstrap, assertOrdinaryManagedPythonPath, managedPythonBootstrapPath, managedPythonMarkerMatches, selectManagedPythonWorker } from "../managed-python-worker.js";
import { prepareManagedPythonBootstrap } from "../managed-python-bootstrap-publish.js";
import { parseMxcHolderCommand } from "../mxc-holder-command.js";
import { holdMxcSupervisorImage } from "../mxc-supervisor-image-hold.js";
import { SHELL_FLOOR_INPUT_LIMIT, shellFloorInputExceeded } from "../rules/shell-floor-policy.js";
import { prepareShellFloorInput } from "../rules/shell-literal-data.js";
import { MAX_LITERAL_COMMAND_LENGTH } from "../rules/shell-prefix-values.js";

const FORBID_INET = `
import os
import socket
import sys

def guard(event, args):
    if event == "socket.__new__" and args[1] in (socket.AF_INET, socket.AF_INET6):
        os.write(2, b"Unexpected INET socket\\n")
        os._exit(79)

sys.addaudithook(guard)
`;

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
    root = realpathSync.native(mkdtempSync(join(testRunHome(), "managed python's 예제 ")));
    vi.stubEnv("AVE_HOME", join(root, "home"));
    const environment = join(root, "home", "runtime", "python-envs", `${selection.target}-py312-${selection.lockDigest.slice(0, 24)}`);
    image = join(environment, "python", selection.build, "python.exe");
    launcher = join(environment, "venv", "Scripts", "python.exe");
    marker = join(environment, "venv", ".ready");
    script = join(root, "payload", "worker.py");
    for (const file of [image, launcher, script]) {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, "fixture");
    }
    writeFileSync(marker, JSON.stringify(selection));
    protectAveHomeFixture(join(root, "home"));
    protectAveHomeFixture(join(root, "home", "runtime"));
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await cleanupTmpDir(root);
  });

  it("selects the base with a fixed bootstrap and keeps payload arguments separate", async () => {
    const worker = { workerId: "indexer", control: "stdio-control-v1", command: launcher,
      args: [script, "one two", "--flag"], allowReadPaths: [dirname(script)] } as const;
    const bootstrapPath = await prepareManagedPythonBootstrap(image);
    const assertCurrent = () => assertManagedPythonBootstrap(image);
    const sitePackages = join(dirname(dirname(launcher)), "Lib", "site-packages");
    const binding = { launcher, image, sitePackages, assertCurrent };
    const effective = selectManagedPythonWorker(worker, binding);
    expect(effective.command).toBe(image);
    expect(effective.args?.slice(0, 4)).toEqual(["-I", "-S", "-B", "-c"]);
    expect(effective.args?.slice(5)).toEqual([bootstrapPath, sitePackages, dirname(script), script, "one two", "--flag"]);
    const { command } = createMxcHolderRequest(effective.command, effective.args);
    expect(parseMxcHolderCommand(command)?.originalImage).toBe(image);
    expect(parseMxcHolderCommand(command)?.originalLine).toBe(windowsCommandLine(image, effective.args ?? []));
    const subjectFor = (spec: typeof effective) => [spec.command, ...(spec.args ?? [])]
      .map((arg) => `'${arg.replaceAll("'", "'\\''")}'`).join(" ");
    const subject = subjectFor(effective);
    expect(subject.length).toBeLessThan(MAX_LITERAL_COMMAND_LENGTH);
    expect(subject.length).toBeLessThan(SHELL_FLOOR_INPUT_LIMIT / 2);
    expect(shellFloorInputExceeded(subject)).toBe(false);
    expect(prepareShellFloorInput(subject, "bash")).not.toBeNull();
    const longer = selectManagedPythonWorker({ ...worker, args: [script, "data".repeat(500)] }, binding);
    expect(shellFloorInputExceeded(subjectFor(longer))).toBe(false);
    for (const command of [launcher, image]) {
      expect(() => selectManagedPythonWorker({ ...worker, command })).toThrow(expect.objectContaining({ code: "managed-python-unverified" }));
    }
    expect(() => selectManagedPythonWorker({ ...worker, command: image }, binding)).toThrow(expect.objectContaining({ code: "managed-python-unverified" }));
    expect(() => selectManagedPythonWorker({ ...worker, allowReadPaths: [] }, binding)).toThrow(expect.objectContaining({ code: "managed-python-unverified" }));
    const ordinary = { ...worker, command: join(root, "installed", "worker.exe") };
    expect(selectManagedPythonWorker(ordinary)).toBe(ordinary);
  });

  it("installs the event proactor before loading any managed worker payload", async () => {
    const path = await prepareManagedPythonBootstrap(image);
    const binding = { image, launcher, sitePackages: dirname(launcher), assertCurrent: () => assertManagedPythonBootstrap(image) };
    const worker = { workerId: "fixture", control: "stdio-control-v1", command: launcher,
      args: [script], allowReadPaths: [dirname(script)] } as const;
    const bootstrap = selectManagedPythonWorker(worker, binding).args?.[4];
    if (bootstrap === undefined) throw new Error("Expected a managed Python bootstrap argument");
    const otherArgs = selectManagedPythonWorker({ ...worker, workerId: "other" }, binding).args;
    if (!otherArgs) throw new Error("Expected managed Python worker arguments");
    expect(otherArgs[4]).toBe(bootstrap);
    for (const character of ["\0", "\r", "\n"]) expect(bootstrap).not.toContain(character);
    expect(otherArgs[5]).toBe(path);
    expect(bootstrap).toMatch(/exec\(data\).*sys\.path\.extend.*runpy\.run_path/u);
    const contents = readFileSync(path, "utf8");
    expect(contents).toContain("asyncio.set_event_loop_policy(EventProactorPolicy())");
    expect(contents).toContain("_loop_factory = EventProactorLoop");
    expect(contents).toContain("_proactor.wait_for_handle(self._wake_event)");
    expect(contents).toContain("expected_self_pipe_fingerprints = {");
    expect(contents).not.toMatch(/\r|socketpair|AF_INET|super\(\)\._make_self_pipe/u);
    expect(path).toBe(join(dirname(dirname(image)), `ave-selfpipe-${createHash("sha256").update(contents).digest("hex")}.py`));
    expect(bootstrap).toContain("ManagedPythonSelfPipeUnavailable");
    expect(bootstrap).toContain("os._exit(78)");
  });

  async function pinnedInterpreter(context: TestContext, payload: string) {
    const source = process.env.AVE_TEST_MXC_MANAGED_PYTHON_ENV;
    if (source === undefined) {
      context.skip("Set AVE_TEST_MXC_MANAGED_PYTHON_ENV to a provisioned managed runtime environment");
      return;
    }
    const build = join(source, "python", selection.build);
    if (!source || !existsSync(join(build, "python.exe"))) throw new Error(`AVE_TEST_MXC_MANAGED_PYTHON_ENV has no pinned interpreter: ${build}`);
    await cp(build, dirname(image), { recursive: true });
    const path = await prepareManagedPythonBootstrap(image);
    writeFileSync(script, payload);
    const effective = selectManagedPythonWorker({
      workerId: "interpreter", control: "stdio-control-v1", command: launcher,
      args: [script, 'space and quote "value"'], allowReadPaths: [dirname(script)],
    }, { image, launcher, sitePackages: dirname(launcher), assertCurrent: () => assertManagedPythonBootstrap(image) });
    const [isolated, noSite, noBytecode, command, bootstrap, ...payloadArgs] = effective.args ?? [];
    if (!isolated || !noSite || !noBytecode || !command || !bootstrap) throw new Error("Expected managed Python worker arguments");
    const options = { encoding: "utf8", timeout: 10_000, windowsHide: true } as const;
    expect(payloadArgs[0]).toBe(path);
    return (patch = "") => spawnSync(image, [isolated, noSite, noBytecode, command,
      `exec(${JSON.stringify(FORBID_INET)}); ${patch ? `exec(${JSON.stringify(patch)}); ` : ""}${bootstrap}`, ...payloadArgs], options);
  }

  it("ends the worker when an interrupt lands right after a loop re-checks the wakeup fd", async (context) => {
    const runPython = await pinnedInterpreter(context, `
import asyncio

async def main():
    return 42

try:
    asyncio.run(main())
except KeyboardInterrupt:
    pass
print("payload-continued", flush=True)
`);
    if (!runPython) return;
    const interrupted = runPython(
      "import signal; _set = signal.set_wakeup_fd; _calls = [0]\n" +
        "def _interrupt_after_set(fd, **kw):\n" +
        "    previous = _set(fd, **kw)\n" +
        "    _calls[0] += 1\n" +
        "    if _calls[0] == 2:\n" +
        "        raise KeyboardInterrupt\n" +
        "    return previous\n" +
        "signal.set_wakeup_fd = _interrupt_after_set",
    );
    expect(interrupted.error).toBeUndefined();
    expect(interrupted.status, interrupted.stderr).toBe(78);
    expect(interrupted.stdout).not.toContain("payload-continued");
    expect(interrupted.stderr).toContain("ManagedPythonSelfPipeUnavailable stage=bridge-setup-failed");
    expect(interrupted.stderr).not.toContain("Unexpected INET socket");
  });

  it("uses the event policy in the pinned interpreter and fails closed on incompatible runtimes or event creation failure", async (context) => {
    const runPython = await pinnedInterpreter(context, `
import asyncio
import signal
import sys
import threading
from concurrent.futures import ThreadPoolExecutor

assert sys.argv[1:] == ["space and quote \\"value\\""]

async def main():
    return 42

for _ in range(3):
    assert asyncio.run(main()) == 42

with ThreadPoolExecutor(max_workers=1) as executor:
    assert executor.submit(lambda: asyncio.run(main())).result(3) == 42

loop = asyncio.new_event_loop()
timed_out = threading.Event()
sender = threading.Timer(0.1, signal.raise_signal, args=(signal.SIGINT,))
previous_handler = signal.signal(signal.SIGINT, lambda *_: loop.stop())

def stop_on_timeout():
    timed_out.set()
    loop.stop()

try:
    loop.call_later(3, stop_on_timeout)
    loop.call_soon(sender.start)
    loop.run_forever()
    assert not timed_out.is_set(), "The signal did not wake the loop"
finally:
    sender.cancel()
    if sender.ident is not None:
        sender.join()
    signal.signal(signal.SIGINT, previous_handler)
    loop.close()
print(42)
`);
    if (!runPython) return;
    const run = runPython();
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
        patch: "from asyncio.proactor_events import BaseProactorEventLoop; BaseProactorEventLoop.__init__ = lambda self, proactor: socket.socket()",
        diagnostic: "stage=compatibility BaseProactorEventLoop.__init__ code fingerprint mismatch",
      },
      {
        patch: "import asyncio; asyncio.ProactorEventLoop = type('DriftedProactorEventLoop', (asyncio.ProactorEventLoop,), {'__init__': lambda self, proactor=None: socket.socket()})",
        diagnostic: "stage=compatibility asyncio.ProactorEventLoop identity mismatch",
      },
      {
        patch: "import _overlapped; _overlapped.CreateEvent = lambda EventAttributes, ManualReset, InitialState, Name, /: None",
        diagnostic: "stage=loop-create",
      },
    ];
    for (const { patch, diagnostic } of failures) {
      const refused = runPython(patch);
      expect(refused.error).toBeUndefined();
      expect(refused.status).toBe(78);
      expect(refused.stdout).toBe("");
      expect(refused.stderr).toContain(`ManagedPythonSelfPipeUnavailable ${diagnostic}`);
      expect(refused.stderr).not.toContain("Unexpected INET socket");
    }
  });

  for (const [name, stage, patch] of [
    ["pipe creation fails", "bridge-setup-failed", `
import os

def fail_pipe():
    raise OSError("pipe unavailable")

os.pipe = fail_pipe
`],
    ["reader start fails", "bridge-setup-failed", `
import threading

def fail_start(self):
    raise RuntimeError("reader unavailable")

threading.Thread.start = fail_start
`],
    ["registration is interrupted", "bridge-setup-failed", `
import signal

def interrupt_registration(*args, **kwargs):
    raise KeyboardInterrupt

signal.set_wakeup_fd = interrupt_registration
`],
    ["the wakeup fd already has an owner", "wakeup-fd-owned", `
import os
import signal

read_fd, write_fd = os.pipe()
os.set_blocking(write_fd, False)
signal.set_wakeup_fd(write_fd)
`],
  ] as const) {
    it(`exits before loading the payload when ${name}`, async (context) => {
      const run = (await pinnedInterpreter(context, 'print("payload ran", flush=True)'))?.(patch);
      if (!run) return;
      expect(run.error).toBeUndefined();
      expect(run.status, run.stderr).toBe(78);
      expect(run.stdout).toBe("");
      expect(run.stderr).toContain(`ManagedPythonSelfPipeUnavailable stage=${stage}`);
      expect(run.stderr).not.toContain("Unexpected INET socket");
    });
  }

  it("refuses a later main-thread loop after the signal bridge is displaced", async (context) => {
    const run = (await pinnedInterpreter(context, `
import asyncio
import os
import signal

asyncio.run(asyncio.sleep(0))
print("first loop completed", flush=True)
read_fd, other_fd = os.pipe()
os.set_blocking(other_fd, False)
signal.set_wakeup_fd(other_fd)
asyncio.run(asyncio.sleep(0))
`))?.();
    if (!run) return;
    expect(run.error).toBeUndefined();
    expect(run.status, run.stderr).toBe(78);
    expect(run.stdout.trim()).toBe("first loop completed");
    expect(run.stderr).toContain("ManagedPythonSelfPipeUnavailable stage=wakeup-fd-owned");
    expect(run.stderr).not.toContain("Unexpected INET socket");
  });

  for (const [name, payload] of [
    ["constructs Windows proactor loop aliases without INET sockets", `
import asyncio
from asyncio import windows_events

constructors = [asyncio.ProactorEventLoop, windows_events.ProactorEventLoop]
if hasattr(windows_events, "EventLoop"):
    constructors.append(windows_events.EventLoop)
for constructor in constructors:
    loop = constructor()
    try:
        assert loop.run_until_complete(asyncio.sleep(0, result=42)) == 42
    finally:
        loop.close()
`],
    ["keeps the event proactor after resetting or replacing the default policy", `
import asyncio
from asyncio import windows_events

for policy in (None, asyncio.DefaultEventLoopPolicy(), asyncio.WindowsProactorEventLoopPolicy(),
               windows_events.DefaultEventLoopPolicy(), windows_events.WindowsProactorEventLoopPolicy()):
    asyncio.set_event_loop_policy(policy)
    loop = asyncio.new_event_loop()
    try:
        assert loop.run_until_complete(asyncio.sleep(0, result=42)) == 42
    finally:
        loop.close()
`],
    ["closes a main-thread loop's wake event from a background thread", `
import asyncio
import _winapi
from concurrent.futures import ThreadPoolExecutor

loop = asyncio.new_event_loop()
handle = loop._wake_event
with ThreadPoolExecutor(max_workers=1) as executor:
    executor.submit(loop.close).result(3)
assert loop.is_closed() and loop._wake_event is None
try:
    _winapi.WaitForSingleObject(handle, 0)
except OSError as error:
    assert error.winerror == 6, error
else:
    raise AssertionError("The closed loop's wake event is still open")
`],
    ["wakes the surviving loop by signal after a background thread closes many loops", `
import asyncio
from concurrent.futures import ThreadPoolExecutor
import signal
import threading
import time

def close_loops(loops):
    for loop in loops:
        loop.close()

def raise_signal():
    signal.raise_signal(signal.SIGINT)

loops = [asyncio.new_event_loop() for _ in range(128)]
live_loop = asyncio.new_event_loop()
previous_handler = signal.signal(signal.SIGINT, lambda *_: live_loop.stop())
sender = threading.Timer(0.1, raise_signal)
timed_out = threading.Event()

def stop_on_timeout():
    timed_out.set()
    live_loop.stop()

try:
    with ThreadPoolExecutor(max_workers=1) as executor:
        closing = executor.submit(close_loops, loops)
        time.sleep(0.25)
        closing.result(3)
    assert all(loop.is_closed() and loop._wake_event is None for loop in loops)
    live_loop.call_later(3, stop_on_timeout)
    live_loop.call_soon(sender.start)
    live_loop.run_forever()
    assert not timed_out.is_set(), "The signal did not wake the live loop"
finally:
    sender.cancel()
    if sender.ident is not None:
        sender.join()
    signal.signal(signal.SIGINT, previous_handler)
    live_loop.close()
`],
  ] as const) {
    it(name, async (context) => {
      const run = (await pinnedInterpreter(context, payload))?.();
      if (!run) return;
      expect(run.error).toBeUndefined();
      expect(run.status, run.stderr).toBe(0);
      expect(run.stderr).toBe("");
    });
  }

  it("fails before the payload when the verified bootstrap is replaced or removed", async (context) => {
    const runPython = await pinnedInterpreter(context, 'print("payload ran", flush=True)');
    if (!runPython) return;
    const path = await prepareManagedPythonBootstrap(image);
    const original = readFileSync(path);
    const substitute = Buffer.from('print("substitute ran", flush=True)\n');
    const changed = Buffer.alloc(original.length, 0x20);
    substitute.copy(changed);
    for (const bytes of [changed, original.subarray(0, -1), Buffer.concat([original, Buffer.from("x")]), undefined]) {
      if (bytes) writeFileSync(path, bytes);
      else unlinkSync(path);
      expect(() => assertManagedPythonBootstrap(image)).toThrow(expect.objectContaining({ code: "managed-python-unverified" }));
      const refused = runPython();
      expect(refused.error).toBeUndefined();
      expect(refused.status, refused.stderr).toBe(78);
      expect(refused.stdout).toBe("");
      expect(refused.stderr).toContain("ManagedPythonSelfPipeUnavailable stage=compatibility");
    }
  });

  it("allows an AppContainer read ACE and refuses an extra writer even with matching bytes", async () => {
    const path = await prepareManagedPythonBootstrap(image);
    const contents = readFileSync(path);
    const addGrant = (sid: string, rights: string) => {
      const script = "$ErrorActionPreference='Stop'; "
        + "$acl=[System.IO.File]::GetAccessControl($env:AVE_TEST_TARGET); "
        + `$acl.AddAccessRule([System.Security.AccessControl.FileSystemAccessRule]::new([System.Security.Principal.SecurityIdentifier]::new('${sid}'), '${rights}', 'Allow')); `
        + "[System.IO.File]::SetAccessControl($env:AVE_TEST_TARGET, $acl)";
      const result = spawnSync(win32SystemBinary("WindowsPowerShell/v1.0/powershell"), ["-NoProfile", "-NonInteractive", "-Command", script], {
        windowsHide: true, encoding: "utf8", timeout: TOOL_TIMEOUT_POLICY.windowsAclRequestMs,
        env: windowsPowerShellEnv({ ...process.env, AVE_TEST_TARGET: path }),
      });
      expect(result.status, result.error?.message ?? result.stderr).toBe(0);
    };
    addGrant("S-1-15-2-1", "ReadAndExecute"); // All Application Packages
    expect(() => assertManagedPythonBootstrap(image)).not.toThrow();
    expect(await prepareManagedPythonBootstrap(image)).toBe(path);
    const cleanDacl = windowsPathFacts.readWindowsDacls([path])[0]?.dacl;
    if (!cleanDacl) throw new Error("Expected a readable fixture DACL");

    addGrant("S-1-1-0", "WriteData"); // Everyone
    const unverified = expect.objectContaining({ code: "managed-python-unverified", reason: expect.stringContaining("untrusted writer") });
    expect(() => assertManagedPythonBootstrap(image)).toThrow(unverified);
    await expect(prepareManagedPythonBootstrap(image)).rejects.toThrow(unverified);
    expect(readFileSync(path)).toEqual(contents);

    // Report the earlier clean DACL with fresh path metadata so the retained handle decides admission.
    const [facts] = windowsPathFacts.readWindowsDacls([path]);
    if (!facts) throw new Error("Expected fresh fixture path facts");
    const pathDacl = vi.spyOn(windowsPathFacts, "readWindowsDacls").mockReturnValueOnce([{ ...facts, dacl: cleanDacl }]);
    try {
      expect(() => assertManagedPythonBootstrap(image)).toThrow(unverified);
      expect(pathDacl).toHaveBeenCalledWith([path]);
    } finally {
      pathDacl.mockRestore();
    }
  });

  it.each([true, false])("verifies a competing publisher after a create-only collision (valid=%s)", async (valid) => {
    const path = managedPythonBootstrapPath(image);
    expect(existsSync(path)).toBe(false);
    const create = aveHomeAuthority.createAveHomeAuthorityFileIf;
    let winner: { contents: string; ino: bigint; mtimeNs: bigint } | undefined;
    const publisher = vi.spyOn(aveHomeAuthority, "createAveHomeAuthorityFileIf")
      .mockImplementationOnce(async (destination, source, precondition) => {
        const result = await create(destination, source, () => {
          const allowed = precondition();
          expect(allowed).toBe(true);
          expect(existsSync(path)).toBe(false);
          const contents = valid ? source : `#${source.slice(1)}`;
          writeFileSync(path, contents, { flag: "wx" });
          const { ino, mtimeNs } = statSync(path, { bigint: true });
          winner = { contents, ino, mtimeNs };
          return allowed;
        });
        expect(result).toBe("skipped");
        return result;
      });
    try {
      if (valid) expect(await prepareManagedPythonBootstrap(image)).toBe(path);
      else await expect(prepareManagedPythonBootstrap(image)).rejects.toThrow(expect.objectContaining({
        code: "managed-python-unverified", reason: "self-pipe bootstrap digest mismatch",
      }));
      expect(publisher).toHaveBeenCalledTimes(1);
      if (!winner) throw new Error("Expected the competing publisher to create the bootstrap");
      expect(readFileSync(path, "utf8")).toBe(winner.contents);
      expect(statSync(path, { bigint: true })).toMatchObject({ ino: winner.ino, mtimeNs: winner.mtimeNs });
    } finally {
      publisher.mockRestore();
    }
  });

  it("refuses a bootstrap with a leaf or ancestor reparse point even when the target has matching bytes", async () => {
    const path = await prepareManagedPythonBootstrap(image);
    const pythonDir = dirname(path);
    const realPythonDir = join(dirname(pythonDir), "ordinary-python");
    renameSync(pythonDir, realPythonDir);
    symlinkSync(realPythonDir, pythonDir, "junction");
    const unverified = expect.objectContaining({ code: "managed-python-unverified", reason: expect.any(String) });
    expect(() => assertManagedPythonBootstrap(image)).toThrow(unverified);
    await expect(prepareManagedPythonBootstrap(image)).rejects.toThrow(unverified);
    unlinkSync(pythonDir);
    renameSync(realPythonDir, pythonDir);

    const target = join(pythonDir, "ordinary-bootstrap.py");
    renameSync(path, target);
    if (canCreateSymlinks()) symlinkSync(target, path, "file");
    else symlinkSync(pythonDir, path, "junction");
    expect(() => assertManagedPythonBootstrap(image)).toThrow(unverified);
    await expect(prepareManagedPythonBootstrap(image)).rejects.toThrow(unverified);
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
