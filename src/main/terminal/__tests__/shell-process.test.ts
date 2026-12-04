import { describe, expect, it } from "vitest";
import { parseProcStat } from "../../../lib/proc-stat.js";

describe("/proc parsing", () => {
  it("reads stat fields after a program name holding spaces and parentheses", () => {
    expect(parseProcStat(42, "42 (a b) c)) S 7 42 42 34816 42 4194560 0 0 0 0 0 0 0 0 20 0 1 0 100 0 0")).toEqual({
      pid: 42,
      command: "a b) c)",
      ppid: 7,
      pgrp: 42,
      session: 42,
      ttyNr: 34816,
      tpgid: 42,
      starttime: 100,
    });
    expect(() => parseProcStat(1, "garbage")).toThrow(/expected format/);
    expect(() => parseProcStat(1, "1 (x) S 0 1 1 0 -1 0")).toThrow(/start time/);
  });
});
