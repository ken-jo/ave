import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

it("keeps the exact saved-rule wording for attended explicit host requests", () => {
  const tree = readFileSync(new URL("../../../docs/architecture/permission-decision-tree.md", import.meta.url), "utf8");
  const attendedHostRow = tree.split("\n").find(line => line.startsWith("| sandbox escalation / host shell (sandbox off)"));
  expect(attendedHostRow).toBe(
    "| sandbox escalation / host shell (sandbox off) / explicit host request on a host whose backend is ready | " +
    "ask (prefix rule savable) | ask (prefix rule savable) | reviewer | allow (unless 질문†) | " +
    "Ordinary host-shell asks may save a prefix rule. A saved host rule that exactly matches the command passes an explicit host request. |",
  );
});
