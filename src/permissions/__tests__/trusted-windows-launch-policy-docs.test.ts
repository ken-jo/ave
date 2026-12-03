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
