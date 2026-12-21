import { getBuiltinModule } from "node:process";
import type { helperRequests } from "../main/helper-requests.js";

// Installed only by the interactive desktop after authenticated readiness.
export let windowsHelper: ReturnType<typeof helperRequests> | undefined;

export function attachWindowsHelper(session: { requests: ReturnType<typeof helperRequests>; closed: Promise<number> }): void {
  windowsHelper = session.requests;
  void session.closed.then(() => {
    if (windowsHelper === session.requests) windowsHelper = undefined;
  });
}

const NATIVE_HOST_TYPE = getBuiltinModule("node:os").type();
const nativeReplyDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** Reject corrupt native replies before interpreting any path or status. */
export function decodeWindowsNativeReply(reply: Uint8Array): string {
  return nativeReplyDecoder.decode(reply);
}

/** Read the captured host kernel independently of the simulated process platform. */
export function isWindowsNativeHost(): boolean {
  return NATIVE_HOST_TYPE === "Windows_NT";
}

/** Native helper discovery and handle access require the host kernel. */
export function assertWindowsNativeHost(): void {
  if (!isWindowsNativeHost()) throw new Error("Native Windows access requires a Windows host");
}

export function runWindowsNative<T>(operation: () => T): T {
  assertWindowsNativeHost();
  return operation();
}
