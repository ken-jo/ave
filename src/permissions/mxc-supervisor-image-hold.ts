import { win32 as winPath } from "node:path";
import type * as Ffi from "koffi";
import { MxcImagePathUnverifiedError } from "./mxc-extension-errors.js";

/** Hold the exact image name passed to the native launcher and each ancestor below the volume root. */
export function holdMxcSupervisorImage(kernel: Ffi.LibraryHandle, command: string): () => void {
  const match = /^(?:"([^"]+)"|([^" \t]+))(?=[ \t]|$)/u.exec(command);
  const image = match?.[1] ?? match?.[2];
  if (!image || !/^[a-z]:\\/iu.test(image) || !/\.(?:exe|com)$/iu.test(image)) {
    throw new MxcImagePathUnverifiedError();
  }
  const root = image.slice(0, 3);
  const components = image.slice(root.length).split("\\");
  if (components.some(part => !part || /[<>:"/|?*]/u.test(part) || /[. ]$/u.test(part) || [...part].some(character => character < " "))) {
    throw new MxcImagePathUnverifiedError();
  }

  const open = kernel.func("intptr_t __stdcall CreateFileW(str16, uint32_t, uint32_t, void *, uint32_t, uint32_t, void *)");
  const attributes = kernel.func("int __stdcall GetFileInformationByHandleEx(intptr_t, int, void *, uint32_t)");
  const close = kernel.func("int __stdcall CloseHandle(intptr_t)");
  const driveType = kernel.func("uint32_t __stdcall GetDriveTypeW(str16)");
  if (driveType(root) !== 3) throw new MxcImagePathUnverifiedError();

  const handles: Array<number | bigint> = [];
  const release = (): void => {
    for (const handle of handles.splice(0).reverse()) close(handle);
  };
  try {
    let entry = root;
    const info = Buffer.alloc(8);
    for (const [index, component] of components.entries()) {
      entry = winPath.join(entry, component);
      const directory = index < components.length - 1;
      // Read sharing permits the loader to open the file. Withhold write and delete sharing on every entry.
      const handle = open(entry, directory ? 1 : 0x80000000, 1, null, 3, 0x02200000, null);
      if (!handle || handle === -1 || handle === -1n) throw new MxcImagePathUnverifiedError();
      handles.push(handle);
      if (!attributes(handle, 9, info, info.length)) throw new MxcImagePathUnverifiedError();
      const flags = info.readUInt32LE();
      if ((flags & 0x400) !== 0 || ((flags & 0x10) !== 0) !== directory) throw new MxcImagePathUnverifiedError();
    }
    return release;
  } catch (error) {
    release();
    throw error;
  }
}
