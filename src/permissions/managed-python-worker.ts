import { lstatSync, readFileSync, readSync } from "node:fs";
import { createRequire } from "node:module";
import { win32 } from "node:path";
import type * as Ffi from "koffi";
import { resolveUvTarget } from "../../scripts/uv-targets.mjs";
import { sha256Hex } from "../lib/hex-digest-equal.js";
import { AVE_HOME_RUNTIME_DIRECTORY, aveHome } from "../shared/ave-home.js";
import { bindWindowsFileHandle, isWindowsReparseFreeHandle } from "../shared/verified-file-identity.js";
import { matchesWindowsConfigurationFacts, openWindowsConfigurationHandles, windowsConfigurationDirectoryEntries } from "../shared/windows-configuration-handles.js";
import { isWindowsPathAtOrUnder } from "../shared/windows-paths/containment.js";
import { admitWindowsReparse, pinWindowsPaths, readWindowsDacls, WINDOWS_ADMINISTRATORS_SID, WINDOWS_SYSTEM_SID, windowsPathKey, type WindowsPathFacts } from "../shared/windows-path-facts.js";
import { ManagedPythonUnverifiedError } from "./mxc-extension-errors.js";
import { hasUntrustedAclWriters } from "./mxc-install-acl.js";
import { createMxcImageDaclReader, type MxcImageDacl } from "./mxc-supervisor-image-dacl.js";
import type { PluginWorkerSpec } from "../plugins/public-contract.js";

export const MANAGED_PYTHON_VERSION = resolveUvTarget("win32", "x64").managedPython?.key
  .match(/^cpython-(\d+\.\d+\.\d+)-/u)?.[1];

