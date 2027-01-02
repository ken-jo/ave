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
  expect(tree).toMatch(/^ {2}EP -->\|"예, 이 정의를 이미 신뢰함"\| V$/mu);
  const rule = tree.split("\n").find(line => line.startsWith("- **Starts without isolation**"));
  expect(rule).toContain("On Windows, where the container itself cannot hold a program, the person may also trust its exact definition, here or on a paired device or computer of their own (2027-01-02)");
  expect(rule).not.toMatch(/구현 대기|pending implementation/iu);
});

it("states the Windows trusted host lifecycle limits verbatim", () => {
  const contract = readFileSync(new URL("../../../docs/design/windows-extension-policy-contract.md", import.meta.url), "utf8");
  const limits = contract.split("### Trusted host starts: admission, trust and limits\n")[1]?.split("\n### ")[0] ?? "";
  expect(limits).toContain('account/legacy "verified exit" means the direct child closed');
  expect(limits).toContain("a second invocation of a hook, or of another hook of the same plugin and event, is refused while a trusted-host invocation of either is live or waiting on its card");
  expect(contract).not.toContain("waits for the predecessor’s verified exit");
  expect(contract).not.toContain("An unverified exit refuses the component on every plan");
});

it("documents the approval-to-create window once", () => {
  const contract = readFileSync(new URL("../../../docs/design/windows-extension-policy-contract.md", import.meta.url), "utf8");
  const limits = contract.split("### Trusted host starts: admission, trust and limits\n")[1]?.split("\n### ")[0] ?? "";
  const note = "Approval binds the exact launch definition, which must still match at creation. A change requires a fresh decision. Admission conditions are evaluated at the time of admission and can change before creation. [Check/use timing guidance](https://cwe.mitre.org/data/definitions/367.html)";
  expect(limits).toContain(note);
  expect(contract.split(note)).toHaveLength(2);
});

it("documents the external image decision once", () => {
  const contract = readFileSync(new URL("../../../docs/design/windows-extension-policy-contract.md", import.meta.url), "utf8");
  const sentence = "Under owner decision 2026-12-04, a PATH-resolved executable outside the Ave install that MXC refuses with `image-path-unverified` qualifies for the existing one-start trusted-host card only on an attended local desktop and after all other pre-allocation refusals have been evaluated in tree order, with the resolved absolute image path shown on the card.";
  expect(contract.split(sentence)).toHaveLength(2);
});
