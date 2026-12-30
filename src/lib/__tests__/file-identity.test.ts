import { describe, expect, it, vi } from "vitest";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BirthTimeProbeError, _forgetBirthTimeProbeForTest, fileIdentityKey, probeBirthTimes, reportedBirthTimeNs, sameFileIdentity, type FileIdentity } from "../file-identity.js";

describe("exact file identity", () => {
  const original = { dev: 7n, ino: 2n ** 60n };

  it("refuses adjacent identifiers beyond numeric precision", () => {
    const replaced = { ...original, ino: original.ino + 1n };
    expect(Number(original.ino)).toBe(Number(replaced.ino));
    expect(sameFileIdentity(original, replaced)).toBe(false);
    expect(fileIdentityKey(original)).not.toBe(fileIdentityKey(replaced));
  });

  it("accepts equal exact identifiers", () => {
    expect(sameFileIdentity(original, { ...original })).toBe(true);
    expect(fileIdentityKey(original)).toBe("7:1152921504606846976");
  });

  it("refuses identifiers on different devices", () => {
    expect(sameFileIdentity(original, { ...original, dev: 8n })).toBe(false);
    expect(fileIdentityKey(original)).not.toBe(fileIdentityKey({ ...original, dev: 8n }));
  });

  it("never treats legacy numeric identifiers as exact", () => {
    const legacy = { dev: 7, ino: Number(original.ino) } as unknown as FileIdentity;
    expect(sameFileIdentity(legacy, legacy)).toBe(false);
    expect(sameFileIdentity(original, legacy)).toBe(false);
    expect(() => fileIdentityKey(legacy)).toThrow("bigint identifiers");
  });
});

// The birth time joins a Linux folder's identity only where it is the host's own (review #758, re-verify P3).

describe("birth times in a folder's identity", () => {
  function host(birthFollowsChange: boolean, clockMoves = true) {
    let ctime = 1_000n;
    const birth = 1_000n;
    return {
      stat: () => ({ ctimeNs: ctime, birthtimeNs: birthFollowsChange ? ctime : birth }),
      touch: () => { if (clockMoves) ctime += 4_000_000n; },
      wait: vi.fn(),
    };
  }

  it("trusts a birth time that stays when the change time moves", () => {
    const { stat, touch, wait } = host(false);
    expect(probeBirthTimes(stat, touch, wait)).toBe(true);
    expect(wait).not.toHaveBeenCalled();
  });

  it("refuses a birth time that follows the change time, as libuv reports it without statx", () => {
    const { stat, touch, wait } = host(true);
    expect(probeBirthTimes(stat, touch, wait)).toBe(false);
    expect(wait).not.toHaveBeenCalled();
  });

  it("still accepts a coarse clock that first moves on the final delayed check", () => {
    const { stat, touch, wait } = host(false);
    expect(probeBirthTimes(stat, () => {
      if (wait.mock.calls.length === 5) touch();
    }, wait)).toBe(true);
    expect(wait.mock.calls).toEqual([[10], [10], [10], [10], [10]]);
  });

  it("refuses when the change time never moved", () => {
    const { stat, touch, wait } = host(false, false);
    expect(probeBirthTimes(stat, touch, wait)).toBe(false);
    expect(wait).toHaveBeenCalledTimes(5);
  });

  // Review #764 P3-1: a zero is statx answering for a filesystem without birth times (tmpfs before 6.6, /proc), not a
  // host without statx, which reports the change time instead. Other filesystems keep theirs.
  it("trusts the host's birth times when the probe's own filesystem reports none", () => {
    expect(probeBirthTimes(() => ({ ctimeNs: 1n, birthtimeNs: 0n }), () => {}, () => {})).toBe(true);
  });

  it("names a probe that cannot make its file instead of leaking the errno", () => {
    _forgetBirthTimeProbeForTest();
    // os.tmpdir() reads TMPDIR on POSIX and TEMP/TMP on Windows.
    const missing = join(tmpdir(), "nonexistent-ave-probe-folder", "inner");
    for (const name of ["TMPDIR", "TEMP", "TMP"]) vi.stubEnv(name, missing);
    try {
      expect(() => reportedBirthTimeNs({ ctimeNs: 5n, birthtimeNs: 7n })).toThrow(BirthTimeProbeError);
      expect(() => reportedBirthTimeNs({ ctimeNs: 5n, birthtimeNs: 7n })).toThrow("Cannot probe this host's birth times");
    } finally {
      vi.unstubAllEnvs();
      _forgetBirthTimeProbeForTest();
    }
  });

  it("gives no birth for a filesystem that reports none", () => {
    expect(reportedBirthTimeNs({ ctimeNs: 5n, birthtimeNs: 0n })).toBeUndefined();
  });

  // On a host with statx (every CI and development host here) the real probe trusts the birth time.
  it.runIf(process.platform === "linux" || process.platform === "darwin")("keeps a real host's birth time", () => {
    expect(reportedBirthTimeNs({ ctimeNs: 5n, birthtimeNs: 7n })).toBe(7n);
  });
});
