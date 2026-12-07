import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

it("retains the existing confined-read, attended host and general headless rows", () => {
  const tree = readFileSync(new URL("../../../docs/architecture/permission-decision-tree.md", import.meta.url), "utf8");
  const lines = tree.split("\n");
  const confinedReadRow = lines.find(line => line.startsWith("| known-safe read-only shell"));
  // The digest locks the complete approved row, including its historical attribution.
  expect(createHash("sha256").update(confinedReadRow ?? "").digest("hex"))
    .toBe("9059a24f47f5b2ea6cc8d59a3109773e44c2c876e4a8ac162f1a510465da89d1");
  const attendedHostRow = lines.find(line => line.startsWith("| sandbox escalation / host shell (sandbox off,"));
  expect(attendedHostRow).toBe(
    "| sandbox escalation / host shell (sandbox off, or isolation turned off for this conversation on macOS and Linux) / explicit host request on a host whose backend is ready | " +
    "ask (prefix rule savable) | ask (prefix rule savable) | reviewer | allow (unless 질문†) | " +
    "Ordinary host-shell asks may save a prefix rule. A saved host rule that exactly matches the command passes an ordinary explicit host request. " +
    "The Q1 Windows Git Bash plan uses the No-confinement floor instead, with eligible project exact or token-prefix rules and an attendance check before rule evaluation. |",
  );
  const headlessRow = lines.find(line => line.startsWith("| headless (no human), "));
  expect(headlessRow).toBe(
    '| headless (no human), anything that would ask | deny + "do not retry" | same | same (the reviewer still decides first; a fallback to ask → deny) | n/a | ' +
    'A headless denial names its cause and what the user can do, one reason code per cause, and "do not retry" appears only on the no-approver and unattended denials. ' +
    "Not yet implemented: today headless denials from the egress relay and from tool results use their own wording |",
  );
});

it("records both unattended decisions and retains every other table row", () => {
  const tree = readFileSync(new URL("../../../docs/architecture/permission-decision-tree.md", import.meta.url), "utf8");
  const rows = tree.split("\n").filter(line => line.startsWith("|"));
  const retainedRows = rows.filter(line => !/^\| (W2 |W3 |unattended template stage )/.test(line));
  expect(createHash("sha256").update(`${retainedRows.join("\n")}\n`).digest("hex"))
    .toBe("1f01dc32ce2b02d153a8848a2029e831e4c68432e9a1d376c8eca146b7949220");
  expect(rows.filter(line => /^\| W[23] /.test(line)).map(line => line.slice(2, 4))).toEqual(["W2", "W3"]);
  expect(rows.filter(line => /^\| W[23] /.test(line)).every(line => line.includes("owner decision 2026-12-07"))).toBe(true);
});
