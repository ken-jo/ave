import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { expect, it, vi } from "vitest";
import { configureHostResources } from "../main/host-resources.js";
import * as localFacts from "../shared/windows-paths/local-facts.js";
import { readWindowsDacls } from "../shared/windows-path-facts.js";

it.runIf(process.platform === "win32")("reads fresh DACLs without launching a session", () => {
  configureHostResources({ resourcePath: resolve("resources"), isPackaged: false });
  const starts: string[] = [];
  const read = vi.spyOn(localFacts, "readLocalWindowsFacts");
  try {
    for (let question = 0; question < 2; question++) {
      expect(readWindowsDacls([tmpdir()], { onSpawnTiming: step => starts.push(step) })).toHaveLength(1);
    }
    expect(starts).toEqual([]);
    expect(read).toHaveBeenCalledTimes(2);
  } finally {
    read.mockRestore();
  }
});
