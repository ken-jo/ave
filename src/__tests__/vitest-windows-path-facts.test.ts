import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { expect, it } from "vitest";
import { configureHostResources } from "../main/host-resources.js";
import { readWindowsDacls } from "../shared/windows-path-facts.js";

// Without the session every suite still passes, one process per question.
it.runIf(process.platform === "win32")("asks the path helper through one session", () => {
  configureHostResources({ resourcePath: resolve("resources"), isPackaged: false });
  const starts: string[] = [];
  for (let question = 0; question < 2; question++) {
    expect(readWindowsDacls([tmpdir()], { onSpawnTiming: step => starts.push(step) })).toHaveLength(1);
  }
  expect(starts).toEqual(["spawn-path-kind-session"]);
});
