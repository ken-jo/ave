import { join } from "node:path";
import { expect, it } from "vitest";
// @ts-expect-error standalone probe helpers intentionally have no declaration output
import { queryProcessImageMapping } from "../../../tools/mxc-probes/packaged-observer.mjs";
import { windowsSystemRoot } from "../../shared/windows-system-path.js";

it.runIf(process.platform === "win32" && (process.arch === "x64" || process.arch === "arm64"))(
  "compares the active test process image with matching and mismatching file handles",
  async () => {
    const { default: ffi } = await import("koffi");
    const kernel = ffi.load("kernel32.dll");
    const nt = ffi.load("ntdll.dll");
    const query = nt.func("uint32_t __stdcall NtQueryInformationProcess(void *, uint32_t, void *, uint32_t, _Out_ uint32_t *)");
    const current = kernel.func("void * __stdcall GetCurrentProcess(void)")();
    const open = kernel.func("intptr_t __stdcall CreateFileW(str16, uint32_t, uint32_t, void *, uint32_t, uint32_t, void *)");
    const close = kernel.func("bool __stdcall CloseHandle(intptr_t)");
    const compare = (image: string): number => {
      const handle = open(image, 0x1000a0, 1, null, 3, 0x02200000, null);
      expect(BigInt(handle)).toBeGreaterThan(0n);
      try { return queryProcessImageMapping(query, current, handle); }
      finally { expect(close(handle)).toBe(true); }
    };
    expect(compare(process.execPath)).toBe(0);
    expect(compare(join(windowsSystemRoot(), "System32", "cmd.exe"))).toBe(0xc0000001);
  },
);
