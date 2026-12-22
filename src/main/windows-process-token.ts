import { createRequire } from "node:module";
import type * as Ffi from "koffi";

function bindTokenInformation() {
  const requireNative = typeof require === "function" ? require : createRequire(import.meta.url);
  const ffi: typeof Ffi = requireNative("koffi");
  return ffi.load("advapi32.dll").func("int __stdcall GetTokenInformation(intptr_t, int, void *, uint32_t, void *)");
}

let native: ReturnType<typeof bindTokenInformation> | undefined;

export function windowsTokenInformation() {
  native ??= bindTokenInformation();
  return native;
}
