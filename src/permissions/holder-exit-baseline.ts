import { createRequire } from "node:module";

// 64-bit kinfo_proc (sys/sysctl.h). Only the arm64 holder helper consumes this layout.
const KINFO_SIZE = 648;
const P_WEXIT = 0x2000;
const SZOMB = 5;
const PROC_PIDUNIQIDENTIFIERINFO = 17;
const PROC_PIDT_SHORTBSDINFO = 13;
const UNIQUE_ID_SIZE = 56;
const SHORT_BSD_SIZE = 64;
const MAX_BASELINE_BYTES = 16 * 1024;

function loadProcessQueries() {
  const requireNative = typeof require === "function" ? require : createRequire(import.meta.url);
  const ffi = requireNative("koffi") as typeof import("koffi");
  const system = ffi.load("/usr/lib/libSystem.B.dylib");
  return {
    sysctl: system.func("int sysctl(void *, uint32_t, void *, void *, void *, size_t)"),
    pidInfo: system.func("int proc_pidinfo(int, int, uint64_t, void *, int)"),
  };
}

let queries: ReturnType<typeof loadProcessQueries> | undefined;

/** Before the fresh label can be inherited, record only exiting processes missing a token component.
 * The helper compares every field again on each missing token. No evidence means a strict sweep. */
export function captureHolderExitBaseline(label: string): string | undefined {
  if (process.platform !== "darwin" || process.arch !== "arm64") return undefined;
  try {
    queries ??= loadProcessQueries();
    const { sysctl, pidInfo } = queries;
    const mib = new Int32Array([1, 14, 0, 0]); // CTL_KERN, KERN_PROC, KERN_PROC_ALL
    const size = new BigUint64Array(1);
    if (sysctl(mib, mib.length, null, size, null, 0) !== 0) return undefined;
    const bytes = Number(size[0]);
    if (bytes <= 0 || bytes > 64 * 1024 * 1024) return undefined;
    const list = Buffer.alloc(bytes);
    if (sysctl(mib, mib.length, list, size, null, 0) !== 0) return undefined;
    const used = Number(size[0]);
    if (used > bytes || used % KINFO_SIZE !== 0) return undefined;
    const info = Buffer.alloc(Math.max(UNIQUE_ID_SIZE, SHORT_BSD_SIZE));
    const rows = [label];
    for (let offset = 0; offset < used; offset += KINFO_SIZE) {
      if ((list.readUInt32LE(offset + 32) & P_WEXIT) === 0 || list[offset + 36] === SZOMB) continue;
      const pid = list.readInt32LE(offset + 40);
      if (pid <= 1 || pid === process.pid) continue;
      const unique = pidInfo(pid, PROC_PIDUNIQIDENTIFIERINFO, 0, info, UNIQUE_ID_SIZE);
      const short = pidInfo(pid, PROC_PIDT_SHORTBSDINFO, 0, info, SHORT_BSD_SIZE);
      // Mirror check_token_sizes in the sweep helper. Only zero means unreadable.
      if (unique !== 0 && unique !== UNIQUE_ID_SIZE) continue;
      if (short !== 0 && short !== SHORT_BSD_SIZE) continue;
      if (unique !== 0 && short !== 0) continue;
      const seconds = list.readBigInt64LE(offset);
      const micros = list.readInt32LE(offset + 8);
      const parent = list.readInt32LE(offset + 560);
      const uid = list.readUInt32LE(offset + 420);
      rows.push(`${pid},${seconds},${micros},${parent},${uid}`);
    }
    if (rows.length === 1) return undefined;
    const baseline = rows.join("|");
    return baseline.length <= MAX_BASELINE_BYTES ? baseline : undefined;
  } catch {
    // A missing native query or an unreadable census grants no exceptions.
    return undefined;
  }
}
