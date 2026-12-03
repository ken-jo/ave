import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

it("documents both delivered trusted Windows launch causes in the architecture summary", () => {
  const architecture = readFileSync(new URL("../../../docs/architecture/architecture.md", import.meta.url), "utf8");
  const summary = architecture.split("**Trusted Windows host launch**")[1]?.split("\n\n")[0];
  expect(summary).toContain("protected-name limitation");
  expect(summary).toContain("mxc-base-container-unavailable");
  expect(summary).toContain("optional");
  expect(summary).not.toMatch(/pending\s+implementation/u);
});

it("documents the F decision as implemented", () => {
  const tree = readFileSync(new URL("../../../docs/architecture/permission-decision-tree.md", import.meta.url), "utf8");
  const decision = tree.match(/\bF\{"[^"\n]+"\}/u)?.[0];
  expect(decision).toContain("Windows");
  expect(decision).not.toMatch(/구현 대기|pending implementation/iu);
});
