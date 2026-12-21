import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { lockWindowsExecutable } from "../../../scripts/lib/windows-locked-executable.mjs";

it.runIf(process.platform === "win32")("checks held entry shapes and the newly opened source identity on reuse", async () => {
  const { default: native } = await import("koffi");
  const kernel = native.load("kernel32.dll");
  const root = mkdtempSync(join(tmpdir(), "held-image-"));
  const source = join(root, "image.exe");
  let drift = "";
  let image: number | bigint | undefined;
  let resolved: number | bigint | undefined;
  const load = vi.spyOn(native, "load").mockReturnValueOnce({
    func(signature: string) {
      const call = kernel.func(signature);
      if (signature.includes("CreateFileW")) return (...args: unknown[]) => {
        const handle = call(...args);
        if (args[1] === 0) resolved = handle;
        if (args[1] === 0x80000000) image = handle;
        return handle;
      };
      if (signature.includes("GetFileInformationByHandleEx")) {
        return (handle: number | bigint, kind: number, bytes: Buffer, size: number) => {
          const ok = call(handle, kind, bytes, size);
          if (ok && kind === 18 && handle === resolved && drift === "source") bytes[23] ^= 1;
          if (ok && kind === 18 && handle === image && drift === "leaf") bytes[23] ^= 1;
          if (ok && kind === 9 && handle !== image && drift === "parent") bytes[1] |= 4;
          if (ok && kind === 9 && handle === image && drift === "shape") bytes[0] |= 16;
          return ok;
        };
      }
      return call;
    },
  } as typeof kernel);
  try {
    writeFileSync(source, "fixture");
    const held = lockWindowsExecutable(source);
    try {
      held.releaseParents();
      const acquire = () => {
        const next = lockWindowsExecutable(source, held);
        try {
          return next.bytes;
        } finally {
          next.close();
        }
      };
      expect(acquire()).toBeUndefined();
      for (drift of ["source", "leaf"]) expect(acquire()).toEqual(Buffer.from("fixture"));
      for (drift of ["parent", "shape"]) {
        expect(acquire).toThrow("path changed");
      }
    } finally {
      held.close();
    }
  } finally {
    load.mockRestore();
    rmSync(root, { recursive: true, force: true });
  }
});
