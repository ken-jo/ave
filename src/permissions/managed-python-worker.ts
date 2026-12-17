import { readFileSync } from "node:fs";
import { win32 } from "node:path";
import { resolveUvTarget } from "../../scripts/uv-targets.mjs";
import { AVE_HOME_RUNTIME_DIRECTORY, aveHome } from "../shared/ave-home.js";
import { isWindowsPathAtOrUnder } from "../shared/windows-path-containment.js";
import { admitWindowsReparse, pinWindowsPaths, windowsPathKey } from "../shared/windows-path-facts.js";
import { ManagedPythonUnverifiedError } from "./mxc-extension-errors.js";
import type { PluginWorkerSpec } from "../plugins/public-contract.js";

const MANAGED_PYTHON_VERSION = resolveUvTarget("win32", "x64").managedPython?.key
  .match(/^cpython-(\d+\.\d+\.\d+)-/u)?.[1];

// Keep this source host-owned and run it before adding worker-controlled import paths.
const MANAGED_PYTHON_ASYNCIO = `
if sys.platform == "win32":
    import os

    def self_pipe_failed(stage, error, mismatch=None):
        try:
            winerror = getattr(error, "winerror", None)
            detail = f" winerror={winerror}" if type(winerror) is int else ""
            if mismatch is not None:
                detail += f" {mismatch}"
            os.write(2, f"ManagedPythonSelfPipeUnavailable stage={stage}{detail}\\n".encode("ascii", "backslashreplace"))
        finally:
            os._exit(78)

    try:
        if not expected_python_version:
            raise RuntimeError("managed CPython version pin is unavailable")
        if sys.implementation.name != "cpython":
            raise RuntimeError(f"implementation {sys.implementation.name} != cpython")
        version = ".".join(map(str, sys.version_info[:3]))
        if version != expected_python_version:
            raise RuntimeError(f"version {version} != {expected_python_version}")

        import asyncio
        import inspect
        import io
        import _overlapped
        import _winapi
        import threading
        from asyncio.proactor_events import BaseProactorEventLoop
        from asyncio.windows_events import _WaitHandleFuture

        def require_signature(owner, attribute, expected, read_signature=inspect.signature):
            name = f"{owner.__name__}.{attribute}"
            api = getattr(owner, attribute, None)
            if api is None:
                raise TypeError(f"{name} is missing")
            try:
                actual = str(read_signature(api)) if callable(api) else "<not callable>"
            except (TypeError, ValueError, AttributeError):
                actual = "<unavailable>"
            if actual != expected:
                raise TypeError(f"{name} signature {actual} != {expected}")

        hooks = (
            ("_make_self_pipe", "(self)"),
            ("_write_to_self", "(self)"),
            ("_loop_self_reading", "(self, f=None)"),
            ("_close_self_pipe", "(self)"),
            ("close", "(self)"),
        )
        for owner, signatures in (
            (BaseProactorEventLoop, hooks + (("__init__", "(self, proactor)"),)),
            (asyncio.ProactorEventLoop, hooks + (
                ("__init__", "(self, proactor=None)"), ("run_forever", "(self)"),
                ("is_closed", "(self)"), ("is_running", "(self)"),
            )),
            (asyncio.WindowsProactorEventLoopPolicy, (("__init__", "(self)"), ("new_event_loop", "(self)"))),
            (asyncio, (("set_event_loop_policy", "(policy)"),)),
            (asyncio.IocpProactor, (("wait_for_handle", "(self, handle, timeout=None)"),)),
            (_WaitHandleFuture, (
                ("cancel", "(self, msg=None)"), ("cancelled", "(self, /)"),
                ("remove_done_callback", "(self, fn, /)"), ("result", "(self, /)"),
            )),
            (_overlapped, (
                ("CreateEvent", "(EventAttributes, ManualReset, InitialState, Name, /)"),
                ("SetEvent", "(Handle, /)"), ("ResetEvent", "(Handle, /)"),
            )),
            (_winapi, (("CloseHandle", "(handle, /)"),)),
            (os, (("pipe", "()"), ("set_blocking", "(fd, blocking, /)"),
                  ("fdopen", "(fd, mode='r', buffering=-1, encoding=None, *args, **kwargs)"))),
            (io.FileIO, (("read", "(self, size=-1, /)"), ("close", "(self, /)"), ("fileno", "(self, /)"))),
            (threading.Thread, (
                ("__init__", "(self, group=None, target=None, name=None, args=(), kwargs=None, *, daemon=None)"),
                ("start", "(self)"), ("join", "(self, timeout=None)"), ("is_alive", "(self)"),
            )),
        ):
            for attribute, expected in signatures:
                require_signature(owner, attribute, expected)

        # Inspect cannot parse the native callback default. The lock exposes its signature in its docstring.
        require_signature(_WaitHandleFuture, "add_done_callback", "($self, fn, /, *, context=<unrepresentable>)",
                          lambda api: api.__text_signature__)
        require_signature(threading, "Lock", "allocate_lock() -> lock object",
                          lambda api: api.__doc__.splitlines()[0] if inspect.isbuiltin(api) and api.__doc__ else None)
    except Exception as error:
        self_pipe_failed("compatibility", error, str(error))

    try:
        class EventProactorLoop(asyncio.ProactorEventLoop):
            def __init__(self):
                try:
                    super().__init__()
                except Exception as error:
                    self_pipe_failed("loop-create", error)

            def _make_self_pipe(self):
                # These fields are populated by the base constructors before this hook runs.
                if type(getattr(self, "_proactor", None)) is not asyncio.IocpProactor:
                    self_pipe_failed("compatibility", None, "BaseProactorEventLoop._proactor is not an IocpProactor")
                if type(getattr(self, "_internal_fds", None)) is not int:
                    self_pipe_failed("compatibility", None, "BaseProactorEventLoop._internal_fds is not an int")
                self._wake_lock = threading.Lock()
                self._wake_wait = None
                self._signal_closing = False
                self._wake_event = _overlapped.CreateEvent(None, True, False, None)
                if not self._wake_event:
                    raise OSError("CreateEvent returned no handle")
                # The base loop registers the nonblocking write fd for main-thread signals.
                read_fd, write_fd = os.pipe()
                self._ssock = os.fdopen(read_fd, "rb", buffering=0)
                self._csock = os.fdopen(write_fd, "wb", buffering=0)
                os.set_blocking(write_fd, False)
                self._signal_reader = threading.Thread(target=self._bridge_signal, daemon=True)
                self._signal_reader.start()
                self._internal_fds += 1

            def _bridge_signal(self):
                try:
                    while self._ssock.read(1):
                        self._write_to_self()
                    if not self._signal_closing:
                        self_pipe_failed("signal-eof", None)
                except Exception as error:
                    self_pipe_failed("signal-read", error)

            def _write_to_self(self):
                try:
                    with self._wake_lock:
                        if self._wake_event is not None:
                            _overlapped.SetEvent(self._wake_event)
                except Exception as error:
                    self_pipe_failed("wake-write", error)

            def _loop_self_reading(self):
                try:
                    if self._wake_wait is None:
                        self._wake_wait = self._proactor.wait_for_handle(self._wake_event)
                        self._wake_wait.add_done_callback(self._event_ready)
                except Exception as error:
                    self_pipe_failed("wake-register", error)

            def _event_ready(self, future):
                if future.cancelled():
                    return
                try:
                    future.result()
                    with self._wake_lock:
                        _overlapped.ResetEvent(self._wake_event)
                    self._wake_wait = None
                    self._loop_self_reading()
                except Exception as error:
                    self_pipe_failed("wake-read", error)

            def close(self):
                if self.is_closed() or self.is_running():
                    return super().close()
                # Detach and cancel the IOCP wait before closing its event handle.
                if self._wake_wait is not None:
                    pending, self._wake_wait = self._wake_wait, None
                    pending.remove_done_callback(self._event_ready)
                    pending.cancel()
                super().close()
                with self._wake_lock:
                    _winapi.CloseHandle(self._wake_event)
                    self._wake_event = None

            def _close_self_pipe(self):
                self._signal_closing = True
                self._csock.close()
                self._signal_reader.join(2)
                if self._signal_reader.is_alive():
                    self_pipe_failed("signal-close", None)
                self._ssock.close()
                self._ssock = self._csock = None
                self._internal_fds -= 1

        class EventProactorPolicy(asyncio.WindowsProactorEventLoopPolicy):
            def new_event_loop(self):
                return EventProactorLoop()

        asyncio.set_event_loop_policy(EventProactorPolicy())
    except Exception as error:
        self_pipe_failed("policy-install", error)
`;

