// windows-permission
import { createRequire } from "node:module";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

describe.runIf(process.platform === "win32")("immediate Windows drive mapping", () => {
  const query = vi.fn((_drive: string, _buffer: Uint16Array, _capacity: number) => 0);
  const lastError = vi.fn(() => 2);
  let read: typeof import("../windows-paths/drive-mapping.js").queryWindowsDriveMapping;
  beforeEach(async () => {
    vi.resetModules();
    query.mockReset();
    lastError.mockReset();
    const koffi: typeof import("koffi") = createRequire(import.meta.url)("koffi");
    const load = koffi.load;
    vi.spyOn(koffi, "load").mockImplementation((...args) => {
      const library = load(...args);
      if (args[0] === "kernel32.dll") {
        Object.defineProperty(library, "func", { value: (signature: string) => {
          if (signature.includes("QueryDosDeviceW(")) return query;
          if (signature.includes("GetLastError(")) return lastError;
          throw new Error("Unexpected native drive lookup");
        } });
      }
      return library;
    });
    ({ queryWindowsDriveMapping: read } = await import("../windows-paths/drive-mapping.js"));
  });
  afterEach(() => { vi.restoreAllMocks(); });

  function reply(names: string) {
    query.mockImplementationOnce((_drive, data) => {
      Buffer.from(data.buffer).write(names, "utf16le");
      return names.length;
    });
  }

  it("reads only the first name and does not reuse an old mapping on a later refusal", () => {
    reply("\\Device\\HarddiskVolume6\0\\Device\\old\0\0");
    reply("\\Device\\Mup\\server\\share\0\0");
    const deadline = performance.now() + 5000;
    expect(read("D:", deadline)).toBe("\\Device\\HarddiskVolume6");
    expect(read("D:", deadline)).toBe("\\Device\\Mup\\server\\share");
    expect(read("D:", deadline)).toBeNull();
    expect(query).toHaveBeenCalledTimes(3);
    expect(lastError).toHaveBeenCalledOnce();
  });

  it("grows only for an insufficient buffer, with the same ceiling as the helper", () => {
    lastError.mockReturnValue(122);
    expect(read("C:", performance.now() + 5000)).toBeNull();
    expect(query.mock.calls.map(([, , capacity]) => capacity)).toEqual([1024, 4096, 16384, 65536, 262144, 1048576]);
  });

  it("does not admit a malformed, empty or incomplete mapping", () => {
    const deadline = performance.now() + 5000;
    reply("\0");
    expect(read("C:", deadline)).toBeNull();
    reply("missing terminator");
    expect(() => read("C:", deadline)).toThrow("Invalid Windows drive mapping");
    reply("first\nsecond\0");
    expect(() => read("C:", deadline)).toThrow("gave no mapping");
    expect(() => read("C:\\", deadline)).toThrow("Invalid Windows drive");
    expect(query).toHaveBeenCalledTimes(3);
  });

  it("fails closed on deadline expiry both before and after the kernel query", () => {
    let now = 10;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    expect(() => read("C:", 10)).toThrow(expect.objectContaining({ code: "ETIMEDOUT" }));
    expect(query).not.toHaveBeenCalled();
    query.mockImplementationOnce((_drive, data) => {
      now = 21;
      data[0] = 65;
      return 2;
    });
    expect(() => read("C:", 20)).toThrow(expect.objectContaining({ code: "ETIMEDOUT" }));
    expect(query).toHaveBeenCalledOnce();
  });
});
