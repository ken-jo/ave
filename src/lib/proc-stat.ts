// Linux `/proc/<pid>/stat` parsing, shared by the terminal's shell chain and the container holders' process checks.

// One process as `/proc/<pid>/stat` reports it (pids as the host sees them).
export interface ProcEntry {
  readonly pid: number;
  readonly ppid: number;
  // `comm`: the program name, at most 15 bytes.
  readonly command: string;
  readonly pgrp: number;
  readonly session: number;
  // The controlling terminal's device number; 0 when the process has none.
  readonly ttyNr: number;
  // The foreground process group of that terminal; -1 when there is none.
  readonly tpgid: number;
  // When the process started, in clock ticks after boot: with the pid, it names one process even after the pid is reused.
  readonly starttime: number;
}

// Parse `/proc/<pid>/stat`; the `(comm)` field may itself hold spaces and parentheses.
export function parseProcStat(pid: number, text: string): ProcEntry {
  const open = text.indexOf("(");
  const close = text.lastIndexOf(")");
  if (open < 0 || close < open) throw new Error(`/proc/${pid}/stat is not in the expected format`);
  // state ppid pgrp session tty_nr tpgid … (fields 3 to 8), then starttime at field 22.
  const fields = text.slice(close + 2).split(" ");
  const starttime = Number(fields[19]);
  if (!Number.isSafeInteger(starttime) || starttime < 0) throw new Error(`/proc/${pid}/stat has no start time`);
  return {
    pid,
    command: text.slice(open + 1, close),
    ppid: Number(fields[1]),
    pgrp: Number(fields[2]),
    session: Number(fields[3]),
    ttyNr: Number(fields[4]),
    tpgid: Number(fields[5]),
    starttime,
  };
}
