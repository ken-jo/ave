import type { LinuxProcessReader } from "../../permissions/mxc-linux-holder-launch.js";

export function createLinuxHolderFixtureReader(readFile: (path: string) => string) {
  const seen = new Map<number, string>();
  let stuck: number | undefined;
  let stopFault: { pid: number; snapshot: string; statReads: number; commandLineReads: number } | undefined;
  const readProcFile = (path: string): string => {
    if (stopFault === undefined) return readFile(path);
    if (path === `/proc/${stopFault.pid}/stat`) {
      if (++stopFault.statReads === 1) return stopFault.snapshot;
    } else if (path === `/proc/${stopFault.pid}/cmdline`) {
      stopFault.commandLineReads++;
    } else {
      return readFile(path);
    }
    throw Object.assign(new Error(`ENOENT: open ${path}`), { code: "ENOENT" });
  };
  const stat = (pid: number): string[] | undefined => {
    try { return readProcFile(`/proc/${pid}/stat`).replace(/^.*\) /su, "").split(" "); } catch { return undefined; }
  };
  const reader: LinuxProcessReader = {
    start: (pid) => {
      const fields = stat(pid);
      if (fields === undefined) return pid === stuck ? seen.get(pid) ?? null : null;
      const start = `boot:${fields[19]}`;
      seen.set(pid, start);
      // The inner bwrap is a bwrap whose parent is the outer bwrap.
      if (stuck === undefined && reader.commandLine(pid)?.[0]?.endsWith("bwrap") && Number(fields[1]) !== process.pid) stuck = pid;
      return start;
    },
    parent: (pid) => {
      const fields = stat(pid);
      return fields === undefined ? undefined : Number(fields[1]);
    },
    children: (pid) => {
      try { return readProcFile(`/proc/${pid}/task/${pid}/children`).trim().split(/\s+/u).filter(Boolean).map(Number); } catch { return undefined; }
    },
    commandLine: (pid) => {
      try { return readProcFile(`/proc/${pid}/cmdline`).split("\0").slice(0, -1); } catch { return undefined; }
    },
  };

  return {
    reader,
    armStopReadFault() {
      if (stuck === undefined) throw new Error("The fixture reader did not discover the inner bwrap");
      stopFault = { pid: stuck, snapshot: readFile(`/proc/${stuck}/stat`), statReads: 0, commandLineReads: 0 };
      return stopFault;
    },
  };
}
