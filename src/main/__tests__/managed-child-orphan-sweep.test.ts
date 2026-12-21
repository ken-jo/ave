import { afterEach, describe, expect, it, vi } from "vitest";
import { confirmOrphanedManagedProcessesExited, createManagedResources, releaseManagedResources } from "../managed-child-processes.js";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("orphaned managed processes", () => {
  it.each(["running", "inaccessible"])("withholds release while a discovered PID is %s", state => {
    const kill = vi.spyOn(process, "kill").mockImplementation(() => {
      if (state === "inaccessible") throw Object.assign(new Error("Permission denied"), { code: "EPERM" });
      return true;
    });
    expect(confirmOrphanedManagedProcessesExited([12345], createManagedResources())).toBeUndefined();
    expect(kill.mock.calls).toEqual([[12345, 0]]);
  });

  it("permits cleanup once every observed process has exited", async () => {
    const resources = createManagedResources();
    const kill = vi.spyOn(process, "kill").mockImplementation(() => {
      throw Object.assign(new Error("Process exited"), { code: "ESRCH" });
    });
    const receipt = confirmOrphanedManagedProcessesExited([12345, 12346], resources);
    expect(kill.mock.calls).toEqual([[12345, 0], [12346, 0]]);
    if (!receipt) throw new Error("Expected a confirmed exit");
    await releaseManagedResources(resources, receipt);
  });
});
