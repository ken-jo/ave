import { afterEach, beforeEach, vi } from "vitest";
import { setPath } from "./stage-fixtures.js";
import { type GitFixture, seedGitFixtures } from "./stage-git-fixture.js";
import { registerCleanupOperationsSuite } from "./stage-ownership-fixture.js";

const warned = vi.hoisted(() => [] as string[]);
vi.mock("../../../lib/logger.js", () => {
  const quiet = (): void => undefined;
  return { createLogger: () => ({ warn: (...said: unknown[]) => { warned.push(said.join(" ")); }, info: quiet, debug: quiet, error: quiet }) };
});

const createFixture = seedGitFixtures();
let fx: GitFixture;

beforeEach(() => {
  fx = createFixture();
  warned.length = 0;
});

afterEach(() => fx.done());

registerCleanupOperationsSuite(["swept", "discarded"], () => fx, warned, setPath);
