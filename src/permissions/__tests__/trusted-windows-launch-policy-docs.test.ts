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
  expect(tree).toMatch(/^  H -->\|[^\n]+\| F\{/mu);
  expect(tree).toMatch(/^  F -->\|예\| WT\{/mu);
  expect(decision).not.toMatch(/구현 대기|pending implementation/iu);
});

it("states the Windows trusted host lifecycle limits verbatim", () => {
  const tree = readFileSync(new URL("../../../docs/architecture/permission-decision-tree.md", import.meta.url), "utf8");
  const limits = tree.split("**Windows trusted host extension starts**")[1]?.split("\n- 질문†")[0] ?? "";
  expect(limits).toContain('account/legacy "verified exit" means the direct child closed');
  expect(limits).toContain("a second invocation of a hook, or of another hook of the same plugin and event, is refused while a trusted-host invocation of either is live or waiting on its card");
  expect(tree).not.toContain("waits for the predecessor’s verified exit");
  expect(tree).not.toContain("An unverified exit refuses the component on every plan");
});

it("documents the final owner create gate convergence bound", () => {
  const tree = readFileSync(new URL("../../../docs/architecture/permission-decision-tree.md", import.meta.url), "utf8");
  const limits = tree.split("**Windows trusted host extension starts**")[1]?.split("\n- 질문†")[0] ?? "";
  expect(limits).toContain("Sole-blocker proofs are re-proved synchronously at the final owner create gate for the enumerated inputs listed in the PR; any other change between preflight and create is point-in-time.");
});
