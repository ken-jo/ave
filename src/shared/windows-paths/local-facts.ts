import { createRequire } from "node:module";
import type * as Ffi from "koffi";
import { withWindowsFactsLibrary } from "../../main/windows-paths/path-kind-launcher.js";
import { assertWindowsNativeHost } from "../windows-native-host.js";
import { WindowsHelperReplyOverflowError, windowsPathKindHelperUnavailable } from "./path-kind-errors.js";

const limit = 8 * 1024 * 1024;

function bind(executable: string) {
  assertWindowsNativeHost();
  const requireNative = typeof require === "function" ? require : createRequire(import.meta.url);
  const ffi: typeof Ffi = requireNative("koffi");
  return withWindowsFactsLibrary(executable, path => {
    const library = ffi.load(path);
    const observe = library.func("int32_t ave_observe_paths(const void *, uint32_t, void *, uint32_t)");
    return { executable, observe, output: Buffer.allocUnsafeSlow(limit) };
  });
}

let binding: ReturnType<typeof bind> | undefined;

// Only a read-only handle walk may run in the immediate permission check. The library
// exposes no mutation verbs. No request, policy, handle or observation crosses calls.
export function readLocalWindowsFacts(executable: string, args: readonly string[], maxBytes: number): Uint8Array {
  const units = args.reduce((sum, arg) => sum + arg.length, args.length - 1);
  if (!args.length || !Number.isInteger(maxBytes) || maxBytes <= 0 || maxBytes > limit
    || units > 32767 || args.some(arg => !arg || arg.includes("\0"))) {
    throw windowsPathKindHelperUnavailable("Invalid Windows identity request");
  }
  const input = Buffer.from(args.join("\0"), "utf16le");
  try {
    if (binding?.executable !== executable) binding = bind(executable);
  } catch {
    throw windowsPathKindHelperUnavailable("Could not load the verified Windows path library");
  }
  const { observe, output } = binding;
  const size: number = observe(input, input.length, output, maxBytes);
  if (size < 0) throw Object.assign(new Error("Windows identity request refused"), { status: -size });
  if (size === 0 || size > maxBytes) throw new WindowsHelperReplyOverflowError("Windows identity reply exceeds its limit");
  const reply = Buffer.from(output.subarray(0, size));
  output.fill(0, 0, size);
  return reply;
}
