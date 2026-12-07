import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

it("scopes autonomous host hooks to the ordinary host plan", () => {
  const source = readFileSync(new URL("../../hooks/hook-command-policy.ts", import.meta.url), "utf8");
  expect(source).toMatch(/isOrdinaryHostShellPlan\(plan\)\s*&&\s*turnPolicy\?\.autonomousHostCommands === true/);
});