// Bytecode fingerprints of the CPython proactor internals the shim overrides, generated from the pinned Windows runtime.
const MANAGED_PYTHON_SELF_PIPE_FINGERPRINTS: Readonly<Record<string, string>> = {
  "BaseProactorEventLoop.__init__":
    "8cdae9aa22537c83c4a3af73e06bad92c9acfb113e93507f4cf934d225deafcf",
  "BaseProactorEventLoop._make_self_pipe":
    "2787fce1b7e4a496144eeb86d12e46220ec91db1b0eddc2301cc98a00f399247",
  "BaseProactorEventLoop._write_to_self":
    "bee0796464a2c6fc65daa30d724a3939490abba724e724626c7f2cd2c49ead6b",
  "BaseProactorEventLoop._loop_self_reading":
    "5aedb8c9f4434b881a314d1194ea8007822648f8dda6b877f34e3c1a1ba3c88b",
  "BaseProactorEventLoop._close_self_pipe":
    "dcb73f59836c5f71ec9f12f07637a18524e92a945721e730bbe9c873ea8819fa",
  "BaseProactorEventLoop.close":
    "6a51ea29e7ac8d7fe207b4d0a756374b116c0c8765960a55fed2d038238a3994",
  "BaseProactorEventLoop._stop_accept_futures":
    "fea81183905f000eda6125ac47bbbf6e1a1c772e93137bb61183dab1c1024cf3",
  "BaseEventLoop.__init__":
    "a95ee736ef66aaaa3b46ef8c394f0fb9a970385e31a76385c734a76be23028c7",
  "BaseEventLoop.run_forever":
    "63e4f0fcbca55d73dcff1cb8350daf9ca4e740db9d74a5ed121011fee48c9aac",
  "BaseEventLoop.close":
    "0ede2994ea7e31be89409f69e422b61bc24c8d8ab9b799d3380efad354f3600e",
  "BaseEventLoop.is_closed":
    "25c00a3d58c4a2a21349f1d79efa43f0ac0f9abdfbf47ab35b2950b23228622c",
  "BaseEventLoop.is_running":
    "acc09097ff73ac1df8e576656ddc900d52a9553acb03032ea715d2347c460530",
  "BaseEventLoop.call_soon":
    "657001ab4940bf63fad54cc0838c4fbb74bd8b34a0681105816a2c3087df9008",
  "BaseEventLoop._call_soon":
    "7cc44011a94e16cd027f7a9b81cd9d288f71737034f07268e5bca9d69136a965",
  "BaseEventLoop._check_closed":
    "9db988590d5b8e399a0af23d26013e4c64165b664c6acdaa21d05276c49a63c9",
  "BaseEventLoop._check_running":
    "8f7a035f71a251f94af3d0a9fdfb87f6f97d229500ce4a2c9cee6426ea56ed85",
  "BaseEventLoop._run_once":
    "a5eefd4694be9ad6d0e6f75f7f3fac5d8452867706861a45443c5b3fa1501eab",
  "ProactorEventLoop.__init__":
    "043304ce65d11ce30589e52a3acf42577beb5cf640537a16fd431327e5754b01",
  "ProactorEventLoop.run_forever":
    "a1c2010bace0c44254a391bf97be34a1176731497d0e6a7313f1e98e9a3763ea",
  "IocpProactor.__init__":
    "a411496a5769a1d316868588b4b11a9ebd07df09052b57bb3f965b2b0b6104cb",
  "IocpProactor.set_loop":
    "01f015a9d44ad481468fcb9f5abc967dac03b44a4f9a11c0c81db3099ff00610",
  "IocpProactor.wait_for_handle":
    "dde9968f61597222761e86f93a364d2344b4eb3a08f725163777a771d79d9b49",
  "IocpProactor._wait_for_handle":
    "b60fe8d635c3ba0f335bc6fb616135d68deed0958d4dedf98be9ead515ee1aeb",
  "IocpProactor._wait_cancel":
    "c1fa5bb3a0bc850e6ffc112eb69e8126897d67c8e0ce79ad92a008cb66000634",
  "IocpProactor._unregister":
    "54ba61d44ede6724702a045e9054aefb20a35b0f7297d12c74d66678f6299552",
  "IocpProactor._check_closed":
    "9e44279712b015f2a93b0b7987f455480cb4e659418b6042930cdd29994adbe6",
  "IocpProactor.select":
    "b840b24f99548a50e130e9051a3f7a5f0d670ff6b152725900018079b6765685",
  "IocpProactor._poll":
    "fccd91d83b9775ec5a7b48797c9295774124c0435c656fb28f078f83d8f32476",
  "IocpProactor.close":
    "f63ea7c1fde26b234accd1cc24749cc72bac535083128f23a9ab48f2f98dc130",
  "_BaseWaitHandleFuture.__init__":
    "fee256af03929d298912673d6568f25dabecaec098c18e54d8c2fb7ee6b62270",
  "_BaseWaitHandleFuture.cancel":
    "923bd5f62d35e3edfe118ab521b76c11821eccd15bc96ea736287e952e8dd7e8",
  "_BaseWaitHandleFuture.set_result":
    "da1c9e0b38b52e2d065b6a797246c5b0933560feb44fb1dfa54ef3777158a115",
  "_BaseWaitHandleFuture.set_exception":
    "eeeefdd7ad7f24a8168ef8de0954617df26281496ba8ca3ec3ba8bbea10750aa",
  "_BaseWaitHandleFuture._unregister_wait":
    "77f93f2804676a89347d00d54ebbe4e457de0f4e000c68790c4eebf5ec42d62b",
  "_BaseWaitHandleFuture._unregister_wait_cb":
    "7d314cea495d17e2f1b4ca3d6d6debc728ac9ad9c2afbb22adf80c7befd32a6a",
  "_WaitHandleFuture.__init__":
    "3c49b6d6c97d417c9aef73165ec861058cc43b2a72628514a161b6eedf0b2cac",
  "_WaitHandleFuture._unregister_wait":
    "99f63cd5ffb8aaa42c86909eeaa3a435f25c46fac5e303a7e6fa5cc302b5af15",
  "_WaitHandleFuture._unregister_wait_cb":
    "5f17e979d4a758ba69ef4d0384e281beeb1ef154e6c79d2fc3ddd7f1bfe88038",
  "_WaitCancelFuture.__init__":
    "18620b922d74f8783117d84299977c1016ef135a1bd3dd4dae22f0d4540be257",
  "_WaitCancelFuture.set_result":
    "c15708cdcf61168df5a28272ecc13453ce30fcc65145bf1a1db9940bdea2e693",
  "_WaitCancelFuture.set_exception":
    "25727b38bd9a49343edd4538f83f1d2f2d66f2f4e80be05cfcdbb60e4394b0bf",
  "BaseDefaultEventLoopPolicy.__init__":
    "b4583b31121c6017a3fd0ccfb2437dad3a0cb287f34ea38e1bd1bf7f43b1ce1a",
  "BaseDefaultEventLoopPolicy.new_event_loop":
    "3e431f5af382425e97401796cffdcdaa8be56eda9c177f7164e1ba07492afb2c",
  "WindowsProactorEventLoopPolicy.__init__":
    "b4583b31121c6017a3fd0ccfb2437dad3a0cb287f34ea38e1bd1bf7f43b1ce1a",
  "WindowsProactorEventLoopPolicy.new_event_loop":
    "3e431f5af382425e97401796cffdcdaa8be56eda9c177f7164e1ba07492afb2c",
  "asyncio.events._init_event_loop_policy":
    "c63277dfff650ad48994bfc8fc6e5e40e81af30a44704e3b41d1d5fee3f7c151",
  "asyncio.events.get_event_loop_policy":
    "f257d6b7504cc94ee421ae9242be7b688d32737826c56f97b2b37da9dba1de9a",
  "asyncio.events.set_event_loop_policy":
    "7dc00c7171d7224baaf64c256e47d91ecab910f33e5c6bc508ff33b6148728b1",
  "asyncio.events.new_event_loop":
    "dd8b1378767c8107f6ace04a1f15b41fa309503f5b8c322555f1c309c6007857",
};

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
        import hashlib
        import inspect
        import marshal
        import _overlapped
        import _winapi
        import signal
        import threading
        import types
        from asyncio import base_events, events, windows_events
        from asyncio.proactor_events import BaseProactorEventLoop
        from asyncio.windows_events import _BaseWaitHandleFuture, _WaitCancelFuture, _WaitHandleFuture

        proactor_loop = windows_events.ProactorEventLoop
        base_proactor_loop = BaseProactorEventLoop
        iocp_proactor = windows_events.IocpProactor
        proactor_policy = windows_events.WindowsProactorEventLoopPolicy
        base_policy = events.BaseDefaultEventLoopPolicy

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
            (base_proactor_loop, hooks + (("__init__", "(self, proactor)"),)),
            (proactor_loop, hooks + (
                ("__init__", "(self, proactor=None)"), ("run_forever", "(self)"),
                ("is_closed", "(self)"), ("is_running", "(self)"),
            )),
            (proactor_policy, (("__init__", "(self)"), ("new_event_loop", "(self)"))),
            (asyncio, (("set_event_loop_policy", "(policy)"),)),
            (iocp_proactor, (("wait_for_handle", "(self, handle, timeout=None)"),)),
            (_WaitHandleFuture, (
                ("cancel", "(self, msg=None)"), ("cancelled", "(self, /)"),
                ("remove_done_callback", "(self, fn, /)"), ("result", "(self, /)"),
            )),
            (_overlapped, (
                ("CreateEvent", "(EventAttributes, ManualReset, InitialState, Name, /)"),
                ("SetEvent", "(Handle, /)"), ("ResetEvent", "(Handle, /)"),
            )),
            (_winapi, (("CloseHandle", "(handle, /)"),)),
            (os, (("pipe", "()"), ("set_blocking", "(fd, blocking, /)"), ("read", "(fd, length, /)"))),
            (threading.Thread, (
                ("__init__", "(self, group=None, target=None, name=None, args=(), kwargs=None, *, daemon=None)"),
                ("start", "(self)"),
            )),
        ):
            for attribute, expected in signatures:
                require_signature(owner, attribute, expected)

        # Inspect cannot parse the native callback default. The lock exposes its signature in its docstring.
        require_signature(_WaitHandleFuture, "add_done_callback", "($self, fn, /, *, context=<unrepresentable>)",
                          lambda api: api.__text_signature__)
        require_signature(threading, "Lock", "allocate_lock() -> lock object",
                          lambda api: api.__doc__.splitlines()[0] if inspect.isbuiltin(api) and api.__doc__ else None)

        # Fingerprint definitions begin (also used by the pin generator).
        def fingerprint_members(base_loop=BaseProactorEventLoop, loop=windows_events.ProactorEventLoop,
                                proactor=windows_events.IocpProactor, policy=windows_events.WindowsProactorEventLoopPolicy,
                                default_policy=events.BaseDefaultEventLoopPolicy):
            for owner, attributes in (
                (base_loop, ("__init__", "_make_self_pipe", "_write_to_self",
                             "_loop_self_reading", "_close_self_pipe", "close", "_stop_accept_futures")),
                (base_events.BaseEventLoop, ("__init__", "run_forever", "close", "is_closed", "is_running",
                                            "call_soon", "_call_soon", "_check_closed", "_check_running", "_run_once")),
                (loop, ("__init__", "run_forever")),
                (proactor, ("__init__", "set_loop", "wait_for_handle", "_wait_for_handle",
                            "_wait_cancel", "_unregister", "_check_closed", "select", "_poll", "close")),
                (_BaseWaitHandleFuture, ("__init__", "cancel", "set_result", "set_exception",
                                        "_unregister_wait", "_unregister_wait_cb")),
                (_WaitHandleFuture, ("__init__", "_unregister_wait", "_unregister_wait_cb")),
                (_WaitCancelFuture, ("__init__", "set_result", "set_exception")),
                (default_policy, ("__init__", "new_event_loop")),
                (policy, ("__init__", "new_event_loop")),
                (events, ("_init_event_loop_policy", "get_event_loop_policy", "set_event_loop_policy", "new_event_loop")),
            ):
                for attribute in attributes:
                    yield f"{owner.__name__}.{attribute}", getattr(owner, attribute, None)

        def code_fields(code):
            constants = tuple(code_fields(value) if isinstance(value, types.CodeType) else value
                              for value in code.co_consts)
            return (code.co_code, constants, code.co_names, code.co_varnames, code.co_freevars,
                    code.co_cellvars, code.co_exceptiontable, code.co_flags, code.co_argcount,
                    code.co_posonlyargcount, code.co_kwonlyargcount)

        def fingerprint(api):
            code = getattr(api, "__code__", None)
            if not isinstance(code, types.CodeType):
                return None
            # Exclude source paths and line positions. Marshal v2 avoids reference-sharing flags.
            return hashlib.sha256(marshal.dumps(code_fields(code), 2)).hexdigest()
        # Fingerprint definitions end.

        for name, api in fingerprint_members(base_proactor_loop, proactor_loop, iocp_proactor, proactor_policy, base_policy):
            actual = fingerprint(api)
            if actual is None or actual != expected_self_pipe_fingerprints.get(name):
                raise RuntimeError(f"{name} code fingerprint mismatch")

        aliases = (
            ("asyncio.ProactorEventLoop", asyncio.ProactorEventLoop, proactor_loop),
            ("asyncio.IocpProactor", asyncio.IocpProactor, iocp_proactor),
            ("asyncio.WindowsProactorEventLoopPolicy", asyncio.WindowsProactorEventLoopPolicy, proactor_policy),
            ("asyncio.DefaultEventLoopPolicy", asyncio.DefaultEventLoopPolicy, proactor_policy),
            ("windows_events.DefaultEventLoopPolicy", windows_events.DefaultEventLoopPolicy, proactor_policy),
            ("WindowsProactorEventLoopPolicy._loop_factory", proactor_policy._loop_factory, proactor_loop),
        )
        if hasattr(windows_events, "EventLoop"):
            aliases += (("windows_events.EventLoop", windows_events.EventLoop, proactor_loop),)
        for name, actual, expected in aliases:
            if actual is not expected:
                raise RuntimeError(f"{name} identity mismatch")
        for owner, base in ((proactor_loop, base_proactor_loop), (proactor_policy, base_policy)):
            if len(owner.__bases__) != 1 or owner.__bases__[0] is not base:
                raise RuntimeError(f"{owner.__name__} base class identity mismatch")
    except Exception as error:
        self_pipe_failed("compatibility", error, str(error))

    previous = -1
    ready = False
    try:
        signal_subscribers = set()
        signal_subscribers_lock = threading.RLock()

        def read_signals(read_fd):
            try:
                while os.read(read_fd, 1):
                    with signal_subscribers_lock:
                        for handle in signal_subscribers:
                            _overlapped.SetEvent(handle)
                self_pipe_failed("signal-eof", None)
            except Exception as error:
                self_pipe_failed("signal-read", error)

        # The pipe and reader belong to the process, including between loop lifetimes.
        read_fd, write_fd = os.pipe()
        os.set_blocking(write_fd, False)
        threading.Thread(target=read_signals, args=(read_fd,), daemon=True).start()
        previous = signal.set_wakeup_fd(write_fd)
        if previous != -1:
            self_pipe_failed("wakeup-fd-owned", None)
        bridge_fd = write_fd
        ready = True
    except BaseException as error:
        self_pipe_failed("wakeup-fd-owned" if previous != -1 else "bridge-setup-failed", error)

    try:
        class EventProactorLoop(proactor_loop):
            def __init__(self, proactor=None):
                try:
                    if proactor is None:
                        proactor = iocp_proactor()
                    # Initialize the pinned proactor fields without its per-loop signal registration.
                    super(base_proactor_loop, self).__init__()
                    self._proactor = self._selector = proactor
                    self._self_reading_future = None
                    self._accept_futures = {}
                    proactor.set_loop(self)
                    self._make_self_pipe()
                    if threading.current_thread() is threading.main_thread():
                        if not ready:
                            self_pipe_failed("bridge-setup-failed", None)
                        previous = None
                        try:
                            previous = signal.set_wakeup_fd(bridge_fd)
                            if previous != bridge_fd:
                                self_pipe_failed("wakeup-fd-owned", None)
                            with signal_subscribers_lock:
                                signal_subscribers.add(self._wake_event)
                        except BaseException as error:
                            # An interrupt must not hand control back after the setter replaced a foreign fd.
                            self_pipe_failed(
                                "wakeup-fd-owned" if previous is not None and previous != bridge_fd else "bridge-setup-failed",
                                error,
                            )
                except Exception as error:
                    self_pipe_failed("loop-create", error)

            def _make_self_pipe(self):
                if type(getattr(self, "_proactor", None)) is not iocp_proactor:
                    self_pipe_failed("compatibility", None, "BaseProactorEventLoop._proactor is not an IocpProactor")
                if type(getattr(self, "_internal_fds", None)) is not int:
                    self_pipe_failed("compatibility", None, "BaseProactorEventLoop._internal_fds is not an int")
                self._wake_lock = threading.Lock()
                self._wake_wait = None
                self._wake_event = _overlapped.CreateEvent(None, True, False, None)
                if not self._wake_event:
                    raise OSError("CreateEvent returned no handle")
                self._internal_fds += 1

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
                if self.is_running():
                    raise RuntimeError("Cannot close a running event loop")
                if self.is_closed():
                    return
                # Detach and cancel the IOCP wait before closing its event handle.
                if self._wake_wait is not None:
                    pending, self._wake_wait = self._wake_wait, None
                    pending.remove_done_callback(self._event_ready)
                    pending.cancel()
                # The base proactor close clears the process-wide wakeup fd unconditionally on the main thread.
                self._stop_accept_futures()
                self._close_self_pipe()
                self._proactor.close()
                self._proactor = self._selector = None
                super(base_proactor_loop, self).close()
                with self._wake_lock:
                    _winapi.CloseHandle(self._wake_event)
                    self._wake_event = None

            def _close_self_pipe(self):
                # The reader holds the same lock while setting subscribed handles.
                with signal_subscribers_lock:
                    signal_subscribers.discard(self._wake_event)
                self._internal_fds -= 1

        def reject_socket_self_pipe(self):
            self_pipe_failed("compatibility", None, "BaseProactorEventLoop requires the event-backed self-pipe")

        class EventProactorPolicy(proactor_policy):
            _loop_factory = EventProactorLoop

        base_proactor_loop._make_self_pipe = reject_socket_self_pipe
        asyncio.ProactorEventLoop = windows_events.ProactorEventLoop = EventProactorLoop
        if hasattr(windows_events, "EventLoop"):
            windows_events.EventLoop = EventProactorLoop
        asyncio.DefaultEventLoopPolicy = asyncio.WindowsProactorEventLoopPolicy = EventProactorPolicy
        windows_events.DefaultEventLoopPolicy = windows_events.WindowsProactorEventLoopPolicy = EventProactorPolicy
        asyncio.set_event_loop_policy(EventProactorPolicy())
    except Exception as error:
        self_pipe_failed("policy-install", error)
