import { createRequire } from "node:module";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { captureHolderExitBaseline } from "../holder-exit-baseline.js";

describe.runIf(process.platform === "darwin" && process.arch === "arm64")("holder exit census", () => {
  const pidInfo = vi.fn<(pid: number, flavor: number) => number>();
  const pid = process.pid + 1;
  beforeAll(() => {
    const ffi = createRequire(import.meta.url)("koffi");
    const sysctl = (_mib: unknown, _length: number, list: Buffer | null, size: BigUint64Array) => {
      size[0] = 648n;
      if (list) {
        list.writeBigInt64LE(1000n);
        list.writeUInt32LE(0x2000, 32);
        list[36] = 2;
        list.writeInt32LE(pid, 40);
        list.writeInt32LE(42, 560);
        list.writeUInt32LE(501, 420);
      }
      return 0;
    };
    vi.spyOn(ffi, "load").mockReturnValue({ func: (signature: string) => signature.includes("sysctl") ? sysctl : pidInfo });
  });
  afterAll(() => vi.restoreAllMocks());

  it("omits a readable exiting process when the two identity records have different sizes", () => {
    pidInfo.mockImplementation((_, flavor) => flavor === 17 ? 56 : 64);
    expect(captureHolderExitBaseline("fresh")).toBeUndefined();
    expect(pidInfo.mock.calls.map(([, flavor]) => flavor)).toEqual([17, 13]);
  });

  it.each([[0, 64], [56, 0], [0, 0]])("records definite missing identity data (%i, %i)", (unique, short) => {
    pidInfo.mockImplementation((_, flavor) => flavor === 17 ? unique : short);
    expect(captureHolderExitBaseline("fresh")).toBe(`fresh|${pid},1000,0,42,501`);
  });

  it.each([[55, 64], [56, 63], [64, 0], [0, 65], [-1, 0], [0, -1]])("rejects unexpected identity lengths (%i, %i)", (unique, short) => {
    pidInfo.mockImplementation((_, flavor) => flavor === 17 ? unique : short);
    expect(captureHolderExitBaseline("fresh")).toBeUndefined();
  });
});
