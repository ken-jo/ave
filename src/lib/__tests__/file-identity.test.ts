import { describe, expect, it, vi } from "vitest";
import type { BigIntStats } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BirthTimeProbeError, _forgetBirthTimeProbeForTest, fileIdentityKey, prepareBirthTimeProbe, probeBirthTimes, reportedBirthTimeNs, sameFileIdentity, type FileIdentity } from "../file-identity.js";

const clock = vi.hoisted(() => ({ read: undefined as ((entry: BigIntStats) => Partial<BigIntStats>) | undefined }));
vi.mock("node:fs", async (load) => {
  const fs = await load<typeof import("node:fs")>();
  return {
    ...fs,
    lstatSync(path: string, options: { bigint: true }) {
      const entry = fs.lstatSync(path, options);
      return clock.read ? { ...entry, ...clock.read(entry) } : entry;
    },
  };
});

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
  it("prepares the synchronous decision without blocking on a shared clock tick", async () => {
    _forgetBirthTimeProbeForTest();
    const wait = vi.spyOn(Atomics, "wait");
    let tick = 1n;
    clock.read = () => ({ birthtimeNs: 1n, ctimeNs: tick });
    vi.useFakeTimers();
    try {
      const preparing = prepareBirthTimeProbe();
      await vi.advanceTimersByTimeAsync(49);
      tick = 2n;
      await vi.advanceTimersByTimeAsync(1);
      await preparing;
      const missing = join(tmpdir(), "nonexistent-ave-probe-folder", "inner");
      for (const name of ["TMPDIR", "TEMP", "TMP"]) vi.stubEnv(name, missing);
      await prepareBirthTimeProbe();
      expect(reportedBirthTimeNs({ ctimeNs: 5n, birthtimeNs: 7n })).toBe(7n);
      expect(wait).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      clock.read = undefined;
      vi.unstubAllEnvs();
      wait.mockRestore();
      _forgetBirthTimeProbeForTest();
    }
  });

  it("rejects identity drift after a delay and leaves the next probe free to recover", async () => {
    _forgetBirthTimeProbeForTest();
    let changed = false;
    clock.read = (entry) => {
      if (!changed) return { birthtimeNs: 1n, ctimeNs: 1n };
      changed = false;
      return { birthtimeNs: 1n, ctimeNs: 2n, ino: entry.ino + 1n };
    };
    try {
      const pending = prepareBirthTimeProbe();
      changed = true;
      await expect(pending).rejects.toThrow(BirthTimeProbeError);
      let tick = 0n;
      clock.read = () => {
        tick += 1n;
        return { birthtimeNs: tick, ctimeNs: tick };
      };
      await prepareBirthTimeProbe();
      expect(reportedBirthTimeNs({ ctimeNs: 5n, birthtimeNs: 7n })).toBeUndefined();
    } finally {
      clock.read = undefined;
      _forgetBirthTimeProbeForTest();
    }
  });

  it("shares one probe across launches and refuses premature nonzero identities", async () => {
    _forgetBirthTimeProbeForTest();
    let tick = 1n;
    clock.read = () => ({ birthtimeNs: 1n, ctimeNs: tick });
    try {
      const folder = { ctimeNs: 5n, birthtimeNs: 7n };
      expect(() => reportedBirthTimeNs(folder)).toThrow("Prepare host birth times");
      const launches = Array.from({ length: 64 }, prepareBirthTimeProbe);
      expect(new Set(launches).size).toBe(1);
      expect(() => reportedBirthTimeNs(folder)).toThrow("Prepare host birth times");
      expect(reportedBirthTimeNs({ ...folder, birthtimeNs: 0n })).toBeUndefined();
      tick = 2n;
      await Promise.all(launches);
      expect(reportedBirthTimeNs(folder)).toBe(7n);
    } finally {
      clock.read = undefined;
      _forgetBirthTimeProbeForTest();
    }
  });

  function host(birthFollowsChange: boolean, clockMoves = true) {
    let ctime = 1_000n;
    const birth = 1_000n;
    return {
      stat: () => ({ ctimeNs: ctime, birthtimeNs: birthFollowsChange ? ctime : birth }),
      touch: () => { if (clockMoves) ctime += 4_000_000n; },
      wait: vi.fn(async (_ms: number) => {}),
    };
  }

  it("trusts a birth time that stays when the change time moves", async () => {
    const { stat, touch, wait } = host(false);
    expect(await probeBirthTimes(stat, touch, wait)).toBe(true);
    expect(wait).not.toHaveBeenCalled();
  });

  it("refuses a birth time that follows the change time, as libuv reports it without statx", async () => {
    const { stat, touch, wait } = host(true);
    expect(await probeBirthTimes(stat, touch, wait)).toBe(false);
    expect(wait).not.toHaveBeenCalled();
  });

  it("still accepts a coarse clock that first moves on the final delayed check", async () => {
    const { stat, touch, wait } = host(false);
    expect(await probeBirthTimes(stat, () => {
      if (wait.mock.calls.length === 5) touch();
    }, wait)).toBe(true);
    expect(wait.mock.calls).toEqual([[10], [10], [10], [10], [10]]);
  });

  it("refuses when the change time never moved", async () => {
    const { stat, touch, wait } = host(false, false);
    expect(await probeBirthTimes(stat, touch, wait)).toBe(false);
    expect(wait).toHaveBeenCalledTimes(5);
  });

  // Review #764 P3-1: a zero is statx answering for a filesystem without birth times (tmpfs before 6.6, /proc), not a
  // host without statx, which reports the change time instead. Other filesystems keep theirs.
  it("trusts the host's birth times when the probe's own filesystem reports none", async () => {
    expect(await probeBirthTimes(() => ({ ctimeNs: 1n, birthtimeNs: 0n }), () => {})).toBe(true);
  });

  it("names a probe that cannot make its file instead of leaking the errno", async () => {
    _forgetBirthTimeProbeForTest();
    // os.tmpdir() reads TMPDIR on POSIX and TEMP/TMP on Windows.
    const missing = join(tmpdir(), "nonexistent-ave-probe-folder", "inner");
    for (const name of ["TMPDIR", "TEMP", "TMP"]) vi.stubEnv(name, missing);
    try {
      await expect(prepareBirthTimeProbe()).rejects.toThrow(BirthTimeProbeError);
      await expect(prepareBirthTimeProbe()).rejects.toThrow("Cannot probe this host's birth times");
    } finally {
      vi.unstubAllEnvs();
      _forgetBirthTimeProbeForTest();
    }
  });

  it("gives no birth for a filesystem that reports none", () => {
    expect(reportedBirthTimeNs({ ctimeNs: 5n, birthtimeNs: 0n })).toBeUndefined();
  });

  // On a host with statx (every CI and development host here) the real probe trusts the birth time.
  it.runIf(process.platform === "linux" || process.platform === "darwin")("keeps a real host's birth time", async () => {
    await prepareBirthTimeProbe();
    expect(reportedBirthTimeNs({ ctimeNs: 5n, birthtimeNs: 7n })).toBe(7n);
  });
});