`;

export const SELF_PIPE_SOURCE = [
  `expected_python_version = ${JSON.stringify(MANAGED_PYTHON_VERSION ?? "")}`,
  `expected_self_pipe_fingerprints = ${JSON.stringify(MANAGED_PYTHON_SELF_PIPE_FINGERPRINTS)}`,
  MANAGED_PYTHON_ASYNCIO,
].join("\n").replaceAll("\r\n", "\n");
const SELF_PIPE_BYTES = Buffer.from(SELF_PIPE_SOURCE, "utf8");
const SELF_PIPE_SHA256 = sha256Hex(SELF_PIPE_BYTES);
const SELF_PIPE_VERIFIER = `try:
    import hashlib
    with open(sys.argv.pop(1), "rb") as source:
        data = source.read(${SELF_PIPE_BYTES.length + 1})
    if hashlib.sha256(data).hexdigest() != "${SELF_PIPE_SHA256}":
        raise ValueError()
    exec(data)
except BaseException:
    try:
        os.write(2, b"ManagedPythonSelfPipeUnavailable stage=compatibility\\n")
    finally:
        os._exit(78)
`;

const PYTHON_WORKER_BOOTSTRAP = [
  "import os, runpy, sys",
  `exec(${JSON.stringify(SELF_PIPE_VERIFIER)})`,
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

type ProgramWorkerSpec = PluginWorkerSpec & { readonly command: string };
export function selectManagedPythonWorker(spec: ProgramWorkerSpec, binding?: ManagedPythonBinding): ProgramWorkerSpec;
export function selectManagedPythonWorker(spec: PluginWorkerSpec, binding: ManagedPythonBinding): ProgramWorkerSpec;
export function selectManagedPythonWorker(spec: PluginWorkerSpec, binding?: ManagedPythonBinding): PluginWorkerSpec;
export function selectManagedPythonWorker(spec: PluginWorkerSpec, binding?: ManagedPythonBinding): PluginWorkerSpec {
  if (!binding) {
    if (typeof spec.command !== "string") return spec;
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
    args: ["-I", "-S", "-B", "-c", PYTHON_WORKER_BOOTSTRAP, managedPythonBootstrapPath(binding.image), binding.sitePackages, scriptDir, script, ...args] };
}

export function managedPythonBootstrapPath(image: string): string {
  return win32.join(win32.dirname(win32.dirname(image)), `ave-selfpipe-${SELF_PIPE_SHA256}.py`);
}

let readBootstrapDacl: ((fd: number) => MxcImageDacl | undefined) | undefined;

function bindBootstrapDaclReader(): (fd: number) => MxcImageDacl | undefined {
  const requireNative = typeof require === "function" ? require : createRequire(import.meta.url);
  const ffi: typeof Ffi = requireNative("koffi");
  const kernel = ffi.load("kernel32.dll");
  const directory = Buffer.alloc(32768 * 2);
  const length = kernel.func("uint32_t __stdcall GetSystemDirectoryW(void *, uint32_t)")(directory, 32768);
  if (!length || length >= 32768) throw new ManagedPythonUnverifiedError("self-pipe bootstrap DACL reader could not be initialized");
  const system = directory.toString("utf16le", 0, length * 2);
  const getHandle = bindWindowsFileHandle(ffi);
  const readDacl = createMxcImageDaclReader(ffi, kernel, ffi.load(win32.join(system, "advapi32.dll")));
  return fd => readDacl(getHandle(fd));
}

export function assertManagedPythonBootstrap(image: string): void {
  const path = managedPythonBootstrapPath(image);
  try {
    if (!isManagedPythonRuntimePath(path) || win32.normalize(path) !== path) {
      throw new ManagedPythonUnverifiedError("self-pipe bootstrap is outside the managed runtime or its path is not normalized");
    }
    // Use the path query for path and token facts. Authorization uses the retained handle's security descriptor.
    const [facts] = readWindowsDacls([path]);
    if (!isOrdinaryManagedPythonPath(path, false, facts)) {
      throw new ManagedPythonUnverifiedError("self-pipe bootstrap missing or path is not ordinary");
    }
    const entries = windowsConfigurationDirectoryEntries(path, facts);
    const { handles } = openWindowsConfigurationHandles(entries);
    if (!handles) throw new ManagedPythonUnverifiedError("self-pipe bootstrap could not be held");
    try {
      const leafFacts = entries.at(-1);
      const fd = handles.descriptors.at(-1);
      if (!leafFacts || fd === undefined) throw new ManagedPythonUnverifiedError("self-pipe bootstrap could not be held");
      const assertHeldPath = () => {
        const named = lstatSync(path, { bigint: true, throwIfNoEntry: false });
        if (!handles.matches() || !handles.descriptors.every(isWindowsReparseFreeHandle)
          || !named || !matchesWindowsConfigurationFacts(named, leafFacts)) {
          throw new ManagedPythonUnverifiedError("self-pipe bootstrap path changed or has a reparse point");
        }
      };
      assertHeldPath();
      const { currentUserSid, elevated } = facts;
      readBootstrapDacl ??= bindBootstrapDaclReader();
      const dacl = readBootstrapDacl(fd);
      if (!dacl) throw new ManagedPythonUnverifiedError("self-pipe bootstrap DACL could not be read");
      if (dacl.owner !== currentUserSid && !(elevated && dacl.owner === WINDOWS_ADMINISTRATORS_SID)) {
        throw new ManagedPythonUnverifiedError("self-pipe bootstrap has an unexpected owner");
      }
      // SYSTEM and Administrators already hold authority over the home; the home trust overlay admits them the same way.
      if (hasUntrustedAclWriters(dacl, false, new Set([currentUserSid, WINDOWS_SYSTEM_SID, WINDOWS_ADMINISTRATORS_SID]))) {
        throw new ManagedPythonUnverifiedError("self-pipe bootstrap DACL permits an untrusted writer or could not be verified");
      }
      const bytes = Buffer.alloc(SELF_PIPE_BYTES.length + 1);
      let length = 0;
      while (length < bytes.length) {
        const count = readSync(fd, bytes, length, bytes.length - length, null);
        if (count === 0) break;
        length += count;
      }
      if (length !== SELF_PIPE_BYTES.length) throw new ManagedPythonUnverifiedError("self-pipe bootstrap size mismatch");
      if (sha256Hex(bytes.subarray(0, length)) !== SELF_PIPE_SHA256) {
        throw new ManagedPythonUnverifiedError("self-pipe bootstrap digest mismatch");
      }
      assertHeldPath();
    } finally {
      handles.close();
    }
  } catch (error) {
    if (error instanceof ManagedPythonUnverifiedError) throw error;
    throw new ManagedPythonUnverifiedError("self-pipe bootstrap could not be read");
  }
}

function isManagedPythonRuntimePath(path: string): boolean {
  return /^[a-z]:\\/iu.test(path)
    && isWindowsPathAtOrUnder(path, win32.join(aveHome(), AVE_HOME_RUNTIME_DIRECTORY));
}

export function ordinaryManagedRuntimePathFacts(path: string, directory: boolean) {
  if (!isManagedPythonRuntimePath(path) || win32.normalize(path) !== path) return undefined;
  try {
    const [facts] = pinWindowsPaths([path]);
    if (isOrdinaryManagedPythonPath(path, directory, facts)) return facts;
  } catch {
    // Native details and filesystem locations are private.
  }
  return undefined;
}

function isOrdinaryManagedPythonPath<T extends WindowsPathFacts>(path: string, directory: boolean, facts: T | undefined): facts is T {
  return facts?.exists === true
    && facts.directory === directory && facts.canonical !== null
    && windowsPathKey(facts.canonical) === windowsPathKey(path)
    && facts.ancestors.every(ancestor => ancestor.exists === true && ancestor.directory)
    && admitWindowsReparse(facts, "evidence") === true;
}

export function assertOrdinaryManagedPythonPath(path: string, directory: boolean): void {
  if (!ordinaryManagedRuntimePathFacts(path, directory)) throw new ManagedPythonUnverifiedError();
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
