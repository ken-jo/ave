import { expect, it, vi } from "vitest";
import { CALLS, controlCalls, replayEach, replayed } from "./stage-unknown-replay.js";

vi.mock("../../../lib/logger.js", () => {
  const quiet = (): void => undefined;
  return { createLogger: () => ({ warn: quiet, info: quiet, debug: quiet, error: quiet }) };
});

it("each lifecycle makes exactly the git calls listed, so a new one is replayed failing too", async () => {
  const seen = await controlCalls();
  expect(seen).toEqual(CALLS);
});

it("thins only repeated read-only probes, and only on Windows", () => {
  const list = CALLS["git run"];
  const kept = (kind: Parameters<typeof replayed>[0], platform: NodeJS.Platform) => list.filter(call => replayed(kind, call, list, platform));
  expect(kept("exit 128", "win32")).toEqual(list);
  expect(kept("exit 1 with stderr", "linux")).toEqual(list.filter(call => !call.startsWith("drivers #")));
  expect(kept("thrown", "linux")).toEqual(list);
  const commonDir = "rev-parse --path-format=absolute --git-common-dir";
  expect(kept("thrown", "win32").filter(call => call.startsWith(commonDir))).toEqual([`${commonDir} #1`, `${commonDir} #23`]);
  expect(kept("thrown", "win32").filter(call => call.startsWith("config --file"))).toHaveLength(23);
  expect(kept("exit 1 with stderr", "win32").filter(call => call.startsWith("config --file"))).toEqual(["config --file * #1", "config --file * #23"]);
  expect(kept("thrown", "win32").filter(call => !call.startsWith(commonDir))).toEqual(list.filter(call => !call.startsWith(commonDir)));
});

replayEach("exit 128", CALLS, "first");
