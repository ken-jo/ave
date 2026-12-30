import type * as Ffi from "koffi";
import { createHeldDaclReader, type HeldDacl } from "../shared/windows-paths/held-dacl.js";

export type MxcImageDacl = HeldDacl;

export function createMxcImageDaclReader(ffi: Pick<typeof Ffi, "address" | "decode">, kernel: Ffi.LibraryHandle, security: Ffi.LibraryHandle) {
  return createHeldDaclReader(ffi, kernel, security, "image");
}
