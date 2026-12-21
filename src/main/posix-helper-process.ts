import { createHash } from "node:crypto";
import { accessSync, closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { Socket } from "node:net";
import type { Readable, Writable } from "node:stream";
import type * as Ffi from "koffi";
import { type DaemonSigningPolicy, verifyDaemonHost, verifyDaemonSignature } from "../../scripts/lib/daemon-signature.mjs";
import { machoImageDigest } from "../../scripts/lib/macho-image-digest.mjs";
import { TOOL_TIMEOUT_POLICY } from "../shared/tool-timeout-policy.js";

const DEADLINE_MS = TOOL_TIMEOUT_POLICY.helperDaemonHandshakeMs;

function nativeBinding() {
  const requireNative = typeof require === "function" ? require : createRequire(import.meta.url);
  return requireNative("koffi") as typeof Ffi;
}

function systemLibrary() {
  const ffi = nativeBinding();
  return ffi.load(process.platform === "darwin" ? "/usr/lib/libSystem.B.dylib" : "libc.so.6");
}

function checkRunningSignature(pid: number, expected: string) {
  const csops = systemLibrary().func("int csops(int, unsigned int, void *, size_t)");
  const hash = Buffer.alloc(20);
  const CS_OPS_CDHASH = 5;
  if (csops(pid, CS_OPS_CDHASH, hash, hash.length) !== 0 || hash.toString("hex") !== expected) {
    throw new Error("Running helper signature mismatch");
  }
}

declare const __AVE_MAC_DAEMON_POLICY__: string;

export function macDaemonPolicy(packaged: boolean): DaemonSigningPolicy | undefined {
  // Only a source build without an installer pin can use development signing.
  if (typeof __AVE_MAC_DAEMON_POLICY__ === "undefined" || !__AVE_MAC_DAEMON_POLICY__) {
    return packaged ? undefined : { profile: "development" };
  }
  const policy: DaemonSigningPolicy = JSON.parse(Buffer.from(__AVE_MAC_DAEMON_POLICY__, "base64").toString());
  return policy.profile === "release" ? policy : undefined;
}

function macDaemonHash(image: string, packaged: boolean) {
  const policy = macDaemonPolicy(packaged);
  if (!policy) throw new Error("Missing helper daemon release signer");
  if (policy.profile === "release") checkRunningSignature(process.pid, verifyDaemonHost(process.execPath, policy, DEADLINE_MS));
  return verifyDaemonSignature(image, policy, DEADLINE_MS);
}

function sealedImage(bytes: Buffer, digest: string) {
  const libc = systemLibrary();
  const create = libc.func("int memfd_create(const char *, unsigned int)");
  const fcntl = libc.func("int fcntl(int, int, ...)");
  const MFD_CLOEXEC = 1;
  const MFD_ALLOW_SEALING = 2;
  const MFD_EXEC = 0x10;
  const EINVAL = 22;
  const F_ADD_SEALS = 1033;
  const F_GET_SEALS = 1034;
  const seals = 1 | 2 | 4 | 8; // seal, shrink, grow, write
  const flags = MFD_CLOEXEC | MFD_ALLOW_SEALING;
  const ffi = nativeBinding();
  let fd: number = create("ave-core", flags | MFD_EXEC);
  // Only older kernels that do not recognize MFD_EXEC need the legacy flags.
  if (fd < 0 && ffi.errno() === EINVAL) fd = create("ave-core", flags);
  if (fd < 0) throw new Error("Cannot create helper image");
  const path = `/proc/self/fd/${fd}`;
  try {
    if (fd <= 3) throw new Error("Invalid helper image descriptor");
    writeFileSync(fd, bytes);
    if (fcntl(fd, F_ADD_SEALS, "int", seals) !== 0) throw new Error("Cannot seal helper image");
    const actual: number = fcntl(fd, F_GET_SEALS, "int", 0);
    if (actual < 0 || (actual & seals) !== seals) throw new Error("Cannot seal helper image");
    // F_SEAL_EXEC locks the current execute bits, which may all be clear.
    accessSync(path, constants.X_OK);
    if (createHash("sha256").update(readFileSync(path)).digest("hex") !== digest) {
      throw new Error("Sealed helper digest mismatch");
    }
    return { path, fd, close: () => closeSync(fd) };
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

export function holdPosixHelper(image: string, digest: string, packaged: boolean) {
  const mac = process.platform === "darwin";
  if (!mac && process.platform !== "linux") throw new Error("Unsupported helper platform");
  const path = realpathSync.native(image);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  const close = () => closeSync(fd);
  try {
    const original = fstatSync(fd, { bigint: true });
    if (fd <= 3 || !original.isFile() || original.size > 32 * 1024 * 1024) throw new Error("Invalid helper daemon image");
    const bytes = readFileSync(fd);
    const actual = mac ? machoImageDigest(bytes) : createHash("sha256").update(bytes).digest("hex");
    if (actual !== digest) throw new Error("Helper daemon digest mismatch");
    const hash = mac ? macDaemonHash(path, packaged) : undefined;
    const check = (pid?: number) => {
      const current = lstatSync(path, { bigint: true });
      if (current.dev !== original.dev || current.ino !== original.ino || current.ctimeNs !== original.ctimeNs ||
          current.mtimeNs !== original.mtimeNs || current.size !== original.size) throw new Error("Helper daemon image changed");
      if (hash && pid !== undefined) checkRunningSignature(pid, hash);
    };
    check();
    if (mac) return { close, start: () => startPosixHelper(path, check, undefined) };
    accessSync(path, constants.X_OK);
    const sealed = sealedImage(bytes, digest);
    return {
      close() { try { sealed.close(); } finally { close(); } },
      start: () => startPosixHelper(sealed.path, check, sealed.fd),
    };
  } catch (error) {
    close();
    throw error;
  }
}

function startPosixHelper(path: string, check: (pid: number) => void, sealedFd: number | undefined) {
  const mac = sealedFd === undefined;
  const lib = systemLibrary();
  const spawnHelper = lib.func("int posix_spawn(int *, const char *, void *, void *, const char **, const char **)");
  const pair = lib.func("int socketpair(int, int, int, int *)");
  const setFlags = lib.func("int posix_spawnattr_setflags(void *, short)");
  const setGroup = lib.func("int posix_spawnattr_setpgroup(void *, int)");
  const setDefault = lib.func("int posix_spawnattr_setsigdefault(void *, const unsigned int *)");
  const setMask = lib.func("int posix_spawnattr_setsigmask(void *, const unsigned int *)");
  const dup = lib.func("int posix_spawn_file_actions_adddup2(void *, int, int)");
  const chdir = lib.func("int posix_spawn_file_actions_addchdir_np(void *, const char *)");
  const wait = lib.func("int waitpid(int, int *, int)");
  const destroyActions = lib.func("int posix_spawn_file_actions_destroy(void *)");
  const destroyAttributes = lib.func("int posix_spawnattr_destroy(void *)");
  const POSIX_SPAWN_START_SUSPENDED = 0x0080;
  const POSIX_SPAWN_SETSID = 0x0080;
  const POSIX_SPAWN_SETPGROUP = 0x0002;
  const POSIX_SPAWN_SETSIGDEF = 0x0004;
  const POSIX_SPAWN_SETSIGMASK = 0x0008;
  const POSIX_SPAWN_CLOEXEC_DEFAULT = 0x4000;
  const requireSuccess = (status: number) => {
    if (status !== 0) throw new Error(mac ? "Cannot prepare suspended helper" : "Cannot prepare sealed helper");
  };
  // Darwin uses opaque pointers. Both supported 64-bit Linux ABIs use
  // inline spawn attributes, file actions and a 1024-bit signal set.
  const attributes = Buffer.alloc(mac ? 8 : 336);
  const actions = Buffer.alloc(mac ? 8 : 80);
  const signals = new Uint32Array(mac ? 1 : 32);
  const endpoints: Socket[] = [];
  const childFds: number[] = [];
  const result = new Int32Array(1);
  let pid = 0;
  let closed: Promise<number>;
  const abort = () => {
    if (pid > 0) {
      try { process.kill(pid, "SIGKILL"); } catch { /* Already exited. */ }
    }
  };
  // Wait only when the diagnostic socket closes, so an idle daemon never
  // occupies a worker thread. Clear the pid in the same turn as reaping it.
  function observeExit(socket: Socket) {
    return new Promise<number>(resolve => {
      const status = new Int32Array(1);
      const WNOHANG = 1;
      const reap = () => {
        if (pid <= 0) return resolve(1);
        const waited = wait(pid, status, WNOHANG);
        const EINTR = 4;
        if (waited === 0 || (waited === -1 && nativeBinding().errno() === EINTR)) {
          setTimeout(reap, 10);
          return;
        }
        const success = waited === pid && status[0] === 0;
        pid = 0;
        for (const endpoint of endpoints) endpoint.destroy();
        resolve(success ? 0 : 1);
      };
      socket.once("close", reap);
    });
  }
  function openPair(index: number) {
    const fds = new Int32Array(2);
    const SOCK_CLOEXEC = 0x80000;
    requireSuccess(pair(1, mac ? 1 : 1 | SOCK_CLOEXEC, 0, fds)); // AF_UNIX, SOCK_STREAM
    childFds.push(fds[1]);
    try {
      if (fds[0] <= 3 || fds[1] <= 3) throw new Error("Invalid helper socket");
      endpoints.push(new Socket({ fd: fds[0], readable: true, writable: true }).on("error", abort));
    } catch (error) {
      closeSync(fds[0]);
      throw error;
    }
    requireSuccess(dup(actions, fds[1], index));
  }
  try {
    requireSuccess(lib.func("int posix_spawnattr_init(void *)")(attributes));
    try {
      // A stopped group orphaned in the parent's session receives SIGHUP and
      // SIGCONT even before the child can install its own parent watcher.
      if (mac) requireSuccess(setGroup(attributes, 0));
      signals[0] = 1; // SIGHUP
      requireSuccess(setDefault(attributes, signals));
      requireSuccess(setMask(attributes, new Uint32Array(signals.length)));
      const launchFlags = mac
        ? POSIX_SPAWN_START_SUSPENDED | POSIX_SPAWN_SETPGROUP | POSIX_SPAWN_CLOEXEC_DEFAULT
        : POSIX_SPAWN_SETSID;
      requireSuccess(setFlags(attributes, launchFlags | POSIX_SPAWN_SETSIGDEF | POSIX_SPAWN_SETSIGMASK));
      requireSuccess(lib.func("int posix_spawn_file_actions_init(void *)")(actions));
      try {
        requireSuccess(chdir(actions, "/"));
        for (let index = 0; index < 4; index++) openPair(index);
        if (sealedFd !== undefined) {
          // Host descriptors can lack CLOEXEC. Close them only in the child,
          // after dup2. Keep the sealed image until exec resolves /proc/self/fd.
          // Its MFD_CLOEXEC then leaves exactly the four protocol sockets.
          const close = lib.func("int posix_spawn_file_actions_addclose(void *, int)");
          const closeFrom = lib.func("int posix_spawn_file_actions_addclosefrom_np(void *, int)");
          for (let fd = 4; fd < sealedFd; fd++) requireSuccess(close(actions, fd));
          requireSuccess(closeFrom(actions, sealedFd + 1));
        }
        closed = observeExit(endpoints[2]);
        requireSuccess(spawnHelper(result, path, actions, attributes, [path, String(process.pid), null], [null]));
        pid = result[0];
      } finally {
        destroyActions(actions);
      }
    } finally {
      destroyAttributes(attributes);
    }
    if (pid <= 0) throw new Error("Missing helper process");
    if (mac) {
      check(pid);
      process.kill(pid, "SIGCONT");
    }
    endpoints[2].resume();
    return helperChannels(pid, closed, abort, endpoints[0], endpoints[1], endpoints[3], check);
  } catch (error) {
    abort();
    for (const socket of endpoints) socket.destroy();
    throw error;
  } finally {
    for (const fd of childFds) closeSync(fd);
  }
}

function helperChannels(
  pid: number, closed: Promise<number>, abort: () => void,
  input: Writable, output: Readable, owner: Writable, check: (pid: number) => void,
) {
  return {
    pid, closed, abort,
    writeKey(key: Buffer) {
      check(pid);
      owner.write(key);
    },
    send(frame: Buffer) { input.write(frame); },
    closeOwner() { owner.end(); },
    async reply() {
      const bytes = await new Promise<Buffer>((resolve, reject) => {
        let buffer = Buffer.alloc(0);
        const finish = (error?: Error) => {
          clearTimeout(timer);
          output.off("data", read);
          output.off("close", failed);
          if (error) reject(error);
          else resolve(buffer);
        };
        const failed = () => finish(new Error("Helper daemon reply unavailable"));
        const read = (chunk: Buffer) => {
          if (buffer.length + chunk.length > 1024) return failed();
          buffer = Buffer.concat([buffer, chunk]);
          if (buffer.includes(10)) finish();
        };
        const timer = setTimeout(failed, DEADLINE_MS);
        output.once("close", failed);
        output.on("data", read);
        if (output.destroyed) failed();
      });
      check(pid);
      return bytes;
    },
  };
}
