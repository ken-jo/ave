import { ChildProcess } from "node:child_process";
import { PassThrough } from "node:stream";
import { expect, it, vi } from "vitest";
import { createLinuxHolderFixtureReader } from "../../__tests__/support/linux-holder-fixture-reader.js";
import { type ConfirmedExit, observeManagedProcessGroup, spawnGatedManagedProcess } from "../../main/managed-child-processes.js";
import { MxcProcessCleanupError } from "../mxc-extension-errors.js";
import { startLinuxHolder } from "../mxc-linux-holder-launch.js";

vi.mock("../../main/managed-child-processes.js", () => ({
  observeManagedProcessGroup: vi.fn(),
  spawnGatedManagedProcess: vi.fn(),
}));

it("keeps cleanup unverified when the inner bwrap disappears between proc reads", async () => {
  const outer = process.pid + 1;
  const inner = outer + 1;
  const resident = inner + 1;
  const stat = (pid: number, parent: number) => `${pid} (holder member) S ${parent} ${"0 ".repeat(17)}${pid}`;
  const files = new Map([
    [`/proc/${outer}/stat`, stat(outer, process.pid)],
    [`/proc/${inner}/stat`, stat(inner, outer)],
    [`/proc/${resident}/stat`, stat(resident, inner)],
    [`/proc/${outer}/cmdline`, "/usr/bin/bwrap\0"],
    [`/proc/${inner}/cmdline`, "/usr/bin/bwrap\0"],
    [`/proc/${resident}/cmdline`, "/bin/cat\0"],
    [`/proc/${outer}/task/${outer}/children`, String(inner)],
    [`/proc/${inner}/task/${inner}/children`, String(resident)],
  ]);
  const { reader, armStopReadFault } = createLinuxHolderFixtureReader(path => {
    const contents = files.get(path);
    if (contents === undefined) throw Object.assign(new Error(`ENOENT: open ${path}`), { code: "ENOENT" });
    return contents;
  });

  const stdio = Array.from({ length: 8 }, () => new PassThrough());
  const ready = stdio[4] as PassThrough;
  const child = Object.assign(new ChildProcess(), { pid: outer, stdio, stdin: stdio[0], stdout: stdio[1], stderr: stdio[2] });
  vi.mocked(spawnGatedManagedProcess).mockImplementation(async (_command, _args, _options, { onSpawn }) => {
    onSpawn?.(child);
    ready.write("ready");
    return child;
  });
  const confirmExit = vi.fn(async () => ({}) as ConfirmedExit);
  vi.mocked(observeManagedProcessGroup).mockReturnValue({ confirmExit, wait: vi.fn() });
  const afterVerifiedStop = vi.fn(async () => {});
  const kill = vi.spyOn(process, "kill").mockReturnValue(true);
  try {
    const holder = await startLinuxHolder({ options: [], command: ["sh", "-c", "exec /bin/cat"], seccomp: Buffer.alloc(0) }, {
      label: "test:linux-holder",
      bwrap: { path: "/usr/bin/bwrap", identity: "fixture" },
      cwd: process.cwd(),
      online: false,
      admittedDigest: "fixture",
      currentDigest: () => "fixture",
      assertStillValid: () => {},
      afterVerifiedStop,
      processReader: reader,
    });

    const fault = armStopReadFault();
    expect(fault.pid).toBe(inner);
    files.clear();
    Object.assign(child, { exitCode: 0 }).emit("close", 0, null);
    const disposal = holder.dispose();
    await expect(disposal).rejects.toBeInstanceOf(MxcProcessCleanupError);
    await expect(disposal).rejects.toThrow(`Container holder stopped, cleanup unverified: pids ${inner} are still running`);
    expect(confirmExit).toHaveBeenCalledOnce();
    expect(afterVerifiedStop).not.toHaveBeenCalled();
    expect(kill).not.toHaveBeenCalled();
    expect(fault.statReads).toBeGreaterThan(1);
    expect(fault.commandLineReads).toBe(0);
  } finally {
    kill.mockRestore();
    for (const stream of stdio) stream.destroy();
  }
});