const PYTHON_WORKER_BOOTSTRAP = [
  "import runpy, sys",
  `expected_python_version = ${JSON.stringify(MANAGED_PYTHON_VERSION ?? "")}`,
  `exec(${JSON.stringify(MANAGED_PYTHON_ASYNCIO)})`,
  "site_packages, script_dir, script = sys.argv[1:4]",
  "sys.path.extend([site_packages, script_dir])",
  "sys.argv = [script, *sys.argv[4:]]",
  "runpy.run_path(script, run_name='__main__')",
].join("; ");

export interface ManagedPythonBinding {
  readonly image: string;
  readonly launcher: string;
  readonly sitePackages: string;
  assertCurrent(): void;
}

export function selectManagedPythonWorker(spec: PluginWorkerSpec, binding?: ManagedPythonBinding): PluginWorkerSpec {
  if (!binding) {
    const command = windowsPathKey(spec.command);
    if (isManagedPythonRuntimePath(command) && /\\python(?:w)?\.exe$/iu.test(command)) {
      throw new ManagedPythonUnverifiedError();
    }
    return spec;
  }
  const [script, ...args] = spec.args ?? [];
  if (spec.command !== binding.launcher || !script || !/^[a-z]:\\/iu.test(script) || win32.normalize(script) !== script) {
    throw new ManagedPythonUnverifiedError();
  }
  const scriptDir = win32.dirname(script);
  if (!spec.allowReadPaths?.some(root => isWindowsPathAtOrUnder(scriptDir, root))) throw new ManagedPythonUnverifiedError();
  binding.assertCurrent();
  return { ...spec, command: binding.image,
    args: ["-I", "-S", "-B", "-c", PYTHON_WORKER_BOOTSTRAP, binding.sitePackages, scriptDir, script, ...args] };
}

