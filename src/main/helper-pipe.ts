import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import type * as Ffi from "koffi";

const FILE_FLAG_FIRST_PIPE_INSTANCE = 0x80000;
const PIPE_REJECT_REMOTE_CLIENTS = 8;
const PIPE_NOWAIT = 1;
const PIPE_BYTES = 64 * 1024;

function bindHelperPipes() {
  const requireNative = typeof require === "function" ? require : createRequire(import.meta.url);
  const ffi: typeof Ffi = requireNative("koffi");
  const kernel = ffi.load("kernel32.dll");
  const security = ffi.load("advapi32.dll");
  const token = security.func("int __stdcall GetTokenInformation(intptr_t, int, void *, uint32_t, void *)");
  const stringify = security.func("int __stdcall ConvertSidToStringSidW(const void *, _Out_ void **)");
  const free = kernel.func("void * __stdcall LocalFree(void *)");
  const userSid = () => {
    const user = Buffer.alloc(512);
    const text = [null];
    // TokenUser from the current process token pseudo-handle.
    if (!token(-4, 1, user, user.length, Buffer.alloc(4)) || !stringify(ffi.decode(user, "void *"), text) || !text[0]) {
      throw new Error("Helper pipe user unavailable");
    }
    try { return ffi.decode.string16(text[0]); } finally { free(text[0]); }
  };
  return {
    ffi, kernel, security, token, userSid, free,
    attributes: ffi.struct({ length: "uint32_t", descriptor: "void *", inherit: "int" }),
    convert: security.func("int __stdcall ConvertStringSecurityDescriptorToSecurityDescriptorW(str16, uint32_t, _Out_ void **, void *)"),
    create: kernel.func("intptr_t __stdcall CreateNamedPipeW(str16, uint32_t, uint32_t, uint32_t, uint32_t, uint32_t, uint32_t, void *)"),
    open: kernel.func("intptr_t __stdcall CreateFileW(str16, uint32_t, uint32_t, void *, uint32_t, uint32_t, intptr_t)"),
    clientPid: kernel.func("int __stdcall GetNamedPipeClientProcessId(intptr_t, void *)"),
    close: kernel.func("int __stdcall CloseHandle(intptr_t)"),
  };
}

let native: ReturnType<typeof bindHelperPipes> | undefined;

export function helperPipeApi() {
  native ??= bindHelperPipes();
  return native;
}

// Only main opens the two ends. The child receives the connected client,
// never a name. Keep both ends non-inheritable until launch.
export function createHelperPipe(hostWrites: boolean) {
  const api = helperPipeApi();
  const name = `\\\\.\\pipe\\ave-core-${randomUUID()}`;
  const sid = api.userSid();
  const descriptor = [null];
  if (!api.convert(`O:${sid}D:P(A;;GA;;;${sid})`, 1, descriptor, null) || !descriptor[0]) {
    throw new Error("Helper pipe access policy unavailable");
  }
  let parent: number | bigint = -1;
  let child: number | bigint = -1;
  try {
    const attributes = Buffer.alloc(api.ffi.sizeof(api.attributes));
    api.ffi.encode(attributes, api.attributes, { length: attributes.length, descriptor: descriptor[0], inherit: 0 });
    parent = api.create(name, (hostWrites ? 2 : 1) | FILE_FLAG_FIRST_PIPE_INSTANCE,
      PIPE_REJECT_REMOTE_CLIENTS | PIPE_NOWAIT, 1, PIPE_BYTES, PIPE_BYTES, 0, attributes);
    if (BigInt(parent) === -1n) throw new Error("Helper pipe creation failed");
    child = api.open(name, hostWrites ? 0x80000000 : 0x40000000, 0, null, 3, 0x100000, 0);
    const pid = Buffer.alloc(4);
    if (BigInt(child) === -1n || !api.clientPid(parent, pid) || pid.readUInt32LE() !== process.pid) {
      throw new Error("Helper pipe connection failed");
    }
    return { parent, child };
  } catch (error) {
    if (BigInt(child) !== -1n) api.close(child);
    if (BigInt(parent) !== -1n) api.close(parent);
    throw error;
  } finally {
    api.free(descriptor[0]);
  }
}
