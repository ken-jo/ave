import { execFile } from "node:child_process";
import { statSync } from "node:fs";
import { expect, vi } from "vitest";

export const fileInode = (path: string): bigint => statSync(path, { bigint: true }).ino;

// The pid of a process that has exited, for leases left by an earlier Ave.
export async function exitedPid(): Promise<number> {
  const [command, args] = process.platform === "win32" ? ["cmd.exe", ["/d", "/c", "exit 0"]] : ["/bin/sh", ["-c", ":"]];
  const child = execFile(command, args as string[]);
  await new Promise((resolve) => child.once("close", resolve));
  const pid = child.pid;
  if (pid === undefined) throw new Error("Fixture process did not start");
  // Windows keeps an exited pid visible until the last process handle closes.
  await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" })), { timeout: 5000 });
  return pid;
}
