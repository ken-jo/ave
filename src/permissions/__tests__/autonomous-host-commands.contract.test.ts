import { globSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const ROOT = new URL("../../../", import.meta.url);

it("scopes every attendance consumer of the autonomous host flag to the ordinary host plan", () => {
  const references = new Map<string, string>();
  for (const path of globSync("src/**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}", {
    cwd: fileURLToPath(ROOT),
    exclude: ["**/__tests__/**"],
  })) {
    const file = path.replaceAll("\\", "/");
    const source = readFileSync(new URL(file, ROOT), "utf8");
    if (/\bautonomousHostCommands\b/.test(source)) references.set(file, source);
  }

  expect(Object.fromEntries([...references].map(([file, source]) =>
    [file, [...source.matchAll(/\bautonomousHostCommands\b/g)].length]))).toEqual({
    "src/boot/steps/routines-wiring.ts": 1,
    "src/main/session-goal-revival.ts": 1,
    "src/shared/turn-extension-policy.ts": 3,
    "src/hooks/hook-command-policy.ts": 1,
    "src/permissions/permission-manager.ts": 1,
  });
  expect(references.get("src/hooks/hook-command-policy.ts")).toMatch(
    /isOrdinaryHostShellPlan\(plan\)\s*&&\s*turnPolicy\?\.autonomousHostCommands === true/,
  );
  const manager = references.get("src/permissions/permission-manager.ts");
  expect(manager).toMatch(/const ordinaryHost = [^;]+&& isOrdinaryHostShellPlan\(hostPlan\);/);
  expect(manager).toMatch(/const turnPolicy = turnExtensionPolicyContext\.getStore\(\);/);
  expect(manager).toMatch(/ordinaryHost && turnPolicy\?\.autonomousHostCommands === true/);
});