function isManagedPythonRuntimePath(path: string): boolean {
  return /^[a-z]:\\/iu.test(path)
    && isWindowsPathAtOrUnder(path, win32.join(aveHome(), AVE_HOME_RUNTIME_DIRECTORY));
}

export function assertOrdinaryManagedPythonPath(path: string, directory: boolean): void {
  try {
    const [facts] = pinWindowsPaths([path]);
    if (isManagedPythonRuntimePath(path) && win32.normalize(path) === path && facts?.exists === true
      && facts.directory === directory && facts.canonical !== null
      && windowsPathKey(facts.canonical) === windowsPathKey(path)
      && facts.ancestors.every(ancestor => ancestor.exists === true && ancestor.directory)
      && admitWindowsReparse(facts, "evidence") === true) return;
  } catch {
    // Native details and filesystem locations are private.
  }
  throw new ManagedPythonUnverifiedError();
}

export function managedPythonMarkerMatches(path: string, expected: Readonly<Record<string, string>>): boolean {
  try {
    assertOrdinaryManagedPythonPath(path, false);
    const marker: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (marker === null || typeof marker !== "object" || Array.isArray(marker)) return false;
    const fields = marker as Record<string, unknown>;
    return Object.entries(expected).every(([field, value]) => Object.hasOwn(fields, field) && fields[field] === value);
  } catch {
    return false;
  }
}
