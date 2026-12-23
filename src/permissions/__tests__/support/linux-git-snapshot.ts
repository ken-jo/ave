import { vi } from "vitest";
import { buildMandatorySandboxWritePolicy, type SandboxGitControlSnapshot } from "../../sandbox-write-policy.js";

/** The snapshot the Linux policy build captures, on any host. */
export function linuxSnapshot(roots: string[]): SandboxGitControlSnapshot {
  const platform = vi.spyOn(process, "platform", "get").mockReturnValue("linux");
  try {
    const snapshot = buildMandatorySandboxWritePolicy(roots).gitControlSnapshot;
    if (snapshot === undefined) throw new Error("Missing Linux Git control snapshot");
    return snapshot;
  } finally {
    platform.mockRestore();
  }
}
