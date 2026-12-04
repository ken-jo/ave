import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

it("retains the existing confined-read and attended host rows when adding verified host reads", () => {
  const tree = readFileSync(new URL("../../../docs/architecture/permission-decision-tree.md", import.meta.url), "utf8");
  const confinedReadRow = tree.split("\n").find(line => line.startsWith("| known-safe read-only shell"));
  // The digest locks the complete approved row, including its historical attribution.
  expect(createHash("sha256").update(confinedReadRow ?? "").digest("hex"))
    .toBe("9059a24f47f5b2ea6cc8d59a3109773e44c2c876e4a8ac162f1a510465da89d1");
  const attendedHostRow = tree.split("\n").find(line => line.startsWith("| sandbox escalation / host shell (sandbox off)"));
  expect(attendedHostRow).toBe(
    "| sandbox escalation / host shell (sandbox off) / explicit host request on a host whose backend is ready | " +
    "ask (prefix rule savable) | ask (prefix rule savable) | reviewer | allow (unless 질문†) | " +
    "Ordinary host-shell asks may save a prefix rule. A saved host rule that exactly matches the command passes an explicit host request. |",
  );
});
