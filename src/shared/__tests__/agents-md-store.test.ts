import { readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useTempPaths as registerTempPaths } from "../../__tests__/test-helpers.js";
import { readAgentsMdSnapshot, writeAgentsMdSnapshot } from "../agents-md-store.js";
import { AveHomeInputSizeLimitError } from "../ave-home-trust.js";

const tempDocument = registerTempPaths("ave-agents-size-", "AGENTS.md");
const LIMIT = 16 * 1024 * 1024;
let path: string;

beforeEach(() => {
  path = tempDocument();
  vi.stubEnv("AVE_HOME", dirname(path));
});

afterEach(() => vi.unstubAllEnvs());

it("reads an original of exactly 16 MiB", () => {
  writeFileSync(path, "a".repeat(LIMIT));
  expect(readAgentsMdSnapshot(path)?.bytes.length).toBe(LIMIT);
});

it("refuses an original one byte over 16 MiB", () => {
  writeFileSync(path, "a".repeat(LIMIT + 1));
  expect(() => readAgentsMdSnapshot(path)).toThrow(AveHomeInputSizeLimitError);
});

it.each([
  { bytes: LIMIT, outcome: "written" },
  { bytes: LIMIT + 1, outcome: "too-large" },
] as const)("returns $outcome for a candidate of $bytes UTF-8 bytes", async ({ bytes, outcome }) => {
  const original = "Original instructions";
  writeFileSync(path, original);
  const snapshot = readAgentsMdSnapshot(path);
  if (!snapshot) throw new Error("Could not read the original instructions fixture");
  const draft = `é${"a".repeat(bytes - 2)}`;
  expect(await writeAgentsMdSnapshot(path, snapshot, draft)).toBe(outcome);
  expect(readFileSync(path, "utf8") === (outcome === "written" ? draft : original)).toBe(true);
});
