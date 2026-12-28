import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import { createRequire } from "node:module";
import type * as Ffi from "koffi";
import { MxcCapabilityUnavailableError } from "./mxc-extension-errors.js";

// Read-only holds on the development holder's checkout sources and staged copy; writes go through the Ave home authority.

export class MxcDevHolderRefusedError extends MxcCapabilityUnavailableError {
  constructor(reason: string, options?: ErrorOptions) {
    super(`Development extension host refused: ${reason}`, options);
    this.name = "MxcDevHolderRefusedError";
  }
}

/** A file held with read sharing only, so nobody can write, rename or delete it while held. Its digest is read through
 * this handle. */
interface MxcDevHeldFile { readonly digest: string; release(): void }

export interface MxcDevHolderFiles {
  /** Undefined when nothing exists at `path`. A link, a directory or anything not an ordinary file refuses. */
  holdFile(path: string): MxcDevHeldFile | undefined;
  /** `shareWrite` lets others add, rename or remove entries inside the folder; the folder itself still cannot be renamed or
   * deleted while held. */
  holdDirectory(path: string, shareWrite?: boolean): { release(): void };
}

// Retained for the process lifetime. Keep the release closure independent of the staging buffer.
function heldHandle(handle: number | bigint, close: (handle: number | bigint) => void) {
  let open = true;
  return { handle, release: () => { if (open) { open = false; close(handle); } } };
}

export function createMxcDevHolderFiles(): MxcDevHolderFiles {
  const ffi = createRequire(import.meta.url)("koffi") as typeof Ffi;
  const kernel = ffi.load("kernel32.dll");
  const open = kernel.func("intptr_t __stdcall CreateFileW(str16, uint32_t, uint32_t, void *, uint32_t, uint32_t, void *)");
  const attributes = kernel.func("int __stdcall GetFileInformationByHandleEx(intptr_t, int, void *, uint32_t)");
  const read = kernel.func("int __stdcall ReadFile(intptr_t, void *, uint32_t, void *, void *)");
  const close = kernel.func("int __stdcall CloseHandle(intptr_t)");
  const retain = (path: string, directory: boolean, shareWrite = false) => {
    // Read sharing (and, when asked, write sharing): no rename or delete while held. Never follow a link.
    const handle = open(path, directory ? 0x20081 : 0x80000000, shareWrite ? 3 : 1, null, 3, directory ? 0x02200000 : 0x00200000, null);
    if (!handle || handle === -1 || handle === -1n) throw new MxcDevHolderRefusedError(`${path} could not be held`);
    const info = Buffer.alloc(8);
    if (!attributes(handle, 9, info, info.length) || (info.readUInt32LE() & 0x400) !== 0
      || ((info.readUInt32LE() & 0x10) !== 0) !== directory) {
      close(handle);
      throw new MxcDevHolderRefusedError(`${path} is a link or not the expected kind`);
    }
    return heldHandle(handle, close);
  };
  // ReadFile and hash.update are synchronous. Only the bytes read belong to this file.
  const bytes = Buffer.alloc(1024 * 1024), count = Buffer.alloc(4);
  return {
    holdFile(path) {
      if (lstatSync(path, { throwIfNoEntry: false }) === undefined) return undefined;
      const held = retain(path, false);
      try {
        const hash = createHash("sha256");
        for (;;) {
          if (!read(held.handle, bytes, bytes.length, count, null)) throw new MxcDevHolderRefusedError(`${path} could not be read`);
          const length = count.readUInt32LE();
          if (length === 0) break;
          hash.update(bytes.subarray(0, length));
        }
        return { digest: hash.digest("hex"), release: held.release };
      } catch (error) {
        held.release();
        throw error;
      }
    },
    holdDirectory: (path, shareWrite) => ({ release: retain(path, true, shareWrite).release }),
  };
}
