import { describe, expect, it } from "vitest";
import { mxcHeldImageIdentity } from "../mxc-held-image-identity.js";

describe("held image identity", () => {
  // Observed on NTFS: the lookup helper's facts and the supervisor's FILE_ID_INFO chain entry for the same ave-job.exe.
  const volumeSerial = "0x40bc5bd7bc5bc5d6";
  const fileId = "0x0000000000000000015700000049f4b6";
  const native = "d6c55bbcd75bbc40b6f44900000057010000000000000000";

  it("matches the supervisor's FILE_ID_INFO bytes", () => {
    expect(mxcHeldImageIdentity(volumeSerial, fileId)).toBe(native);
  });

  it("does not use the big-endian FileId spelling", () => {
    expect(mxcHeldImageIdentity(volumeSerial, fileId)).not.toBe("d6c55bbcd75bbc40" + fileId.slice(2));
  });

  it("pads a short FileId to 16 bytes", () => {
    expect(mxcHeldImageIdentity("0x1", "0x2")).toBe("0100000000000000" + "02" + "00".repeat(15));
  });
});
